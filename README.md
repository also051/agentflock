# 群栖（Agent Flock）

[![CI](https://github.com/also051/agentflock/actions/workflows/ci.yml/badge.svg)](https://github.com/also051/agentflock/actions/workflows/ci.yml)
[![License: PolyForm Noncommercial 1.0.0](https://img.shields.io/badge/license-PolyForm%20NC%201.0.0-blue.svg)](LICENSE)

**中文** | [English](README.en.md)

> 跑在自己电脑上的「AI 群聊」：把 Claude Code、Codex 这类命令行 Agent 当成群成员，你在手机或浏览器里 @ 它，它就在你的电脑上真正执行任务——读代码、改文件、跑命令，过程实时显示在聊天窗口里。

不是又一个 LLM 应用，而是一层**自托管的 Agent 通讯层**：不接第三方云、不传 API Key、不把项目上传到任何服务器。数据就是你本机的一个 SQLite 文件。

<p align="center">
  <img src="docs/images/desktop.png" alt="桌面端：房间列表、对话、成员面板" width="100%">
</p>

<p align="center">
  <img src="docs/images/mobile.png" alt="手机端：秘书拆解任务并派给子 Agent" width="320">
</p>

---

## 它解决什么问题

| 现状 | 这个项目 |
|---|---|
| CLI Agent 只能在终端里一对一用 | 手机 / 浏览器随时下指令，Agent 在电脑上执行 |
| 多个 Agent 之间无法协作 | 房间秘书自动拆解、并行委派、汇总成一份报告 |
| 上下文靠复制粘贴 | 长期记忆 + 会话续接 + 滚动摘要 |
| 重要的事情要自己盯 | 主动性引擎监听 10 类信号，该打扰时才打扰 |
| 跨房间操作不可控 | 异步提案 + 信任中心，批准后才执行 |

**核心取舍**：只做局域网 / 私有网络（Tailscale），不做公网暴露与账号体系；房间内容视为**不可信数据**。

## 主要特性

- **群聊式指挥**：房间、成员、@、图片、Markdown、流式输出、未读与游标分页
- **房间秘书**：每个房间自动有一位秘书，能把复杂需求拆成子任务并行派给子 Agent，最后汇总
- **权限与审批**：Agent 级权限（只读 / 可改工作区 / 完全信任）+ 审批策略（从不 / 风险关键词 / 每次）+ 工具级授权中继
- **长期记忆**：FTS5 关键词 + 向量语义混合召回，写入前做密钥脱敏，高风险内容进「待确认」
- **主动性引擎**：待审批、失败运行、Bridge 离线、承诺到期等信号，由只读的隐藏 Agent 判断是否值得打扰你，带暂停 / 静默 / 频率 / 预算护栏
- **提案与信任中心**：跨房间发消息、建房间、派任务、打断运行等写操作，批准后才执行
- **多端**：响应式 Web（手机可用）+ Capacitor Android 原生壳（前台服务维持长连接）

## 架构

```
浏览器 / 手机 App
        │  HTTP + SSE（同一局域网或 Tailscale）
        ▼
   Hub（Express + SQLite）
   · 房间 / 消息 / 记忆 / 提案 / 调度 / 主动性引擎
        │  长连接（Bridge Token）
        ▼
   Bridge（跑在你自己电脑上的常驻进程）
        │  spawn 子进程 + MCP 权限中继
        ▼
   claude -p  /  codex exec -  /  其它 CLI
```

**Hub 不调用任何模型**：所有推理都通过 Bridge 交给本机已登录的 CLI，复用它的登录态、工具生态和权限模型。

## 快速开始

### 1. 前置条件

- **Node.js 24+**（使用内置 `node:sqlite`，不需要装数据库）
- 电脑上已装好并登录任意一个 CLI Agent，例如 [Claude Code](https://code.claude.com/docs/en/setup)（`claude -p` 可用即可）

### 2. 安装并启动

```bash
git clone <本仓库地址> agentflock
cd agentflock
npm install
npm start
```

Windows 用户也可以直接双击 `start.cmd`（自动起 Hub + Bridge 并打开浏览器），用 `stop.cmd` 停止。

- 生产模式：<http://localhost:8787>
- 开发模式：`npm run dev`，前端在 <http://localhost:5173>（`/api` 由 Vite 代理到 8787）

首次启动会自动创建 `data/app.db`，并写入一个默认房间和一个 Bridge。完整 Token 只在「设置 → 连接」里显示一次，复制后留给下一步。

### 3. 启动 Bridge（在跑 CLI 的那台电脑上）

Windows 双击 `start.cmd` 会自动完成；手动方式：

```bash
npm run bridge -- --hub http://127.0.0.1:8787 --token <BridgeToken> --name 我的电脑
```

看到「✅ 已连接，等待远程指令」即成功。

### 4. 添加 Agent

打开网页 → 右侧「成员」→ **添加 Agent**，填写执行命令。常用命令：

| CLI | 命令 | 说明 |
|---|---|---|
| Claude Code | `claude -p` | **默认预设**；支持工具级授权中继与会话续接 |
| Codex | `codex exec -` | 不支持中继与续接，仅有运行前审批 |
| DeepSeek Harness | `dsh headless {{prompt}}` | 一次性执行后退出；不支持中继与续接 |
| 自定义 | 任意一次性命令 | 用 `{{prompt}}` 占位符可指定提示词位置 |

> 命令必须是一次性执行完就退出的（带 `-p` / `exec`），**不要**填会进入交互界面的裸 `claude` 或 `codex`，否则会一直卡在等待输入。

### 5. 开始使用

在房间里直接发消息（默认发给该房间的秘书），或 `@某个成员` 指定对象。秘书遇到需求模糊时会主动提问，复杂需求会自动拆解并派子 Agent。

## 可选：本地语义召回

记忆检索默认走关键词（FTS5）。接上本地嵌入服务后变成「关键词 + 向量」混合召回——搜「上线」也能找到「部署」。

**这一步不是必需的**：没装时 Hub 会自动降级为关键词检索，其他功能完全不受影响。

1. 装 [llama.cpp](https://github.com/ggml-org/llama.cpp/releases)，让 `llama-server` 在 PATH 里；
2. 下载一个嵌入模型放进仓库根的 `models/`（该目录已被 `.gitignore` 忽略）：
   - [Qwen3-Embedding-0.6B](https://huggingface.co/Qwen/Qwen3-Embedding-0.6B-GGUF) —— 约 640 MB，建议先试
   - [Qwen3-Embedding-4B](https://huggingface.co/Qwen/Qwen3-Embedding-4B-GGUF) —— 约 4 GB，效果更好
3. 启动：`npm run embedding`；Windows 也可以 `start.cmd -Embedding` 一把带起。

**模型为什么不放进仓库**：4B 的 Q8_0 就有 4 GB，远超 GitHub 的单文件上限，塞进来会让 `git clone` 变成灾难。换模型后需要清空一次旧向量（`DELETE FROM memory_embeddings;`）再重启，Hub 会在后台重新回填。

## 远程访问（可选）

Hub 默认只监听 `127.0.0.1`。要让手机访问，推荐 Tailscale：

```bash
tailscale serve --bg 8787
```

然后用 `https://<机器名>.<tailnet>.ts.net` 打开。Hub 会通过 `tailscale whois` 校验请求来源身份，只接受你自己的设备。

局域网明文直连（`0.0.0.0`）**不建议**，脚本默认也不会这么做。

## ⚠️ 安全须知

这个项目会**以你的用户权限在你的电脑上执行命令**。请务必：

1. **只在自己可信的设备上运行**，不要暴露到公网，不要映射端口到路由器；
2. 给不熟悉的 Agent 用 **只读** 权限；高风险操作依赖「风险关键词审批」与「工具级授权中继」；
3. 房间内容（消息、图片、记忆）都被视为**不可信数据**，可能包含提示词注入；
4. 备份 `data/` 目录；删除它等于清空全部数据。

发现的漏洞请按 [SECURITY.md](SECURITY.md) 的方式反馈，不要直接开公开 issue。

## 数据与备份

| 内容 | 位置 |
|---|---|
| 数据库（WAL 模式） | `data/app.db`、`data/app.db-wal`、`data/app.db-shm` |
| 聊天图片 | `data/uploads/`（7 天自动清理） |
| 备份 | `data/backups/` |

停止 Hub 后整目录复制即可备份；删除 `data/` 再启动会重建空库（不可恢复）。

## 项目结构

```
server/      Hub：路由、运行生命周期、记忆、提案、主动性、调度、鉴权
src/         前端（React 19 + Zustand + Tailwind）
bridge/      Bridge 主循环与 MCP 权限中继
shared/      前后端共享类型
scripts/     E2E 测试与启动器
docs/        设计与使用文档
android/     Capacitor Android 原生壳
```

## 文档

- [产品与技术总览](docs/PRODUCT-OVERVIEW.md) —— 一页看清全部能力、架构、实现方法与已知限制
- [使用手册](docs/HANDBOOK.md) —— 完整功能说明、权限矩阵、MCP 工具表、API 清单、常见问题
- [总助与提案设计](docs/global-secretary-plan.md)
- [移动端与原生壳方案](docs/mobile-native-plan.md)
- [鉴权设计](docs/tailscale-auth-design.md)

## 参与贡献

**Issue 与 Pull Request 中英文都可以**（Issues and PRs in English or Chinese are both welcome）。

- 本地开发、提交前自查（`tsc --noEmit` / `npm run build` / `test:phase0`）见 [CONTRIBUTING.md](CONTRIBUTING.md)；
- 安全相关问题请按 [SECURITY.md](SECURITY.md) 私下报告，不要开公开 issue；
- 英文说明见 [README.en.md](README.en.md)。

## 许可证

本项目采用 [**PolyForm Noncommercial License 1.0.0**](LICENSE)：

- ✅ **可以**：自己使用、修改、二次开发、在非商业场景分发（个人学习、研究、爱好项目、教育机构、公益组织等）；
- ❌ **不可以**：把本项目（包括改动后的版本）用于商业目的，例如销售、作为付费产品的组成部分、或提供商业托管服务。

**简单说：可以随便用和改，但不能改改就拿去卖。** 如需商业授权，请通过 issue 联系作者。

第三方依赖的许可证保持不变（均兼容本许可）。

## 免责声明

- 本项目不提供任何云服务；可用性取决于你自己的电脑与网络。
- CLI Agent 的输出由对应模型生成，可能出错，重要操作请人工复核。
- 命令以你的用户权限执行，请只配置你信任的 CLI。
