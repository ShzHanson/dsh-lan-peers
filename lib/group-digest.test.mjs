// dsh-lan-peers · 0.12.8-alpha（slice H）群摘要：D1-D9
//
// 每个用例一个临时 stateDir（真落盘、真 0600 原子写），会话与时钟全部可注入 ——
// 没有一个用例真的等 10 分钟，也没有一个用例真的叫模型。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  DIGEST_FALLBACK_CHARS,
  DIGEST_FALLBACK_LINE_MAX,
  DIGEST_HANDOFF_DIR,
  DIGEST_PAUSE_WHEN_ALONE_KEY,
  DIGEST_KEEP,
  DIGEST_OUT_FILE,
  DIGEST_PLANE_LIMIT,
  DIGEST_PROMPT_TIMEOUT_MS,
  DIGEST_SESSION_FILE,
  DIGEST_TEXT_MAX,
  DIGEST_TRIGGER_MS,
  DIGEST_TRUNC_NOTE,
  GroupDigestStore,
  createHubSummarizer,
  createSessionPrompt,
  digestDroppedNote,
  fallbackChunkText,
  fallbackDigestText,
  resolveHandoffPath,
  readDigestPauseWhenAlone,
  resolveModelSummary,
  splitFallbackChunks,
  trimBacklogToPlane,
} from './group-digest.mjs';
import { resolveConfig } from '../host/server.mjs';
import { adminToken, createAdmin } from './admin.mjs';

/** hub 侧 handoff 文件（正文走文件，回复只写 DONE） */
const outPathOf = (dir) => path.join(dir, DIGEST_OUT_FILE);

const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/;

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-digest-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** 假权威日志：seq 从 1 起，push(n) 追 n 条 */
function fakeLog() {
  const rows = [];
  return {
    rows,
    push(count, text = (seq) => '第 ' + seq + ' 条消息', name = 'alice') {
      for (let index = 0; index < count; index += 1) {
        const seq = rows.length + 1;
        rows.push({ seq, from: { peerId: 'peer-a', name }, text: text(seq) });
      }
      return rows.length;
    },
    read(fromSeq) {
      return rows.filter((row) => row.seq > Number(fromSeq || 0));
    },
  };
}

const alwaysAgent = (reply = '群里定了两件事。') => async (sessionId) => ({
  sessionId: sessionId || 's-1',
  reused: sessionId !== '',
  reply,
});

// modelSummary 缺省 true：既有 D/C/T/Q/N 用例测的就是**模型那条路**（决定 A 只是把生产默认翻成关）
function setup(t, { isHub = true, promptSession = null, staleSession = null, modelSummary = true, ...rest } = {}) {
  const dir = tempDir(t);
  // staleSession：**构造之前**就在 stateDir 里放一份旧会话文件（复活防线要测的就是它）
  if (staleSession !== null) {
    fs.writeFileSync(path.join(dir, DIGEST_SESSION_FILE), JSON.stringify({ sessionId: staleSession }), { mode: 0o600 });
  }
  const log = fakeLog();
  const lines = [];
  const store = new GroupDigestStore({
    stateDir: dir,
    hubId: isHub ? 'peer-hub' : '',
    now: () => 1_000,
    logger: (line) => lines.push(line),
  });
  const summarizer = createHubSummarizer({
    isHub,
    store,
    messages: (fromSeq) => log.read(fromSeq),
    promptSession,
    modelSummary,
    stateDir: dir,
    log: (line) => lines.push(line),
    now: () => 1_700_000_000_000,
    ...rest,
  });
  t.after(() => summarizer.close());
  return { dir, store, log, summarizer, lines };
}

const fileOf = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'group-digests.json'), 'utf8'));

/** 地板条目（确定性清单）与升级条目（本机模型）分开数：一趟 = 1..n 条地板 + 之后最多一条 agent */
const detEntries = (store) => store.list().filter((entry) => entry.source === 'fallback');
const modelEntries = (store) => store.list().filter((entry) => entry.source === 'agent');
/** 升级是 fire-and-forget：等它落盘再断言（不落盘 = waitFor 超时返回 false，断言自己红） */
const settleModel = (store, count = 1) => waitFor(() => modelEntries(store).length >= count);

async function waitFor(check, { timeoutMs = 3_000, intervalMs = 10 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() >= deadline) return value;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

// ---------------------------------------------------------------------------
// D1 计数触发
// ---------------------------------------------------------------------------

test('D1 40 条新消息 → 恰好一条摘要，窗口正好覆盖这 40 条；没新消息的第二次什么都不写', async (t) => {
  const { store, log, summarizer, dir } = setup(t, { promptSession: alwaysAgent() });
  log.push(39);
  const early = await summarizer.maybeSummarize('count');
  assert.equal(early.ok, false);
  assert.equal(early.error, 'below-threshold');
  assert.equal(store.count(), 0);

  log.push(1);
  const first = await summarizer.maybeSummarize('count');
  assert.equal(first.ok, true);
  assert.equal(first.trigger, 'count');
  const det = store.list()[0];
  assert.equal(det.digestId, 'd-1-40');
  assert.equal(det.fromSeq, 1);
  assert.equal(det.toSeq, 40);
  assert.equal(det.source, 'fallback', 'D1：地板上写的是确定性清单，与模型开不开无关');
  assert.ok(det.text.startsWith('[digest] 40 条群消息'));
  assert.equal(store.rev, 40);

  const again = await summarizer.maybeSummarize('count');
  assert.equal(again.ok, false);
  assert.equal(again.error, 'no-new');
  assert.equal(detEntries(store).length, 1, '没有新消息就不该有第二条地板摘要');

  assert.equal(await settleModel(store, 1), true, 'D1：模型那一趟之后追加一条 source=agent');
  const up = modelEntries(store)[0];
  assert.equal(up.digestId, 'd-1-40-model');
  assert.equal(up.text, '群里定了两件事。');
  assert.deepEqual([up.fromSeq, up.toSeq], [1, 40], '升级条目是同一个窗口的第二条');
  assert.equal(fileOf(dir).digests.length, 2, '盘上：地板一条 + 升级一条');
});

test('D1b noteNew 是计数触发的落点：39 条不叫模型，第 40 条才叫一次', async (t) => {
  let calls = 0;
  const prompt = async () => {
    calls += 1;
    return { sessionId: 's-1', reused: true, reply: '摘要正文' };
  };
  const { store, log, summarizer } = setup(t, { promptSession: prompt });
  log.push(39);
  const quiet = summarizer.noteNew();
  assert.equal(quiet.ok, true);
  assert.equal(quiet.pending, 39);
  assert.equal(quiet.fired, null);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls, 0);
  assert.equal(store.count(), 0);

  log.push(1);
  const fired = summarizer.noteNew();
  assert.equal(fired.fired, 'count');
  await fired.done;
  assert.equal(calls, 1);
  assert.equal(detEntries(store).length, 1, '地板先落盘');
  assert.equal(store.list()[0].toSeq, 40);
});

// ---------------------------------------------------------------------------
// D2 时间触发
// ---------------------------------------------------------------------------

test('D2 时间触发：不足 40 条也写一条（窗口只含这一批）', async (t) => {
  const { store, log, summarizer } = setup(t, { promptSession: alwaysAgent('七条消息的摘要。') });
  log.push(7);
  const out = await summarizer.maybeSummarize('timer');
  assert.equal(out.ok, true);
  assert.equal(out.trigger, 'timer');
  const only = store.list()[0];
  assert.equal(only.fromSeq, 1);
  assert.equal(only.toSeq, 7);
  assert.equal(only.source, 'fallback', 'D2：地板先落盘');
  assert.equal(detEntries(store).length, 1);
});

test('D2b count + timer 同时 fire → 只写一条（并发的第二次是 no-op）', async (t) => {
  let calls = 0;
  let release = () => {};
  const gate = new Promise((resolve) => { release = resolve; });
  const prompt = async () => {
    calls += 1;
    await gate;
    return { sessionId: 's-1', reused: true, reply: '同一批只摘要一次。' };
  };
  const { store, log, summarizer } = setup(t, { promptSession: prompt });
  log.push(40);
  const first = summarizer.maybeSummarize('count');
  const second = summarizer.maybeSummarize('timer');
  release();
  const results = await Promise.all([first, second]);
  assert.equal(detEntries(store).length, 1, '两路并发只能有一条地板摘要');
  assert.equal(calls, 1, '模型只该被叫一次');
  const errors = results.filter((row) => row.ok !== true).map((row) => row.error);
  assert.deepEqual(errors, ['in-flight']);
});

test('D2c 10 分钟节拍：unref、close 清掉、到点真的走一趟', async (t) => {
  const clock = { armed: null, cleared: 0, unref: 0 };
  const { store, log, summarizer } = setup(t, {
    promptSession: alwaysAgent('到点摘要。'),
    setIntervalFn: (fn, ms) => {
      clock.armed = { fn, ms };
      return { unref() { clock.unref += 1; } };
    },
    clearIntervalFn: () => { clock.cleared += 1; },
  });
  const armed = summarizer.start();
  assert.equal(armed.ok, true);
  assert.equal(armed.armed, true);
  assert.equal(clock.armed.ms, DIGEST_TRIGGER_MS);
  assert.equal(clock.unref, 1, '节拍必须 unref（不吊住进程）');
  assert.equal(summarizer.start().armed, false, '重复 arm 不叠第二个定时器');

  log.push(3);
  clock.armed.fn();
  const wrote = await waitFor(() => detEntries(store).length === 1);
  assert.equal(wrote, true);
  assert.equal(store.list()[0].toSeq, 3);

  summarizer.close();
  assert.equal(clock.cleared, 1);
  assert.equal(summarizer.state().armed, false);
  assert.equal((await summarizer.maybeSummarize('timer')).error, 'closed');
});

// ---------------------------------------------------------------------------
// D3 fallback
// ---------------------------------------------------------------------------

test('D3 fallback：会话抛错 → source:fallback、有表头、有界、rev 照样前进、日志有一行', async (t) => {
  const { store, log, summarizer, lines } = setup(t, {
    promptSession: async () => {
      throw new Error('model down');
    },
  });
  log.push(40, (seq) => '第 ' + seq + ' 条：把周报发群里');
  const out = await summarizer.maybeSummarize('count');
  assert.equal(out.ok, true);
  const only = store.list()[0];
  assert.equal(only.source, 'fallback');
  assert.match(only.text, /^\[digest\] 40 条群消息（seq 1-40/);
  assert.ok(Array.from(only.text).length <= DIGEST_TEXT_MAX);
  assert.ok(only.text.includes('seq=1 '), '兜底摘要里要带原文开头');
  assert.ok(store.value().rev >= 40, '平面照常前进');
  assert.equal(await waitFor(() => lines.includes('[digest] model skipped reason=error')), true,
    'D3：模型挂了只留一行 model skipped，地板照旧在盘上');
  assert.ok(lines.some((line) => line.startsWith('[digest] append id=d-1-40 source=fallback')));
});

test('D3b fallback：摘要会话根本不存在（没注入）也不卡住平面', async (t) => {
  const { store, log, summarizer, lines } = setup(t, { promptSession: null });
  log.push(41);
  const out = await summarizer.maybeSummarize('count');
  assert.equal(out.ok, true);
  assert.equal(store.count(), 1);
  assert.equal(store.list()[0].source, 'fallback');
  assert.equal(await waitFor(() => lines.includes('[digest] model skipped reason=error')), true,
    'D3b：没注入提示通道 = 模型那一趟跳过（reason=error），地板照旧落盘');
});

test('D3c fallback：提示超时（注入的时钟）也走兜底，不会挂着不动', async (t) => {
  const { store, log, summarizer, lines } = setup(t, {
    promptSession: () => new Promise(() => {}),
    promptTimeoutMs: 5,
  });
  log.push(40);
  const out = await summarizer.maybeSummarize('count');
  assert.equal(out.ok, true);
  assert.equal(store.list()[0].source, 'fallback');
  assert.equal(await waitFor(() => lines.includes('[digest] model skipped reason=timeout')), true,
    'D3c：超时只留一行 model skipped reason=timeout');
});

// ---------------------------------------------------------------------------
// D4 上限
// ---------------------------------------------------------------------------

test('D4 25 条摘要 → 盘上留最新 20；平面只给 5 条、新的在前', async (t) => {
  const { store, dir, log } = setup(t);
  log.push(25 * 40);
  for (let index = 0; index < 25; index += 1) {
    const out = store.append({
      fromSeq: index * 40 + 1,
      toSeq: (index + 1) * 40,
      at: 1_000 + index,
      source: index % 5 === 0 ? 'fallback' : 'agent',
      text: '第 ' + (index + 1) + ' 份摘要',
    });
    assert.equal(out.ok, true);
  }
  assert.equal(store.count(), DIGEST_KEEP);
  const file = fileOf(dir);
  assert.equal(file.version, 1);
  assert.equal(file.digests.length, DIGEST_KEEP);
  assert.equal(file.digests[file.digests.length - 1].digestId, 'd-961-1000', '最新那条必须在');
  assert.equal(file.digests[0].digestId, 'd-201-240', '最旧的 5 条被丢掉');

  const plane = store.value();
  assert.equal(plane.digests.length, DIGEST_PLANE_LIMIT);
  assert.deepEqual(plane.digests.map((row) => row.toSeq), [1000, 960, 920, 880, 840]);
  assert.equal(plane.rev, 1000);
  assert.equal(plane.hubId, 'peer-hub');
});

// ---------------------------------------------------------------------------
// D5 清洗
// ---------------------------------------------------------------------------

test('D5 清洗：控制字符与超长行 → 有界、无控制字符（agent 与 fallback 两条路）', async (t) => {
  const nasty = '好的\u0000\u0007\u001b[31m红字\u001b[0m ' + 'X'.repeat(5_000);
  const { store, log, summarizer } = setup(t, {
    promptSession: async () => ({ sessionId: 's-1', reused: true, reply: nasty }),
  });
  log.push(40, () => nasty);
  await summarizer.maybeSummarize('count');
  assert.equal(await settleModel(store, 1), true, 'D5：升级那条要真的落地才谈得上清洗');
  const agent = modelEntries(store)[0];
  assert.equal(agent.source, 'agent');
  assert.ok(Array.from(agent.text).length <= DIGEST_TEXT_MAX);
  assert.equal(CONTROL.test(agent.text), false);
  assert.equal(agent.text.endsWith('…'), true, '超长要被截断并留可见的省略号');

  const fallback = setup(t, {
    promptSession: async () => {
      throw new Error('nope');
    },
  });
  fallback.log.push(40, () => nasty);
  await fallback.summarizer.maybeSummarize('count');
  const row = fallback.store.list()[0];
  assert.equal(row.source, 'fallback');
  assert.ok(Array.from(row.text).length <= DIGEST_TEXT_MAX);
  assert.equal(CONTROL.test(row.text), false);
});

// ---------------------------------------------------------------------------
// D6 成员采纳 / 非 hub 作者忽略
// ---------------------------------------------------------------------------

test('D6 成员采纳 hub 摘要；非 hub 作者（哪怕 rev 更大）被忽略，盘上不动', async (t) => {
  const hubDir = tempDir(t);
  const memberDir = tempDir(t);
  const hub = new GroupDigestStore({ stateDir: hubDir, hubId: 'peer-hub', now: () => 5 });
  hub.append({ fromSeq: 1, toSeq: 40, at: 100, source: 'agent', text: 'hub 写的摘要' });
  const plane = hub.value();
  assert.deepEqual(Object.keys(plane).sort(), ['digests', 'hubId', 'rev']);
  assert.equal(plane.rev, 40);
  assert.equal(plane.hubId, 'peer-hub');

  const member = new GroupDigestStore({ stateDir: memberDir, hubId: '', now: () => 5 });
  const applied = member.setReplica(plane, { hubId: 'peer-hub' });
  assert.equal(applied.adopted, true);
  assert.equal(applied.rev, 40);
  assert.equal(member.count(), 1);
  assert.equal(member.list()[0].text, 'hub 写的摘要');
  const before = JSON.stringify(member.list());

  const forged = {
    rev: 9_999,
    hubId: 'peer-evil',
    digests: [{ digestId: 'd-41-80', fromSeq: 41, toSeq: 80, at: 200, source: 'agent', text: '伪造摘要' }],
  };
  const ignored = member.setReplica(forged, { hubId: 'peer-hub' });
  assert.equal(ignored.adopted, false);
  assert.equal(ignored.error, 'not-hub-authored');
  assert.equal(JSON.stringify(member.list()), before, '非 hub 作者的摘要一个字节都不落盘');
  assert.equal(fileOf(memberDir).digests.length, 1);

  // 同一份平面再来一次（rev 没变）= 不采纳，也不重写
  const repeat = member.setReplica(plane, { hubId: 'peer-hub' });
  assert.equal(repeat.adopted, false);
});

// ---------------------------------------------------------------------------
// D7 成员节点不建摘要会话
// ---------------------------------------------------------------------------

test('D7 成员节点绝不建摘要会话：零次 create 调用、盘上一条都没有', async (t) => {
  let creates = 0;
  const lines = [];
  const dir = tempDir(t);
  const store = new GroupDigestStore({ stateDir: dir, hubId: '', now: () => 1 });
  const log = fakeLog();
  log.push(200);
  const summarizer = createHubSummarizer({
    isHub: false,
    store,
    messages: (fromSeq) => log.read(fromSeq),
    promptSession: async () => {
      creates += 1;
      return { sessionId: 's-1', reused: false, reply: '不该出现' };
    },
    stateDir: dir,
    log: (line) => lines.push(line),
  });
  assert.equal(summarizer.isHub, false);
  assert.equal(summarizer.noteNew().error, 'hub-only');
  assert.equal(summarizer.tick().error, 'hub-only');
  assert.equal((await summarizer.maybeSummarize('timer')).error, 'hub-only');
  assert.equal((await summarizer.maybeSummarize('count')).error, 'hub-only');
  assert.equal(summarizer.start().error, 'hub-only');
  assert.equal(creates, 0, '成员节点一次都不该建摘要会话');
  assert.equal(store.count(), 0);
  assert.equal(fs.existsSync(path.join(dir, 'group-digest-session.json')), false);
  assert.ok(lines.includes('[digest] summarizer disabled role=member'));
});

test('D7b hub 侧会话造一次、用到底（同一个 sessionId 反复用）', async (t) => {
  const seen = [];
  const prompt = async (sessionId) => {
    seen.push(sessionId);
    return { sessionId: 's-digest', reused: sessionId !== '', reply: '摘要' };
  };
  const { store, log, summarizer, dir } = setup(t, { promptSession: prompt, sessionMode: 'reuse' });
  log.push(40);
  await summarizer.maybeSummarize('count');
  assert.equal(await waitFor(() => summarizer.sessionId === 's-digest'), true,
    'reuse：先等第一趟的模型回话把 sessionId 落定');
  log.push(40);
  await summarizer.maybeSummarize('count');
  assert.equal(await waitFor(() => seen.length === 2), true);
  assert.deepEqual(seen, ['', 's-digest']);
  assert.equal(detEntries(store).length, 2, '两批各自的地板条目都在');
  assert.equal(summarizer.sessionId, 's-digest');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'group-digest-session.json'), 'utf8')), {
    sessionId: 's-digest',
  });
});

// ---------------------------------------------------------------------------
// D8 坏文件
// ---------------------------------------------------------------------------

test('D8 group-digests.json 坏掉 → 读成空、不抛错，下一次写成功', async (t) => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, 'group-digests.json'), '{ 这不是 JSON', { mode: 0o600 });
  const store = new GroupDigestStore({ stateDir: dir, hubId: 'peer-hub', now: () => 9 });
  assert.deepEqual(store.list(), []);
  assert.equal(store.count(), 0);
  assert.equal(store.rev, 0);
  assert.deepEqual(store.value(), { rev: 0, hubId: 'peer-hub', digests: [] });

  const out = store.append({ fromSeq: 1, toSeq: 5, at: 1, source: 'fallback', text: '兜底摘要' });
  assert.equal(out.ok, true);
  assert.equal(store.count(), 1);
  const file = JSON.parse(fs.readFileSync(path.join(dir, 'group-digests.json'), 'utf8'));
  assert.equal(file.version, 1);
  assert.equal(file.digests.length, 1);
});

// ---------------------------------------------------------------------------
// D9 非空性：哪条断言会在「窗口从全部消息算」/「删掉 fallback」时变红
// ---------------------------------------------------------------------------

test('D9 非空性：窗口只算新消息 / fallback 必须存在', async (t) => {
  // 变异 A：若窗口从**全部**消息起算（而不是上一条摘要之后），
  //   第二条摘要的 fromSeq 会是 1 而不是 81 —— 下面这一条就是会红的那个断言。
  const { store, log, summarizer } = setup(t, {
    promptSession: async (sessionId) => ({ sessionId: sessionId || 's-1', reused: true, reply: '摘要' }),
  });
  log.push(80);
  await summarizer.maybeSummarize('count');
  const firstWave = detEntries(store).length;
  assert.ok(firstWave >= 1, '第一波地板条目必须已落盘');
  assert.equal(store.list()[0].fromSeq, 1);
  assert.equal(detEntries(store)[firstWave - 1].toSeq, 80, 'A: 第一波覆盖到 80');
  log.push(5);
  await summarizer.maybeSummarize('timer');
  const wave = detEntries(store).slice(firstWave);
  assert.equal(wave[0].fromSeq, 81, 'A: 窗口必须从上次摘要之后起算');
  assert.equal(wave[wave.length - 1].toSeq, 85);
  // 变异 A 的第二个红点：没有新消息时窗口若从 0 起算，这里会多出一条 d-1-80
  const empty = await summarizer.maybeSummarize('timer');
  assert.equal(empty.error, 'no-new', 'A: 没有新消息就只能是 no-new');
  assert.equal(detEntries(store).length, firstWave + wave.length);

  // 变异 B：若删掉 fallback 这条路，会话抛错时**一条摘要都不会落盘** ——
  //   下面 count===1 与 source==='fallback' 两条断言就是会红的那些。
  const broken = setup(t, {
    promptSession: async () => {
      throw new Error('model down');
    },
  });
  broken.log.push(40);
  const out = await broken.summarizer.maybeSummarize('count');
  assert.equal(out.ok, true, 'B: 会话挂了也要有摘要');
  assert.equal(broken.store.count(), 1, 'B: 删掉 fallback 这里会是 0');
  assert.equal(broken.store.list()[0].source, 'fallback', 'B: 兜底摘要必须标 fallback');
});

// ---------------------------------------------------------------------------
// 提问通道的两种返回形状（真机事故回归：新建分支曾读 asked?.sessionId → 永远空串）
// ---------------------------------------------------------------------------

test('S1 createSessionPrompt：新建会话拿到「裸 sessionId 字符串」，不能因为读错形状而放弃', async () => {
  const asked = [];
  const runner = {
    async ask(prompt, options) {
      asked.push({ prompt, options });
      return 's-new-1'; // ← 裸字符串，不是对象
    },
    async poll() { return { status: 'done', reply: '摘要正文' }; },
  };
  const prompt = createSessionPrompt({ runner });
  const out = await prompt('', '总结这一段');
  assert.equal(out.sessionId, 's-new-1');
  assert.equal(out.reply, '摘要正文');
  assert.equal(out.reused, false);
  assert.equal(asked.length, 1);
  assert.equal(asked[0].options, undefined, '新建分支不许传 options（形状契约的另一半）');
});

test('S2 createSessionPrompt：续聊拿到对象形状并如实回报 reused', async () => {
  const asked = [];
  const runner = {
    async ask(prompt, options) { asked.push(options); return { sessionId: 's-old-9', reused: true }; },
    async poll() { return { status: 'done', reply: 'ok' }; },
  };
  const out = await createSessionPrompt({ runner })('s-old-9', '继续');
  assert.equal(out.sessionId, 's-old-9');
  assert.equal(out.reused, true);
  assert.deepEqual(asked, [{ sessionId: 's-old-9' }]);
});

test('S3 createSessionPrompt：拿不到 sessionId 就抛 no-session（让调用方走确定性兜底）', async () => {
  const runner = { async ask() { return ''; }, async poll() { return { status: 'done', reply: 'x' }; } };
  await assert.rejects(() => createSessionPrompt({ runner })('', 'p'), /no-session/);
});

test('S4 createSessionPrompt：poll 报错向上抛，超时抛 timeout（带 code）', async () => {
  const errRunner = { async ask() { return 's1'; }, async poll() { return { status: 'error', error: 'boom' }; } };
  await assert.rejects(() => createSessionPrompt({ runner: errRunner })('', 'p'), /boom/);
  let tick = 0;
  const slow = { async ask() { return 's1'; }, async poll() { return { status: 'running' }; } };
  await assert.rejects(
    () => createSessionPrompt({ runner: slow, waitMs: 5, now: () => (tick += 10) })('', 'p'),
    (error) => error.code === 'timeout',
  );
});

test('S5 createSessionPrompt：没有 runner / runner 缺 poll 时返回 null（不假装能提问）', () => {
  assert.equal(createSessionPrompt({}), null);
  assert.equal(createSessionPrompt({ runner: { ask: async () => 'x' } }), null);
});

// ---------------------------------------------------------------------------
// T1-T6 正文 handoff：摘要正文从文件读，轮询回来的 reply 只当兜底
//
// 真机事故：两条摘要的 text 都恰好 120 字并以 "…" 收尾，导致整条消息被吞掉。
// 修法不是去猜 poll 那条路为什么截断，而是**不再依赖它**：提示让会话把正文写进
// <stateDir>/digest-out.txt，读完即删；文件缺席才退回 reply。
// ---------------------------------------------------------------------------

test('T1 文件优先：写 700 字文件、回复只有 120 字截断 → 落盘的是文件那份', async (t) => {
  let dir = '';
  // 700 code points，带一个只有文件里才有的开头标记（回复里没有）
  const fileBody = '摘要起点-' + '摘'.repeat(695);
  // 真机那条形状：119 字 + "…" = 恰好 120
  const truncated = '回'.repeat(119) + '…';
  const ctx = setup(t, {
    promptSession: async (sessionId) => {
      fs.writeFileSync(outPathOf(dir), fileBody, 'utf8');
      return { sessionId: sessionId || 's-1', reused: sessionId !== '', reply: truncated };
    },
  });
  dir = ctx.dir;
  ctx.log.push(40);
  const out = await ctx.summarizer.maybeSummarize('count');
  assert.equal(out.ok, true);
  assert.equal(Array.from(fileBody).length, 700);
  assert.equal(Array.from(truncated).length, 120);
  assert.equal(await settleModel(ctx.store, 1), true, 'T1：升级那一趟要真的落地');
  const only = modelEntries(ctx.store)[0];
  assert.equal(only.source, 'agent');
  assert.equal(only.text, fileBody, 'T6-A1：先读回复的变异下这条变红');
  assert.equal(only.text.startsWith('摘要起点-'), true, 'T6-A2：正文必须来自文件');
  assert.ok(ctx.lines.includes('[digest] source=file chars=700'));
  assert.equal(ctx.lines.some((line) => line.startsWith('[digest] source=reply')), false);
});

test('T2 文件缺席就退回回复：本趟没写文件、回复 300 字照样能用', async (t) => {
  const reply = '群'.repeat(300);
  const ctx = setup(t, {
    promptSession: async (sessionId) => ({ sessionId: sessionId || 's-1', reused: true, reply }),
  });
  ctx.log.push(40);
  await ctx.summarizer.maybeSummarize('count');
  assert.equal(await settleModel(ctx.store, 1), true);
  const only = modelEntries(ctx.store)[0];
  assert.equal(only.source, 'agent');
  assert.equal(only.text, reply);
  assert.ok(ctx.lines.includes('[digest] source=reply chars=300'));
  assert.equal(ctx.lines.some((line) => line.startsWith('[digest] source=file')), false);
});

test('T3 陈旧文件不得冒充新摘要：上一趟留下的 digest-out.txt + 空回复 → 确定性兜底', async (t) => {
  const stale = '上一趟的陈旧摘要-一个字都不许出现';
  const ctx = setup(t, {
    promptSession: async (sessionId) => ({ sessionId: sessionId || 's-1', reused: true, reply: '' }),
  });
  fs.writeFileSync(outPathOf(ctx.dir), stale, 'utf8');
  ctx.log.push(40);
  const out = await ctx.summarizer.maybeSummarize('count');
  assert.equal(out.ok, true);
  const only = ctx.store.list()[0];
  assert.equal(only.source, 'fallback', 'T6-B1：提示前不删文件的变异下这条变红');
  assert.equal(only.text.includes(stale), false, 'T6-B2：陈旧正文不许进摘要');
  assert.match(only.text, /^\[digest\] 40 条群消息（seq 1-40/);
  assert.equal(fs.existsSync(outPathOf(ctx.dir)), false, 'T6-B3：兜底之后也要删干净');
});

test('T4 handoff 文件读完就删：成功之后与失败之后 stateDir 都不留文件', async (t) => {
  let dir = '';
  const good = setup(t, {
    promptSession: async (sessionId) => {
      fs.writeFileSync(outPathOf(dir), '写完就该被删掉的摘要', 'utf8');
      return { sessionId: sessionId || 's-1', reused: true, reply: '' };
    },
  });
  dir = good.dir;
  good.log.push(40);
  await good.summarizer.maybeSummarize('count');
  assert.equal(await settleModel(good.store, 1), true);
  assert.equal(modelEntries(good.store)[0].text, '写完就该被删掉的摘要');
  assert.equal(fs.existsSync(outPathOf(dir)), false, '成功路径：读完即删');

  let dir2 = '';
  const bad = setup(t, {
    promptSession: async () => {
      fs.writeFileSync(outPathOf(dir2), '失败前的半成品', 'utf8');
      throw new Error('model down');
    },
  });
  dir2 = bad.dir;
  bad.log.push(40);
  const out = await bad.summarizer.maybeSummarize('count');
  assert.equal(out.ok, true);
  assert.equal(bad.store.list()[0].source, 'fallback');
  assert.equal(await waitFor(() => fs.existsSync(outPathOf(dir2)) === false), true,
    '失败路径：也不许留下 agent 写的文件');
});

test('T5 文件里塞 5000 字 + 控制字符 → 收到 DIGEST_TEXT_MAX、控制字符抹掉、回复不使用', async (t) => {
  let dir = '';
  const huge = '好\u0000\u0007\u001b[31m红字 ' + 'X'.repeat(5_000);
  const ctx = setup(t, {
    promptSession: async (sessionId) => {
      fs.writeFileSync(outPathOf(dir), huge, 'utf8');
      return { sessionId: sessionId || 's-1', reused: true, reply: '不该用到的回复' };
    },
  });
  dir = ctx.dir;
  ctx.log.push(40);
  await ctx.summarizer.maybeSummarize('count');
  assert.equal(await settleModel(ctx.store, 1), true);
  const only = modelEntries(ctx.store)[0];
  assert.equal(only.source, 'agent');
  assert.ok(Array.from(only.text).length <= DIGEST_TEXT_MAX, '文件正文同样受 DIGEST_TEXT_MAX 约束');
  assert.equal(only.text.endsWith('…'), true, '超长要以省略号收尾');
  assert.equal(CONTROL.test(only.text), false, '控制字符一律抹掉');
  assert.equal(only.text.includes('不该用到的回复'), false, '有文件就不看回复');
});

test('T6 非空性：哪条断言会在「先读回复」/「提示前不删文件」两种变异下变红', async (t) => {
  // 变异 A = compose() 先读回复（只有回复为空才看文件）：
  //   T1 的 assert.equal(only.text, fileBody) 与 startsWith('摘要起点-') 立刻变红 ——
  //   120 字的预览会盖掉 700 字的文件。同样的形状在这里再钉一次优先级。
  let dir = '';
  const fileBody = '文件正本-' + 'A'.repeat(695);
  const ctx = setup(t, {
    promptSession: async (sessionId) => {
      fs.writeFileSync(outPathOf(dir), fileBody, 'utf8');
      return { sessionId: sessionId || 's-1', reused: true, reply: 'B'.repeat(119) + '…' };
    },
  });
  dir = ctx.dir;
  ctx.log.push(40);
  await ctx.summarizer.maybeSummarize('count');
  assert.equal(await settleModel(ctx.store, 1), true);
  assert.equal(modelEntries(ctx.store)[0].text, fileBody, 'A1：文件永远赢过回复（= T1 的那条断言）');
  assert.equal(Array.from(modelEntries(ctx.store)[0].text).length, 700, 'A2：长度也是文件那份');

  // 变异 B = 去掉提示前的 unlink：
  //   T3 的 source==='fallback' 与 includes(stale)===false 变红（上一趟的正文会被当成本趟摘要）。
  //   这里把陈旧文件摆在同一位置、本趟什么都不写，确认它不被采纳。
  const stale = '陈旧摘要-请勿采纳';
  const guard = setup(t, {
    promptSession: async (sessionId) => ({ sessionId: sessionId || 's-1', reused: true, reply: '' }),
  });
  fs.writeFileSync(outPathOf(guard.dir), stale, 'utf8');
  guard.log.push(40);
  await guard.summarizer.maybeSummarize('count');
  const guarded = guard.store.list()[0];
  assert.equal(guarded.source, 'fallback', 'B1：提示前必须删文件（= T3 的那条断言）');
  assert.equal(guarded.text.includes(stale), false, 'B2：陈旧正文不许入摘要');
});

// ---------------------------------------------------------------------------
// X1-X6 handoff 文件必须落在**本机会话的工作区里**
//
// 真机事故（hub，0.13.0-α）：摘要要么 13 s 成功（source=file），要么 553 s / 595 s
// 一路挂到预算耗尽（model skipped reason=timeout）。双峰的成因不是模型慢，而是
// "写摘要"这一步在申请提权：handoff 老路径 <stateDir>/digest-out.txt 在 session 的
// workspace-write 沙箱**外面**（真机上 stateDir 是工作区的上一级，工作区默认 = <stateDir>/workspace），
// 没人审批那次申请，整轮就一直等。
// 修法：路径挪到 <workspace>/.lan-peers-digest/digest-out.txt —— 沙箱内，永远当场放行。
//
// 非空性（X6）：路径一旦指回 stateDir，X1 的精确相等断言（X1-A1）立刻变红；
// 而 X1-A2 是同一件事的第二种说法（前缀不许是 stateDir）。两条都留着：
// 只写 A2 的话，「挪到别的任意目录」仍能通过。
// ---------------------------------------------------------------------------

/** 从提示里取出落盘那一行的绝对路径（没有落盘指令就是空串） */
const handoffPathIn = (prompt) => {
  const match = /路径：(.+digest-out.txt)/.exec(String(prompt));
  return match ? match[1] : '';
};

test('X1 提示里的 handoff 路径在 workspace 内、在专用子目录里（不是 stateDir）', async (t) => {
  const ws = tempDir(t);
  let prompt = '';
  const ctx = setup(t, {
    workspace: ws,
    promptSession: async (sessionId, incoming) => {
      prompt = incoming;
      return { sessionId: sessionId || 's-1', reused: true, reply: 'DONE' };
    },
  });
  ctx.log.push(40);
  await ctx.summarizer.maybeSummarize('count');
  assert.equal(await settleModel(ctx.store, 1), true, 'X1：模型那一趟要真的执行（提示确实发了）');
  // X1-A1（非空性）：把路径指回 stateDir，这条立刻变红 —— 它就是这次修复的那一条断言
  assert.equal(
    handoffPathIn(prompt),
    path.join(path.resolve(ws), DIGEST_HANDOFF_DIR, DIGEST_OUT_FILE),
    'X6-A1：handoff 必须正好是 <workspace>/.lan-peers-digest/digest-out.txt',
  );
  assert.match(prompt, /\.lan-peers-digest/, 'X6-A1b：专用子目录名是字面量（防止常量被改成别处）');
  // X1-A2：同一件事的第二种说法
  assert.equal(
    handoffPathIn(prompt).startsWith(path.resolve(ctx.dir) + path.sep),
    false,
    'X6-A2：绝不许再落在 stateDir 里',
  );
  assert.match(prompt, /只写一个词：DONE/, 'DONE-only 的回复指令原样保留');
});

test('X2 workspace 缺席 → 还是 <stateDir>/digest-out.txt（老安装一字不差）', async (t) => {
  let prompt = '';
  const ctx = setup(t, {
    promptSession: async (sessionId, incoming) => {
      prompt = incoming;
      return { sessionId: sessionId || 's-1', reused: true, reply: 'DONE' };
    },
  });
  ctx.log.push(40);
  await ctx.summarizer.maybeSummarize('count');
  assert.equal(await settleModel(ctx.store, 1), true);
  assert.equal(
    handoffPathIn(prompt),
    path.join(path.resolve(ctx.dir), DIGEST_OUT_FILE),
    'X2-B1：没接 workspace 的老安装，路径必须与今天一字不差',
  );
  assert.equal(String(prompt).includes(DIGEST_HANDOFF_DIR), false, 'X2-B2：老路径不许凭空多出子目录');
  // 纯函数层面的同一件事（hub 与接收端共用这一份）
  assert.equal(resolveHandoffPath({ stateDir: ctx.dir }).outFile, path.join(path.resolve(ctx.dir), DIGEST_OUT_FILE));
  assert.equal(resolveHandoffPath({ stateDir: ctx.dir }).dir, '', '老路径不需要 mkdir');
  assert.equal(resolveHandoffPath({}).outFile, '', '既没 workspace 也没 stateDir：不带落盘指令（老路）');
});

test('X3 目录在提示之前建好、读完只删文件不删目录', async (t) => {
  const ws = tempDir(t);
  const dir = path.join(ws, DIGEST_HANDOFF_DIR);
  const file = path.join(dir, DIGEST_OUT_FILE);
  const body = '工作区里的摘要-' + '摘'.repeat(40);
  let existedAtPrompt = null;
  let modeAtPrompt = 0;
  const ctx = setup(t, {
    workspace: ws,
    promptSession: async (sessionId) => {
      existedAtPrompt = fs.existsSync(dir);
      if (existedAtPrompt) modeAtPrompt = fs.statSync(dir).mode & 0o777;
      fs.writeFileSync(file, body, 'utf8');
      return { sessionId: sessionId || 's-1', reused: true, reply: 'DONE' };
    },
  });
  ctx.log.push(40);
  await ctx.summarizer.maybeSummarize('count');
  assert.equal(await settleModel(ctx.store, 1), true);
  assert.equal(existedAtPrompt, true, 'X3-C1：提示那一刻目录必须已经存在（否则会话写不出正文）');
  // Windows 上 mkdir 的 mode 不生效（S_IFDIR | 0666），只在 POSIX 上钉住 0700
  if (process.platform !== 'win32') assert.equal(modeAtPrompt, 0o700, 'X3-C2：目录 0700');
  assert.equal(modelEntries(ctx.store)[0].text, body, 'X3-C3：正文来自工作区里的文件');
  assert.equal(fs.existsSync(file), false, 'X3-C4：读完即删');
  assert.equal(fs.existsSync(dir), true, 'X3-C5：目录绝不许被删');
});

test('X5 新路径下的陈旧文件同样不得冒充本趟摘要', async (t) => {
  const ws = tempDir(t);
  const dir = path.join(ws, DIGEST_HANDOFF_DIR);
  const file = path.join(dir, DIGEST_OUT_FILE);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stale = '上一趟的陈旧摘要-一个字都不许出现';
  fs.writeFileSync(file, stale, 'utf8');
  const ctx = setup(t, {
    workspace: ws,
    promptSession: async (sessionId) => ({ sessionId: sessionId || 's-1', reused: true, reply: '' }),
  });
  ctx.log.push(40);
  const out = await ctx.summarizer.maybeSummarize('count');
  assert.equal(out.ok, true);
  const only = ctx.store.list()[0];
  assert.equal(only.source, 'fallback', 'X5-D1：提示前不删（新路径上）这条就变红');
  assert.equal(only.text.includes(stale), false, 'X5-D2：陈旧正文不许进摘要');
  assert.equal(fs.existsSync(file), false, 'X5-D3：兜底之后也要删干净');
  assert.equal(fs.existsSync(dir), true, 'X5-D4：目录留着（下一趟还要用）');
});

// ---------------------------------------------------------------------------
// N1-N5 兜底必须交代自己没列出的消息 / 摘要那一趟必须有 180 s
//
// 真机事故两件（2026-11-22 hub）：
//   ① 换成交接文件之后四次摘要**全** fallback reason=timeout、source=file 一次没执行过
//      —— 提示多了一趟工具往返，60 s 不够；
//   ② d-198-227 那 21 条消息只渲染出 seq 198-200，剩下 18 条无声消失（兜底正文 800 字硬帽）。
// ---------------------------------------------------------------------------

/** 省略标记（必须是最后一行）：`…（还有 N 条未列出，可在群里按 seq 查看）` */
const OMIT_MARK = /…（还有 (\d+) 条未列出，可在群里按 seq 查看）/;

/** 从产出的正文里数真正列出来的消息条数（省略标记那一行不算） */
const listedCount = (text) => text.split('\n').filter((line) => /^- seq=\d+ /.test(line)).length;

const batchOf = (count, filler) => Array.from({ length: count }, (_, index) => ({
  seq: index + 1,
  name: 'alice',
  text: filler(index + 1),
}));

test('N1 25 条消息：装下的条数比 800 字预算时更多，并带**精确**的省略标记（N 按正文算）', async () => {
  const batch = batchOf(25, (seq) => '第 ' + seq + ' 条：' + '进'.repeat(90));
  const text = fallbackDigestText(batch);
  const older = fallbackDigestText(batch, { chars: 800 });
  const listed = listedCount(text);
  const listedBefore = listedCount(older);

  assert.ok(listed > listedBefore,
    '更宽的预算必须装更多条：现在 ' + listed + ' 条，800 字时只有 ' + listedBefore + ' 条');
  const found = text.match(OMIT_MARK);
  assert.ok(found, 'N1：漏了消息却没有省略标记 —— 标记失踪时变红的就是这一条');
  assert.equal(Number(found[1]), 25 - listed, 'N 必须等于「25 减去实际列出的条数」（从正文算，不写死）');
  assert.equal(text.endsWith(found[0]), true, '省略标记必须是最后一行');
  assert.ok(Array.from(text).length <= DIGEST_TEXT_MAX, '标记算在清洗后的有界正文内');
  assert.match(text, /^\[digest\] 25 条群消息（seq 1-25/, '表头保持原样');

  // 每行原文按 ~120 字截断：一条长消息不再独自吃掉整个预算
  const clipped = fallbackDigestText([{ seq: 1, name: 'bob', text: 'x'.repeat(400) }]);
  const firstLine = clipped.split('\n')[1];
  assert.ok(Array.from(firstLine.slice(firstLine.indexOf(': ') + 2)).length <= DIGEST_FALLBACK_LINE_MAX,
    '单条原文一行最多 ' + DIGEST_FALLBACK_LINE_MAX + ' 字');
});

test('N2 小批次全部装得下：**没有**省略标记', async () => {
  const batch = batchOf(3, (seq) => '第 ' + seq + ' 条：短消息');
  const text = fallbackDigestText(batch);
  assert.equal(listedCount(text), 3, '三条都要列出来');
  assert.equal(OMIT_MARK.test(text), false, 'N2：全列出来了就一个标记都不许有');
  assert.equal(text.includes('未列出'), false);
  assert.equal(text.endsWith('）'), false, '末行是一条消息，不是标记');
});

/** 假时钟 + 假定时器：advance() 只让到期的守卫触发 —— 真机上等价于「跑过了多少秒」 */
function fakeClock() {
  const state = { t: 0, armed: [] };
  return {
    state,
    setTimeoutFn: (fn, ms) => {
      const handle = { at: state.t + ms, fn, done: false };
      state.armed.push(handle);
      return handle;
    },
    clearTimeoutFn: (handle) => { if (handle) handle.done = true; },
    advance(ms) {
      state.t += ms;
      for (const handle of state.armed) {
        if (!handle.done && handle.at <= state.t) {
          handle.done = true;
          handle.fn();
        }
      }
    },
  };
}

test('N3 预算 180 s：提示在假时钟走到 90 s（>60 s 且 <180 s）才回话 → 仍然 source=file', async (t) => {
  const clock = fakeClock();
  let dir = '';
  let release = () => {};
  const ctx = setup(t, {
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    now: () => 1_700_000_000_000 + clock.state.t,
    promptSession: (sessionId) => new Promise((resolve) => {
      release = () => {
        fs.writeFileSync(outPathOf(dir), '九十秒才写完的摘要', 'utf8');
        resolve({ sessionId: sessionId || 's-1', reused: true, reply: 'DONE' });
      };
    }),
  });
  dir = ctx.dir;
  ctx.log.push(40);
  const turn = ctx.summarizer.maybeSummarize('count');
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(clock.state.armed.length, 1, '超时守卫必须真的被 arm 起来');
  // 断言"守卫臂在常量上"而不是写死数值：常量 180s→300s 时这里不该假红（真机需要更长预算）
  assert.equal(clock.state.armed[0].at, DIGEST_PROMPT_TIMEOUT_MS, 'N3：预算退回 60 s 时这条先红（守卫会挂在 60_000）');
  clock.advance(90_000); // 真机上这就是「这一趟跑了 90 秒」
  release(); // 90 s 那一刻提示回话、交接文件写好
  const out = await turn;

  assert.equal(out.ok, true);
  assert.equal(detEntries(ctx.store).length, 1, 'N3：地板在 t=0 就已经落盘（不等这 90 s）');
  assert.equal(await settleModel(ctx.store, 1), true);
  const only = modelEntries(ctx.store)[0];
  assert.equal(only.source, 'agent', 'N3：预算仍是 60 s 时 90 s 这一趟已经超时 → 这里会是 fallback');
  assert.equal(only.text, '九十秒才写完的摘要', 'N3：超时变异下正文会变成兜底表头');
  assert.ok(ctx.lines.some((line) => line === '[digest] turn ms=90000 source=file'),
    'turn 日志要同时给出耗时与来源');
});

test('N4 超时失败也留一行 turn 日志：[digest] turn ms=<n> source=fallback（ms 是数字）', async (t) => {
  let clock = 1_700_000_000_000;
  const ctx = setup(t, {
    now: () => (clock += 5_000),
    promptSession: async () => {
      throw Object.assign(new Error('timeout'), { code: 'timeout' });
    },
  });
  ctx.log.push(40);
  const out = await ctx.summarizer.maybeSummarize('count');
  assert.equal(out.ok, true);
  assert.equal(ctx.store.list()[0].source, 'fallback');
  assert.equal(await waitFor(() => ctx.lines.includes('[digest] model skipped reason=timeout')), true,
    '失败原因照旧单独一行（model skipped reason=timeout）');
  const line = ctx.lines.find((row) => /^\[digest\] turn ms=\d+ source=fallback$/.test(row));
  assert.ok(line, 'N4：失败那一趟也必须留下 turn ms=… source=fallback');
  const ms = Number(line.match(/ms=(\d+)/)[1]);
  assert.ok(Number.isFinite(ms) && ms > 0, 'ms 必须是真数字（不是 <n>、不是空）');
});

test('N5 非空性：标记失踪时红的是哪条断言；预算退回 60 s 时红的是哪条', async () => {
  // 变异 A = 兜底不再写省略标记（悄悄少给消息）：
  //   N1 的 assert.ok(found) 立刻红 —— 找不到「…（还有 N 条未列出…」；
  //   紧接着 assert.equal(Number(found[1]), 25 - listed) 也会红。
  //   也就是「N1 里的 found 断言」是钉住标记的那条。
  const batch = batchOf(25, (seq) => '第 ' + seq + ' 条：' + '进'.repeat(90));
  const text = fallbackDigestText(batch);
  assert.ok(25 - listedCount(text) > 0, 'A：这一批必须真的装不下（否则标记无从谈起）');
  assert.match(text, OMIT_MARK, 'A：有消息没列出就必须有标记');
  // 变异 A2 = 兜底预算回到 800：N1 的 listed > listedBefore 与
  //   assert.equal(DIGEST_FALLBACK_CHARS, DIGEST_TEXT_MAX) 会红。
  assert.equal(DIGEST_FALLBACK_CHARS, DIGEST_TEXT_MAX, 'A2：兜底预算必须等于 DIGEST_TEXT_MAX');

  // 变异 B = DIGEST_PROMPT_TIMEOUT_MS 退回 60_000：
  //   N3 的 assert.equal(clock.state.armed[0].at, 180_000) 先红；
  //   就算只把守卫留在 60 s，N3 的 assert.equal(only.source, 'agent') 也会红（90 s 已超时 → fallback）。
  assert.ok(DIGEST_PROMPT_TIMEOUT_MS >= 180_000, 'B：摘要那一趟的预算不得低于 180s（真机实测 168s 的活要能装下）');
});

// ---------------------------------------------------------------------------
// Q 摘要会话模式：per-batch（默认，一趟新会话） vs reuse（造一次用到底）
// ---------------------------------------------------------------------------

test("Q1 per-batch 默认：两趟摘要都新建会话（见 ['', '']），盘上不落会话文件", async (t) => {
  const seen = [];
  const prompt = async (sessionId) => {
    seen.push(sessionId);
    return { sessionId: 's-' + seen.length, reused: sessionId !== '', reply: '第 ' + seen.length + ' 批摘要。' };
  };
  const { store, log, summarizer, dir } = setup(t, { promptSession: prompt });
  log.push(40);
  assert.equal((await summarizer.maybeSummarize('count')).ok, true);
  log.push(40);
  assert.equal((await summarizer.maybeSummarize('count')).ok, true);
  assert.equal(detEntries(store).length, 2, '两批各自成一条地板摘要，谁也没丢');
  assert.deepEqual(seen, ['', ''], 'per-batch：第二趟也**不许**带 sessionId —— 这就是「不再复用」本身');
  assert.equal(summarizer.sessionId, '', 'per-batch 连内存里都不记会话');
  assert.equal(fs.existsSync(path.join(dir, DIGEST_SESSION_FILE)), false, 'per-batch 一个字节都不落会话文件');
  assert.equal(summarizer.state().sessionMode, 'per-batch');
});

test("Q2 sessionMode:'reuse'：第二趟带着第一趟返回的 sessionId（见 ['', 'session-x']）", async (t) => {
  const seen = [];
  const prompt = async (sessionId) => {
    seen.push(sessionId);
    return { sessionId: 'session-x', reused: sessionId !== '', reply: '摘要' };
  };
  const { store, log, summarizer, dir } = setup(t, { promptSession: prompt, sessionMode: 'reuse' });
  log.push(40);
  await summarizer.maybeSummarize('count');
  // 升级是 fire-and-forget：reuse 下第二趟的 sessionId 来自第一趟**模型**的回话，
  // 所以要先等它落定（per-batch 默认没有这个约束）
  assert.equal(await waitFor(() => summarizer.sessionId === 'session-x'), true);
  log.push(40);
  await summarizer.maybeSummarize('count');
  assert.equal(detEntries(store).length, 2);
  assert.equal(await waitFor(() => seen.length === 2), true);
  assert.deepEqual(seen, ['', 'session-x'], 'reuse：第二趟必须复用第一趟的会话');
  assert.equal(summarizer.sessionId, 'session-x');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, DIGEST_SESSION_FILE), 'utf8')), {
    sessionId: 'session-x',
  }, 'reuse 照旧落盘（回退这条路必须还能走）');
});

test('Q3 陈旧 group-digest-session.json：per-batch 照样空 sessionId，session-file-ignored 只记一次', async (t) => {
  const seen = [];
  const prompt = async (sessionId) => {
    seen.push(sessionId);
    return { sessionId: 's-fresh-' + seen.length, reused: sessionId !== '', reply: '摘要' };
  };
  const { log, summarizer, dir, lines } = setup(t, { promptSession: prompt, staleSession: 'session-stale' });
  const ignored = () => lines.filter((line) => line === '[digest] session-file-ignored').length;
  assert.equal(fs.existsSync(path.join(dir, DIGEST_SESSION_FILE)), false, '构造时就删掉陈旧文件');
  assert.equal(ignored(), 1, '恰好一行，不是每趟一行');
  log.push(40);
  await summarizer.maybeSummarize('count');
  log.push(40);
  await summarizer.maybeSummarize('count');
  assert.deepEqual(seen, ['', ''], '盘上有那份文件也**不许**带 id：硬忽略');
  assert.equal(ignored(), 1, '摘要跑完也不再多记');
  assert.equal(fs.existsSync(path.join(dir, DIGEST_SESSION_FILE)), false, '跑完也不许把它重建回来');
});

test('Q4 每趟摘要一行 session mode=：两种模式各两趟、值各自正确', async (t) => {
  const prompt = async (sessionId) => ({ sessionId: 's-1', reused: sessionId !== '', reply: '摘要' });
  const modeLines = async (ctx) => {
    ctx.log.push(40);
    await ctx.summarizer.maybeSummarize('count');
    ctx.log.push(40);
    await ctx.summarizer.maybeSummarize('count');
    return ctx.lines.filter((line) => line.startsWith('[digest] session mode='));
  };
  assert.deepEqual(await modeLines(setup(t, { promptSession: prompt })), [
    '[digest] session mode=per-batch',
    '[digest] session mode=per-batch',
  ], '默认模式：一趟一行、值必须是 per-batch');
  assert.deepEqual(await modeLines(setup(t, { promptSession: prompt, sessionMode: 'reuse' })), [
    '[digest] session mode=reuse',
    '[digest] session mode=reuse',
  ], 'reuse 模式同样一趟一行、值必须是 reuse');
});

test('Q5 非空性：模式退回 reuse 时红的是 Q1 的 seen 断言；陈旧文件被认时红的是 Q3 的两条', async (t) => {
  // 同一个探针，两种模式必须给出**不同**的 seen —— 否则 Q1/Q2 的断言是空转。
  const perBatchSeen = [];
  const perBatch = setup(t, {
    promptSession: async (sessionId) => {
      perBatchSeen.push(sessionId);
      return { sessionId: 's-pb', reused: sessionId !== '', reply: '摘要' };
    },
  });
  perBatch.log.push(40);
  await perBatch.summarizer.maybeSummarize('count');
  perBatch.log.push(40);
  await perBatch.summarizer.maybeSummarize('count');
  assert.equal(await waitFor(() => perBatchSeen.length === 2), true);

  const reuseSeen = [];
  const reuse = setup(t, {
    sessionMode: 'reuse',
    promptSession: async (sessionId) => {
      reuseSeen.push(sessionId);
      return { sessionId: 's-ru', reused: sessionId !== '', reply: '摘要' };
    },
  });
  reuse.log.push(40);
  await reuse.summarizer.maybeSummarize('count');
  assert.equal(await waitFor(() => reuse.summarizer.sessionId === 's-ru'), true);
  reuse.log.push(40);
  await reuse.summarizer.maybeSummarize('count');
  assert.equal(await waitFor(() => reuseSeen.length === 2), true);

  // 变异 A（默认换成 reuse）：Q1 的 deepEqual(seen, ['', '']) 立刻红 ⇒ 它就是钉「per-batch」的那条。
  assert.deepEqual(perBatchSeen, ['', ''], 'A：per-batch 两趟都空');
  assert.deepEqual(reuseSeen, ['', 's-ru'], 'A：reuse 第二趟必带 id');
  assert.notDeepEqual(perBatchSeen, reuseSeen, 'A：两种模式必须可分辨（Q1 的断言因此不空转）');
  // 变异 B（陈旧文件被认作会话，即构造时读它并带上 id）：Q3 的 deepEqual(seen, ['', '']) 与
  //   existsSync(...) === false 会红 ⇒ 前者钉「硬忽略」，后者钉「构造时删掉」。
  assert.equal(
    fs.existsSync(path.join(perBatch.dir, DIGEST_SESSION_FILE)),
    false,
    'B：per-batch 的 stateDir 里不许有会话文件（Q3 的 existsSync 断言就是这条）',
  );
});

// ---------------------------------------------------------------------------
// C1-C6 兜底切块：一块装不下整批就写**多条**摘要，一条消息都不许丢
//
// 真机事故（hub 当晚）：模型那一趟从来完不成，兜底是唯一输出，而一块正文（1500 字）
// 在 120 字/行时只装得下 11~14 条 —— d-266-291 有 14 条、d-292-311 有 9 条只剩
// 一枚「还有 N 条未列出」的标记，内容真的没了，成员也没法按 seq 翻回原文。
// 修法两条：行宽收到 48（一块装得下 3~4 倍）+ 一块装不下就按 seq 切块，每条各自成摘要。
// ---------------------------------------------------------------------------

/** 正文里列出来的 seq（按出现顺序；行内截断那条也算已列出） */
const seqsOf = (text) => String(text)
  .split('\n')
  .map((line) => /^- seq=(\d+) /.exec(line))
  .filter(Boolean)
  .map((found) => Number(found[1]));

/** 一行里「: 」之后那一截正文 */
const bodyOf = (line) => line.slice(line.indexOf(': ') + 2);

const rangeOf = (count) => Array.from({ length: count }, (_, index) => index + 1);

/** 一定走兜底那一趟（真机上模型永远完不成，这就是生产现状） */
const deadSession = async () => {
  throw new Error('model saturated by its own participant');
};

test('C1 · 40 条装不进一块 → 多条摘要，列出的 seq 集合与批次**完全相等**（不多不少）', async (t) => {
  const { store, log, summarizer, lines } = setup(t, { promptSession: deadSession });
  log.push(40, (seq) => '第 ' + seq + ' 条：' + '进'.repeat(60));
  const out = await summarizer.maybeSummarize('count');
  assert.equal(out.ok, true);

  const entries = store.list();
  assert.ok(entries.length > 1, 'C1：退回单块时这条先红（40 条一块装不下）');
  assert.equal(out.digests.length, entries.length, '返回的清单 = 这一批写下的全部条目');

  const listed = entries.flatMap((entry) => seqsOf(entry.text));
  assert.deepEqual([...new Set(listed)].sort((left, right) => left - right), rangeOf(40),
    'C1：漏一条或多一条这里就红 —— 覆盖必须与批次 seq 集合**集合相等**');
  assert.equal(listed.length, new Set(listed).size, 'C1：同一个 seq 不许在两块里各出现一次');
  assert.equal(listed.length, 40);

  // 块与块首尾相接：无空洞、无重叠
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    const own = seqsOf(entry.text);
    assert.equal(entry.fromSeq, own[0], 'fromSeq 必须等于这一块列出的第一条');
    assert.equal(entry.toSeq, own[own.length - 1], 'toSeq 必须等于这一块列出的最后一条');
    if (index > 0) assert.equal(entry.fromSeq, entries[index - 1].toSeq + 1, 'C1：块必须首尾相接');
  }
  assert.equal(entries[0].fromSeq, 1);
  assert.equal(entries[entries.length - 1].toSeq, 40);

  for (const entry of entries) {
    assert.equal(entry.source, 'fallback');
    assert.equal(entry.text.includes('未列出'), false, 'C1：新的兜底里没有省略标记');
    assert.ok(Array.from(entry.text).length <= DIGEST_TEXT_MAX, 'C1：每一块都必须 ≤ DIGEST_TEXT_MAX');
    for (const line of entry.text.split('\n').filter((row) => row.startsWith('- seq='))) {
      assert.ok(Array.from(bodyOf(line)).length <= DIGEST_FALLBACK_LINE_MAX,
        'C1：每行正文 ≤ ' + DIGEST_FALLBACK_LINE_MAX + ' 字（行宽退回 120 时这条先红）');
    }
  }
  assert.ok(lines.some((line) => line === '[digest] chunked n=' + entries.length + ' cover=1-40'),
    'C1：切块要留一行日志（n 与覆盖区间）');
});

test('C2 · 5 条小批次 → 恰好一条摘要、无标记、5 条全列出', async (t) => {
  const { store, log, summarizer } = setup(t, { promptSession: deadSession });
  log.push(5, (seq) => '第 ' + seq + ' 条：短消息');
  const out = await summarizer.maybeSummarize('timer');
  assert.equal(out.ok, true);
  assert.equal(out.digests.length, 1, 'C2：装得下就只写一条，不许拆');
  assert.equal(store.count(), 1);
  const only = store.list()[0];
  assert.equal(only.fromSeq, 1);
  assert.equal(only.toSeq, 5);
  assert.deepEqual(seqsOf(only.text), [1, 2, 3, 4, 5]);
  assert.equal(OMIT_MARK.test(only.text), false, 'C2：全列出来了就没有省略标记');
  assert.equal(only.text.includes('未列出'), false);
  assert.equal(only.text.includes(DIGEST_TRUNC_NOTE), false, 'C2：短消息不该带任何截断备注');
});

test('C3 · 盘上已经满 20 条（DIGEST_KEEP）也不许把当前这批挤掉：从盘上读回来每块都在', async (t) => {
  const dir = tempDir(t);
  const log = fakeLog();
  log.push(60, (seq) => '第 ' + seq + ' 条：' + '进'.repeat(50));
  const store = new GroupDigestStore({ stateDir: dir, hubId: 'peer-hub', now: () => 1_000 });
  for (let index = 1; index <= DIGEST_KEEP; index += 1) {
    const older = store.append({
      fromSeq: index, toSeq: index, at: 1, source: 'agent', text: '旧摘要 ' + index,
    });
    assert.equal(older.ok, true);
  }
  assert.equal(store.count(), DIGEST_KEEP, '前提：盘上已经有 20 条以前的摘要');
  const summarizer = createHubSummarizer({
    isHub: true,
    store,
    messages: (fromSeq) => log.read(fromSeq),
    promptSession: deadSession,
    stateDir: dir,
    now: () => 1_700_000_000_000,
  });
  t.after(() => summarizer.close());

  const out = await summarizer.maybeSummarize('timer');
  assert.equal(out.ok, true);
  const current = out.digests.map((entry) => entry.digestId);
  assert.ok(current.length > 1, 'C3：这一批必须真的切成多块（否则这条用例空转）');

  // 不信返回值：重新从盘上读一份权威
  const reloaded = new GroupDigestStore({ stateDir: dir, hubId: 'peer-hub', now: () => 1 });
  const ids = reloaded.list().map((entry) => entry.digestId);
  for (const id of current) {
    assert.ok(ids.includes(id), 'C3：上限只对以前的批次生效 —— 按 20 硬裁就会把这一批的头几块挤掉');
  }
  assert.ok(fileOf(dir).digests.length >= current.length, '盘上也得留得住这一整批');
  const covered = reloaded.list()
    .filter((entry) => current.includes(entry.digestId))
    .flatMap((entry) => seqsOf(entry.text));
  assert.deepEqual([...new Set(covered)].sort((left, right) => left - right), rangeOf(40).map((n) => n + 20),
    'C3：读回来的这一批仍然覆盖 21-60 的每一条');
  assert.equal(covered.length, 40);
  assert.equal(reloaded.rev, 60, 'rev 照旧前进到最后一条');
});

test('C4 · 单条 5000 字：那一行按剩余预算截断并注明「本条已截断」，别的消息不受影响', async (t) => {
  const big = 7;
  const { store, log, summarizer } = setup(t, { promptSession: deadSession });
  log.push(10, (seq) => (seq === big ? '长文：' + 'X'.repeat(5_000) : '第 ' + seq + ' 条：短消息'));
  const out = await summarizer.maybeSummarize('timer');
  assert.equal(out.ok, true);
  const entries = store.list();
  const holder = entries.filter((entry) => seqsOf(entry.text).includes(big));
  assert.equal(holder.length, 1, '这一条只出现在一块里');
  const line = holder[0].text.split('\n').find((row) => row.startsWith('- seq=' + big + ' '));
  assert.equal(line.endsWith(DIGEST_TRUNC_NOTE), true,
    'C4：独自塞不进一整块时按剩余预算截断并**行内**注明');
  assert.ok(Array.from(holder[0].text).length <= DIGEST_TEXT_MAX);
  assert.equal(holder[0].text.includes('未列出'), false, 'C4：截断不是省略，标记不许出现');
  assert.ok(Array.from(bodyOf(line)).length > DIGEST_FALLBACK_LINE_MAX,
    'C4：被截断的那条按剩余预算铺开，比 48 字的一行给得多');

  for (const entry of entries) {
    if (entry === holder[0]) continue;
    assert.equal(entry.text.includes(DIGEST_TRUNC_NOTE), false, 'C4：别的消息一个都不许被截断');
  }
  const all = entries.flatMap((entry) => seqsOf(entry.text));
  assert.deepEqual([...new Set(all)].sort((left, right) => left - right), rangeOf(10));
  assert.equal(all.length, 10, 'C4：截断那一条照样算已列出，谁也不重复');
});

test('C5 · 多块输出里**没有**省略标记：没有任何一条消息「未列出」', async (t) => {
  const { store, log, summarizer } = setup(t, { promptSession: deadSession });
  log.push(40, (seq) => '第 ' + seq + ' 条：' + '进'.repeat(60));
  await summarizer.maybeSummarize('count');
  const entries = store.list();
  assert.ok(entries.length > 1, 'C5：前提是多块（否则这条用例空转）');
  for (const entry of entries) {
    assert.equal(OMIT_MARK.test(entry.text), false, 'C5：切块之后没有任何一条需要省略标记');
    assert.equal(entry.text.includes('未列出'), false);
    assert.equal(entry.text.includes('省略'), false);
  }
});

test('C6 · 非空性：删掉切块 / 行宽退回 120 时，红的是 C1 的哪几条断言', async () => {
  const batch = batchOf(40, (seq) => '第 ' + seq + ' 条：' + '进'.repeat(60));

  // 变异 A = 退回「一块装下整批」（compose 用单块渲染）：
  //   C1 的 assert.ok(entries.length > 1) 与 seq 集合相等先红 —— 单块只列出这一小部分，
  //   还留一枚省略标记（而 C5 要求新输出里没有它）。
  const single = fallbackDigestText(batch);
  const singleSeqs = seqsOf(single);
  assert.ok(singleSeqs.length < 40, 'A：单块确实装不下 40 条（非空性的前提）');
  assert.match(single, OMIT_MARK, 'A：单块只能留省略标记 —— C1 的集合相等因此会红');
  assert.ok(splitFallbackChunks(batch).length > 1,
    'A：切成多块才覆盖得住（C1 的 entries.length > 1 就是这条）');

  // 变异 B = 行宽退回 120：一块装得下的条数变少（块数变多），C1 里
  //   「每行正文 ≤ DIGEST_FALLBACK_LINE_MAX」与下面这两条对比会红。
  const wide = splitFallbackChunks(batch, { lineMax: 120 });
  const narrow = splitFallbackChunks(batch);
  assert.ok(wide.length > narrow.length, 'B：120 字/行时块数必须更多（48 才装得下更多条）');
  assert.equal(DIGEST_FALLBACK_LINE_MAX, 48, 'B：行宽退回 120 时这条先红');
  assert.ok(seqsOf(fallbackDigestText(batch, { lineMax: 120 })).length < singleSeqs.length,
    'B：120 字/行时一块装下的条数更少（48 与 120 的顺序）');
  assert.equal(
    Array.from(bodyOf(fallbackDigestText(batch).split('\n')[1])).length <= DIGEST_FALLBACK_LINE_MAX,
    true,
    'B：新行宽下一行正文 ≤ 48 字（C1 的逐行断言就是这条）',
  );
  // 切块的渲染与切块本身必须同一口径：每块渲染后都 ≤ 预算（否则 sanitize 会替我们吞掉正文）
  for (const chunk of splitFallbackChunks(batch)) {
    assert.ok(Array.from(fallbackChunkText(chunk)).length <= DIGEST_TEXT_MAX);
  }
});

// ---------------------------------------------------------------------------
// U1-U5 决定 A：摘要不再叫模型（modelSummary=false 是生产默认）
//
// 真机（当晚）：hub 的摘要会话被自家参与者占着同一个 agent —— 一次唤醒 ~45 s、回话又长，
// 每一趟都烧满预算（turn ms≈175000 source=fallback），那 175 s 里还跟参与者抢同一个 agent。
// 而确定性那一趟现在**按构造就是全的**（80/80 条、0 重复、0 空洞），所以模型那条路纯属浪费。
// 开关留着（modelSummary=true 一切照旧），但默认关。
// ---------------------------------------------------------------------------

const DETERMINISTIC = /^\[digest\] deterministic chunks=(\d+) cover=(\d+)-(\d+)$/;

test('U1 modelSummary=false（默认）：零次 promptSession、无 turn/fallback 日志、只留一行 deterministic', async (t) => {
  let calls = 0;
  const { store, log, summarizer, lines } = setup(t, {
    modelSummary: false,
    promptSession: async () => {
      calls += 1;
      return { sessionId: 's-1', reused: false, reply: '模型摘要（不该出现）' };
    },
  });
  log.push(40, (seq) => '第 ' + seq + ' 条：' + '进'.repeat(60));
  const out = await summarizer.maybeSummarize('count');
  assert.equal(out.ok, true);

  assert.equal(calls, 0, 'U1/M2：off 态只要叫过一次 promptSession，这条先红');
  const entries = store.list();
  assert.equal(entries.length, 2, 'U1：这一批正好两块（40 条装不进一块）');
  assert.equal(entries[0].fromSeq, 1);
  assert.equal(entries[1].toSeq, 40);
  assert.equal(entries[1].fromSeq, entries[0].toSeq + 1, 'U1：块与块首尾相接（无空洞、无重叠）');
  assert.equal(out.digests.length, 2, '返回清单 = 这一批写下的全部条目');

  assert.equal(lines.some((line) => line.includes('turn ms=')), false, 'U1：没有 turn 就不许有 turn ms=');
  assert.equal(lines.some((line) => line.includes('fallback reason=')), false, 'U1：没有失败就没有 fallback reason=');
  const deterministic = lines.filter((line) => line.startsWith('[digest] deterministic '));
  assert.deepEqual(deterministic, ['[digest] deterministic chunks=2 cover=1-40'],
    'U1/M3：确定性日志缺失（或一批写了不止一行）这里先红');
  assert.equal(DETERMINISTIC.test(deterministic[0]), true, 'U1：日志形状 chunks=<n> cover=<from>-<to>');

  for (const entry of entries) {
    assert.equal(entry.source, 'fallback');
    assert.equal(entry.text.includes('未列出'), false, 'U1：off 态也一条不漏');
  }
  const listed = entries.flatMap((entry) => seqsOf(entry.text));
  assert.deepEqual(listed, rangeOf(40), 'U1：覆盖仍是 1..40、无重复');
});

test('U2 modelSummary=true：地板先落盘，模型之后追加（一次会话、文件优先、turn ms= 与 source=file）', async (t) => {
  const seen = [];
  let dirRef = '';
  const ctx = setup(t, {
    modelSummary: true,
    promptSession: async (sessionId, prompt) => {
      seen.push({ sessionId, prompt });
      fs.writeFileSync(path.join(dirRef, DIGEST_OUT_FILE), '文件摘要：周四上线。');
      return { sessionId: 's-1', reused: false, reply: 'DONE' };
    },
  });
  dirRef = ctx.dir;
  ctx.log.push(40, (seq) => '第 ' + seq + ' 条：进度同步');

  const out = await ctx.summarizer.maybeSummarize('count');
  assert.equal(out.ok, true);
  // 地板：与 modelSummary=false 一模一样的那一份，**先**落盘（不等模型那一趟）
  assert.equal(detEntries(ctx.store).length, 1, 'U2：地板一条');
  assert.equal(ctx.store.list()[0].source, 'fallback');
  assert.deepEqual(ctx.lines.filter((line) => line.startsWith('[digest] deterministic ')),
    ['[digest] deterministic chunks=1 cover=1-40'], 'U2：开着模型也照写 deterministic 行');

  assert.equal(await settleModel(ctx.store, 1), true, 'U2：模型那一趟之后才追加');
  assert.equal(seen.length, 1, 'U2：一趟就是一次提问');
  assert.equal(seen[0].sessionId, '', 'U2：per-batch 下提示不带 sessionId');
  assert.ok(seen[0].prompt.includes('seq=1 '), 'U2：提示里仍有群消息正文');
  assert.ok(seen[0].prompt.includes('路径：'), 'U2：提示里仍给 handoff 文件路径');

  const only = modelEntries(ctx.store)[0];
  assert.equal(ctx.store.list().length, 2, 'U2：地板一条 + 升级一条');
  assert.equal(only.source, 'agent');
  assert.equal(only.digestId, 'd-1-40-model', 'U2：同一个窗口的第二条，id 分得开');
  assert.equal(only.fromSeq, 1);
  assert.equal(only.toSeq, 40);
  assert.equal(only.text, '文件摘要：周四上线。', 'U2：文件优先、回复只当 DONE');

  assert.ok(ctx.lines.includes('[digest] session mode=per-batch'), 'U2：模式行照旧');
  assert.equal(ctx.lines.some((line) => /^\[digest\] source=file chars=\d+$/.test(line)), true,
    'U2：source=file 行照旧');
  assert.equal(ctx.lines.some((line) => /^\[digest\] turn ms=\d+ source=file$/.test(line)), true,
    'U2：turn ms= 行照旧（开着才有 turn）');
  assert.equal(fs.existsSync(outPathOf(ctx.dir)), false, 'U2：handoff 文件读完就删');
});

test('U3 默认解析：默认关、只有字面量 true 才开（摘要器与插件配置同一条规则）', (t) => {
  assert.equal(createHubSummarizer({}).state().modelSummary, false, 'U3：默认必须是关');
  assert.equal(createHubSummarizer({ isHub: true }).state().modelSummary, false);
  assert.equal(createHubSummarizer({ modelSummary: 'true' }).state().modelSummary, false,
    "U3：字符串 'true' 不许被当成开");
  assert.equal(createHubSummarizer({ modelSummary: 1 }).state().modelSummary, false);
  assert.equal(createHubSummarizer({ modelSummary: true }).state().modelSummary, true);
  assert.equal(resolveModelSummary(undefined), false);

  const dir = tempDir(t);
  assert.equal(resolveConfig({ stateDir: dir }).digestModel, false, 'U3：config.digestModel 缺省 = 关');
  assert.equal(resolveConfig({ stateDir: dir, digestModel: true }).digestModel, true);
  assert.equal(resolveConfig({ stateDir: dir, digestModel: 'true' }).digestModel, false,
    'U3：配置写成字符串不许悄悄打开模型');
});

test('U4 开关不影响覆盖：同一批 40 条，off 与 on（模型必失败）两边 seq 集合相等', async (t) => {
  const filler = (seq) => '第 ' + seq + ' 条：' + '进'.repeat(60);
  const off = setup(t, { modelSummary: false });
  off.log.push(40, filler);
  assert.equal((await off.summarizer.maybeSummarize('count')).ok, true);

  const on = setup(t, { modelSummary: true, promptSession: deadSession });
  on.log.push(40, filler);
  assert.equal((await on.summarizer.maybeSummarize('count')).ok, true);

  const entriesOff = off.store.list();
  const seqsOff = entriesOff.flatMap((entry) => seqsOf(entry.text));
  const seqsOn = on.store.list().flatMap((entry) => seqsOf(entry.text));
  assert.ok(entriesOff.length > 1, 'U4 前提：这一批确实不止一块（单块下集合相等是白给的）');
  assert.deepEqual([...new Set(seqsOff)].sort((left, right) => left - right),
    [...new Set(seqsOn)].sort((left, right) => left - right),
    'U4：关掉模型不许悄悄缩小覆盖（集合相等）');
  assert.deepEqual(seqsOff, seqsOn, 'U4：连列出顺序都一致');
  assert.deepEqual(entriesOff.map((entry) => [entry.fromSeq, entry.toSeq]),
    on.store.list().map((entry) => [entry.fromSeq, entry.toSeq]), 'U4：块边界也一致');
});

test('U5 非空性：off 态还叫模型 → U1 的 calls 断言先红；确定性日志没写 → U1 的 deepEqual 先红', async (t) => {
  const counter = { calls: 0 };
  const session = async (sessionId) => {
    counter.calls += 1;
    return { sessionId: sessionId || 's-1', reused: false, reply: '模型摘要' };
  };
  const filler = (seq) => '第 ' + seq + ' 条：' + '进'.repeat(60);

  // 变异 A（开关被忽略、off 态照旧叫模型）：U1 的 assert.equal(calls, 0) 立刻红；
  //   模型一成功就走 agentChunks（单块）→ U1 的 entries.length===2 与 deterministic 行也连带红。
  const off = setup(t, { modelSummary: false, promptSession: session });
  off.log.push(40, filler);
  await off.summarizer.maybeSummarize('count');
  const detOff = off.lines.filter((line) => line.startsWith('[digest] deterministic '));
  assert.equal(counter.calls, 0, 'A：off 态零次模型调用（U1 的 calls===0 就是这条）');
  assert.equal(off.store.list().length, 2, 'A：off 态两块（U1 的 entries.length 就是这条）');
  assert.equal(detOff.length, 1, 'B：确定性日志恰好一行（U1 的 deepEqual 就是这条）');

  // 对照：同一份注入、同一批消息，只翻开关 —— 所以 U1 的 calls 断言不是空转；
  // 而「地板（deterministic 行 + 两块 fallback）」两边都一样，这正是决定 E 的形状：
  // 开关只决定**之后**有没有一趟模型，绝不决定性清单本身存不存在。
  counter.calls = 0;
  const on = setup(t, { modelSummary: true, promptSession: session });
  on.log.push(40, filler);
  await on.summarizer.maybeSummarize('count');
  assert.equal(counter.calls, 1, '对照：开着就**一定**叫一次（calls===0 会因此变红）');
  assert.equal(detEntries(on.store).length, 2, '对照：地板照样两块 —— 开不开模型都一样');
  assert.equal(on.lines.filter((line) => line.startsWith('[digest] deterministic ')).length, 1,
    '对照：地板那一行照写（U1 的 deepEqual 因此不空转）');
  assert.equal(await settleModel(on.store, 1), true, '对照：模型成功只是之后**追加**一条');
  assert.equal(on.store.list().length, 3, '对照：两块地板 + 一条升级');
});

// ---------------------------------------------------------------------------
// E1 触发四条行为（OR 语义）：条数阈值是早班车，10 分钟是晚班车，没消息两班都不开
//
// 用户最终规则：有消息 **且**（满 40 条 **或** 距上一条摘要已过 10 分钟）才发车。
// 下面四条各钉一条断言 —— AND 语义 / 删掉条数阈值 / 删掉 no-new 任一处被改坏，都有名字会红。
// ---------------------------------------------------------------------------

test('E1 触发四条行为：40 条 t=0 立刻发 / 39 条 t=0 不发 / 39 条过 10 分钟发 / 0 条过 10 分钟不发', async (t) => {
  // (a) 40 条、一秒都没走 → 立刻发车
  const early = setup(t, { promptSession: alwaysAgent() });
  early.log.push(40);
  const fired = early.summarizer.noteNew();
  assert.equal(fired.fired, 'count', 'A: 满 40 条必须立刻发车（换成 AND 语义这里就是 null）');
  await fired.done;
  assert.equal(detEntries(early.store).length, 1);
  assert.equal(early.store.list()[0].toSeq, 40);

  // (b) 39 条、一秒都没走 → 不发
  const short = setup(t, { promptSession: alwaysAgent() });
  short.log.push(39);
  assert.equal(short.summarizer.noteNew().fired, null, 'B: 39 条不许发车');
  const below = await short.summarizer.maybeSummarize('count');
  assert.equal(below.error, 'below-threshold', 'B: 条数阈值被删掉时这条先红');
  assert.equal(short.store.count(), 0);

  // (c) 39 条 + 节拍走过 10 分钟 → 发（时间那一路不看条数）
  const beats = { armed: null, t: 1_700_000_000_000 };
  const late = setup(t, {
    promptSession: alwaysAgent(),
    now: () => beats.t,
    setIntervalFn: (fn, ms) => {
      beats.armed = { fn, ms };
      return { unref() {} };
    },
    clearIntervalFn: () => {},
  });
  late.log.push(39);
  assert.equal(late.summarizer.start().armed, true);
  beats.t += DIGEST_TRIGGER_MS;
  beats.armed.fn();
  assert.equal(await waitFor(() => detEntries(late.store).length === 1), true, 'C: 过 10 分钟，39 条也要发');
  assert.equal(late.store.list()[0].toSeq, 39);

  // (d) 0 条新消息 + 又走过 10 分钟 → 不发（no-new 在每一条触发路上先拦）
  beats.t += DIGEST_TRIGGER_MS;
  const empty = await late.summarizer.maybeSummarize('timer');
  assert.equal(empty.error, 'no-new', 'D: 没消息不发 —— 删掉 batch.length===0 这一闸时唯一会红的就是这条');
  assert.equal(detEntries(late.store).length, 1, 'D: 空窗口一条摘要都不许写');
  const nothing = late.summarizer.noteNew();
  assert.equal(nothing.fired, null, 'D: 计数路也一样 —— 没消息不发');
  assert.equal(nothing.pending, 0);
});



// ---------------------------------------------------------------------------
// 0.13.0-α：没有别人在线就暂停（digestPauseWhenAlone）
//
// 口径（与 lib/admin.mjs 的 sessionDispatchAllowHigherPermission 同一种落法）：
//   键 <stateDir>/config.json 的 digestPauseWhenAlone，默认 false（= 今天的做法）；
//   摘要器**每趟现读**，所以面板改完下一趟就生效，不必重启。
//
// 非空洞说明（P8 / C5）：把下面的断言按"改哪一处就会红"对号入座 ——
//   · 闸忽略开关（pauseWanted 不看 flag）→ P1 的「逐字节一致」与 P3 的「有别人在就照常出」
//     会红（P1 里 flag=false 的实例会开始暂停，盘上一条都没有）；
//   · 闸忽略在线人数（只看 flag）→ P3 红（有人回来也不恢复）；
//   · 去掉暂停洪泛闸（每趟都记 paused）→ P2 第二条断言红（第二个节拍多出一行）；
//   · 去掉 close 闸（appendRemoteSummary 不查 closed）→ C2 的「byte-equality」红；
//   · 不清定时器 → C1 的「clearInterval 恰好一次」与「零次远端派发」红。
// ---------------------------------------------------------------------------

const flagPathOf = (dir) => path.join(dir, 'config.json');

/** 把开关写进 <stateDir>/config.json（**构造摘要器之前**，这一格是现读的） */
function setPauseFlag(dir, on) {
  fs.writeFileSync(flagPathOf(dir), JSON.stringify({ [DIGEST_PAUSE_WHEN_ALONE_KEY]: on }, null, 2) + '\n', { mode: 0o600 });
}

/** 带「别人在线几位」注入的装配：others 可变，测试中途加减成员 */
function pauseSetup(t, { flag = false, others = 0, modelSummary = false, ...rest } = {}) {
  const dir = tempDir(t);
  setPauseFlag(dir, flag);
  const state = { others };
  const log = fakeLog();
  const lines = [];
  const store = new GroupDigestStore({
    stateDir: dir,
    hubId: 'peer-hub',
    now: () => 1_000,
    logger: (line) => lines.push(line),
  });
  const summarizer = createHubSummarizer({
    isHub: true,
    store,
    messages: (fromSeq) => log.read(fromSeq),
    modelSummary,
    stateDir: dir,
    log: (line) => lines.push(line),
    now: () => 1_700_000_000_000,
    othersOnline: () => state.others,
    ...rest,
  });
  t.after(() => summarizer.close());
  return { dir, store, log, lines, summarizer, state };
}

/** 一次摘要写下的全部 seq（fromSeq..toSeq 展开） */
function coveredSeqs(store) {
  const out = new Set();
  for (const entry of store.list()) {
    for (let seq = entry.fromSeq; seq <= entry.toSeq; seq += 1) out.add(seq);
  }
  return [...out].sort((left, right) => left - right);
}

test('P1 开关关着 + 没别人在线 → 与今天的输出逐字节一致，且一行 paused 都没有', async (t) => {
  // baseline：完全不认识这个开关的装配（就是今天跑的那一份）
  const base = setup(t, { modelSummary: false });
  base.log.push(40);
  await base.summarizer.maybeSummarize('count');
  const baseline = fs.readFileSync(path.join(base.dir, 'group-digests.json'), 'utf8');

  // 带开关（关）+ 别人 0 位：输入完全满足"会暂停"的条件，但开关关着
  const off = pauseSetup(t, { flag: false, others: 0 });
  off.log.push(40);
  const out = await off.summarizer.maybeSummarize('count');
  assert.equal(out.ok, true, '开关关着就必须照今天的做法出摘要');
  const bytes = fs.readFileSync(path.join(off.dir, 'group-digests.json'), 'utf8');
  assert.equal(bytes, baseline, '默认关 = 盘上逐字节一致');
  assert.equal(off.store.count(), 1);
  assert.equal(off.lines.filter((line) => /\[digest\] (paused|resumed)/.test(line)).length, 0,
    '开关关着不该出现 paused/resumed 任何一行');
});

test('P2 开关开着 + 没人别的在线 → 一条不写、恰好一行 paused；第二个节拍既不写也不再记', async (t) => {
  const { store, log, lines, summarizer } = pauseSetup(t, { flag: true, others: 0 });
  log.push(40);
  const first = await summarizer.maybeSummarize('count');
  assert.deepEqual(first, { ok: false, error: 'paused-alone' });
  assert.equal(store.count(), 0, '暂停期间盘上一条摘要都没有');
  assert.equal(fs.existsSync(path.join(store.path)) === false || store.list().length === 0, true);
  assert.equal(lines.filter((line) => line === '[digest] paused reason=alone').length, 1, '进暂停恰好一行');

  log.push(40);
  const second = await summarizer.maybeSummarize('timer');
  assert.equal(second.error, 'paused-alone');
  assert.equal(store.count(), 0, '第二个节拍同样一条都不写');
  assert.equal(lines.filter((line) => line === '[digest] paused reason=alone').length, 1,
    '洪泛闸：还在暂停里就必须一声不吭');
  assert.equal(lines.filter((line) => line.startsWith('[digest] resumed')).length, 0);
});

test('P3 开关开着 + 有别人在线 → 照常出摘要；暂停结束恰好一行 resumed', async (t) => {
  const { store, log, lines, summarizer, state } = pauseSetup(t, { flag: true, others: 0 });
  log.push(40);
  await summarizer.maybeSummarize('timer');
  assert.equal(store.count(), 0, '进暂停');
  assert.equal(lines.filter((line) => line === '[digest] paused reason=alone').length, 1);

  log.push(2);
  state.others = 1;
  const out = await summarizer.maybeSummarize('timer');
  assert.equal(out.ok, true, '有人在线就该照常跑');
  assert.equal(store.count(), 1);
  assert.equal(lines.filter((line) => line === '[digest] resumed reason=member-online').length, 1,
    '恢复恰好一行，且理由写明是成员回来了');

  log.push(2);
  await summarizer.maybeSummarize('timer');
  assert.equal(lines.filter((line) => line.startsWith('[digest] resumed')).length, 1, '恢复只记一次');
});

test('P4 暂停期间发出的消息，恢复后的那一份全都算上（并集等于全集）', async (t) => {
  const { store, log, summarizer, state } = pauseSetup(t, { flag: true, others: 0 });
  const published = new Set();
  for (let round = 0; round < 3; round += 1) {
    for (let index = 0; index < 12; index += 1) published.add(log.push(1));
    await summarizer.maybeSummarize('timer');   // 暂停：什么都不写，消息继续攒
  }
  assert.equal(store.count(), 0, '三趟都暂停，一条都没写');

  state.others = 1;
  const out = await summarizer.maybeSummarize('timer');
  assert.equal(out.ok, true);
  assert.deepEqual(coveredSeqs(store), [...published].sort((left, right) => left - right),
    '暂停期间发的每一条都必须出现在恢复后的摘要里');
});

test('P5 积压超过平面能带的量 → 只带最新的那些，第一块写明准确丢弃条数', async (t) => {
  const { store, log, lines, summarizer, state } = pauseSetup(t, { flag: true, others: 0 });
  const publish = 400;
  // 每条都填满一整行：整批切出来十几块，远超 DIGEST_PLANE_LIMIT(5)
  log.push(publish, (seq) => '消息 ' + seq + ' ' + 'x'.repeat(80));
  await summarizer.maybeSummarize('timer');
  assert.equal(store.count(), 0);

  state.others = 1;
  const out = await summarizer.maybeSummarize('timer');
  assert.equal(out.ok, true);
  const entries = store.list();
  assert.ok(entries.length <= DIGEST_PLANE_LIMIT,
    '写进盘里的条数不许超过平面能镜像的量，实际 ' + entries.length);
  assert.ok(entries.length >= 2, '确实切出了多块（不是为了省事只写一块）');

  const dropped = entries[0].fromSeq - 1;   // seq 从 1 起：被丢掉的就是前 dropped 条
  assert.ok(dropped > 0, '这一批确实比平面装得下的多（否则这个用例没意义）');
  assert.equal(entries[0].text.includes(digestDroppedNote(dropped)), true,
    '第一块必须写明准确条数：' + digestDroppedNote(dropped));
  assert.equal(entries.slice(1).some((entry) => entry.text.includes('未纳入本次清单')), false,
    '注记只在第一块');

  const listed = new Set();
  for (const entry of entries) {
    for (const match of entry.text.matchAll(/- seq=(\d+) /g)) listed.add(Number(match[1]));
  }
  const seqs = [...listed].sort((left, right) => left - right);
  assert.equal(listed.has(1), false, '最早的那些不许再冒充成"全量"');
  assert.equal(seqs[seqs.length - 1], publish, '最新那一条必须在');
  for (let index = 1; index < seqs.length; index += 1) {
    assert.equal(seqs[index], seqs[index - 1] + 1, '留下来的必须是最新的一段连续区间');
  }
  assert.equal(listed.size, publish - dropped, '列出来的条数 = 最新那段，不是整批');
  assert.equal(entries.some((entry) => /还有 \d+ 条未列出/.test(entry.text)), false,
    '块内不再退化成省略标记（那等于二次静默丢弃）');

  // "整批"本来要切多少块：证明裁真的发生了（这个数由常量算出来，不写死）
  // 注意形状：摘要器看到的是 {seq, name, text}（name 已从 from.name 提出来），这里照抄一份
  const whole = log.read(0).map((row) => ({ seq: row.seq, name: row.from.name, text: row.text }));
  const chunksOfWhole = splitFallbackChunks(whole, { chars: DIGEST_FALLBACK_CHARS });
  assert.ok(chunksOfWhole.length > DIGEST_PLANE_LIMIT, '这一批本来切出 ' + chunksOfWhole.length + ' 块');
  const planned = trimBacklogToPlane(whole, { chunks: DIGEST_PLANE_LIMIT, chars: DIGEST_FALLBACK_CHARS });
  assert.equal(planned.dropped, dropped, '对外导出的裁剪函数与摘要器内部用的是同一套规则');
  assert.equal(planned.batch[0].seq, entries[0].fromSeq, '留下来的第一条就是第一块的起点');
});

// ---------------------------------------------------------------------------
// P6：开关经管理路由改写 → 同一个摘要器实例下一趟就按新值办事
// ---------------------------------------------------------------------------

function adminReq({ method = 'GET', route = '', headers = {}, body } = {}) {
  const chunks = body === undefined ? [] : [Buffer.from(body)];
  const req = {
    method,
    url: '/api/lan-peers/' + route,
    socket: { remoteAddress: '127.0.0.1', setNoDelay() {} },
    headers: { host: '127.0.0.1:7788', ...headers, 'content-length': String(chunks[0]?.length ?? 0) },
    on() { return req; },
    once() { return req; },
    async *[Symbol.asyncIterator]() { for (const chunk of chunks) yield chunk; },
  };
  return req;
}

function adminRes() {
  return {
    status: 0,
    headers: {},
    body: '',
    writeHead(status, headers) { this.status = status; Object.assign(this.headers, headers || {}); },
    setHeader(key, value) { this.headers[key] = value; },
    write(chunk) { this.body += chunk; return true; },
    end(chunk) { if (chunk) this.body += chunk; if (!this.status) this.status = 200; },
    once() {},
    on() {},
  };
}

/** 一块最小的真 admin：stateDir 指到摘要器那一份，路由之外什么都不需要 */
function adminFor(stateDir) {
  const store = {
    instanceId: 'inst-self',
    stateDir,
    state: { instanceId: 'inst-self', name: 'me', createdAt: '2026-01-01T00:00:00.000Z' },
    listPeers: () => [],
    getPeer: () => null,
    issuePairingCode: () => ({ code: '654321', expiresAt: Date.now() + 600_000 }),
  };
  return createAdmin({
    server: { config: { logger: () => {} }, store },
    nameOf: () => 'me',
    rename: (name) => name,
    feed: null,
    pairing: { mode: 'auto' },
    groupApi: { enabled: false, isHub: false },
  });
}

async function adminHit(admin, options) {
  const res = adminRes();
  const req = adminReq(options);
  await admin.handle(req, res, new URL('http://127.0.0.1' + req.url));
  let json = null;
  try { json = JSON.parse(res.body); } catch { json = null; }
  return { status: res.status, json, raw: res.body };
}

const tokenHeader = () => ({ 'x-lan-peers-token': adminToken(), 'content-type': 'application/json' });

test('P6 经路由改开关后，同一个摘要器实例下一趟立刻按新值办事（不必重启）', async (t) => {
  const { dir, store, log, summarizer } = pauseSetup(t, { flag: false, others: 0 });
  const admin = adminFor(dir);

  log.push(40);
  const first = await summarizer.maybeSummarize('count');
  assert.equal(first.ok, true, '缺键 = 关 = 今天的行为');

  const on = await adminHit(admin, {
    method: 'POST', route: 'digest/settings', headers: tokenHeader(),
    body: JSON.stringify({ [DIGEST_PAUSE_WHEN_ALONE_KEY]: true }),
  });
  assert.equal(on.status, 200, on.raw);
  assert.equal(on.json[DIGEST_PAUSE_WHEN_ALONE_KEY], true);
  assert.equal(readDigestPauseWhenAlone(dir), true, '值真的落进 <stateDir>/config.json');

  log.push(40);
  const paused = await summarizer.maybeSummarize('count');
  assert.equal(paused.error, 'paused-alone', '同一个实例下一趟就按新值办事');
  assert.equal(store.count(), 1, '暂停期间一条都不写');

  const off = await adminHit(admin, {
    method: 'POST', route: 'digest/settings', headers: tokenHeader(),
    body: JSON.stringify({ [DIGEST_PAUSE_WHEN_ALONE_KEY]: false }),
  });
  assert.equal(off.json[DIGEST_PAUSE_WHEN_ALONE_KEY], false);
  const resumed = await summarizer.maybeSummarize('count');
  assert.equal(resumed.ok, true, '关掉之后下一趟立刻恢复');
  assert.equal(store.count(), 2);

  // 只认布尔：'true' 这类最常见错法一律拒，且一个字节都不写
  const bad = await adminHit(admin, {
    method: 'POST', route: 'digest/settings', headers: tokenHeader(),
    body: JSON.stringify({ [DIGEST_PAUSE_WHEN_ALONE_KEY]: 'true' }),
  });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.error, 'bad-digest-pause');
  assert.equal(readDigestPauseWhenAlone(dir), false, '坏值不写盘');

  // 只读口回的就是盘上那一格
  const read = await adminHit(admin, { method: 'GET', route: 'digest/settings', headers: tokenHeader() });
  assert.deepEqual(read.json, { [DIGEST_PAUSE_WHEN_ALONE_KEY]: false });
});

// ---------------------------------------------------------------------------
// C1-C5：插件停用（close）之后必须彻底停止总结
//
// 非空洞说明（C5）：删掉 appendRemoteSummary 里 close 之后的那一次判定 → C2 的
// "after === before" 与"迟到的那条不进盘"会红；不清定时器 / 不拦 tick → C1 的
// "clearInterval 恰好一次"与"零次远端派发"会红。
// ---------------------------------------------------------------------------

test('C1 close() 之后推进时钟若干轮：零条落盘、零次远端派发、定时器被清掉', async (t) => {
  const pending = [];
  const cleared = [];
  const dispatched = [];
  const ctx = pauseSetup(t, {
    flag: false,
    others: 0,
    remoteSummary: {
      peerId: 'peer-b',
      summary: async (batch) => { dispatched.push(batch.length); return { ok: true, text: '远端摘要', by: 'peer-b' }; },
    },
    setIntervalFn: (fn, ms) => { pending.push({ fn, ms }); return { id: pending.length, unref() {} }; },
    clearIntervalFn: (handle) => { cleared.push(handle.id); },
  });
  assert.equal(ctx.summarizer.start().armed, true);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].ms, DIGEST_TRIGGER_MS);

  ctx.log.push(40);
  ctx.summarizer.close();
  // 真机上"已经在队列里的那一次"清不掉：这里手动把它推进若干轮
  for (let round = 0; round < 5; round += 1) pending[0].fn();
  assert.equal(ctx.store.count(), 0, '停用之后一条摘要都不许落盘');
  assert.equal(dispatched.length, 0, '停用之后一次远端派发都不许发');
  assert.deepEqual(cleared, [1], '定时器必须被清掉（clearInterval 恰好一次）');
  assert.equal(ctx.summarizer.state().armed, false);
  assert.equal(ctx.summarizer.start().error, 'closed', 'close() 之后不许再 arm');
});

test('C2 close() 之后才解出来的远端摘要：盘上一个字节都不动，最多一行 dropped', async (t) => {
  let release = null;
  const ctx = pauseSetup(t, {
    flag: false,
    others: 0,
    remoteSummary: {
      peerId: 'peer-b',
      summary: () => new Promise((resolve) => { release = resolve; }),
    },
  });
  ctx.log.push(40);
  const running = ctx.summarizer.maybeSummarize('count');
  await waitFor(() => release);                 // 远端那一步真的在飞
  assert.equal(typeof release, 'function');

  const before = fs.readFileSync(path.join(ctx.dir, 'group-digests.json'), 'utf8');
  ctx.summarizer.close();                       // 插件在这里被停用
  release({ ok: true, text: '迟到的远端摘要', by: 'peer-b' });
  // 决定 D：远端那一趟不再被 await —— 必须显式等它把"丢弃"那一行记下来
  const droppedLine = '[digest] summary dropped reason=closed';
  await waitFor(() => ctx.lines.includes(droppedLine));
  const out = await running;
  assert.equal(out.ok, true, '确定性那一条是在 close() 之前写完的，语义不变');

  const after = fs.readFileSync(path.join(ctx.dir, 'group-digests.json'), 'utf8');
  assert.equal(after, before, 'close() 之后盘上不许再多一个字节');
  assert.equal(ctx.store.list().some((entry) => entry.source === 'agent-remote'), false,
    '迟到的远端摘要绝不落盘');
  assert.equal(ctx.lines.filter((line) => line === '[digest] summary dropped reason=closed').length, 1,
    '最多一行 dropped（多写一行就是洪泛）');
});

test('C3 close() 之后 maybeSummarize/noteNew/tick 一律回稳定 reason，且一个字都不写', async (t) => {
  const ctx = pauseSetup(t, { flag: false, others: 0 });
  ctx.log.push(40);
  ctx.summarizer.close();
  assert.deepEqual(await ctx.summarizer.maybeSummarize('count'), { ok: false, error: 'closed' });
  assert.deepEqual(await ctx.summarizer.maybeSummarize('timer'), { ok: false, error: 'closed' });
  assert.equal(ctx.summarizer.noteNew().error, 'closed');
  assert.equal(ctx.summarizer.tick().error, 'closed');
  assert.equal(ctx.store.count(), 0);
  assert.equal(fs.existsSync(path.join(ctx.dir, 'group-digests.json')), false, '一个字都不许落盘');
});

test('C4 close() 两次、arm 之前 close()：都不抛，也不留定时器', async (t) => {
  const pending = [];
  const cleared = [];
  const first = pauseSetup(t, {
    flag: false,
    setIntervalFn: (fn) => { pending.push(fn); return { unref() {} }; },
    clearIntervalFn: () => { cleared.push(1); },
  });
  assert.doesNotThrow(() => first.summarizer.close(), 'arm 之前 close() 不该抛');
  assert.equal(cleared.length, 0, '压根没起过定时器，就没有可清的');
  assert.equal(first.summarizer.state().armed, false);
  assert.doesNotThrow(() => first.summarizer.close(), '第二次 close() 幂等');

  const second = pauseSetup(t, {
    flag: false,
    setIntervalFn: (fn) => { pending.push(fn); return { unref() {} }; },
    clearIntervalFn: () => { cleared.push(1); },
  });
  second.summarizer.start();
  second.summarizer.close();
  second.summarizer.close();
  assert.equal(cleared.length, 1, '第二次 close() 已经没有定时器可清（幂等）');
  assert.equal(second.summarizer.state().armed, false);
  assert.equal(pending.length, 1, '两次 close 也只 arm 过一个定时器');
});

// ---------------------------------------------------------------------------
// A1-A6 · 0.13.0-α 决定 D：远端摘要升级改成 fire-and-forget —— 节拍不再被它占住
//
// 真机事故：hub 15:30:54 派出远端那一趟，15:35:48 才以 timeout 收场（294 s，把接收侧
// 300 s 的预算整个烧完）；再往前两个窗口分别是 168 s 和 >175 s。而这一段耗时原先被
// `await` 挂在 maybeSummarize 的返回路径上，于是 10 分钟的节拍成了对端排队长度的函数。
//
// 非空洞性（A6 把这两条也写成断言）：
//   · 变异 1 = 把 `void appendRemoteSummary(...)` 改回 `await ...`：
//     A1 的 elapsedMs <= 100 先红（那一趟会挂到 hub 的 620 s 预算上；永不回来就是永不返回）。
//   · 变异 2 = 让慢远端占住 busy 闸 / 在飞标志：
//     A2 的 second.ok === true 与 store.count() === 2 红（第二个窗口会拿到 in-flight）。
// ---------------------------------------------------------------------------

/** 挂住不回来的远端摘要器：release 之前永远是 pending（= 真机那种分钟级延迟的极端） */
function hangingRemote() {
  const box = { calls: 0, release: null };
  box.remote = {
    peerId: 'peer-b',
    summary: () => {
      box.calls += 1;
      return new Promise((resolve) => { box.release = resolve; });
    },
  };
  return box;
}

test('A1 非阻塞：远端永不回来，maybeSummarize 也必须立刻返回，确定性条目已在盘上', async (t) => {
  const box = hangingRemote();
  const ctx = setup(t, { modelSummary: false, remoteSummary: box.remote });
  ctx.log.push(40);
  const startedAt = Date.now();
  const out = await ctx.summarizer.maybeSummarize('count');
  const elapsedMs = Date.now() - startedAt;

  assert.equal(out.ok, true);
  assert.equal(out.remote, null, '返回那一刻远端还没有结果（唯一诚实的值）');
  // 门限 500ms：断言本意是"不阻塞"——改回 await 会一直挂到 620 s 预算或永不返回，
  // 任何有界阈值都成立；100ms 在重载机器上会飘（门禁实测 43.6ms，余量偏薄）。
  assert.equal(elapsedMs <= 500, true,
    '非空性：改回 await 就挂在 hub 的 620 s 预算上（实测 ' + elapsedMs + 'ms）');
  assert.equal(box.calls, 1, '远端那一趟确实派出去了（不是没派）');
  assert.equal(ctx.store.count(), 1, '确定性条目已经落盘');
  assert.equal(ctx.store.list()[0].source, 'fallback');
  assert.equal(ctx.summarizer.state().busy, false, '闸只罩确定性写入，tick 返回时已经放开');
  // 远端仍然挂着：再等 30 ms，盘上也不许冒第二条
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(ctx.store.count(), 1, '远端永不回来 → 盘上恒为一条');
  ctx.summarizer.close();
});

test('A2 慢远端不再跳窗口：下一个窗口照常产出自己的确定性条目', async (t) => {
  const box = hangingRemote();
  const ctx = setup(t, { modelSummary: false, remoteSummary: box.remote });
  ctx.log.push(40);
  const first = await ctx.summarizer.maybeSummarize('count');
  assert.equal(first.ok, true);
  ctx.log.push(40);
  const second = await ctx.summarizer.maybeSummarize('count');

  assert.equal(second.ok, true, '非空性：慢远端占住闸时这里会是 in-flight');
  assert.equal(second.digests.length, 1);
  assert.equal(ctx.store.count(), 2, '非空性：两个窗口两条确定性摘要，慢远端一条都不许挡');
  assert.deepEqual(ctx.store.list().map((entry) => entry.digestId), ['d-1-40', 'd-41-80']);
  assert.equal(box.calls, 2, '两个窗口各派一次（两趟在飞互不阻塞）');
  ctx.summarizer.close();
});

test('A3 远端迟到但成功：只追加一条 agent-remote，窗口/fromSeq/toSeq 正确（append-only）', async (t) => {
  const box = hangingRemote();
  const ctx = setup(t, { modelSummary: false, remoteSummary: box.remote });
  ctx.log.push(40);
  await ctx.summarizer.maybeSummarize('count');
  await waitFor(() => box.release);
  assert.equal(ctx.store.count(), 1, '远端还没回来：盘上只有确定性那一条');

  box.release({ ok: true, text: '远端定的两件事', by: 'peer-b' });
  assert.equal(await waitFor(() => ctx.store.count() === 2), true, '远端那一趟最终必须落地');

  const list = ctx.store.list();
  assert.equal(list.length, 2, '恰好一条，不是两条');
  assert.equal(list[0].source, 'fallback', 'append-only：确定性条目还在索引 0，一个字节没动');
  const remote = list[1];
  assert.equal(remote.source, 'agent-remote');
  assert.equal(remote.digestId, 'd-1-40-remote', '同一个窗口的第二条，id 必须分得开');
  assert.deepEqual([remote.fromSeq, remote.toSeq], [1, 40]);
  assert.equal(remote.by, 'peer-b');
  assert.equal(remote.text, '远端定的两件事');
  // 平面：新条目在前，水位不变（远端那条不新增水位）
  assert.equal(ctx.store.value().digests[0].source, 'agent-remote');
  assert.equal(ctx.store.value().rev, 40);
  ctx.summarizer.close();
});

test('A4 close() 之后才回来的远端结果：一条都不追加，最多一行 dropped', async (t) => {
  const box = hangingRemote();
  const ctx = setup(t, { modelSummary: false, remoteSummary: box.remote });
  ctx.log.push(40);
  await ctx.summarizer.maybeSummarize('count');
  await waitFor(() => box.release);
  const before = fs.readFileSync(path.join(ctx.dir, 'group-digests.json'), 'utf8');

  ctx.summarizer.close();
  box.release({ ok: true, text: '迟到的那一份', by: 'peer-b' });
  const droppedLine = '[digest] summary dropped reason=closed';
  assert.equal(await waitFor(() => ctx.lines.includes(droppedLine)), true,
    '迟到的那一趟必须留下一行 dropped');

  assert.equal(fs.readFileSync(path.join(ctx.dir, 'group-digests.json'), 'utf8'), before,
    'close() 之后盘上不许再多一个字节');
  assert.equal(ctx.store.list().some((entry) => entry.source === 'agent-remote'), false,
    '迟到的结果绝不落盘');
  assert.equal(ctx.lines.filter((line) => line === droppedLine).length, 1, '最多一行（洪泛就红）');
});

test('A6 非空性：改回 await / 慢远端跳窗口 —— 分别由哪一条断言打红', async () => {
  const source = fs.readFileSync(new URL('./group-digest.mjs', import.meta.url), 'utf8');
  // 变异 1：把 fire-and-forget 改回 await → A1 的 elapsedMs <= 100 先红；
  //         这两条源码扫描是同一次变异的第二道红灯（改回去就不再是 void + catch）。
  assert.equal(/await\s+appendRemoteSummary\s*\(/.test(source), false,
    '变异 1（改回 await）→ A1 的耗时断言 + 这一条必红');
  assert.equal(/void\s+appendRemoteSummary\s*\([^)]*\)\s*\.catch\(/.test(source), true,
    '升级必须是 void + catch：未处理的 rejection 不许掀翻进程');
  // 变异 2：让远端那一趟占住 busy 闸（或在飞标志串行化窗口）→ A2 的 second.ok/count 必红。
  //         结构性判据：闸的释放（finally 里的 busy = false）必须**早于**远端那一趟的发射。
  const busyReleaseAt = source.indexOf('busy = false;');
  const fireAt = source.indexOf('void appendRemoteSummary(');
  assert.ok(busyReleaseAt > 0 && fireAt > busyReleaseAt,
    '闸必须在远端那一趟之前放开（顺序反过来 A2 必红）');
  // A5（三层预算的关系与新数值）由 group-summarizer.test.mjs 的 S9/S11 钉住：
  // 内层 595 s < handler 600 s < hub 派发 620 s。
});

// ---------------------------------------------------------------------------
// M1-M7 · 0.13.0-α 决定 E：hub **自己**那趟模型摘要也必须是「地板先落盘、模型之后追加」
//
// 真机事故（hub 16:55:53，digestModel=true + digestSummarizer=''）：老 compose() 是模型优先
// （先 await 提示、模型失败才写确定性正文），于是 595 s 的预算里 [digest] deterministic
// 一行都没有、窗口 1338-1379 一条摘要都没落盘 —— 成员在那整段时间里收到的是空。
// ---------------------------------------------------------------------------

/** 一定装不下两块的地板正文（与 U1 同一份 filler） */
const FILLER = (seq) => '第 ' + seq + ' 条：' + '进'.repeat(60);

/** 盘上那份权威文件的字节 */
const bytesOf = (dir) => fs.readFileSync(path.join(dir, 'group-digests.json'), 'utf8');

/** 永不回来的模型：release() 之后才回话（calls 计数 = 真的派了几趟） */
function hangingModel() {
  const box = { calls: 0, release: null };
  box.prompt = (sessionId) => {
    box.calls += 1;
    return new Promise((resolve) => {
      box.release = () => resolve({ sessionId: sessionId || 's-1', reused: true, reply: '升级：群里定了两件事。' });
    });
  };
  return box;
}

test('M1 地板先行：模型永不回来，maybeSummarize 立刻返回，确定性条目与 modelSummary:false 逐字节相同', async (t) => {
  const box = hangingModel();
  const on = setup(t, { modelSummary: true, promptSession: box.prompt });
  on.log.push(40, FILLER);
  const startedAt = Date.now();
  const out = await on.summarizer.maybeSummarize('count');
  const elapsedMs = Date.now() - startedAt;

  assert.equal(out.ok, true);
  // 非空性：把「发模型」改回 await，这一条就永远不成立（永不回来的模型 = 永不返回）
  assert.equal(elapsedMs <= 500, true,
    'M1：模型一被 await 就挂到 595 s 预算上（实测 ' + elapsedMs + 'ms）');
  assert.equal(box.calls, 1, 'M1：模型那一趟确实派出去了（不是没派）');
  assert.equal(detEntries(on.store).length, 2, 'M1：地板两块 —— 模型挂着也一块不少');
  assert.deepEqual(on.lines.filter((line) => line.startsWith('[digest] deterministic ')),
    ['[digest] deterministic chunks=2 cover=1-40'], 'M1：确定性那一行照写');

  // 逐字节：同一批消息，只翻开关 —— 地板正文/切块/序位都必须一字不差
  const off = setup(t, { modelSummary: false });
  off.log.push(40, FILLER);
  await off.summarizer.maybeSummarize('count');
  assert.equal(detEntries(off.store).length, 2);
  assert.equal(bytesOf(on.dir), bytesOf(off.dir),
    'M1：地板与 modelSummary:false 必须逐字节相同（模型优先那条路一回来这里就红）');

  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(modelEntries(on.store).length, 0, 'M1：模型永不回来 → 盘上恒为地板那两块');
  t.after(() => on.summarizer.close());
});

test('M2 升级追加：模型迟到但成功 → 同一个窗口只多一条 source:agent，地板条目索引与正文不动', async (t) => {
  const box = hangingModel();
  const ctx = setup(t, { modelSummary: true, promptSession: box.prompt });
  ctx.log.push(40, FILLER);
  await ctx.summarizer.maybeSummarize('count');
  const before = detEntries(ctx.store).map((entry) => [entry.digestId, entry.text]);
  assert.equal(before.length, 2);

  assert.equal(await waitFor(() => box.release !== null), true);
  assert.equal(ctx.store.count(), 2, 'M2：模型还没回来 —— 盘上只有地板两块');
  box.release();

  assert.equal(await settleModel(ctx.store, 1), true, 'M2：模型那一趟最终必须落地');
  assert.deepEqual(detEntries(ctx.store).map((entry) => [entry.digestId, entry.text]), before,
    'M2：地板条目索引与正文一个字节都不许动（append-only）');
  const list = ctx.store.list();
  assert.equal(list.length, 3, 'M2：恰好一条升级条目，不是两条');
  const upgraded = list[list.length - 1];
  assert.equal(upgraded.source, 'agent', 'M2：本机模型 = agent（远端那条才叫 agent-remote）');
  assert.equal(upgraded.digestId, 'd-1-40-model', 'M2：同一个窗口的第二条，id 必须分得开');
  assert.deepEqual([upgraded.fromSeq, upgraded.toSeq], [1, 40], 'M2：窗口与地板那批相同');
  assert.equal(upgraded.text, '升级：群里定了两件事。');
  assert.equal(ctx.store.value().digests[0].source, 'agent', 'M2：平面里新的在前');
  assert.equal(ctx.store.value().rev, 40, 'M2：升级不新增水位（它不推进 any 窗口）');
});

test('M3 模型失败：盘上与 M1 逐字节一致 + 恰好一行 model skipped', async (t) => {
  const off = setup(t, { modelSummary: false });
  off.log.push(40, FILLER);
  await off.summarizer.maybeSummarize('count');

  const failed = setup(t, {
    modelSummary: true,
    promptSession: async () => {
      throw new Error('model down');
    },
  });
  failed.log.push(40, FILLER);
  await failed.summarizer.maybeSummarize('count');
  assert.equal(await waitFor(() => failed.lines.includes('[digest] model skipped reason=error')), true,
    'M3：失败必须留一行 model skipped（理由在 reason= 后面）');
  assert.equal(bytesOf(failed.dir), bytesOf(off.dir), 'M3：模型失败不该改变盘上一个字节');
  assert.equal(failed.lines.filter((line) => line.startsWith('[digest] model skipped ')).length, 1,
    'M3：恰好一行，不是每块一行');
  assert.equal(failed.lines.some((line) => line.startsWith('[digest] turn ms=')), true,
    'M3：既有那行 turn ms= 照旧');

  const empty = setup(t, { modelSummary: true, promptSession: async () => ({ sessionId: 's-1', reply: '' }) });
  empty.log.push(40, FILLER);
  await empty.summarizer.maybeSummarize('count');
  assert.equal(await waitFor(() => empty.lines.includes('[digest] model skipped reason=empty-reply')), true,
    'M3：空回复的理由必须是 empty-reply');
  assert.equal(bytesOf(empty.dir), bytesOf(off.dir), 'M3：空回复同样一个字节都不改');

  const timed = setup(t, { modelSummary: true, promptSession: () => new Promise(() => {}), promptTimeoutMs: 5 });
  timed.log.push(40, FILLER);
  await timed.summarizer.maybeSummarize('count');
  assert.equal(await waitFor(() => timed.lines.includes('[digest] model skipped reason=timeout')), true,
    'M3：超时的理由必须是 timeout');
  assert.equal(bytesOf(timed.dir), bytesOf(off.dir), 'M3：超时同样一个字节都不改');
});

test('M4 模型永不回来也不跳窗口：下一个节拍照常产出自己的确定性条目', async (t) => {
  const box = hangingModel();
  const ctx = setup(t, { modelSummary: true, promptSession: box.prompt });
  ctx.log.push(40, FILLER);
  assert.equal((await ctx.summarizer.maybeSummarize('count')).ok, true);
  ctx.log.push(40, FILLER);
  const second = await ctx.summarizer.maybeSummarize('timer');

  assert.equal(second.ok, true, 'M4：慢模型占住闸时这里会是 in-flight');
  const det = detEntries(ctx.store);
  assert.equal(det.length, 4, 'M4：两个窗口各两块地板，慢模型一条都没挡');
  assert.equal(det[det.length - 1].toSeq, 80);
  assert.equal(det.filter((entry) => entry.fromSeq > 40)[0].fromSeq, 41, 'M4：第二个窗口从 41 起算');
  assert.equal(box.calls, 2, 'M4：两个窗口各派一次模型（互不阻塞）');
  assert.equal(ctx.summarizer.state().busy, false, 'M4：闸只罩地板写入，返回时已经放开');
});

test('M5 close() 之后才回来的模型结果：一条都不追加，最多一行 dropped', async (t) => {
  const box = hangingModel();
  const ctx = setup(t, { modelSummary: true, promptSession: box.prompt });
  ctx.log.push(40, FILLER);
  await ctx.summarizer.maybeSummarize('count');
  assert.equal(await waitFor(() => box.release !== null), true);
  const before = bytesOf(ctx.dir);

  ctx.summarizer.close();
  box.release();
  const droppedLine = '[digest] summary dropped reason=closed';
  assert.equal(await waitFor(() => ctx.lines.includes(droppedLine)), true,
    'M5：迟到那一趟必须留一行 dropped');
  assert.equal(bytesOf(ctx.dir), before, 'M5：close() 之后盘上不许再多一个字节');
  assert.equal(modelEntries(ctx.store).length, 0, 'M5：迟到的模型结果绝不落盘');
  assert.equal(ctx.lines.filter((line) => line === droppedLine).length, 1, 'M5：最多一行（洪泛就红）');
});

test('M6 modelSummary:false 行为不变：零次模型调用、无升级条目、只有地板', async (t) => {
  let calls = 0;
  const ctx = setup(t, {
    modelSummary: false,
    promptSession: async () => {
      calls += 1;
      return { sessionId: 's-1', reused: false, reply: '不该出现' };
    },
  });
  ctx.log.push(40, FILLER);
  await ctx.summarizer.maybeSummarize('count');
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(calls, 0, 'M6：off 态一次都不许叫模型');
  assert.deepEqual(ctx.store.list().map((entry) => entry.source), ['fallback', 'fallback']);
  assert.equal(ctx.lines.some((line) => line.startsWith('[digest] model skipped ')), false,
    'M6：off 态连"跳过"都不该有（那一趟压根不存在）');
});

test('M7 非空性：地板被条件化 / 升级被 await —— 分别是哪一条断言先红', () => {
  const source = fs.readFileSync(new URL('./group-digest.mjs', import.meta.url), 'utf8');
  // 变异 1（地板写成「模型失败才落盘」/ 又变回模型优先）：
  //   M1 的 detEntries===2 与「逐字节相同」先红，紧接着 M1 的 elapsedMs<=500 也红。
  assert.equal(/if\s*\(\s*!summaryModel\s*\)\s*return\s+deterministic\(/.test(source), false,
    '变异 1（地板条件化）→ M1 的地板条目数/逐字节相等 + 这一条必红');
  assert.equal(/logLine\('\[digest\] fallback reason=/.test(source), false,
    '变异 1：模型优先那段（失败才落盘）必须整段消失，不能留死代码');
  // 变异 2（升级又被 await）：永不回来的模型 = 永不返回 → M1 的 elapsedMs 永不成立。
  const fireAt = source.indexOf('void appendLocalModelSummary(');
  assert.ok(fireAt > 0, '变异 2（升级被 await）→ M1 的 elapsedMs 断言 + 这一条必红');
  assert.equal(source.indexOf('await appendLocalModelSummary('), -1, '升级绝不许 await');
  assert.ok(fireAt > source.indexOf('busy = false;'), '闸必须先放开，再发模型那一趟');
  // 第三种变异（把升级写成覆盖地板）：M2 的「地板 digestId/text 不变」与「恰好一条」红。
});
