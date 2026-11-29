// dsh-lan-peers · per-connection session transport (forward secrecy), 0.14.0-α.
//
// 静态对端密钥只证明「谁」，不证明「哪一次」。谁事后拿到 peers.json 里那把密钥，
// 就能解开此前录下的全部流量 —— 这是静态密钥的固有性质，不是实现缺陷。
//
// 这一层在**既有的已认证信道**上换出一次性密钥（SSH 的做法）：
//   1. 客户端发 POST /v1/session/hello，走老的静态签名 + v1 信封（不可伪造、不可 MITM）；
//   2. 两端各出一把 X25519 临时密钥 + 32 字节随机数，HKDF-SHA256 派生 c2s / s2c；
//   3. 之后的请求体用会话密钥加密，nonce = 12 字节大端 seq，AAD 绑方法/路径/时间戳；
//   4. 临时私钥在 handshake() 返回时就地消失：不进任何表、不落盘、不留引用。
// 事后拿到静态密钥也解不开录下的会话流量（非交互式 DH 没有这个性质，这里必须有）。
//
// 老对端怎么办：/v1/session/hello 回 404 就**永远**回落到静态信封，行为与今天逐字节相同。
//
// 纪律：本模块一枚定时器都不排 —— 过期是惰性判定的（下一次用到它的时候），失效即删；
// close() 一次清空整表。理由见 host/test/shutdown.test.mjs 的 Z1/Z5：「进程能不能退出」
// 看不见 unref 的定时器，能看见的只有「一个都没有」。
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
} from 'node:crypto';

import { ENC_HEADER, ENC_VERSION, ENC_VERSION_SESSION, decryptJson, encryptBytes } from './wire-crypto.mjs';

export { ENC_VERSION_SESSION };

/** 握手端点（per-peer 认证路径：静态签名 + v1 信封） */
export const SESSION_HELLO_PATH = '/v1/session/hello';
/** 会话请求的两个头（小写：Node 的 req.headers 就是小写） */
export const SESSION_ID_HEADER = 'x-peer-session';
export const SESSION_SEQ_HEADER = 'x-peer-seq';
/** HKDF info：域分离字符串，两端逐字节一致 */
export const SESSION_HKDF_INFO = 'lan-peers/session/v1';

export const SESSION_TTL_MS = 5 * 60 * 1000;
export const SESSION_MAX_REQUESTS = 4096;
export const SESSION_MAX_PER_PEER = 32;
export const SESSION_MAX_TOTAL = 256;

const EPH_BYTES = 32;
const NONCE_BYTES = 32;
const AEAD_NONCE_BYTES = 12;
const AEAD_TAG_BYTES = 16;
/** seq 写进 12 字节 nonce 的后 8 字节；上限再收一档给自己留余量 */
const MAX_SEQ = 2 ** 48 - 1;
/** 两个固定 DER 前缀：把 32 字节裸密钥包成 KeyObject（node:crypto 没有裸 X25519 入口） */
const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');
const X25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex');

const short8 = (value) => String(value ?? '').slice(0, 8);

/** 一把临时 X25519 密钥对：publicKey 是 32 字节裸公钥，privateKey 是 KeyObject。 */
export function generateEphemeral() {
  const { publicKey, privateKey } = generateKeyPairSync('x25519');
  const raw = Buffer.from(publicKey.export({ format: 'der', type: 'spki' }));
  if (raw.length !== X25519_SPKI_PREFIX.length + EPH_BYTES) throw new Error('bad-ephemeral-key');
  return { privateKey, publicKey: Buffer.from(raw.subarray(X25519_SPKI_PREFIX.length)) };
}

/** 32 字节裸私钥 → KeyObject（只给「从线上字节再实现」的调用方与测试用） */
export function privateKeyFromRaw(raw) {
  const body = Buffer.from(raw ?? []);
  if (body.length !== EPH_BYTES) throw new Error('bad-ephemeral-key');
  return createPrivateKey({
    key: Buffer.concat([X25519_PKCS8_PREFIX, body]),
    format: 'der',
    type: 'pkcs8',
  });
}

/** 32 字节裸公钥 → KeyObject */
export function publicKeyFromRaw(raw) {
  const body = Buffer.from(raw ?? []);
  if (body.length !== EPH_BYTES) throw new Error('bad-ephemeral-key');
  return createPublicKey({
    key: Buffer.concat([X25519_SPKI_PREFIX, body]),
    format: 'der',
    type: 'spki',
  });
}

/** ECDH：X25519(privateKey, 对端 32 字节裸公钥) → 32 字节共享串 */
export function sharedSecret(privateKey, rawPeerPublic) {
  return Buffer.from(diffieHellman({ privateKey, publicKey: publicKeyFromRaw(rawPeerPublic) }));
}

/**
 * T1（可离线再实现）：HKDF-SHA256
 *   ikm  = shared（32 字节）
 *   salt = cnonce || snonce（64 字节）
 *   info = 'lan-peers/session/v1'
 *   okm  = 64 字节 → c2s = okm[0..32)，s2c = okm[32..64)
 */
export function deriveSessionKeys({ shared, cnonce, snonce }) {
  const salt = Buffer.concat([Buffer.from(cnonce ?? []), Buffer.from(snonce ?? [])]);
  const okm = Buffer.from(hkdfSync('sha256', Buffer.from(shared ?? []), salt, SESSION_HKDF_INFO, 64));
  return { c2s: Buffer.from(okm.subarray(0, EPH_BYTES)), s2c: Buffer.from(okm.subarray(EPH_BYTES)) };
}

/** seq → 12 字节大端 nonce（前 4 字节恒 0）：每方向单调递增，复用无从发生 */
export function seqNonce(seq) {
  const value = Number(seq);
  if (!Number.isInteger(value) || value < 1 || value > MAX_SEQ) throw new Error('bad-session-seq');
  const nonce = Buffer.alloc(AEAD_NONCE_BYTES);
  nonce.writeBigUInt64BE(BigInt(value), AEAD_NONCE_BYTES - 8);
  return nonce;
}

/** 请求 AAD：METHOD \n path（含 query，与签名同一条串） \n X-Peer-Ts */
export function requestAad({ method, path, ts }) {
  return [String(method ?? '').toUpperCase(), String(path ?? ''), String(ts ?? '')].join('\n');
}

/** 响应 AAD：方向标签 + sid + seq（顺手堵死「把请求密文当响应塞回来」） */
export function responseAad({ sid, seq }) {
  return ['s2c', String(sid ?? ''), String(seq ?? '')].join('\n');
}

/** AES-256-GCM 封体 → base64url(ciphertext || tag) */
export function sessionSeal(key, seq, aad, plaintext) {
  const cipher = createCipheriv('aes-256-gcm', key, seqNonce(seq));
  cipher.setAAD(Buffer.from(String(aad ?? ''), 'utf8'));
  const body = Buffer.concat([cipher.update(Buffer.from(plaintext ?? [])), cipher.final()]);
  return Buffer.concat([body, cipher.getAuthTag()]).toString('base64url');
}

/** 解封；tag 不对/字段被动过一律抛（调用方据此回 400 bad-encryption，绝不回明文） */
export function sessionOpen(key, seq, aad, payload) {
  const raw = Buffer.from(String(payload ?? ''), 'base64url');
  if (raw.length < AEAD_TAG_BYTES) throw new Error('bad-encrypted-body');
  const decipher = createDecipheriv('aes-256-gcm', key, seqNonce(seq));
  decipher.setAAD(Buffer.from(String(aad ?? ''), 'utf8'));
  decipher.setAuthTag(raw.subarray(raw.length - AEAD_TAG_BYTES));
  return Buffer.concat([decipher.update(raw.subarray(0, raw.length - AEAD_TAG_BYTES)), decipher.final()]);
}

// ---------------------------------------------------------------------------
// 服务端会话表
// ---------------------------------------------------------------------------

/**
 * sid -> { sid, peerId, c2s, s2c, createdAt, expiresAt, requests, lastSeqC2S, lastSeqS2C }
 *
 * 生命周期（T4）：建立即定死 expiresAt = createdAt + ttlMs（**不是滑动**），
 * 或 requests 到 maxRequests 为止 —— 谁先到算谁。过期惰性判定：下一次用它的时候就地删除
 * 并记一行 expired（reason=ttl|requests|unknown），所以本模块没有定时器。
 * 容量：每对端 maxPerPeer、全局 maxTotal，超了按建立顺序淘汰最老的（Map 的插入顺序）。
 */
export function createSessionTable({
  ttlMs = SESSION_TTL_MS,
  maxRequests = SESSION_MAX_REQUESTS,
  maxPerPeer = SESSION_MAX_PER_PEER,
  maxTotal = SESSION_MAX_TOTAL,
  now = Date.now,
  log = null,
} = {}) {
  // 参数钳制（S5 的边界要靠它）：0 / 负数 / NaN / 非整数一律退到默认值。
  // 没有这一条，ttlMs=NaN 会让 expiresAt 永远是 NaN —— 「过期」这条判定静默失效、
  // 会话永不过期；maxRequests=NaN 会让请求计数永远比不过上限。这里只钳不改语义。
  const atLeast1 = (value, fallback) => {
    const n = Number(value);
    return Number.isFinite(n) && n >= 1 ? Math.floor(n) : fallback;
  };
  ttlMs = Number.isFinite(Number(ttlMs)) && Number(ttlMs) >= 1 ? Math.ceil(Number(ttlMs)) : SESSION_TTL_MS;
  maxRequests = atLeast1(maxRequests, SESSION_MAX_REQUESTS);
  maxPerPeer = atLeast1(maxPerPeer, SESSION_MAX_PER_PEER);
  maxTotal = atLeast1(maxTotal, SESSION_MAX_TOTAL);
  if (typeof now !== 'function') now = Date.now;

  const table = new Map();
  let closed = false;
  const emit = (line) => {
    if (typeof log === 'function') log(line);
  };
  const safeNow = () => Number(now());

  function countFor(peerId) {
    let count = 0;
    for (const record of table.values()) if (record.peerId === peerId) count += 1;
    return count;
  }

  function oldestSid(predicate) {
    for (const [sid, record] of table) if (!predicate || predicate(record)) return sid;
    return null;
  }

  /** 建一条会话；表满/已关停时返回 null（绝不抛） */
  function establish({ peerId, c2s, s2c }) {
    if (closed) return null;
    const owner = String(peerId ?? '');
    if (owner === '') return null;
    while (countFor(owner) >= maxPerPeer) {
      const sid = oldestSid((record) => record.peerId === owner);
      if (!sid) break;
      table.delete(sid);
    }
    while (table.size >= maxTotal) {
      const sid = oldestSid();
      if (!sid) break;
      table.delete(sid);
    }
    const at = safeNow();
    const sid = randomBytes(12).toString('base64url');
    const record = {
      sid,
      peerId: owner,
      c2s,
      s2c,
      createdAt: at,
      expiresAt: at + ttlMs,
      requests: 0,
      lastSeqC2S: 0,
      lastSeqS2C: 0,
    };
    table.set(sid, record);
    return record;
  }

  function expire(record, reason) {
    table.delete(record.sid);
    emit('[session] expired peer=' + short8(record.peerId) + ' sid=' + short8(record.sid)
      + ' reason=' + reason);
    return { ok: false, status: 410, error: 'session-expired', reason };
  }

  /**
   * 取一条会话并做判定：存在 / 属于这个 peerId / 未过期 / 未超次 / seq 单调。
   * 这里**只判定不改状态** —— lastSeqC2S 由 commit() 在解密成功之后才推进，否则一个
   * 只有 sid、没有密钥的人就能靠猜 seq 把真请求挤成 409（拒绝服务）。
   */
  function accept({ sid, peerId, seq }) {
    const record = table.get(String(sid ?? ''));
    if (!record) {
      // 未知 sid 也留痕（reason=unknown）：日志形状是 ttl|requests|unknown 三种，缺一种就少一条排障线索
      emit('[session] expired peer=' + short8(peerId) + ' sid=' + short8(sid) + ' reason=unknown');
      return { ok: false, status: 410, error: 'session-expired', reason: 'unknown' };
    }
    if (record.peerId !== String(peerId ?? '')) {
      return { ok: false, status: 403, error: 'session-mismatch', reason: 'peer' };
    }
    if (safeNow() > record.expiresAt) return expire(record, 'ttl');
    if (record.requests >= maxRequests) return expire(record, 'requests');
    const wanted = Number(seq);
    if (!Number.isInteger(wanted) || wanted < 1 || wanted <= record.lastSeqC2S) {
      return { ok: false, status: 409, error: 'session-seq', reason: 'seq' };
    }
    return { ok: true, record, seq: wanted };
  }

  /** 解密成功之后才记账：seq 推进 + 请求计数 +1 */
  function commit(record, seq) {
    if (!record) return null;
    record.lastSeqC2S = Number(seq);
    record.requests += 1;
    return record;
  }

  /** 响应 s2c seq：服务端自己单调递增，客户端按同样规则校验 */
  function nextResponseSeq(record) {
    record.lastSeqS2C += 1;
    return record.lastSeqS2C;
  }

  function close() {
    table.clear();
    closed = true;
  }

  return {
    establish,
    accept,
    commit,
    nextResponseSeq,
    close,
    isClosed: () => closed,
    size: () => table.size,
    ttl: () => ttlMs,
    maxRequests: () => maxRequests,
    maxPerPeer: () => maxPerPeer,
    maxTotal: () => maxTotal,
    countFor,
    /** 只读视图（无密钥）：排障与断言用 */
    peek(sid) {
      const record = table.get(String(sid ?? ''));
      if (!record) return null;
      return {
        sid: record.sid,
        peerId: record.peerId,
        createdAt: record.createdAt,
        expiresAt: record.expiresAt,
        requests: record.requests,
        lastSeqC2S: record.lastSeqC2S,
        lastSeqS2C: record.lastSeqS2C,
      };
    },
    keysFor(sid) {
      const record = table.get(String(sid ?? ''));
      return record ? { c2s: record.c2s, s2c: record.s2c } : null;
    },
  };
}

// ---------------------------------------------------------------------------
// 客户端
// ---------------------------------------------------------------------------

const b64 = (value) => Buffer.from(value ?? []).toString('base64url');

function toRawBody(body) {
  if (body === undefined || body === null) return Buffer.alloc(0);
  return Buffer.from(JSON.stringify(body), 'utf8');
}

function httpError(status, json) {
  const error = new Error(`${status} ${json?.error || ''}`.trim());
  error.status = status;
  error.code = json?.error == null ? null : String(json.error);
  error.body = json ?? null;
  return error;
}

/**
 * 客户端会话传输机 —— 与 client/peer-call.mjs 的 callPeer() 同一副签名，
 * 因此把生产线切过来只是换一行（见交接 T7）。
 *
 * 回落决策表（T3）：
 *   握手 404                → 该对端**永久**回落静态信封（mode='static'，只记一行 fallback）
 *   握手 crypto / 5xx / 网络 → 只这一次回落，会话模式保留，fallback 只记第一次
 *   会话请求 410             → 丢掉会话、重握手**一次**、原请求重试**一次**
 *   会话请求 409/403         → 直接抛（重试只会把错误放大）
 */
export function createSessionClient({
  baseUrl,
  secret,
  senderId,
  fetchImpl = fetch,
  log = null,
  timeoutMs = 30_000,
} = {}) {
  const base = String(baseUrl ?? '').replace(/\/+$/, '');
  const peerTag = short8(senderId);
  const emit = (line) => {
    if (typeof log === 'function') log(line);
  };

  let mode = 'session';
  let session = null;
  let handshakes = 0;
  let fallbacks = 0;
  let fallbackLogged = false;

  function noteFallback(reason) {
    if (reason === '404') {
      if (mode === 'static') return;
      mode = 'static';
      fallbacks += 1;
      emit('[session] fallback peer=' + peerTag + ' reason=404');
      return;
    }
    if (fallbackLogged) return;
    fallbackLogged = true;
    fallbacks += 1;
    emit('[session] fallback peer=' + peerTag + ' reason=' + reason);
  }

  /** 静态签名头（§4 五行 canonical；与 host/server.mjs 的 buildCanonical 逐字节相同） */
  function signatureHeaders({ method, apiPath, ts, nonce, plain }) {
    const canonical = [
      String(method).toUpperCase(),
      String(apiPath),
      String(ts),
      String(nonce),
      createHash('sha256').update(plain).digest('hex'),
    ].join('\n');
    const signature = createHmac('sha256', Buffer.from(String(secret ?? ''), 'utf8'))
      .update(canonical, 'utf8')
      .digest('base64url');
    return {
      'X-Peer-Id': String(senderId ?? ''),
      'X-Peer-Ts': String(ts),
      'X-Peer-Nonce': String(nonce),
      'X-Peer-Sign': signature,
    };
  }

  async function send({ method, target, headers, wire, budgetMs, signal }) {
    const budget = AbortSignal.timeout(Math.max(1000, Number(budgetMs) || 30_000));
    const composed = signal ? AbortSignal.any([signal, budget]) : budget;
    const res = await fetchImpl(target.toString(), {
      method,
      headers,
      body: wire.length > 0 && method !== 'GET' && method !== 'HEAD' ? wire : undefined,
      signal: composed,
    });
    return { status: res.status, text: await res.text() };
  }

  async function staticCall({ method, target, path, body, budgetMs, signal }) {
    const ts = Date.now();
    const nonce = randomBytes(16).toString('hex');
    const plain = toRawBody(body);
    const headers = {
      ...signatureHeaders({ method, apiPath: path, ts, nonce, plain }),
      [ENC_HEADER]: ENC_VERSION,
      'Content-Type': plain.length > 0 ? 'application/octet-stream' : 'application/json',
    };
    const wire = plain.length > 0 ? Buffer.from(encryptBytes(secret, plain), 'utf8') : Buffer.alloc(0);
    const response = await send({ method, target, headers, wire, budgetMs, signal });
    let json;
    try {
      json = JSON.parse(response.text);
    } catch {
      throw new Error(`HTTP ${response.status}: ${response.text.slice(0, 120)}`);
    }
    if (json && json.enc === ENC_VERSION && typeof json.data === 'string') {
      json = decryptJson(secret, json.data);
    }
    if (response.status >= 400) throw httpError(response.status, json);
    return json;
  }

  async function handshake({ budgetMs, signal }) {
    const eph = generateEphemeral();
    const cnonce = randomBytes(NONCE_BYTES);
    const target = new URL(SESSION_HELLO_PATH, base + '/');
    let response;
    try {
      response = await staticRaw({
        method: 'POST',
        target,
        path: SESSION_HELLO_PATH,
        body: { eph: b64(eph.publicKey), cnonce: b64(cnonce) },
        budgetMs,
        signal,
      });
    } catch {
      return { ok: false, reason: 'crypto' };
    }
    if (response.status === 404) return { ok: false, reason: '404' };
    // 传输层直接抛（连不上/超时）：没有密钥可派生 —— 归到 crypto 这一档，
    // 日志形状只允许 404 / crypto / http-<code> 三种，不另造第四种。
    if (response.status !== 200) return { ok: false, reason: 'http-' + response.status };
    const hello = response.json ?? {};
    const serverEph = Buffer.from(String(hello.eph ?? ''), 'base64url');
    const snonce = Buffer.from(String(hello.snonce ?? ''), 'base64url');
    const sid = typeof hello.sid === 'string' ? hello.sid : '';
    if (snonce.length !== NONCE_BYTES || sid === '') return { ok: false, reason: 'crypto' };
    let keys;
    try {
      // 临时私钥只活在这个函数里：派生完就地丢弃，不进 session 记录
      keys = deriveSessionKeys({ shared: sharedSecret(eph.privateKey, serverEph), cnonce, snonce });
    } catch {
      return { ok: false, reason: 'crypto' };
    }
    session = {
      sid,
      c2s: keys.c2s,
      s2c: keys.s2c,
      nextSeq: 0,
      lastSeqS2C: 0,
      establishedAt: Date.now(),
    };
    handshakes += 1;
    emit('[session] established peer=' + peerTag + ' sid=' + short8(sid)
      + ' ttl=' + Math.round(SESSION_TTL_MS / 1000) + 's');
    return { ok: true, sid };
  }

  /** 握手用的裸静态请求：不抛，返回 { status, json } */
  async function staticRaw({ method, target, path, body, budgetMs, signal }) {
    const ts = Date.now();
    const nonce = randomBytes(16).toString('hex');
    const plain = toRawBody(body);
    const headers = {
      ...signatureHeaders({ method, apiPath: path, ts, nonce, plain }),
      [ENC_HEADER]: ENC_VERSION,
      'Content-Type': 'application/octet-stream',
    };
    const wire = plain.length > 0 ? Buffer.from(encryptBytes(secret, plain), 'utf8') : Buffer.alloc(0);
    const response = await send({ method, target, headers, wire, budgetMs, signal });
    let json = null;
    try {
      json = JSON.parse(response.text);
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
    return { status: response.status, json };
  }

  function openResponse(json) {
    const sid = String(json.sid ?? '');
    const seq = Number(json.seq);
    if (!session || sid !== session.sid || !Number.isInteger(seq) || seq <= session.lastSeqS2C) {
      const error = new Error('bad-session-response');
      error.code = 'bad-session-response';
      throw error;
    }
    const value = JSON.parse(sessionOpen(session.s2c, seq, responseAad({ sid, seq }), json.data).toString('utf8'));
    session.lastSeqS2C = seq;
    return value;
  }

  async function sessionRequest(request, retried) {
    const ts = Date.now();
    const nonce = randomBytes(16).toString('hex');
    const plain = toRawBody(request.body);
    const seq = session.nextSeq + 1;
    const headers = {
      ...signatureHeaders({ method: request.method, apiPath: request.path, ts, nonce, plain }),
      [ENC_HEADER]: ENC_VERSION_SESSION,
      [SESSION_ID_HEADER]: session.sid,
      [SESSION_SEQ_HEADER]: String(seq),
      'Content-Type': plain.length > 0 ? 'application/octet-stream' : 'application/json',
    };
    let wire = Buffer.alloc(0);
    if (plain.length > 0) {
      wire = Buffer.from(
        sessionSeal(session.c2s, seq, requestAad({ method: request.method, path: request.path, ts }), plain),
        'utf8',
      );
    }
    // 无体请求（GET/HEAD）也占一个 seq：重放保护对它们同样有效
    session.nextSeq = seq;
    const response = await send({
      method: request.method,
      target: request.target,
      headers,
      wire,
      budgetMs: request.budgetMs,
      signal: request.signal,
    });
    let json;
    try {
      json = JSON.parse(response.text);
    } catch {
      throw new Error(`HTTP ${response.status}: ${response.text.slice(0, 120)}`);
    }
    if (json && json.enc === ENC_VERSION_SESSION) json = openResponse(json);
    else if (json && json.enc === ENC_VERSION && typeof json.data === 'string') json = decryptJson(secret, json.data);
    if (response.status >= 400) {
      const error = httpError(response.status, json);
      if (retried && response.status === 410) {
        // 已经重握手重试过一次：不再兜圈子
        error.code = 'session-expired';
      }
      throw error;
    }
    return json;
  }

  async function call({ method = 'GET', apiPath, body, timeoutMs: budget = timeoutMs, signal } = {}) {
    const target = new URL(apiPath, base + '/');
    // AAD 与签名都用「真的发出去的那条 path」：URL 归一化之后就不会和 req.url 有出入
    const request = {
      method: String(method).toUpperCase(),
      target,
      path: target.pathname + target.search,
      body,
      budgetMs: budget,
      signal,
    };
    if (mode === 'session' && !session) {
      const started = await handshake({ budgetMs: budget, signal });
      if (!started.ok) {
        noteFallback(started.reason);
        return staticCall(request);
      }
    }
    if (mode !== 'session' || !session) return staticCall(request);
    try {
      return await sessionRequest(request, false);
    } catch (error) {
      if (error?.code !== 'session-expired') throw error;
      session = null;
      const started = await handshake({ budgetMs: budget, signal });
      if (!started.ok) {
        noteFallback(started.reason);
        return staticCall(request);
      }
      // 重握手之后**还是** 410：这条路对它不通 —— 本次请求回落静态信封（决策表最后一行）。
      // 只回落这一次，不再重握手、也不再重复记 fallback 行。
      try {
        return await sessionRequest(request, true);
      } catch (error2) {
        if (error2?.code !== 'session-expired') throw error2;
        session = null;
        noteFallback('http-410');
        return staticCall(request);
      }
    }
  }

  return {
    call,
    /** 丢掉会话密钥（S2 的「把临时密钥扔掉」就是这一步） */
    forget() {
      session = null;
    },
    state: () => ({
      mode,
      sid: session?.sid ?? null,
      nextSeq: session?.nextSeq ?? 0,
      lastSeqS2C: session?.lastSeqS2C ?? 0,
      handshakes,
      fallbacks,
    }),
    /** 只有测试要它：证明「同一段密文用真会话密钥确实解得出」= S2 不是空断言 */
    sessionKeys: () => (session ? { sid: session.sid, c2s: session.c2s, s2c: session.s2c } : null),
  };
}
