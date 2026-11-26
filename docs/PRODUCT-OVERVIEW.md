# 群栖 · 产品与技术说明

> 版本 v0.1 · 2026-11-19
> 代码：`agentflock`（Node.js 24+ + Express 4 + `node:sqlite` + React 19 + Vite）
> 规模：服务端 ≈ 15,500 行 TS，28 张表，394 项 E2E 测试

---

## 0. 一句话

**不是再造一个 LLM 应用，而是一个自托管的 Agent 通讯层。**

浏览器、手机、桌面与电脑上的 CLI Agent（Codex、Claude Code、kscc、DeepSeek Harness）在同一个群聊里协作，Agent 真正在你的电脑上执行、读文件、跑命令。

---

## 1. 它解决什么问题

| 现状 | 本项目 |
|---|---|
| CLI Agent 只能在终端里一对一用 | 手机 / 网页随时发指令，Agent 在电脑上执行 |
| 多个 Agent 之间无法协作 | 房间秘书自动拆解、并行委派、汇总 |
| 上下文靠复制粘贴 | 长期记忆 + 会话续接 + 滚动摘要 |
| 重要的事情要自己盯 | 主动性引擎监听 10 类信号，该打扰时才打扰 |
| 跨房间操作不可控 | 异步提案 + 信任中心，批准后才执行 |
| 不知道 Agent 干了多少活 | 运行统计 + 周报 / 月报 |

**核心取舍**：只做**局域网 / Tailscale**，不做公网暴露与账号体系；房间内容视为**不可信数据**。

---

## 2. 核心概念

| 概念 | 说明 |
|---|---|
| **房间** | 群聊。`kind = global` 是总部（总助），其余是普通群 |
| **Agent** | 一个 CLI 子进程。有命令、cwd、权限等级、审批策略、CLI 预设 |
| **Bridge** | 电脑上的常驻进程，长连接接 Hub 指令、spawn Agent、流式回传 |
| **Run** | 一次执行。有状态机（queued / pending_approval / running / done / failed / interrupted）、权限快照、Token |
| **角色** | `global_assistant` / `room_secretary` / `expert` / `sub_agent` / `memory_curator` / `proactive_judge` |
| **提案** | 跨房间写操作的异步申请，批准才执行 |
| **关注项** | 主动性引擎产出的待处理事项（P0–P3） |

---

## 3. 系统架构

```
┌────────────┐  ┌────────────┐  ┌────────────┐
│  浏览器    │  │  手机 App  │  │  桌面 App  │
└─────┬──────┘  └─────┬──────┘  └─────┬──────┘
      │   HTTPS（Tailscale Serve）      │
      └───────────────┬────────────────┘
                      ▼
        ┌─────────────────────────────┐
        │  Hub（Express + SQLite）     │
        │  · 消息 / 房间 / 记忆        │
        │  · 调度器 / 提案 / 主动性    │
        │  · 全局事件流（SSE）         │
        └──────────────┬──────────────┘
                       │ 长连接（x-bridge-token）
                       ▼
        ┌─────────────────────────────┐
        │  Bridge（电脑上的 CLI 宿主） │
        │  · spawn 子进程 / 流式回传   │
        │  · MCP 权限中继              │
        │  · 图片下载 / 注入本地路径    │
        └──────────────┬──────────────┘
                       ▼
        ┌─────────────────────────────┐
        │  claude -p / codex / dsh    │
        └─────────────────────────────┘
```

**职责边界**

- **Hub 不直接调用 LLM**：所有模型推理都通过 Bridge 交给 CLI；
- **Bridge 不持有 Bridge Token 之外的东西**：子进程只拿到 Run 级令牌；
- **房间内容不可信**：维护运行（记忆整理、主动判断）只读，跨房间写操作只能提提案。

---

## 4. 功能清单

### 4.1 群聊与成员

- 房间增删改、成员（Agent）增删改、在线状态；
- 消息：文本、引用、图片（上传 / 粘贴 / 拖拽）、Markdown 渲染；
- 消息游标分页（`(created_at, id)` 复合游标）、未读数、已读游标；
- 全局事件流：单条 SSE、`Last-Event-ID` 回放、断线 `resync`。

### 4.2 权限与审批

| 能力 | 说明 |
|---|---|
| 权限等级 | `read`（只读）/ `workspace`（可改工作区）/ `full`（完全信任） |
| 审批策略 | `never` / `risky`（命中高风险词才审批）/ `always` |
| 工具级权限中继 | 开启后，CLI 内部每次工具授权都推到聊天里，可「允许本次 / 本会话允许 / 拒绝」 |
| 只读自动拒绝 | `read` 等级下写工具直接拒绝 |
| Run 级令牌 | 子进程拿不到 Bridge Token，只能访问本次运行 |

### 4.3 子 Agent 委派

- 房间秘书通过 MCP `spawn_agent` / `delegate` / `wait_for_team` 自动拆解任务；
- 子 Agent 统一使用默认命令（`server/permissions.ts` 的 `DEFAULT_AGENT_COMMAND`，当前 `claude -p`），继承 Bridge 与权限，`depth = 1`，不能再委派；
- 单轮最多 6 个并行；
- 需求模糊时 `ask_user` 阻塞式提问，9 分钟未答自动过期。

### 4.4 长期记忆

| 能力 | 实现 |
|---|---|
| 存储 | `memories` 表 + FTS5（trigram，中文子串） |
| 去重 | 内容哈希，相同内容合并重要度 |
| 软删除 | `memory_tombstones`，可恢复 |
| 脱敏 | `sk-` / `ghp_` / `AIza` / Bearer JWT / PEM 私钥 / `password is` 等 |
| 自动抽取 | 隐藏「记忆整理员」每房间最后一次运行结束 5 分钟后，读取最近 30 条消息沉淀 |
| 分层确认 | 低风险（普通事实 / 偏好 / 项目 / 画像且重要度 < 0.8）直接生效；流程规则、高重要度、疑似注入、敏感信息进入「待确认」 |
| 会话续接 | 从 `stream-json` 捕获 `session_id`，下次 `--resume` |
| 滚动摘要 | 超 60k 字符触发摘要，清空 `session_id`，新会话注入摘要 |
| 混合召回 | FTS5 关键词 + 向量语义，RRF 融合 |

### 4.5 主动性引擎

- **10 类信号**：待审批、待回答、失败运行、Bridge 离线、队列积压、承诺到期、提案滞留、房间停滞、任务完成、检查点简报；
- **六道护栏**：暂停 / 静默 / 级别 / 每小时上限 / CJK 预算 / 用户活动宽限；
- **判断员**：隐藏 Agent `proactive_judge`，只读维护运行，输出结构化 JSON；
- **投递**：只写总部，侧栏徽章 + 卡片；
- **学习**：打开 / 稍后 / 忽略 / 关闭写入 `proactive_feedback`，14 天内 3 次忽略冷却 6 小时。

### 4.6 提案与信任中心

| 提案类型 | 作用 |
|---|---|
| `post_message` | 跨房间发消息 |
| `delegate_to_agent` | 派给指定 Agent |
| `delegate_to_room_secretary` | 交给房间秘书 |
| `create_room` | 建房间 |
| `create_task` | 创建任务 |
| `schedule_reminder` | 定时提醒 |
| `interrupt_run` | 打断运行（**永不信任**） |

- 批准后执行，可「修改 payload」再批（风险升高会重新确认）；
- 24 小时内同房间同动作可勾选信任自动批准；
- **批准后自动续跑**：执行后自动创建总助回执运行，用户不用再发「然后呢」；
- **跨房间任务回传**：目标房间任务完成后自动回传总部；
- **房间任务完成回执**：用户直接发起的房间任务完成后，总助自动接话（30 秒时长门槛 + 5 分钟防抖）。

### 4.7 运行统计与定期报告

- 概览：消息量（用户 / Agent）、运行数、成功率、平均耗时；
- 时间范围：7 天 / 30 天 / 全部；
- 每日趋势（SVG 柱状图）、房间 Top、Agent Top、失败原因 Top；
- 周报 / 月报：默认周一 09:00 / 每月 1 日 09:00，投递总部；
- 口径：排除 `maintenance` 运行与 `system` 消息。

### 4.8 移动端

- **Android 原生壳**（Capacitor 8）：本地打包、无 GMS 依赖；
- **前台服务**：OkHttp SSE 长连，常驻通知显示连接状态；
- **本地通知**：Agent 回复、审批、澄清、提案、P0/P1 提醒；
- **配对**：输入 Hub 的 Tailscale 地址，测试 `/api/health` 后保存；
- **PWA**：Service Worker 壳缓存、Web Push + VAPID（Redmi 国行不可用，故以原生壳为主）。

### 4.9 总助人格

- 自然、简短、有温度；普通闲聊不先查工具、不强行派活；
- 禁止「作为 AI」「我理解您的需求」等套话；
- 一次只问一个关键问题；
- 每日问候（默认 09:00 / 21:00，可配置 1–4 个）；
- 闲聊模式：每天 1–3 次，**由总助经本机 CLI 真实生成**（不是模板），可结合画像；
- 用户画像：记忆整理员增量提取，注入总助与主动判断员。

---

## 5. 实现方法

### 5.1 进程模型

```
Hub（server/index.ts）
 ├─ Express 路由（server/routes.ts）
 ├─ 全局事件流（SSE）
 ├─ 调度器 tick（60 秒）
 └─ 主动性 tick（60 秒）

Bridge（bridge/cli.ts）
 ├─ 长连接 /api/bridge/stream
 ├─ 每 20 秒心跳
 └─ spawn 子进程（stream-json 或文本流）
```

- **认证**：默认只监听 loopback；Tailscale Serve 反代时用 `tailscale whois` 校验身份；
- **Host 守卫**：只允许 localhost / `*.ts.net` / `ALLOWED_HOSTS`；
- **预认证**：`/health`、`/version`、`/pairing/claim` 不需要身份。

### 5.2 事件流

- 全局 `seq` 单调递增，环形缓冲 1000 条；
- `Last-Event-ID` 回放，缺口太大时返回 `resync`；
- `delta` 不占 seq、不回放（流式增量）；
- `message_end` 带完整内容，手机原生壳据此通知。

### 5.3 调度器

- 优先级：用户直派 120 / 紧急批准 100 / 房间秘书 80 / 总助直派 60 / 主动任务 40；
- 老化：等待越久优先级越高；
- 容量：每 Agent 3 个、全局 12 个、总助在途 2 个；
- 预留用户槽：非用户来源不能占满队列；
- 任务级去重：相同房间 + 归一化意图只保留一个活跃运行。

### 5.4 权限中继

- Bridge 以 `stream-json` 启动 CLI，注入 MCP 配置（`--permission-prompt-tool`）；
- 每次工具调用 → MCP `request_permission` → Hub 创建 `permission_requests` → 广播到聊天；
- 用户在卡片上选择 → Bridge 回传 → CLI 继续；
- 维护运行（`kind = 'maintenance'`）走角色白名单，其他工具一律拒绝且不广播。

### 5.5 记忆

```
写入：createMemory → 哈希去重 → 脱敏 → 写 memories
      └→ 异步 embedTexts → memory_embeddings

读取：searchMemories
      ├─ FTS5 关键词 top 30
      ├─ 向量暴力余弦 top 30
      └─ RRF 融合（k=60）→ top N
```

- 嵌入服务：`llama.cpp --embedding`（Qwen3-Embedding-4B Q8_0，2560 维）；
- 查询加 `Instruct: ...\nQuery: ` 前缀，文档不加；
- 任何失败自动降级 FTS5。

### 5.6 主动性

```
tick（60 秒）
 ├─ refreshSnoozed
 ├─ runProactiveSentinels（规则信号）
 ├─ materializeNextCheckpoint / Greetings / Companion / Reports
 ├─ recoverStaleJudgments
 └─ claimNextDue → 判断 / 投递
```

- 判断运行：隐藏 Agent，只读快照 + 结构化 JSON 回传；
- 投递：总部 system 消息 + `proactive_message` / `attention_update` SSE；
- 学习：只落 `proactive_feedback`，不自动写全局记忆。

### 5.7 提案

```
总助调 propose_action
  → createProposal（目标校验 / 脱敏 / 风险）
  → 信任中心匹配（24 小时）
  → 命中自动批准，否则待确认
  → 用户批准 → executeProposal
  → 跨房间运行 / 发消息 / 建房间 / 承诺 / 打断
  → 回执运行（自动续跑）
```

### 5.8 统计

- 全部来自 `messages` / `runs` 表，不加埋点；
- 排除 `maintenance` 与 `system`；
- 报告用 `reports` 表预计算（唯一索引防重复）；
- 投递走 `message_end`，手机原生壳可通知。

### 5.9 嵌入

- 独立进程（`npm run embedding`），Hub 通过 HTTP 调用；
- 3 秒超时，失败降级；
- 启动时后台回填缺失向量。

---

## 6. 数据模型（28 张表）

| 域 | 表 |
|---|---|
| 通讯 | `rooms`、`agents`、`messages`、`uploads` |
| 桥接 | `bridges`、`permission_requests`、`clarifications` |
| 运行 | `runs`、`schedules`、`agent_sessions` |
| 记忆 | `memories`、`memories_fts`、`memory_tombstones`、`memory_embeddings`、`commitments`、`room_summaries` |
| 提案 | `action_proposals`、`trust_grants` |
| 主动性 | `attention_items`、`proactive_decisions`、`proactive_feedback`、`proactive_settings` |
| 统计 | `reports` |
| 其他 | `audit_log`、`push_subscriptions`、`read_cursors`、`meta`、`schema_migrations` |

**关键索引**

- `runs`：每 Agent 至多一个活跃运行的唯一索引；
- `schedules`：`(kind, key, run_at)` 唯一；
- `reports`：`(kind, period_start, room_id)` 唯一；
- `memories_fts`：FTS5 trigram，支持中文子串。

---

## 7. 关键设计决策

| 决策 | 理由 |
|---|---|
| Hub 不调 LLM | 复用现有 CLI 的登录态、工具生态、权限模型 |
| 房间内容不可信 | 模型可能被聊天内容诱导执行写操作 |
| 维护运行只读 | 记忆整理 / 主动判断不能写聊天、发图、提问 |
| 提案强制异步 | 跨房间写操作不可回滚，必须用户拍板 |
| `interrupt_run` 永不信任 | 打断不可逆 |
| 自动抽取分层确认 | 低风险自动生效，高风险人工确认 |
| 向量暴力检索 | 记忆量 < 1 万，无需 ANN，简单可靠 |
| 事件流单条多路复用 | 减少连接数，便于回放与重连 |
| 手机走原生壳 | 国行无 GMS，PWA Web Push 不可用 |

---

## 8. 部署与运行

### 8.1 依赖

- Node 26+
- 电脑上的 CLI（Claude Code / Codex / kscc / DeepSeek Harness）
- 可选：Tailscale（远程访问）
- 可选：llama.cpp + 嵌入模型（混合召回）

### 8.2 启动

```bash
# 1. Hub
npm start                      # 默认 127.0.0.1:8787

# 2. Bridge（电脑上）
npm run bridge -- --hub http://127.0.0.1:8787 --token <BridgeToken> --name 我的电脑

# 3. 嵌入服务（可选）
npm run embedding

# 4. 远程访问（可选）
tailscale serve --bg 8787
```

### 8.3 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `PORT` | 8787 | Hub 端口 |
| `AGENT_GROUP_DATA_DIR` | `./data` | 数据目录 |
| `AGENT_EMBEDDING_URL` | `http://127.0.0.1:8081` | 嵌入服务 |
| `AGENT_MEMORY_SEMANTIC` | 开 | `off` 关闭语义召回 |
| `AGENT_PROACTIVE_TICK_MS` | 60000 | 主动性 tick |
| `AGENT_COMPANION_WINDOW_MS` | 30 分钟 | 闲聊投递窗口 |

### 8.4 数据

- SQLite：`data/app.db`（WAL）；
- 上传：`data/uploads`（7 天清理）；
- 备份：`data/backups/`。

---

## 9. 测试

| 套件 | 数量 | 覆盖 |
|---|---:|---|
| `test:phase0` | 65 | 总部、总助、Run 令牌、审计 |
| `test:auth` | 20 | Host、CORS、Tailscale 身份、限速 |
| `test:events` | 14 | 全局事件流、回放、分页 |
| `test:push` | 11 | VAPID、订阅、未读 |
| `test:bridge` | 13 | 重连、断线清理 |
| `test:memory` | 48 | 记忆 CRUD、抽取、待确认、混合召回 |
| `test:memory-ui` | 16 | 记忆面板 |
| `test:memory-semantic` | 9 | 语义召回、降级、向量清理 |
| `test:proposal` | 34 | 提案、信任、续跑、回传 |
| `test:proposal-ui` | 10 | 提案面板 |
| `test:proactive` | 47 | 信号、护栏、判断、投递、闲聊 |
| `test:proactive-ui` | 17 | 主动提醒面板 |
| `test:summary` | 16 | 滚动摘要 |
| `test:summary-ui` | 11 | 摘要面板 |
| `test:stats` | 18 | 统计聚合、报告 |
| `test:stats-ui` | 9 | 统计面板 |
| `test:ui` | 11 | 桌面 UI |
| `test:mobile-ui` | 25 | 手机视口 |
| **合计** | **394** | |

所有测试使用临时数据目录与独立端口，不碰生产库。

---

## 10. 已知限制

| 限制 | 说明 |
|---|---|
| 只支持局域网 / Tailscale | 不做公网暴露与账号体系 |
| Android 仅 debug 包 | release 签名、开机自启、通知直达消息未做 |
| 国行无 GMS | PWA Web Push 不可用，依赖原生壳前台服务 |
| Android 15 `dataSync` 6 小时限制 | 长时间挂机会被系统停掉 |
| 记忆 < 1 万条 | 向量暴力检索，未做 ANN |
| 无成本分析 | 没有可靠的 token 计费来源 |
| 单一 Bridge | 多电脑协作未做 |

---

## 11. 代码地图

| 文件 | 职责 |
|---|---|
| `server/index.ts` | 启动、恢复、tick |
| `server/routes.ts` | 全部 HTTP 接口 |
| `server/hub.ts` | 运行生命周期、事件广播、跨房间 |
| `server/db.ts` | 表结构、Store |
| `server/memory.ts` | 记忆、摘要、混合召回 |
| `server/embeddings.ts` | 嵌入服务客户端 |
| `server/proactive.ts` | 主动性引擎 |
| `server/proposals.ts` | 提案、信任、回执 |
| `server/stats.ts` | 统计、报告 |
| `server/scheduler.ts` | 调度器 |
| `server/auth.ts` | 鉴权、Host、CORS |
| `server/permissions.ts` | CLI 预设参数、默认 Agent 命令（`DEFAULT_AGENT_COMMAND`）、风险关键词、中继模式映射 |
| `bridge/cli.ts` | Bridge 主循环 |
| `bridge/mcp-permission.mjs` | MCP 权限中继 |
| `src/` | React 前端 |
| `android/` | Capacitor 原生壳 |
| `scripts/*.mjs` | E2E 测试 |

---

*文档随代码演进，最近更新：2026-11-19 · 记忆混合召回。*
