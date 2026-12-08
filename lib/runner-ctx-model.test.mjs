/**
 * 0.15.0-α（决定 P1b）：in-process runner（ctx.sessionController）的模型/强度。
 *
 * 探针背书（隔离 DSH_HOME，node 0.2.2-rc.1，2026-12）：sessionController 上有
 * `selectModel(request)`（Remote），进程内直接可调：
 *   调用前 modelSelection.next = null
 *   → selectModel({sessionId, provider, model, reasoningEffort:'max'}) 回 {selected:{…,'max'}}
 *   → 投影 next = 同值
 *   → 真发一轮 prompt 后投影 lastUsed = 同值
 *   错误强度 `turbo` → "… does not support reasoning effort \"turbo\""
 *
 * 覆盖：
 *   1. 建会话后**先** selectModel、**再** prompt（顺序钉死在 calls 里）；
 *   2. 请求形状是**直接对象**（进程内调用，没有 RPC 的 request 包装）；
 *   3. 不点名模型时一次 selectModel 都不打（老行为一字不差）；
 *   4. 会话钉的是别的模型 → 不复用；钉的就是它 → 复用且不重复选；
 *   5. selectModel 抛错 → 整问失败，不发 prompt；
 *   6. 能力缺失（没有 selectModel）：不许抛、回 modelSource:'unsupported' + model:''，
 *      并在日志里落一行 [runner] model-unsupported。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createCtxRunner } from './runner-ctx.mjs';

const SESSION_A = 'session-aaaa-1';
const WORKSPACE = 'D:/ws/main';

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'lan-peers-ctx-model-'));
}

const row = (value) => ({ ver: 2, seq: 9, val: value });

/**
 * 假 sessionController（进程内：方法是普通函数，返回值直接是值本身）。
 *   create      → { sessionId }
 *   selectModel → 若 selectFails 抛错；否则回 { selected: echo | override }
 *   prompt      → { accepted: true }
 *   list        → 摘要行（带 cwd / permissions / modelSelection 投影）
 */
function fakeController({ pinned = null, selectFails = false, selectOverride = null, withSelectModel = true } = {}) {
  const calls = [];
  const controller = {
    async create(request) {
      calls.push({ method: 'create', args: request });
      return { sessionId: SESSION_A };
    },
    async prompt(request) {
      calls.push({ method: 'prompt', args: request });
      return { accepted: true };
    },
    async list() {
      calls.push({ method: 'list', args: {} });
      return {
        items: [{
          sessionId: SESSION_A,
          running: false,
          projections: {
            values: {
              workingDirectory: row(WORKSPACE),
              permissions: row({ preset: 'workspace-write' }),
              modelSelection: row({ lastUsed: null, next: pinned }),
            },
          },
        }],
      };
    },
  };
  if (withSelectModel) {
    controller.selectModel = async (request) => {
      calls.push({ method: 'selectModel', args: request });
      if (selectFails) throw new Error('session/model-unavailable: nope');
      const selected = selectOverride ?? {
        provider: request.provider,
        model: request.model,
        ...(request.reasoningEffort === undefined ? {} : { reasoningEffort: request.reasoningEffort }),
      };
      return { selected };
    };
  }
  return { calls, controller };
}

function runnerWith(controller, extra = {}) {
  return createCtxRunner(controller, { workspace: WORKSPACE, ...extra });
}

const methods = (calls) => calls.map((call) => call.method);
const selectCall = (calls) => calls.find((call) => call.method === 'selectModel');

// ---------------------------------------------------------------------------
// C1 · create → selectModel → prompt（顺序与形状）
// ---------------------------------------------------------------------------
test('C1 点名模型：create → selectModel → prompt，进程内请求是直接对象，回执是服务归一后的值', async () => {
  const fake = fakeController();
  const runner = runnerWith(fake.controller);

  const out = await runner.ask('跑一轮', { model: { provider: 'deepseek-account', model: 'deepseek-v4-pro', reasoningEffort: 'max' } });

  assert.deepEqual(methods(fake.calls), ['create', 'selectModel', 'prompt'], '模型必须在发问之前落到会话上');
  assert.deepEqual(selectCall(fake.calls).args, {
    sessionId: SESSION_A,
    provider: 'deepseek-account',
    model: 'deepseek-v4-pro',
    reasoningEffort: 'max',
  });
  assert.equal(out.reused, false);
  assert.equal(out.model, 'deepseek-account/deepseek-v4-pro');
  assert.equal(out.reasoningEffort, 'max');
  assert.equal(out.modelSource, 'request');
  assert.equal(out.modelHonored, true);
});

test('C1b 只点名模型、不点名强度：请求里不带 reasoningEffort 键，回执也不带', async () => {
  const fake = fakeController();
  const runner = runnerWith(fake.controller);

  const out = await runner.ask('跑一轮', { model: { provider: 'deepseek-official', model: 'deepseek-flash' } });

  assert.deepEqual(selectCall(fake.calls).args, { sessionId: SESSION_A, provider: 'deepseek-official', model: 'deepseek-flash' });
  assert.equal(out.model, 'deepseek-official/deepseek-flash');
  assert.equal('reasoningEffort' in out, false);
});

test('C2 不点名模型：一次 selectModel 都不打（老行为一字不差）', async () => {
  const fake = fakeController();
  const runner = runnerWith(fake.controller);

  // 不传 options 时本 runner 的既有对外形状就是裸 sessionId —— 不许因为模型支持而变
  const bare = await runner.ask('跑一轮');
  assert.equal(typeof bare, 'string');
  assert.deepEqual(methods(fake.calls), ['create', 'prompt']);

  const out = await runner.ask('再跑一轮', {});
  assert.deepEqual(methods(fake.calls), ['create', 'prompt', 'create', 'prompt']);
  assert.equal('model' in out, false, '没点名时回执里不许多出模型键');
  assert.equal('modelSource' in out, false);
});

// ---------------------------------------------------------------------------
// C3 · 不允许改挂 / 钉住就复用
// ---------------------------------------------------------------------------
test('C3 给了 sessionId 但会话钉的是别的模型：不复用，新会话上改模型', async () => {
  const fake = fakeController({ pinned: { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'high' } });
  const runner = runnerWith(fake.controller);

  const out = await runner.ask('换个模型跑', {
    sessionId: SESSION_A,
    model: { provider: 'deepseek-account', model: 'deepseek-v4-pro' },
  });

  assert.equal(out.reused, false, '模型不同绝不允许复用（改挂）');
  assert.deepEqual(methods(fake.calls), ['list', 'create', 'selectModel', 'prompt']);
  assert.equal(out.model, 'deepseek-account/deepseek-v4-pro');
});

test('C3b 模型与强度都相同：复用旧会话，且**不**重复 selectModel', async () => {
  const fake = fakeController({ pinned: { provider: 'deepseek-account', model: 'deepseek-v4-pro', reasoningEffort: 'max' } });
  const runner = runnerWith(fake.controller);

  const out = await runner.ask('接着聊', {
    sessionId: SESSION_A,
    model: { provider: 'deepseek-account', model: 'deepseek-v4-pro', reasoningEffort: 'max' },
  });
  assert.equal(out.reused, true);
  assert.equal(out.model, 'deepseek-account/deepseek-v4-pro');
  assert.equal(out.reasoningEffort, 'max');
  assert.equal(out.modelSource, 'request');
  assert.equal(selectCall(fake.calls), undefined, '已经钉住了就不用再选一次');
});

test('C3c 强度不同也算不同模型：不予复用', async () => {
  const fake = fakeController({ pinned: { provider: 'deepseek-account', model: 'deepseek-v4-pro', reasoningEffort: 'high' } });
  const runner = runnerWith(fake.controller);

  const out = await runner.ask('加码', {
    sessionId: SESSION_A,
    model: { provider: 'deepseek-account', model: 'deepseek-v4-pro', reasoningEffort: 'max' },
  });
  assert.equal(out.reused, false);
});

// ---------------------------------------------------------------------------
// C4 · selectModel 失败 = 整问失败（不许带着默认模型跑一轮）
// ---------------------------------------------------------------------------
test('C4 selectModel 抛错：整问失败，一个 prompt 都不发', async () => {
  const fake = fakeController({ selectFails: true });
  const runner = runnerWith(fake.controller);

  await assert.rejects(
    () => runner.ask('跑一轮', { model: { provider: 'deepseek-account', model: 'nope' } }),
    /session\/model-unavailable/,
  );
  assert.deepEqual(methods(fake.calls), ['create', 'selectModel'], '失败后不许再发 prompt');
});

// ---------------------------------------------------------------------------
// C5 · 能力缺失：如实降级 + 日志留痕，不抛
// ---------------------------------------------------------------------------
test('C5 sessionController 没有 selectModel：不抛，回 modelSource=unsupported 且日志落一行', async () => {
  const dir = makeTempDir();
  const logFile = path.join(dir, 'debug.log');
  const previous = process.env.LAN_PEERS_DEBUG;
  process.env.LAN_PEERS_DEBUG = logFile;
  try {
    const fake = fakeController({ withSelectModel: false });
    const runner = runnerWith(fake.controller);

    const out = await runner.ask('跑一轮', { model: { provider: 'deepseek-account', model: 'deepseek-v4-pro' } });

    assert.deepEqual(methods(fake.calls), ['create', 'prompt'], '拿不到能力也要照常跑这一轮');
    assert.equal(out.model, '');
    assert.equal(out.modelSource, 'unsupported');
    assert.equal(out.modelHonored, false);
    const logged = fs.readFileSync(logFile, 'utf8');
    assert.match(logged, /\[runner\] model-unsupported/, '能力缺失必须留痕，不许静默');
    assert.match(logged, /deepseek-account\/deepseek-v4-pro/);
  } finally {
    if (previous === undefined) delete process.env.LAN_PEERS_DEBUG;
    else process.env.LAN_PEERS_DEBUG = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
