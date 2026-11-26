# 更新日志

本项目遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## v0.1.0 — 首次公开发布

### 核心能力

- **群聊**：房间与成员管理、文本 / 引用 / 图片消息、Markdown、流式输出、未读与游标分页、SSE 事件流（断线回放）
- **Bridge**：长连接、spawn CLI 子进程、流式回传、断线重连与运行清理、图片下载注入本地路径
- **房间秘书**：自动创建、需求拆解、通过 MCP 工具 `spawn_agent` / `delegate` / `wait_for_team` 并行委派、汇总汇报、`ask_user` 阻塞式澄清提问
- **权限**：三级权限（只读 / 可改工作区 / 完全信任）× 三种审批策略（从不 / 风险关键词 / 每次）× 工具级授权中继（MCP `request_permission`），Run 级令牌隔离
- **长期记忆**：FTS5(trigram) + 向量语义混合召回（RRF）、内容哈希去重、软删除、密钥脱敏、自动抽取与分层确认、会话续接与滚动摘要
- **主动性引擎**：10 类信号 + 六道护栏（暂停 / 静默 / 级别 / 频率 / 预算 / 活动宽限）、只读判断 Agent、投递与反馈学习、检查点简报、每日问候与闲聊
- **提案与信任中心**：7 种提案类型、24 小时信任授权、批准后自动续跑、跨房间任务回传、房间任务完成回执
- **统计与报告**：概览、趋势、房间 / Agent / 失败原因排行、周报与月报
- **多端**：响应式 Web、PWA（Service Worker + Web Push）、Capacitor Android 原生壳（前台服务长连接、本地通知）
- **一键启动器（Windows）**：`start.cmd` / `stop.cmd`，自动清理 `CLAUDE_CONFIG_DIR` 干扰、Token 走环境变量、支持 status / stop / restart

### 技术栈

Node.js 24+ · Express 4 · 内置 `node:sqlite`（WAL）· React 19 · Vite 6 · Tailwind v4 · Zustand 5 · Capacitor 8

### CLI 预设

| 预设 | 命令 | 工具级中继 | 会话续接 |
|---|---|---|---|
| `claude`（默认） | `claude -p` | ✅ | ✅ |
| `codex` | `codex exec -` | ❌ | ❌ |
| `dsh` | `dsh headless {{prompt}}` | ❌ | ❌ |
| `custom` | 自定义 | ❌ | ❌ |

- 新建 Agent 时默认选 **Claude Code**，并自动开启「工具级权限中继」；
- 预设只决定「权限等级自动带出的参数」与是否注入中继/续接，命令本身仍可手改；
- 旧版本使用过 `kscc` 预设的数据库，启动时会自动把相关 Agent 迁移到 `claude`（一次性迁移，记 `meta.cli_preset_migration_v1`）。

### 已知限制

- 仅支持单人自用，无账号体系与多租户隔离
- 远程访问只支持 Tailscale Serve（HTTPS + 身份校验）
- 尚未实现端到端加密、配对码 / 设备令牌、桌面客户端、Docker 部署
- Android 仅提供 debug 构建方式，未做 release 签名与开机自启
