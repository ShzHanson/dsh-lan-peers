/**
 * 0.14.0-α 会话传输**真正接进生产线**（client/peer-call.mjs 的 callPeer）—— 线级用例。
 *
 * 为什么需要这一组：lib/session-keys.mjs 与 host/server.mjs 两侧早就齐了，
 * host/test/session-transport.test.mjs 也只测了 createSessionClient 这条「合成客户端」路径。
 * 生产上真正在跑的是 callPeer（host/server.mjs、client/cli.mjs、lib/admin.mjs、group-client 都走它），
 * 它此前**一个字节的会话都发不出去**——测出来的绿与线上无关。
 *
 *   W1 接线证据：真 callPeer 对会话能力对端发出 x-peer-enc: v2 + X-Peer-Session + X-Peer-Seq，
 *      响应按 s2c 解封（这条用例在接线之前必红：线上只有 v1）。
 *   W2 hello 404：老对端永久回落 v1，线上仍是 v1 信封（头集合逐字节不变），只记一行 fallback，
 *      第二次调用一个 hello 都不再发。
 *   W3 410 session-expired：丢会话、重握手一次、原请求重试一次并成功（hello 计数 = 2）。
 *   W4 409 session-seq：不重试、不重握手，错误原样抛给调用方。
 *   W5 secret 轮换：同一 baseUrl/senderId 换 secret 必须重新握手，旧会话绝不复用。
 *   W7 非空性 / 对照实验：把管理器钉成 static，同一个会话能力对端立刻只剩 v1
 *      —— 所以 W1 的 `assert.equal(media.headers[ENC_HEADER], ENC_VERSION_SESSION)` 不是恒真断言。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

import { listenOnRandomPort } from '../../test-support/ports.mjs';
import { makeTempStateDir, peerFixture, seedPeers } from './helpers.mjs';
import { createPeerServer } from '../server.mjs';
import {
  ENC_HEADER,
  ENC_VERSION,
  ENC_VERSION_SESSION,
  decryptBytes,
  encryptJson,
} from '../../lib/wire-crypto.mjs';
import {
  SESSION_HELLO_PATH,
  SESSION_ID_HEADER,
  SESSION_SEQ_HEADER,
  deriveSessionKeys,
  generateEphemeral,
  sharedSecret,
} from '../../lib/session-keys.mjs';
import {
  callPeer,
  resetSessionManagers,
  setSessionLogForTests,
  setSessionManagerForTests,
} from '../../client/peer-call.mjs';

const ALPHA = peerFixture('alpha');
const DM_PATH = '/v1/dm/sync';
const DM_BODY = { messages: [] };
const STUB_SID = 'stub-session-0001';
/** v1 请求的线上头集合（逐字节契约）：多一个会话头就说明 v1 路径被动过 */
const V1_HEADERS = ['content-type', 'x-peer-enc', 'x-peer-id', 'x-peer-nonce', 'x-peer-sign', 'x-peer-ts'];

/** 每个用例一套干净的会话表和可控的日志汇（模块级缓存不跨用例继承） */
function isolate(t) {
  const logs = [];
  resetSessionManagers();
  setSessionLogForTests((line) => { logs.push(String(line)); });
  t.after(() => {
    setSessionManagerForTests(null);
    setSessionLogForTests(null);
    resetSessionManagers();
  });
  return logs;
}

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

/** 录下每一次出站请求的线上头与线上体（证据都在这里） */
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

const helloCalls = (calls) => calls.filter((call) => call.url.indexOf(SESSION_HELLO_PATH) >= 0);
const dmCalls = (calls) => calls.filter((call) => call.url.endsWith(DM_PATH));
const fallbackLines = (logs) => logs.filter((line) => line.indexOf('[session] fallback') === 0);

// ---------------------------------------------------------------------------
// W1 · 接线证据（接线之前这条必红）
// ---------------------------------------------------------------------------
test('W1 生产接线：真 callPeer 对会话对端发 v2 + 两个会话头，响应解封', async (t) => {
  isolate(t);
  const stateDir = makeTempStateDir();
  seedPeers(stateDir, [ALPHA]);
  const { server, baseUrl } = await startPeer(t, { stateDir });
  const calls = [];

  const json = await callPeer({
    baseUrl,
    secret: ALPHA.inboundSecret,
    senderId: ALPHA.peerId,
    method: 'POST',
    apiPath: DM_PATH,
    body: DM_BODY,
    fetchImpl: recordingFetch(calls),
  });
  assert.equal(json?.ok, true, '响应体必须真的被解开了');
  assert.equal(Array.isArray(json.messages), true);

  // 线上两帧：hello 走 v1 信封，媒体请求是 v2 + 两个会话头
  const hellos = helloCalls(calls);
  const media = calls.find((call) => call.headers[ENC_HEADER] === ENC_VERSION_SESSION);
  assert.equal(hellos.length, 1, '首次调用要握手一次');
  assert.equal(hellos[0].headers[ENC_HEADER], ENC_VERSION, '握手自己必须走 v1 静态信封');
  assert.ok(media, 'W7 非空性：callPeer 必须真的发出 v2 请求（接线前这里是 undefined）');
  assert.equal(media.headers[ENC_HEADER], ENC_VERSION_SESSION);
  const sid = String(media.headers[SESSION_ID_HEADER] ?? '');
  assert.ok(sid.length >= 8, 'v2 请求必须带 X-Peer-Session');
  assert.equal(media.headers[SESSION_SEQ_HEADER], '1', 'v2 请求必须带 X-Peer-Seq');
  // 线上体是会话密文，不是明文 JSON
  assert.equal(media.body.toString('utf8').indexOf('messages'), -1);

  // 响应也是 v2（不是静态信封），且 sid/seq 一致
  const wire = JSON.parse(media.responseText);
  assert.equal(wire.enc, ENC_VERSION_SESSION);
  assert.equal(wire.sid, sid);
  assert.equal(wire.seq, 1);

  // 服务端：一条会话，表主就是签名证明的那个身份
  assert.equal(server.sessionTransport.size(), 1);
  const record = server.sessionTransport.peek(sid);
  assert.equal(record.peerId, ALPHA.peerId);
  assert.equal(record.lastSeqC2S, 1);
});

test('W1b established 行与 server 同形，且不含任何密钥材料', async (t) => {
  const logs = isolate(t);
  const stateDir = makeTempStateDir();
  seedPeers(stateDir, [ALPHA]);
  const { baseUrl } = await startPeer(t, { stateDir });
  const calls = [];
  await callPeer({
    baseUrl, secret: ALPHA.inboundSecret, senderId: ALPHA.peerId,
    method: 'POST', apiPath: DM_PATH, body: DM_BODY, fetchImpl: recordingFetch(calls),
  });
  const sid = String(calls.find((call) => call.headers[ENC_HEADER] === ENC_VERSION_SESSION)?.headers[SESSION_ID_HEADER]);
  const line = logs.find((entry) => entry.indexOf('[session] established') === 0) ?? '';
  assert.equal(line, '[session] established peer=' + ALPHA.peerId.slice(0, 8)
    + ' sid=' + sid.slice(0, 8) + ' ttl=300s');
  assert.equal(line.indexOf(ALPHA.inboundSecret), -1, '日志不得出现 secret');
});

// ---------------------------------------------------------------------------
// W2 · hello 404 → 永久 v1（老对端不能被新版本打死）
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

test('W2 hello 404：v1 照旧、只记一行 fallback、第二次不再握手', async (t) => {
  const logs = isolate(t);
  const stateDir = makeTempStateDir();
  seedPeers(stateDir, [ALPHA]);
  const { baseUrl } = await startPeer(t, { stateDir });
  const proxy = await startHello404Proxy(t, baseUrl);
  const calls = [];
  const send = () => callPeer({
    baseUrl: proxy.baseUrl,
    secret: ALPHA.inboundSecret,
    senderId: ALPHA.peerId,
    method: 'POST',
    apiPath: DM_PATH,
    body: DM_BODY,
    fetchImpl: recordingFetch(calls),
  });

  const first = await send();
  assert.equal(first?.ok, true, '404 之后 v1 必须照旧可用');
  const v1 = dmCalls(calls);
  assert.equal(v1.length, 1);
  assert.equal(v1[0].headers[ENC_HEADER], ENC_VERSION, '回落必须是 v1 信封');
  // K2：v1 请求的头集合逐字节不变（没有任何会话头漏进来）
  assert.deepEqual(Object.keys(v1[0].headers).sort(), V1_HEADERS);
  // 线上就是静态密文：用静态密钥解得开，明文不直接出现
  assert.deepEqual(
    JSON.parse(decryptBytes(ALPHA.inboundSecret, v1[0].body.toString('utf8')).toString('utf8')),
    DM_BODY,
  );
  assert.equal(helloCalls(calls).length, 1);

  const second = await send();
  assert.equal(second?.ok, true);
  assert.equal(proxy.hits.hello, 1, '永久 v1：第二次调用一个 hello 都不发');
  assert.equal(dmCalls(calls).length, 2);
  assert.deepEqual(fallbackLines(logs), ['[session] fallback peer=alpha reason=404']);
});

// ---------------------------------------------------------------------------
// W3 · 410 session-expired → 重握手一次 + 重试一次
// ---------------------------------------------------------------------------
test('W3 410 session-expired：丢会话、重握手一次、原请求重试一次成功', async (t) => {
  const logs = isolate(t);
  const stateDir = makeTempStateDir();
  seedPeers(stateDir, [ALPHA]);
  // TTL 压到服务端允许的最小值 1s：过期是惰性判定的，睡过去就自然 410
  const { server, baseUrl, logs: serverLogs } = await startPeer(t, { stateDir, sessionTtlMs: 1000 });
  const calls = [];
  const send = () => callPeer({
    baseUrl, secret: ALPHA.inboundSecret, senderId: ALPHA.peerId,
    method: 'POST', apiPath: DM_PATH, body: DM_BODY, fetchImpl: recordingFetch(calls),
  });

  assert.equal((await send())?.ok, true);
  await sleep(1200);
  // 第二条调用：会话已在服务端过期 → 410 → 客户端重握手 → 原请求重试
  assert.equal((await send())?.ok, true);

  assert.equal(helloCalls(calls).length, 2, '重握手恰好一次');
  const dm = dmCalls(calls);
  assert.equal(dm.length, 3, '2 次调用 + 1 次重试（只重试一次）');
  assert.ok(dm[1].responseText.indexOf('session-expired') >= 0, '第一次 v2 请求必须真的吃到 410');
  assert.equal(JSON.parse(dm[2].responseText).enc, ENC_VERSION_SESSION);
  assert.notEqual(dm[2].headers[SESSION_ID_HEADER], dm[1].headers[SESSION_ID_HEADER], '重试用的是新会话');
  assert.equal(dm[2].headers[SESSION_SEQ_HEADER], '1', '新会话的 seq 从 1 重新开始');
  assert.equal(server.sessionTransport.size(), 1);
  // 服务端留痕：过期是惰性判定的，正好落在第二条 v2 请求上
  assert.ok(
    serverLogs.some((line) => line.indexOf('[session] expired peer=alpha sid=') === 0 && line.endsWith('reason=ttl')),
    serverLogs.join('\n'),
  );
});

// ---------------------------------------------------------------------------
// W4 · 409 session-seq → 不重试、原样抛
// ---------------------------------------------------------------------------
/** 只会握手成功、之后一律 409 的极简对端（真 host 在重放时的行为） */
async function startReplay409Stub(t) {
  const hits = { hello: 0, v2: 0 };
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    const pathname = String(req.url ?? '/').split('?')[0];
    if (pathname === SESSION_HELLO_PATH) {
      hits.hello += 1;
      const body = JSON.parse(decryptBytes(ALPHA.inboundSecret, raw.toString('utf8')).toString('utf8'));
      const ephemeral = generateEphemeral();
      const snonce = randomBytes(32);
      deriveSessionKeys({
        shared: sharedSecret(ephemeral.privateKey, Buffer.from(String(body.eph), 'base64url')),
        cnonce: Buffer.from(String(body.cnonce), 'base64url'),
        snonce,
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        enc: ENC_VERSION,
        data: encryptJson(ALPHA.inboundSecret, {
          ok: true,
          sid: STUB_SID,
          eph: ephemeral.publicKey.toString('base64url'),
          snonce: snonce.toString('base64url'),
        }),
      }));
      return;
    }
    if (String(req.headers[ENC_HEADER] ?? '') === ENC_VERSION_SESSION) {
      hits.v2 += 1;
      res.writeHead(409, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'session-seq' }));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'not-found' }));
  });
  const info = await listenOnRandomPort(server, '127.0.0.1');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { baseUrl: info.url, hits };
}

test('W4 409 session-seq：不重试、不重握手，错误原样抛给调用方', async (t) => {
  const logs = isolate(t);
  const stub = await startReplay409Stub(t);
  await assert.rejects(
    () => callPeer({
      baseUrl: stub.baseUrl,
      secret: ALPHA.inboundSecret,
      senderId: ALPHA.peerId,
      method: 'POST',
      apiPath: DM_PATH,
      body: DM_BODY,
    }),
    (error) => {
      assert.equal(error.status, 409);
      assert.equal(error.code, 'session-seq');
      assert.equal(error.message, '409 session-seq');
      return true;
    },
  );
  assert.equal(stub.hits.hello, 1, '409 不触发重握手');
  assert.equal(stub.hits.v2, 1, '409 不触发重试');
  assert.deepEqual(fallbackLines(logs), [], '409 不是回落路径，不许记 fallback');
});

// ---------------------------------------------------------------------------
// W5 · secret 轮换 → 不重用旧会话
// ---------------------------------------------------------------------------
test('W5 换 secret：同一 baseUrl/senderId 必须重新握手，旧会话不复用', async (t) => {
  const logs = isolate(t);
  const stateDir = makeTempStateDir();
  seedPeers(stateDir, [ALPHA]);
  const { server, baseUrl } = await startPeer(t, { stateDir });
  const calls = [];
  const send = (secret) => callPeer({
    baseUrl, secret, senderId: ALPHA.peerId,
    method: 'POST', apiPath: DM_PATH, body: DM_BODY, fetchImpl: recordingFetch(calls),
  });

  assert.equal((await send(ALPHA.inboundSecret))?.ok, true);
  assert.equal(helloCalls(calls).length, 1);

  // 同一对端的 secret 被轮换：会话必须重新协商，而不是拿旧 sid 继续说话
  const rotated = ALPHA.inboundSecret + '-rotated';
  let rejected = null;
  try {
    await send(rotated);
  } catch (error) {
    rejected = error;
  }
  assert.ok(rejected, '旧 secret 之外的密钥必须被对端拒绝（这里只为证明它真的又握了一次手）');
  assert.ok(Number(rejected.status) >= 400);
  assert.equal(helloCalls(calls).length, 2, '新 secret 必须重新握手（复用旧会话就不会有第二个 hello）');
  const last = calls[calls.length - 1];
  assert.equal(last.headers[ENC_HEADER], ENC_VERSION, '握手失败后本次回落 v1，而不是沿用旧会话');
  assert.ok(
    fallbackLines(logs).some((line) => /^\[session\] fallback peer=alpha reason=http-\d{3}$/.test(line)),
    fallbackLines(logs).join('\n'),
  );
  assert.equal(server.sessionTransport.size(), 1, '第一把 secret 的会话不受影响');
});

// ---------------------------------------------------------------------------
// W7 · 非空性对照实验
// ---------------------------------------------------------------------------
test('W7 对照实验：把管理器钉成 static，同一台会话能力对端只剩 v1', async (t) => {
  isolate(t);
  const stateDir = makeTempStateDir();
  seedPeers(stateDir, [ALPHA]);
  const { baseUrl } = await startPeer(t, { stateDir });
  // 注入一个永远 static 的管理器：服务器本身仍完全支持会话
  setSessionManagerForTests(() => ({
    mode: () => 'static',
    session: () => null,
    stats: () => ({ mode: 'static', sid: null, nextSeq: 0, handshakes: 0, fallbacks: 0 }),
    remember() { throw new Error('static 管理器不该被记住会话'); },
    forget() {},
    pinStatic() {},
    countFallback() {},
  }));
  const calls = [];
  const json = await callPeer({
    baseUrl, secret: ALPHA.inboundSecret, senderId: ALPHA.peerId,
    method: 'POST', apiPath: DM_PATH, body: DM_BODY, fetchImpl: recordingFetch(calls),
  });
  assert.equal(json?.ok, true, 'static 模式下 v1 仍然工作');
  assert.equal(calls.length, 1, 'static 模式连握手都不发');
  assert.equal(calls[0].headers[ENC_HEADER], ENC_VERSION);
  assert.deepEqual(Object.keys(calls[0].headers).sort(), V1_HEADERS);
  // 同一台服务器、同样的参数，只差一个管理器状态：W1 的 v2 断言因此不是恒真
  assert.equal(calls.filter((call) => call.headers[ENC_HEADER] === ENC_VERSION_SESSION).length, 0);
});

test('W8 log 选项优先于全局汇：host/server.mjs 用它把 [session] 行进插件日志', async (t) => {
  const logs = isolate(t);
  const stateDir = makeTempStateDir();
  seedPeers(stateDir, [ALPHA]);
  const { baseUrl } = await startPeer(t, { stateDir });
  const proxy = await startHello404Proxy(t, baseUrl);
  const ownLog = [];
  const out = await callPeer({
    baseUrl: proxy.baseUrl,
    secret: ALPHA.inboundSecret,
    senderId: ALPHA.peerId,
    method: 'POST',
    apiPath: DM_PATH,
    body: DM_BODY,
    log: (line) => { ownLog.push(String(line)); },
  });
  assert.equal(out?.ok, true);
  assert.deepEqual(ownLog, ['[session] fallback peer=alpha reason=404'],
    '给了 log 就必须写它');
  assert.deepEqual(logs, [], '给了 log 就不该再写全局汇（否则同一行会重复）');
});

test('W9 hello 应答但不合法（crypto）：永久钉成 v1，之后一次探测都不再发', async (t) => {
  const logs = isolate(t);
  const stateDir = makeTempStateDir();
  seedPeers(stateDir, [ALPHA]);
  const { baseUrl } = await startPeer(t, { stateDir });
  // 假对端：hello 回 200 + 一段不是会话响应的 JSON（0.13 时代的兜底路由就是这个形状）
  let helloHits = 0;
  const proxy = http.createServer((req, res) => {
    const path = new URL(req.url, 'http://127.0.0.1').pathname;
    if (path === '/v1/session/hello') {
      helloHits += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, note: 'not-a-session' }));
      return;
    }
    const target = new URL(req.url, baseUrl);
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const up = await fetch(target, { method: req.method, headers: { ...req.headers, host: undefined }, body: Buffer.concat(chunks) });
      const body = Buffer.from(await up.arrayBuffer());
      res.writeHead(up.status, { 'Content-Type': up.headers.get('content-type') ?? 'application/json' });
      res.end(body);
    });
  });
  const info = await listenOnRandomPort(proxy);
  t.after(() => new Promise((resolve) => { proxy.close(() => resolve()); }));

  const send = () => callPeer({
    baseUrl: info.url,
    secret: ALPHA.inboundSecret,
    senderId: ALPHA.peerId,
    method: 'POST',
    apiPath: DM_PATH,
    body: DM_BODY,
  });
  assert.equal((await send())?.ok, true, 'crypto 回落之后 v1 必须照旧可用');
  const afterFirst = helloHits;
  assert.equal((await send())?.ok, true);
  assert.equal(helloHits, afterFirst, 'crypto 属于「这个对端说不出 v2」→ 永久 v1，不再探测');
  assert.deepEqual(fallbackLines(logs), ['[session] fallback peer=alpha reason=crypto']);
});

test('W10 群平面不走会话层：/v1/group/* 一个 hello 都不发', async (t) => {
  isolate(t);
  const stateDir = makeTempStateDir();
  seedPeers(stateDir, [ALPHA]);
  const { baseUrl } = await startPeer(t, { stateDir });
  let helloHits = 0;
  const seen = [];
  const fetchImpl = async (url, init = {}) => {
    const path = new URL(String(url)).pathname;
    if (path === '/v1/session/hello') { helloHits += 1; }
    seen.push(path);
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  await callPeer({
    baseUrl, secret: ALPHA.inboundSecret, senderId: ALPHA.peerId,
    method: 'POST', apiPath: '/v1/group/notes', body: { hello: 1 }, fetchImpl,
  });
  assert.equal(helloHits, 0, '群路由不协商会话（服务端群密钥信封优先）');
  assert.deepEqual(seen, ['/v1/group/notes']);
});
