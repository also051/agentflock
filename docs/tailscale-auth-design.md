# Tailscale 身份校验小设计

> 版本：v1.1  
> 日期：2026-11-18  
> 状态：M0a 核心判定链已实现  
> 关联：[移动端与原生客户端方案](mobile-native-plan.md) 6.1 / 6.6  
> 目的：把「谁可以访问 Hub」这件事拆成可测试的判定链，先写测试用例，再写实现。
>
> **实现记录（2026-11-18）**：`server/auth.ts` 已实现本机 Host 校验、Tailscale Serve 身份（`execFile` + `net.isIP` + fail closed）、预认证白名单、CORS 预检顺序、`Sec-Fetch-Site` 收紧与远程限速；`scripts/auth-e2e.mjs` 15 项通过。设备配对/浏览器会话（#51）在 v1 不需要（Serve 身份直接作为设备身份），配对窗口的剩余用例随 v2 推迟。

---

## 1. 为什么需要单独设计

`tailscale serve` 是反向代理：Hub 看到的所有 tailnet 请求都来自 `127.0.0.1`。如果实现成「loopback 即可信」，tailnet 里任何设备都能生成配对码、驱动本机 CLI。

同时，`Origin` 与 `Host` 都不能当鉴权：

- `Origin` 由浏览器设置，但非浏览器客户端可以随意伪造；它只能防 CSRF。
- `Host` 会被 `tailscale serve` 原样转发，tailnet 成员可以伪造 `Host: 127.0.0.1`。

所以必须有一条**明确的信任链**，并且把伪造场景写成测试。

---

## 2. 威胁模型

| 攻击者 | 能力 | 目标 |
| --- | --- | --- |
| 同 tailnet 的其他用户 | 能访问 `https://<machine>.<tailnet>.ts.net` | 生成配对码、驱动本机 CLI |
| 同 tailnet 的其他网页 | 能发 same-site 请求（同为 `*.ts.net`） | 借 Serve 身份头绕过 CSRF |
| 同局域网的其他设备 | 能直连 `http://<lan-ip>:8787`（v1 不支持，v2 才考虑） | 伪造转发头、嗅探明文令牌 |
| 本机其他进程 | 能访问 `127.0.0.1:8787` | 读取会话、冒充本机浏览器 |
| 恶意网页（DNS rebinding） | 域名解析到 127.0.0.1，绕过 CORS 读接口 | 读取消息、Bridge Token、SSE |
| 被攻陷的代理 | 能改写头 | 冒充任意用户 |

**信任假设**：本机是可信的；tailnet 由 Tailscale 控制平面保证身份；Hub 只监听 loopback 时，只有本机代理能连进来。**Host 不能用来授予信任，但可以用来拒绝**：本机分支必须校验 Host 是 `localhost` / `127.0.0.1` / `[::1]`，否则拒绝（防 DNS rebinding）。

---

## 3. 部署模式与信任边界

| 模式 | 绑定 | 入口 | 身份来源 |
| --- | --- | --- | --- |
| 本机 | `127.0.0.1` | `http://localhost:8787` | 本机浏览器，免令牌 |
| Tailscale Serve（推荐） | `127.0.0.1` | `https://<machine>.<tailnet>.ts.net` | `Tailscale-User-Login` + `tailscale whois` |
| 局域网直连（opt-in） | `0.0.0.0` | 明文 HTTP 或自签 HTTPS | 设备令牌；**不信任任何转发头** |
| Funnel（公网） | 不支持 | —— | 视为不可信，必须令牌 |

---

## 4. 请求分类算法

```ts
type AuthDecision =
  | { kind: 'preauth' }                    // 预认证端点
  | { kind: 'local' }                      // 本机浏览器
  | { kind: 'serve'; login: string; nodeId: string } // 已验证的 Serve 身份
  | { kind: 'device'; deviceId: string }   // 设备令牌/会话
  | { kind: 'reject'; status: 401 | 403; reason: string };

const PREAUTH_PATHS = new Set([
  '/api/health',
  '/api/version',
  '/api/pairing/claim',
]);

function classify(req: Request): AuthDecision {
  // 0. 预认证端点：不做令牌校验，但仍走 Host 允许列表与限速
  if (PREAUTH_PATHS.has(req.path) || req.method === 'OPTIONS') {
    return { kind: 'preauth' };
  }

  const remote = normalizeIp(req.socket.remoteAddress); // 含 ::ffff:127.0.0.1
  const hasForwarded = Boolean(
    req.headers['x-forwarded-for'] ||
    req.headers['x-forwarded-proto'] ||
    req.headers['x-forwarded-host']
  );

  // 1. 非 loopback：只认设备令牌，忽略所有身份头
  if (!isLoopback(remote)) {
    const device = verifyDeviceToken(req);
    if (device) return { kind: 'device', deviceId: device.id };
    return { kind: 'reject', status: 401, reason: 'remote_requires_token' };
  }

  // 2. loopback 且没有任何转发头：本机浏览器，但必须校验 Host 防 DNS rebinding
  if (!hasForwarded) {
    if (!isLocalHost(req.headers.host)) {
      return { kind: 'reject', status: 403, reason: 'local_host_invalid' };
    }
    return { kind: 'local' };
  }

  // 3. loopback 且有转发头：必须走 Serve 身份校验；失败再退回设备令牌
  const serve = verifyServeIdentity(req);
  if (serve) return { kind: 'serve', login: serve.login, nodeId: serve.nodeId };

  const device = verifyDeviceToken(req);
  if (device) return { kind: 'device', deviceId: device.id };

  return { kind: 'reject', status: 401, reason: 'serve_identity_invalid' };
}
```

**关键点**：

- 非 loopback 时**必须丢弃** `Tailscale-User-Login` / `X-Forwarded-*`，不能因为头存在就信任。
- loopback + 转发头 = 代理请求；不能直接当本机。
- 只有 loopback + 无转发头 + Host 合法才是本机浏览器。
- 预认证端点在鉴权之前放行，但**仍受 Host 允许列表与限速约束**；`OPTIONS` 预检必须返回 204 且带 CORS 头，不能 401。

### 4.1 预认证端点

| 端点 | 为什么免认证 | 限速 |
| --- | --- | --- |
| `/api/health` | 探活 | 60 次/分钟/IP |
| `/api/version` | 协议协商 | 60 次/分钟/IP |
| `/api/pairing/claim` | 手机还没有令牌 | 10 次/分钟/IP + 100 次/小时全局 |
| `OPTIONS *` | CORS 预检 | 由 CORS 中间件直接 204 |

预认证端点仍然做 Host 允许列表校验（防 rebinding），但不做设备令牌校验。

---

## 5. Serve 身份校验

### 5.1 必须同时满足

1. `remoteAddress` 是 loopback（`127.0.0.1`、`::1`、`::ffff:127.0.0.1` 归一化后）。
2. `X-Forwarded-For` 存在，且能解析出**单个**客户端 IP（多级代理取最后一跳；出现非法字符直接拒绝）。
3. `X-Forwarded-Proto` 为 `https`。
4. `X-Forwarded-Host` 存在，且在 `APP_ALLOWED_HOSTS` 内（`*.ts.net`、配置域名、localhost）。
5. `Tailscale-User-Login` 存在且非空。
6. 执行 `tailscale whois --json <clientIp>` 成功，且返回的 `User.LoginName` 与请求头**大小写不敏感地相等**；同时读取 `Node.ID` 作为设备标识。
7. 登录名在 `TAILSCALE_ALLOWED_LOGINS` 白名单内。**默认值取本机 Tailscale 登录用户（节点所有者）**：启动时执行 `tailscale status --json`，读 `Self.LoginName`（字段需在 spike 中确认）；取不到则拒绝所有远程身份，只允许本机浏览器。
8. tagged node 没有用户登录名，按不可信处理（除非显式配置 tag 白名单，v1 不做）。

任何一步失败 → 返回 `null`，由 `classify` 退回设备令牌或 401。

### 5.2 `tailscale whois` 调用

- 二进制路径：`TAILSCALE_BIN`，默认 `tailscale`；Windows 默认尝试 `C:\Program Files\Tailscale\tailscale.exe`。
- **必须用 `execFile` 传参数数组，不拼 shell**：`execFile(bin, ['whois', '--json', clientIp], { timeout: 2000 })`；调用前先用 `net.isIP(clientIp)` 校验，非法直接拒绝。
- 超时：2 秒；失败/超时/非零退出 → **fail closed**（拒绝）。
- 缓存：按客户端 IP 缓存 60 秒；负缓存 10 秒，避免攻击者用随机 IP 打爆进程。
- 并发：单飞（single-flight），同一 IP 同时只跑一个 whois。
- 日志：只记录登录名、节点 ID、IP、决策，不记录 token / 配对码。
- **`TAILSCALE_WHOIS_CMD` 只在 `NODE_ENV=test` 时读取**；生产构建忽略该变量，避免被环境变量注入任意命令。

### 5.3 测试注入

为了 E2E 不依赖真实 Tailscale，允许：

```bash
NODE_ENV=test TAILSCALE_WHOIS_CMD="node scripts/fake-whois.mjs"
```

测试脚本按 IP 返回固定 JSON，覆盖成功、失败、超时、tagged node 四种情况。生产环境即使设置了该变量也必须忽略（有测试覆盖）。

### 5.4 Serve 身份直接作为设备身份（待 spike）

评审提出一个可能的简化：Serve 模式下身份头已经证明是谁，`tailscale whois` 返回里有节点信息，可以直接当设备标识，用于已读游标与吊销，从而省掉配对与设备令牌。

- **先 spike 验证**：在已登录的 Tailscale 上执行 `tailscale whois --json <手机IP>`，确认返回 `Node.ID` / `Node.StableID` / `User.ID` 等字段是否稳定可用。
- 若可用：Serve 模式用 `nodeId` 作为设备标识，配对流程只留给非 Serve 场景（v1 暂不实现），M0a 明显减负。
- 若不可用：仍按 6.1 的设备令牌方案实现。
- 无论哪种，**本机浏览器**仍按 Host 校验 + 免令牌处理；**写请求**仍要做 Origin / Sec-Fetch-Site 校验。

---

## 6. 配对码与设备令牌

### 6.1 生成

```http
POST /api/pairing/codes
```

- 只允许 `classify` 返回 `local` 或 `serve`（且 `serve` 在白名单内）。
- 6 位数字，`code_hash = sha256(code + serverPepper)`，5 分钟 TTL，单次消费。
- 生成时创建/复用一个 **pairing window**（`pairing_windows`），旧 window 立即失效；同一来源 5 次/分钟；全局 100 次/小时。
- 只在生成响应里返回一次；不写日志、不落明文。

### 6.2 消费

```http
POST /api/pairing/claim
{ code, deviceName, platform }
```

**失败计数必须挂在「当前有效配对窗口」上，而不是猜测的 code 行上**：错误猜测匹配不到任何 `pairing_codes` 行，没有行可以加一。正确做法是：

```sql
-- 全局只有一个 active window（最新未过期、未作废）
SELECT id, failed_attempts FROM pairing_windows
WHERE expires_at > ? AND invalidated_at IS NULL
ORDER BY created_at DESC LIMIT 1;
```

- 每次 claim 失败：对 active window 的 `failed_attempts += 1`；达到 5 次立即把该 window 置为 `invalidated_at = now`，窗口内所有 code 一起作废（410）。
- 没有 active window 时直接 410，不创建新窗口。
- 成功：消费对应 code；可选地把 window 标记为已用，防止同窗口继续发码。
- 全局限速：claim 10 次/分钟/IP + 100 次/小时；触发后暂停发码 10 分钟。
- 成功后的浏览器 Cookie：仅当 `https` 或 `localhost` 时签发 `ag_session`；HTTP 非 localhost 返回 400「需要 HTTPS」。

### 6.3 令牌

- `devices.token_hash = sha256(token)`；校验用常量时间比较。
- 支持吊销、轮换（旧令牌 5 分钟宽限）。
- 设备令牌不能生成配对码、不能管理设备、不能代替用户审批。

---

## 7. 中间件顺序、CORS 与 CSRF

### 7.1 中间件顺序

```text
CORS / OPTIONS 预检 (204)
  → Host 允许列表（含预认证端点）
  → 限速
  → 鉴权（classify）
  → 路由
```

**CORS 必须排在鉴权之前**：Capacitor 壳带 `Authorization` 的跨源请求会先发 `OPTIONS`，预检不带凭据；如果先鉴权，会直接 401，Android 壳什么都连不上。`OPTIONS` 由 CORS 中间件直接 204，并返回 `Access-Control-Allow-Headers: authorization,content-type,x-run-token`。

### 7.2 会话与写请求

- Cookie：`ag_session`，`HttpOnly`、`SameSite=Lax`、`Path=/`，HTTPS 时加 `Secure`，30 天滑动过期。
- **`Sec-Fetch-Site` 只放行 `same-origin` 与 `none`**；`same-site` 与 `cross-site` 一律 403。tailnet 里其他机器的 `*.ts.net` 页面属于 `same-site`，不能因为同 tailnet 就放行。
- `Origin` 存在时必须在 `APP_ALLOWED_ORIGINS` 内；原生客户端无 `Origin`，用 `Authorization: Bearer`，不因缺少 Origin 被拒。
- 所有写端点统一挂 `requireUserOrigin`，但**它只是 CSRF 层，不是鉴权层**。

### 7.3 EventSource 与 Authorization

`EventSource` 不能设置 `Authorization` 头，因此按客户端区分：

| 客户端 | 方案 |
| --- | --- |
| 浏览器 / PWA（同源或 Serve 同源） | 使用 Cookie 鉴权；`new EventSource(url, { withCredentials: true })` |
| Capacitor 壳（跨源） | **不用 EventSource**；用 `fetch` + `ReadableStream` 手写 SSE 解析，带 `Authorization` 头 |
| Android 前台服务 | OkHttp/URLSession 长连，带 `Authorization` 头 |
| 必须用 EventSource 的跨源场景 | 先 `POST /api/events/ticket` 换一次性、60 秒、单次使用的 `?ticket=`；**禁止把长期令牌放 query** |

`HubTransport.subscribe` 必须按运行环境选择实现，不能假设 EventSource 能带自定义头。

### 7.4 身份头的 CSRF 风险

Serve 注入的 `Tailscale-User-Login` 是「环境凭据」，不受浏览器 SameSite 保护。同 tailnet 的其他网页服务可以发起 `same-site` 请求；因此写请求必须严格校验 `Sec-Fetch-Site` 与 `Origin`，不能只依赖身份头。

---

## 8. 伪造与边界测试矩阵（先写测试）

| # | 场景 | 期望 |
| --- | --- | --- |
| 1 | 局域网直连，无令牌 | 401 |
| 2 | 局域网直连，伪造 `Tailscale-User-Login` | 401（头被忽略） |
| 3 | 局域网直连，伪造 `X-Forwarded-For` | 401 |
| 4 | Serve，无身份头（tagged node） | 401，除非带设备令牌 |
| 5 | Serve，有身份头但 `whois` 不匹配 | 401 |
| 6 | Serve，身份合法且在白名单 | 200 |
| 7 | Serve，身份合法但不在白名单 | 403 |
| 8 | Serve，`Host: 127.0.0.1` 伪造 | 不能仅凭 Host 通过；仍走身份校验 |
| 9 | `X-Forwarded-For` 多值/非法 | 401 |
| 10 | `X-Forwarded-Proto: http` | 401 |
| 11 | IPv6 loopback `::1` | 按本机处理 |
| 12 | 错误的 code 猜测 | 增加 active pairing window 的失败计数，而不是猜测的 code 行 |
| 13 | 配对窗口失败 5 次 | 410，窗口内所有 code 一起失效 |
| 14 | 配对码过期 / 无 active window | 410 |
| 15 | 浏览器 HTTP 非 localhost claim | 400「需要 HTTPS」 |
| 16 | Cookie 属性 | HttpOnly + SameSite=Lax；HTTPS 时 Secure |
| 17 | 令牌吊销后请求 | 401，SSE 被断开 |
| 18 | 旧 `?token=` | 200 + 废弃警告；下一版 401 |
| 19 | 限速触发 | 429，Retry-After |
| 20 | `whois` 超时 / 非零退出 | 401（fail closed） |
| 21 | 本机浏览器 + 无转发头 + Host 合法 | 200（本机信任） |
| 22 | 本机浏览器 + 无转发头 + Host 为外部域名（DNS rebinding） | 403 |
| 23 | IPv4 映射地址 `::ffff:127.0.0.1` | 归一化为 loopback |
| 24 | `OPTIONS` 预检 | 204，带 CORS 头，不鉴权 |
| 25 | 预认证端点超限 | 429，但不返回 401 |
| 26 | 写请求 `Sec-Fetch-Site: same-site` | 403 |
| 27 | 写请求 `Sec-Fetch-Site: cross-site` | 403 |
| 28 | 跨源 EventSource 带长期 token 到 query | 400；一次性 ticket 才通过 |
| 29 | 生产环境设置 `TAILSCALE_WHOIS_CMD` | 被忽略，执行真实 `tailscale` 或 fail closed |
| 30 | `whois` 返回缺少 `Node.ID` / `User.LoginName` | 401（不猜字段） |

测试文件建议：`scripts/auth-e2e.mjs`，用 `NODE_ENV=test TAILSCALE_WHOIS_CMD` 注入假 whois，覆盖 1–30。

---

## 9. 实现清单

- [ ] `server/auth.ts`：`classify`、`verifyServeIdentity`、`verifyDeviceToken`、`requireAuth`、`requireLocalOrServe`、`normalizeIp`、`isLocalHost`。
- [ ] `server/pairing.ts`：`pairing_windows` + `pairing_codes` 生成/消费/限速/作废。
- [ ] `server/sessions.ts`：Cookie 签发/校验/吊销；一次性 event ticket。
- [ ] `server/index.ts`：中间件顺序 CORS → Host → 限速 → 鉴权 → 路由；默认只监听 `127.0.0.1`（v1 不接受 `0.0.0.0`）；读取 `AGENT_HUB_AUTH`、`TAILSCALE_*`。
- [ ] `server/routes.ts`：预认证白名单（`/api/health`、`/api/version`、`/api/pairing/claim`、`OPTIONS`）；所有写端点挂 `requireUserOrigin`；SSE 走 `requireAuth`，支持 `Authorization` 与一次性 ticket。
- [ ] `server/db.ts`：`devices` / `pairing_windows` / `pairing_codes` / `browser_sessions` / `schema_migrations`；`bridges.token_hash` 迁移。
- [ ] `scripts/auth-e2e.mjs`：先写测试矩阵，再实现。
- [ ] 文档：README 安全边界补「v1 只支持 Tailscale，局域网直连推迟」。

---

## 10. 已确认与未决

### 已确认（2026-11-18）

1. **自签证书 + 证书固定：v1 不做。** 只支持 Tailscale；局域网明文模式整体推迟，M4 里短时效令牌、设备绑定、明文警告都不实现。
2. **`TAILSCALE_ALLOWED_LOGINS` 默认取本机 Tailscale 登录用户（节点所有者）**；取不到则拒绝远程身份，只允许本机浏览器。需要 spike 确认 `tailscale status --json` 的 `Self.LoginName` 字段。
3. **tagged node 保持不可信**，v1 不做 tag 白名单。
4. **Serve 身份可能直接作为设备身份**：需 spike 确认 `tailscale whois --json` 的 `Node.ID` / `Node.StableID` 字段；可用则 Serve 模式免配对，配对只留给非 Serve 场景（v1 暂不实现）。

### 未决

1. `tailscale whois --json` 与 `tailscale status --json` 的具体字段名需要在已登录的 Tailscale 上实测。
2. 如果 Serve 身份直接作为设备身份，已读游标与吊销的设备主键用 `Node.ID` 还是 `Node.StableID`，需要确认稳定性。
