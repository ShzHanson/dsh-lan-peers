/**
 * 0.15.0-α（决定 P1）：RPC runner 的模型/强度。
 *
 * 覆盖：
 *   1. 建会话后**先** selectModel、**再** prompt（顺序钉死在 calls 里）；
 *   2. selectModel 的 RPC 形状 {request:{sessionId,provider,model,reasoningEffort}}；
 *   3. 不点名模型时一次 selectModel 都不打（老行为一字不差）；
 *   4. 「不允许改挂」：给了 sessionId 但会话钉的是别的模型 → 不复用，走新会话；
 *   5. 模型相同 → 复用，且不重复 selectModel；
 *   6. selectModel 失败 → 整问失败，绝不带着默认模型跑一轮；
 *   7. RPC 归一后的值与请求值不同 → modelHonored=false（回执照 RPC 说的那个值）。
 *
 * 探针背书（真机 npx 0.2.2-rc.1）：selectModel 自己会 resume 冷会话，调用方不需要
 * 先 resume；成功即写进会话投影 modelSelection.next。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createDshRunner } from './runner-dsh.mjs';

const SESSION_A = 'session-aaaa-1';

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'lan-peers-model-'));
}

function tokenFileIn(dir) {
  const file = path.join(dir, 'dsh-web.token');
  fs.writeFileSync(file, 'token-abc\n', { mode: 0o600 });
  return file;
}

/** projection 行的两种真机形状：裸值（0.2.2 探针）与 {ver,seq,val}（桌面 0.2.0） */
function projectionRow(value, wrapped) {
  return wrapped ? { ver: 2, seq: 9, val: value } : value;
}

/**
 * 假 DSH：
 *   session/create      → { sessionId }
 *   session/selectModel → 若 selectFails 则回 RPC 错；否则回 { selected: <echo 或 override> }
 *   session/prompt      → { accepted: true }
 *   session/list        → 摘要行（带 cwd/permissions/modelSelection 投影）
 */
function fakeDsh({
  createId = SESSION_A,
  pinned = null,
  selectFails = false,
  selectOverride = null,
  wrapped = false,
} = {}) {
  const calls = [];
  const json = (value) => new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } });
  const ok = (value) => json({ result: { ok: true, value } });
  const fetchImpl = async (url, init = {}) => {
    const target = new URL(String(url));
    if (target.pathname === '/' && target.searchParams.has('token')) {
      return new Response('', { status: 200, headers: { 'set-cookie': 'dsh=token-abc; Path=/' } });
    }
    const rpc = JSON.parse(String(init.body ?? '{}'));
    const args = rpc.payload?.args ?? {};
    calls.push({ method: rpc.method, args });
    if (rpc.method === 'session/create') return ok({ sessionId: createId });
    if (rpc.method === 'session/prompt') return ok({ accepted: true });
    if (rpc.method === 'session/selectModel') {
      if (selectFails) {
        return json({ result: { ok: false, error: { code: 'session/model-unavailable', message: 'nope' } } });
      }
      const request = args.request ?? {};
      const selected = selectOverride ?? {
        provider: request.provider,
        model: request.model,
        ...(request.reasoningEffort === undefined ? {} : { reasoningEffort: request.reasoningEffort }),
      };
      return ok({ selected });
    }
    if (rpc.method === 'session/list') {
      return ok({
        items: [{
          sessionId: SESSION_A,
          running: false,
          blank: false,
          projections: {
            values: {
              workingDirectory: projectionRow('/ws/main', wrapped),
              permissions: projectionRow({ preset: 'read-only' }, wrapped),
              modelSelection: projectionRow(pinned === null ? { lastUsed: null, next: null } : { lastUsed: null, next: pinned }, wrapped),
              turnOutline: projectionRow([{ turn: 1, seq: 5, prompt: 'p', response: '答复' }], wrapped),
            },
          },
        }],
      });
    }
    if (rpc.method === 'session/projections') return ok({ values: { turnOutline: projectionRow([{ turn: 1, seq: 5, prompt: 'p', response: '答复' }], wrapped) } });
    return json({ result: { ok: false, error: { code: 'unsupported', message: rpc.method } } });
  };
  return { calls, fetchImpl };
}

function runnerWith(fake, dir) {
  return createDshRunner({
    baseUrl: 'http://127.0.0.1:1',
    tokenFile: tokenFileIn(dir),
    workspace: makeTempDir(),
    fetchImpl: fake.fetchImpl,
    now: () => 1_000,
  });
}

const methods = (calls) => calls.map((call) => call.method);
const selectCall = (calls) => calls.find((call) => call.method === 'session/selectModel');

// ---------------------------------------------------------------------------
// R1 · 建会话 → selectModel → prompt（顺序与形状）
// ---------------------------------------------------------------------------
test('R1 点名模型：create → selectModel → prompt 的顺序与 RPC 形状，回执是 RPC 归一后的值', async () => {
  const dir = makeTempDir();
  const fake = fakeDsh();
  const runner = runnerWith(fake, dir);

  const out = await runner.ask('跑一轮', { model: { provider: 'deepseek-account', model: 'deepseek-v4-pro', reasoningEffort: 'max' } });

  assert.deepEqual(methods(fake.calls), ['session/create', 'session/selectModel', 'session/prompt'],
    '模型必须在发问之前落到会话上');
  assert.deepEqual(selectCall(fake.calls).args, {
    request: { sessionId: SESSION_A, provider: 'deepseek-account', model: 'deepseek-v4-pro', reasoningEffort: 'max' },
  });
  assert.equal(out.reused, false);
  assert.equal(out.model, 'deepseek-account/deepseek-v4-pro');
  assert.equal(out.reasoningEffort, 'max');
  assert.equal(out.modelSource, 'request');
  assert.equal(out.modelHonored, true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('R2 不点名模型：一次 selectModel 都不打（老行为一字不差）', async () => {
  const dir = makeTempDir();
  const fake = fakeDsh();
  const runner = runnerWith(fake, dir);

  const out = await runner.ask('跑一轮');
  assert.deepEqual(methods(fake.calls), ['session/create', 'session/prompt']);
  assert.equal('model' in out, false, '没点名时回执里不许多出模型键');
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// R2 · 不允许改挂：会话钉的是别的模型 → 不复用
// ---------------------------------------------------------------------------
test('R2b 给了 sessionId 但会话钉的是别的模型：不复用、不往旧会话发问，新会话上改模型', async () => {
  const dir = makeTempDir();
  const fake = fakeDsh({ pinned: { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'high' } });
  const runner = runnerWith(fake, dir);

  const out = await runner.ask('换个模型跑', {
    sessionId: SESSION_A,
    model: { provider: 'deepseek-account', model: 'deepseek-v4-pro' },
  });

  assert.equal(out.reused, false, '模型不同绝不允许复用（改挂）');
  const prompted = fake.calls.filter((call) => call.method === 'session/prompt');
  assert.equal(prompted.length, 1);
  assert.deepEqual(methods(fake.calls), ['session/list', 'session/create', 'session/selectModel', 'session/prompt']);
  assert.equal(out.model, 'deepseek-account/deepseek-v4-pro');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('R2c 模型与强度都相同：复用旧会话，且**不**重复 selectModel', async () => {
  for (const wrapped of [false, true]) {
    const dir = makeTempDir();
    const fake = fakeDsh({
      pinned: { provider: 'deepseek-account', model: 'deepseek-v4-pro', reasoningEffort: 'max' },
      wrapped,
    });
    const runner = runnerWith(fake, dir);

    const out = await runner.ask('接着聊', { sessionId: SESSION_A, model: { provider: 'deepseek-account', model: 'deepseek-v4-pro', reasoningEffort: 'max' } });
    assert.equal(out.reused, true, 'wrapped=' + wrapped);
    assert.equal(out.sessionId, SESSION_A);
    assert.equal(out.model, 'deepseek-account/deepseek-v4-pro');
    assert.equal(selectCall(fake.calls), undefined, '已经钉住了就不用再选一次');
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('R2d 强度不同也算不同模型：不予复用', async () => {
  const dir = makeTempDir();
  const fake = fakeDsh({ pinned: { provider: 'deepseek-account', model: 'deepseek-v4-pro', reasoningEffort: 'high' } });
  const runner = runnerWith(fake, dir);

  const out = await runner.ask('加码', { sessionId: SESSION_A, model: { provider: 'deepseek-account', model: 'deepseek-v4-pro', reasoningEffort: 'max' } });
  assert.equal(out.reused, false);
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// R3 · selectModel 失败 = 整问失败（不许带着默认模型跑一轮）
// ---------------------------------------------------------------------------
test('R3 selectModel 报错：整问失败，一个 prompt 都不发', async () => {
  const dir = makeTempDir();
  const fake = fakeDsh({ selectFails: true });
  const runner = runnerWith(fake, dir);

  await assert.rejects(() => runner.ask('跑一轮', { model: { provider: 'deepseek-account', model: 'nope' } }), /session\/selectModel failed/);
  assert.deepEqual(methods(fake.calls), ['session/create', 'session/selectModel'], '失败后不许再发 prompt');
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// R4 · 回执照 RPC 说的那个值（模型被归一成别的 → honored=false）
// ---------------------------------------------------------------------------
test('R4 RPC 归一后的模型与请求不同：回执用 RPC 的值，modelHonored=false', async () => {
  const dir = makeTempDir();
  const fake = fakeDsh({ selectOverride: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'off' } });
  const runner = runnerWith(fake, dir);

  const out = await runner.ask('跑一轮', { model: { provider: 'deepseek-account', model: 'deepseek-v4-pro', reasoningEffort: 'max' } });
  assert.equal(out.model, 'deepseek-account/deepseek-flash', '回执不许冒充请求值');
  assert.equal(out.reasoningEffort, 'off');
  assert.equal(out.modelHonored, false);
  fs.rmSync(dir, { recursive: true, force: true });
});
