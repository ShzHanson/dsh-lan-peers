/**
 * 0.14.0-alpha：对端**点名** agent preset（决定 D1/D2/D3）。
 *
 * 覆盖：
 *   1. /v1/ask 的校验顺序与两种错误信封（形状错 400 / 策略拒 403 preset-not-allowed）；
 *   2. preset 真的到达 runner（ctx runner 的 controller.create、dsh runner 的 session/create RPC）；
 *   3. /v1/answer 的答复信封带 preset + presetSource（request / default）；
 *   4. 工具面把 preset 带出去、并把实际档写进正文。
 *
 * 非空性（mutation proofs）：
 *   · P1「空白名单 + 带 preset = 403，且 runner 一次都没被问」——
 *     若空白名单时悄悄回落到默认档，res.status/seen.length 两条断言必红。
 *   · P3「没点名 = presetSource:'default'」—— 若 presetSource 恒为 'request'，这条必红。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { createRunner, normalizeAskPresets } from '../server.mjs';
import { createAdmin } from '../../lib/admin.mjs';
import { createCtxRunner } from '../../lib/runner-ctx.mjs';
import { createDshRunner } from '../../lib/runner-dsh.mjs';
import { createLanPeerTools } from '../../lib/tools.mjs';
import { makeTempStateDir, peerFixture, pollAnswer, request, seedPeers, startServer } from './helpers.mjs';

/** 两个节点互相成为对端（跳过配对流程） */
function linkPair(a, b) {
  const aId = a.server.store.instanceId;
  const bId = b.server.store.instanceId;
  const aToB = 'k-' + aId.slice(0, 6) + '-to-' + bId.slice(0, 6);
  const bToA = 'k-' + bId.slice(0, 6) + '-to-' + aId.slice(0, 6);
  seedPeers(a.stateDir, [peerFixture(bId, { name: 'B', secret: aToB, inboundSecret: bToA, baseUrl: b.baseUrl })]);
  seedPeers(b.stateDir, [peerFixture(aId, { name: 'A', secret: bToA, inboundSecret: aToB, baseUrl: a.baseUrl })]);
  return { aId, bId, aToB, bToA };
}

/** A 以签名 + 信封的身份向 B 发一条 /v1/ask（preset 只在给了才出现） */
function askAs(baseUrl, { peerId, secret, requestId, prompt, preset }) {
  return request(baseUrl, {
    method: 'POST',
    path: '/v1/ask',
    peerId,
    secret,
    encrypt: true,
    body: { requestId, prompt, ...(preset === undefined ? {} : { preset }) },
  });
}

const pollAnswerOf = (baseUrl, { sessionId, peerId, secret }) =>
  pollAnswer(baseUrl, { sessionId, peerId, secret, timeoutMs: 5000 });

/** 记账假执行侧：问到的每一次 options 都留痕（P2 断言「到底是哪个值到了 runner」） */
function countingRunner() {
  const runner = createRunner({ delayMs: 1 });
  const seen = [];
  const ask = runner.ask.bind(runner);
  runner.ask = async (prompt, options) => {
    seen.push({ prompt: String(prompt), options });
    return ask(prompt, options);
  };
  return { runner, seen };
}

async function pairWith(t, overrides = {}) {
  const b = await startServer(t, { allowRemotePrompts: true, ...overrides });
  const a = await startServer(t, { allowRemotePrompts: true });
  const ids = linkPair(a, b);
  return { a, b, ...ids };
}

// ---------------------------------------------------------------------------
// P1 · 白名单为空（决定 D1 的默认）：带 preset 一律 403，且不建会话
// ---------------------------------------------------------------------------

test('P1 空白名单 + 请求带 preset：403 preset-not-allowed，runner 一次都没被问', async (t) => {
  const { runner, seen } = countingRunner();
  const { b, aId, aToB } = await pairWith(t, { runner });

  const res = await askAs(b.baseUrl, {
    peerId: aId,
    secret: aToB,
    requestId: 'r-p1',
    prompt: '用 reviewer 档跑',
    preset: 'reviewer',
  });
  assert.equal(res.status, 403, res.text);
  assert.deepEqual(res.json, { error: 'preset-not-allowed' });
  // 铁律：被拒的 preset **不得**悄悄回落到默认档（回落了这里就有一条记录）
  assert.equal(seen.length, 0, '被拒的请求不得创建会话');
  assert.equal(b.server.sessions.size, 0, 'host 侧也不许留会话记录');

  // 不带 preset 的同一台节点照旧：没点名就有默认档，202
  const plain = await askAs(b.baseUrl, { peerId: aId, secret: aToB, requestId: 'r-p1b', prompt: '默认档' });
  assert.equal(plain.status, 202, plain.text);
  assert.equal(seen.length, 1);
});

// ---------------------------------------------------------------------------
// P2 · 白名单里的 preset：真的到 runner，回包 presetSource='request'
// ---------------------------------------------------------------------------

test('P2 白名单内的 preset：会话按该 preset 建，回包与答复都是 preset=reviewer/request', async (t) => {
  const { runner, seen } = countingRunner();
  const { b, aId, aToB } = await pairWith(t, { runner, askPresets: ['reviewer'] });

  const res = await askAs(b.baseUrl, {
    peerId: aId,
    secret: aToB,
    requestId: 'r-p2',
    prompt: '带档跑一次',
    preset: 'reviewer',
  });
  assert.equal(res.status, 202, res.text);
  assert.equal(res.json.preset, 'reviewer');
  assert.equal(res.json.presetSource, 'request');
  // 到达 runner 的就是这一个值，且只带这一个选项（没点名 workspace/permission/sessionId）
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].options, { preset: 'reviewer' });
  // 假的 MemoryRunner 真的按它建了会话（不是只回一句话）
  assert.equal(b.server.sessions.get(res.json.sessionId).preset, 'reviewer');
});

test('P2b /v1/answer 的答复信封带 preset + presetSource（点名这一问）', async (t) => {
  const { b, aId, aToB } = await pairWith(t, { askPresets: ['reviewer'] });
  const res = await askAs(b.baseUrl, {
    peerId: aId, secret: aToB, requestId: 'r-p2b', prompt: '答复里要有档', preset: 'reviewer',
  });
  assert.equal(res.status, 202, res.text);
  const answer = await pollAnswerOf(b.baseUrl, { sessionId: res.json.sessionId, peerId: aId, secret: aToB });
  assert.equal(answer.status, 'done');
  assert.equal(answer.preset, 'reviewer');
  assert.equal(answer.presetSource, 'request');
});

// ---------------------------------------------------------------------------
// P3 · 没点名：本机默认档，presetSource='default'（旧行为不变）
// ---------------------------------------------------------------------------

test("P3 请求不带 preset：本机默认档，presetSource='default'，202 回包一个键都不多", async (t) => {
  const { runner, seen } = countingRunner();
  const { b, aId, aToB } = await pairWith(t, { runner, askPresets: ['reviewer'], agentPreset: 'standard' });

  const res = await askAs(b.baseUrl, { peerId: aId, secret: aToB, requestId: 'r-p3', prompt: '默认' });
  assert.equal(res.status, 202, res.text);
  // 旧客户端的 202 回包必须一字不差（既有契约）
  assert.deepEqual(Object.keys(res.json).sort(), ['dmSessionId', 'reused', 'sessionId']);
  const answer = await pollAnswerOf(b.baseUrl, { sessionId: res.json.sessionId, peerId: aId, secret: aToB });
  assert.equal(answer.status, 'done');
  assert.equal(answer.preset, 'standard');
  assert.equal(answer.presetSource, 'default', "presetSource 恒为 'request' 时这条必红");
  // 没点名 = 调用形状与以前一模一样（连 options 都不传）
  assert.equal(seen[0].options, undefined);
});

// ---------------------------------------------------------------------------
// P4 · 形状错 = 400；形状对但不在白名单 = 403。都不许崩、都不建会话
// ---------------------------------------------------------------------------

test('P4 preset 形状错（超 32 字符 / 空串 / 非字符串）= 400 bad-request，绝不崩', async (t) => {
  const { runner, seen } = countingRunner();
  const { b, aId, aToB } = await pairWith(t, { runner, askPresets: ['reviewer'] });

  const bad = [
    { label: '超长', value: 'a'.repeat(33) },
    { label: '空串', value: '' },
    { label: '空白串', value: '   ' },
    { label: '非字符串', value: 42 },
    { label: '数组', value: ['reviewer'] },
  ];
  for (const item of bad) {
    const res = await askAs(b.baseUrl, {
      peerId: aId, secret: aToB, requestId: 'r-p4-' + item.label, prompt: 'x', preset: item.value,
    });
    assert.equal(res.status, 400, item.label + ' → ' + res.text);
    assert.deepEqual(res.json, { error: 'bad-request' }, item.label);
  }
  assert.equal(seen.length, 0, '形状错的一律不建会话');

  // 形状对但不在白名单 → 403（不是 400，也不是回落默认档）
  const denied = await askAs(b.baseUrl, {
    peerId: aId, secret: aToB, requestId: 'r-p4-denied', prompt: 'x', preset: 'nope',
  });
  assert.equal(denied.status, 403);
  assert.deepEqual(denied.json, { error: 'preset-not-allowed' });
  assert.equal(seen.length, 0);

  // 32 字符整好等于上限：形状合法（这里是白名单外的名字 → 403，不是 400）
  const edge = await askAs(b.baseUrl, {
    peerId: aId, secret: aToB, requestId: 'r-p4-edge', prompt: 'x', preset: 'b'.repeat(32),
  });
  assert.equal(edge.status, 403, edge.text);
});

test('P4b 非法 preset 不消耗对端令牌桶（被拒的请求不该被扣配额）', async (t) => {
  const { b, aId, aToB } = await pairWith(t, {});
  const before = b.server.config.askRateLimit;
  for (let i = 0; i < 5; i++) {
    const res = await askAs(b.baseUrl, {
      peerId: aId, secret: aToB, requestId: 'r-p4b-' + i, prompt: 'x', preset: 'nope',
    });
    assert.equal(res.status, 403);
  }
  // 5 次被拒之后仍然能正常开工：令牌桶要么没启用，要么一次都没被扣
  const ok = await askAs(b.baseUrl, { peerId: aId, secret: aToB, requestId: 'r-p4b-ok', prompt: 'x' });
  assert.equal(ok.status, 202, 'preset 被拒的请求不该把对端的配额吃掉（启用时=' + before + '）');
});

// ---------------------------------------------------------------------------
// preset 怎么到 session create：两个 runner 各一条（决定 D2/Q2）
// ---------------------------------------------------------------------------

test('Q2 ctx runner：点名的 preset 进 controller.create({agentPreset})，并如实回报来源', async () => {
  const created = [];
  const controller = {
    async create(options) { created.push(options); return { sessionId: 'ctx-' + created.length }; },
    async prompt() {},
    async list() { return { items: [] }; },
  };
  const runner = createCtxRunner(controller, { workspace: process.cwd(), agentPreset: 'standard' });

  const named = await runner.ask('hi', { preset: 'reviewer' });
  assert.deepEqual(created[0], { cwd: process.cwd(), agentPreset: 'reviewer' });
  assert.equal(named.preset, 'reviewer');
  assert.equal(named.presetSource, 'request');

  // 没点名：构造时那一个，键集合不多不少
  const plain = await runner.ask('hi', {});
  assert.deepEqual(created[1], { cwd: process.cwd(), agentPreset: 'standard' });
  assert.equal(plain.preset, undefined, '没点名时不多出 preset 键');

  // 点名 preset 不复用旧会话（preset 只在 create 时生效，续上去就是悄悄没生效）
  const again = await runner.ask('hi', { sessionId: named.sessionId, preset: 'reviewer' });
  assert.equal(again.reused, false);
  assert.deepEqual(created[2], { cwd: process.cwd(), agentPreset: 'reviewer' });
});

test('Q2 dsh runner：session/create 的 request 里带 agentPreset（这条 RPC 收得了，所以不降级成拒绝）', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    if (!String(url).includes('/api/')) {
      return { ok: true, status: 200, headers: { getSetCookie: () => ['dsh_session=abc; Path=/'], get: () => null } };
    }
    const method = String(url).split('/api/')[1];
    const args = JSON.parse(init.body).payload.args;
    calls.push({ method, args });
    const value = method === 'session/create' ? { sessionId: 'dsh-1' } : {};
    return { ok: true, status: 200, json: async () => ({ result: { ok: true, value } }) };
  };
  // token 文件必须真的存在：mintCookie 先读它，读不到就直接抛
  const tokenFile = path.join(makeTempStateDir('dsh-ask-preset-token-'), 'web.token');
  fs.writeFileSync(tokenFile, 'test-token\n');
  const runner = createDshRunner({ baseUrl: 'http://dsh.invalid', tokenFile, agentPreset: 'standard', fetchImpl });

  const out = await runner.ask('hi', { preset: 'reviewer' });
  const create = calls.find((call) => call.method === 'session/create');
  assert.ok(create, '必须真的调了 session/create');
  assert.equal(create.args.request.agentPreset, 'reviewer');
  assert.equal(out.preset, 'reviewer');
  assert.equal(out.presetSource, 'request');

  // 点名 preset 时不续聊：只新建
  calls.length = 0;
  await runner.ask('hi', { sessionId: 'old-1', preset: 'reviewer' });
  assert.equal(calls.some((call) => call.method === 'session/prompt' && call.args.request.sessionId === 'old-1'), false);
  assert.ok(calls.some((call) => call.method === 'session/create'));
});

// ---------------------------------------------------------------------------
// 配置归一化（决定 D1 的白名单口径）
// ---------------------------------------------------------------------------

test('config.askPresets：trim/去空/去重/单条 ≤32/最多 16 条，缺省 []', () => {
  assert.deepEqual(normalizeAskPresets(undefined), []);
  assert.deepEqual(normalizeAskPresets(null), []);
  assert.deepEqual(normalizeAskPresets([]), []);
  assert.deepEqual(normalizeAskPresets('solo'), ['solo']);
  assert.deepEqual(
    normalizeAskPresets([' reviewer ', 'reviewer', '', '   ', 42, null, 'a'.repeat(33), 'reader']),
    ['reviewer', 'reader'],
  );
  const many = Array.from({ length: 40 }, (_, i) => 'p' + i);
  assert.equal(normalizeAskPresets(many).length, 16);
});

// ---------------------------------------------------------------------------
// 工具面（决定 D3）：lan_peer_ask 的 preset 真的上线，答复里说清用的是哪个档
// ---------------------------------------------------------------------------

test('D3 lan_peer_ask --preset：请求体带 preset，返回正文写 preset/reviewer（source=request）', async (t) => {
  const { runner, seen } = countingRunner();
  const { a } = await pairWith(t, { runner, askPresets: ['reviewer'] });
  // 工具读的是自己那份 peers.json：把 A 的身份喂给它（密钥与 A→B 同一条）
  const tools = await createLanPeerTools(
    { stateDir: a.stateDir, answerWaitMs: 1000 },
    { defineTool: (spec) => spec },
  );
  const askTool = tools.find((tool) => tool.name === 'lan_peer_ask');
  const out = await askTool.execute({ peer: 'B', prompt: '工具带档', timeout_sec: 5, preset: 'reviewer' });
  assert.equal(out.status, 'done', JSON.stringify(out).slice(0, 200));
  assert.equal(out.preset, 'reviewer');
  assert.equal(out.presetSource, 'request');
  assert.match(out.text, /preset=reviewer（source=request）/);
  assert.equal(seen[0].options.preset, 'reviewer');
});

// ---------------------------------------------------------------------------
// F2 · 两条 1:1 出手点的**线上报文**（决定 D2）：群 /task 转派 与 面板 dm 派单
// ---------------------------------------------------------------------------

/** 回环 admin 请求（与面板同一个 handle 入口，两道门都要过） */
function makeResponse() {
  return {
    status: 0,
    headers: {},
    body: '',
    setHeader(key, value) { this.headers[key] = value; },
    writeHead(status, headers) { this.status = status; Object.assign(this.headers, headers || {}); },
    write(chunk) { this.body += chunk; return true; },
    end(chunk) { if (chunk) this.body += chunk; if (!this.status) this.status = 200; },
    once() {},
    on() {},
  };
}

function makeRequest(method, apiPath, payload, admin) {
  const chunks = payload === undefined ? [] : [Buffer.from(JSON.stringify(payload))];
  const token = admin && typeof admin.token === 'string' ? admin.token : '';
  const req = {
    method,
    url: apiPath,
    socket: { remoteAddress: '127.0.0.1', setNoDelay() {} },
    headers: {
      host: '127.0.0.1:7788',
      'content-type': 'application/json',
      'content-length': String(chunks[0]?.length ?? 0),
      ...(token === '' ? {} : { 'x-lan-peers-token': token }),
    },
    on() { return req; },
    once() { return req; },
    async *[Symbol.asyncIterator]() { for (const chunk of chunks) yield chunk; },
  };
  return req;
}

async function hit(admin, method, apiPath, payload) {
  const res = makeResponse();
  const handled = await admin.handle(makeRequest(method, apiPath, payload, admin), res, new URL('http://127.0.0.1' + apiPath));
  let json = null;
  try { json = JSON.parse(res.body); } catch { json = null; }
  return { handled, status: res.status, json };
}

const until = async (predicate, ms = 3000) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return predicate();
};

test('F2 群 /task @B --preset reviewer：转派报文带 preset=reviewer；没有记号时一个键都不带', async (t) => {
  const { runner, seen } = countingRunner();
  const { a, bId } = await pairWith(t, { runner, askPresets: ['reviewer'] });
  const members = [{ peerId: bId, name: 'B', online: true }];
  const posted = [];
  const groupApi = {
    enabled: true,
    isHub: true,
    state: () => ({ groupId: 'g-1', name: 'default', members, messages: [], lastSeq: 0 }),
    post: ({ kind, text }) => { posted.push({ kind, text }); return { seq: posted.length, ts: 1_700_000_000_000 }; },
  };
  const admin = createAdmin({ server: a.server, nameOf: () => 'A', rename: (name) => name, groupApi });

  const named = await hit(admin, 'POST', '/api/lan-peers/group/post', {
    kind: 'chat', text: '/task @B --preset reviewer 收日志',
  });
  assert.equal(named.status, 200, JSON.stringify(named.json));
  assert.equal(await until(() => seen.length === 1), true, '必须真的转派出去');
  // **非空性**：群路径一旦又把 preset 丢了（或没解析出来），这两条必红
  assert.equal(seen[0].options.preset, 'reviewer', '转派报文里必须带着点名的那一档');
  assert.deepEqual(seen[0].options, { preset: 'reviewer' });
  assert.equal(seen[0].prompt, '收日志', '指令里的记号不能被当正文发出去');

  const plain = await hit(admin, 'POST', '/api/lan-peers/group/post', { kind: 'chat', text: '/task @B 收日志' });
  assert.equal(plain.status, 200, JSON.stringify(plain.json));
  assert.equal(await until(() => seen.length === 2), true, '第二条也要真的转派出去');
  // 不点名：报文里根本没有 preset 这个键（同一对端会续聊，所以 options 里可能有 sessionId ——
  // 那是既有行为，与 preset 无关；这里只钉「有没有 preset 键」这件事）
  assert.equal(seen[1].options === undefined || !('preset' in seen[1].options), true, '没有记号时不许出现 preset 键');
  // 两帖各一条 system 回执：仍然是「一次派单一条回执」的老语义
  assert.equal(posted.filter((item) => item.kind === 'system').length, 2);
});

test('F2b 面板 dm/send 点名 preset：到达对端的报文带 preset；不点名时入参与以前一致', async (t) => {
  const { runner, seen } = countingRunner();
  const { a, bId } = await pairWith(t, { runner, askPresets: ['reviewer'] });
  const admin = createAdmin({ server: a.server, nameOf: () => 'A', rename: (name) => name });

  const named = await hit(admin, 'POST', '/api/lan-peers/dm/send', { peerId: bId, text: '带档派单', preset: 'reviewer' });
  assert.equal(named.status, 200, JSON.stringify(named.json));
  assert.equal(seen.length, 1, '对端必须真的收到这一问');
  assert.equal(seen[0].options.preset, 'reviewer', '非空性：dm 路由把 preset 丢了这里必红');
  assert.deepEqual(seen[0].options, { preset: 'reviewer' });

  const plain = await hit(admin, 'POST', '/api/lan-peers/dm/send', { peerId: bId, text: '默认档派单' });
  assert.equal(plain.status, 200, JSON.stringify(plain.json));
  assert.equal(seen.length, 2);
  assert.equal(seen[1].options === undefined || !('preset' in seen[1].options), true, '不点名时 dm.send 的入参里不许出现 preset 键');
});
