/**
 * 0.15.0-α（决定 P1）：派单方点名对端会话的**模型与思考强度**。
 *
 * 覆盖：
 *   1. /v1/ask 的两种错误信封（形状错 400 / 策略拒 403 model-not-allowed），且被拒时不建会话；
 *   2. 两张白名单取并集（全局 askModels ∪ 每对端 askModelsByPeer），支持 provider/* 与 *；
 *   3. 五元身份：模型/强度不同 → 不复用、走新会话，回执 reuseReason=model-mismatch；
 *   4. 模型/强度真的到达 runner，回执照 runner 回报的实际生效值；
 *   5. /v1/answer 的答复信封也带模型（只有点名的那一问）；
 *   6. 纯函数层：tripleDifference / sessionTripleKey 的老键形状不变、model-mismatch 的词表。
 *
 * 探针背书（真机）：selectModel 不需要先 resume，且会话级持久 —— 这里只钉 host 侧契约，
 * RPC 时序由 lib/runner-dsh-model.test.mjs 用桩钉住。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { askModelAllowed, askModelsForPeer, createRunner, isEffortId, isModelSpec, normalizeAskModels, normalizeAskModelsByPeer } from '../server.mjs';
import {
  SESSION_ACTION_NEW,
  SESSION_ACTION_REUSE,
  SESSION_REUSE_REASONS,
  decideSessionAction,
  normalizeEffortKey,
  normalizeModelKey,
  sameSessionTriple,
  sessionTripleKey,
  tripleDifference,
} from '../../lib/session-reuse.mjs';
import { createLanPeerTools } from '../../lib/tools.mjs';
import { peerFixture, pollAnswer, request, seedPeers, startServer } from './helpers.mjs';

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

function askAs(baseUrl, { peerId, secret, requestId, prompt, model, reasoningEffort }) {
  return request(baseUrl, {
    method: 'POST',
    path: '/v1/ask',
    peerId,
    secret,
    encrypt: true,
    body: {
      requestId,
      prompt,
      ...(model === undefined ? {} : { model }),
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    },
  });
}

/**
 * 会如实回报模型的假执行侧：MemoryRunner 记住会话（复用以它为锚），
 * 外面包一层「点名了模型就把实际生效的那一组回报上去」。
 */
function modelRunner() {
  const runner = createRunner({ delayMs: 1 });
  const seen = [];
  const base = runner.ask.bind(runner);
  runner.ask = async (prompt, options) => {
    seen.push({ prompt: String(prompt), options: options === undefined ? undefined : { ...options } });
    const out = await base(prompt, options);
    const wanted = options?.model;
    if (!wanted || typeof wanted !== 'object') return out;
    const reportShape = typeof out === 'string' ? { sessionId: out } : out;
    return {
      ...reportShape,
      model: wanted.provider + '/' + wanted.model,
      ...(wanted.reasoningEffort === undefined ? {} : { reasoningEffort: wanted.reasoningEffort }),
      modelSource: 'request',
    };
  };
  return { runner, seen };
}

async function pairWith(t, overrides = {}) {
  const b = await startServer(t, { allowRemotePrompts: true, ...overrides });
  const a = await startServer(t, { allowRemotePrompts: true });
  const ids = linkPair(a, b);
  return { a, b, ...ids };
}

const pollAnswerOf = (baseUrl, { sessionId, peerId, secret }) =>
  pollAnswer(baseUrl, { sessionId, peerId, secret, timeoutMs: 5000 });

// ---------------------------------------------------------------------------
// M1 · 两张表都空 = 谁都不能点名模型（403，且不建会话）
// ---------------------------------------------------------------------------
test('M1 空白名单 + 请求带 model：403 model-not-allowed，runner 一次都没被问', async (t) => {
  const { runner, seen } = modelRunner();
  const { b, aId, aToB } = await pairWith(t, { runner });

  const res = await askAs(b.baseUrl, {
    peerId: aId, secret: aToB, requestId: 'r-m1', prompt: '用这个模型跑', model: 'deepseek-account/deepseek-v4-pro',
  });
  assert.equal(res.status, 403, res.text);
  assert.deepEqual(res.json, { error: 'model-not-allowed' });
  assert.equal(seen.length, 0, '被拒的请求不得创建会话');
  assert.equal(b.server.sessions.size, 0, 'host 侧也不许留会话记录');

  // 不点名模型的同一台节点照旧 202（老行为不变）
  const plain = await askAs(b.baseUrl, { peerId: aId, secret: aToB, requestId: 'r-m1b', prompt: '默认模型' });
  assert.equal(plain.status, 202, plain.text);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].options, undefined, '没点名时 runner 连 options 都不该看到（老调用形状）');
});

// ---------------------------------------------------------------------------
// M2 · 形状错一律 400（且一个请求都不发）
// ---------------------------------------------------------------------------
test('M2 形状错：400 bad-request，runner 一次都没被问', async (t) => {
  const { runner, seen } = modelRunner();
  const { b, aId, aToB } = await pairWith(t, { runner, askModels: ['*'] });

  const bad = [
    { model: 42 },
    { model: '' },
    { model: 'no-slash' },
    { model: 'a/b/c' },
    { model: 'deepseek-account/' },
    { model: 'deep' + 'x'.repeat(120) + '/y' },
    { model: 'deepseek-account/deepseek-v4-pro', reasoningEffort: 7 },
    { model: 'deepseek-account/deepseek-v4-pro', reasoningEffort: 'high low' },
    // 强度脱离模型没有意义：报文错，不是策略拒
    { reasoningEffort: 'high' },
  ];
  for (const [index, body] of bad.entries()) {
    const res = await askAs(b.baseUrl, { peerId: aId, secret: aToB, requestId: 'r-m2-' + index, prompt: 'x', ...body });
    assert.equal(res.status, 400, JSON.stringify(body) + ' → ' + res.text);
    assert.deepEqual(res.json, { error: 'bad-request' });
  }
  assert.equal(seen.length, 0, '形状错的请求不得创建会话');
});

// ---------------------------------------------------------------------------
// M3 · 全局表白名单：模型真的到 runner，回执照 runner 回报的值
// ---------------------------------------------------------------------------
test('M3 白名单内的模型：202 回执带 model/modelSource/reuseReason，runner 收到完整模型对象', async (t) => {
  const { runner, seen } = modelRunner();
  const { b, aId, aToB } = await pairWith(t, { runner, askModels: ['deepseek-account/deepseek-v4-pro'] });

  const res = await askAs(b.baseUrl, {
    peerId: aId, secret: aToB, requestId: 'r-m3', prompt: '带模型跑',
    model: 'deepseek-account/deepseek-v4-pro', reasoningEffort: 'max',
  });
  assert.equal(res.status, 202, res.text);
  assert.equal(res.json.model, 'deepseek-account/deepseek-v4-pro');
  assert.equal(res.json.reasoningEffort, 'max');
  assert.equal(res.json.modelSource, 'request');
  assert.equal(res.json.reuseReason, SESSION_REUSE_REASONS.NO_SESSION);
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].options.model, { provider: 'deepseek-account', model: 'deepseek-v4-pro', reasoningEffort: 'max' });

  // /v1/answer 也带（同一问的答复信封）
  const answer = await pollAnswerOf(b.baseUrl, { sessionId: res.json.sessionId, peerId: aId, secret: aToB });
  assert.equal(answer.status, 'done', JSON.stringify(answer));
  assert.equal(answer.model, 'deepseek-account/deepseek-v4-pro');
  assert.equal(answer.reasoningEffort, 'max');
  assert.equal(answer.modelSource, 'request');
});

test('M3b 没点名模型的那一问：202 与 /v1/answer 都不许多出模型键（老客户端一字不差）', async (t) => {
  const { runner } = modelRunner();
  const { b, aId, aToB } = await pairWith(t, { runner, askModels: ['*'] });

  const res = await askAs(b.baseUrl, { peerId: aId, secret: aToB, requestId: 'r-m3b', prompt: '默认模型' });
  assert.equal(res.status, 202, res.text);
  for (const key of ['model', 'reasoningEffort', 'modelSource', 'reuseReason']) {
    assert.equal(key in res.json, false, '没点名时回包不得多出 ' + key);
  }
  const answer = await pollAnswerOf(b.baseUrl, { sessionId: res.json.sessionId, peerId: aId, secret: aToB });
  assert.equal(answer.status, 'done', JSON.stringify(answer));
  assert.equal('model' in answer, false);
});

// ---------------------------------------------------------------------------
// M4 · 两张表并集 + provider/* 通配
// ---------------------------------------------------------------------------
test('M4 全局表 ∪ 每对端表：peatB 能点自己的、peerA 不能；provider/* 通配', async (t) => {
  const { runner } = modelRunner();
  // a 是发送方；b 的每对端表只给 a 开 kimi/kimi-k2
  const b = await startServer(t, {
    allowRemotePrompts: true,
    runner,
    askModels: ['deepseek-official/*'],
  });
  const a = await startServer(t, { allowRemotePrompts: true });
  const { aId, bId, aToB, bToA } = linkPair(a, b);
  // 配对之后再补一张「只给 a」的表：配置在 resolveConfig 里定型，所以直接用服务端 config
  b.server.config.askModelsByPeer = normalizeAskModelsByPeer({
    [aId]: ['kimi/kimi-k2'],
    [bId]: ['zhipu/glm-4'],
  });

  // 1. 全局表里的精确条目
  const official = await askAs(b.baseUrl, { peerId: aId, secret: aToB, requestId: 'r-m4-1', prompt: 'x', model: 'deepseek-official/deepseek-v4-pro' });
  assert.equal(official.status, 202, official.text);
  // 2. provider/* 通配：同 provider 的另一个模型也放行
  const wildcard = await askAs(b.baseUrl, { peerId: aId, secret: aToB, requestId: 'r-m4-2', prompt: 'x', model: 'deepseek-official/deepseek-flash' });
  assert.equal(wildcard.status, 202, wildcard.text);
  // 3. 每对端表里的条目：本对端放行
  const perPeer = await askAs(b.baseUrl, { peerId: aId, secret: aToB, requestId: 'r-m4-3', prompt: 'x', model: 'kimi/kimi-k2' });
  assert.equal(perPeer.status, 202, perPeer.text);
  // 4. 别的对端那条（zhipu/glm-4）不给 a
  const notMine = await askAs(b.baseUrl, { peerId: aId, secret: aToB, requestId: 'r-m4-4', prompt: 'x', model: 'zhipu/glm-4' });
  assert.equal(notMine.status, 403, notMine.text);
  assert.deepEqual(notMine.json, { error: 'model-not-allowed' });
  // 5. 两张表都没提过的 provider
  const unknown = await askAs(b.baseUrl, { peerId: aId, secret: aToB, requestId: 'r-m4-5', prompt: 'x', model: 'openai/gpt-9' });
  assert.equal(unknown.status, 403, unknown.text);
  void bToA;

  // 归一化辅助函数本身的语义
  assert.deepEqual(askModelsForPeer({ askModels: ['p/*'], askModelsByPeer: { peer1: ['q/r', 'p/*'] } }, 'peer1'), ['p/*', 'q/r']);
  assert.deepEqual(askModelsForPeer({ askModels: ['p/*'] }, 'nobody'), ['p/*']);
  assert.equal(askModelAllowed(['p/*'], 'p/anything'), true);
  assert.equal(askModelAllowed(['p/q'], 'p/r'), false);
  assert.equal(askModelAllowed(['*'], 'whatever/at-all'), true);
  assert.equal(askModelAllowed([], 'p/q'), false);
});

test('M4b 归一化：缺省空表、去空去重、超长丢弃、peerId 为空丢整条', () => {
  assert.deepEqual(normalizeAskModels(undefined), []);
  assert.deepEqual(normalizeAskModels([' a/b ', 'a/b', '', 7, null, 'c/d']), ['a/b', 'c/d']);
  assert.deepEqual(normalizeAskModels('a/b'), ['a/b'], '单个字符串也认');
  assert.deepEqual(normalizeAskModels(['x'.repeat(97)]), [], '超长的一条直接丢，不截断');
  assert.deepEqual(normalizeAskModels(Array.from({ length: 40 }, (_, i) => 'p/m' + i)).length, 32);
  assert.deepEqual(normalizeAskModelsByPeer({ ' p1 ': ['a/b'], '': ['c/d'], p2: [] }), { p1: ['a/b'] });
  assert.deepEqual(normalizeAskModelsByPeer('nope'), {});
  assert.equal(isModelSpec('deepseek-account/deepseek-v4-pro'), true);
  assert.equal(isModelSpec('deepseek-account'), false);
  assert.equal(isEffortId('high'), true);
  assert.equal(isEffortId('hi gh'), false);
});

// ---------------------------------------------------------------------------
// M5 · 五元身份：模型不同 → 新会话（不许改挂），模型相同 → 复用
// ---------------------------------------------------------------------------
test('M5 模型不同 → 不复用（reuseReason=model-mismatch）；模型相同 → 复用', async (t) => {
  const { runner, seen } = modelRunner();
  const { b, aId, aToB } = await pairWith(t, { runner, askModels: ['*'] });

  const first = await askAs(b.baseUrl, {
    peerId: aId, secret: aToB, requestId: 'r-m5-1', prompt: '第一轮', model: 'deepseek-account/deepseek-v4-pro',
  });
  assert.equal(first.status, 202, first.text);
  assert.equal(first.json.reused, false);

  // 同一个模型再来一次：复用（runner 收到 sessionId）
  const again = await askAs(b.baseUrl, {
    peerId: aId, secret: aToB, requestId: 'r-m5-2', prompt: '第二轮', model: 'deepseek-account/deepseek-v4-pro',
  });
  assert.equal(again.status, 202, again.text);
  assert.equal(again.json.reused, true, '五元全等就该复用');
  assert.equal(again.json.reuseReason, SESSION_REUSE_REASONS.TTL_FRESH);
  assert.equal(again.json.dmSessionId, first.json.dmSessionId, '复用同一条 DSH 会话');
  assert.equal(seen[1].options.sessionId, first.json.dmSessionId, '复用时把旧会话 id 交给 runner');

  // 换个模型：不复用、新会话，reason 说得出「因为模型不同」
  const switched = await askAs(b.baseUrl, {
    peerId: aId, secret: aToB, requestId: 'r-m5-3', prompt: '换个模型', model: 'deepseek-account/deepseek-flash',
  });
  assert.equal(switched.status, 202, switched.text);
  assert.equal(switched.json.reused, false, '模型不同绝不允许改挂');
  assert.equal(switched.json.reuseReason, SESSION_REUSE_REASONS.MODEL_MISMATCH);
  assert.notEqual(switched.json.dmSessionId, first.json.dmSessionId, '必须是另一条 DSH 会话');
  assert.equal('sessionId' in (seen[2].options ?? {}), false, '新建时不给 runner 旧会话 id');
  assert.equal(seen[2].options.model.model, 'deepseek-flash');

  // 强度不同也算换模型
  const effort = await askAs(b.baseUrl, {
    peerId: aId, secret: aToB, requestId: 'r-m5-4', prompt: '再加一档', model: 'deepseek-account/deepseek-flash', reasoningEffort: 'max',
  });
  assert.equal(effort.status, 202, effort.text);
  assert.equal(effort.json.reuseReason, SESSION_REUSE_REASONS.MODEL_MISMATCH);
});

// ---------------------------------------------------------------------------
// M-wire · 工具面（lan_peer_ask）把 model/effort 带出去，只发非空字段
// ---------------------------------------------------------------------------
test('M7 lan_peer_ask 透传 model+effort，并把实际生效的模型写进正文；不点名时一个键都不发', async (t) => {
  const { runner, seen } = modelRunner();
  const { a, b, aId, aToB } = await pairWith(t, { runner, askModels: ['*'] });
  const tools = await createLanPeerTools({ stateDir: a.stateDir, answerWaitMs: 1000 }, {
    defineTool: (spec) => spec,
    log: () => {},
  });
  const tool = tools.find((one) => one.name === 'lan_peer_ask');
  assert.ok(tool, 'lan_peer_ask 必须存在');

  const withModel = await tool.execute({ peer: 'B', prompt: '带模型问一句', timeout_sec: 10, model: 'deepseek-account/deepseek-v4-pro', effort: 'max' });
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].options.model, { provider: 'deepseek-account', model: 'deepseek-v4-pro', reasoningEffort: 'max' });
  assert.equal(withModel.model, 'deepseek-account/deepseek-v4-pro');
  assert.equal(withModel.reasoningEffort, 'max');
  assert.equal(withModel.modelSource, 'request');
  assert.ok(withModel.text.includes('model=deepseek-account/deepseek-v4-pro/max（source=request）'), withModel.text);

  // 不点名：线上与返回体都不许多出模型键（老行为一字不差）
  const plain = await tool.execute({ peer: 'B', prompt: '不带模型', timeout_sec: 10 });
  assert.equal(seen.length, 2);
  assert.equal(seen[1].options, undefined, '不点名时请求体里连模型对象都不出现');
  assert.equal('model' in plain, false);
  assert.equal(plain.text.includes('model='), false, plain.text);
  void aId; void aToB; void b;
});

// ---------------------------------------------------------------------------
// M6 · 纯函数层：五元键 / 差别归因 / 老键形状不变
// ---------------------------------------------------------------------------
test('M6 五元键与差别归因：老三元键形状不变，只有模型不同才算 model-mismatch', () => {
  const base = { peerId: 'p1', workspace: '/srv/ws', permission: 'read-only' };
  // 老键形状：没点名模型/强度时仍然只有三段
  assert.equal(sessionTripleKey({ peerId: 'a\u0000b', workspace: '', permission: '' }), 'a\u0000b\u0000\u0000');
  assert.equal(sessionTripleKey({ ...base, model: '', reasoningEffort: '' }), sessionTripleKey(base));
  assert.notEqual(sessionTripleKey({ ...base, model: 'p/m' }), sessionTripleKey(base));
  assert.notEqual(sessionTripleKey({ ...base, model: 'p/m', reasoningEffort: 'high' }), sessionTripleKey({ ...base, model: 'p/m', reasoningEffort: 'max' }));

  assert.equal(tripleDifference(base, { ...base }), 'none');
  assert.equal(tripleDifference(base, { ...base, model: 'p/m' }), 'model');
  assert.equal(tripleDifference({ ...base, model: 'p/m' }, { ...base, model: 'p/n' }), 'model');
  assert.equal(tripleDifference({ ...base, model: 'p/m' }, { ...base, model: 'p/m', reasoningEffort: 'max' }), 'model');
  assert.equal(tripleDifference(base, { ...base, permission: 'workspace-write' }), 'other');
  assert.equal(tripleDifference(null, base), 'other');
  assert.equal(sameSessionTriple({ ...base, model: 'p/m' }, { ...base, model: 'p/m', reasoningEffort: '' }), true);
  assert.equal(sameSessionTriple({ ...base, model: 'p/m' }, { ...base, model: 'p/n' }), false);
  assert.equal(normalizeModelKey(' p/m '), 'p/m');
  assert.equal(normalizeEffortKey(' max '), 'max');

  // 决策函数：模型不同 → new/model-mismatch（连批准流程都不进）
  const decided = decideSessionAction({
    now: 1_000_000,
    existing: { lastUsedAt: 999_000, triple: { ...base, model: 'p/m' } },
    reuseTtlMs: 86_400_000,
    approvalWindowMs: 604_800_000,
    triple: { ...base, model: 'p/n' },
  });
  assert.equal(decided.action, SESSION_ACTION_NEW);
  assert.equal(decided.reason, SESSION_REUSE_REASONS.MODEL_MISMATCH);
  // 五元全等 → 照旧复用（老路径一字未改）
  const reused = decideSessionAction({
    now: 1_000_000,
    existing: { lastUsedAt: 999_000, triple: { ...base, model: 'p/m' } },
    reuseTtlMs: 86_400_000,
    approvalWindowMs: 604_800_000,
    triple: { ...base, model: 'p/m' },
  });
  assert.equal(reused.action, SESSION_ACTION_REUSE);
  assert.equal(reused.reason, SESSION_REUSE_REASONS.TTL_FRESH);
});