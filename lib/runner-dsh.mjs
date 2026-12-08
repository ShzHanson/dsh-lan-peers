// dsh-lan-peers · real DSH runner.
//
// Turns an inbound peer prompt into a real DSH session in the configured
// workspace and reads the assistant reply back from the session projection.
// Talks to the local DSH over its loopback HTTP API (the same JSON-RPC the web
// UI uses), authenticating with the per-start session token.
import fs from 'node:fs';
import path from 'node:path';
// 投影行的线形状（{ver,seq,val} 三层）与 ctx runner 是同一个事实，共用一套拆包逻辑
import { permissionOf, turnOutlineTurns, unwrapProjection } from './runner-ctx.mjs';

const REQUEST_TIMEOUT_MS = 20_000;

/**
 * 铁律：workspace 只认**已存在的绝对目录**。不合法就抛错让上层回 runner-error，
 * 绝不静默回退到默认工作区 —— 否则界面里的「选择工作区」就是谎话。
 * 校验必须做在 RPC 之前：DSH 的 session/create 会 mkdir -p 掉不存在的 cwd，
 * 交给它去「校验」等于把打错的路径变成一个新建的空目录。
 * 错误里绝不带 path（它会顺着 500 与日志走到对端）；只带一个稳定的 code。
 */
function workspaceError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

/** @returns {string|undefined} undefined = 没点名（保持旧行为），否则是校验通过的绝对路径 */
function resolveWorkspace(requested) {
  if (requested === undefined || requested === null) return undefined;
  if (typeof requested !== 'string') throw workspaceError('workspace-invalid');
  const value = requested.trim();
  if (value === '') return undefined;
  if (!path.isAbsolute(value)) throw workspaceError('workspace-not-absolute');
  let stat;
  try {
    stat = fs.statSync(value);
  } catch {
    throw workspaceError('workspace-missing');
  }
  if (!stat.isDirectory()) throw workspaceError('workspace-missing');
  return value;
}

/** @returns {string} 空串 = 没点名（保持旧行为，返回里一个多余键都不加） */
function resolvePermission(requested) {
  if (requested === undefined || requested === null) return '';
  if (typeof requested !== 'string') throw workspaceError('permission-invalid');
  return requested.trim();
}

/**
 * 0.14.0-alpha（决定 D1/D3）：点名的 agent preset。
 * @returns {string} 空串 = 没点名。
 * session/create 的 request 里**有** agentPreset 这个字段（见下面 create 那一段：
 * `request: { cwd, ...(agentPreset ? { agentPreset } : {}) }`），所以这一条 RPC 通道
 * 能按请求带上它 —— 不需要降级成「拒绝」。形状与白名单由 host 的 /v1/ask 先判过。
 */
function resolvePreset(requested) {
  if (requested === undefined || requested === null) return '';
  if (typeof requested !== 'string') return '';
  return requested.trim();
}

/**
 * 0.15.0-α（决定 P1）：点名的模型与思考强度。
 * @returns {{provider:string, model:string, reasoningEffort?:string}|null} null = 没点名
 *   形状（provider/model 各自非空、总长 ≤ 96）与白名单由 host 的 /v1/ask 先判过；
 *   这里只做防御性归一 —— 坏形状当没点名，绝不拿一个半截的值去调 selectModel。
 */
function resolveModel(requested) {
  if (requested === null || typeof requested !== 'object' || Array.isArray(requested)) return null;
  const provider = typeof requested.provider === 'string' ? requested.provider.trim() : '';
  const model = typeof requested.model === 'string' ? requested.model.trim() : '';
  if (provider === '' || model === '') return null;
  const effort = typeof requested.reasoningEffort === 'string' ? requested.reasoningEffort.trim() : '';
  return { provider, model, ...(effort === '' ? {} : { reasoningEffort: effort }) };
}

/** 模型身份字符串（`provider/model`）：比较与回执都用它，不用对象（对象比较会把同一个值判成不同） */
function modelKey(selection) {
  if (selection === null || typeof selection !== 'object') return '';
  const provider = typeof selection.provider === 'string' ? selection.provider.trim() : '';
  const model = typeof selection.model === 'string' ? selection.model.trim() : '';
  if (provider === '' || model === '') return '';
  return provider + '/' + model;
}

/** 强度身份字符串：'' = 没点名 */
function effortKey(selection) {
  return typeof selection?.reasoningEffort === 'string' ? selection.reasoningEffort.trim() : '';
}

/** 两个目录是不是同一个（Windows 大小写不敏感） */
function sameDir(left, right) {
  if (typeof left !== 'string' || left === '' || typeof right !== 'string' || right === '') return false;
  const a = path.resolve(left);
  const b = path.resolve(right);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

export function createDshRunner({
  baseUrl = 'http://127.0.0.1:3080',
  tokenFile = '/run/dsh-web.token',
  workspace,
  agentPreset,
  now = Date.now,
  // 权限未生效时的 reason 只进日志，不进对端可见的数据
  log = () => {},
  // 测试注入点：真机一律用全局 fetch（本文件不依赖其它网络栈）
  fetchImpl = fetch,
} = {}) {
  let cookie = null;
  const base = String(baseUrl).replace(/\/$/, '');

  /**
   * 空答复的宽限窗：会话 running 翻成 false 的那一刻，最后一条助手消息可能还差一次
   * 投影写入才出现在 turnOutline 里（写序抖动）。所以「停下 + 没正文」先当一个**观察**，
   * 窗口内继续回 running 让调用方接着轮询，窗口过了才是真的「跑完没答案」。
   * 450ms = 3 × ANSWER_POLL_INTERVAL_MS（服务端 150ms 的轮询节奏）：足够吸掉一次写序抖动，
   * 又不至于把一次真的空答复拖成超时。
   */
  const EMPTY_REPLY_GRACE_MS = 450;
  /** sessionId → 第一次看到「已停下但正文为空」的时刻；真答复或重新提问都会清掉它 */
  const emptyReplySince = new Map();

  function readToken() {
    try {
      const value = fs.readFileSync(tokenFile, 'utf8').trim();
      return value || null;
    } catch {
      return null;
    }
  }

  async function mintCookie() {
    const token = readToken();
    if (!token) throw new Error(`no DSH session token in ${tokenFile}`);
    const res = await fetchImpl(`${base}/?token=${encodeURIComponent(token)}`, {
      redirect: 'manual',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const setCookie = res.headers.getSetCookie?.() ?? [];
    const raw = setCookie[0] || res.headers.get('set-cookie') || '';
    const value = raw.split(';')[0];
    if (!value) throw new Error(`token exchange returned no cookie (HTTP ${res.status})`);
    cookie = value;
    return cookie;
  }

  async function rpc(method, args) {
    if (!cookie) await mintCookie();
    const body = JSON.stringify({
      type: 'client-request',
      rpcId: `lan-peers-${now()}-${Math.random().toString(36).slice(2, 8)}`,
      method,
      payload: { args },
    });
    const send = async () => {
      const res = await fetchImpl(`${base}/api/${method}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (res.status === 401) {
        cookie = null;
        await mintCookie();
        return fetchImpl(`${base}/api/${method}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookie },
          body,
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
      }
      return res;
    };
    const res = await send();
    const json = await res.json();
    if (!res.ok || json?.result?.ok === false) {
      const err = json?.result?.error;
      throw new Error(`DSH ${method} failed: ${err?.code || res.status} ${err?.message || ''}`.trim());
    }
    return json.result.value;
  }

  /**
   * 答复契约：poll 读回来的是本会话**最后一条助手消息的正文**（turnOutline 的
   * last.response，原样回传），而对端模型并不知道这件事 —— 它很容易用一句
   * 「好的，我这就去做」收尾，那句话于是成了答复（甚至是空答复）。所以每一轮都把
   * 契约作为**第二个文本块**附在提问后面：提问正文一个字都不改（对端原文照收），
   * 契约在问句之后，离生成最近。
   */
  const ANSWER_CONTRACT = [
    '【对端提问 · 答复契约】你最后一条消息的正文会原样返回给提问方，作为这次提问的答复。',
    '结果、结论、改动清单都写在这条消息里，不要以提问或「我这就去做」收尾。',
    '如果需要中途澄清，也请在这条消息里给出你已完成的判断与当前可用结论。',
  ].join('\n');

  /** 往一个已有会话里发一轮（新建与续聊共用；续聊失败时调用方回退新建） */
  async function promptSession(sessionId, prompt) {
    // 重新提问 = 新的等待起点：清掉这个会话上残留的空答复计时，新的一轮自己重新计时
    emptyReplySince.delete(sessionId);
    await rpc('session/prompt', {
      request: {
        requestId: `lan-peers-${now()}-${Math.random().toString(36).slice(2, 10)}`,
        sessionId,
        mode: 'queue',
        clientTimeZone: 'Asia/Shanghai',
        content: [
          { type: 'text', text: String(prompt) },
          { type: 'text', text: ANSWER_CONTRACT },
        ],
      },
    });
  }

  /**
   * DSH 里 cwd 进 session header、权限是 permissions 投影，两者都由会话自己持有；
   * 这里只读 session/list 做**核对**，据此如实回报，不猜。
   * @returns {{workingDirectory:string, permission:string, model:string, reasoningEffort:string}|null} null = 读不到
   */
  async function sessionState(sessionId) {
    try {
      const listed = await rpc('session/list', { _request: {} });
      const item = (listed?.items || []).find((entry) => entry?.sessionId === sessionId);
      if (!item) return null;
      const values = item.projections?.values ?? {};
      // 两个投影行都是 { ver, seq, val }，真值在 .val 里（见 runner-ctx 的 unwrapProjection）
      const cwd = unwrapProjection(values.workingDirectory);
      // 模型投影真机是 { lastUsed, next }：next = 会话当前钉住的模型（selectModel 写它，
      // lastUsed = 上一轮真跑的那个）。复用前要核对的是 next —— 它是「下一轮会用什么」。
      const selection = unwrapProjection(values.modelSelection) ?? {};
      return {
        workingDirectory: typeof cwd === 'string' ? cwd : '',
        permission: permissionOf(values.permissions),
        model: modelKey(selection?.next),
        reasoningEffort: effortKey(selection?.next),
      };
    } catch {
      return null;
    }
  }

  /**
   * 0.15.0-α（决定 P1）：把一个会话的模型改成本次点名的那一个，并**如实回报**选中的值。
   * 探针实测（npx 0.2.2-rc.1，2026-12）：selectModel 自己会 resume 冷会话（内部
   * resolveAgent → resolve），调用方**不需要**先 resume；成功即写进会话投影
   * modelSelection.next，重启进程后仍在（会话级持久）。
   * @returns {{selected:object|null}} selected = RPC 回的 normalized selection（读不到则 null）
   */
  async function selectModel(sessionId, wanted) {
    const request = {
      sessionId,
      provider: wanted.provider,
      model: wanted.model,
      ...(wanted.reasoningEffort === undefined ? {} : { reasoningEffort: wanted.reasoningEffort }),
    };
    const value = await rpc('session/selectModel', { request });
    const selected = value?.selected;
    return {
      selected: selected !== null && typeof selected === 'object'
        ? {
          provider: String(selected.provider ?? ''),
          model: String(selected.model ?? ''),
          ...(typeof selected.reasoningEffort === 'string' && selected.reasoningEffort !== ''
            ? { reasoningEffort: selected.reasoningEffort }
            : {}),
        }
        : null,
    };
  }

  /**
   * 权限：session/create 没有权限字段（request 只有 cwd / workspaceId / agentPreset），
   * 会话级权限是会话事件 permission/preset + sandbox/mode + approval/policy 折叠出的投影。
   * 本 runner 只有 RPC，而写这条事件的只有 /permission 命令（会往对端会话里插一条命令
   * 运行记录）与 host 侧 permissionPresets.set（不是 Remote，RPC 到不了），
   * 所以**如实降级**：读回会话真实生效的权限值，honored 只在实际生效值等于请求值时为 true。
   */
  async function permissionReport(sessionId, requested) {
    if (requested === '') return {};
    const state = await sessionState(sessionId);
    const applied = state?.permission ?? '';
    const honored = applied !== '' && applied === requested;
    const reason = applied === ''
      ? 'session-permission-unreadable'
      : honored ? 'matched-effective' : 'session-permission-unsupported';
    log('permission requested=' + requested + ' applied=' + (applied || 'unknown') + ' honored=' + honored + ' reason=' + reason);
    return { appliedPermission: applied, permissionHonored: honored };
  }

  /**
   * session/list 只回摘要行（真机 itemKeys 里**没有 turnOutline**：`sessionId|updatedAt|
   * agentAvailable|formatStatus|running|blank|cwd|projections`），投影真值在另一支 RPC 上：
   *   `session/projections` / `@Remote('projections') projections(request:{sessionId}, signal)`
   *   → `null | { asOfSeq, values }`，其中 `values.turnOutline` 就是 {ver,seq,val:{turns}}。
   * null / RPC 失败一律当「还没读到」：不崩，也绝不凭它猜一个 done。
   * @returns {Array} 轮次数组；读不到一律 []
   */
  async function projectionTurns(sessionId) {
    let exact;
    try {
      exact = await rpc('session/projections', { request: { sessionId } });
    } catch {
      log('poll projections failed session=' + String(sessionId ?? '').slice(-8));
      return [];
    }
    return turnOutlineTurns(exact?.values?.turnOutline);
  }

  return {
    /**
     * 契约 §1：给了 sessionId 就在既有会话上继续，没给则新建。
     * 契约 §2：点名 workspace/permission 时按点名的那一组执行；都不点名时形状与行为逐字不变。
     *
     * 返回 { sessionId, reused } —— reused 为 false 表示「该会话已失效，回退新建」，
     * 调用方据此把本地记录的连续会话 id 换掉（私聊门面写回 dm 存储）。
     * 点名权限时再多 two keys：appliedPermission（真实生效值，读不到则 ''）与 permissionHonored。
     */
    async ask(prompt, options = {}) {
      const statedWorkspace = resolveWorkspace(options?.workspace);
      const statedPermission = resolvePermission(options?.permission);
      const statedPreset = resolvePreset(options?.preset);
      const statedModel = resolveModel(options?.model);
      const wanted = typeof options?.sessionId === 'string' ? options.sessionId.trim() : '';

      // 复用前必须核对旧会话的两件事，核对不了就不假装续聊：
      //   1. cwd —— 点名为工作区时；
      //   2. 权限档 —— 权限不是 session/create 的字段（见上面 permissionReport 的注释），
      //     它折在会话事件里，所以「按这一档复用」必须先读回**会话真实的**那一档。
      //      读不到也算不可复用：跨档复用就是跨权限复用，宁可新建。
      // 决定 D1：agentPreset 只在 session/create 生效，续聊改不了它 —— 点名 preset 必须新建。
      let reuseAllowed = wanted !== '' && statedPreset === '';
      // 空串 = 没点名权限（resolvePermission 的既有口径），此时不做档位比对
      const permissionStated = statedPermission !== '' && statedPermission !== undefined;
      if (reuseAllowed && (statedWorkspace !== undefined || permissionStated || statedModel !== null)) {
        const state = await sessionState(wanted);
        reuseAllowed = Boolean(state)
          && (statedWorkspace === undefined || sameDir(state.workingDirectory, statedWorkspace))
          && (!permissionStated || state.permission === statedPermission)
          // 决定 P1「不允许改挂」：模型是会话级持久的，续聊改不了它 —— 点名了模型却
          // 发现会话钉的是别的模型（或读不到），就不复用，交给下面新建。
          && (statedModel === null || (state.model === modelKey(statedModel)
            && state.reasoningEffort === effortKey(statedModel)));
      }

      if (reuseAllowed) {
        try {
          await promptSession(wanted, prompt);
          return {
            sessionId: wanted,
            reused: true,
            ...(await permissionReport(wanted, statedPermission)),
            // 复用这一条时模型已经核对过全等：如实回报「这一问用的就是点名的那个模型」
            ...(statedModel === null ? {} : {
              model: modelKey(statedModel),
              ...(effortKey(statedModel) === '' ? {} : { reasoningEffort: effortKey(statedModel) }),
              modelSource: 'request',
            }),
          };
        } catch {
          // 会话被删/过期/不属于本机：不猜原因，一律回退新建（契约要求的行为）
        }
      }
      // 点名的 preset 优先于构造时那一个；都没点名时这个键也不加（与以前一字不差）。
      const createPreset = statedPreset !== '' ? statedPreset : agentPreset;
      const created = await rpc('session/create', {
        // 不给 workspace 时 cwd 仍是 config.workspace —— 与以前一字不差
        request: { cwd: statedWorkspace ?? workspace, ...(createPreset ? { agentPreset: createPreset } : {}) },
      });
      const sessionId = created.sessionId;
      // 决定 P1：模型必须在**发问之前**落到会话上（探针实测：先 selectModel 再 prompt，
      // 这一轮的 modelSelection.lastUsed 就是它）。失败即整问失败 —— 绝不带着默认模型
      // 跑一轮却回告「模型已生效」，那正是「请求的模型悄悄没生效」。
      let modelReport = {};
      if (statedModel !== null) {
        const applied = await selectModel(sessionId, statedModel);
        const appliedModel = modelKey(applied.selected);
        modelReport = {
          // 如实回报 RPC 归一后的那一组；RPC 没回值就回我们点名的（空串 = 读不到）
          model: appliedModel === '' ? modelKey(statedModel) : appliedModel,
          ...(effortKey(applied.selected) === '' && effortKey(statedModel) === ''
            ? {}
            : { reasoningEffort: effortKey(applied.selected) || effortKey(statedModel) }),
          modelSource: 'request',
          // 勾选的是「RPC 说它装的就是我们要的」这件事，不是「我们发了请求」
          modelHonored: appliedModel === '' || appliedModel === modelKey(statedModel),
        };
        log('model requested=' + modelKey(statedModel)
          + (effortKey(statedModel) === '' ? '' : '/' + effortKey(statedModel))
          + ' applied=' + (appliedModel || 'unknown')
          + ' honored=' + modelReport.modelHonored);
      }
      await promptSession(sessionId, prompt);
      // 决定 D3：点名的这一问多回两个键（实际用的 preset + 来源）——
      // 注意本 runner 只能**如实说我们点名要的那个**：session/create 没有回执字段，
      // 读不回来「它真的用了哪个档」，所以 presetSource 只在点名时为 'request'。
      const presetReport = statedPreset === '' ? {} : { preset: createPreset, presetSource: 'request' };
      return {
        sessionId,
        reused: false,
        ...(await permissionReport(sessionId, statedPermission)),
        ...presetReport,
        ...modelReport,
      };
    },

    async poll(sessionId) {
      const listed = await rpc('session/list', { _request: {} });
      const item = (listed?.items || []).find((entry) => entry.sessionId === sessionId);
      if (!item) return { status: 'error', error: 'session-not-found' };
      // 节流闸门：跑着的这一轮一次投影追问都不发；只有「已停下 + 列表里读不到轮次」才追问
      if (item.running) return { status: 'running' };
      let outline = turnOutlineTurns(item.projections?.values?.turnOutline);
      if (outline.length === 0) outline = await projectionTurns(sessionId);
      const last = outline[outline.length - 1];
      if (!last) return { status: 'running' };
      const reply = typeof last.response === 'string' ? last.response : '';
      if (reply.trim() !== '') {
        // 真答复到了：清掉宽限记录，否则同一会话的下一次提问会继承旧计时
        emptyReplySince.delete(sessionId);
        return { status: 'done', reply };
      }
      // 会话停下、正文为空：先给一个宽限窗（见 EMPTY_REPLY_GRACE_MS），窗内仍算 running。
      // 窗外仍为空才是「跑完了没答案」——显式失败，调用方才能把它和「还在跑」分开。
      const seenAt = emptyReplySince.get(sessionId);
      const observedAt = typeof seenAt === 'number' ? seenAt : now();
      if (typeof seenAt !== 'number') emptyReplySince.set(sessionId, observedAt);
      if (now() - observedAt < EMPTY_REPLY_GRACE_MS) return { status: 'running' };
      return { status: 'error', error: 'empty-reply', sessionId };
    },
  };
}
