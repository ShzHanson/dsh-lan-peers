/**
 * 0.14.0-α 会话传输（前向保密）—— **线级**用例：真 socket、真 v1 信封、真会话密钥。
 *
 * 九条（S1~S9）各自守什么：
 *   S1 握手换出 sid → 会话请求 → 会话响应解封（响应也是 v2，不是静态信封）。
 *   S2 前向保密：录下会话密文 + 握手两帧，只用 peers.json 里的**静态密钥**去解 —— 必须解不开；
 *      同一段密文用真会话钥匙解得开（正向对照），所以 S2 不是「密文是垃圾」那种空断言。
 *   S3 重放：同一请求重发 → 409 session-seq；同一个 seq 换 body → 409，明文不外泄。
 *   S4 篡改：翻一个密文字节 / 只改路径（AAD）→ 400 bad-encryption；没解开的请求不推进 seq。
 *   S5 请求数上限：第 3 条请求 410 → 客户端**重握手一次** → 原请求重试成功（只重试一次）。
 *   S6 hello 404：v1 照旧可用，只记一行 fallback，且**永久**记住（后面 3 次调用只试过一次握手）。
 *   S7 跨对端隔离：A 的 sid 被 B 拿着用 → 403 session-mismatch，seq 不推进（= 一个字节都没解）。
 *   S8 close()：会话表清空、关停之后不再有定时器（用 shutdown.test.mjs 的穿透式登记表）。
 *   S9 非空性：会话密钥确实来自临时 DH（不是静态密钥、也不是常量），重放判定在位，参数钳制在位。
 *
 * 变异证明（S9 头部说的两条）：
 *   · deriveSessionKeys 的 ikm 换成静态密钥 → **S2 的 assert.throws 红**（S1/S5 仍然绿）。
 *   · 删掉 accept() 里的 wanted <= lastSeqC2S → **S3 的 409 断言红**。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { createHash, createHmac, hkdfSync, randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

import { listenOnRandomPort } from '../../test-support/ports.mjs';
import { makeTempStateDir, peerFixture, request as signedRequest, seedPeers } from './helpers.mjs';
import { createPeerServer } from '../server.mjs';
import { ENC_HEADER, decryptBytes } from '../../lib/wire-crypto.mjs';
import {
  SESSION_HELLO_PATH,
  SESSION_HKDF_INFO,
  SESSION_ID_HEADER,
  SESSION_MAX_REQUESTS,
  SESSION_SEQ_HEADER,
  SESSION_TTL_MS,
  createSessionClient,
  createSessionTable,
  deriveSessionKeys,
  requestAad,
  sessionOpen,
  sessionSeal,
} from '../../lib/session-keys.mjs';
import { createSessionPeerCall } from '../../lib/group-client.mjs';

const ALPHA = peerFixture('alpha');
const BETA = peerFixture('beta');
const DM_PATH = '/v1/dm/sync';
const DM_BODY = { messages: [] };

async function startPeer(t, overrides = {}) {
  const stateDir = overrides.stateDir ?? makeTempStateDir();
  const logs = [];
  const server = createPeerServer({
    listenHost: '127.0.0.1',
    requireEncryption: true,
    pairRateLimit: false,
    askRateLimit: false,
    ...overrides,
    stateDir,
    logger: (line) => { logs.push(String(line)); },
  });
  const info = await listenOnRandomPort(server, '127.0.0.1');
  t.after(async () => {
    await server.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  });
  return { server, stateDir, baseUrl: info.url, logs };
}

/** 录下每一次出站请求的线上字节（请求头、请求体、响应体）—— S2/S3/S4 的证据都在这里 */
function recordingFetch(calls) {
  return async (input, init = {}) => {
    const res = await fetch(input, init);
    const responseText = await res.clone().text();
    const headers = {};
    for (const [key, value] of Object.entries(init.headers ?? {})) headers[String(key).toLowerCase()] = String(value);
    calls.push({
      url: String(input),
      method: String(init.method ?? 'GET').toUpperCase(),
      headers,
      body: init.body == null ? Buffer.alloc(0) : Buffer.from(init.body),
      responseText,
    });
    return res;
  };
}

const sessionCall = (calls) => calls.find((call) => call.headers[ENC_HEADER] === 'v2');
const helloOf = (calls) => calls.find((call) => call.url.indexOf(SESSION_HELLO_PATH) >= 0);

function signHeaders({ method, path, ts, nonce, plain, peerId, authSecret }) {
  const canonical = [String(method).toUpperCase(), path, String(ts), nonce,
    createHash('sha256').update(plain).digest('hex')].join('\n');
  return {
    'x-peer-id': String(peerId),
    'x-peer-ts': String(ts),
    'x-peer-nonce': nonce,
    'x-peer-sign': createHmac('sha256', Buffer.from(String(authSecret), 'utf8'))
      .update(canonical, 'utf8').digest('base64url'),
  };
}

/** 手搓一条 v2 请求：密文（wire）由调用方给，签名覆盖的是明文 plain（与真客户端同一口径） */
async function postV2({ baseUrl, peerId, authSecret, sid, seq, path, wire, ts, method = 'POST', plain }) {
  const stamp = ts ?? Date.now();
  const nonce = randomBytes(16).toString('hex');
  const headers = {
    ...signHeaders({ method, path, ts: stamp, nonce, plain, peerId, authSecret }),
    [ENC_HEADER]: 'v2',
    [SESSION_ID_HEADER]: String(sid),
    [SESSION_SEQ_HEADER]: String(seq),
    'content-type': 'application/octet-stream',
  };
  const res = await fetch(new URL(path, baseUrl).toString(), { method, headers, body: Buffer.from(wire, 'utf8') });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: res.status, text, json };
}

function sealBody({ c2s, seq, method, path, ts, body, aadPath }) {
  const plain = Buffer.from(JSON.stringify(body), 'utf8');
  return {
    plain,
    wire: sessionSeal(c2s, seq, requestAad({ method, path: aadPath ?? path, ts: String(ts) }), plain),
  };
}

function sessionClientFor({ baseUrl, calls, logs, peer = ALPHA }) {
  return createSessionClient({
    baseUrl,
    secret: peer.inboundSecret,
    senderId: peer.peerId,
    fetchImpl: recordingFetch(calls),
    log: (line) => { if (logs) logs.push(String(line)); },
  });
}

// ---------------------------------------------------------------------------
// S1 · 握手 → 会话请求 → 会话响应
// ---------------------------------------------------------------------------
test('S1 握手换出 sid，会话请求成功，响应按会话密钥解封', async (t) => {
  const stateDir = makeTempStateDir();
  seedPeers(stateDir, [ALPHA]);
  const { server, baseUrl, logs } = await startPeer(t, { stateDir });
  const calls = [];
  const clientLogs = [];
  const client = sessionClientFor({ baseUrl, calls, logs: clientLogs });

  const json = await client.call({ method: 'GET', apiPath: '/v1/peers' });
  assert.equal(Array.isArray(json?.peers), true);

  const state = client.state();
  assert.equal(state.mode, 'session');
  assert.equal(state.handshakes, 1);
  assert.equal(typeof state.sid, 'string');
  assert.ok(state.sid.length >= 8);

  // 服务端：一条会话，表主就是签名证明的那个 identity，c2s/s2c 各自推进到 1
  assert.equal(server.sessionTransport.size(), 1);
  const record = server.sessionTransport.peek(state.sid);
  assert.equal(record.peerId, ALPHA.peerId);
  assert.equal(record.lastSeqC2S, 1);
  assert.equal(record.lastSeqS2C, 1);

  // 线上：hello 是 v1 信封，媒体请求是 v2 + 两个会话头；响应也是 v2（不是静态信封）
  const hello = helloOf(calls);
  const v2Call = sessionCall(calls);
  assert.ok(hello, 'hello 必须走 v1 信封');
  assert.equal(hello.headers[ENC_HEADER], 'v1');
  assert.ok(v2Call, '会话请求必须带 X-Peer-Enc: v2');
  assert.equal(v2Call.headers[SESSION_ID_HEADER], state.sid);
  assert.equal(v2Call.headers[SESSION_SEQ_HEADER], '1');
  const wire = JSON.parse(v2Call.responseText);
  assert.equal(wire.enc, 'v2');
  assert.equal(wire.sid, state.sid);
  assert.equal(wire.seq, 1);

  // 日志形状：peer=<8> sid=<8> ttl=300s，且不含任何密钥材料
  const line = clientLogs.find((entry) => entry.indexOf('[session] established') === 0) ?? '';
  assert.equal(line, '[session] established peer=' + ALPHA.peerId.slice(0, 8)
    + ' sid=' + state.sid.slice(0, 8) + ' ttl=' + Math.round(SESSION_TTL_MS / 1000) + 's');
  assert.ok(logs.some((entry) => entry.indexOf('[session] established peer=alpha sid=') === 0));

  // requireEncryption 语义不变：明文 body 仍然 400
  const plaintext = await signedRequest(baseUrl, {
    path: '/v1/peers', peerId: ALPHA.peerId, secret: ALPHA.inboundSecret,
  });
  assert.equal(plaintext.status, 400);
  assert.equal(plaintext.json?.error, 'encryption-required');
});

// ---------------------------------------------------------------------------
// S2 · 前向保密（这条用例才是整个特性的正当性来源）
// ---------------------------------------------------------------------------
test('S2 前向保密：只有静态密钥解不开录下的会话密文（真钥匙解得开做对照）', async (t) => {
  const stateDir = makeTempStateDir();
  seedPeers(stateDir, [ALPHA]);
  const { server, baseUrl } = await startPeer(t, { stateDir });
  const calls = [];
  const client = sessionClientFor({ baseUrl, calls });
  const json = await client.call({ method: 'POST', apiPath: DM_PATH, body: DM_BODY });
  assert.equal(json?.ok, true);

  const keys = client.sessionKeys();
  assert.ok(keys && keys.c2s.length === 32 && keys.s2c.length === 32);
  client.forget();
  assert.equal(client.sessionKeys(), null);

  const v2 = sessionCall(calls);
  const seq = Number(v2.headers[SESSION_SEQ_HEADER]);
  const aad = requestAad({ method: 'POST', path: DM_PATH, ts: v2.headers['x-peer-ts'] });
  const ct = v2.body.toString('utf8');

  // 正向对照：真会话钥匙解得开 —— 这串密文不是垃圾
  assert.deepEqual(JSON.parse(sessionOpen(keys.c2s, seq, aad, ct).toString('utf8')), DM_BODY);

  // 攻击者手里的东西：peers.json 里那把静态密钥，加上录下来的两帧握手（两帧都是 v1 信封，解得开）
  const hello = helloOf(calls);
  const helloReq = JSON.parse(decryptBytes(ALPHA.inboundSecret, hello.body.toString('utf8')).toString('utf8'));
  const helloRes = JSON.parse(decryptBytes(ALPHA.inboundSecret, JSON.parse(hello.responseText).data).toString('utf8'));
  assert.equal(helloRes.sid, keys.sid);
  const cnonce = Buffer.from(helloReq.cnonce, 'base64url');
  const snonce = Buffer.from(helloRes.snonce, 'base64url');
  assert.equal(cnonce.length, 32);
  assert.equal(snonce.length, 32);

  const saltWire = Buffer.concat([cnonce, snonce]);
  const staticSecret = Buffer.from(ALPHA.inboundSecret, 'utf8');
  const ikmVariants = { raw: staticSecret, sha256: createHash('sha256').update(staticSecret).digest() };
  const saltVariants = { wire: saltWire, sid: Buffer.from(keys.sid, 'utf8') };
  let attempts = 0;
  for (const [ikmName, ikm] of Object.entries(ikmVariants)) {
    for (const [saltName, salt] of Object.entries(saltVariants)) {
      const okm = Buffer.from(hkdfSync('sha256', ikm, salt, SESSION_HKDF_INFO, 64));
      for (const [half, key] of [['c2s', okm.subarray(0, 32)], ['s2c', okm.subarray(32)]]) {
        attempts += 1;
        assert.throws(
          () => sessionOpen(Buffer.from(key), seq, aad, ct),
          /authenticate|bad/i,
          '静态密钥派生的钥匙（' + ikmName + '/' + saltName + '/' + half + '）不该解得开会话密文',
        );
      }
    }
  }
  // 「临时 DH 被丢掉」（共享串按全 0 算）这条路也要堵死
  const zeroOkm = Buffer.from(hkdfSync('sha256', Buffer.alloc(32), saltWire, SESSION_HKDF_INFO, 64));
  attempts += 1;
  assert.throws(() => sessionOpen(Buffer.from(zeroOkm.subarray(0, 32)), seq, aad, ct), /authenticate|bad/i);
  // 直接当静态信封解也不行（同一把密钥在两种方案里含义不同）
  assert.throws(() => decryptBytes(ALPHA.inboundSecret, ct));
  assert.equal(attempts, 9);
  assert.equal(server.sessionTransport.size(), 1);
});

// ---------------------------------------------------------------------------
// S3 · 重放 / seq 复用
// ---------------------------------------------------------------------------
test('S3 重放与同 seq 换体：都回 409 session-seq，明文不外泄', async (t) => {
  const stateDir = makeTempStateDir();
  seedPeers(stateDir, [ALPHA]);
  const { server, baseUrl } = await startPeer(t, { stateDir });
  const calls = [];
  const client = sessionClientFor({ baseUrl, calls });
  await client.call({ method: 'POST', apiPath: DM_PATH, body: DM_BODY });
  const keys = client.sessionKeys();
  const v2 = sessionCall(calls);
  const seq = Number(v2.headers[SESSION_SEQ_HEADER]);

  // 1) 原样重放：头、body、签名一律不动
  const replay = await fetch(v2.url, { method: v2.method, headers: v2.headers, body: v2.body });
  assert.equal(replay.status, 409);
  assert.equal(JSON.parse(await replay.text()).error, 'session-seq');

  // 2) 同一个 seq 换一个 body（持有真钥匙的「发送方」复用 seq）
  const ts2 = Date.now();
  const sealed = sealBody({
    c2s: keys.c2s, seq, method: 'POST', path: DM_PATH, ts: ts2,
    body: { messages: [{ id: 'xreplay', ts: 1, from: 'self', text: 'LEAK-' + seq }] },
  });
  const reuse = await postV2({
    baseUrl, peerId: ALPHA.peerId, authSecret: ALPHA.inboundSecret,
    sid: keys.sid, seq, path: DM_PATH, wire: sealed.wire, plain: sealed.plain, ts: ts2,
  });
  assert.equal(reuse.status, 409);
  assert.equal(reuse.json?.error, 'session-seq');
  assert.equal(reuse.text.indexOf('LEAK'), -1);

  // 3) 被拒的请求不推进状态：没有钥匙的人不能靠猜 seq 把真请求挤成 409
  const record = server.sessionTransport.peek(keys.sid);
  assert.equal(record.lastSeqC2S, seq);
  assert.equal(record.requests, 1);
});

// ---------------------------------------------------------------------------
// S4 · 篡改（密文字节 / AAD 路径）
// ---------------------------------------------------------------------------
test('S4 篡改：翻一个密文字节或只改路径 → 400 bad-encryption，且不推进 seq', async (t) => {
  const stateDir = makeTempStateDir();
  seedPeers(stateDir, [ALPHA]);
  const { server, baseUrl } = await startPeer(t, { stateDir });
  const calls = [];
  const client = sessionClientFor({ baseUrl, calls });
  await client.call({ method: 'GET', apiPath: '/v1/peers' });
  const keys = client.sessionKeys();
  const send = (args) => postV2({
    baseUrl, peerId: ALPHA.peerId, authSecret: ALPHA.inboundSecret, sid: keys.sid, ...args,
  });

  // 正对照：手搓 seq=2，AAD 与签名都对 → 200
  const ts2 = Date.now();
  const good = sealBody({ c2s: keys.c2s, seq: 2, method: 'POST', path: DM_PATH, ts: ts2, body: DM_BODY });
  const ok = await send({ seq: 2, path: DM_PATH, wire: good.wire, plain: good.plain, ts: ts2 });
  assert.equal(ok.status, 200);

  // a) 翻一个密文字节（GCM tag 对不上）
  const ts3 = Date.now();
  const bad = sealBody({ c2s: keys.c2s, seq: 3, method: 'POST', path: DM_PATH, ts: ts3, body: DM_BODY });
  const raw = Buffer.from(bad.wire, 'base64url');
  raw[0] ^= 0x01;
  const flipped = await send({ seq: 3, path: DM_PATH, wire: raw.toString('base64url'), plain: bad.plain, ts: ts3 });
  assert.equal(flipped.status, 400);
  assert.equal(flipped.json?.error, 'bad-encryption');

  // b) 只改路径（AAD 绑方法/路径/时间戳）：密文与签名一个字都没动
  const ts4 = Date.now();
  const wrongPath = DM_PATH + '?probe=1';
  //    封的时候 AAD 用的是真路径，发的时候换成带 query 的路径 → 两边 AAD 不再一致
  const aadMismatch = sealBody({ c2s: keys.c2s, seq: 4, method: 'POST', path: DM_PATH, ts: ts4, body: DM_BODY });
  const mismatch = await send({ seq: 4, path: wrongPath, wire: aadMismatch.wire, plain: aadMismatch.plain, ts: ts4 });
  assert.equal(mismatch.status, 400);
  assert.equal(mismatch.json?.error, 'bad-encryption');

  // c) 两条被拒的请求一个字节都没解开 → seq 只推进到 2
  assert.equal(server.sessionTransport.peek(keys.sid).lastSeqC2S, 2);
});

// ---------------------------------------------------------------------------
// S5 · 请求数上限（SESSION_MAX_REQUESTS 的同一把尺子，注入小值压到边界）
// ---------------------------------------------------------------------------
test('S5 请求数到顶 → 410 → 客户端重握手一次 → 原请求重试成功', async (t) => {
  const stateDir = makeTempStateDir();
  seedPeers(stateDir, [ALPHA]);
  // 表接受的 maxRequests 直接注入成 2（不伪造时钟、不改模块常量）
  const { server, baseUrl, logs } = await startPeer(t, { stateDir, sessionMaxRequests: 2 });
  const calls = [];
  const client = sessionClientFor({ baseUrl, calls });
  const send = () => client.call({ method: 'POST', apiPath: DM_PATH, body: DM_BODY });

  assert.equal((await send())?.ok, true);
  assert.equal((await send())?.ok, true);
  // 第 3 条：服务端 requests 已经到顶 → 过期（reason=requests）→ 重握手 → 重试
  assert.equal((await send())?.ok, true);

  assert.equal(server.sessionTransport.maxRequests(), 2);
  assert.equal(server.sessionTransport.size(), 1);
  assert.equal(client.state().handshakes, 2);
  assert.equal(calls.filter((call) => call.url.indexOf(SESSION_HELLO_PATH) >= 0).length, 2);

  const dm = calls.filter((call) => call.url.endsWith(DM_PATH));
  assert.equal(dm.length, 4, '3 次调用 + 1 次重试（只重试一次）');
  assert.ok(dm[2].responseText.indexOf('session-expired') >= 0);
  assert.equal(JSON.parse(dm[3].responseText).enc, 'v2');
  assert.notEqual(dm[3].headers[SESSION_ID_HEADER], dm[2].headers[SESSION_ID_HEADER]);
  assert.equal(dm[3].headers[SESSION_SEQ_HEADER], '1', '新会话的 seq 从 1 重新开始');

  assert.ok(
    logs.some((line) => line.indexOf('[session] expired peer=alpha sid=') === 0 && line.endsWith('reason=requests')),
    logs.filter((line) => line.indexOf('[session]') === 0).join('\n'),
  );
});

// ---------------------------------------------------------------------------
// S6 · hello 404 → 永久回落 v1（挡住「老对端被新版本打死」这条回归）
// ---------------------------------------------------------------------------
async function startHello404Proxy(t, upstreamBase) {
  const hits = { hello: 0, forwarded: 0 };
  const server = http.createServer((req, res) => {
    const pathname = String(req.url ?? '/').split('?')[0];
    if (pathname === SESSION_HELLO_PATH) {
      hits.hello += 1;
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'not-found' }));
      return;
    }
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', async () => {
      hits.forwarded += 1;
      const headers = {};
      for (const [key, value] of Object.entries(req.headers)) {
        if (key.indexOf('x-peer-') === 0 || key === 'content-type') headers[key] = value;
      }
      try {
        const upstream = await fetch(upstreamBase + req.url, {
          method: req.method,
          headers,
          body: req.method === 'GET' || req.method === 'HEAD' ? undefined : Buffer.concat(chunks),
        });
        const text = await upstream.text();
        res.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') ?? 'application/json' });
        res.end(text);
      } catch {
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'proxy-failed' }));
      }
    });
  });
  const info = await listenOnRandomPort(server, '127.0.0.1');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { baseUrl: info.url, hits };
}

test('S6 hello 404：v1 照旧可用，只记一行 fallback 且永久记住', async (t) => {
  const stateDir = makeTempStateDir();
  seedPeers(stateDir, [ALPHA]);
  const { server, baseUrl } = await startPeer(t, { stateDir });
  const proxy = await startHello404Proxy(t, baseUrl);
  const logs = [];
  const peerCall = createSessionPeerCall({ log: (line) => logs.push(String(line)) });
  const args = { baseUrl: proxy.baseUrl, secret: ALPHA.inboundSecret, senderId: ALPHA.peerId };

  for (let index = 0; index < 3; index += 1) {
    const json = await peerCall({ ...args, method: 'POST', apiPath: DM_PATH, body: DM_BODY });
    assert.equal(json?.ok, true);
  }

  // 只试过一次握手：404 是**永久**结论，后面两次连试都不再试
  assert.equal(proxy.hits.hello, 1);
  assert.equal(proxy.hits.forwarded, 3);
  const fallbacks = logs.filter((line) => line.indexOf('[session] fallback') === 0);
  assert.equal(fallbacks.length, 1);
  assert.equal(fallbacks[0], '[session] fallback peer=' + ALPHA.peerId.slice(0, 8) + ' reason=404');
  assert.equal(peerCall.stateOf(args).mode, 'static');
  // 真服务端一条会话都没建（握手根本没到它那儿）
  assert.equal(server.sessionTransport.size(), 0);
});

// ---------------------------------------------------------------------------
// S7 · 跨对端隔离（sid 不是通行证：表主必须是签名证明的那个 identity）
// ---------------------------------------------------------------------------
test('S7 A 的 sid 被 B 用 → 403 session-mismatch，一个字节都不解', async (t) => {
  const stateDir = makeTempStateDir();
  seedPeers(stateDir, [ALPHA, BETA]);
  const { server, baseUrl } = await startPeer(t, { stateDir });
  const calls = [];
  const client = sessionClientFor({ baseUrl, calls });
  await client.call({ method: 'GET', apiPath: '/v1/peers' });
  const keys = client.sessionKeys();

  const ts = Date.now();
  const sealed = sealBody({
    c2s: keys.c2s, seq: 2, method: 'POST', path: DM_PATH, ts,
    body: { messages: [{ id: 'xpeer', ts: 1, from: 'self', text: 'SHOULD-NOT-LAND' }] },
  });
  const attack = await postV2({
    baseUrl, peerId: BETA.peerId, authSecret: BETA.inboundSecret,
    sid: keys.sid, seq: 2, path: DM_PATH, wire: sealed.wire, plain: sealed.plain, ts,
  });
  assert.equal(attack.status, 403);
  assert.equal(attack.json?.error, 'session-mismatch');
  assert.equal(attack.text.indexOf('SHOULD-NOT-LAND'), -1);
  assert.equal(server.sessionTransport.peek(keys.sid).lastSeqC2S, 1);
  assert.equal(server.sessionTransport.peek(keys.sid).peerId, ALPHA.peerId);

  // 误杀也不许有：A 自己接着用这条会话照旧 200
  const after = await client.call({ method: 'POST', apiPath: DM_PATH, body: DM_BODY });
  assert.equal(after?.ok, true);
});

// ---------------------------------------------------------------------------
// S8 · close()：会话表清空，且关停之后不再有定时器
// ---------------------------------------------------------------------------
/** shutdown.test.mjs 的「穿透式登记表」：真的 set/clear，只是记账（本仓库发的才算） */
function installTimerRegistry() {
  const live = new Map();
  const siteOf = () => {
    const stack = String(new Error().stack ?? '');
    if (stack.indexOf('undici') >= 0 || stack.indexOf('lan-peers') < 0) return null;
    const line = stack.split('\n').slice(3, 4)[0] ?? '';
    return line.trim().replace(/^at\s+/, '').slice(0, 160);
  };
  const real = {
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval,
  };
  globalThis.setTimeout = (fn, ms, ...args) => {
    let handle = null;
    const wrapped = (...callArgs) => {
      if (handle) live.delete(handle);
      return fn(...callArgs);
    };
    const site = siteOf();
    handle = real.setTimeout(wrapped, ms, ...args);
    if (site !== null) live.set(handle, site);
    return handle;
  };
  globalThis.setInterval = (fn, ms, ...args) => {
    const site = siteOf();
    const handle = real.setInterval(fn, ms, ...args);
    if (site !== null) live.set(handle, site);
    return handle;
  };
  globalThis.clearTimeout = (handle) => {
    if (handle) live.delete(handle);
    return real.clearTimeout(handle);
  };
  globalThis.clearInterval = (handle) => {
    if (handle) live.delete(handle);
    return real.clearInterval(handle);
  };
  return {
    armed: () => live.size,
    dump: () => [...live.values()],
    restore: () => {
      globalThis.setTimeout = real.setTimeout;
      globalThis.clearTimeout = real.clearTimeout;
      globalThis.setInterval = real.setInterval;
      globalThis.clearInterval = real.clearInterval;
    },
  };
}

test('S8 close()：会话表清空、之后不再有定时器', async (t) => {
  const registry = installTimerRegistry();
  t.after(() => registry.restore());
  const stateDir = makeTempStateDir();
  seedPeers(stateDir, [ALPHA]);
  const { server, baseUrl } = await startPeer(t, { stateDir });
  const calls = [];
  const client = sessionClientFor({ baseUrl, calls });
  await client.call({ method: 'POST', apiPath: DM_PATH, body: DM_BODY });
  const keys = client.sessionKeys();
  assert.equal(server.sessionTransport.size(), 1);
  const baseline = registry.armed();

  await server.close();

  assert.equal(server.sessionTransport.closed(), true);
  assert.equal(server.sessionTransport.size(), 0);
  assert.equal(server.sessionTransport.peek(keys.sid), null);
  assert.equal(server.sessionTransport.keysFor === undefined, true, '对外只给无密钥视图');
  // 会话层一枚定时器都没有：关停前后「活着几个」只许持平或更少（多了就是新挂的节拍）
  assert.ok(registry.armed() <= baseline, registry.dump().join('\n'));
  assert.deepEqual(
    registry.dump().filter((site) => site.indexOf('session-keys') >= 0 || site.indexOf('session-transport') >= 0),
    [],
  );
});

// ---------------------------------------------------------------------------
// S9 · 非空性：三条「删掉就变成空断言」的判定
// ---------------------------------------------------------------------------
test('S9 非空性：密钥来自临时 DH、重放判定在位、参数钳制在位', () => {
  const cnonce = Buffer.alloc(32, 0x11);
  const snonce = Buffer.alloc(32, 0x22);
  // (1) 同一对 nonce、不同共享串 → 不同密钥：DH 一旦被丢掉（或 ikm 换成常量/静态密钥），这条就红
  const one = deriveSessionKeys({ shared: Buffer.alloc(32, 1), cnonce, snonce });
  const two = deriveSessionKeys({ shared: Buffer.alloc(32, 2), cnonce, snonce });
  const three = deriveSessionKeys({ shared: Buffer.alloc(32, 1), cnonce: snonce, snonce });
  assert.notEqual(one.c2s.toString('hex'), two.c2s.toString('hex'));
  assert.notEqual(one.c2s.toString('hex'), three.c2s.toString('hex'), 'nonce 换一个，密钥也得换');
  assert.notEqual(one.c2s.toString('hex'), one.s2c.toString('hex'), '两个方向必须不同');
  // (2) 会话密钥不等于「静态密钥的 HKDF」的任何一半（S2 是这条的线级版本）
  const leaked = Buffer.from(hkdfSync('sha256', Buffer.from(ALPHA.inboundSecret, 'utf8'),
    Buffer.concat([cnonce, snonce]), SESSION_HKDF_INFO, 64));
  assert.notEqual(one.c2s.toString('hex'), leaked.subarray(0, 32).toString('hex'));
  // (3) 重放判定在位：同一个 seq 第二次必须 409（删掉 wanted <= lastSeqC2S，S3 的断言就红）
  const table = createSessionTable({ log: () => {} });
  const key = Buffer.alloc(32, 9);
  const record = table.establish({ peerId: ALPHA.peerId, c2s: key, s2c: key });
  const first = table.accept({ sid: record.sid, peerId: ALPHA.peerId, seq: 1 });
  assert.equal(first.ok, true);
  table.commit(first.record, first.seq);
  const again = table.accept({ sid: record.sid, peerId: ALPHA.peerId, seq: 1 });
  assert.equal(again.ok, false);
  assert.equal(again.status, 409);
  assert.equal(again.error, 'session-seq');
  const stale = table.accept({ sid: record.sid, peerId: ALPHA.peerId, seq: 0 });
  assert.equal(stale.status, 409);
  // (4) 参数钳制：0 / NaN 退到默认值（没有它 ttl=NaN 会让会话永不过期）
  const clamped = createSessionTable({ ttlMs: Number.NaN, maxRequests: 0, maxPerPeer: Number.NaN, maxTotal: -1 });
  assert.equal(clamped.ttl(), SESSION_TTL_MS);
  assert.equal(clamped.maxRequests(), SESSION_MAX_REQUESTS);
  assert.equal(clamped.maxPerPeer() >= 1, true);
  assert.equal(clamped.maxTotal() >= 1, true);
});

// ---------------------------------------------------------------------------
// S10 · TTL 到期 / 未知 sid（reason=ttl|unknown 这两条日志形状的线级证据）
// ---------------------------------------------------------------------------
test('S10 TTL 到期与未知 sid：410 后客户端重握手一次，日志是 ttl / unknown', async (t) => {
  const stateDir = makeTempStateDir();
  seedPeers(stateDir, [ALPHA]);
  // TTL 是配置项（钳制下限 1000ms），直接压到最小，真等它过期
  const { server, baseUrl, logs } = await startPeer(t, { stateDir, sessionTtlMs: 1000 });
  const calls = [];
  const client = sessionClientFor({ baseUrl, calls });
  assert.equal((await client.call({ method: 'POST', apiPath: DM_PATH, body: DM_BODY }))?.ok, true);
  assert.equal(server.sessionTransport.ttlMs(), 1000);

  await sleep(1100);
  // 惰性判定：下一次用到这条会话时才发现过期 → 410 → 客户端重握手一次 → 重试成功
  assert.equal((await client.call({ method: 'POST', apiPath: DM_PATH, body: DM_BODY }))?.ok, true);
  assert.equal(client.state().handshakes, 2);
  assert.ok(
    logs.some((line) => line.indexOf('[session] expired peer=alpha sid=') === 0 && line.endsWith('reason=ttl')),
    logs.filter((line) => line.indexOf('[session]') === 0).join('\n'),
  );

  // 未知 sid：410 session-expired（客户端据此重握手），并留一行 reason=unknown
  const unknown = await postV2({
    baseUrl, peerId: ALPHA.peerId, authSecret: ALPHA.inboundSecret,
    sid: 'nosuchsid', seq: 1, path: DM_PATH, wire: 'AA', plain: Buffer.alloc(0), ts: Date.now(),
  });
  assert.equal(unknown.status, 410);
  assert.equal(unknown.json?.error, 'session-expired');
  assert.ok(logs.some((line) => line === '[session] expired peer=alpha sid=nosuchsi reason=unknown'));
});
