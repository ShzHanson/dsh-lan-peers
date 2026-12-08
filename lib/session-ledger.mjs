/**
 * dsh-lan-peers · 会话台账（0.15.0-α P2a）
 * ========================================
 * <stateDir>/session-ledger.json —— 把「哪个 DSH 会话可以被谁续聊」落到盘上。
 * 内存里的 sessions 表进程一关就没了：重启后 findReusableSession 查不到任何东西，
 * 每一问都变成新建会话 —— 续聊断了，而且**没有任何人报错**。这个文件就是把那条链接上。
 *
 * 三条铁律：
 *   1. triple **原样存**：workspace 是归一化路径、permission 是**请求档**、model 是**请求值**。
 *      绝不从记录上的 model / appliedPermission（这两条是**生效值**）反推 triple ——
 *      反推会把「请求 A 模型、实际跑 B 模型」那条会话认成 A 的，等于把 model-mismatch
 *      判定悄悄改掉（后果正是：点名换个模型，却续上了旧模型那条会话）。
 *   2. 绝不存正文：没有 prompt，没有 reply。这里只有身份与时间戳。
 *   3. triple.workspace 是本机绝对路径 —— **只许留在本机文件里**：本模块的读侧
 *      （findReusable / listForPeer，以及 save/touch 的返回值）永不交回 workspace，
 *      调用方拿不到，就没有「顺手打进日志 / 塞进响应」的地方。
 *
 * 文件是 0600 原子写（tmp + rename + chmod，失败 unlink tmp，与 lib/dispatch-prefs.mjs 同一套）；
 * 坏 JSON / ENOENT / 半截文件一律回空，绝不抛 —— 一个坏台账不能让派单起不来。
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { permissionRank } from './dispatch-prefs.mjs';
import {
  normalizeEffortKey,
  normalizeModelKey,
  normalizeWorkspaceKey,
  sameSessionTriple,
  sessionTripleKey,
} from './session-reuse.mjs';
import { SESSION_REUSE_MS_MAX } from './session-reuse-prefs.mjs';

export const SESSION_LEDGER_FILE = 'session-ledger.json';
/** 条数上限：与内存账本的 MAX_SESSIONS 同一把尺子（host/server.mjs） */
export const SESSION_LEDGER_MAX_RECORDS = 500;
/** 定时清理间隔（与 dispatchPending 的 30s 同一量级） */
export const SESSION_LEDGER_PRUNE_MS = 30_000;
/**
 * 落盘/回读失败时的稳定错误词。调用方（createAskSession）**不因此让这一问失败** ——
 * 会话已经建好了，台账只是续聊的增益；记一行日志即可。
 */
export const SESSION_LEDGER_STORE_FAILED = 'ledger-store-failed';

/** 0600 原子写（与 state.json / dispatch-prefs.json 同一套：目录 0700，文件 0600） */
function writeJson0600(file, value) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    /* 目录权限尽力而为，不阻塞主流程 */
  }
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}
`, { mode: 0o600 });
    try {
      fs.chmodSync(tmp, 0o600);
    } catch {
      /* ignore */
    }
    fs.renameSync(tmp, file);
  } catch (error) {
    // 半途失败别留垃圾：失败路径同样会出现在「目录被顶成文件」的真机现场里。
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* 没写成过就没有垃圾 */
    }
    throw error;
  }
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    /* ignore */
  }
}

function readJsonFile(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    // ENOENT 与「读不了」（权限/目录被顶成文件）同一个答复：空台账。绝不抛。
    return null;
  }
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * 一条台账记录的收敛。**只做类型收敛**：triple 四段原样搬运，一个键都不推。
 * 缺 runnerSessionId / triple / peerId 的记录直接不算记录（返回 null）。
 */
function normalizeEntry(input) {
  const row = input !== null && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const runnerSessionId = typeof row.runnerSessionId === 'string' ? row.runnerSessionId.trim() : '';
  if (runnerSessionId === '') return null;
  const triple = row.triple !== null && typeof row.triple === 'object' && !Array.isArray(row.triple)
    ? row.triple
    : null;
  if (triple === null) return null;
  const peerId = String(triple.peerId ?? '');
  if (peerId === '') return null;
  const lastUsedAt = Number(row.lastUsedAt);
  return {
    runnerSessionId,
    triple: {
      peerId,
      workspace: String(triple.workspace ?? ''),
      permission: String(triple.permission ?? ''),
      model: String(triple.model ?? ''),
      reasoningEffort: String(triple.reasoningEffort ?? ''),
    },
    lastUsedAt: Number.isFinite(lastUsedAt) ? lastUsedAt : 0,
    workspaceId: String(row.workspaceId ?? ''),
    workspaceName: String(row.workspaceName ?? ''),
    preset: String(row.preset ?? ''),
    // 生效值（runner 回报的），与 triple.model（请求值）分开存，两者永不互推
    model: String(row.model ?? ''),
  };
}

/** 读侧对外形状：只有这两个键（sessionId = 真正的续聊手柄 runnerSessionId） */
function publicRow(row) {
  return { sessionId: row.runnerSessionId, lastActivityAt: row.lastUsedAt };
}

export class SessionLedger {
  #stateDir;
  #now;
  #maxRecords;
  #timer = null;

  /**
   * @param {object} options
   *   stateDir   —— 状态目录（必填）
   *   now        —— 取时函数（测试注入假时钟）
   *   maxRecords —— 条数上限（缺省与内存账本一致）
   */
  constructor({ stateDir, now = Date.now, maxRecords = SESSION_LEDGER_MAX_RECORDS } = {}) {
    const dir = String(stateDir ?? '').trim();
    if (dir === '') throw new TypeError('SessionLedger needs stateDir');
    this.#stateDir = path.resolve(dir);
    this.#now = typeof now === 'function' ? now : Date.now;
    const cap = Math.floor(Number(maxRecords));
    this.#maxRecords = Number.isFinite(cap) && cap > 0 ? cap : SESSION_LEDGER_MAX_RECORDS;
  }

  get stateDir() {
    return this.#stateDir;
  }

  /** 台账文件绝对路径（测试与排障用；**不进日志、不进响应**） */
  get file() {
    return path.join(this.#stateDir, SESSION_LEDGER_FILE);
  }

  /**
   * 落一条（同一五元覆盖旧条，不追加）：创建会话时写，settle() 用 touch 刷锚点。
   * 写后**回读校验**（dispatch-prefs 的先例）：读不回来的记录不许假装在台账里 ——
   * 否则就是「重启后能续聊」这句谎。
   * @returns {{sessionId:string, lastActivityAt:number}} 读侧形状（不含 workspace）
   */
  save(input = {}) {
    const row = normalizeEntry(input);
    if (row === null) throw new Error(SESSION_LEDGER_STORE_FAILED);
    const key = sessionTripleKey(row.triple);
    let next;
    try {
      const rows = this.#load();
      next = rows.filter((item) => sessionTripleKey(item.triple) !== key);
      next.push(row);
      // 保留规则（条数上限 ∪ 30 天）在写回时也生效，但**刚写进来的这条例外**：
      // 它是调用方刚刚创建的会话，被保留规则当场判死会让 save 回一个「写失败」的假象。
      this.#store(this.#trim(next, key));
    } catch {
      throw new Error(SESSION_LEDGER_STORE_FAILED);
    }
    const landed = this.#load().find((item) => sessionTripleKey(item.triple) === key);
    if (!landed || landed.runnerSessionId !== row.runnerSessionId) {
      throw new Error(SESSION_LEDGER_STORE_FAILED);
    }
    return publicRow(landed);
  }

  /**
   * 刷新一条的 lastUsedAt（滑动的复用窗口锚点只在 settle() 里刷新 —— 幂等重放不算「用过」）。
   * **不抛错**：结算路径不该因为台账写不进去而失败。台账里没有这一条时返回 false（不凭空造）。
   * @returns {boolean} 时间戳确实落到盘上了
   */
  touch(triple, at) {
    const stamp = Number(at);
    if (!Number.isFinite(stamp)) return false;
    const key = sessionTripleKey(triple ?? {});
    try {
      const rows = this.#load();
      const found = rows.find((item) => sessionTripleKey(item.triple) === key);
      if (!found) return false;
      found.lastUsedAt = stamp;
      this.#store(this.#trim(rows));
      const landed = this.#load().find((item) => sessionTripleKey(item.triple) === key);
      return landed !== undefined && landed.lastUsedAt === stamp;
    } catch {
      return false;
    }
  }

  /**
   * 找可复用会话：**五元全等**（模型/强度也在里面 —— 不许改挂），且它真有一个 runner 会话 id。
   * 发送方点了锚点时优先用锚点那条（锚点不是免检通行证，仍要五元全等），否则取最近用过的。
   * @returns {{sessionId:string, lastActivityAt:number}|null} 读侧形状（不含 workspace）
   */
  findReusable(triple, anchor = '') {
    const wanted = typeof anchor === 'string' ? anchor : '';
    let best = null;
    let anchored = null;
    for (const row of this.#load()) {
      if (!sameSessionTriple(row.triple, triple)) continue;
      const candidate = publicRow(row);
      if (best === null || candidate.lastActivityAt > best.lastActivityAt) best = candidate;
      if (wanted !== '' && candidate.sessionId === wanted
        && (anchored === null || candidate.lastActivityAt > anchored.lastActivityAt)) {
        anchored = candidate;
      }
    }
    return anchored ?? best;
  }

  /**
   * 同一条「核心三元」（对端 + 归一化工作区 + 请求档）但模型/强度不同的那条会话。
   * 决策函数拿到它会给出 action=new / reason=model-mismatch（**不许改挂**）——
   * 重启后内存为空，这条判断也只能由台账回答，否则「换个模型」会悄悄退化成一次待批准。
   * @returns {{sessionId:string, lastActivityAt:number, model:string, reasoningEffort:string}|null}
   */
  findCoreMismatch(triple) {
    const wanted = triple !== null && typeof triple === 'object' ? triple : {};
    let best = null;
    for (const row of this.#load()) {
      if (String(row.triple.peerId ?? '') !== String(wanted.peerId ?? '')) continue;
      if (normalizeWorkspaceKey(row.triple.workspace) !== normalizeWorkspaceKey(wanted.workspace)) continue;
      if (String(row.triple.permission ?? '') !== String(wanted.permission ?? '')) continue;
      // 五元全等的那条不是「不匹配」—— 它由 findReusable 回答；这里只挑真差了模型/强度的
      if (normalizeModelKey(row.triple.model) === normalizeModelKey(wanted.model)
        && normalizeEffortKey(row.triple.reasoningEffort) === normalizeEffortKey(wanted.reasoningEffort)) continue;
      if (best === null || row.lastUsedAt > best.lastActivityAt) {
        best = {
          sessionId: row.runnerSessionId,
          lastActivityAt: row.lastUsedAt,
          model: row.triple.model,
          reasoningEffort: row.triple.reasoningEffort,
        };
      }
    }
    return best;
  }

  /**
   * 给对端看的清单：**只出 id 与时间**。
   * 过滤两道：peerId 必须就是它本人；会话的**请求档**不得高于发送方自己的上限
   * （越档会话绝不列出来 —— 清单不能变成「我这台有什么高权限会话」的探测面）。
   * 读不出档位（rank < 0）的一律不算 —— 认不出的档不当作最低档放行。
   */
  listForPeer(peerId, maxPermission) {
    const wanted = String(peerId ?? '');
    if (wanted === '') return [];
    const cap = permissionRank(maxPermission);
    if (cap < 0) return [];
    return this.#load()
      .filter((row) => String(row.triple.peerId ?? '') === wanted)
      .filter((row) => {
        const rank = permissionRank(row.triple.permission);
        return rank >= 0 && rank <= cap;
      })
      .sort((left, right) => right.lastUsedAt - left.lastUsedAt)
      .map((row) => publicRow(row));
  }

  /** 定时清理：条数上限 ∪ lastUsedAt 超出 30 天（SESSION_REUSE_MS_MAX）。@returns {number} 留下几条 */
  prune() {
    let kept = 0;
    try {
      const rows = this.#load();
      const survivors = this.#trim(rows);
      kept = survivors.length;
      if (survivors.length !== rows.length) this.#store(survivors);
    } catch {
      /* 清理失败不影响服务 */
    }
    return kept;
  }

  /** 起定时器（unref：不吊住进程）—— listen() 里调用 */
  start(intervalMs = SESSION_LEDGER_PRUNE_MS) {
    if (this.#timer !== null) return;
    this.#timer = setInterval(() => {
      this.prune();
    }, Math.max(1000, Math.floor(Number(intervalMs) || SESSION_LEDGER_PRUNE_MS)));
    this.#timer.unref?.();
  }

  /** close() 里显式清掉（热重载不留定时器） */
  close() {
    if (this.#timer !== null) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
  }

  /** 保留规则：条数上限 ∪ lastUsedAt 超出 SESSION_REUSE_MS_MAX。keepKey 那条永远留下（刚写进去的） */
  #trim(rows, keepKey = '') {
    const keyOf = (row) => sessionTripleKey(row.triple);
    const keep = keepKey === '' ? null : rows.find((row) => keyOf(row) === keepKey) ?? null;
    const nowMs = Number(this.#now());
    const cutoff = Number.isFinite(nowMs) ? nowMs - SESSION_REUSE_MS_MAX : NaN;
    const alive = rows.filter((row) => {
      if (keep !== null && keyOf(row) === keepKey) return true;
      return !(Number.isFinite(cutoff) && row.lastUsedAt < cutoff);
    });
    if (alive.length <= this.#maxRecords) return alive;
    // 超上限：留最近用过的（与内存账本的淘汰口径一致）
    const rest = keep === null ? alive : alive.filter((row) => keyOf(row) !== keepKey);
    const budget = keep === null ? this.#maxRecords : this.#maxRecords - 1;
    const newest = [...rest]
      .sort((left, right) => right.lastUsedAt - left.lastUsedAt)
      .slice(0, Math.max(0, budget));
    return keep === null ? newest : [keep, ...newest];
  }

  #load() {
    const raw = readJsonFile(this.file);
    const rows = Array.isArray(raw?.sessions) ? raw.sessions : [];
    return rows.map(normalizeEntry).filter(Boolean);
  }

  #store(rows) {
    writeJson0600(this.file, { version: 1, sessions: rows });
  }
}
