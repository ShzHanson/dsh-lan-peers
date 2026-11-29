// dsh-lan-peers · 对端地址自发现（UDP 信标）+ 地址变更目录。
//
// 为什么需要它（2026-11-29 真机事故）：desktop 的 LAN 地址换了（192.0.2.211 ->
// 192.0.2.114），peers.json 里那条 baseUrl 仍是旧地址，advertiseBaseUrl 又是写死的
// 配置值 —— 所有跨节点功能静默死掉。operator 明确拒绝「静态 IP / DHCP 保留」这类要人
// 参与的办法，所以每个节点自己周期性广播一枚**已签名**的小包，收到的一方只按一条判据
// 决定要不要改地址：**发送者证明自己知道该对端的密钥**。
//
// 协议 v1（一个 JSON 文本 datagram，<= 512 字节，字段顺序即字节序）：
//   { "v":1, "id":<instanceId>, "port":<httpPort>, "ts":<epochMs>, "name":<displayName>, "sig":<hex> }
//   sig = HMAC-SHA256(peerSecret, id + "\n" + port + "\n" + ts)
// 每个已知对端一枚包（peerSecret = 本端发给该对端时用的那把）。
//
// 为什么选「逐对端签名广播」而不是「一枚无签名广播 + 单播签名回应」：
//   1 没有回程状态机：无 pending 表、无超时、无放大面 —— 陌生人发的包绝不会触发我们发包；
//   2 验签是纯函数：收一枚包只需要 HMAC + 时间窗，不需要先往返一次；
//   3 判据唯一：一次接受/拒绝都能在一条日志里说清。
//   代价是每 30 秒 N 枚小包而不是 1 枚，N = 已配对的对端数（个位数）。
//
// 两个坐标轴上的硬约束：
//   · 零运行时依赖（node:dgram / node:os / node:crypto）；
//   · 关停纪律：socket、定时器全部 unref()，close() 之后一枚不许再发、一行日志不许再出。
import dgram from 'node:dgram';
import os from 'node:os';
import { createHmac, timingSafeEqual } from 'node:crypto';

export const DEFAULT_DISCOVERY_PORT = 17789;
export const BEACON_VERSION = 1;
/** 每 30 秒一发（启动时先发一发）。 */
export const BEACON_INTERVAL_MS = 30_000;
/** 时钟窗：超出这个漂移的 ts 一律不采纳（绝对时间窗，不做跨机时钟同步）。 */
export const BEACON_TS_WINDOW_MS = 120_000;
/** 一枚信标的上界：超过就不解析（防止有人用大包把我们打成解析器）。 */
export const MAX_BEACON_BYTES = 512;
/** 地址变更目录的条目上限：只有「确实变过的那几个旧地址」会进来。 */
const MAX_ADDRESS_CHANGES = 64;

/**
 * discovery 配置归一化：与其它选项同一条路 —— 非法值回落默认、绝不抛错。
 *   enabled       默认 true；显式 false 时**一个 socket、一个定时器都不起**（air-gapped 部署）
 *   port          绑定端口 = 目标端口（所有节点用同一个口才可能互相看见）；0 = 让内核发一个
 *                 临时端口（只为测试/同机多实例；真实部署一律 17789）
 *   allowSameHost 默认 false：同一台机器自己发来的信标一律不采纳（见 isOwnAddress 的判断）
 */
export function normalizeDiscoveryConfig(raw) {
  const value = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const wanted = Number(value.port);
  const port = Number.isInteger(wanted) && wanted >= 0 && wanted <= 65_535 ? wanted : DEFAULT_DISCOVERY_PORT;
  return {
    enabled: value.enabled !== false,
    port,
    allowSameHost: value.allowSameHost === true,
  };
}

// ---- 地址算术 --------------------------------------------------------------

function ipv4Octets(value) {
  const parts = String(value ?? '').trim().split('.');
  if (parts.length !== 4) return null;
  const octets = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet < 0 || octet > 255) return null;
    octets.push(octet);
  }
  return octets;
}

const ipv4String = (octets) => octets.join('.');

/**
 * 子网广播地址 = ip | ~mask。掩码不可解析、或算出「广播=自己」（/31 /32，Hyper-V 默认
 * 交换机上常见）时返回 '' —— 那种情况下发了也没人收，调用方改用 255.255.255.255。
 */
export function subnetBroadcast(address, netmask) {
  const ip = ipv4Octets(address);
  const mask = ipv4Octets(netmask);
  if (!ip || !mask) return '';
  const broadcast = ip.map((octet, index) => (octet & mask[index]) | (0xff & ~mask[index]));
  if (ipv4String(broadcast) === ipv4String(ip)) return '';
  return ipv4String(broadcast);
}

/**
 * 发送目标 = 每张 up 且非 internal 的 IPv4 网卡各自的子网广播 + 255.255.255.255 兜底。
 *
 * 虚拟网卡（这台机器上的 198.51.100.1 / 203.0.113.1 是 Hyper-V 与 WSL）在这里**不是**
 * 被过滤，而是被如实当作一条链路：它们各自的广播域里可能真的坐着另一个节点（guest）。
 * 错的地址不会被写进 peers.json —— 因为地址不是从网卡表里挑的，而是从「真的收到了哪枚包」
 * 倒推的（见 acceptBeacon），虚拟链路的包根本到不了物理 LAN 上的伙伴。
 */
export function broadcastTargets(interfaces = os.networkInterfaces()) {
  const targets = new Set();
  for (const name of Object.keys(interfaces ?? {}).sort()) {
    for (const entry of interfaces[name] ?? []) {
      if (!entry) continue;
      if (entry.family !== 'IPv4' && entry.family !== 4) continue;
      if (entry.internal === true) continue;
      const octets = ipv4Octets(entry.address);
      if (!octets) continue;
      // 169.254/16 是 APIPA：那条链路上不存在配过对的伙伴
      if (octets[0] === 169 && octets[1] === 254) continue;
      const broadcast = subnetBroadcast(entry.address, entry.netmask);
      if (broadcast !== '') targets.add(broadcast);
    }
  }
  targets.add('255.255.255.255');
  return [...targets].sort();
}

/** 本机地址集合的指纹：只要有一张网卡换了地址/掩码/上下线，这一串就变。 */
export function addressSetFingerprint(interfaces = os.networkInterfaces()) {
  const rows = [];
  for (const name of Object.keys(interfaces ?? {}).sort()) {
    for (const entry of interfaces[name] ?? []) {
      if (!entry) continue;
      if (entry.family !== 'IPv4' && entry.family !== 4) continue;
      if (entry.internal === true) continue;
      rows.push(name + '|' + String(entry.address ?? '') + '|' + String(entry.netmask ?? ''));
    }
  }
  return rows.join(',');
}

/** 本机全部 IPv4（含回环）：用来认「这枚包其实是我自己发的」。 */
export function localAddresses(interfaces = os.networkInterfaces()) {
  const found = new Set();
  for (const name of Object.keys(interfaces ?? {})) {
    for (const entry of interfaces[name] ?? []) {
      if (!entry) continue;
      if (entry.family !== 'IPv4' && entry.family !== 4) continue;
      found.add(String(entry.address ?? ''));
    }
  }
  return found;
}

// ---- 信标 ----------------------------------------------------------------

/** sig = HMAC-SHA256(peerSecret, id + '\n' + port + '\n' + ts)，hex 小写。 */
export function beaconSignature(secret, { id, port, ts } = {}) {
  return createHmac('sha256', Buffer.from(String(secret ?? ''), 'utf8'))
    .update(String(id) + '\n' + String(port) + '\n' + String(ts), 'utf8')
    .digest('hex');
}

/**
 * 组装一枚信标（纯函数，便于逐字节断言）。
 * 字段顺序固定：v, id, port, ts, name, sig —— JSON 里出现的顺序就是线上字节顺序。
 */
export function buildBeacon({ id, port, ts, name = '', secret = '' } = {}) {
  const payload = {
    v: BEACON_VERSION,
    id: String(id ?? ''),
    port: Number(port),
    ts: Number(ts),
    name: String(name ?? '').slice(0, 64),
  };
  return JSON.stringify({ ...payload, sig: beaconSignature(secret, payload) });
}

function equalHex(expected, actual) {
  const left = Buffer.from(String(expected), 'utf8');
  const right = Buffer.from(String(actual), 'utf8');
  if (left.length !== right.length || left.length === 0) return false;
  return timingSafeEqual(left, right);
}

// ---- 地址变更目录（进程级）-------------------------------------------------
//
// callPeer() 只拿到一个 baseUrl，不知道那是哪位对端。所以「旧 baseUrl -> 现在在哪儿」
// 单独记一张表：验签通过并落盘之后写一条，请求失败时按旧地址反查。

const addressChanges = new Map();
const currentByPeer = new Map();
let registryLogger = null;

export function normalizeBaseUrl(value) {
  return String(value ?? '').trim().replace(/\/+$/, '');
}

/** 记一条「这个旧地址现在是那个新地址」（老地址/新地址都归一化）。 */
export function rememberAddressChange({ peerId, from, to } = {}) {
  const id = String(peerId ?? '');
  const next = normalizeBaseUrl(to);
  if (id === '' || next === '') return null;
  currentByPeer.set(id, next);
  const previous = normalizeBaseUrl(from);
  if (previous !== '' && previous !== next) {
    addressChanges.delete(previous);
    addressChanges.set(previous, { peerId: id });
  }
  while (addressChanges.size > MAX_ADDRESS_CHANGES) {
    addressChanges.delete(addressChanges.keys().next().value);
  }
  return { peerId: id, baseUrl: next };
}

/**
 * 旧 baseUrl -> 现在该打的地址。没有变更记录、或记录已经就是同一个地址时返回 null
 * （调用方据此「不重试」，这正是防止重试循环的那道闸）。
 */
export function freshAddressFor(baseUrl) {
  const current = normalizeBaseUrl(baseUrl);
  if (current === '') return null;
  const hit = addressChanges.get(current);
  if (!hit) return null;
  const next = currentByPeer.get(hit.peerId);
  if (!next || next === current) return null;
  return { peerId: hit.peerId, baseUrl: next };
}

export function forgetAddressChanges() {
  addressChanges.clear();
  currentByPeer.clear();
}

/** 插件实例的日志口：callPeer 自己没拿到 log 时，重试那一行仍要落到这里。 */
export function setDiscoveryLogger(fn) {
  registryLogger = typeof fn === 'function' ? fn : null;
}

export function logDiscoveryLine(line) {
  if (!registryLogger) return;
  try {
    registryLogger(String(line));
  } catch {}
}

/** peer=<8>：日志里只露 8 位，够对上 peers.json，又不把整枚 id 摊在日志里。 */
export function shortPeerId(peerId) {
  return String(peerId ?? '').slice(0, 8);
}

// ---- 管理器 --------------------------------------------------------------

/**
 * 信标管理器。所有外部依赖都是注入的（store / 时钟 / 网卡表 / socket 工厂），
 * 所以「收一枚包会怎么写盘」可以脱开网络验，而「真 socket 能不能收」又能真验。
 */
export function createDiscovery({
  config = {},
  logger = null,
  now = Date.now,
  instanceId = () => '',
  name = () => '',
  peers = () => [],
  peerRecord = () => null,
  setBaseUrl = () => null,
  httpPort = () => 0,
  interfaces = () => os.networkInterfaces(),
  socketFactory = () => dgram.createSocket({ type: 'udp4', reuseAddr: true }),
  intervalMs = BEACON_INTERVAL_MS,
  intervalFn = (fn, ms) => setInterval(fn, ms),
  clearIntervalFn = (handle) => clearInterval(handle),
} = {}) {
  const settings = normalizeDiscoveryConfig(config);
  const emit = (line) => {
    if (typeof logger !== 'function') return;
    try {
      logger(String(line));
    } catch {}
  };

  let socket = null;
  let timer = null;
  let boundPort = 0;
  let armed = false;
  let lastError = null;
  let lastFingerprint = '';
  let loggerAttached = false;
  const lastAcceptedTs = new Map();
  const counters = { sent: 0, received: 0, accepted: 0, rejected: 0, changed: 0 };

  const ownAddresses = () => localAddresses(interfaces());

  function stopSocket() {
    armed = false;
    if (timer !== null) {
      try {
        clearIntervalFn(timer);
      } catch {}
      timer = null;
    }
    const closing = socket;
    socket = null;
    boundPort = 0;
    if (closing) {
      try {
        closing.removeListener('message', onDatagram);
      } catch {}
      try {
        closing.close();
      } catch {}
    }
  }

  function sendBeacons(reason) {
    if (!armed || !socket) return 0;
    // 两个端口必须分开：destPort 是**发到哪**（所有节点共用的发现端口），
    // advertised 是报文里声明的**本机 HTTP 端口**（对端据此拼 baseUrl）。
    // 之前把两者混成一个，对端会把我们的 HTTP 地址写成 17789，直接把链路打死。
    const destPort = Number(boundPort) || 0;
    if (destPort <= 0) return 0;
    const advertised = Number(httpPort && httpPort());
    if (!Number.isInteger(advertised) || advertised < 1 || advertised > 65_535) return 0;
    const id = String(instanceId() ?? '');
    if (id === '') return 0;
    const list = Array.isArray(peers()) ? peers() : [];
    // 没有伙伴就没有能验签的接收方：一枚包都不必发（新装的机器上零流量）
    if (list.length === 0) return 0;
    const ts = Number(now()) || Date.now();
    const displayName = String(name() ?? '').slice(0, 64);
    const targets = broadcastTargets(interfaces());
    let sent = 0;
    for (const peer of list) {
      const record = peerRecord(peer?.peerId) ?? peer ?? {};
      const secret = [record.secret, record.inboundSecret]
        .find((value) => typeof value === 'string' && value !== '');
      if (!secret) continue;
      const datagram = Buffer.from(buildBeacon({ id, port: advertised, ts, name: displayName, secret }), 'utf8');
      for (const target of targets) {
        try {
          socket.send(datagram, 0, datagram.length, destPort, target, () => {});
          sent += 1;
        } catch {}
      }
    }
    counters.sent += sent;
    void reason;
    return sent;
  }

  /**
   * 收包 -> 判据。返回 { ok, reason, changed } 只为可观测（日志口径是唯一对外承诺）。
   * 顺序有意义：先看这是不是本机自己/已知对端，再验签，最后才比较地址 ——
   * 未知来源与坏签名**一行日志都不出**（绝不把无关主机的地址写进日志）。
   */
  function acceptBeacon(payload, rinfo) {
    const reject = (reason) => {
      counters.rejected += 1;
      return { ok: false, reason, changed: false };
    };
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return reject('malformed');
    if (Number(payload.v) !== BEACON_VERSION) return reject('version');
    const id = String(payload.id ?? '');
    if (id === '' || id === String(instanceId() ?? '')) return reject('self');
    const port = Number(payload.port);
    if (!Number.isInteger(port) || port < 1 || port > 65_535) return reject('port');
    const ts = Number(payload.ts);
    if (!Number.isFinite(ts)) return reject('ts');
    if (Math.abs(Number(now()) - ts) > BEACON_TS_WINDOW_MS) return reject('stale');
    const sig = String(payload.sig ?? '').toLowerCase();
    if (sig === '') return reject('unsigned');
    const peer = peerRecord(id);
    // 未知 id 一律忽略：信标**不能**凭空造出一个对端（配对是唯一入口）
    if (!peer) return reject('unknown-peer');
    const seen = lastAcceptedTs.get(id);
    if (seen !== undefined && ts <= seen) return reject('replayed');
    const secrets = [peer.inboundSecret, peer.secret]
      .filter((value) => typeof value === 'string' && value !== '');
    const verified = secrets.some((secret) => equalHex(beaconSignature(secret, { id, port, ts }), sig));
    if (!verified) return reject('bad-signature');
    const source = String(rinfo?.address ?? '');
    if (!ipv4Octets(source)) return reject('source');
    // 同一台机器自己发来的包（回环、本机任何一张网卡的地址）：不采纳。
    // 同机对端的地址本来就是 peers.json 里写死的那份，不会因为 DHCP 变；而这条规则
    // 恰好让测试里的同一个进程/同一台机器互不污染。
    if (!settings.allowSameHost && ownAddresses().has(source)) return reject('same-host');
    lastAcceptedTs.set(id, ts);
    counters.accepted += 1;
    const next = 'http://' + source + ':' + port;
    const current = normalizeBaseUrl(peer.baseUrl);
    if (current === next) return { ok: true, reason: 'unchanged', changed: false };
    // 只走 store 的单字段写口（不手写 peers.json）：密钥、addedAt、lastSeen 一概不动
    setBaseUrl(id, next);
    rememberAddressChange({ peerId: id, from: current, to: next });
    counters.changed += 1;
    emit('[discovery] peer=' + shortPeerId(id) + ' baseUrl ' + (current === '' ? '-' : current) + ' -> ' + next);
    return { ok: true, reason: 'updated', changed: true };
  }

  function onDatagram(raw, rinfo) {
    counters.received += 1;
    if (!armed) return;
    if (!raw || raw.length === 0 || raw.length > MAX_BEACON_BYTES) {
      counters.rejected += 1;
      return;
    }
    let payload = null;
    try {
      payload = JSON.parse(raw.toString('utf8'));
    } catch {
      counters.rejected += 1;
      return;
    }
    acceptBeacon(payload, rinfo);
  }

  async function start() {
    if (!settings.enabled) return { enabled: false, armed: false, port: 0 };
    if (armed) return { enabled: true, armed: true, port: boundPort };
    lastError = null;
    let sock = null;
    try {
      sock = socketFactory();
    } catch (error) {
      lastError = String(error?.message ?? error);
      return { enabled: true, armed: false, port: 0 };
    }
    socket = sock;
    let settle = () => {};
    const ready = new Promise((resolve) => {
      settle = resolve;
    });
    sock.on('message', onDatagram);
    sock.on('error', (error) => {
      lastError = String(error?.code ?? '') + (error?.code ? ': ' : '') + String(error?.message ?? error);
      // 绑定阶段就失败（端口被别的实例占着）：这门就关着，不阻塞 HTTP 监听。
      // 已经跑起来之后的偶发错误（Windows 上 UDP 的 ICMP 反噬）只记 lastError，不停机。
      if (!armed) {
        stopSocket();
        settle();
      }
    });
    try {
      sock.bind(settings.port, () => {
        try {
          sock.setBroadcast(true);
        } catch {}
        let address = null;
        try {
          address = typeof sock.address === 'function' ? sock.address() : null;
        } catch {}
        boundPort = Number(address?.port) || 0;
        armed = true;
        lastFingerprint = addressSetFingerprint(interfaces());
        setDiscoveryLogger(logger);
        loggerAttached = true;
        emit('[discovery] listening port=' + boundPort);
        sendBeacons('startup');
        timer = intervalFn(() => {
          void tick();
        }, intervalMs);
        if (timer && typeof timer.unref === 'function') timer.unref();
        settle();
      });
    } catch (error) {
      lastError = String(error?.message ?? error);
      stopSocket();
      settle();
    }
    await ready;
    return { enabled: true, armed, port: boundPort };
  }

  /**
   * 一个节拍：先比地址集合指纹，再发信标。
   * 地址变了 = 当场发（并且节拍从这一刻重新计时，不再是「再等 30 秒」）。
   */
  async function tick(reason = 'interval') {
    if (!armed) return { sent: 0, changed: false };
    const fingerprint = addressSetFingerprint(interfaces());
    const changed = fingerprint !== lastFingerprint;
    if (changed) lastFingerprint = fingerprint;
    const sent = sendBeacons(changed ? 'address-changed' : String(reason ?? 'interval'));
    if (changed) {
      if (timer !== null) {
        try {
          clearIntervalFn(timer);
        } catch {}
      }
      timer = intervalFn(() => {
        void tick();
      }, intervalMs);
      if (timer && typeof timer.unref === 'function') timer.unref();
    }
    return { sent, changed };
  }

  function close() {
    stopSocket();
    lastAcceptedTs.clear();
    if (loggerAttached && registryLogger === logger) setDiscoveryLogger(null);
    loggerAttached = false;
  }

  return {
    start,
    close,
    tick: (reason) => tick(reason ?? 'manual'),
    // 可观测面（不含任何密钥）：排障与断言都走这里
    isArmed: () => armed,
    port: () => boundPort,
    lastError: () => lastError,
    counters: () => ({ ...counters }),
    acceptBeacon,
    settings: () => ({ ...settings }),
  };
}
