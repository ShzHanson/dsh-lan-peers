/**
 * 0.15.0-α P2a/P2b：会话台账落盘（重启后可续）+ 跨机会话/模型清单端点。
 *
 * 验收六条一条一测：
 *   ① 重启后续用命中（落盘 → 新实例 → 读到同一个 runnerSessionId）；
 *   ② 清单不含 path / 正文 / title；
 *   ③ 越档会话被过滤；
 *   ④ 不带信封 → 400 —— 这条是**安全要害**：路径不进 per-peer 名单时，
 *      强制加密那整段根本不执行，明文也能进 handler，而用例照样全绿；
 *   ⑤ allowRemotePrompts=false → 403 disabled；
 *   ⑥ 台账坏文件 → 不抛、回空。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { SessionLedger, SESSION_LEDGER_FILE } from '../../lib/session-ledger.mjs';
import { normalizeWorkspaceKey } from '../../lib/session-reuse.mjs';
import { SESSION_REUSE_MS_MAX } from '../../lib/session-reuse-prefs.mjs';
import { createPeerServer, createRunner } from '../server.mjs';
import { listenOnRandomPort } from '../../test-support/ports.mjs';
import {
  fileMode,
  makeTempStateDir,
  peerFixture,
  pollAnswer,
  request,
  seedPeers,
  startServer,
} from './helpers.mjs';

const DAY = 24 * 3_600_000;

const PEER = peerFixture('peer-ledger-1');
const AUTH = { peerId: PEER.peerId, secret: PEER.inboundSecret };

function askAs(baseUrl, { requestId, prompt, ...extra }) {
  return request(baseUrl, {
    method: 'POST',
    path: '/v1/ask',
    peerId: AUTH.peerId,
    secret: AUTH.secret,
    encrypt: true,
    body: { requestId, prompt, ...extra },
  });
}

function inventoryAs(baseUrl, extraPath = '') {
  return request(baseUrl, {
    path: '/v1/dispatch/inventory' + extraPath,
    peerId: AUTH.peerId,
    secret: AUTH.secret,
    encrypt: true,
  });
}

/** 台账里一条记录的「五元」（workspace 归一化，model/强度按请求值） */
function tripleOf(workspace, overrides = {}) {
  return {
    peerId: PEER.peerId,
    workspace: normalizeWorkspaceKey(workspace),
    permission: 'workspace-write',
    model: '',
    reasoningEffort: '',
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// ① 台账本身：0600 落盘、重启（新实例）读到同一个 runnerSessionId
// ---------------------------------------------------------------------------

test('P2a 台账：0600 落盘、新实例（= 重启）读到同一 runnerSessionId，正文与路径只留在本机文件里', () => {
  const dir = makeTempStateDir('dsh-session-ledger-');
  const workspace = path.join(dir, 'ws');
  const ledger = new SessionLedger({ stateDir: dir, now: () => 5_000 });

  const saved = ledger.save({
    runnerSessionId: 'runner-会话-1',
    triple: tripleOf(workspace),
    lastUsedAt: 4_000,
    workspaceId: 'main',
    workspaceName: '主工作区',
    preset: 'default',
    model: 'openai/gpt-4o',
  });
  // 读侧只回两个键：sessionId（= 真正的续聊手柄）与时间
  assert.deepEqual(saved, { sessionId: 'runner-会话-1', lastActivityAt: 4_000 });
  assert.equal(ledger.file, path.join(path.resolve(dir), SESSION_LEDGER_FILE));
  if (process.platform !== 'win32') assert.equal(fileMode(ledger.file), 0o600, 'session-ledger.json 必须 0600');

  const raw = fs.readFileSync(ledger.file, 'utf8');
  const stored = JSON.parse(raw).sessions[0];
  assert.deepEqual(
    Object.keys(stored).sort(),
    ['lastUsedAt', 'model', 'preset', 'runnerSessionId', 'triple', 'workspaceId', 'workspaceName'],
    '台账只存契约字段',
  );
  assert.deepEqual(
    Object.keys(stored.triple).sort(),
    ['model', 'peerId', 'permission', 'reasoningEffort', 'workspace'],
    'triple 原样存五段',
  );
  // triple.model 是**请求值**（空串），记录上的 model 是**生效值** —— 两者分开存、互不反推
  assert.equal(stored.triple.model, '');
  assert.equal(stored.model, 'openai/gpt-4o');
  // 本机绝对路径只在这里出现（下面 HTTP 那几条会证明它不出门）
  assert.equal(stored.triple.workspace, normalizeWorkspaceKey(workspace));
  assert.equal(raw.includes('prompt'), false, '台账绝不存正文');
  assert.equal(raw.includes('reply'), false, '台账绝不存回复');

  // 重启：换一个实例（内存账本为空）读同一个 stateDir
  const rebooted = new SessionLedger({ stateDir: dir, now: () => 6_000 });
  const found = rebooted.findReusable(tripleOf(workspace), '');
  assert.deepEqual(found, { sessionId: 'runner-会话-1', lastActivityAt: 4_000 });
  // 读侧形状里**没有** workspace：路径不下传，调用方也就没有漏出去的入口
  assert.equal(JSON.stringify(found).includes(normalizeWorkspaceKey(workspace)), false);

  // 不许改挂：只差模型 → 不复用；但决策需要的「对方模型」由 findCoreMismatch 给出
  assert.equal(rebooted.findReusable(tripleOf(workspace, { model: 'openai/gpt-5' }), ''), null);
  assert.deepEqual(
    rebooted.findCoreMismatch(tripleOf(workspace, { model: 'openai/gpt-5' })),
    { sessionId: 'runner-会话-1', lastActivityAt: 4_000, model: '', reasoningEffort: '' },
  );
  // 同一个模型（五元全等）不算 mismatch
  assert.equal(rebooted.findCoreMismatch(tripleOf(workspace)), null);
  // 别的对端永远看不到这条
  assert.equal(rebooted.findReusable({ ...tripleOf(workspace), peerId: 'peer-other' }, ''), null);

  // 同一五元再 save 一次 = 覆盖，不追加
  rebooted.save({
    runnerSessionId: 'runner-会话-2',
    triple: tripleOf(workspace),
    lastUsedAt: 5_500,
    workspaceId: 'main',
    workspaceName: '主工作区',
    preset: 'default',
    model: '',
  });
  assert.equal(JSON.parse(fs.readFileSync(ledger.file, 'utf8')).sessions.length, 1);
  assert.equal(rebooted.findReusable(tripleOf(workspace), '').sessionId, 'runner-会话-2');

  // touch 只刷锚点；台账里没有那条时返回 false（不凭空造记录）
  assert.equal(rebooted.touch(tripleOf(workspace), 9_000), true);
  assert.equal(rebooted.findReusable(tripleOf(workspace), '').lastActivityAt, 9_000);
  assert.equal(rebooted.touch(tripleOf(workspace, { model: 'openai/gpt-5' }), 9_000), false);
  ledger.close();
  rebooted.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// ⑥ 坏台账一律回空，不抛
// ---------------------------------------------------------------------------

test('P2a ⑥ 台账坏文件（无文件 / 坏 JSON / 缺字段）：一律回空、不抛', () => {
  const dir = makeTempStateDir('dsh-session-ledger-bad-');
  const workspace = path.join(dir, 'ws');
  const ledger = new SessionLedger({ stateDir: dir });

  // 1) 文件根本不存在
  assert.equal(ledger.findReusable(tripleOf(workspace), ''), null);
  assert.deepEqual(ledger.listForPeer(PEER.peerId, 'workspace-write'), []);
  assert.equal(ledger.touch(tripleOf(workspace), 1), false);
  assert.equal(ledger.prune(), 0);

  // 2) 坏 JSON
  fs.writeFileSync(ledger.file, '{ 这不是 json', { mode: 0o600 });
  assert.equal(ledger.findReusable(tripleOf(workspace), ''), null);
  assert.deepEqual(ledger.listForPeer(PEER.peerId, 'workspace-write'), []);
  assert.equal(ledger.prune(), 0);

  // 3) 形状不对（缺 triple / 缺 runnerSessionId 的记录整条丢掉）
  fs.writeFileSync(
    ledger.file,
    JSON.stringify({ version: 1, sessions: [{ runnerSessionId: 'x' }, { triple: tripleOf(workspace) }, 'junk'] }),
    { mode: 0o600 },
  );
  assert.equal(ledger.findReusable(tripleOf(workspace), ''), null);
  assert.deepEqual(ledger.listForPeer(PEER.peerId, 'workspace-write'), []);

  // 4) 坏文件上仍然写得进去（坏台账不阻塞主流程）
  const saved = ledger.save({
    runnerSessionId: 'runner-after-corrupt',
    triple: tripleOf(workspace),
    lastUsedAt: 10,
    workspaceId: 'main',
    workspaceName: '主工作区',
    preset: '',
    model: '',
  });
  assert.equal(saved.sessionId, 'runner-after-corrupt');
  assert.equal(ledger.findReusable(tripleOf(workspace), '').sessionId, 'runner-after-corrupt');
  ledger.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// ③ 越档/别人的会话不进清单 + 清理规则
// ---------------------------------------------------------------------------

test('P2a ③ 清单只出 {sessionId,lastActivityAt}：越档、别人的一律不出现；清理 = 条数上限 ∪ 30 天', () => {
  const dir = makeTempStateDir('dsh-session-ledger-view-');
  const workspace = path.join(dir, 'ws');
  const nowMs = 10 * DAY;
  const ledger = new SessionLedger({ stateDir: dir, now: () => nowMs });
  const save = (runnerSessionId, permission, lastUsedAt, peerId = PEER.peerId, model = '') => ledger.save({
    runnerSessionId,
    triple: tripleOf(workspace, { permission, peerId, model }),
    lastUsedAt,
    workspaceId: 'main',
    workspaceName: '主工作区',
    preset: '',
    model: '',
  });

  save('ro-1', 'read-only', nowMs - 1_000);
  save('ww-1', 'workspace-write', nowMs - 2_000);
  save('dfa-1', 'danger-full-access', nowMs - 3_000);
  save('other-peer', 'workspace-write', nowMs - 4_000, 'peer-other');

  const listed = ledger.listForPeer(PEER.peerId, 'workspace-write');
  assert.deepEqual(listed.map((row) => row.sessionId), ['ro-1', 'ww-1'], '越档与别人的都不出现');
  for (const row of listed) {
    assert.deepEqual(Object.keys(row).sort(), ['lastActivityAt', 'sessionId'], '清单只有两个键');
  }
  // 上限非法/读不出档位 → 不当作最低档放行（宁可空）
  assert.deepEqual(ledger.listForPeer(PEER.peerId, 'root'), []);
  // 上限拉到最高档时，danger-full-access 才出现（口径就是 permissionRank 的比较）
  assert.equal(ledger.listForPeer(PEER.peerId, 'danger-full-access').length, 3);

  // 30 天外的那条在清理时被丢掉，30 天内的留下（用不同模型避开同一五元的覆盖）
  save('stale-1', 'read-only', nowMs - SESSION_REUSE_MS_MAX - DAY, PEER.peerId, 'openai/old-model');
  assert.equal(ledger.findReusable(tripleOf(workspace, { permission: 'read-only' }), '')?.sessionId, 'ro-1');
  ledger.prune();
  const left = JSON.parse(fs.readFileSync(ledger.file, 'utf8')).sessions;
  assert.equal(left.some((row) => row.runnerSessionId === 'stale-1'), false, '超出 30 天的会被清掉');
  assert.equal(left.length, 4, '30 天内的都还在');

  // 条数上限：另一本台账，maxRecords=3，4 条里留最近用过的 3 条
  const capped = new SessionLedger({ stateDir: path.join(dir, 'cap'), now: () => nowMs, maxRecords: 3 });
  for (const index of [1, 2, 3, 4]) {
    capped.save({
      runnerSessionId: 'cap-' + index,
      triple: tripleOf(workspace, { model: 'openai/m' + index }),
      lastUsedAt: nowMs - index * 1_000,
      workspaceId: 'main',
      workspaceName: '主工作区',
      preset: '',
      model: '',
    });
  }
  assert.equal(capped.prune(), 3);
  const keptRows = JSON.parse(fs.readFileSync(capped.file, 'utf8')).sessions.map((row) => row.runnerSessionId);
  // 刚写进来的那条永远留下（写回不让它被保留规则当场判死），其余留最近用过的：
  // cap-3 在写 cap-4 的时候就是被这条规则挤掉的那一条。
  assert.deepEqual(keptRows.sort(), ['cap-1', 'cap-2', 'cap-4'], '超上限时留最近用过的');

  // 定时器：start/close 一对（unref，不吊住进程）
  ledger.start(1_000);
  ledger.close();
  capped.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// ① + ② + ③ + ④ + ⑤ 走线
// ---------------------------------------------------------------------------

test('P2a ① 重启后续用命中：落盘 → 新实例 → 交给 runner 的仍是同一个 runnerSessionId', async (t) => {
  const stateDir = makeTempStateDir('dsh-session-ledger-restart-');
  seedPeers(stateDir, [PEER]);
  const runner = createRunner({ delayMs: 5 });
  const seen = [];
  const ask = runner.ask.bind(runner);
  runner.ask = async (prompt, options) => {
    seen.push(String(options?.sessionId ?? ''));
    return ask(prompt, options);
  };
  const base = {
    listenHost: '127.0.0.1',
    stateDir,
    runner,
    allowRemotePrompts: true,
    // 这条用例验的是「重启后还能续上」，不是加密门（加密门见 P2b ④ 那条）
    requireEncryption: false,
    pairRateLimit: false,
    askRateLimit: false,
  };

  const first = createPeerServer(base);
  let second = null;
  t.after(async () => {
    await first.close();
    if (second) await second.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  });
  const firstUrl = (await listenOnRandomPort(first, '127.0.0.1')).url;

  const firstAsk = await askAs(firstUrl, { requestId: 'r1', prompt: '第一问' });
  assert.equal(firstAsk.status, 202, firstAsk.text);
  const runnerSessionId = firstAsk.json.dmSessionId;
  assert.equal(firstAsk.json.reused, false);
  await pollAnswer(firstUrl, { sessionId: firstAsk.json.sessionId, ...AUTH });

  // 台账真的落到了盘上（这条是「重启后还在」的唯一依据）
  const onDisk = JSON.parse(fs.readFileSync(path.join(stateDir, SESSION_LEDGER_FILE), 'utf8')).sessions;
  assert.equal(onDisk.length, 1);
  assert.equal(onDisk[0].runnerSessionId, runnerSessionId);
  await first.close();

  // 重启：同一个 stateDir、**同一个 runner**（DSH 那边的会话没死，死的只是这个宿主进程）
  second = createPeerServer(base);
  const secondUrl = (await listenOnRandomPort(second, '127.0.0.1')).url;
  const secondAsk = await askAs(secondUrl, { requestId: 'r2', prompt: '重启后的第二问' });
  assert.equal(secondAsk.status, 202, secondAsk.text);
  assert.equal(secondAsk.json.reused, true, '重启后必须续上旧会话，而不是静默新建');
  assert.equal(secondAsk.json.dmSessionId, runnerSessionId);
  // 交给 runner 的就是台账里那条 —— 「续聊」的实证
  assert.deepEqual(seen, ['', runnerSessionId]);

  // 结算会把锚点刷到台账上（滑动的复用窗口，不是按创建时间算）
  const settled = await pollAnswer(secondUrl, { sessionId: secondAsk.json.sessionId, ...AUTH });
  assert.equal(settled.status, 'done');
  const after = JSON.parse(fs.readFileSync(path.join(stateDir, SESSION_LEDGER_FILE), 'utf8')).sessions[0];
  assert.equal(after.runnerSessionId, runnerSessionId);
  assert.equal(after.lastUsedAt >= onDisk[0].lastUsedAt, true);
  console.log('重启后派单续聊:', JSON.stringify({
    restarted: true,
    handedToRunner: seen[1],
    runnerSessionId,
    reachedRunner: seen[1] === runnerSessionId,
  }));
});

test('P2b ② 清单只出 id 与时间：没有 path、没有正文、没有 title；③ 越档被过滤；模型取并集', async (t) => {
  const stateDir = makeTempStateDir('dsh-inventory-');
  seedPeers(stateDir, [PEER]);
  const logs = [];
  const { baseUrl, server } = await startServer(t, {
    stateDir,
    allowRemotePrompts: true,
    askModels: ['openai/gpt-4o', 'anthropic/*'],
    askModelsByPeer: { [PEER.peerId]: ['openai/gpt-4o-mini'] },
    logger: (line) => logs.push(String(line)),
  });

  const prompt = '秘密正文-绝不外发';
  const asked = await askAs(baseUrl, { requestId: 'inv-1', prompt });
  assert.equal(asked.status, 202, asked.text);
  const runnerSessionId = asked.json.dmSessionId;

  const res = await inventoryAs(baseUrl);
  assert.equal(res.status, 200, res.text);
  assert.deepEqual(Object.keys(res.json).sort(), ['models', 'sessions']);
  // 贴出实际响应（验收：清单里只有 id 与名字）
  console.log('清单实际响应:', JSON.stringify(res.json));

  const own = res.json.sessions.find((row) => row.sessionId === runnerSessionId);
  assert.ok(own, '自己的会话必须在清单里');
  assert.deepEqual(Object.keys(own).sort(), ['lastActivityAt', 'sessionId']);
  assert.equal(typeof own.lastActivityAt, 'number');

  const text = JSON.stringify(res.json);
  assert.equal(text.includes('path'), false, '清单不得出现 path 键');
  assert.equal(text.includes('workspace'), false, '清单不得出现 workspace');
  assert.equal(text.includes('title'), false, '仓里没有标题来源，清单里也不该有 title');
  assert.equal(text.includes(prompt), false, '清单绝不含正文');
  assert.equal(text.includes(stateDir), false, '清单不得出现 stateDir');
  assert.equal(text.includes(normalizeWorkspaceKey(server.config.workspace)), false, '清单不得出现工作区绝对路径');
  assert.equal(/(^|[^a-z])[A-Za-z]:\\/.test(text), false, '响应里不能有盘符路径');

  // 模型 = 全局表 ∪ 本对端表（与 /v1/ask 的白名单同一张表），只出 provider/model
  assert.deepEqual(res.json.models, [
    { provider: 'openai', model: 'gpt-4o' },
    { provider: 'anthropic', model: '*' },
    { provider: 'openai', model: 'gpt-4o-mini' },
  ]);
  // reasoningEfforts 本机没有权威来源 → 不给（有它就是编的）
  assert.equal(text.includes('reasoningEfforts'), false);

  // ③ 越档：直接往台账里塞一条 danger-full-access（默认上限是 workspace-write）
  const ledger = new SessionLedger({ stateDir });
  ledger.save({
    runnerSessionId: 'runner-danger',
    triple: tripleOf(server.config.workspace, { permission: 'danger-full-access' }),
    lastUsedAt: Date.now(),
    workspaceId: 'main',
    workspaceName: '主工作区',
    preset: '',
    model: '',
  });
  // 别人的会话（auth.peerId 只认签名证明的那个身份）
  ledger.save({
    runnerSessionId: 'runner-intruder',
    triple: tripleOf(server.config.workspace, { peerId: 'peer-intruder' }),
    lastUsedAt: Date.now(),
    workspaceId: 'main',
    workspaceName: '主工作区',
    preset: '',
    model: '',
  });

  const filtered = await inventoryAs(baseUrl);
  assert.equal(filtered.status, 200, filtered.text);
  const ids = filtered.json.sessions.map((row) => row.sessionId);
  assert.equal(ids.includes('runner-danger'), false, '越档会话不得出现在清单里');
  assert.equal(ids.includes('runner-intruder'), false, '别人的会话不得出现在清单里');
  assert.equal(ids.includes(runnerSessionId), true);

  // 请求体/查询里的 peerId 一律不看：只认 auth.peerId
  const spoofed = await inventoryAs(baseUrl, '?peerId=peer-intruder');
  assert.equal(spoofed.status, 200, spoofed.text);
  assert.deepEqual(spoofed.json.sessions.map((row) => row.sessionId), ids);

  // 已知路径用错方法 → 405；未签名 → 401（与 ask / dispatch/options 同一道门）
  const wrongMethod = await request(baseUrl, {
    method: 'POST',
    path: '/v1/dispatch/inventory',
    peerId: AUTH.peerId,
    secret: AUTH.secret,
    encrypt: true,
    body: {},
  });
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.json.error, 'method-not-allowed');
  const anonymous = await request(baseUrl, { path: '/v1/dispatch/inventory' });
  assert.equal(anonymous.status, 401);

  // 台账相关的日志行同样不含路径/正文（一行一行看，不靠"整体像不像"）
  const ledgerLines = logs.filter((line) => line.includes('ledger') || line.includes('[dispatch]'));
  console.log('台账日志行:', JSON.stringify(ledgerLines));
  assert.equal(ledgerLines.length > 0, true, '这一问应该留下台账/派单日志行');
  for (const line of ledgerLines) {
    assert.equal(line.includes(stateDir), false, '日志里不得出现 stateDir：' + line);
    assert.equal(line.includes(prompt), false, '日志里不得出现正文：' + line);
    assert.equal(line.includes(normalizeWorkspaceKey(server.config.workspace)), false, '日志里不得出现工作区路径：' + line);
  }

  // capability 位与 ZCODE-对接指南.md 里的名字一字不差
  const health = await request(baseUrl, { path: '/v1/health', signed: false });
  assert.equal(health.status, 200);
  assert.equal(health.json.capability.includes('session-list'), true);

  ledger.close();
});

test('P2b ④⑤ 清单是 per-peer 路径：不带信封 → 400 encryption-required；拒单节点 → 403 disabled', async (t) => {
  // ④ 安全要害：路径不在 per-peer 名单里时这一段根本不执行 —— 明文请求会直接进 handler 拿 200
  const strictDir = makeTempStateDir('dsh-inventory-strict-');
  seedPeers(strictDir, [PEER]);
  const strict = await startServer(t, {
    stateDir: strictDir,
    requireEncryption: true,
    allowRemotePrompts: true,
  });
  const plaintext = await request(strict.baseUrl, {
    path: '/v1/dispatch/inventory',
    peerId: AUTH.peerId,
    secret: AUTH.secret,
  });
  assert.equal(plaintext.status, 400, plaintext.text);
  assert.equal(plaintext.json.error, 'encryption-required');
  // 同一个请求带上信封 → 200（证明上面那个 400 只因为没带信封）
  const sealed = await inventoryAs(strict.baseUrl);
  assert.equal(sealed.status, 200, sealed.text);
  assert.deepEqual(Object.keys(sealed.json).sort(), ['models', 'sessions']);

  // ⑤ 与 /v1/ask 同一道门：连 ask 都不收的节点不交清单
  const offDir = makeTempStateDir('dsh-inventory-off-');
  seedPeers(offDir, [PEER]);
  const off = await startServer(t, { stateDir: offDir, allowRemotePrompts: false });
  const disabled = await inventoryAs(off.baseUrl);
  assert.equal(disabled.status, 403, disabled.text);
  assert.equal(disabled.json.error, 'disabled');
});
