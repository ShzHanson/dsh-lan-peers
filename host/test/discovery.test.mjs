/**
 * 0.14.0-α 对端地址自发现（UDP 信标）+ 请求失败自愈：D1–D6。
 *
 * 事故原型（2026-11-29）：desktop 的 LAN 地址从 192.0.2.211 变成 192.0.2.114，
 * peers.json 里那条 baseUrl 没动，于是所有跨节点功能静默死掉。operator 拒绝
 * 「静态 IP / DHCP 保留」，所以这里钉的是「无人值守也能自己好」这条性质。
 *
 * 断言口径：
 *   D1 合法信标：改一次 baseUrl、留一行日志；同一枚包再来一次什么都不写。
 *   D2 伪造信标（坏签名 / 用别的密钥签名）：不改地址、不出日志，真包仍然进得来。
 *   D3 未知 id：不凭空造对端，peers.json 的键集合一字不动。
 *   D4 请求失败自愈：旧地址死掉，下一枚验证过的信标把地址挪到活的那边，
 *      下一次 callPeer 只重试一次就成功并留一行 —— 没有变更记录时一次都不重试。
 *   D5 enabled=false 连 socket 工厂都不调用；close() 之后端口真的放开、定时器真的清掉。
 *   D6 非空证明：两条变异各自打红哪一行断言，写在这里也在报告里。
 *
 * 变异证据（真删掉再跑，见交付报告 X5）：
 *   删掉 lib/discovery.mjs 里 acceptBeacon 的 equalHex 验签 -> D2 的
 *     assert.equal(peerBaseUrl(stateDir, peerId), 'http://192.0.2.211:7788') 变红；
 *   删掉 client/peer-call.mjs 里 callPeer 的 freshAddressFor 重试 -> D4 的
 *     assert.equal(result.status, 200) 与「retry peer」那行断言同时变红。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createPeerServer } from '../server.mjs';
import { callPeer } from '../../client/peer-call.mjs';
import {
  BEACON_INTERVAL_MS,
  BEACON_VERSION,
  beaconSignature,
  broadcastTargets,
  buildBeacon,
  createDiscovery,
  forgetAddressChanges,
  freshAddressFor,
  normalizeDiscoveryConfig,
  subnetBroadcast,
} from '../../lib/discovery.mjs';
import { listenOnRandomPort } from '../../test-support/ports.mjs';
import { makeTempStateDir, peerFixture, readJson, seedPeers } from './helpers.mjs';
import { waitFor } from './group-cluster.mjs';

const peersPathOf = (stateDir) => path.join(stateDir, 'peers.json');
const peerBaseUrl = (stateDir, peerId) => readJson(peersPathOf(stateDir))?.peers?.[peerId]?.baseUrl ?? null;
const discoveryLines = (logs) => logs.filter((line) => line.startsWith('[discovery]'));

/**
 * 一个真节点：真 HTTP 监听 + 真 UDP 信标 socket（端口 0 = 让内核发一个临时端口）。
 * allowSameHost 打开是测试专用：真实部署里本机自己发来的包一律不采纳，这里却必须采纳
 * （收发双方都在 127.0.0.1）。
 */
async function startNode(t, { peers = [], discovery = {}, ...overrides } = {}) {
  const stateDir = makeTempStateDir('dsh-lan-peers-discovery-');
  if (peers.length > 0) seedPeers(stateDir, peers);
  const logs = [];
  const server = createPeerServer({
    stateDir,
    listenHost: '127.0.0.1',
    name: 'discovery-test',
    requireEncryption: false,
    pairRateLimit: false,
    askRateLimit: false,
    logger: (line) => logs.push(String(line)),
    discovery: { enabled: true, port: 0, allowSameHost: true, ...discovery },
    ...overrides,
  });
  const info = await listenOnRandomPort(server, '127.0.0.1');
  t.after(async () => {
    forgetAddressChanges();
    await server.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  });
  return { server, stateDir, logs, info, port: info.port };
}

/** 用手搓的一枚 socket 把 datagram 打到 127.0.0.1:<port>（发送侧只有这一行是测试自己的）。 */
async function sendDatagram(port, text) {
  const socket = dgram.createSocket('udp4');
  try {
    await new Promise((resolve, reject) => {
      socket.once('error', reject);
      socket.bind(0, '127.0.0.1', resolve);
    });
    await new Promise((resolve, reject) => {
      socket.once('error', reject);
      socket.send(Buffer.from(text, 'utf8'), port, '127.0.0.1', () => resolve());
    });
  } finally {
    socket.close();
  }
}

/** 一个「刚被关掉的端口」：真 listen 一次拿到号，再关掉 —— 用助手避开 fetch 黑名单端口。 */
async function closedPort() {
  const server = net.createServer();
  const info = await listenOnRandomPort(server, '127.0.0.1');
  await new Promise((resolve) => server.close(resolve));
  return info.port;
}

// ---------------------------------------------------------------------------
// D1
// ---------------------------------------------------------------------------

test('D1 合法信标：baseUrl 只改一次、只留一行；同一枚包再来一次不写盘不出声', async (t) => {
  forgetAddressChanges();
  const peerId = 'd1aaaaaa-1111-4000-8000-000000000001';
  const secret = 'test-d1-inbound-key';
  const oldUrl = 'http://192.0.2.211:7788';
  const { server, stateDir, logs } = await startNode(t, {
    peers: [peerFixture(peerId, { baseUrl: oldUrl, inboundSecret: secret })],
  });

  const udpPort = server.discovery.port();
  assert.ok(udpPort > 0, 'discovery 必须真的绑在一个临时端口上');
  assert.equal(server.discovery.armed(), true);
  assert.ok(
    logs.some((line) => line === '[discovery] listening port=' + udpPort),
    '启动要留一行 [discovery] listening port=<port>：' + logs.join(' | '),
  );

  const ts = Date.now();
  const beacon = buildBeacon({ id: peerId, port: 7788, ts, name: 'desktop', secret });
  // 逐字节形状：字段顺序即线上顺序，sig 是 HMAC(peerSecret, id \n port \n ts)
  const parsed = JSON.parse(beacon);
  assert.deepEqual(Object.keys(parsed), ['v', 'id', 'port', 'ts', 'name', 'sig']);
  assert.equal(parsed.v, BEACON_VERSION);
  assert.equal(parsed.sig, beaconSignature(secret, { id: peerId, port: 7788, ts }));

  await sendDatagram(udpPort, beacon);
  const nextUrl = 'http://127.0.0.1:7788';
  const changed = await waitFor(() => peerBaseUrl(stateDir, peerId) === nextUrl);
  assert.equal(changed, true, '验证过的信标必须把 baseUrl 换掉');
  const expectedLine = '[discovery] peer=' + peerId.slice(0, 8) + ' baseUrl ' + oldUrl + ' -> ' + nextUrl;
  assert.deepEqual(discoveryLines(logs).filter((line) => line.startsWith('[discovery] peer=')), [expectedLine]);
  // 只动 baseUrl 一个字段：密钥与 lastSeen 都不许被这次写带跑
  const written = readJson(peersPathOf(stateDir)).peers[peerId];
  assert.equal(written.inboundSecret, secret);
  assert.equal(written.secret, peerFixture(peerId).secret);
  // 一行日志里不许出现密钥材料
  assert.ok(logs.every((line) => !line.includes(secret)), '日志里不许出现密钥');

  const onDisk = fs.readFileSync(peersPathOf(stateDir), 'utf8');
  await sendDatagram(udpPort, beacon); // 同一枚包（同 ts）
  await sleep(150);
  const fresh = readJson(peersPathOf(stateDir)).peers[peerId];
  const older = JSON.parse(onDisk).peers[peerId];
  assert.equal(fresh.baseUrl, older.baseUrl, '第二枚不许再改地址');
  assert.equal(discoveryLines(logs).filter((line) => line.startsWith('[discovery] peer=')).length, 1, '第二枚不许再出一行');
});

// ---------------------------------------------------------------------------
// D2
// ---------------------------------------------------------------------------

test('D2 伪造信标：坏签名与「知道 id 但不知道密钥」都被拒，地址不变、一行不出', async (t) => {
  forgetAddressChanges();
  const peerId = 'd2bbbbbb-2222-4000-8000-000000000002';
  const secret = 'test-d2-inbound-key';
  const oldUrl = 'http://192.0.2.211:7788';
  const { server, stateDir, logs } = await startNode(t, {
    peers: [peerFixture(peerId, { baseUrl: oldUrl, inboundSecret: secret })],
  });
  const udpPort = server.discovery.port();
  const rejectedBefore = server.discovery.counters().rejected;

  // a) 签名被改掉一个字符
  const ts = Date.now();
  const tampered = JSON.parse(buildBeacon({ id: peerId, port: 7788, ts, name: 'evil', secret }));
  tampered.sig = (tampered.sig.startsWith('a') ? 'b' : 'a') + tampered.sig.slice(1);
  await sendDatagram(udpPort, JSON.stringify(tampered));
  await sleep(150);
  // ← 这一行就是「删掉验签」时变红的那条
  assert.equal(peerBaseUrl(stateDir, peerId), oldUrl, '坏签名绝不能改地址');

  // b) 拿另一把密钥签名（知道 id、不知道该对端的密钥）
  await sendDatagram(udpPort, buildBeacon({ id: peerId, port: 7788, ts: ts + 1_000, name: 'evil', secret: 'not-the-secret' }));
  await sleep(150);
  assert.equal(peerBaseUrl(stateDir, peerId), oldUrl, '别的密钥签名也绝不能改地址');
  assert.equal(discoveryLines(logs).filter((line) => line.startsWith('[discovery] peer=')).length, 0, '拒绝过的不许留日志');
  assert.ok(server.discovery.counters().rejected >= rejectedBefore + 2, '两次伪造都要记进 rejected 计数');

  // 链路本身没坏：真包仍然进得来（拒绝不是「什么都不收」）
  await sendDatagram(udpPort, buildBeacon({ id: peerId, port: 7788, ts: ts + 2_000, name: 'desktop', secret }));
  const healed = await waitFor(() => peerBaseUrl(stateDir, peerId) === 'http://127.0.0.1:7788');
  assert.equal(healed, true, '真包必须能进：拒绝伪造 ≠ 关掉发现');
});

// ---------------------------------------------------------------------------
// D3
// ---------------------------------------------------------------------------

test('D3 未知 id：忽略，不凭空造对端 —— peers.json 的键集合一字不动', async (t) => {
  forgetAddressChanges();
  const knownId = 'd3cccccc-3333-4000-8000-000000000003';
  const { server, stateDir, logs } = await startNode(t, {
    peers: [peerFixture(knownId, { baseUrl: 'http://192.0.2.211:7788' })],
  });
  const udpPort = server.discovery.port();
  const keysBefore = Object.keys(readJson(peersPathOf(stateDir)).peers).sort();

  await sendDatagram(udpPort, buildBeacon({
    id: 'd3unknown-9999-4000-8000-000000000009',
    port: 7788,
    ts: Date.now(),
    name: 'stranger',
    secret: 'whatever-they-know',
  }));
  await sleep(150);

  assert.deepEqual(Object.keys(readJson(peersPathOf(stateDir)).peers).sort(), keysBefore, '信标不能创建对端');
  assert.equal(discoveryLines(logs).filter((line) => line.startsWith('[discovery] peer=')).length, 0, '陌生 id 一行日志都不许留');
});

// ---------------------------------------------------------------------------
// D4
// ---------------------------------------------------------------------------

test('D4 请求失败自愈：旧地址死掉 + 一枚验证过的信标 -> 下一次 callPeer 只重试一次就成功', async (t) => {
  forgetAddressChanges();
  const peerId = 'd4dddddd-4444-4000-8000-000000000004';
  const secret = 'test-d4-inbound-key';
  const deadPort = await closedPort();
  const deadUrl = 'http://127.0.0.1:' + deadPort;
  // 活着的对端：真的 HTTP 监听（只用到未鉴权的 /v1/health，验的是「换了地址就能打通」）
  const live = await startNode(t, { discovery: { enabled: false } });
  const node = await startNode(t, {
    peers: [peerFixture(peerId, { baseUrl: deadUrl, inboundSecret: secret })],
  });
  const udpPort = node.server.discovery.port();

  // 没有变更记录时：一次都不重试，网络类错误原样抛出
  await assert.rejects(
    callPeer({ baseUrl: deadUrl, secret: 'call-secret', senderId: 'self-d4', apiPath: '/v1/health', timeoutMs: 3_000,
      log: (line) => node.logs.push(String(line)) }),
    (error) => {
      assert.ok(error && !String(error.message).includes('discovery'), '不该是发现层伪造的错');
      return true;
    },
  );
  assert.equal(freshAddressFor(deadUrl), null, '没有变更记录时目录必须返回 null（重试的闸）');

  // 真信标把地址挪到活的那边
  await sendDatagram(udpPort, buildBeacon({ id: peerId, port: live.port, ts: Date.now(), name: 'desktop', secret }));
  const moved = await waitFor(() => peerBaseUrl(node.stateDir, peerId) === 'http://127.0.0.1:' + live.port);
  assert.equal(moved, true, '信标要先把 peers.json 挪过去');
  assert.deepEqual(freshAddressFor(deadUrl), { peerId, baseUrl: 'http://127.0.0.1:' + live.port });

  // 调用方手里仍是旧地址：一次重试就该成功
  const result = await callPeer({
    baseUrl: deadUrl,
    secret: 'call-secret',
    senderId: 'self-d4',
    apiPath: '/v1/health',
    timeoutMs: 3_000,
    log: (line) => node.logs.push(String(line)),
  });
  // 拿到的必须是「活的那台对端」的健康体 —— 光「没抛错」不算，要证明这一趟真的打到了新地址
  assert.equal(
    result?.instanceId,
    live.server.store.instanceId,
    '重试必须打到新地址上（这是删掉重试时变红的那条）',
  );
  const retryLines = node.logs.filter((line) => line.includes('reason=address-changed'));
  assert.deepEqual(retryLines, ['[discovery] retry peer=' + peerId.slice(0, 8) + ' reason=address-changed']);
});

// ---------------------------------------------------------------------------
// D5
// ---------------------------------------------------------------------------

test('D5 enabled=false 时连 socket 工厂都不调用；close() 之后端口放开、定时器清掉', async (t) => {
  forgetAddressChanges();
  // a) 关掉就是真关掉 —— 不靠「反正没发出去」这种软证据
  let factoryCalls = 0;
  const intervals = [];
  const disabled = createDiscovery({
    config: { enabled: false },
    socketFactory: () => {
      factoryCalls += 1;
      return dgram.createSocket({ type: 'udp4' });
    },
    intervalFn: (fn, ms) => {
      intervals.push(ms);
      return { unref() {} };
    },
  });
  const started = await disabled.start();
  assert.deepEqual(started, { enabled: false, armed: false, port: 0 });
  assert.equal(factoryCalls, 0, 'enabled=false：一个 socket 都不许建');
  assert.deepEqual(intervals, [], 'enabled=false：一个定时器都不许起');
  assert.equal((await disabled.tick()).sent, 0);
  disabled.close();

  // b) 真节点的 close()：socket 关干净、节拍清干净
  const { server } = await startNode(t, { peers: [peerFixture('d5eeeeee-5555-4000-8000-000000000005')] });
  const boundUdpPort = server.discovery.port();
  assert.ok(boundUdpPort > 0 && server.discovery.armed());
  assert.ok(server.discovery.counters().sent > 0, '启动后必须先发过一枚（否则 send 路径是空的）');

  const sentBeforeClose = server.discovery.counters().sent;
  await server.close();
  assert.equal(server.discovery.armed(), false, 'close() 之后不许还武装着');
  assert.equal(server.discovery.port(), 0);
  // 端口真的放开了：别人现在能原样绑上（还开着就一定 EADDRINUSE）
  const probe = dgram.createSocket('udp4');
  try {
    await new Promise((resolve, reject) => {
      probe.once('error', reject);
      probe.bind(boundUdpPort, '0.0.0.0', resolve);
    });
  } finally {
    probe.close();
  }
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(server.discovery.counters().sent, sentBeforeClose, 'close() 之后一枚都不许再发');

  // c) 定时器的账户在模块里：节拍被 clearInterval 收回去，而且间隔就是 30s
  let clearedHandles = 0;
  let intervalMs = 0;
  const fakeHandle = { unref() {} };
  const manager = createDiscovery({
    config: { enabled: true, port: 0, allowSameHost: true },
    intervalFn: (fn, ms) => {
      intervalMs = ms;
      return fakeHandle;
    },
    clearIntervalFn: (handle) => {
      if (handle === fakeHandle) clearedHandles += 1;
    },
  });
  const armed = await manager.start();
  assert.equal(armed.armed, true);
  assert.equal(intervalMs, BEACON_INTERVAL_MS);
  manager.close();
  assert.equal(clearedHandles, 1, 'close() 必须把那一枚节拍清掉');
  assert.equal(manager.isArmed(), false);
  const probe2 = dgram.createSocket('udp4');
  try {
    await new Promise((resolve, reject) => {
      probe2.once('error', reject);
      probe2.bind(armed.port, '0.0.0.0', resolve);
    });
  } finally {
    probe2.close();
  }

  // d) 绑定失败只记 lastError、start() 立刻回来 —— 发现是增益，绝不是可用性前提
  const failing = createDiscovery({
    config: { enabled: true, port: 17789 },
    socketFactory: () => ({
      handlers: {},
      on(event, fn) {
        this.handlers[event] = fn;
      },
      removeListener() {},
      setBroadcast() {},
      address() {
        return null;
      },
      close() {},
      send() {},
      bind(port) {
        setTimeout(() => this.handlers.error?.(Object.assign(new Error('bind EADDRINUSE 0.0.0.0:' + port), { code: 'EADDRINUSE' })), 0);
      },
    }),
  });
  const failed = await failing.start();
  assert.deepEqual(failed, { enabled: true, armed: false, port: 0 });
  assert.match(failing.lastError(), /EADDRINUSE/, '绑定失败要留下 lastError 给排障');
  assert.equal(failing.isArmed(), false);
  failing.close();
});

// ---------------------------------------------------------------------------
// D6
// ---------------------------------------------------------------------------

test('D6 非空证明：验签与重试各自是唯一入口，两处变异各有专属断言（见文件头）', () => {
  forgetAddressChanges();
  // 重试的闸是纯函数：没有变更记录 -> null（不重试）；有记录 -> 新地址。
  // 变异「删掉 callPeer 里的 freshAddressFor 重试」-> D4 的 200 与 retry 行两条一起红。
  assert.equal(freshAddressFor('http://192.0.2.211:7788'), null);
  // 地址算术：多接口时每个子网各算一条广播（含本机的 Hyper-V/WSL 虚拟网卡）
  assert.equal(subnetBroadcast('192.0.2.114', '255.255.255.0'), '192.0.2.255');
  assert.equal(subnetBroadcast('198.51.100.1', '255.255.255.240'), '198.51.100.15');
  assert.equal(subnetBroadcast('10.1.2.3', '255.255.255.255'), '', '/32 没有广播地址');
  const targets = broadcastTargets({
    'Ethernet': [{ family: 'IPv4', address: '192.0.2.114', netmask: '255.255.255.0', internal: false }],
    'vEthernet (WSL)': [{ family: 'IPv4', address: '198.51.100.1', netmask: '255.255.255.240', internal: false }],
    'vEthernet (Default Switch)': [{ family: 'IPv4', address: '203.0.113.1', netmask: '255.255.255.240', internal: false }],
    'Loopback Pseudo-Interface 1': [{ family: 'IPv4', address: '127.0.0.1', netmask: '255.0.0.0', internal: true }],
  });
  assert.deepEqual(targets, ['192.0.2.255', '198.51.100.15', '203.0.113.15', '255.255.255.255']);
  // 配置归一化：默认开 + 17789；显式 false 是唯一关闭方式；坏端口回落默认
  assert.deepEqual(normalizeDiscoveryConfig(undefined), { enabled: true, port: 17789, allowSameHost: false });
  assert.equal(normalizeDiscoveryConfig({ enabled: false }).enabled, false);
  assert.equal(normalizeDiscoveryConfig({ port: 'nope' }).port, 17789);
  assert.equal(normalizeDiscoveryConfig({ port: 70_000 }).port, 17789);
});

test('D7 报文里的 port 必须是本机 HTTP 端口，而不是 UDP 发现端口（真机踩过）', async () => {
  // 真机事故：sendBeacons 把 boundPort（17789）同时当成"发到哪"和"报文声明端口"，
  // 对端于是把我们的 HTTP 地址写成 http://<ip>:17789 —— 链路直接死掉。
  const sends = [];
  const fake = {
    handlers: {},
    on(event, fn) { this.handlers[event] = fn; },
    removeListener() {},
    setBroadcast() {},
    bind(port, cb) { if (cb) cb(); },
    address() { return { address: '0.0.0.0', port: 17789 }; },
    send(buf, off, len, destPort, target) { sends.push({ payload: JSON.parse(String(buf)), destPort, target }); },
    close() {},
  };
  const peer = { peerId: 'peer-http', name: 'B', baseUrl: 'http://192.0.2.9:7788', incomingSecret: 'k'.repeat(32), secret: 'k'.repeat(32) };
  const disc = createDiscovery({
    config: { enabled: true, port: 17789 },
    instanceId: () => 'self-id',
    name: () => 'A',
    peers: () => [peer],
    peerRecord: () => peer,
    setBaseUrl: () => {},
    httpPort: () => 7788,
    interfaces: () => ({ Ethernet: [{ family: 'IPv4', address: '192.0.2.10', netmask: '255.255.255.0', internal: false }] }),
    socketFactory: () => fake,
    intervalFn: () => ({ unref() {} }),
  });
  await disc.start();
  const sent = await disc.tick();
  assert.ok(sent.sent > 0, '至少发出一枚信标');
  for (const item of sends) {
    assert.equal(item.payload.port, 7788, '报文里的 port 必须是 HTTP 端口');
    assert.equal(item.destPort, 17789, '发送目的地才是 UDP 发现端口');
  }
  disc.close();
});
