# ZCode × dsh-lan-peers 对接指南

> **给谁看**：在 ZCode 仓库里干活的 agent。你有 ZCode 源码，**没有** dsh-lan-peers 的源码 —— 本文件是你唯一的对方契约来源。
> **你要做的**：让 ZCode 侧成为一台**可被派单的对端节点**（我们发请求、你收请求、驱动 ZCode 跑一轮、把答复交回）。
> **方向**：**我们是客户端**，`POST /v1/ask` 由我们发给你。所以你要实现的是第 3–5 节描述的**服务端**。

---

## 1. 范围

实现一个本机进程（或 ZCode 宿主内模块），它：

1. 监听一个 TCP 端口，提供 `/v1/health`、`/v1/pair`、`/v1/pair/confirm`、`/v1/ask`、`/v1/answer` 五个端点；
2. 按第 3 节做**签名 + 信封加密 + 会话层**（三层缺一层都会被 400/401 拒）；
3. 收到 `ask` 后用 ZCode 自己的协议跑一轮，把最终文本交给 `answer` 轮询（字段见第 6 节，已核实到源码行）。

不需要实现：群 `/v1/group/*`、文件 `/v1/file/*`、私聊 `/v1/dm/*`、SSE `/v1/events`（可选优化）。

---

## 2. 要持久化的东西

| 键 | 说明 |
|---|---|
| `instanceId` | 你自己生成、**一经生成不再变**的 id；协议里的 `peerId` 就是它 |
| `name` | 显示名（≤200） |
| 每对端 `{ peerId, name, baseUrl }` | 配对后记下对方 |
| 每对端 `secret` | **你 → 对方**签名用的 key（配对时你生成、交给对方） |
| 每对端 `inboundSecret` | **对方 → 你**签名用的 key（配对时对方给你，或你回给对方） |

> 两把 key 必须分开存。用错方向 = 永远 401 `bad-signature`。

---

## 3. 三层传输

### 3.1 签名（除 `/v1/health` 外所有 `/v1/*` 必带）

```
X-Peer-Id:    <发送方 instanceId>
X-Peer-Ts:    <毫秒时间戳，十进制>
X-Peer-Nonce: <16 字节随机数的 hex，单次使用>
X-Peer-Sign:  base64url(HMAC-SHA256(key, canonical))
```

**canonical = 五行，用换行符连接，末尾不加换行**：

```
METHOD             ← 大写，如 POST
path               ← 原样的 req.url：含 query，不含 scheme/host（例 /v1/answer?sessionId=abc&waitMs=20000）
X-Peer-Ts          ← 原字符串
X-Peer-Nonce       ← 原字符串
sha256hex(rawBody) ← 对发出去的那串字节求 sha256；空体用 sha256("") = e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855
```

**三条铁律**：
1. 签名对象**永远是明文**：加密过的请求，签名要对**加密前**的明文 JSON 算。
2. `path` 用**真正发出去的那条**（含 query）；用解码后的 path 拼 → 401。
3. key 默认按 **utf8 字节**直接当 HMAC key（不要 base64 解码）；HMAC 输出 **base64url**（不是 hex）。

**校验顺序与错误**：

| 顺序 | 条件 | 返回 |
|---|---|---|
| 1 | 缺任一 header / ts 非数字 / 签名不符 | 401 `{"error":"bad-signature"}` |
| 2 | 时钟偏差超过 60 秒 | 401 `{"error":"clock-skew"}` |
| 3 | nonce 在 120 秒窗口内见过 | 401 `{"error":"replay"}` |
| 4 | `x-peer-id` 不在 peers 表 | 401 `{"error":"unknown-peer"}` |

nonce 缓存 120 秒过期即可（按时间淘汰，无容量上限要求）。

### 3.2 信封加密 v1（`x-peer-enc: v1`）

- HKDF-SHA256：ikm = key 的 utf8 字节 · salt = `dsh-lan-peers/v1` · info = `dsh-lan-peers/body-encryption/v1` · 输出 32 字节
- 算法 **AES-256-GCM，无 AAD**
- 线上值 = `base64url(nonce(12 随机) ‖ ciphertext ‖ tag(16))`

**请求体**：整条 body 就是那串 base64url（不是 JSON 包装）。
**响应体（成功）**：`{"enc":"v1","data":"<base64url(...)>"}`。

> ⚠️ v1 路径上**只要请求体解得开，401/403/429 的响应体也照样包 `{enc:"v1",data}`**。只有「没带信封 / 解不开」那几种错误是明文。

`ask`、`answer`、`session/hello` 强制带（我们默认 requireEncryption 开）。**空体请求（`GET /v1/answer`）仍必须带 `x-peer-enc` 头**，0 字节体原样接受。

| 情形 | 返回 |
|---|---|
| 该带没带 | 400 `{"error":"encryption-required"}` |
| 带了但解不开 | 400 `{"error":"bad-encryption"}` |
| body 不是 JSON 对象 | 400 `{"error":"bad-request"}` |
| 超 1 MiB | 413 `{"error":"payload-too-large"}` |

### 3.3 会话层 v2（前向保密，可选但建议）

**握手** `POST /v1/session/hello`，走 v1 信封 + 静态签名。明文请求：

```json
{ "eph": "<base64url，32 字节裸 X25519 公钥>", "cnonce": "<base64url，32 字节随机>" }
```

200 响应（**仍用 v1 信封加密**）：

```json
{ "ok": true, "sid": "<base64url 12 字节 = 16 字符>", "eph": "<base64url 32 字节>", "snonce": "<base64url 32 字节>" }
```

形状不对 → 400 `{"error":"bad-session-hello"}`；会话表满/关停 → 503 `{"error":"session-unavailable"}`。

**派生**：ikm = `X25519(你的临时私钥, 对方 32 字节裸公钥)` · salt = `cnonce ‖ snonce`（64 字节）· info = `lan-peers/session/v1` · 输出 64 字节 → c2s = okm[0..32)、s2c = okm[32..64)。

**之后的请求头**（在 4 个签名头之外再加 3 个）：

```
x-peer-enc:     v2
x-peer-session: <sid>
x-peer-seq:     <每方向单调递增整数，1 <= seq <= 2^48-1>
```

- **v2 请求体 = `base64url(ciphertext ‖ tag)`，没有 nonce 前缀**（与 v1 不同！）
- nonce = 12 字节：前 4 字节恒 0，后 8 字节是 seq 的大端编码
- AAD = 方法 + 换行 + path(含 query) + 换行 + X-Peer-Ts（三行）
- **v2 请求仍必须带完整五行签名头**（对解密后的明文算）
- **GET/HEAD 空体也占一个 seq**
- **seq 只在解密成功后推进**（先判定、后记账）

**响应封装**：`{"enc":"v2","sid":"<sid>","seq":<s2c 自增>,"data":"<base64url(ct‖tag)>"}`；AAD = `s2c + 换行 + sid + 换行 + seq`。
**失败体一律明文**（4xx/5xx 不封 v2）。

| 状态 | 错误体 | 触发 |
|---|---|---|
| 410 | `{"error":"session-expired"}` | sid 不存在 / 超 TTL 5 分钟 / 用满 4096 次 |
| 403 | `{"error":"session-mismatch"}` | sid 存在但属于别的对端 |
| 409 | `{"error":"session-seq"}` | seq 非整数、小于 1 或**不大于**上次（同 seq 换内容也是 409） |
| 400 | `{"error":"bad-encryption"}` | GCM tag 或 AAD 不符 |

---

## 4. 五个端点

### 4.1 `GET /v1/health` — 免认证、明文

```json
{
  "name": "zcode-box",
  "instanceId": "<你的 instanceId>",
  "version": "1.0.0",
  "capability": ["ask", "pair"],
  "peers": 1,
  "log": { "maxBytes": 10485760, "keep": 5, "intervalMs": 3600000, "last": null }
}
```

`capability` 是我们判断「对端会什么」的**唯一**依据（只读这个数组）。0.15.0 会加新值（第 5 节）。

### 4.2 `POST /v1/pair` — 明文，**不签名、不加密**（此刻还没有共享密钥）

语义：对方拿着「你这台机器生成的 6 位配对码」来换密钥。

```json
{ "code": "123456", "peerId": "<对方 instanceId>", "peerName": "<对方显示名>",
  "secret": "<对方生成、给你用来向它签名的 key>", "baseUrl": "http://192.0.2.10:7788" }
```

你要做的：校验 `code` 是你当前有效的那一枚（6 位数字，用过即作废）→ 把 `{peerId, peerName, baseUrl, secret}` 存进 peers → **生成新的 inboundSecret**（32 字节随机 → base64url）存进该对端 → 回：

```json
{ "peerId": "<你的 instanceId>", "peerName": "<你的显示名>", "secret": "<你刚生成的 inboundSecret>" }
```

错误：400 `{"error":"bad-request"}`、401 `{"error":"invalid-code"}`（码错/已用）、429 `{"error":"rate-limited","retryAfterMs":<ms>}`（同源失败退避）。码的 TTL 你定（我们是 10 分钟）。

> 可选：做 ECDH 两轮（`/v1/pair` + `/v1/pair/confirm`，P-256 + HKDF 包装）可避免密钥明文过线；不做也能用。若做，`capability` 里要加 @@B@"pair-ecdh"`，我们才会走两轮。

### 4.3 `POST /v1/ask` — 签名 + 信封必带，**异步**

```json
{ "requestId": "req-7f3a", "prompt": "把仓库里未提交的改动列出来", "timeoutSec": 120 }
```

| 字段 | 必填 | 约束 |
|---|---|---|
| `requestId` | 是 | trim 非空，≤200；**幂等键**：同 (peerId, requestId) 再来必须回**同一个** sessionId 且不重新执行 |
| `prompt` | 是 | trim 非空，≤1 MiB |
| `timeoutSec` | 否 | 数字，默认 300，**上限 900**；≤0 或非有限 → 400 bad-request |
| `sessionId` | 否 | 续聊锚点，≤200；**只允许续该对端自己的会话**，别人的当不存在 |
| 0.15.0 新增 | 否 | `model`、`reasoningEffort`（第 5 节） |

**202 有三种含义**：

```json
{ "sessionId": "s_9d1c2b", "reused": false, "dmSessionId": "" }
{ "state": "pending-approval", "approvalId": "...", "expiresAt": 0 }
{ "sessionId": "s_9d1c2b", "reused": true }
```

错误：403 `{"error":"disabled"}`（没开「接受远端派单」）、403 `{"error":"preset-not-allowed"}`、409 `{"error":"unknown-workspace"}`、400 `{"error":"bad-permission"}`、403 `{"error":"permission-denied"}`、429 `{"error":"rate-limited","retryAfterMs":<ms>}`（我们侧 6 次/分钟、并发 8；你侧建议同量级）。

### 4.4 `GET /v1/answer?sessionId=<id>&waitMs=<ms>` — 签名 + 信封必带（空体也要带）

- `sessionId` 必填；**只有发起者本人能读**，否则 404 `{"error":"unknown-session"}`
- `waitMs`：缺省或 ≤0 立即返回；否则长轮询，**上限 25000**；内部每 150 ms 查一次，客户端断开即停
- **恒 200**，body = `{status, ..., elapsedMs}`：

```json
{ "status": "running", "elapsedMs": 25001 }
{ "status": "done", "reply": "3 个文件改了，没提交", "elapsedMs": 4210 }
{ "status": "error", "error": "timeout", "elapsedMs": 120000 }
```

`reply` 是给用户看的最终文本；`error` 用稳定词（`timeout` / `runner-error`）。

---

## 5. 0.15.0 新增（**已定稿**）

> 本节已随 dsh-lan-peers 的 0.15.0 实现定稿。**以此为准**，不再有 UNVERIFIED 项。

1. **`/v1/ask` 增两个可选字段**：`model`（字符串，形如 `<provider>/<model>`）、`reasoningEffort`（字符串）。
   - 语义：**钉在会话上**（会话级持久），不是一次性。
   - **不允许改挂**：若 `sessionId` 指向的会话当前模型/强度与请求不一致 → 我方**不复用**，会改用「不带 sessionId 的新请求」。你不需要为此返回特殊错误码；如果你确实要拒，用 `409 {"error":"session-model-mismatch"}`。
   - **会话身份 = 五元**：对端 + 工作区 + 权限档 + 模型 + 思考强度；任一不同 = 另一个会话。
   - 我方侧对应的白名单是**两张表**：一张对所有配对机器开放、一张给某个对端单独开；表外的模型一律 `403 {"error":"model-not-allowed"}`（在限流之前判定，被拒不扣配额）。你侧若也要做白名单，建议同构。
2. **清单端点（我方实现，供你对照）**：`GET /v1/dispatch/inventory`，per-peer 签名 + **信封必带**，且受 `allowRemotePrompts` 门（关 → `403 {"error":"disabled"}`）。
   - 响应形状（**只有这些字段，不含任何路径/正文/标题**）：
```json
{ "sessions": [ { "sessionId": "s_9d1c2b", "lastActivityAt": 1796749200705 } ],
  "models":   [ { "provider": "deepseek-account", "model": "deepseek-v4-pro" } ] }
```
   - `sessions`：只列**该对端自己的**、且在它权限上限之内的会话（越档的不出现）。
   - `models@@`：就是上面两张表的并集，条目只有 `provider` + `model`。**`reasoningEfforts` 不返回**（本机无权威来源，宁可缺也不编）。
   - 你若实现同样的端点给反方向用，字段名请与上面逐字一致。
3. **能力位**：`/v1/health` 的 `capability` 新增 @@B@"session-list"`（表示「有清单端点」）。我方**只认这个名字**；你不宣告该位时我不会去问清单，但 `ask` 仍可正常用。
4. **会话台账**：我方现在把「哪个会话属于哪个对端 + 五元身份 + 最后使用时间」落盘（本机 0600 文件），因此**重启后仍能续上旧会话**。你侧若要等价能力，注意两件事：① 续聊手柄要存**你自己的会话 id**（不是请求里的那个）；② 复用键要存**请求值**，不要用生效值反推。

## 6. ZCode 侧怎么落地（源码已核实）

**起一个可编程实例**：`zcode app-server --stdio`（docs/zcode-agent-app-integration.md:5,18；参数 apps/zcode-cli/packages/cli/src/arguments.ts:87-92；分派 src/run.ts:682-690）。stdio 走 NDJSON：写 `JSON.stringify(msg) + 换行`，读**只按 LF 切帧**（.../zcode-protocol/transport.ts:138,144-156；**不要用 readline**，它会把 U+2028/2029 当换行 —— packages/services/src/zcode-agent/zcodeStdioTransport.ts:62-64）。stdout 被协议独占，日志必须走 stderr。

**三条命令的字段**（packages/shared/src/zcode-protocol-v4/command.ts）：
- 信封：`{ commandId, clientId, sessionId: string|null, baseRevision?, baseLogEpoch?, type, payload, issuedAt, workspace? }`（:440-458）
- `createSession`：`{ workspaceId(必填), sessionId?, cwd?, firstInput?{text,modelSelection?,mode?}, config?{modelSelection?,provider?,model?,thought?,mode?} }`（:91-127）；ACK 的 result 里拿 sessionId（:504-515）
- `sendText`：`{ text, requestedDelivery?: "startNow"|"queue"|"guide", modelSelection?, mode?, … }`（:142-201）
- `switchModelConfig`：**`{ provider, model, thought }` 三个裸字符串，且必须带 baseRevision**（:350-354、CAS 校验 :469-484）。注意它与选择面的 `{providerId, modelId, options.reasoningLevel}`（packages/shared/src/model-selection.ts:4-15）**不是同一形状**。

**判「这一轮跑完」**：没有顶层 status —— 看 `snapshot.control.phase` 是否落在 {completedSuccess, completedInterrupted}，或 `control.sessionEnded === true`；出错看 `phase === "error"` + `control.lastError`（.../snapshot.ts:29-38,137-149）。

**清单从哪来**：
- 会话：topic `sessions-index/<workspaceId>`，每条 `{title, sessionId, phase, lastOutcome, lastActivityAt, createdAt}`（.../sessions-index.ts:29-72）；draft 会话只在内存、不落盘（snapshot.ts:30-31）
- 模型与思考档：topic `workspace-config/<workspaceId>` → `configOptions[]`，每项含 modelProviderId、modelProviderName、**modelThoughtLevels: string[]**、**modelDefaultThoughtLevel**（.../workspace-config.ts:13-25,56-81）。**provider/model 总目录在 Host 的 modelProviderService，外部进程拿不到**（docs/zcode-protocol.md:119-122）—— 所以「开放表 + 每对端表」需要你自己维护。

**三处仍 UNKNOWN，建议抓包对齐**（`~/.zcode/v2/dev/stdio-traffic/<workspaceHash>/latest.txt`，见 docs/zcode-stdio-tap-proxy.md:7-11）：
1. `{id, method, params}` 外层 JSON-RPC 信封的确切形状；
2. `createSession` 的 workspaceId 由谁生成、是否需要先走 `v4/connection/flow`；
3. `switchModelConfig` 的 thought 必须取自 modelThoughtLevels 且与 provider/model 匹配，否则大概率 rejected。

---

## 7. 自测清单（不需要我们参与）

1. `GET /v1/health` → 200，capability 可读。
2. 配对：6 位码换到你的 secret，你记下我们的 peerId；同一个码再来一次 → 401 invalid-code。
3. 签名：少带一个头 → 401 bad-signature；X-Peer-Ts 改成 10 分钟前 → 401 clock-skew；同 nonce 连发两次 → 401 replay。
4. 信封：把 body 改一个字节 → 400 bad-encryption。
5. 幂等：同一 requestId 发两次 → 同一个 sessionId，只跑一轮。
6. 异步：ask 立即 202；answer 先 running 后 done；waitMs=0 立刻返回。
7. 超时：timeoutSec=2 但任务跑 10 秒 → answer 最终 `{"status":"error","error":"timeout"}`。
8. v2（若实现）：握手后 x-peer-enc: v2 请求成功；x-peer-seq 回退 → 409 session-seq；5 分钟后复用旧 sid → 410 session-expired。

---

## 8. 安全红线

1. **任何文件系统路径都不要过协议**（工作区只给 id + 名字）。
2. **两把密钥分开存**（secret / inboundSecret），不写日志、不进错误消息。
3. 配对码一次性、有 TTL、失败退避。
4. prompt 来自别的机器 —— 只能作为**用户意图**进入 ZCode，不得绕过你自己的权限档/审批。
5. 日志不记 prompt 全文与密钥；排障记长度与哈希前缀。

---

## 9. 我方状态

- 第 3–5 节**已全部定稿并与实现一致**（0.15.0）：`model` / `reasoningEffort`、`/v1/dispatch/inventory`、能力位 `session-list`、`403 model-not-allowed` 都已落地并有测试。
- 我方仍需补的只有一件、且**不影响你这边**：面板上的模型选择器（目前只有 CLI 与工具面能点名模型）。
- 本文件会随契约变更升版本号；**以本文件为准，不以聊天记录为准**。

_指南版本：2026-11-30 · 对应 dsh-lan-peers 0.15.0：第 3–4 节是已发布契约（0.14.0 起稳定），第 5 节已定稿。_
