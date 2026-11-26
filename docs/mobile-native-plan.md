# Agent 群：移动端适配与桌面 / 手机原生客户端方案

> **文档信息**
>
> - 版本：v1.2（完整版，根据 2026-11-18 二次评审意见修订）
> - 日期：2026-11-18
> - 状态：方案已定，待实施
> - 读者：项目负责人、客户端/前端/后端工程师、产品评审
> - 范围：手机端适配、PWA、桌面端单包、手机原生壳、多设备协议
> - 说明：本文档是方案，不包含代码改动
> - 修订：v1.2 明确局域网直连的明文风险、拆分 M0a/M0b、补充 Tailscale 身份校验设计文档、确认四项决策；v1.1 收紧了鉴权边界、改为 Hub 级全局事件序号、移除事件表 delta 持久化、明确 Capacitor 本地打包与 Electron 进程隔离

---

## 目录

1. [执行摘要](#1-执行摘要)
2. [项目背景](#2-项目背景)
3. [需求、目标与约束](#3-需求目标与约束)
4. [现状审计](#4-现状审计)
5. [总体架构](#5-总体架构)
6. [协议与数据模型](#6-协议与数据模型)
7. [实施计划](#7-实施计划)
8. [UI 改造清单](#8-ui-改造清单)
9. [测试与验收](#9-测试与验收)
10. [风险与开放问题](#10-风险与开放问题)
11. [工作量与里程碑](#11-工作量与里程碑)
12. [待决策事项](#12-待决策事项)
13. [附录](#13-附录)

---

## 1. 执行摘要

### 1.1 结论

1. **先把现有 React UI 适配到手机，不重写。** 当前是「桌面优先 + 事后补丁」：安全区、键盘、待办卡片堆叠、成员管理等存在手机阻塞项，但都可以在现有组件内修完。
2. **客户端路线：PWA 过渡 → 桌面端 Electron 单包 → 手机端 Capacitor 8 原生壳（Android 优先）→ iOS 按需。** 现有 React 19 + Tailwind v4 + SSE 代码 100% 复用，不引入 React Native 重写。
3. **协议必须先补四件事**：设备配对与设备令牌、**Hub 级全局事件序号 + 单条多路复用流**、消息游标分页、Bridge Token 脱敏。否则原生客户端在移动网络切换后会不可逆地丢消息和审批卡片。
4. **鉴权边界改为「默认 loopback + 设备令牌」**：Hub 默认只监听 `127.0.0.1`，经 `tailscale serve` 对外；**v1 只支持 Tailscale HTTPS，局域网明文与自签证书推迟到 v2**。`Origin` / `Host` 只能防 CSRF，不能当鉴权。
5. **顺手修掉一个高危项**：`GET /api/bridges` 当前无鉴权返回全部 Bridge Token，而该 Token 等价于本机 CLI 的完整执行权限。
6. **推送要接受现实**：Android 可以做到完全自托管（前台服务长连 + 本地通知）；iOS 后台通知绕不开 APNs，纯离线局域网下没有可靠方案，只能降级为前台提示 + 角标。

### 1.2 建议

先批准 **M0a（鉴权与迁移）+ M0b（事件流与分页）+ M1（手机 Web 适配）**，约两周，风险最低、收益最直接。桌面单包与原生壳再按实际使用情况投入。

### 1.3 工作量

一人约 **7–9 周**完成 M0–M4（v1.2 将 M0 拆为 M0a/M0b 并放宽到 5–7 天；另加 20–30% 缓冲，覆盖 Electron 签名/自动更新、Android 各 ROM 保活调试与新增 E2E）。其中手机 Web 适配约 1 周，之后才进入原生壳。

> **已确认的高危项**：`GET /api/bridges` 在临时数据目录实测返回了 48 位 Bridge Token（明文），确认必须按 M0a 脱敏与哈希迁移。

---

## 2. 项目背景

### 2.1 产品定位

「Agent 群」是一个跑在你自己电脑上的即时通讯中枢。你在群里像 @ 同事一样 @ 一个 Agent，消息经你电脑上的 **Bridge** 转成 CLI 子进程执行，stdout 流式回传进聊天窗口。

- 没有云端账号，没有公网暴露，CLI 始终在你自己的机器、你自己的用户权限下运行。
- 支持 Codex、Claude Code、kscc、DeepSeek Harness 等 CLI。
- 只跑在局域网 / Tailscale 内，不做账号体系与公网部署。

### 2.2 架构

```
┌──────────────┐   ┌──────────────┐   ┌──────────────┐
│ 手机浏览器    │   │ 电脑浏览器    │   │ 未来原生客户端 │
└──────┬───────┘   └──────┬───────┘   └──────┬───────┘
       │                  │                  │
       └──────────────────┼──────────────────┘
                          ▼
                 ┌─────────────────┐
                 │ Hub              │  Express + SQLite + SSE
                 │ 房间/消息/记忆    │  唯一数据源
                 │ 调度器/提案/提醒  │
                 └────────┬────────┘
                          │ 长连接（Bridge Token）
                          ▼
                 ┌─────────────────┐
                 │ Bridge           │  拉起 CLI 子进程
                 │ Codex/Claude/kscc│  流式回传 stdout
                 └─────────────────┘
```

三层职责：

| 层 | 职责 |
| --- | --- |
| Hub | 房间、消息、记忆、提案、主动性引擎、SSE 广播、权限与审计 |
| Bridge | 连接 Hub、spawn CLI、stream-json 解析、MCP 权限中继、图片注入 |
| 客户端 | 展示与输入，不持有业务真相；断线后可重同步 |

### 2.3 已完成能力

| 阶段 | 内容 |
| --- | --- |
| Phase 0 | 总部房间 + 总助 Agent；Run 级令牌；全局总览；启动恢复；审计日志 |
| Phase 1A | 长期记忆 v1 + 会话连续性（`--resume`）；MCP remember/recall；FTS5 中文检索 |
| Phase 1B | 自动抽取 + 承诺 + 房间摘要 + 待确认；隐藏「记忆整理员」维护运行 |
| Phase 2 | 调度器（优先级/老化/容量/去重）+ 异步提案 + 信任中心 + 跨房间执行 + 打断 |
| Phase 3 | 主动性引擎：10 类信号、六道护栏、检查点、隐藏判断员、投递与学习、90 天保留 |
| Phase 3.5 | 滚动摘要：60k 字符阈值、隐藏整理员生成、清空 session_id、新会话注入摘要、手动压缩 |

质量现状：

- 11 套自动化测试，**255 项通过，0 失败**。
- `npm run typecheck` 与 `npm run build` 通过。
- 真实 Hub / Bridge 已按 PID 精确重启并验证。

### 2.4 技术栈

| 层 | 技术 |
| --- | --- |
| 前端 | React 19 + Vite + Tailwind v4 + zustand + lucide-react + react-markdown |
| 后端 | Node.js 26 + `node:sqlite`（WAL、FTS5 trigram）+ Express 4 + SSE |
| 进程 | Bridge 长连接、spawn CLI、stream-json、MCP 权限中继 |
| 测试 | 自研 E2E 脚本 + Puppeteer（Edge） |
| 部署 | 默认 `127.0.0.1:8787`，经 `tailscale serve` 对外；局域网直连是显式 opt-in |

---

## 3. 需求、目标与约束

### 3.1 目标

1. **手机可用**：在 375–430px 宽的手机上，能顺畅地看消息、发消息、审批、处理提醒，不被安全区、键盘、弹层裁切。
2. **客户端形态演进**：电脑端一个软件、手机端一个软件，不再以网页为主要形态；但底层协议与 UI 尽量复用。
3. **不破坏现有能力**：记忆、提案、主动性、滚动摘要、Bridge 权限中继全部保持可用。
4. **可维护**：一套 UI、一个 Hub、尽量少的重复实现。

### 3.2 非目标

- 多用户账号体系、注册/登录/订阅。
- 公网部署、端口映射、云端推送依赖。
- 重写聊天 UI 为 React Native。
- 端到端加密（后续可单独规划）。

### 3.3 约束

- **网络边界**：默认只监听 `127.0.0.1`，经 `tailscale serve` 对外提供 tailnet HTTPS；**v1 不支持局域网明文**（v2 再评估自签证书）。不要用 `Origin` / `Host` 代替鉴权。
- **无账号**：不引入用户名/密码；设备令牌是「能力凭据」，不是账号。浏览器通过一次性配对码换取 HttpOnly 会话，原生客户端把令牌存 Keychain/Keystore。
- **安全模型**：房间内容视为不可信；维护运行只读；跨房间写操作走异步提案；`interrupt_run` 永远逐次批准。
- **数据安全**：不修改生产 `data/app.db`；测试使用临时数据目录与独立端口；只终止自己启动的 PID。
- **先方案后开发**：本文档评审通过后再实施。

### 3.4 成功标准

| 维度 | 标准 |
| --- | --- |
| 手机可用性 | 375×667 下无横向滚动、Composer 可见、主要按钮 ≥44px、弹层不被裁切 |
| 消息可靠性 | 锁屏/切网/后台 30 分钟后回到前台，消息与审批卡片不丢 |
| 配对安全 | 配对码 5 分钟 TTL、单次消费、可吊销；**每个配对码全局失败 5 次即作废**，并做来源与全局限速 |
| 桌面单包 | 全新机器安装后一个应用内完成 Hub + Bridge + UI 启动；Hub 崩溃不拖垮窗口 |
| 原生通知 | Android 纯局域网锁屏可收到通知；iOS 有网时可用 |
| 回归 | 现有 255 项测试全绿 |

---

## 4. 现状审计

> 审计方式：并行只读代码审计 + 2026 年原生方案调研。以下按严重程度排序，均带 `file:line` 证据。

### 4.1 布局与交互（手机阻塞项）

| 严重度 | 问题 | 证据 |
| --- | --- | --- |
| 高 | 根容器 `h-screen`（100vh）与 `#root` 的安全区内边距叠加，`body overflow:hidden` 把底部约 34px 裁掉，输入区被 Home 指示条盖住 | `src/App.tsx:41`、`src/index.css:15-19`、`src/index.css:398-403` |
| 高 | 所有 `fixed` 弹层/抽屉绕过安全区；`.safe-bottom` 只有定义、零使用 | `src/index.css:405-411`；`MemoryPanel.tsx:357`、`ProposalPanel.tsx:235`、`ProactivePanel.tsx:207`、`GlobalOverviewModal.tsx:167` |
| 高 | 没有 `interactive-widget` / `visualViewport` / `100dvh` 处理，软键盘弹出后输入框与发送按钮被整体盖住 | `index.html:5`、`App.tsx:41`、`SettingsModal.tsx:372`、`MemoryPanel.tsx:366` |
| 高 | 成员卡片「编辑/删除」是 hover-only，触屏上不可见但仍可点击 | `AgentsPanel.tsx:181-198` |
| 高 | 成员抽屉的 `animate-slide-up` 残留 transform，为 `fixed` 后代创建包含块，Agent 编辑弹窗被限制在 78vh 抽屉内 | `App.tsx:63`、`index.css:164-166`、`AgentEditorModal.tsx:274` |
| 高 | 4 段待办卡片（各 45vh / 38vh）叠加，把 Composer 挤出容器并裁掉 | `ChatView.tsx:740-811` |
| 高 | 设置弹窗左侧固定 144px 竖排 tab，375px 下内容区仅约 159px | `SettingsModal.tsx:394` |
| 中 | Enter 直接发送、提示文案写死 Shift+Enter，手机软键盘没有 Shift | `Composer.tsx:78-84`、`:333` |
| 中 | 触摸目标普遍 22–32px，低于 44px；危险操作相邻 | `MessageBubble.tsx:218`、`ProactiveCard.tsx:234`、`MemoryPanel.tsx:641-682` |
| 中 | 三栏布局要 `xl(1280)` 才出现，768–1279 平板被迫用抽屉 | `App.tsx:44`、`ChatView.tsx:656` |
| 中 | 300 条消息全量渲染，无 memo/虚拟化，流式输出时每条 delta 全表 map | `store.ts:507`、`MessageBubble.tsx:244-249`、`store.ts:244-252` |
| 中 | 「稍后」菜单 `absolute bottom-full` 被滚动容器裁切 | `ProactiveCard.tsx:326-349` |
| 中 | PWA 方向锁死 portrait、图标只有 SVG、没有 Service Worker | `public/manifest.webmanifest:8,13-20` |
| 中 | 成员抽屉未接入 modalStack，无 Esc、z-index 低于侧栏 | `App.tsx:54-82` vs `Sidebar.tsx:162` |
| 低 | 侧栏写死 300px，无 max-w；Toast 压在 Home 指示条；双击缩放延迟；表格横向滚动无 contain；灯箱不支持缩放 | `Sidebar.tsx:162`、`App.tsx:86`、`index.css:53-55`、`index.css:320-327` |

### 4.2 实时与数据层

| 严重度 | 问题 | 证据 |
| --- | --- | --- |
| 高 | SSE 没有事件 id、没有 `Last-Event-ID`、没有回放，断线窗口内事件永久丢失；`appendDelta` 未命中时静默丢弃 | `routes.ts:765-785`、`hub.ts:128-134`、`store.ts:244-252` |
| 高 | 没有 `visibilitychange` / `online` / `offline` 监听，切后台、锁屏、WiFi↔Tailscale 切换后不重建连接 | `src/` 全量无命中；`store.ts:424-431` |
| 高 | 所有 fetch 无超时、无 AbortController，弱网下半连接会卡死 loading | `api.ts:61-71`、`api.ts:120-127` |
| 中 | 两路常驻轮询（30s/20s）后台继续跑，单标签页约 200+ 请求/小时 | `App.tsx:29,36`、`ProposalPanel.tsx:147`、`GlobalOverviewModal.tsx:121` |
| 中 | 发送无幂等键，双击 Enter / 重试会产生两条用户消息 | `Composer.tsx:66-75`、`store.ts:569-607` |
| 中 | 全局事件只广播到总部房间，其他房间靠轮询 | `proactive.ts:1445-1475`、`App.tsx:26` |
| 中 | 上传无进度/取消/重试；切房丢弃结果，文件成为孤儿 | `api.ts:116-127`、`store.ts:690-702` |
| 中 | 广播忽略 `res.write` 返回值，无背压、无连接上限，半开连接常驻 | `hub.ts:128-140` |
| 中 | 图片 `GET /api/uploads/:id` 无鉴权，且 `Cache-Control: public, immutable` | `routes.ts:914-923` |
| 低 | Bridge 每 80ms 一帧 delta，Hub 不合并，手机无线电持续唤醒 | `bridge/cli.ts:409`、`hub.ts:1459-1465` |

### 4.3 服务端与安全

| 严重度 | 问题 | 证据 |
| --- | --- | --- |
| 高 | `GET /api/bridges` 无鉴权，直接返回全部 Bridge Token | `routes.ts:1186-1188`、`db.ts:633-643` |
| 高 | 没有用户/设备身份；无 Origin 的客户端（curl、原生 App）被当作本机用户 | `routes.ts:213-237` |
| 高 | 没有设备配对/一次性码/设备级长期令牌；Token 泄露即永久 | `routes.ts:1190-1195`、`db.ts:82-87` |
| 高 | 原生壳的 `capacitor://` / `https://localhost` Origin 会被 `requireUserOrigin` 判跨站；服务端没有 CORS 头 | `routes.ts:218-235`、`package.json` 的 `cors` 依赖未使用 |
| 高 | SSE 无事件 id / 回放（同 4.2） | `routes.ts:765-785`、`hub.ts:128-134` |
| 中 | 消息接口只有 `limit`，无 `before/after` 游标 | `db.ts:1520-1527`、`routes.ts:794-795` |
| 中 | 上传无鉴权/限速；7 天物理删除与 1 年 immutable 缓存矛盾 | `routes.ts:878-923`、`index.ts:20-37` |
| 中 | 无 Web Push / 系统通知 / 未读计数（只有 attention 的 unread） | `proactive.ts:1814-1827` |
| 中 | 只有明文 HTTP；iOS ATS / Android cleartext 默认阻止原生直连 | `index.ts:128` |
| 低 | Bridge Token 通过 `?token=` 传递，会进入日志 | `routes.ts:178-182`、`bridge/cli.ts:589` |
| 低 | 上传扩展名取 `originalname`，无 `X-Content-Type-Options`，手机照片 EXIF 未剥离 | `routes.ts:127-141`、`:920-922` |

### 4.4 原生方案调研（2026 年现状）

| 方案 | 复用现有 UI | 移动体验 | 包体/内存 | 主要问题 |
| --- | --- | --- | --- | --- |
| Tauri 2（桌面 + 移动） | 高（WebView） | 中低 | 5–10MB / ~50MB | 移动端插件生态薄，推送/前台服务要自写原生插件 |
| React Native / Expo | 低（需重写 UI） | 高 | 30–60MB | Tailwind v4 只有 NativeWind v5 preview；两套 UI 漂移 |
| Capacitor 8 | 最高（直接装 Web 产物） | 高 | WebView 壳 | 后台保活要写原生；iOS 需 Mac 构建 |
| 纯 PWA | 最高 | 中（受浏览器限制） | 0 | iOS 安装后才有推送；后台 WebSocket 约 30 秒被挂起 |

**推送现实：**

- **Android**：前台服务 + OkHttp 长连 + 本地通知，纯局域网可用；也可选自托管 ntfy（UnifiedPush）。
- **iOS**：PWA Web Push 走 APNs（iOS 16.4+，必须安装到主屏）；原生 App 走 APNs 需要开发者账号 + Mac + relay；纯离线局域网无解。
- **结论**：Android 先做到完全自托管；iOS 第一版只做「前台提示 + 角标 + 有网时 PWA 推送」。

---

## 5. 总体架构

### 5.1 角色划分

```
┌──────────────┐   ┌──────────────┐   ┌──────────────┐
│ 手机原生壳    │   │ 桌面单包      │   │ 浏览器 / PWA  │
│ Capacitor 8  │   │ Electron     │   │              │
└──────┬───────┘   └──────┬───────┘   └──────┬───────┘
       │  HTTPS/Tailscale │  同源 HTTP       │
       └──────────────────┼──────────────────┘
                          ▼
                 ┌─────────────────┐
                 │ Hub（唯一数据源） │  Express + SQLite + SSE
                 │  + Bridge 管理   │
                 └────────┬────────┘
                          │ 长连接
                          ▼
                 ┌─────────────────┐
                 │ Bridge → CLI     │  Codex / Claude / kscc / dsh
                 └─────────────────┘
```

- **Hub 永远是唯一数据源**，客户端不持有业务状态，只做缓存与渲染。
- **桌面端单包**同时托管 Hub、Bridge 与 UI；关闭窗口后驻留托盘，手机仍可访问。
- **手机端是 Hub 的远程客户端**，不内置模型，不跑 CLI。

### 5.2 客户端矩阵

| 客户端 | 形态 | 首次交付 | 说明 |
| --- | --- | --- | --- |
| 浏览器 | 现有 SPA | 保持 | 桌面/手机临时访问 |
| PWA | 可安装 Web App | M2 | 手机主路径；iPhone 用户只做这一条 |
| 桌面单包 | Electron | M3 | 一个安装包含 Hub + Bridge + UI |
| Android 原生壳 | Capacitor 8 | M4（仅当日常用 Android） | 前台服务 + 本地通知，侧载 APK |
| iOS 原生壳 | 不做 | —— | 只打磨 iOS PWA；后台通知受 APNs 限制，不引入 relay |

### 5.3 技术选型

| 层 | 选择 | 理由 |
| --- | --- | --- |
| 手机过渡 | **PWA**（manifest + Service Worker + Tailscale Serve HTTPS） | 零原生代码，1–3 天可安装；验证移动端体验 |
| 手机正式 | **Capacitor 8 原生壳（仅当日常用 Android）** | 100% 复用现有 React UI；能写 Kotlin 插件做前台服务、本地通知、安全存储；iPhone 用户只做 PWA |
| 桌面正式 | **Electron 单包** | 可直接复用现有 Node Hub 与 Bridge；Hub 跑在 `utilityProcess`/子进程，主进程只管窗口、托盘与生命周期；托盘/自启/更新成熟 |
| 不选 | React Native / Expo | 需重写整套 DOM + Tailwind UI，与「复用现有代码」冲突 |
| 不选 | Tauri 2 移动端 | 2026 年仍明显不如桌面成熟，推送/前台服务要自写原生插件 |
| 备选 | Tauri 2 桌面壳 | 包体 5–10MB，但 Hub/Bridge 需要 Node sidecar，复杂度换体积 |

> 桌面端选 Electron 而不是 Tauri，核心原因是「一个软件」要把 Hub + Bridge 一起打包。**但不能把 Hub 直接跑在主进程里**：Hub 负责 spawn CLI、持有 SQLite 与长连接，一旦崩溃会连窗口一起挂。正确做法是先做一次 30 分钟 spike 验证目标 Electron 版本是否带 `node:sqlite`（不同版本捆绑的 Node 不同，只有 Node ≥22.13 才免 `--experimental-sqlite`，且 Electron 是自编译 Node，历史上出现过模块未编入的情况）；验证通过后把 Hub 放进 `utilityProcess` 或独立子进程，主进程只负责窗口、托盘、单实例与崩溃重启。若 `node:sqlite` 不可用，回退到 `better-sqlite3` 或系统 Node 子进程，不要在主进程里赌。

### 5.4 共享传输层

把 `src/api.ts` 与 `src/store.ts` 的传输部分抽成接口，UI 不直接依赖 `fetch` / `EventSource`：

```ts
interface HubTransport {
  request<T>(path: string, init?: RequestInit): Promise<T>;
  subscribe(roomId: string, cursor: number | null, handlers: RoomHandlers): () => void;
  upload(file: File, onProgress: (p: number) => void): Promise<Attachment>;
  getDeviceToken(): Promise<string | null>;
  setDeviceToken(token: string | null): Promise<void>;
}
```

- Web/PWA：`fetch` + `EventSource`（同源 Cookie；跨源时用一次性 ticket）。
- 桌面：Hub 跑在 utilityProcess，窗口加载 `http://127.0.0.1:<port>`（同源），零 CORS。
- 手机：**本地打包壳**，配对页与离线页随 App 发布，不使用 `server.url`；页面 Origin 是 `capacitor://localhost`，因此需要 6.6 的 CORS 白名单。Hub 地址在配对后持久化，运行时通过传输层接口访问。**EventSource 不能设置 Authorization 头**，所以壳内用 `fetch` + `ReadableStream` 手写 SSE 解析（或原生 OkHttp 长连），`subscribe` 不能假设能用 `EventSource`。代价是 UI 版本与 Hub 协议要做版本协商（见 6.8）。

---

## 6. 协议与数据模型（v1）

### 6.1 设备配对与鉴权边界（不引入账号）

「无账号」不等于「无凭据」。评审指出：`tailscale serve` 是反向代理，Hub 看到的所有 tailnet 请求都来自 `127.0.0.1`；如果按「loopback 即可信」实现，tailnet 里任何设备都能生成配对码。同时 `Origin` / `Host` 可以被非浏览器客户端伪造，只能防 CSRF，不能当鉴权。因此协议按下面的边界重写。

#### 6.1.1 监听与信任边界

| 配置 | 监听地址 | 鉴权 |
| --- | --- | --- |
| 默认 | `127.0.0.1` | 本机浏览器免令牌；远程必须经 `tailscale serve` |
| 远程推荐 | `127.0.0.1` + `tailscale serve --bg 8787` | Serve 注入 `Tailscale-User-Login` / `X-Forwarded-*`，Hub 只信任「socket 来自 loopback 且三个转发头齐全」的请求 |
| 局域网直连（opt-in） | 不支持 | **v1 不做**；v2 再评估自签证书 + 证书固定，明文 HTTP 永不当安全边界 |
| 公网 | 不支持 | 不要映射端口；`tailscale funnel` 不带身份头，视为不可信 |

- `AGENT_HUB_AUTH` 默认即为 `required`（非 loopback 场景）；不再提供「无令牌同源」作为默认。
- **判定顺序**：socket 非 loopback → 必须设备令牌/会话；socket 是 loopback 且**没有** `X-Forwarded-*` → 本机浏览器，但**必须校验 Host 是 localhost / 127.0.0.1 / [::1]**（防 DNS rebinding）；socket 是 loopback 但**带** `X-Forwarded-*` → 视为经 Serve 的远程请求，必须通过 `tailscale whois` 身份校验，失败则要求设备令牌。
- **预认证白名单**：`/api/health`、`/api/version`、`/api/pairing/claim`、`OPTIONS` 在鉴权前放行，但仍走 Host 允许列表与限速；`OPTIONS` 必须 204 且带 CORS 头。
- **中间件顺序**：CORS/预检 → Host 允许列表 → 限速 → 鉴权 → 路由。CORS 必须在鉴权前，否则 Capacitor 壳的 `OPTIONS` 会被 401 挡掉。
- **`Sec-Fetch-Site` 只放行 `same-origin` 与 `none`**；`same-site`（同 tailnet 的其他 `*.ts.net` 页面）与 `cross-site` 一律 403。
- `Host` 头**不能**作为本机判定依据：Tailscale Serve 会原样转发客户端 Host，tailnet 成员可以伪造 `Host: 127.0.0.1`。本机判定只看 socket 的 remote address；Host 只用来**拒绝**（DNS rebinding）。
- 若同时绑定 `0.0.0.0`（v1 不支持），Hub 必须**丢弃**来自非 loopback 的 `Tailscale-User-Login` / `X-Forwarded-*`，防止直连伪造。

#### 6.1.2 配对码生成

```http
POST /api/pairing/codes
  → { code: "483920", expiresAt: 1794930000000 }
```

- 只允许**本机 UI（loopback）**或**经 Serve 验证的 tailnet 身份**生成；验证链：socket 来自 loopback → `X-Forwarded-For` / `X-Forwarded-Proto` / `X-Forwarded-Host` 齐全 → 用 `tailscale whois` 解析 `X-Forwarded-For` 并与 `Tailscale-User-Login` 匹配 → 登录名在 `TAILSCALE_ALLOWED_LOGINS` 白名单内。
- 6 位数字只有 100 万种组合，**不能只按 IP 限速**（经代理后所有请求可能是同一个 IP）。必须同时有：
  - **每个 active pairing window 的全局失败计数**：错误猜测匹配不到 code 行，计数必须挂在窗口上；同一窗口失败 5 次立即作废，窗口内所有 code 一起失效；
  - **每来源限速**：生成 5 次/分钟、claim 10 次/分钟；
  - **全局限速**：claim 100 次/小时，超过后暂停发码 10 分钟；
  - 配对码只存 `code_hash`，展示后即从内存清除，禁止写入日志。
- TTL 5 分钟、单次消费；新码生成时旧码立即失效。

#### 6.1.3 配对码消费

```http
POST /api/pairing/claim
  { code, deviceName, platform }        // platform: ios | android | desktop
  → { deviceId, token }                 // 原生端：token 只回显一次
  → Set-Cookie: ag_session=...          // 浏览器：HttpOnly + Secure + SameSite=Lax
```

- **原生客户端**：返回设备令牌，客户端存 Keychain / Keystore；之后所有请求带 `Authorization: Bearer <token>`。
- **浏览器**：不把令牌放进 `localStorage`，改为签发 HttpOnly 会话 Cookie；写请求仍叠加 `Origin` / `Sec-Fetch-Site` 校验（CSRF 防护，不是鉴权）。
- 会话默认 30 天滑动过期，可在「设置 → 连接 → 已配对设备」里吊销。
- `x-run-token` 与设备令牌完全隔离：Agent 运行令牌不能管理设备、不能生成配对码、不能代替用户审批。

#### 6.1.4 设备管理

```http
GET    /api/devices
  → [{ id, name, platform, lastSeenAt, revokedAt }]
DELETE /api/devices/:id          // 吊销，立即断开该设备的 SSE
POST   /api/devices/:id/rotate   // 轮换令牌，旧令牌 5 分钟宽限
```

#### 6.1.5 Bridge Token 迁移

- 新增 `bridges.token_hash`、`token_last4`、`token_rotated_at`；启动迁移时把现有明文 token 哈希写入并清空明文。**旧 Bridge 不需要改配置即可继续连接**：Hub 对收到的 token 做哈希后比对。
- 迁移后无法再查看旧 token 全文，只能看到 `last4`；需要完整 token 时走 `POST /api/bridges/:id/rotate`，新 token 只回显一次，旧 token 5 分钟后失效。
- 新 Bridge 使用 `Authorization: Bearer` 或 `x-bridge-token` 头；服务端保留一个版本的 `?token=` 兼容并打废弃日志，下一版移除。
- `GET /api/bridges` 只返回 `id/name/online/lastSeenAt/last4`，**永不返回 token**。
- Bridge 与 Hub 的握手带 `protocolVersion`，Hub 拒绝低于最低版本的连接并返回明确错误（见 6.8）。

#### 6.1.6 局域网直连的明文风险（v1 直接不做）

评审指出：如果走 `http://` + 设备令牌，令牌在局域网里是**明文传输**，同网段的人可以嗅探并重放；浏览器的 `Secure` Cookie 在非 localhost 的 HTTP 下也会失效。因此「局域网直连」不能当成受保护的默认路径。

**v1 决策**：远程只支持 **Tailscale Serve（HTTPS）**；局域网明文与自签证书 + 证书固定**整体推迟到 v2**。这样 M4 不需要短时效令牌、设备绑定、明文警告这一整套，工作量明显减少。

| 方案 | 传输 | 安全性 | v1 |
| --- | --- | --- | --- |
| A. Tailscale Serve（推荐） | HTTPS（`*.ts.net`） | 受信任证书 + tailnet 边界 + 身份头 | **支持** |
| B. 自签证书 + 证书固定 | HTTPS | 原生客户端固定公钥；浏览器会告警 | v2 再评估 |
| C. 明文 HTTP + 令牌 | HTTP | **令牌可被同网段嗅探/重放**，不是安全边界 | **不支持** |

落地规则：

- **浏览器只允许两种入口**：本机 `localhost`，或 Tailscale Serve 的 HTTPS。不对非 localhost 的 HTTP 提供登录/配对页。
- **原生客户端只连 Tailscale HTTPS**；配对页检测 Tailscale 状态，未登录时提示先登录，不提供「继续用 HTTP」。
- `tailscale funnel`（公网）不带身份头，不支持。
- 如未来确实需要无 Tailscale 的局域网，再按 B 方案单独评估，不在 v1 范围。

### 6.2 事件序号与断线回放

评审指出：房间内递增的 `seq` 与 SSE 的 `Last-Event-ID`（只有一个值）冲突；Android 前台服务不可能为每个房间各开一条长连。因此改为 **Hub 级全局递增 seq + 单条多路复用流**。

```http
GET /api/events?rooms=r1,r2
Last-Event-ID: 12345
Authorization: Bearer <device-token>   // 或已配对 Cookie

id: 12346
data: {"seq":12346,"type":"message_end","roomId":"r1","payload":{...}}
```

- **一个 Hub 一条全局 seq**，事件信封统一为 `{ seq, type, roomId, payload }`；`roomId` 为 `null` 表示全局事件（提案、主动提醒、设备状态）。
- 客户端只建**一条** SSE 连接；用 `?rooms=` 声明当前关心的房间，服务端过滤房间事件，全局事件始终下发。切房时重连同一条流并带 `Last-Event-ID`（仍只有一条连接），或调用 `POST /api/events/filter` 更新过滤集合；不要为每个房间各开一条长连。切到新房间时补拉该房间快照，避免错过切换窗口内的事件。
- SSE 写 `id: <seq>` 与 `retry: 3000`；`Last-Event-ID` 是全局游标，重连后从该 seq 之后补发。
- **EventSource 不能设置 `Authorization` 头**：浏览器/PWA 用 Cookie 鉴权；Capacitor 壳与 Android 前台服务用 `fetch` + `ReadableStream` 或原生 OkHttp 长连，带 `Authorization`；跨源且必须用 EventSource 时，先 `POST /api/events/ticket` 换一次性、60 秒、单次使用的 `?ticket=`，**禁止把长期令牌放 query**。
- **只给关键事件分配 seq 并回放**：`message_end`、`run_update`、`permission_request`、`clarification_request`、`proposal_request`、`proactive_message`、`attention_update`、`message_deleted`、`resync`。
- **`delta` 不分配 seq、不回放、不落库**：它只是流式增量，真相在 `messages` 表。慢客户端或重连时直接拉快照。
- **`message_end` 必须携带完整内容**（或携带 `messageId` 让客户端按 id 重拉），客户端用「替换」而不是「追加」，避免丢了 delta 后留下残缺文本。
- 回放缓冲：Hub 内存环形缓冲（默认 4096 条或 24 小时，取先到者），**不写 `room_events` 表**；进程重启、缓冲溢出、客户端游标过旧时，下发 `{ type: 'resync', roomId: null }`，客户端走全量快照 + 消息游标补拉。
- 背压：`res.write` 返回 `false` 时标记该客户端落后；落后期间丢弃 `delta`，保留关键事件；关键事件也堆积到上限时主动断开，让客户端重连并 `resync`。
- 心跳保留 `: ping`（15 秒）；服务端在心跳里检查 `lastWriteAt`，90 秒无成功写入即关闭半开连接。
- 客户端 `onOpen` 在非首次连接时主动拉一次房间快照与最近消息，作为兜底；`appendDelta` 未命中时降级为按 id 重拉，不再静默丢弃。

### 6.3 消息游标分页

```http
GET /api/rooms/:id/messages?before=<createdAt>_<id>&limit=50
→ { messages: [...], nextCursor: "...", hasMore: true }
```

- 复合游标 `(created_at, id)`，建 `(room_id, created_at, id)` 索引。
- 移动端下拉加载历史；首屏只拉 50 条 + 未读上下文。

### 6.4 上传

- 上传接口挂设备令牌；单文件 10MB、最多 4 个。
- 客户端用 XHR/ReadableStream 报进度，`AbortController` 取消；失败重试 1–2 次。
- 取消或切房时调用 `DELETE /api/uploads/:id` 回收；未引用附件 24 小时 GC。
- 图片响应改 `Cache-Control: private, max-age=86400`，补 `X-Content-Type-Options: nosniff`。
- 手机端上传前用 canvas 压缩到长边 2048、质量 0.85，剥离 EXIF 定位。

### 6.5 推送与已读

- `push_subscriptions(id, device_id, endpoint, p256dh, auth, created_at)`。
- 触发点：`message_end`（Agent 回复）、`permission_request`、`clarification_request`、`proposal_request`、P0/P1 主动提醒。
- 每设备已读游标：`POST /api/devices/:id/read { roomId, messageId }`，`GET /api/unread` 由服务端差值计算。
- Web Push 使用 VAPID（env 注入），仅在 HTTPS（Tailscale Serve）下注册。
- Android 原生壳不依赖 Web Push：前台服务长连 + 本地通知。

### 6.6 CORS / 代理 / TLS

- **中间件顺序**：CORS/`OPTIONS` 预检（204）→ Host 允许列表 → 限速 → 鉴权 → 路由。CORS 必须在鉴权之前，否则 Capacitor 壳带 `Authorization` 的预检会被 401 挡掉。
- **默认只监听 `127.0.0.1`**；远程访问走 `tailscale serve`。这是唯一能让身份头不可伪造的部署方式：只有本机代理能连到 loopback 端口。
- 新增 `APP_ALLOWED_ORIGINS` 白名单：对 `capacitor://localhost`（iOS）、`http://localhost`（Android）、`tauri://localhost` 返回 `Access-Control-Allow-Origin` + `Vary: Origin`。原生壳使用本地打包页面，必须走 CORS。
- **`Origin` / `Host` 不是鉴权**：`Origin` 只做 CSRF 防护；`Host` 在 Serve 后面会被原样转发，tailnet 成员可以伪造 `Host: 127.0.0.1`。本机判定只看 socket 的 remote address；本机分支必须校验 Host 是 localhost / 127.0.0.1 / [::1]，否则拒绝（DNS rebinding）。
- **`Sec-Fetch-Site` 只放行 `same-origin` 与 `none`**；`same-site`（同 tailnet 的其他 `*.ts.net` 页面）与 `cross-site` 一律 403。
- **信任代理的条件**：socket 来自 loopback，且 `X-Forwarded-For` / `X-Forwarded-Proto` / `X-Forwarded-Host` 齐全；再通过 `tailscale whois` 解析 `X-Forwarded-For` 并与 `Tailscale-User-Login` 匹配。不满足时忽略这些头。
- **预认证白名单**：`/api/health`、`/api/version`、`/api/pairing/claim`、`OPTIONS` 在鉴权前放行，但仍走 Host 允许列表与限速。
- Host 允许列表（localhost、私有网段、`*.ts.net`、配置域名）只作为 DNS rebinding 的纵深防御，不能替代令牌。
- 文档明确：原生 App 走 Tailscale HTTPS；v1 不支持局域网明文（见 6.1.6），不提供 ATS / cleartext 例外。
- `app.set('trust proxy', ...)` 仅在上面「信任代理」条件成立时开启，避免任意客户端伪造 `X-Forwarded-*`。

### 6.7 新增与迁移数据表

```sql
-- 设备与会话
CREATE TABLE devices (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  platform TEXT NOT NULL,          -- ios | android | desktop | browser
  token_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER,
  revoked_at INTEGER
);

CREATE TABLE pairing_windows (
  id TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  invalidated_at INTEGER
);

CREATE TABLE pairing_codes (
  code_hash TEXT PRIMARY KEY,
  window_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE browser_sessions (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL,
  session_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  last_seen_at INTEGER,
  revoked_at INTEGER
);

-- 已读游标与推送
CREATE TABLE read_cursors (
  device_id TEXT NOT NULL,
  room_id TEXT NOT NULL,
  last_message_id TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (device_id, room_id)
);

CREATE TABLE push_subscriptions (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL,
  endpoint TEXT NOT NULL,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

-- 迁移与版本
CREATE TABLE schema_migrations (
  version INTEGER PRIMARY KEY,
  applied_at INTEGER NOT NULL
);

-- Bridge Token 迁移（不建新表，ALTER 现有 bridges）
-- token            -> 迁移后清空
-- token_hash       -> sha256(token)
-- token_last4      -> 迁移后展示用
-- token_rotated_at -> 轮换时间
```

> **不再建 `room_events` 表。** 事件回放使用内存环形缓冲；`delta` 不落库、不回放。这样避免每 80ms 一帧把表写爆，也避免「回放残缺 delta」的问题。审计与历史仍以 `messages` / `audit_log` 为准。

### 6.8 协议版本与兼容

```http
GET /api/version
→ {
    hubVersion: "0.2.0",
    protocolVersion: 2,
    minClientProtocol: 2,
    features: ["global-events", "device-auth", "cursor-pagination", "push"]
  }
```

- 所有客户端与 Bridge 在握手时带 `X-Client-Protocol`；低于 `minClientProtocol` 返回 `426 Upgrade Required` 与下载/升级提示。
- `features` 用于灰度：例如 `device-auth` 未开启时，旧浏览器仍可按 loopback 模式工作。
- 数据库迁移用 `schema_migrations` 记录版本；启动时先备份再迁移，失败回滚并拒绝启动。
- 旧 Bridge 兼容一个版本：Hub 同时接受 `Authorization` 与 `?token=`（后者打废弃日志），下一版移除；迁移期间不强制所有 Bridge 同时升级。

---

## 7. 实施计划

### M0a · 鉴权与迁移（3–4 天，P0）

- [ ] 默认绑定 `127.0.0.1`；非 loopback 请求强制设备令牌/会话（`AGENT_HUB_AUTH=required` 为默认）；v1 不做局域网明文。
- [ ] 中间件顺序：CORS/`OPTIONS` 预检（204）→ Host 允许列表 → 限速 → 鉴权 → 路由；预认证白名单 `/api/health`、`/api/version`、`/api/pairing/claim`、`OPTIONS`。
- [ ] 本机分支校验 Host 是 localhost / 127.0.0.1 / [::1]；IPv4 映射地址 `::ffff:127.0.0.1` 归一化。
- [ ] 写请求 `Sec-Fetch-Site` 只放行 `same-origin` / `none`；`same-site` 与 `cross-site` 403。
- [ ] `GET /api/bridges` 脱敏；Bridge Token 改哈希存储；迁移现有明文；新增轮换接口。
- [ ] Bridge 改用 `Authorization` 头，保留一个版本的 `?token=` 兼容并打废弃日志。
- [ ] 设备配对 + 设备令牌 + 浏览器会话 + 吊销（`devices` / `pairing_windows` / `pairing_codes` / `browser_sessions`）。
- [ ] 配对码：5 分钟 TTL、单次消费、**失败计数挂在 active pairing window 上（5 次作废整个窗口）**、来源与全局限速；生成只允许本机 UI 或经 `tailscale whois` 验证的 Serve 身份。
- [ ] `tailscale whois` 用 `execFile` + `net.isIP` 校验，2 秒超时、fail closed；`TAILSCALE_WHOIS_CMD` 只在 `NODE_ENV=test` 生效；默认白名单取本机 Tailscale 登录用户。
- [ ] 跨源 SSE 用一次性 ticket；`/api/events` 支持 `Authorization` 与 Cookie 两种鉴权方式。
- [ ] `GET /api/version` + `X-Client-Protocol` + `schema_migrations`；启动备份与失败回滚。
- [ ] 上传鉴权、`private` 缓存头、`nosniff`。
- [ ] 上传限制常量抽到 `shared/constants.ts`，前后端共用。

**验收**：`test:phase0` / `test:bridge` 全绿；新增配对、代理头伪造、DNS rebinding、`OPTIONS` 预检、协议版本、Token 迁移 E2E；curl 无法从 `GET /api/bridges` 拿到 token；未经 Serve 身份验证且无令牌的远程请求返回 401；旧 Bridge 仍可连接。

**实施记录（2026-11-18）**：

- 已完成 #49 Bridge Token 脱敏与哈希迁移、#50 鉴权中间件与监听边界、#52 Tailscale whois 身份校验、#53 协议版本与 `schema_migrations`。
- #51 设备配对/浏览器会话在 v1 不需要：Serve 身份直接作为设备身份；配对流程推迟到 v2。
- 测试：`test:phase0` 65、`test:auth` 18、`test:bridge` 13、`test:memory` 45、`test:proposal` 30、`test:proactive` 28、`test:summary` 16；UI 65 项全部通过。

### M0b · 全局事件流与分页（2–3 天，P0）

- [ ] **Hub 级全局 seq + 单条 `/api/events` 多路复用流**；`Last-Event-ID` 回放、`resync`、慢客户端背压与连接清理。
- [ ] 关键事件回放（内存环形缓冲，`delta` 不落库）；`message_end` 携带完整内容。
- [ ] 消息 `(created_at, id)` 游标分页。
- [ ] 上传进度/取消、失败重试、取消回收。
- [ ] 客户端重连重同步与 `appendDelta` 降级重拉。

**验收**：新增全局事件流、回放、断线重同步、游标分页、上传取消 E2E；`delta` 不占用 seq、不回放；慢客户端丢 delta 后 `message_end` 内容完整。

**实施记录（2026-11-18）**：

- 新增 `GET /api/events?rooms=`：Hub 级全局 `seq`、单条多路复用、`Last-Event-ID` 回放、`resync`、慢客户端丢弃 delta；`message_end` 携带完整内容。
- 新增 `GET /api/rooms/:id/messages/page?before=&limit=`：`(created_at,id)` 复合游标、`nextCursor`、`hasMore`；前端「加载更早消息」。
- 上传改为 XHR 进度 + `AbortController` 取消，Composer 显示百分比与取消按钮。
- 测试：`test:events` 14 项；全量回归通过。

### M1 · 手机 Web 适配（3–5 天，P0）

- [ ] 根容器改 `h-[100dvh]`，安全区直接写在 App 根节点，删除 `#root` padding。
- [ ] `viewport` 加 `interactive-widget=resizes-content`；补 `visualViewport` 兜底。
- [ ] 所有 bottom-sheet / 抽屉加安全区；`AgentEditorModal` 改 `createPortal`；成员抽屉接入 `modalStack`。
- [ ] 待办卡片合并为单一可滚动区（总高 ≤ 40vh），保证 Composer 永远可见。
- [ ] 设置弹窗手机端改顶部横向 tab，表单行 `flex-col sm:flex-row`。
- [ ] Composer：发送键改为设置项（Enter 发送 / Ctrl+Enter 发送 / 触屏换行），加 `enterKeyHint`、拍照入口、客户端压缩。不要只靠 `pointer: coarse` 判断，避免误伤带键盘的 iPad。
- [ ] 触摸目标统一 ≥ 44px（`max-md:` 前缀或扩大热区）。
- [ ] 断点调整为 `lg` 三栏；侧栏 `max-w-[86vw]`；Toast 加安全区偏移。
- [ ] `MessageBubble` memo + 按 id 选择器；长列表 `content-visibility`。
- [ ] 轮询加 `visibilityState` 守卫；面板内 `overscroll-behavior: contain`。
- [ ] PWA：`orientation: any`、192/512 PNG、apple-touch-icon 180、主题色对齐。**Service Worker 放到 M2，避免与 M1 重复。**

**验收**：Puppeteer 在 375×667、390×844、393×852、768×1024 四档视口下无横向滚动、Composer 可见、主要按钮 ≥44px；真实 iPhone/Android 各走查一次。

**实施记录（2026-11-18）**：

- 根容器 `100dvh` + App 安全区；`interactive-widget=resizes-content`；所有底部弹层补 `env(safe-area-inset-bottom)`；`AgentEditorModal` 改 `createPortal`；成员抽屉接 `modalStack` 并提到 z-60。
- 待办卡片合并为单一滚动区（≤40dvh），Composer 始终可见；设置页手机横向 Tab；`lg` 三栏；侧栏 `min(300px,86vw)`；Toast 安全区偏移。
- Composer 发送键设置（手机默认 Enter 换行）、`enterKeyHint`；触控目标统一 ≥44px；`MessageBubble` 改 `memo` + 按 id 选择器；轮询加 `visibilitychange` 守卫；ProactiveCard 稍后菜单改移动端 ActionSheet；表格 `overscroll-behavior-x: contain`。
- PWA：`orientation: any`、192/512 PNG、apple-touch-icon 180、主题色对齐。
- 测试：`test:mobile-ui` 25 项；全量 **319 项通过**。

### M2 · PWA 与通知（3–5 天）

- [ ] `tailscale serve --bg 8787` 作为推荐 HTTPS 路径，文档写清证书与安装步骤。
- [ ] Service Worker：壳缓存 + 离线页；`skipWaiting` / `clients.claim`。
- [ ] Web Push 订阅（Android Chrome / iOS 16.4+ 安装 PWA）；服务端 VAPID + 推送触发。
- [ ] 未读计数与已读游标；通知点击直达房间/提案。
- [ ] 断线横幅、离线禁用发送、回前台自动重连 + 快照同步。

**验收**：Android 安装 PWA 后锁屏能收到 Agent 回复通知；iOS 安装后能收到（有网时）；断网重连后消息不丢。**GMS 真机测试**：装 PWA 到主屏 → 锁屏 → 从另一台设备发消息，记录是否收到通知；收不到则 M4 的 Android 前台服务壳为刚需。

**实施记录（2026-11-18）**：

- 新增 `public/sw.js`：应用壳缓存、离线回退、`push` / `notificationclick`；生产构建在 `main.tsx` 注册。
- 服务端 `server/push.ts`：VAPID 密钥首次生成并写入 `meta`；`push_subscriptions` 表；`GET /api/push/vapid-public-key`、`POST/DELETE /api/push/subscribe`；`broadcastRoom` 对 Agent 回复、审批、澄清、提案、P0/P1 提醒触发推送。
- 已读游标：`read_cursors` 表、`POST /api/read`、`GET /api/unread?clientId=`；侧栏房间未读徽章；进入房间/收到当前房间消息时标记已读。
- 设置 → 连接新增「系统通知」开关；`AGENT_PUSH_DISABLED=1` 用于测试禁用网络投递。
- 测试：`test:push` 11 项；Service Worker/图标/manifest 由 `test:mobile-ui` 覆盖；全量 **330 项通过**。
- **真机结论（2026-11-18）**：Chrome 报 `Registration failed - push service error`，服务端 `push_subscriptions` 为 0；该 Redmi 国行没有可用的 GMS/FCM，PWA Web Push 在此设备不可用。**M4 改为必需**。

### M3 · 桌面端单包（1.5–2 周）

- [ ] **Spike（先做，0.5 天）**：验证目标 Electron 版本是否带 `node:sqlite`；不可用则改 `better-sqlite3` 或系统 Node 子进程。
- [ ] Hub 跑在 `utilityProcess` 或独立子进程，主进程只负责窗口、托盘、单实例、崩溃重启与日志转发。
- [ ] 数据目录固定到 `%APPDATA%/AgentGroup`，单实例锁，端口冲突时自动选择。
- [ ] 窗口加载 `http://127.0.0.1:<port>`（同源，零 CORS）；`contextIsolation` + 最小 preload。
- [ ] 托盘、开机自启、关闭到托盘、退出确认；Hub/Bridge 生命周期与崩溃重启。
- [ ] 自动更新（自托管更新源 + 签名）；日志轮转与「打开日志目录」。
- [ ] 设置页显示 Hub 地址、Tailscale 状态、配对二维码（给手机扫码）。
- [ ] 迁移脚本：复用现有 `data/app.db`，首次启动检测并提示备份；Bridge Token 迁移与协议版本握手。

**验收**：全新机器安装后，桌面端能启动 Hub + Bridge，手机扫码配对后收发消息；关闭窗口后手机仍可用；Hub 崩溃后窗口与托盘不退出并能自动重启；升级不丢数据。

### M4 · Android 原生壳（1.5–2 周；iOS 线已砍）

**M4 前置检查（先做，10 分钟）**：确认日常 Android 手机是否有 Google 服务（GMS / Play 商店 / Chrome 同步）。

- **有 GMS**：M2 的 PWA + Web Push 可能已经够用，M4 可以延后，先跑一段时间再决定是否投入。
- **没有 GMS（国行小米、华为等）**：Chrome 的 Web Push 走 FCM，收不到通知；**必须做 Android 前台服务壳**，用 OkHttp 长连 + 本地通知，完全绕开 Google。
- **当前状态：不确定**。计划上先**预留 M4**；M2 完成后做一次真机验收（装 PWA 到主屏 → 锁屏 → 从另一台设备发消息 → 看是否收到通知），再决定是否投入原生壳。
- iOS 线已砍：不做 Capacitor iOS 壳，只保留 PWA 打磨。

- [ ] Capacitor 8 工程（Xcode 26+ / JDK 21 / minSdk 24 / target 36），**本地打包壳**，不使用 `server.url`（只有 Android）。
- [ ] 配对页与离线壳随 App 发布；页面 Origin 为 `http://localhost`，走 M0a 的 CORS 白名单。
- [ ] 协议版本协商：App 启动时 `GET /api/version`，不兼容时提示升级，不发送写请求。
- [ ] 配对页：服务器地址（100.x / MagicDNS）+ Tailscale 状态检测 + 连通性测试 + 扫码/手输配对码。
- [ ] 设备令牌存 Keystore；支持吊销与重新配对。
- [ ] Android 前台服务：OkHttp 长连、本地通知、通知渠道、电池优化引导。
- [ ] 前后台切换、锁屏、网络切换的恢复策略；失败指数退避。
- [ ] 原生分享/拍照/相册、返回键、刘海屏安全区。
- [ ] 分发：Android 侧载 APK。

**验收**：Android 在纯 Tailscale、无公网、锁屏 30 分钟后仍能收到 Agent 回复通知；切 WiFi/Tailscale 后消息不丢；令牌吊销后立即失效；App 与 Hub 协议不兼容时给出明确升级提示而不是白屏。

**实施记录（2026-11-18）**：

- 轻量构建工具链：便携 OpenJDK 21（华为镜像）+ Android cmdline-tools 20.0 + platform 36 / build-tools 36.0.0，安装到 `C:\AndroidBuild`；Gradle 8.14.3。非 ASCII 路径用 `android.overridePathCheck=true`。
- Capacitor 8.6.2 本地壳（`webDir=dist`，`androidScheme=https`）；新增 `HubSetup` 配对页与 `agent-group:hub-base` 本地存储，`apiBase()` 支持绝对 Hub 地址。
- 新增 `ForegroundSyncPlugin` + `NotificationService`（Java/OkHttp SSE）：保持 `/api/events` 长连，收到 Agent 回复/审批/澄清/提案/P0-P1 时发本地通知；通知点击打开对应房间。权限：`POST_NOTIFICATIONS`、`FOREGROUND_SERVICE_DATA_SYNC`、`WAKE_LOCK`。
- 已构建 debug APK（约 7.8MB），通过 Tailscale 静态下载：`/agent-group-debug.apk`。
- **真机验收（2026-11-18）通过**：本地测试通知正常；服务端看到 `AgentGroupAndroid/1.0` 从手机 `100.64.0.10` 连入 `/api/events`；新消息的 Agent 回复能弹出本地通知。历史消息不补发（服务从连接后开始收事件）。
- **主动提醒收尾**：ProactiveCard 新增「收到」动作；`acknowledge` 关闭关注项，若来自 `commitment_due` 同时把承诺标记 `done`，避免检查点重复提醒；`close` 也复用同一收尾逻辑。
- **总助主动熟悉**：新增 `profile` 记忆（MemoryPanel「画像」Tab）；记忆整理员增量提取用户画像并注入总助 / 主动判断员；每日 09:00 / 21:00 生成个性化问候（画像 + 到期承诺 + 关注项），走 `message_end` 链路，手机原生壳可通知；设置 → 主动提醒可开关。**问候时间可配置（1–4 个）**，并会跳过静默/暂停/用户刚活跃（默认 120 秒）的场景；画像事实按天轮换，避免每天重复同一句。
- **总助说话方式**：Bridge 总助协议改为自然、简短、有温度；普通闲聊不先查工具、不强行派活；需要汇总时才上结构；禁止「作为 AI」「我理解您的需求」等套话；一次只问一个关键问题。问候文案也改为口语化。
- **闲聊模式**：新增 `companion` 调度，每天 10:30 / 15:30 / 20:30 按频率取前 1–3 个时间。消息不再由服务端拼模板，而是创建 `runs.kind = 'companion'` 的运行，由总助经本机 CLI 真实生成一句话；CLI 会话续上，所以用户回复后上下文连续。生成时注入用户画像与最近对话（脱敏、标记不可信），Bridge 注入「只输出一句话、不调工具、不派活」的闲聊协议。用户刚活跃时推迟 10 分钟重试（最多 2 次），静默 / 总助离线 / 连续 3 次未回复时暂停 24 小时；重新打开开关清除暂停；2 小时内可补发。设置 → 主动提醒可开关与调频。消息走 `message_end`，手机原生壳可通知。

### M5 · 多设备与体验打磨（持续）

- [ ] 多设备在线状态、已读、正在输入。
- [ ] 统一事件通道的过滤与带宽优化（按房间订阅、按设备过滤），去掉剩余轮询。
- [ ] 长列表虚拟化、图片懒加载、delta 合并。
- [ ] 可访问性：焦点陷阱、`inert`、屏幕阅读器标签、减少动效。
- [ ] 数据导出/备份（聊天、记忆、审计）。

---

## 8. UI 改造清单（按文件）

| 文件 | 改造 |
| --- | --- |
| `src/App.tsx` | `h-[100dvh]`、安全区、Toast 偏移、成员抽屉接 modalStack、`lg` 三栏 |
| `src/index.css` | 删除 `#root` padding、`touch-action: manipulation`、`user-select`、表格 `overscroll-behavior-x` |
| `index.html` | `interactive-widget=resizes-content`、PNG 图标 |
| `public/manifest.webmanifest` | `orientation: any`、PNG 192/512、主题色 |
| `src/components/ChatView.tsx` | 待办卡片合并、顶栏触摸目标、断线横幅 |
| `src/components/Composer.tsx` | 发送键设置项（不只看 `pointer: coarse`）、拍照入口、压缩、上传进度/取消 |
| `src/components/SettingsModal.tsx` | 手机横向 tab、表单行响应式、配对二维码 |
| `src/components/AgentsPanel.tsx` | 操作按钮触屏可见、44px 热区 |
| `src/components/AgentEditorModal.tsx` | `createPortal`、底部安全区 |
| `src/components/MemoryPanel.tsx` | 安全区、触摸目标、滚动 contain |
| `src/components/ProactiveCard.tsx` | 动作改 ActionSheet / portal 菜单 |
| `src/components/MessageBubble.tsx` | `memo`、按 id 选择器、灯箱缩放、44px 关闭 |
| `src/components/Sidebar.tsx` | `max-w-[86vw]`、安全区、`select-none` |
| `src/store.ts` | `visibilitychange`、重连重同步、`sending` 防重入、客户端幂等 id |
| `src/api.ts` | 超时/AbortController、content-type 校验、错误分类、上传进度 |

---

## 9. 测试与验收

### 9.1 自动化

| 类型 | 内容 |
| --- | --- |
| 视口矩阵 | 375×667、390×844、393×852、768×1024、1440×960；断言无横向溢出、Composer 可见、按钮 ≥44px、弹层不被裁切 |
| 安全区模拟 | CDP `Emulation.setDisplayFeaturesOverride` 注入刘海/底部指示条，验证底部内容可滚出 |
| 全局事件流 | 单连接多房间过滤、`Last-Event-ID` 补发、`resync`、`delta` 不回放、`message_end` 内容完整、慢客户端丢弃 delta 后不残缺 |
| 配对与鉴权 | 一次性码 TTL、单次消费、**active pairing window 失败 5 次作废整个窗口**、来源/全局限速、吊销立即失效、非 loopback 无令牌 401、伪造 `Tailscale-User-Login` / `Host` 被拒 |
| DNS rebinding / 预认证 | loopback + Host 为外部域名 → 403；`::ffff:127.0.0.1` 归一化；`OPTIONS` 预检 204；预认证端点限速但不 401；`Sec-Fetch-Site: same-site` → 403 |
| EventSource 鉴权 | 浏览器 Cookie 可用；Capacitor `fetch` 流式读取带 `Authorization`；跨源 EventSource 一次性 ticket；长期 token 放 query → 400 |
| 游标分页 | 同毫秒多条消息不重复/不遗漏 |
| 上传 | 鉴权、类型/大小限制、取消回收、`nosniff`、`private` 缓存头 |
| 迁移与兼容 | 旧明文 Bridge Token 自动哈希、旧 Bridge 仍可连接、轮换宽限期、`schema_migrations` 备份/回滚、`426` 协议版本 |
| 桌面 | Playwright `_electron.launch` 冒烟（启动、托盘、退出、Hub 崩溃自动重启、升级保留数据）；`node:sqlite` 可用性 spike |
| 回归 | 现有 11 套测试全绿 |

### 9.2 真机清单

- iPhone（刘海屏 + Home 指示条）与 Android（打孔屏 + 手势导航）各一台。
- 键盘弹出、横竖屏切换、锁屏 30 分钟、WiFi↔Tailscale 切换、弱网（限速/丢包）。
- 拍照上传、粘贴图片、长消息横向滚动、代码块复制。
- 通知点击直达对应房间/提案。
- **GMS 检查**：确认手机是否有 Google 服务；无 GMS 时，PWA Web Push 不可用，M4 的 Android 前台服务壳是刚需。

### 9.3 现有测试命令

```bash
npm run typecheck
npm run build
npm run test:phase0      # 58
npm run test:bridge      # 13
npm run test:memory      # 45
npm run test:memory-ui   # 16
npm run test:proposal    # 30
npm run test:proposal-ui # 10
npm run test:proactive   # 28
npm run test:proactive-ui# 17
npm run test:summary     # 16
npm run test:summary-ui  # 11
npm run test:ui          # 11
```

---

## 10. 风险与开放问题

| 风险 | 影响 | 缓解 |
| --- | --- | --- |
| 反向代理身份头伪造 | 绑定 `0.0.0.0` 时，tailnet/局域网成员可伪造 `Tailscale-User-Login` 或 `Host` 拿到本机权限 | 默认只监听 loopback；只在 loopback + 三个转发头齐全时信任身份；非 loopback 一律要求设备令牌；Host 只做纵深防御 |
| DNS rebinding | 恶意域名解析到 127.0.0.1，loopback + 无转发头被当成本机 | 本机分支强制校验 Host 是 localhost / 127.0.0.1 / [::1]；读接口同样校验 |
| 6 位配对码暴力破解 | 100 万种组合，按 IP 限速在代理后失效 | 失败计数挂在 active pairing window 上，5 次作废整个窗口；来源/全局限速 + 10 分钟发码冷却 |
| 预认证端点与 CORS 预检 | `/api/pairing/claim`、`/api/version`、`OPTIONS` 被鉴权挡住，手机连不上 | 显式预认证白名单；CORS 中间件排在鉴权之前，`OPTIONS` 直接 204 |
| EventSource 不能带 Authorization | Capacitor 壳无法用原生 EventSource 鉴权 | 壳内用 `fetch` + `ReadableStream` 或 OkHttp；跨源 EventSource 用一次性 ticket |
| Android 无 GMS | Web Push 走 FCM，国行小米/华为等收不到通知 | M4 前置检查 GMS；无 GMS 时做 Android 前台服务壳 + 本地通知 |
| iOS 后台通知依赖 APNs | 纯离线局域网无解 | 第一版只做前台提示 + 角标 + PWA 推送；不承诺离线后台 |
| Android 国产 ROM 杀后台 | 前台服务被削 | 引导电池白名单；退避重连；关键事件可回放/重拉 |
| Android 同时只能开一个 VPN | 手机已有其他 VPN 时 Tailscale 不可用，原生壳连不上 Hub | 配对页检测 Tailscale 状态并给出切换提示；支持局域网 IP 直连（需令牌） |
| Electron 内置 Node 不含 `node:sqlite` | 桌面端启动失败 | M3 先做 spike；不可用则回退 `better-sqlite3` 或系统 Node 子进程；Hub 不放主进程 |
| 旧 Bridge 迁移失败 | 升级后命令无法下发 | 双读哈希 + 明文兼容一个版本；轮换宽限 5 分钟；启动前备份 |
| 配对码 = 完整权限 | 泄露即本机用户 | 5 分钟 TTL、单次、全局失败作废、仅本机界面展示、禁止日志 |
| 两套客户端漂移 | 维护成本 | UI 共享、传输层接口化、`/api/version` 协议协商 |
| Electron 体积/内存 | 100MB+ | 可接受；后续可换 Tauri 壳 |
| 明文 HTTP | 原生被 ATS/cleartext 拦截 | 统一走 Tailscale HTTPS；给出例外模板 |
| App Store 4.2 | 纯 WebView 壳被拒 | 自用侧载/TestFlight，不押注商店 |
| 数据迁移 | 升级丢历史 | 固定数据目录、启动备份、版本号迁移 |

---

## 11. 工作量与里程碑

| 阶段 | 内容 | 预估 | 依赖 |
| --- | --- | --- | --- |
| M0a | 鉴权与迁移 | 3–4 天 | 无 |
| M0b | 全局事件流与分页 | 2–3 天 | M0a |
| M1 | 手机 Web 适配 | 3–5 天 | M0a（可并行部分） |
| M2 | PWA 与通知 | 3–5 天 | M0b、M1 |
| M3 | 桌面端单包 | 1.5–2 周 | M0a/M0b |
| M4 | 手机端（Android 壳或 iOS PWA 打磨） | 1.5–2 周 | M0b、M2 |
| M5 | 多设备与打磨 | 持续 | M1–M4 |
| 缓冲 | 签名/更新、ROM 保活调试、新增 E2E | 20–30% | 全程 |

**合计**：M0a–M4 约 **26–37 个人日**，加 20–30% 缓冲后约 **7–9 周**。v1.2 将 M0 拆为 M0a/M0b，并把 M0a 放宽到 3–4 天；M0 超期是后面所有阶段的连带风险，必须先做鉴权与迁移。

**建议顺序**：M0a → M0b → M1 → M2 → M3 → M4。M0a 的 Token 迁移与鉴权是后面所有客户端的地基，不建议跳过。

---

## 12. 已确认决策（2026-11-18）

1. **监听方式**：默认只监听 `127.0.0.1` + `tailscale serve`；**v1 只支持 Tailscale HTTPS，局域网明文与自签证书整体推迟**。浏览器只允许 localhost 或 Tailscale HTTPS；不接受明文令牌当作安全边界。
2. **桌面端**：Electron 单包 + Hub `utilityProcess`；M3 先做 `node:sqlite` spike，不通过回退 `better-sqlite3` 或系统 Node 子进程。Tauri 只作为未来包体积优化，不改 Hub 协议。
3. **手机端**：日常用 **Android**，所以 **M4 就是 Android 壳，iOS 线直接砍掉**。真机已确认无可用 GMS/FCM（Chrome 报 `push service error`），PWA Web Push 不可用，**M4 为必需**；先装 Android Studio + JDK 21 再实施，或先用自托管 ntfy 过渡。
4. **iOS 推送**：只保留 PWA 路径；不引入 APNs 中转（开发者账号 + Mac + 公网 relay 与本项目定位冲突）。iOS 原生壳不做。
5. **Tailscale 身份**：Serve 模式下优先用 `tailscale whois` 的节点 ID 作为设备身份（需 spike 确认字段）；可用则免配对，配对只留给非 Serve 场景（v1 暂不实现）。

### 尚未确定（不阻塞 M0a）

- **GMS 状态不确定**：先按「需要 M4」预留计划；M2 完成后做真机锁屏通知测试，再决定是否投入原生壳。
- `tailscale whois --json` / `tailscale status --json` 的具体字段名（`Node.ID` / `Node.StableID` / `Self.LoginName`），需要在已登录的 Tailscale 上实测。
- M0a/M0b 是否由同一个人连续做，还是拆给两个人并行（接口边界已按 6.1/6.2 切好）。

---

## 13. 附录

### A. 关键文件索引

| 文件 | 职责 |
| --- | --- |
| `server/index.ts` | 服务启动、静态资源、上传清理、监听地址 |
| `server/routes.ts` | REST、SSE、上传、Bridge、主动提醒、摘要接口 |
| `server/hub.ts` | Run 生命周期、Bridge 长连接、房间广播、权限中继 |
| `server/db.ts` | SQLite schema、迁移、查询 |
| `server/proactive.ts` | 主动性引擎 |
| `server/memory.ts` | 长期记忆与滚动摘要 |
| `server/proposals.ts` | 异步提案与信任中心 |
| `shared/types.ts` | 共享类型与事件契约 |
| `bridge/cli.ts` | Bridge 主循环、CLI spawn、stream-json |
| `bridge/mcp-permission.mjs` | MCP 权限中继与工具实现 |
| `src/api.ts` | 前端 REST/SSE 客户端 |
| `src/store.ts` | zustand 状态与事件处理 |
| `src/App.tsx` | 根布局 |
| `src/components/*` | 聊天、成员、设置、记忆、提案、主动提醒 |

### B. 术语表

| 术语 | 含义 |
| --- | --- |
| Hub | 自托管的服务端，唯一数据源 |
| Bridge | 跑在电脑上的守护进程，连接 Hub 并管理 CLI 子进程 |
| Run | 一次 Agent 执行，有状态、权限快照、令牌 |
| 提案（Proposal） | 跨房间写操作的异步审批单 |
| 主动性引擎 | 信号采集、检查点、判断、投递、学习 |
| 滚动摘要 | 会话过长时压缩历史，清空 session_id 开启新会话 |
| 设备令牌 | 原生客户端的长期能力凭据，可吊销，不是账号 |
| 事件序号（seq） | **Hub 级**单调递增事件编号，单条多路复用流共享，用于断线回放 |
| 关键事件 | 分配 seq 且可回放的事件；`delta` 不属于关键事件，不回放 |

### C. 参考来源

- Web Push for Web Apps on iOS and iPadOS：<https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/>
- Capacitor 官方文档：<https://capacitorjs.com/>
- Capacitor 版本支持与 Xcode 26 要求：<https://capawesome.io/blog/xcode-26-requirement-for-capacitor-apps/>
- Tauri 移动端现状与插件生态：<https://www.mayhemcode.com/2026/07/build-mobile-and-desktop-apps-from-one.html>
- Tauri 插件：<https://crates.io/crates/tauri-plugin-mobile-push>
- NativeWind / Tailwind 在 React Native 的限制：<https://nativewind.vercel.app/v5/core-concepts/tailwindcss>
- ntfy 自托管配置：<https://docs.ntfy.sh/config/>
- Tailscale Serve：<https://tailscale.com/kb/1312/serve>
- Node.js `node:sqlite` 文档：<https://nodejs.org/api/sqlite.html>
- Electron 发布时间线与 Node 版本：<https://www.electronjs.org/docs/latest/tutorial/electron-timelines>
- iOS 本地网络权限：<https://developer.apple.com/documentation/bundleresources/information_property_list/nslocalnetworkusagedescription>
- iOS ATS 本地网络例外：<https://developer.apple.com/documentation/bundleresources/information-property-list/nsapptransportsecurity/nsallowslocalnetworking>

### D. 三次评审关注点

v1.2 已确认四项决策（见第 12 节），并补充局域网明文风险（6.1.6）与独立的 [Tailscale 身份校验小设计](tailscale-auth-design.md)。建议评审重点确认：

1. **局域网直连**：只给原生客户端 + 短时效令牌（浏览器只允许 localhost/HTTPS），是否接受？
2. **M0 拆分**：M0a 鉴权与迁移 3–4 天、M0b 事件流与分页 2–3 天，合计 5–7 天，是否符合预期？
3. **whois 校验**：30 条伪造/边界测试矩阵是否覆盖足够？`tailscale whois` 失败是否坚持 fail closed？
4. **M4 二选一**：按实际设备决定做 Android 壳还是只打磨 iOS PWA，是否认可？

### E. 评审意见落实清单

| # | 评审意见 | 处理 | 位置 |
| --- | --- | --- | --- |
| 1 | `tailscale serve` 后所有请求来自 127.0.0.1，loopback 不能作为配对码生成依据 | 默认只监听 loopback；Serve 身份需 `tailscale whois` + 三个转发头；非 loopback 一律设备令牌 | 6.1.1、6.1.2、6.6 |
| 1 | `Origin` / `Host` 不是鉴权 | 明确只做 CSRF/纵深防御；本机判定只看 socket remote address | 6.1.1、6.6、风险表 |
| 1 | 6 位码按 IP 限速不够 | 每码全局失败 5 次作废 + 来源/全局限速 + 10 分钟发码冷却 | 6.1.2、9.1、风险表 |
| 2 | 房间级 seq 与单条 `Last-Event-ID` 冲突 | 改为 Hub 级全局 seq + 单条 `/api/events` 多路复用流，按 `?rooms=` 过滤 | 6.2、M0b |
| 2 | 统一事件通道不应拖到 M5 | 提前到 M0b；M5 只做带宽/过滤优化 | M0b、M5 |
| 3 | `room_events` 表会写爆，delta 回放无意义 | 删除该表；关键事件走内存环形缓冲，`delta` 不落库/不回放；重连拉快照 | 6.2、6.7 |
| 3 | `message_end` 需携带完整内容 | 明确 `message_end` 带完整内容或按 id 重拉，客户端用替换语义 | 6.2、M0b |
| 4 | Capacitor `server.url` 与配对页矛盾 | 改为本地打包壳，配对页随 App 发布；`capacitor://localhost` / `http://localhost` 走 CORS 白名单 | 5.4、6.6、M4 |
| 4 | 本地壳需要协议版本协商 | 新增 `/api/version` + `X-Client-Protocol` + `426` | 6.8、M4 |
| 5 | Electron 主进程直接 import Hub 有 `node:sqlite` 与崩溃风险 | M3 先 spike；Hub 跑 `utilityProcess`/子进程，主进程只管窗口/托盘/生命周期 | 5.3、M3 |
| 6 | 缺迁移与兼容策略 | 新增 Token 哈希迁移、双读兼容、轮换宽限、`schema_migrations`、协议版本 | 6.1.5、6.8、M0a |
| v1.2 | 局域网明文 + 令牌可被同网段嗅探/重放，Secure Cookie 失效 | 新增 6.1.6：浏览器只允许 localhost/HTTPS；局域网明文只给原生客户端，短时效令牌 + 持续警告；Tailscale Serve 优先 | 6.1.6、风险表、README |
| v1.2 | M0 3–4 天偏紧，超期会连带后续阶段 | 拆为 M0a（鉴权与迁移 3–4 天）与 M0b（事件流与分页 2–3 天），合计 5–7 天 | M0a、M0b、11 |
| v1.2 | `tailscale whois` 最复杂、最容易写错 | 单独设计文档：信任链、whois 调用、fail closed、30 条伪造/边界测试矩阵 | `docs/tailscale-auth-design.md` |
| v1.2 | 本机分支不校验 Host，DNS rebinding 可打穿 | 本机分支强制 Host 为 localhost / 127.0.0.1 / [::1]；读接口同样校验；矩阵补 22–23 | 6.1.1、6.6、auth 设计 4/8 |
| v1.2 | 配对码失败计数挂不到猜测的 code 行 | 新增 `pairing_windows`，失败计数挂在 active window 上，5 次作废整个窗口 | 6.1.2、6.7、auth 设计 6.2 |
| v1.2 | 预认证端点被 401 挡住 | 显式白名单 `/api/health`、`/api/version`、`/api/pairing/claim`、`OPTIONS`，各自限速 | 6.1.1、6.6、M0a |
| v1.2 | CORS 预检被鉴权挡住 | 中间件顺序 CORS/OPTIONS → Host → 限速 → 鉴权 → 路由 | 6.6、M0a、auth 设计 7.1 |
| v1.2 | `Sec-Fetch-Site` 只排除 cross-site 不够 | 只放行 `same-origin` / `none`；`same-site` 也 403 | 6.1.1、6.6、auth 设计 7.2 |
| v1.2 | EventSource 不能设置 Authorization | 浏览器 Cookie；Capacitor 用 `fetch` + `ReadableStream`/OkHttp；跨源一次性 ticket | 5.4、6.2、M0a |
| v1.2 | `TAILSCALE_WHOIS_CMD` 可能被生产环境注入 | 仅 `NODE_ENV=test` 生效；`execFile` + `net.isIP` 校验，不拼 shell | auth 设计 5.2 |
| v1.2 | `::ffff:127.0.0.1` 等映射地址未归一化 | 统一 `normalizeIp`；矩阵补 23 | auth 设计 4/8 |
| v1.2 | v1 是否需要局域网明文/自签证书 | **v1 只支持 Tailscale HTTPS，局域网明文与自签证书推迟到 v2**，M4 减负 | 6.1.6、12 |
| v1.2 | `TAILSCALE_ALLOWED_LOGINS` 为空首次使用别扭 | 默认取本机 Tailscale 登录用户（节点所有者），取不到则拒绝远程身份 | auth 设计 5.1/10 |
| v1.2 | Serve 身份可直接当设备身份 | 作为 spike：确认 `whois` 的 `Node.ID` / `Node.StableID` 字段；可用则 Serve 模式免配对 | auth 设计 5.4/10 |
| v1.2 | Android 是否有 GMS 决定 M4 是否必需 | 加 M4 前置检查：有 GMS 且 PWA push 可用可延后；无 GMS 必须做前台服务壳 | M4、12、风险表 |
| 次要 | 工作量偏乐观 | 合计 26–37 人日，加 20–30% 缓冲，7–9 周 | 11 |
| 次要 | Service Worker 在 M1/M2 重复 | M1 只做 manifest/图标，Service Worker 统一放 M2 | M1、M2 |
| 次要 | Android VPN 冲突 | 加入风险表；配对页检测 Tailscale 状态 | 风险表、M4 |
| 次要 | `pointer: coarse` 误伤带键盘 iPad | 改为「设置项 + 设备默认值」，不只看 pointer | M1、8 |

---

*本文档为实施方案，按 M0a → M0b → M1 → M2 → M3 → M4 顺序实施。*
