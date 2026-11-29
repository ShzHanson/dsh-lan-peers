// dsh-lan-peers · peer calls, client half.
//
// The signature covers the *plaintext* JSON body (so the host can verify after
// decrypting), while the wire carries only AES-256-GCM ciphertext. Replay and
// clock checks still ride on the ts/nonce inside the canonical string.
//
// Three call shapes live here, in increasing order of patience:
//   callPeer         one signed + encrypted request/response
//                    (GET/HEAD carry no body at all — undici rejects
//                    `fetch(url, {method:'GET', body})` with "Request with GET/HEAD
//                    method cannot have body"; only POST/PUT send ciphertext)
//   awaitPeerAnswer  wait for a session's final state: SSE when the peer
//                    advertises "stream", otherwise /v1/answer (v0.4.0 long-poll,
//                    or the exact 0.3.1 1.5s cadence against an old peer)
//   pairPeer         one-time pairing: ECDH two-round when both sides can, plaintext
//                    legacy otherwise
import os from 'node:os';
import { createHash, randomBytes } from 'node:crypto';
import { ENC_VERSION, ENC_VERSION_SESSION, decryptJson, encryptBytes } from '../lib/wire-crypto.mjs';
import {
  SESSION_HELLO_PATH,
  SESSION_ID_HEADER,
  SESSION_SEQ_HEADER,
  SESSION_TTL_MS,
  deriveSessionKeys,
  generateEphemeral,
  requestAad,
  responseAad,
  sessionOpen,
  sessionSeal,
  sharedSecret,
} from '../lib/session-keys.mjs';
import { authHeaders, newSecret } from './protocol.mjs';
import { readPeerEvents } from './sse.mjs';
import { freshAddressFor, logDiscoveryLine, shortPeerId } from '../lib/discovery.mjs';

export const DEFAULT_ANSWER_WAIT_MS = 25_000;
export const MAX_ANSWER_WAIT_MS = 25_000;
/** 0.3.1 cadence: how long to sleep between polls when the peer cannot hold. */
export const LEGACY_POLL_MS = 1_500;
/** A peer that answers `running` faster than this did not hold the request. */
const FAST_ANSWER_MS = 500;
/**
 * SSE 阶段只准花掉预算的一小块，必须给长轮询留出保底时间。
 * 2026-11-09 实测：7/7 次 ask 都把整个预算花在 /v1/events 上，流一断就正好到期，
 * `while (Date.now() < deadline)` 一次都不执行，答案明明可取却没人再去问一次。
 * 保留时长 = 一次满额 hold（MAX_ANSWER_WAIT_MS 25s）再加 5s 余量。
 */
export const STREAM_RESERVE_MS = 30_000;
/** SSE 自身也设上限：再长也只是白等，答案早已可由 /v1/answer 取回。 */
export const STREAM_CAP_MS = 300_000;
/** 预算 <= 2×保留时长时流拿不到有意义的窗口，直接轮询（见下方 streamBudget 判断）。 */
/** 可重试失败的指数退避：500ms 起，封顶 4s。 */
const POLL_BACKOFF_BASE_MS = 500;
const POLL_BACKOFF_CAP_MS = 4_000;
/** 4xx 里仍然可重试的：408 超时说话不算话，429 就是让你退避重试。 */
const RETRYABLE_4XX = new Set([408, 429]);
/**
 * 「对端现在就不在」这一类：重试不会变好，只会把 1s 的报错拖成 5~15 分钟的假死，
 * 用户看到的就是「lan_peer 卡住了」。连续这么多次就收手：第一次吸收毛刺
 * （对端刚重启、一次丢包），第二次还拒就连共识都算不上——它就是不在了。
 */
const DEAD_PEER_STREAK = 2;
const OFFLINE_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'EPIPE',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENETDOWN',
  'EADDRNOTAVAIL',
]);

/**
 * 传输层分类：返回让这次失败「确定性」的那个 errno，没有就返回 null（= 值得重试）。
 * 只被 callPeer 抛出的错误调用；带 status 的已经是 HTTP 层，交给 fatal 分支。
 */
function offlineCodeOf(error) {
  if (Number(error?.status)) return null;
  const codes = [];
  for (let e = error, hop = 0; e && hop < 4; e = e.cause, hop += 1) {
    if (e.code) codes.push(String(e.code));
    // happy-eyeballs 失败时 cause 是 AggregateError，每个地址一个 code
    if (Array.isArray(e.errors)) for (const inner of e.errors.slice(0, 4)) if (inner?.code) codes.push(String(inner.code));
  }
  return (
    codes.find(
      (code) => OFFLINE_CODES.has(code) || /^(ERR_TLS_|CERT_|UNABLE_TO_|ERR_SSL_|EPROTO)/.test(code),
    ) ?? null
  );
}
const PROBE_TTL_MS = 30_000;
const probeCache = new Map();

const message = (error) => String(error?.message ?? error);

function sleep(ms, signal) {
  if (!(ms > 0)) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      try { signal?.removeEventListener?.('abort', done); } catch {}
      resolve();
    }
    try { signal?.addEventListener?.('abort', done, { once: true }); } catch {}
  });
}

// ---------------------------------------------------------------------------
// 会话传输（0.14.0-α · 前向保密）：把 lib/session-keys.mjs 的会话机接进真正的调用路径
// ---------------------------------------------------------------------------
//
// 静态密钥只证明「谁」，不证明「哪一次」：拿到 peers.json 的人能解开此前录下的全部流量。
// 这里在**已认证的静态信道**上换出一次性会话密钥（SSH 的做法）：第一条请求先握手，
// 之后的请求体用 c2s 封、头带 x-peer-enc: v2 + X-Peer-Session + X-Peer-Seq，响应按 s2c 解。
// 握手自己走 v1 信封（签名 + encryptBytes），**不递归进 callPeer**。
//
// 回落决策表（逐条实现，不许合并；日志形状只有 404 / crypto / http-<code> 三种）：
//   hello 404                  → 该对端**永久** v1，只记一行 fallback，之后不再握手
//   hello crypto / 网络 / 5xx  → 只这一次 v1，每次发生各记一行 fallback（会话模式保留）
//   v2 请求 410 session-expired → 丢会话、重握手**一次**、原请求重试**一次**；
//                                 第二次 410 → 本次 v1 + 一行 fallback（不再重握手）
//   v2 请求 409 session-seq / 403 session-mismatch → 不重试，原样抛给调用方
//
// 状态按 (baseUrl | senderId | sha256(secret) 前 16 位) 分表：secret 换了就是另一个对端身份，
// 旧会话绝不复用。表里只有会话钥匙，不存 secret 本身，日志里也不出现任何密钥材料。

const SESSION_MANAGER_LIMIT = 64;
const SESSION_NONCE_BYTES = 32;
const SESSION_EPH_BYTES = 32;

/** 生产日志汇：与 host/server.mjs 的 [session] 行同形（stderr，不打印任何密钥材料）。 */
const stderrSessionLog = (line) => {
  try { process.stderr.write(String(line) + '\n'); } catch { /* 日志不该影响调用 */ }
};
let sessionLogSink = stderrSessionLog;
let sessionManagerFactory = null;
const sessionManagers = new Map();

/**
 * 把 [session] 行接到调用方的日志汇上（null 还原成 stderr）。
 * 生产入口：host/server.mjs 启动时接成 config.logger，否则这些行只落在 stderr，
 * 插件日志里看不到 —— 「功能在跑但没有痕迹」比报错更难排查。
 */
export function setSessionLogSink(sink) {
  sessionLogSink = typeof sink === 'function' ? sink : stderrSessionLog;
}

/** 测试专用别名（历史名字，语义与 setSessionLogSink 相同）。 */
export function setSessionLogForTests(sink) {
  setSessionLogSink(sink);
}

/** 测试专用：注入假的会话管理器工厂（null 还原成生产实现）。工厂返回 null 即强制 v1。 */
export function setSessionManagerForTests(factory) {
  sessionManagerFactory = typeof factory === 'function' ? factory : null;
}

/** 测试专用：清空按对端缓存的会话状态（用例之间不互相继承）。 */
export function resetSessionManagers() {
  sessionManagers.clear();
}

function sessionManagerKey({ baseUrl, senderId, secret }) {
  const base = String(baseUrl ?? '').replace(/\/+$/, '');
  // secret 只以摘要形式进键：Map 的键不该成为第二份密钥副本
  const digest = createHash('sha256').update(String(secret ?? ''), 'utf8').digest('hex').slice(0, 16);
  return base + '\n' + String(senderId ?? '') + '\n' + digest;
}

function createSessionManagerState({ senderId, log }) {
  const peerTag = String(senderId ?? '').slice(0, 8);
  // 每条记录可以带自己的 logger（host/server.mjs 传 config.logger），没带才用全局汇。
  const state = { log: typeof log === 'function' ? log : null };
  const emit = (line) => {
    const sink = typeof state.log === 'function' ? state.log : sessionLogSink;
    if (typeof sink === 'function') sink(line);
  };
  let mode = 'session';
  let session = null;
  let handshakes = 0;
  let fallbacks = 0;
  let retryAt = 0;
  return {
    peerTag,
    /** 调用方（host/server.mjs）可以把插件 logger 挂上来；null 时回落全局汇 */
    get log() { return state.log; },
    set log(fn) { state.log = typeof fn === 'function' ? fn : null; },
    mode: () => mode,
    session: () => session,
    stats: () => ({ mode, sid: session?.sid ?? null, nextSeq: session?.nextSeq ?? 0, handshakes, fallbacks }),
    /** 握手成功：会话钥匙只活在这条记录里，临时私钥已在 sendSessionHello 内丢弃 */
    remember({ sid, c2s, s2c }) {
      session = { sid: String(sid), c2s, s2c, nextSeq: 0, lastSeqS2C: 0 };
      handshakes += 1;
      emit('[session] established peer=' + peerTag + ' sid=' + String(sid).slice(0, 8)
        + ' ttl=' + Math.round(SESSION_TTL_MS / 1000) + 's');
    },
    forget() { session = null; },
    /** 404：这个对端不认识握手，永久 v1 —— 只抱怨一次 */
    pinStatic(reason) {
      if (mode === 'static') return;
      mode = 'static';
      session = null;
      fallbacks += 1;
      emit('[session] fallback peer=' + peerTag + ' reason=' + reason);
    },
    /** 记录一次回落（不改变模式） */
    countFallback(reason) {
      fallbacks += 1;
      emit('[session] fallback peer=' + peerTag + ' reason=' + reason);
    },
    /**
     * 暂时性失败（网络 / 5xx / 429）：进入冷却，冷却期内不再探测 —— 但**不**永久放弃，
     * 因为对端可能只是那一刻忙。
     */
    cooldown(reason, ms) {
      session = null;
      retryAt = Date.now() + Math.max(1000, Number(ms) || 0);
      fallbacks += 1;
      emit('[session] fallback peer=' + peerTag + ' reason=' + reason);
    },
    /** 冷却中：本次直接走 v1，连探测都不发 */
    cooling() { return retryAt > Date.now(); },
  };
}

function sessionManagerFor({ baseUrl, senderId, secret, log }) {
  if (sessionManagerFactory) {
    const injected = sessionManagerFactory({ baseUrl, senderId, secret }) ?? null;
    if (injected && typeof log === 'function') injected.log = log;
    return injected;
  }
  const key = sessionManagerKey({ baseUrl, senderId, secret });
  const existing = sessionManagers.get(key);
  // 调用方带了 logger 就挂上去：缓存的实例也接受覆盖（后到的调用说了算）
  if (existing) {
    if (typeof log === 'function') existing.log = log;
    return existing;
  }
  const manager = createSessionManagerState({ senderId, log });
  sessionManagers.set(key, manager);
  while (sessionManagers.size > SESSION_MANAGER_LIMIT) {
    sessionManagers.delete(sessionManagers.keys().next().value);
  }
  return manager;
}

/** 响应封信：v2 按 s2c 解（sid/seq 必须对得上），v1 按静态密钥解，错误体一律明文 */
function openSessionResponse(session, json) {
  const sid = String(json?.sid ?? '');
  const seq = Number(json?.seq);
  if (sid !== session.sid || !Number.isInteger(seq) || seq <= session.lastSeqS2C
    || typeof json?.data !== 'string') {
    const error = new Error('bad-session-response');
    error.code = 'bad-session-response';
    throw error;
  }
  const opened = JSON.parse(sessionOpen(session.s2c, seq, responseAad({ sid, seq }), json.data).toString('utf8'));
  session.lastSeqS2C = seq;
  return opened;
}

async function readWireResponse({ res, secret, session }) {
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`HTTP ${res.status}: ${text.slice(0, 120)}`);
  }
  if (session && json && json.enc === ENC_VERSION_SESSION) {
    json = openSessionResponse(session, json);
  } else if (json && json.enc === ENC_VERSION && typeof json.data === 'string') {
    json = decryptJson(secret, json.data);
  }
  if (!res.ok) {
    // 消息文案保持不变；把状态码和错误码挂在 Error 上，让调用方能区分
    // 「永久拒绝」（400 encryption-required）和「可重试」（429 / 传输故障）。
    const error = new Error(`${res.status} ${json?.error || ''}`.trim());
    error.status = res.status;
    error.code = json?.error == null ? null : String(json.error);
    throw error;
  }
  return json;
}

/**
 * 握手：x25519 临时密钥 + 32 字节 cnonce，走 **v1 静态信封**（签名覆盖明文，线上传密文）。
 * 不抛：失败归到 404 / crypto / http-<code> 三档之一，由调用方查决策表。
 */
async function sendSessionHello({ baseUrl, secret, senderId, budgetMs, signal, fetchImpl }) {
  let ephemeral;
  let cnonce;
  try {
    ephemeral = generateEphemeral();
    cnonce = randomBytes(SESSION_NONCE_BYTES);
  } catch {
    return { ok: false, reason: 'crypto' };
  }
  const { headers, plain } = authHeaders({
    secret,
    senderId,
    method: 'POST',
    apiPath: SESSION_HELLO_PATH,
    body: { eph: ephemeral.publicKey.toString('base64url'), cnonce: cnonce.toString('base64url') },
  });
  const budget = AbortSignal.timeout(Math.max(1000, Number(budgetMs) || 30_000));
  const composed = signal ? AbortSignal.any([signal, budget]) : budget;
  let res;
  try {
    res = await fetchImpl(new URL(SESSION_HELLO_PATH, baseUrl).toString(), {
      method: 'POST',
      headers: {
        ...headers,
        'Content-Type': 'application/octet-stream',
        'X-Peer-Enc': ENC_VERSION,
      },
      body: Buffer.from(encryptBytes(secret, plain), 'utf8'),
      signal: composed,
    });
  } catch {
    // 连不上 / 超时 / 明文层就崩了：没有共享串可派生。日志只允许三种形状，这归 crypto。
    return { ok: false, reason: 'crypto' };
  }
  let text;
  try {
    text = await res.text();
  } catch {
    return { ok: false, reason: 'crypto' };
  }
  if (res.status === 404) return { ok: false, reason: '404' };
  if (res.status !== 200) return { ok: false, reason: 'http-' + res.status };
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  if (json && json.enc === ENC_VERSION && typeof json.data === 'string') {
    try {
      json = decryptJson(secret, json.data);
    } catch {
      json = null;
    }
  }
  const sid = typeof json?.sid === 'string' ? json.sid : '';
  const serverEph = Buffer.from(String(json?.eph ?? ''), 'base64url');
  const snonce = Buffer.from(String(json?.snonce ?? ''), 'base64url');
  if (sid === '' || serverEph.length !== SESSION_EPH_BYTES || snonce.length !== SESSION_NONCE_BYTES) {
    return { ok: false, reason: 'crypto' };
  }
  let keys;
  try {
    // 临时私钥在这一行之后就只剩本函数栈帧：派生完就地丢弃，不进任何表
    keys = deriveSessionKeys({ shared: sharedSecret(ephemeral.privateKey, serverEph), cnonce, snonce });
  } catch {
    return { ok: false, reason: 'crypto' };
  }
  return { ok: true, sid, c2s: keys.c2s, s2c: keys.s2c };
}

/**
 * 0.8.5-α 起的一次调用；0.14.0-α 在它外面只加了一层「地址变了就再打一次」。
 *
 * 自愈口径（2026-11-29 那次 DHCP 换址）：请求以**网络类**失败（ECONNREFUSED/ENETUNREACH…
 * 由 offlineCodeOf 认定，带 status 的不算）时，问一次地址自发现目录「这位伙伴现在在哪儿」；
 * 有更新的地址就**只重试一次**，重试用的是不带重试的 callPeerOnce —— 没有循环、没有级联。
 */
export async function callPeer(options = {}) {
  try {
    return await callPeerOnce(options);
  } catch (error) {
    // HTTP 状态（403/400/…）说明对端活着、只是拒绝：不是地址问题，原样抛
    if (!offlineCodeOf(error)) throw error;
    const fresh = freshAddressFor(options?.baseUrl);
    if (!fresh || fresh.baseUrl === String(options?.baseUrl ?? '')) throw error;
    const emit = typeof options.log === 'function' ? options.log : logDiscoveryLine;
    try {
      emit('[discovery] retry peer=' + shortPeerId(fresh.peerId) + ' reason=address-changed');
    } catch {}
    return callPeerOnce({ ...options, baseUrl: fresh.baseUrl });
  }
}

async function callPeerOnce({
  baseUrl,
  secret,
  senderId,
  method = 'GET',
  apiPath,
  body,
  timeoutMs = 30_000,
  signal,
  fetchImpl = fetch,
  log = null,
}) {
  const { headers, plain } = authHeaders({ secret, senderId, method, apiPath, body });
  const wire = plain.length ? Buffer.from(encryptBytes(secret, plain), 'utf8') : Buffer.alloc(0);
  const budgetMs = Math.max(1000, Number(timeoutMs) || 30_000);
  const composedSignal = () => {
    const budget = AbortSignal.timeout(budgetMs);
    return signal ? AbortSignal.any([signal, budget]) : budget;
  };

  // v1：与 0.13 逐字节相同 —— 同一组签名头、同一段密文、同一条「GET/HEAD 不带体」的规则。
  const staticCall = async () => readWireResponse({
    res: await fetchImpl(new URL(apiPath, baseUrl).toString(), {
      method,
      headers: {
        ...headers,
        'Content-Type': plain.length ? 'application/octet-stream' : 'application/json',
        'X-Peer-Enc': ENC_VERSION,
      },
      // Undici hard-rejects any body on GET/HEAD (`Request with GET/HEAD method
      // cannot have body`), empty Buffer included, so the field must be absent.
      body: wire.length && method !== 'GET' && method !== 'HEAD' ? wire : undefined,
      signal: composedSignal(),
    }),
    secret,
    session: null,
  });

  // 群平面不走会话层：服务端的响应封印里 groupResponseKey 优先于会话密钥（群密钥信封），
  // 客户端若按会话密钥去解就必然解不开。群体本来就有群密钥加密，前向保密是另一个议题。
  if (apiPath.startsWith('/v1/group/')) return staticCall();

  const manager = sessionManagerFor({ baseUrl, senderId, secret, log });
  if (!manager || manager.mode() === 'static' || manager.cooling()) return staticCall();

  // 握手只发一次：并发的第二个调用等同一份结果，不各开一条会话
  let pendingHandshake = null;
  const handshake = () => {
    if (!pendingHandshake) {
      pendingHandshake = sendSessionHello({ baseUrl, secret, senderId, budgetMs, signal, fetchImpl })
        .then((started) => {
          if (started.ok) manager.remember(started);
          return started;
        })
        .finally(() => { pendingHandshake = null; });
    }
    return pendingHandshake;
  };
  // 回落策略：能确定"这个对端说不出 v2"的失败永久钉成 v1（否则每次调用都多发一次探测，
  // 既浪费又会污染对外的请求计数）；只是"这一刻不行"的失败进冷却，冷却期内连探测都不发。
  const PERMANENT_FALLBACK = new Set(['404', 'crypto', 'http-400']);
  const TRANSIENT_COOLDOWN_MS = 30_000;
  const fallBack = (reason) => {
    if (PERMANENT_FALLBACK.has(reason)) manager.pinStatic(reason);
    else manager.cooldown(reason, TRANSIENT_COOLDOWN_MS);
    return staticCall();
  };

  const sessionCall = async () => {
    const session = manager.session();
    const target = new URL(apiPath, baseUrl);
    // AAD 与签名都用「真的发出去的那条 path」：URL 归一化之后就不会和 req.url 有出入
    const path = target.pathname + target.search;
    const signed = authHeaders({ secret, senderId, method, apiPath: path, body });
    const ts = String(signed.headers['X-Peer-Ts']);
    const seq = session.nextSeq + 1;
    const sealed = signed.plain.length
      ? Buffer.from(sessionSeal(session.c2s, seq, requestAad({ method, path, ts }), signed.plain), 'utf8')
      : Buffer.alloc(0);
    // 无体请求（GET/HEAD）也占一个 seq：重放保护对它们同样有效
    session.nextSeq = seq;
    return readWireResponse({
      res: await fetchImpl(target.toString(), {
        method,
        headers: {
          ...signed.headers,
          'Content-Type': signed.plain.length ? 'application/octet-stream' : 'application/json',
          'X-Peer-Enc': ENC_VERSION_SESSION,
          [SESSION_ID_HEADER]: session.sid,
          [SESSION_SEQ_HEADER]: String(seq),
        },
        body: sealed.length && method !== 'GET' && method !== 'HEAD' ? sealed : undefined,
        signal: composedSignal(),
      }),
      secret,
      session,
    });
  };

  if (!manager.session()) {
    const started = await handshake();
    if (!started.ok) return fallBack(started.reason);
  }
  try {
    return await sessionCall();
  } catch (error) {
    // 409 session-seq / 403 session-mismatch：重试只会把错误放大，原样抛
    if (Number(error?.status) !== 410) throw error;
    manager.forget();
    const started = await handshake();
    if (!started.ok) return fallBack(started.reason);
    try {
      return await sessionCall();
    } catch (again) {
      if (Number(again?.status) !== 410) throw again;
      // 决策表最后一行：只回落这一次，不再重握手、也不再重复记第二行
      manager.forget();
      manager.countFallback('http-410');
      return staticCall();
    }
  }
}

export function capabilityOf(health) {
  return Array.isArray(health?.capability) ? health.capability.map(String) : [];
}

/** Unauthenticated /v1/health probe; successes are cached briefly. */
export async function probePeer({ baseUrl, timeoutMs = 2000, fetchImpl = fetch, fresh = false } = {}) {
  const key = String(baseUrl ?? '').replace(/\/+$/, '');
  const cached = probeCache.get(key);
  if (!fresh && cached && Date.now() - cached.at < PROBE_TTL_MS) return cached.value;
  let value;
  try {
    const res = await fetchImpl(`${key}/v1/health`, {
      signal: AbortSignal.timeout(Math.max(500, Number(timeoutMs) || 2000)),
    });
    const body = await res.json().catch(() => ({}));
    value = res.ok
      ? {
          online: true,
          name: body?.name ?? null,
          instanceId: body?.instanceId ?? null,
          version: body?.version ?? null,
          capability: capabilityOf(body),
          peers: body?.peers ?? 0,
        }
      : { online: false, status: res.status, capability: [] };
  } catch (error) {
    value = { online: false, error: message(error), capability: [] };
  }
  if (value.online) probeCache.set(key, { at: Date.now(), value });
  else probeCache.delete(key);
  return value;
}

export function resetProbeCache() {
  probeCache.clear();
}

/**
 * Wait for a session to reach a terminal state.
 *
 * mode 'auto'   — SSE when the peer advertised "stream", long-poll as fallback
 * mode 'stream' — SSE only, long-poll only after the stream breaks
 * mode 'poll'   — /v1/answer with waitMs (the v0.4.0 hold), no SSE
 * mode 'legacy' — exact 0.3.1 behaviour: no waitMs, poll every pollIntervalMs
 *
 * Never throws: transport failures come back as status 'error' so a model turn is
 * not interrupted. Total wall clock is bounded by timeoutMs.
 */
export async function awaitPeerAnswer({
  baseUrl,
  secret,
  senderId,
  sessionId,
  timeoutMs = 300_000,
  waitMs = DEFAULT_ANSWER_WAIT_MS,
  mode = 'auto',
  pollIntervalMs = LEGACY_POLL_MS,
  onProgress,
  signal,
  fetchImpl = fetch,
  // 预算切分的默认值就是上面两个常量；仅在测试里收窄，生产不要传。
  streamReserveMs = STREAM_RESERVE_MS,
  streamCapMs = STREAM_CAP_MS,
}) {
  const startedAt = Date.now();
  const budget = Math.max(1000, Number(timeoutMs) || 300_000);
  const deadline = startedAt + budget;
  const hold = Math.min(Math.max(1000, Number(waitMs) || DEFAULT_ANSWER_WAIT_MS), MAX_ANSWER_WAIT_MS);
  const useWaitMs = mode !== 'legacy';
  const transport = useWaitMs ? 'long-poll' : 'legacy-poll';
  const reserve = Math.max(1000, Number(streamReserveMs) || STREAM_RESERVE_MS);
  const streamCap = Math.max(1000, Number(streamCapMs) || STREAM_CAP_MS);

  // 预算切分：流最多花 min(预算 - 保留, 上限)，剩下的留给长轮询。
  // 预算太小（<= 2*保留）时流拿不到有意义的窗口，直接跳过。
  const streamBudget = Math.min(budget - reserve, streamCap);
  if ((mode === 'auto' || mode === 'stream') && budget > reserve * 2 && streamBudget >= 1000) {
    const streamAbort = new AbortController();
    const forwardAbort = () => streamAbort.abort(signal?.reason);
    if (signal) {
      if (signal.aborted) streamAbort.abort(signal.reason);
      else signal.addEventListener('abort', forwardAbort, { once: true });
    }
    let streamed;
    try {
      streamed = await readPeerEvents({
        baseUrl,
        secret,
        senderId,
        sessionId,
        signal: streamAbort.signal,
        timeoutMs: streamBudget,
        fetchImpl,
        onEvent: (info) => {
          if (info.type === 'ping') return;
          onProgress?.({ transport: 'sse', status: info.status, elapsedMs: info.elapsedMs });
        },
      });
    } finally {
      // 任何出口路径都拆掉流：监听器、socket 都不留。
      try { signal?.removeEventListener?.('abort', forwardAbort); } catch {}
      try { streamAbort.abort(new Error('stream-phase-over')); } catch {}
    }
    if (streamed?.ok) {
      return {
        status: streamed.status,
        reply: streamed.reply,
        error: streamed.error,
        elapsedMs: Number(streamed.elapsedMs) || Date.now() - startedAt,
        transport: 'sse',
      };
    }
    // Contract: a broken stream is continued with waitMs long-polling. Events are
    // not replayed; /v1/answer reports the session's current state on its own.
    // 此时预算还剩 >= 保留时长（或流提前结束），轮询至少能问一次。
  }

  const base = `/v1/answer?sessionId=${encodeURIComponent(String(sessionId ?? ''))}`;
  let attempts = 0;
  let lastError = null;
  let sawRunning = false;
  let offlineStreak = 0;
  let backoffMs = 0;
  // first 保证：流没给出确定答案时，即使已经过了 deadline 也务必问一次 /v1/answer。
  for (let first = true; first || Date.now() < deadline; first = false) {
    const remaining = Math.max(1000, deadline - Date.now());
    const holdMs = Math.min(hold, remaining);
    const apiPath = useWaitMs ? `${base}&waitMs=${holdMs}` : base;
    const startedCall = Date.now();
    attempts += 1;
    let answer;
    try {
      answer = await callPeer({
        baseUrl,
        secret,
        senderId,
        method: 'GET',
        apiPath,
        timeoutMs: (useWaitMs ? holdMs : 30_000) + 10_000,
        signal,
        fetchImpl,
      });
    } catch (error) {
      const status = Number(error?.status);
      const fatal = status >= 400 && status < 500 && !RETRYABLE_4XX.has(status);
      if (fatal) {
        // 永久性协议拒绝（2026-11-06 的 29255 次 400 encryption-required 就是这里被打成可重试）：
        // 立刻收手，不再问第二次。
        return {
          status: 'error',
          error: message(error) || `http-${status}`,
          elapsedMs: Date.now() - startedAt,
          transport,
          sessionId,
          httpStatus: status,
          terminal: true,
        };
      }
      // 确定性掉线（ECONNREFUSED / DNS / 主机不可达 / TLS）：连续 DEAD_PEER_STREAK
      // 次就认定对端不在，立刻报错，不要拿整份预算陪它耗。
      const offlineCode = offlineCodeOf(error);
      if (offlineCode) {
        offlineStreak += 1;
        if (offlineStreak >= DEAD_PEER_STREAK) {
          return {
            status: 'error',
            error: `${message(error) || 'peer-offline'} (${offlineCode})`,
            elapsedMs: Date.now() - startedAt,
            transport,
            sessionId,
            attempts,
            offline: true,
          };
        }
      }
      // 只有传输层故障和 408/429 走重试；退避封顶，快失败的服务端也打不穿。
      lastError = message(error);
      backoffMs = backoffMs ? Math.min(backoffMs * 2, POLL_BACKOFF_CAP_MS) : POLL_BACKOFF_BASE_MS;
      const left = deadline - Date.now();
      if (left <= 0) break;
      onProgress?.({ transport, status: 'retry', elapsedMs: Date.now() - startedAt });
      await sleep(Math.min(backoffMs, left), signal);
      continue;
    }
    // 拿到任何一次真实响应就说明对端活着：掉线计数清零（中途掉线照样享有完整重试）。
    offlineStreak = 0;
    const took = Date.now() - startedCall;
    const elapsedMs = Number(answer?.elapsedMs) || Date.now() - startedAt;
    if (answer?.status === 'done') {
      return { status: 'done', reply: String(answer.reply ?? ''), elapsedMs, transport };
    }
    if (answer?.status === 'error') {
      return { status: 'error', error: String(answer.error ?? 'peer-error'), elapsedMs, transport };
    }
    backoffMs = 0;
    sawRunning = true;
    onProgress?.({ transport, status: 'running', elapsedMs });
    // A peer that answers "running" without holding ignores waitMs (a 0.3.1 host
    // does exactly that), so keep the old cadence instead of spinning on it.
    if (took < FAST_ANSWER_MS && Date.now() < deadline) {
      await sleep(Math.min(pollIntervalMs, Math.max(0, deadline - Date.now())), signal);
    }
  }
  const elapsedMs = Date.now() - startedAt;
  // 预算耗尽仍在跑：带上 sessionId，调用方可以据此续问，不必整轮重来。
  // 一次都没问到状态、且最后一次是可重试失败：报 error 比报 timeout 诚实。
  if (lastError && !sawRunning) {
    return { status: 'error', error: lastError, elapsedMs, transport, sessionId };
  }
  return { status: 'timeout', error: 'timeout', elapsedMs, transport, sessionId, attempts };
}

// ---- pairing --------------------------------------------------------------

let ecdhModulePromise = null;

async function loadPairingEcdh() {
  if (!ecdhModulePromise) {
    ecdhModulePromise = import('../lib/pairing-ecdh.mjs').catch(() => null);
  }
  return ecdhModulePromise;
}

export async function pairingEcdhAvailable() {
  return (await loadPairingEcdh()) !== null;
}

async function postJson(url, body, { timeoutMs = 15_000, fetchImpl = fetch, action = 'pair' } = {}) {
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(Math.max(1000, Number(timeoutMs) || 15_000)),
  });
  const payload = await res.json().catch(() => ({}));
  if (!res.ok) {
    const error = new Error(action + ': ' + res.status + ' ' + (payload?.error || 'request-failed'));
    error.status = res.status;
    error.code = payload?.error;
    throw error;
  }
  return payload;
}

function trimBase(url) {
  const raw = String(url ?? '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(raw)) throw new Error('peer url must be http(s)://host:port');
  return raw;
}

// ---- 本机对外可达地址（配对时自报，v0.8.0 真机回归） ----------------------
//
// 与 host/server.mjs 的 S1 探测同口径：只要 RFC1918 私有 IPv4、跳过 internal 与
// 虚拟网卡。端口默认取插件默认监听端口（7788）；显式 selfBaseUrl 优先，其次环境变量。

const VIRTUAL_IFACE_PATTERN = /^(docker|veth|br-|virbr|vmnet|vbox|vethernet|hyper-v|virtualbox|vmware|loopback|lo\b|zt|tailscale|utun|tun|tap|wg|ham|npcap)/i;
const DEFAULT_LISTEN_PORT = 7788;

function trimBaseSafe(value) {
  const raw = String(value ?? '').trim().replace(/\/+$/, '');
  return /^https?:\/\//i.test(raw) ? raw : '';
}

function isPrivateIpv4(value) {
  const parts = String(value ?? '').trim().split('.');
  if (parts.length !== 4) return false;
  const octets = parts.map(Number);
  if (octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) return false;
  const [a, b] = octets;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

/** 192.168 优先，其次 10/8，最后 172.16/12；同档按网卡名与地址排序（结果稳定可测） */
function privateAddressRank(address) {
  const [a] = String(address).split('.').map(Number);
  if (a === 192) return 0;
  if (a === 10) return 1;
  return 2;
}

/**
 * 本机优先公布的地址：显式 selfBaseUrl > DSH_LAN_PEERS_ADVERTISE_BASE_URL >
 * 「首选私有 IPv4 + 端口（默认 7788）」。拿不到私有地址时返回 ''。
 *
 * 为什么配对要带它：接收方把 baseUrl 存进 peers.json；缺了它，「配进来的伙伴」
 * 在广播/派单时就只剩 no-base-url（真机上表现为群名广播推不到第三台）。
 */
export function detectSelfBaseUrl({
  selfBaseUrl = '',
  port = DEFAULT_LISTEN_PORT,
  interfaces = null,
  env = null,
} = {}) {
  const explicit = trimBaseSafe(selfBaseUrl);
  if (explicit !== '') return explicit;
  const source = env ?? (typeof process !== 'undefined' && process.env ? process.env : {});
  const fromEnv = trimBaseSafe(source.DSH_LAN_PEERS_ADVERTISE_BASE_URL);
  if (fromEnv !== '') return fromEnv;
  const envPort = Number(source.DSH_LAN_PEERS_PORT);
  const wanted = Number(port);
  const listenPort = Number.isFinite(wanted) && wanted > 0
    ? Math.floor(wanted)
    : (Number.isFinite(envPort) && envPort > 0 ? Math.floor(envPort) : DEFAULT_LISTEN_PORT);
  const table = interfaces ?? os.networkInterfaces();
  const found = [];
  for (const name of Object.keys(table ?? {}).sort()) {
    if (VIRTUAL_IFACE_PATTERN.test(String(name))) continue;
    for (const entry of table[name] ?? []) {
      if (!entry) continue;
      if (entry.family !== 'IPv4' && entry.family !== 4) continue;
      if (entry.internal === true) continue;
      const address = String(entry.address ?? '');
      if (!isPrivateIpv4(address)) continue;
      found.push({ name: String(name), address, rank: privateAddressRank(address) });
    }
  }
  found.sort((left, right) => (left.rank - right.rank)
    || left.name.localeCompare(right.name)
    || left.address.localeCompare(right.address));
  return found.length > 0 ? 'http://' + found[0].address + ':' + listenPort : '';
}

async function pairPeerEcdh({ baseUrl, code, peerId, peerName, timeoutMs, fetchImpl, ecdh, selfBaseUrl = '' }) {
  const keyPair = ecdh.generateKeyPair();
  // 第一轮就把自己的可达地址带上：hub 存 peer 记录时才有 baseUrl（v0.8.0 真机回归）
  const self = trimBaseSafe(selfBaseUrl);
  const opened = await postJson(
    baseUrl + '/v1/pair',
    {
      code,
      peerId,
      peerName,
      ...(self === '' ? {} : { baseUrl: self }),
      ecdh: { v: 1, curve: 'P-256', publicKey: keyPair.publicKeyB64url },
    },
    { timeoutMs, fetchImpl, action: 'pair' },
  );
  const serverPublicKey = opened?.ecdh?.publicKey;
  if (typeof serverPublicKey !== 'string' || serverPublicKey === '') {
    throw new Error('pair: peer did not return an ECDH public key');
  }
  const wrapKey = ecdh.deriveWrapKey(keyPair.privateKey, serverPublicKey);
  const inboundSecret = newSecret();
  const wrapped = ecdh.wrapSecret(wrapKey, { secret: inboundSecret });
  const confirmed = await postJson(
    baseUrl + '/v1/pair/confirm',
    { code, peerId, peerName, wrapped },
    { timeoutMs, fetchImpl, action: 'pair/confirm' },
  );
  if (typeof confirmed?.wrapped !== 'string' || confirmed.wrapped === '') {
    throw new Error('pair/confirm: peer did not return a wrapped secret');
  }
  const issued = ecdh.unwrapSecret(wrapKey, confirmed.wrapped);
  const secret = String(issued?.secret ?? '');
  if (!secret) throw new Error('pair/confirm: peer returned an empty secret');
  return {
    peerId: confirmed.peerId,
    peerName: confirmed.peerName,
    secret,
    inboundSecret,
    baseUrl,
    transport: 'ecdh',
    pairingTtlMs: opened.pairingTtlMs ?? null,
  };
}

async function pairPeerLegacy({ baseUrl, code, peerId, peerName, timeoutMs, fetchImpl, selfBaseUrl = '' }) {
  const inboundSecret = newSecret();
  const self = trimBaseSafe(selfBaseUrl);
  const payload = await postJson(
    baseUrl + '/v1/pair',
    { code, peerId, peerName, ...(self === '' ? {} : { baseUrl: self }), secret: inboundSecret },
    { timeoutMs, fetchImpl, action: 'pair' },
  );
  if (!payload?.peerId || !payload?.secret) throw new Error('pair: peer response is missing peerId/secret');
  return {
    peerId: payload.peerId,
    peerName: payload.peerName,
    secret: payload.secret,
    inboundSecret,
    baseUrl,
    transport: 'legacy',
    pairingTtlMs: null,
  };
}

/**
 * Pair with a peer.
 *
 * mode 'auto'   — ECDH when the peer advertises "pair-ecdh" and
 *                 lib/pairing-ecdh.mjs is present; plaintext legacy otherwise
 * mode 'ecdh'   — ECDH only; a peer (or build) that cannot do it is an error
 * mode 'legacy' — plaintext only (as --legacy-pair does)
 *
 * A plaintext downgrade after a *rejected* ECDH exchange is deliberately not
 * attempted: the pairing code may already be consumed. Only an absent endpoint
 * (404/405) or an absent local module downgrades.
 */
export async function pairPeer({
  url,
  code,
  peerId,
  peerName,
  mode = 'auto',
  timeoutMs = 15_000,
  fetchImpl = fetch,
  ecdhModule,
  // 本机对外可达地址：不传则按 S1 口径自动探测（私有 IPv4 + 默认端口），
  // 探测不到就不带这个字段（老行为：接收方 baseUrl=null）。
  selfBaseUrl = null,
  selfPort = DEFAULT_LISTEN_PORT,
}) {
  const baseUrl = trimBase(url);
  const options = {
    baseUrl,
    code: String(code ?? '').trim(),
    peerId: String(peerId ?? ''),
    peerName: String(peerName ?? ''),
    timeoutMs,
    fetchImpl,
    selfBaseUrl: detectSelfBaseUrl({ selfBaseUrl: selfBaseUrl ?? '', port: selfPort }),
  };
  if (mode === 'legacy') return pairPeerLegacy(options);

  // undefined = discover the installed module; null = explicitly unavailable.
  const ecdh = ecdhModule === undefined ? await loadPairingEcdh() : ecdhModule;
  if (!ecdh) {
    if (mode === 'ecdh') {
      throw new Error('pairing-ecdh-unavailable: lib/pairing-ecdh.mjs is missing in this build');
    }
    return pairPeerLegacy(options);
  }

  const health = await probePeer({ baseUrl, fetchImpl, timeoutMs: Math.min(5000, timeoutMs) });
  const supported = capabilityOf(health).includes('pair-ecdh');
  if (!supported) {
    if (mode === 'ecdh') {
      throw new Error('pairing-ecdh-unsupported: peer /v1/health capability has no pair-ecdh');
    }
    return pairPeerLegacy(options);
  }

  try {
    return await pairPeerEcdh({ ...options, ecdh });
  } catch (error) {
    const endpointMissing = error?.status === 404 || error?.status === 405;
    if (mode === 'ecdh' || !endpointMissing) throw error;
    return pairPeerLegacy(options);
  }
}
