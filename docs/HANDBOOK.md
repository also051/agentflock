# 群栖

> 自托管的「群栖」：用手机或电脑浏览器，与本机的 **Claude Code / Codex / DeepSeek Harness** 远程协作。

群栖是一个跑在你自己电脑上的即时通讯中枢。你在群里像 @ 同事一样 @ 一个 Agent，消息经你电脑上的 **Bridge** 转成 CLI 子进程执行，stdout 流式回传进聊天窗口。没有云端账号，没有公网暴露，CLI 始终在你自己的机器、你自己的用户权限下运行。

---

## 为什么

- **不用公网**：Hub 只监听局域网地址，手机连同一个 WiFi 或 Tailscale 即可访问。
- **不用账号**：没有注册、登录、订阅，数据就是本机的一个 SQLite 文件。
- **CLI 在你自己电脑上跑**：Codex、Claude Code 等已经登录的终端环境原样复用，不把 API Key 交出去。
- **消息只经局域网 / Tailscale**：Hub 与 Bridge 之间是普通 HTTP + SSE，不经过任何第三方服务器。
- **权限可控**：每个 Agent 独立的权限等级（只读 / 可改工作区 / 完全信任）、审批策略与运行上限，高风险指令先审批再执行；可选的**工具级权限中继**会把 CLI 每次需要授权的工具调用（Write / Bash 等）推送到聊天，由你逐个允许或拒绝，见[权限控制](#权限控制)。
- **图片消息**：输入框支持按钮选择、粘贴（`Ctrl+V`）和拖拽上传；Bridge 会把图片下载到跑 CLI 的电脑上，再把本地路径注入指令，Agent 用 `Read` 工具读图；**AI 也能主动发图**回聊天，见[图片消息](#图片消息)与[AI 发图片给我](#ai-发图片给我)。
- **AI 秘书自动派活**：每个房间自动创建一位「秘书」（默认 `claude -p`）作为默认收件人；复杂需求由秘书通过 MCP 工具自动创建 / 委派子 Agent 并行执行，最后汇总成一份 Markdown 汇报，见[AI 秘书](#ai-秘书)。
- **需求模糊时先问清楚**：秘书遇到目标、对象、范围、交付格式或约束缺失时，调用 MCP 工具 `ask_user` 提问，Run 阻塞等待；你在「❓ 秘书需要确认」卡片里回答后，同一次运行带着完整上下文继续，见[澄清提问](#澄清提问)。
- **总部与总助**：侧栏固定置顶「总部」，总助只读所有群聊的运行、审批、异常与最近消息，可跨群搜索；「全局总览」一眼看清每个群的状态。跨群写操作通过**异步提案 + 信任中心**执行，见[行动提案与信任中心](#行动提案与信任中心)。
- **主动提醒**：规则哨兵扫描审批超时、失败、Bridge 离线、队列积压、承诺到期等信号，隐藏的「主动判断员」在检查点判断是否值得打扰；静默、频率、预算、级别、暂停五道护栏可配置，见[主动提醒](#主动提醒)。

适合：人在外面用手机指挥家里的编码 Agent；多台电脑各跑一个 Bridge，在同一个群里协作；也可以只把需求丢给秘书，让它自己组队拆活。

---

## 架构

```text
┌─────────────────────────────┐
│  浏览器（手机 / 电脑）        │
│  房间消息 · 流式输出 · @ 成员  │
└──────────────┬──────────────┘
               │ HTTP REST + SSE（/api/rooms/:id/events）
               ▼
┌─────────────────────────────┐
│  Hub                         │
│  Express + node:sqlite       │
│  0.0.0.0:8787                │
│  房间 / 消息 / Agent / 运行    │
└──────────────┬──────────────┘
               │ SSE 长连接（/api/bridge/stream）+ HTTP 事件回传
               ▼
┌─────────────────────────────┐
│  Bridge（每台电脑一个）        │
│  bridge/cli.ts               │
│  接收指令 · 启动子进程 · 回传   │
└──────────────┬──────────────┘
               │ spawn(shell)
               ▼
┌─────────────────────────────┐
│  CLI 子进程                   │
│  claude -p / codex exec -    │
│  claude -p / dsh …           │
└─────────────────────────────┘
```

一次消息的路径：

1. 浏览器 `POST /api/rooms/:id/messages`。
2. Hub 按路由规则选中 Agent，创建一条 `Run`。若该 Agent 的审批策略判定本次需要审批，Run 先停在 `pending_approval` 等待人工放行，否则直接排队；随后通过 SSE 把 `run` 指令下发给对应 Bridge。
3. Bridge 用 `spawn(shell)` 启动命令，把指令写进 stdin（或作为参数），并每 80ms 把累积的 stdout/stderr 回传为 `delta`。
4. Hub 把 `delta` 广播给房间内所有浏览器，前端增量渲染 Markdown。
5. 进程退出后 Bridge 回传 `done`，Hub 将 Run 置为完成，Agent 回到空闲；同一 Agent 的下一个排队任务自动开始。

此外，每个房间都会自动生成一位「秘书」（`claude -p`，`agentRole: "room_secretary"`、`depth: 0`）并设为默认 Agent。秘书运行期间，Bridge 注入的 MCP 工具可以调用 Hub 的编排接口：`spawn` 创建子 Agent、`delegate` 创建带 `parentRunId` / `depth=1` / `kind="delegated"` 的子 Run、`wait` 长轮询等待子任务结束；需求模糊时还可以用 `ask_user` 提问，通过 `clarify` 创建问题并长轮询 `clarifications/:id/wait` 阻塞等待回答。子 Run 同样走「Hub → Bridge → CLI 子进程」这条链路，只是多了一层父子关系。详见[AI 秘书](#ai-秘书)与[澄清提问](#澄清提问)。

---

## 快速开始

### 环境要求

- **Node.js 24 及以上**（使用内置 `node:sqlite`；Node 22 需要 `--experimental-sqlite` 才能用）
- npm
- 现代浏览器（Chrome / Edge / Safari / Firefox）

### 一键启动（Windows）

仓库根目录有两个双击即用的脚本，逻辑都在 `scripts/launcher.ps1`（PowerShell，无需改执行策略）：

| 文件 | 作用 |
|---|---|
| `start.cmd` | 检查 Node → 启动 Hub → 等 `/api/health` 就绪 → 用 `data\bridge-token.txt` 启动 Bridge → 打开浏览器 |
| `stop.cmd` | 停掉由启动器拉起的全部进程（含残留 node） |

命令行里同样可用：

```powershell
.\start.cmd status        # 查看 Hub / Bridge / 嵌入服务状态
.\start.cmd restart       # 先停再启
.\start.cmd -Embedding    # 同时启动嵌入服务（需要本机 llama.cpp + 嵌入模型）
.\start.cmd -Port 9000    # 换端口
.\start.cmd -NoBrowser    # 不自动打开浏览器
.\start.cmd -BridgeName "工作站"
```

设计上的几个要点：

- **清掉 `CLAUDE_CONFIG_DIR`**：子进程继承启动器环境，而 kscc 会把这个变量指向 `~\.kscc`，不清掉的话 Claude Code 读不到 `~\.claude\settings.json` 里的第三方配置；
- **Token 不落命令行**：通过 `AGENT_HUB` / `AGENT_BRIDGE_TOKEN` 环境变量传给 Bridge，窗口标题与命令行里都看不到 Token；
- **Token 缺失时**可以选「轮换」，脚本会调 `POST /api/bridges/:id/rotate` 并把新 Token 写回 `data\bridge-token.txt`（旧 Token 立即失效）；
- **进程可追踪**：拉起的 PID 记在 `data\launcher-pids.json`，`stop.cmd` 按记录停止，并兜底扫描本项目下残留的 `server/index.ts` / `bridge/cli.ts` 进程。

### 1. 启动 Hub

```bash
npm install
npm run dev
```

或生产模式：

```bash
npm run build
npm start
```

- 生产模式：打开 <http://localhost:8787>
- 开发模式：前端在 <http://localhost:5173>（`/api` 由 Vite 代理到 `127.0.0.1:8787`）

首次启动会自动创建 `data/app.db`，并写入一个「群栖」房间和一个「我的电脑」Bridge。

### 2. 复制 Bridge 命令

打开 **设置 → 连接**，创建或轮换 Bridge 后复制形如下面的启动命令（完整 Token 只显示一次，列表里只保留末 4 位）：

```bash
npm run bridge -- --hub http://<Hub IP>:8787 --token <BridgeToken> --name <电脑名>
```

例如：

```bash
npm run bridge -- --hub http://192.168.1.5:8787 --token 3f9c… --name 工作站
```

在**运行 CLI 的那台电脑**上，进入本项目目录执行（Bridge 代码在仓库里，需要先 `npm install`）。看到 `✅ 已连接，等待远程指令` 即成功。

也可以用环境变量代替参数：

```bash
AGENT_HUB=http://192.168.1.5:8787 AGENT_BRIDGE_TOKEN=<token> npm run bridge -- --name 工作站
```

### 3. 添加 Agent

> 房间在创建时已经自动生成一位「秘书」（默认 `claude -p`）并设为默认 Agent；不 `@` 任何人时消息发给秘书，`@` 专家时直接发给专家。下面的表格用于添加你想直接 `@` 的专家 Agent。

在右侧「成员」中新增 Agent，填写名字、表情、角色和**执行命令**。常见示例：

| Agent | 执行命令 | 说明 |
| --- | --- | --- |
| Claude Code | `claude -p` | 非交互模式，指令走 stdin |
| Codex | `codex exec -` | `-` 表示从 stdin 读取 |
| kscc | `kscc -p` | 打印模式，指令走 stdin |
| DeepSeek Harness | `dsh {{prompt}}` | 参数因安装版本而异，请按实际调整 |

命令会在**该 Agent 绑定的 Bridge** 所在电脑上执行，执行目录默认为 Bridge 当前目录，也可在 Agent 上指定 `cwd`。

### 4. 设置权限与审批（可跳过）

在「成员」中打开刚添加的 Agent，除了名字、角色和命令，还能设置：

- **CLI 预设**：`claude` / `codex` / `kscc` / `custom`，决定「权限等级」自动带出的参数。自动创建的 Agent（秘书 / 子 Agent / 总助 / 记忆整理员 / 主动判断员）的默认命令与预设由 `server/permissions.ts` 的 `DEFAULT_AGENT_COMMAND` / `DEFAULT_AGENT_PRESET` 决定，当前是 `claude -p` / `claude`；
- **权限等级**：只读 / 可改工作区（默认）/ 完全信任；
- **审批策略**：从不 / 高风险（默认）/ 每次；
- **权限参数**：随预设和等级自动填充，可手动改写；`custom` 预设为空，需要自己填；
- **工具级权限中继**：开启后 CLI 每次需要授权的工具调用（Write / Bash 等）都会在聊天里弹出「工具授权」卡片；仅 Claude Code / kscc 预设有效，新建时对这两个预设默认开启；
- **单次超时**（1~120 分钟，默认 30）与**输出上限**（1~10240 KB，默认 512）。

不确定时保留默认值（可改工作区 + 高风险审批）。细节见下方[权限控制](#权限控制)。

### 5. 验证工具级权限中继（可选）

在「成员」中打开一个 **Claude Code** Agent，确认「工具级权限中继」已开启，然后发一句：

```text
@Claude Code 创建文件 test.txt
```

CLI 准备调用 `Write` 时，聊天里会出现「工具授权」卡片，展示工具名与参数摘要；点「允许本次」后才会真正写文件，点「拒绝」则这次工具调用被取消。需要连续执行同类操作时，可以点「本会话允许」。

### 6. 在群里 @ 它

```text
@工作站 帮我看一下 src 下的类型错误，并给出修复建议
```

也可以不 @：房间的默认 Agent 就是「秘书」，不 @ 任何人时消息发给它；@ 了某位专家则直接发给专家；房间里只有一个成员时自动发给它。试试让秘书组队：

```text
调研一下这个项目的登录流程，同时检查有没有类型错误，最后汇总成一份报告
```

秘书会自动创建子 Agent、并行委派，再用 Markdown 汇总结果，见[AI 秘书](#ai-秘书)。

---

## 不用真实 CLI 的演示

没有安装任何 CLI 也能跑通全流程。把 Agent 的执行命令设为：

```bash
node scripts/demo-agent.mjs
```

它从 stdin 读取指令，然后以约 50ms 一段的速度流式输出一段 Markdown，用来验证 Bridge、SSE 和移动端渲染。

---

## 局域网与 Tailscale

Hub 默认只监听 `127.0.0.1:8787`，远程访问统一走 `tailscale serve`（HTTPS）：

```text
本机访问:      http://localhost:8787
远程访问:      tailscale serve --bg 8787
               https://<机器名>.<tailnet>.ts.net
```

- **本机**：直接打开 `http://localhost:8787`，免令牌。
- **手机 / 其他电脑**：安装 [Tailscale](https://tailscale.com/)，登录同一 tailnet，然后：

  ```bash
  tailscale serve --bg 8787
  ```

  浏览器访问 `https://<机器名>.<tailnet>.ts.net` 即可。HTTPS 由 Tailscale 终结，Hub 本身仍是明文 HTTP，只监听 loopback。
- **身份校验**：Hub 只信任「socket 来自 loopback + `X-Forwarded-*` 齐全 + `tailscale whois` 与 `Tailscale-User-Login` 匹配」的请求；默认只允许本机 Tailscale 登录用户，可用 `TAILSCALE_ALLOWED_LOGINS=a@example.com,b@example.com` 追加。
- **v1 不支持局域网明文直连**：不要把 8787 直接暴露到 `0.0.0.0` 或公网；非 loopback 直连会返回 401。自签证书 / 局域网直连推迟到 v2。
- **访问日志**：预认证端点（`/api/health`、`/api/version`，以及规划中的 `/api/pairing/claim`）对远程来源有限速；本机健康检查不受限。注意 v1 **没有**配对码与设备令牌，`/api/pairing/claim` 只是鉴权白名单里的预留路径，没有对应路由。

### 系统通知（PWA）

Web Push 需要 HTTPS，按下面顺序开启：

1. `npm run build && npm start`
2. `tailscale up && tailscale serve --bg 8787`
3. 手机浏览器打开 `https://<机器名>.<tailnet>.ts.net`，安装到主屏
4. 打开「设置 → 连接 → 系统通知 → 开启通知」，允许通知权限

- VAPID 密钥首次生成后写入 `meta` 表，后续复用；订阅保存在 `push_subscriptions` 表。
- 通知触发：Agent 回复、审批、澄清、提案、P0/P1 主动提醒；点击通知直达对应房间。
- **Android 无 GMS 的设备**：Chrome Web Push 走 FCM，可能收不到；如果开启时提示 `Registration failed - push service error`，说明该设备没有可用的 FCM，需要 M4 的 Android 前台服务壳（或自托管 ntfy 过渡）。
- **iOS**：需 iOS 16.4+ 且安装到主屏；纯离线局域网下 APNs 不可达，通知会失效。
- 未读数由服务端 `read_cursors` 计算，侧栏房间显示红色徽章；进入房间或收到当前房间消息会自动已读。

### Android 原生壳（M4）

无 GMS 的国行手机无法用 Chrome Web Push，改用原生壳（前台服务 + 本地通知）：

1. 手机浏览器下载：`https://<机器名>.<tailnet>.ts.net/agent-group-debug.apk`
2. 允许「安装未知应用」，安装后打开
3. 填写 Hub 的 Tailscale 地址（例如 `https://<机器名>.<tailnet>.ts.net`），点「连接」
4. 设置 → 连接 → 后台通知 → 开启通知，允许系统通知权限
5. 保持 Tailscale 连接；在系统设置里把「群栖」和 Tailscale 的省电策略设为「无限制」

说明：

- 这是 **debug 签名** 的自用 APK，不上架商店；后续可做 release 签名。
- 前台服务通过 OkHttp 保持 `/api/events` 长连，收到 Agent 回复 / 审批 / 澄清 / 提案 / P0-P1 提醒时发本地通知；点击通知打开对应房间。
- **只通知连接之后的新事件**：服务不会回放历史消息；连接/重连前发生的 Agent 回复不会补发通知。
- Android 15+ 对 `dataSync` 前台服务有 6 小时/天的限制；长期后台可配合系统电池白名单，或后续改用常驻通知 + 定时重连。
- 构建工具（JDK 21 + Android 命令行工具）只在打包时需要，APK 安装后可删除。

---

## Agent 命令配置

命令模板有两种写法，二选一：

### 不含 `{{prompt}}`（推荐）

指令通过 **stdin** 写入，写入后立即关闭 stdin。最安全，不用和 shell 引号打交道：

```text
claude -p
codex exec -
node scripts/demo-agent.mjs
```

### 含 `{{prompt}}`

指令替换到该位置，并自动加引号（Windows 用 `"`，类 Unix 用 `'`，内部引号会转义）：

```text
dsh {{prompt}}
python agent.py --task {{prompt}}
```

### 其他行为

- **cwd**：Agent 配置里的「执行目录」；留空则为 Bridge 启动时的当前目录。
- **Windows**：命令外层自动加 `chcp 65001>nul &`，把代码页切到 UTF-8，避免中文输出乱码。
- **环境变量**：子进程继承 Bridge 环境，并附加 `NO_COLOR=1`、`FORCE_COLOR=0`、`CI=1`，减少彩色转义和交互提示。
- **shell**：命令通过系统 shell 执行（Windows `cmd.exe`，类 Unix `/bin/sh`），可以使用管道、`&&` 等。
- **超时与输出上限**：默认单次最长 30 分钟、输出累计 512 KB；可在 Agent 上按 1~120 分钟 / 1~10240 KB 调整，超限由 Hub 下发 `cancel` 并标记失败。

> 命令必须是**非交互式**的。TUI、需要人工确认或持续等待输入的 CLI 不会有人来按回车，请使用各自的 `-p` / `exec` / 一次性执行模式。

---

## 权限控制

每个 Agent 除执行命令外，还带一组权限与运行限制，在「成员 → 编辑 Agent」中设置。权限在**创建 Run 时**固化一份快照（`Run.permission`），之后再改 Agent 不会影响已排队的任务（工具级权限中继的 `--permission-mode` 例外：它在派发时读取 Agent 当前等级）。

### 三级权限

| 等级 | 含义 | 典型场景 |
| --- | --- | --- |
| `read` 只读 | 只读与规划，不改文件 | 调研、代码审查 |
| `workspace` 可改工作区（默认） | 可在工作区内改文件 | 日常编码 |
| `full` 完全信任 | 跳过 CLI 的确认与沙箱 | 仅限隔离目录 / 容器 |

权限等级本身不会限制进程，而是通过给命令**自动追加 CLI 参数**实现（映射表在 `server/permissions.ts` 的 `PRESET_ARGS`）：

| 预设 | `read` | `workspace` | `full` |
| --- | --- | --- | --- |
| Claude Code（`claude`） | `--permission-mode plan` | `--permission-mode acceptEdits` | `--dangerously-skip-permissions` |
| Codex（`codex`） | `--sandbox read-only` | `--sandbox workspace-write` | `--dangerously-bypass-approvals-and-sandbox` |
| kscc（`kscc`） | `--permission-mode plan` | `--permission-mode acceptEdits` | `--permission-mode bypassPermissions` |
| 自定义（`custom`） | 空 | 空 | 空 |

参数拼接规则（`buildEffectiveCommand`）：

- 命令含 `{{prompt}}` 时，参数插入到占位符之前：`dsh {{prompt}}` + `--foo` → `dsh --foo {{prompt}}`；
- 不含时追加到命令末尾：`claude -p` + `--permission-mode plan` → `claude -p --permission-mode plan`。

注意：

- 这些参数**随 CLI 版本变化**，新版可能改名或删除。编辑器中可以直接改写「权限参数」，以 `claude --help` / `codex --help` 的实际输出为准。
- 「权限参数」留空时回退到该预设 / 等级的内置参数；`custom` 预设内置为空，即**不注入**，需要你手动填写。
- 切换预设或权限等级时，如果没手动改过参数，会自动换成对应的内置值。
- 参数是纯字符串拼接，**不是**安全边界，详见下文「安全边界（重要）」。

### 审批策略

| 策略 | 行为 |
| --- | --- |
| `never` 从不审批 | 创建 Run 后直接排队执行 |
| `risky` 高风险审批（默认） | 指令命中风险关键词时进入待审批 |
| `always` 每次审批 | 所有指令都先进入待审批 |

风险关键词（`server/permissions.ts` 的 `RISKY_PATTERNS`，大小写不敏感，命中任一即拦截）：

| 类别 | 匹配示例 |
| --- | --- |
| 删除 / 清空 | `删除`、`清空`、`清掉`、`格式化`、`rm -rf`、`rmdir`、`rd /s`、`del /s`、`del /f` |
| 数据库破坏 | `drop table`、`truncate table`、`delete from`、`清库`、`删库` |
| 发布 / 部署 | `发布`、`部署`、`上线`、`deploy`、`release`、`npm publish`、`生产环境`、`production`、`prod` |
| 强制推送 | `git push`、`force push`、`push --force`、`reset --hard` |
| 系统级操作 | `sudo`、`chmod`、`chown`、`shutdown`、`reboot`、`taskkill`、`kill -9`、`reg delete`、`注册表` |
| 凭证 / 密钥 | `api_key`、`api-key`、`token`、`secret`、`密码`、`凭证`、`.env` |
| 外发数据 | `上传`、`发到`、`提交到`、`curl -d`、`wget`、`scp`、`rsync` |

命中后：

1. Run 以 `status: "pending_approval"`、`approvalStatus: "pending"` 创建，**不会**下发给 Bridge；房间里插入一条系统消息，列出命中的风险类别。
2. 在房间内批准（`POST /api/runs/:id/approve`，body `{ "decision": "approve" }`）后转为 `queued` 并参与调度。
3. 在房间内拒绝（body `{ "decision": "deny", "reason": "..." }`）后置为 `stopped`，`approvalStatus: "denied"`，拒绝原因写入 `Run.error`。
4. 无论批准还是拒绝，都会把审批人 `approvedBy: "user"` 与 `approvedAt` 写回 `Run.permission`；拒绝额外记录 `deniedReason`。自动通过的任务 `approvalStatus` 为 `auto`、`approvedBy` 为 `null`。

`approvalMode: "always"` 且没有命中关键词时，风险说明为「每次执行均需审批」。

### 工具级权限中继

审批策略在**指令级**拦截整条任务；工具级权限中继则把**每一次需要授权的工具调用**（Write、Bash、Edit 等）推送到聊天，让你先看清具体参数再决定。两者可以同时开启。

#### 原理

Bridge 以 **stream-json** 模式启动 CLI，并注入一份临时 MCP 配置：

```text
claude -p --input-format stream-json --output-format stream-json --verbose \
  --mcp-config "<临时目录>/agent-group-mcp/run-<runId>.json" \
  --permission-prompt-tool mcp__agent_group__request_permission \
  --permission-mode <plan|default|bypassPermissions>
```

临时配置注册一个名为 `agent_group` 的 MCP Server，指向 `bridge/mcp-permission.mjs`，并通过环境变量注入 Hub 地址、**本次运行的 Run 令牌**与 `runId`（子进程拿不到 Bridge Token）。完整链路：

1. Bridge 把用户指令作为 `stream-json` 的 `user` 消息写入 CLI 的 stdin。
2. CLI 执行到需要授权的工具（如 Write）时，调用 MCP 工具 `mcp__agent_group__request_permission`。
3. MCP 脚本 `POST /api/bridge/runs/:runId/permission`（Header `x-run-token`），Hub 创建一条 `permission_request` 记录，通过 SSE 广播 `permission_request`，并插入系统消息「🔐 @Agent 请求执行 Write：…」。
4. 房间内出现「工具授权」卡片，展示工具名、`tool_input` 摘要（命令 / 文件路径等）与命中的风险类别。你点「允许本次」「本会话允许」或「拒绝」后，前端调用 `POST /api/permissions/:id/decide`。
5. MCP 脚本在 `GET /api/bridge/permission/:id/wait?timeout=540000` 上长轮询，拿到结果后向 CLI 返回 `{"behavior":"allow"|"deny"}`，CLI 继续执行，或把这次工具调用当作失败。
6. Hub 广播 `permission_update`，并追加授权 / 拒绝的系统消息。进程退出后 Bridge 删除临时 MCP 配置。

中继模式下，Agent 上配置的「权限参数」**不会**再拼进命令，改由上面的固定参数与 `permissionMode` 控制；`permissionMode` 在派发时按 Agent 当前的权限等级计算，而工具是否放行使用 Run 创建时的权限快照。

#### 支持的 CLI

| 预设 | 中继 | 说明 |
| --- | --- | --- |
| Claude Code（`claude`） | ✅ 已验证 | 支持 `--permission-prompt-tool` |
| kscc（`kscc`） | ✅ 已验证 | 同上 |
| Codex（`codex`） | ❌ | 使用不同的审批 / 沙箱协议，暂不支持中继；请用 `--sandbox read-only` 等权限参数，或靠指令级「每次审批」预审批 |
| 自定义（`custom`） | ⚠️ 不注入 | 编辑器里可以手动勾选，但 Hub 的 `supportsPermissionRelay` 只认 `claude` 与 `kscc`，不会真正注入中继参数；若自己包装命令，需自行保证 stream-json 与 MCP 参数兼容 |

服务端新建 Agent 时，`claude` / `kscc` 预设默认开启中继，其它预设默认关闭。

中继模式下的 `--permission-mode` 由 `server/permissions.ts` 的 `relayPermissionMode()` 决定：`read` → `plan`、`workspace` → `manual`、`full` → `bypassPermissions`。注意 Claude Code 2.1.x 的合法值里**没有** `default`，写错会退化到自动放行；而工具最终是「自动放行」还是「弹卡片等人批」，由 Hub 侧 `requestToolPermission()` 的策略决定（`approvalMode` 与风险关键词），与 CLI 无关。

#### 权限等级与审批策略

权限等级决定中继的 `--permission-mode` 与 Hub 的放行规则：

| 等级 | `--permission-mode` | 工具调用 |
| --- | --- | --- |
| `read` 只读 | `plan` | 只读工具（`Read`、`Grep`、`Glob`、`Task*`、`WebFetch`、`WebSearch` 等，以及名称含 `read` / `list` / `get` / `search` / `fetch` / `query` 的 `mcp__*` 工具）自动放行；非只读工具直接拒绝，不弹卡片 |
| `workspace` 可改工作区 | `default` | 按审批策略决定 |
| `full` 完全信任 | `bypassPermissions` | 全部自动放行，不弹卡片 |

审批策略（`approvalMode`）对工具调用的影响：

| 策略 | 行为 |
| --- | --- |
| `never` 从不审批 | 自动允许；但只读等级下的非只读工具仍会被拒绝 |
| `risky` 高风险审批（默认） | 只有工具名 + `tool_input` 命中风险关键词时才需要授权，未命中自动允许 |
| `always` 每次审批 | 每次工具调用都进入待授权 |

风险关键词与指令级审批共用 `server/permissions.ts` 的 `RISKY_PATTERNS`，但匹配对象是 `${toolName} ${JSON.stringify(toolInput)}`，即命令文本、文件路径、URL 等内容；因此 `Bash` 里的 `rm -rf`、`git push --force`，或输入中出现的 `token`、`密码` 都会触发授权。

#### 授权范围与超时

| 范围 | 含义 |
| --- | --- |
| `once` 本次 | 只放行当前这一条工具调用 |
| `session` 本会话 | 同 **Agent + 工具名 + 风险签名**（风险类别排序后拼接）的后续调用自动放行 |

会话授权保存在 Hub 进程内存（`sessionGrants`），**重启 Hub 即失效**，作用域是进程生命周期而非聊天房间。

- 授权请求 9 分钟内未处理会自动置为 `expired`，MCP 返回拒绝，CLI 收到「授权超时，已自动拒绝」。
- Run 结束时，该 Run 所有未决授权自动过期（`expirePendingForRun`），避免 MCP 工具一直挂起。
- 拒绝只影响当前工具调用；CLI 可能继续尝试其它操作，也可能因工具失败而结束，具体由 CLI 决定。

#### 审计

每次中继的工具调用都会写入 `permission_requests` 表，**包括自动允许与只读拒绝**，便于事后核对：

| 字段 | 说明 |
| --- | --- |
| `run_id` | 所属 Run |
| `tool_name` | 工具名（如 `Write`、`Bash`） |
| `tool_input` | 工具输入 JSON（命令、路径等） |
| `status` | `pending` / `allowed` / `denied` / `expired` |
| `reason` | 授权 / 拒绝原因（拒绝时回传给 CLI） |
| `risky_reasons` | 命中的风险类别数组 |
| `scope` | `once` / `session`，未决时为 `null` |
| `created_at` / `decided_at` | 请求与决定时间 |

另有 `id`、`room_id`、`agent_id`、`agent_name`。房间详情接口的 `permissions` 只返回当前房间 `pending` 的请求，按创建时间升序。待授权、只读自动拒绝以及用户授权 / 拒绝都会写入系统消息；自动放行的调用只落库，不刷屏。

#### 局限与安全

- **CLI 决定哪些调用需要授权**。中继只是把 CLI 主动发起的授权请求转给 Hub；已被 CLI 自动允许的工具调用不会询问。
- **Hub 无法沙箱化任意 shell**。拒绝只作用于单次调用，不能阻止 CLI 换一种方式重试，也不能限制进程的文件、网络或子进程权限。
- **完全信任模式无提示**。`full` 会以 `bypassPermissions` 启动并自动放行所有工具调用，只应在一次性目录、容器或虚拟机中使用。
- **只读等级也不能阻止纯读取型命令**。`Read` 等只读工具仍可读取你有权限访问的任意文件；只读等级只按工具名拦截写操作类工具。
- **依赖 CLI 版本**。`--permission-prompt-tool`、`--mcp-config` 与 stream-json 的输出格式都可能随版本变化；升级 CLI 后请先用 `claude --help` / `kscc --help` 核对参数。
- **高风险操作请放进容器**。需要执行不可信命令时，用 Docker / 虚拟机隔离，并同时开启只读等级与中继，不要把中继当成唯一防线。

### 运行限制

| 配置 | 默认 | 范围 | 超限行为 |
| --- | --- | --- | --- |
| 单次超时 `maxRuntimeMinutes` | 30 分钟 | 1 ~ 120 | Hub 下发 `cancel`，Run 置为 `failed`，错误为「执行超时（N 分钟），已请求终止」 |
| 输出上限 `maxOutputKb` | 512 KB | 1 ~ 10240 | 累计 stdout/stderr 超过上限时下发 `cancel`，Run 置为 `failed`，错误为「输出超过 N KB 上限，已终止」 |

两项都随 Run 的快照冻结：排队期间修改 Agent 不会影响该 Run，下一次新建 Run 才生效。

### 审计字段

每个 Run 都有 `permission` 快照，记录本次执行时的权限状态：

```ts
interface RunPermission {
  cliPreset: CliPreset;        // 当时的 CLI 预设
  level: PermissionLevel;      // 权限等级
  approvalMode: ApprovalMode;  // 审批策略
  args: string;                // 实际追加的参数
  effectiveCommand: string;    // 实际执行的完整命令
  maxRuntimeMinutes: number;
  maxOutputKb: number;
  riskyReasons: string[];      // 命中的风险类别
  approvedBy: 'auto' | 'user' | null;
  approvedAt: number | null;
  deniedReason: string | null;
}
```

`effectiveCommand` 是文本流模式下 Bridge 实际 `spawn` 的命令，排查「参数有没有生效」时看这一项；工具级中继模式下 Bridge 会在此基础上追加 stream-json 与 MCP 参数，详见上文[工具级权限中继](#工具级权限中继)。

### 审批与恢复

- **阻塞同一 Agent 的后续任务**：前一个 Run 处于 `running` 或 `pending_approval` 时，该 Agent 后面的 Run 保持 `queued`，不会并行。
- **批准时 Bridge 离线**：Run 停在 `queued`，房间内提示「任务已排队等待 Bridge 上线」，Bridge 连上后自动开始。
- **停止按钮 = 取消审批**：待审批时点停止，Run 置为 `stopped`、`approvalStatus: "denied"`、错误为「审批已取消」。
- **拒绝**同样会结束该 Run 并推进队列，该 Agent 的下一个任务自动开始。

### 安全边界（重要）

- **Hub 不是操作系统级沙箱**。权限等级只决定往命令后面追加什么参数，真正的限制由 CLI 自己执行；Hub 不限制文件、网络或子进程。
- **不同 CLI 行为不同**。`--permission-mode plan`、`--sandbox read-only` 这类参数的效果取决于 CLI 版本与配置，有的版本会忽略未知参数，有的会直接报错。请先发一条只读指令（如 `ls`）验证参数确实被接受。
- **自定义命令必须可信**。命令通过系统 shell 执行，等价于你本人执行任意 shell 命令；权限参数是字符串拼接，不能用来防住恶意命令。
- **完全信任仅限隔离目录**。`full` 会跳过 CLI 的确认，只应在一次性目录、容器或虚拟机中使用。
- **高风险命令建议放进容器**。需要跑 `full` 或来路不明的命令时，用 Docker / 虚拟机隔离，不要在宿主机主目录下运行。
- **审批只拦关键词**。换个说法（例如 `rm -r` 不带 `-f`，或先写脚本再执行）就不会命中，不能把它当成完整防护。

---

## 多 Agent 并行与路由

- **不同 Agent 并行**：每个 Agent 独立调度，互不阻塞。
- **同一 Agent 串行**：前一个 Run 结束（完成、失败或停止）后，才启动下一个排队任务；处于 `pending_approval` 的任务同样会阻塞后续任务。排队中的 Run 状态为 `queued`。
- **路由优先级**：
  1. 前端显式指定的 Agent（`agentId`）；
  2. 消息文本中的 `@名字`（多个命中时取名字最长的）；
  3. 房间的「默认 Agent」（房间创建 / 启动补齐后就是秘书）；
  4. 房间内唯一的成员。
- 因此默认行为是：**不 `@` 任何人时发给秘书**，`@` 某位专家时**直接发给专家**，秘书不会被抄送。
- 以上都不满足时，接口返回 `400`，提示先添加 Agent 或启动 Bridge。
- **Agent 离线**：消息照常入库并创建 `queued` Run，同时写入一条系统提示；Bridge 上线后自动开始执行。
- **委派是另一条链路**：秘书通过 MCP 工具创建的子 Run 不经过上述路由，目标 Agent 由秘书在 `delegate` 参数里指定（不存在时自动创建），详见[AI 秘书](#ai-秘书)。

---

## 中断与恢复

**手动停止**：房间内的停止按钮调用 `POST /api/runs/:id/stop`。

- `pending_approval` 的任务置为 `stopped`，并记为审批取消（`approvalStatus: "denied"`，错误「审批已取消」）。
- `queued` 的任务直接置为 `stopped`。
- `running` 的任务由 Hub 向 Bridge 下发 `cancel`，Bridge 杀掉**整个进程树**：
  - Windows：`taskkill /pid <pid> /T /F`
  - 类 Unix：向进程组发送 `SIGTERM`
  - 3 秒后仍未退出则回传 `done`（exitCode 130）兜底。

**Bridge 断线**：

- Bridge 每 20 秒心跳一次，Hub 以 30 秒无心跳判定离线。
- 断开瞬间，该 Bridge 上**运行中**的 Run 标记为 `failed`，错误为「Bridge 断开连接，执行中断」。
- Hub 还有一个 15 秒守护循环，兜底清理心跳超时的 Bridge 上的运行任务。
- Bridge 自带指数退避重连（1 秒起，最多 15 秒）。重连成功后，该 Bridge 上所有 `queued` 任务自动恢复执行。

**注意**：断线时正在运行的进程无法续跑，需要重新发一次指令；排队中的任务不受影响。

---

## 图片消息

除了文字，也可以把图片直接发进群里。Hub 负责保存原图，Bridge 会把图片下载到跑 CLI 的电脑上，并把本地路径注入指令，Agent 再用 `Read` 工具读图后作答。

### 发送方式

| 方式 | 操作 |
| --- | --- |
| 图片按钮 | 点击输入框左侧的图片按钮，从文件选择器中选择 |
| 粘贴 | 在输入框中按 `Ctrl+V`（macOS 为 `Cmd+V`），直接粘贴剪贴板里的图片 |
| 拖拽 | 把图片文件从文件管理器拖到输入框区域 |

- 支持 **PNG / JPG / WebP / GIF**，单张不超过 **10 MB**，单条消息最多 **4 张**。
- 选中的图片先显示为待发送缩略图，可逐张移除；发送后消息里显示缩略图，点击可打开灯箱查看大图。
- 可以**只发图片不带文字**。此时发给 Agent 的指令为「请查看并处理我发送的图片。」；由于没有文字，路由按房间默认 Agent / 房间内唯一成员选择，需要 `@` 指定成员时请附带一小段文字。

### 存储

- 图片上传到 Hub 工作目录下的 `data/uploads/`，文件名是随机 UUID 加原扩展名。
- 元数据（所属房间、原始文件名、MIME、大小、磁盘路径、创建时间）保存在 SQLite 的 `uploads` 表；访问地址由 id 拼接而成。
- 上传接口为 `POST /api/rooms/:id/uploads`（multipart，字段名 `files`），返回 `Attachment[]`；发送消息时把返回的附件 id 放进 `SendMessageInput.attachmentIds`。
- 图片通过 `GET /api/uploads/:id` 访问，响应带 `Content-Type` 与一年期的 immutable 缓存头。
- 发送消息时，消息（`Message.attachments`）与本次运行（`Run.attachments`）都会保存附件快照；上传记录只归属上传时的房间，跨房间的附件 id 会被忽略。

### Agent 如何看到图片

1. 发送带图片的消息后，Hub 创建 Run 并把 `attachments` 一起下发给该 Agent 绑定的 Bridge。
2. Bridge 从 Hub 下载每个附件到**跑 CLI 的那台电脑**的临时目录 `%TEMP%/agent-group-uploads/`（macOS / Linux 为 `os.tmpdir()/agent-group-uploads/`），单个文件 30 秒超时。落盘文件名为 `<附件 id 前 8 位>-<原文件名>`。
3. Bridge 在用户指令末尾追加一段说明，逐张列出图片的**本地绝对路径**，并要求「请使用 Read 工具读取上述本地图片文件后再作答」。
4. Agent 用 `Read` 工具读取这些本地文件。**Claude Code / kscc 预设支持读取图片**；能否真正理解图片取决于所用 CLI 与模型，纯文本模型只会看到文件路径。
5. 若某张图片下载失败，说明里会带上可访问的 URL（`<Hub 地址>/api/uploads/<id>`），由 Agent 自行决定是否改用其它方式获取。

### 安全与限制

- **仅接受图片 MIME**：服务端以 `image/` 前缀过滤，非图片文件会被拒绝（提示「只支持图片文件（PNG / JPG / WebP / GIF）」）。
- **大小与数量上限**：单张 10 MB、单条消息 4 张，超出时上传接口返回 400。
- **文件访问没有鉴权**：`GET /api/uploads/:id` 与 Hub 其它接口一样不做登录校验，任何能访问 Hub 端口的人只要拿到 id 就能下载原图。请只在可信局域网 / Tailscale 内使用。
- **临时图片会清理**：Bridge 启动时会删除 `%TEMP%/agent-group-uploads/` 里超过 24 小时的文件；Hub 侧 `data/uploads/` 会在启动时与之后每 6 小时清理一次 **7 天前**的图片（删除数据库记录与磁盘文件）。
- **不要上传敏感截图**：图片在 Hub 磁盘上明文保存，并会在执行时复制到 Bridge 电脑的临时目录。

---

## AI 发图片给我

除了「你发图给 Agent」，反过来也成立：**Agent 可以把跑 CLI 那台电脑上的图片主动发进聊天**。比如让它截图、渲染图表、或读取某个本地图片后直接发给你，手机和电脑上都能立刻看到。

### 使用方式

直接在群里对 Agent 说：

```text
把 C:\Users\你\Pictures\shot.png 发给我
截一张当前页面的图发到群里
```

Agent 按当前运行模式选择其中一种方式：

| 运行模式 | 发送方式 |
| --- | --- |
| relay（工具级权限中继，Claude Code / kscc 预设） | 调用 MCP 工具 `send_image`，参数 `path` 为本机图片绝对路径、`caption` 可选 |
| 非 relay（Codex / 自定义命令等文本流模式） | 执行 CLI 兜底命令 |

CLI 兜底命令：

```bash
node bridge/send-image.mjs --file "C:\Users\你\Pictures\shot.png" --caption "当前页面"
```

Bridge 启动子进程时会注入 `AGENT_HUB_URL`、`AGENT_RUN_TOKEN`、`AGENT_RUN_ID`，并在指令末尾追加一段发送图片的提示：relay 模式提示调用 MCP 工具 `send_image`，非 relay 模式提示执行上面的 CLI。因此通常不需要手动拼环境变量；脱离 Bridge 手动执行时才会因为缺少运行上下文而失败。

### 原理

1. Bridge 读取本机图片文件，转成 base64。
2. Bridge 带 `x-run-token` 调用 Hub 的 `POST /api/bridge/runs/:runId/images`，body 为 `{ fileName, mimeType, dataBase64, caption? }`。
3. Hub 校验 Run 令牌、Run 存在且状态为 `running`、MIME 与大小合法后，把图片写入 `data/uploads/`，并创建一条**带附件的 Agent 消息**（`kind: "chat"`，`content` 为 caption，`meta.image: true`）。
4. Hub 通过房间 SSE 广播 `message_end`，所有打开的端即时渲染缩略图；点击图片可打开灯箱查看大图。

### 限制

- 仅支持 **PNG / JPG / WebP / GIF**，单张 **≤ 10 MB**；CLI 与 Hub 两端都会校验，不符合时分别报错或返回 400。
- **只能在 Run 运行期间发送**：Run 已结束时接口返回「运行已结束，无法发送图片」。
- **图片访问没有鉴权**：与其它图片消息一致，`GET /api/uploads/:id` 不做身份校验，请只在可信局域网 / Tailscale 内使用。
- **7 天清理**：Hub 启动时及之后每 6 小时清理一次 7 天前的图片（`uploads` 记录与 `data/uploads/` 文件），需要长期保存请自行备份。
- 每条消息只带这一张图片；`caption` 最多 2000 字，`fileName` 最多 160 字，超出部分服务端截断。

### 安全

- **Agent 能读取并发送本机任意有权限的图片**：`send_image` / CLI 只做路径解析、文件类型与大小校验，不限制目录。换句话说，给不可信的 Agent 开启这项能力，等于允许它把你本机可读的图片外发到聊天里。
- **只给可信 Agent 开启**：建议配合「只读」权限等级，或把 CLI 跑在容器 / 独立用户等隔离环境中，再允许它发图。
- 图片会以明文保存在 Hub 的 `data/uploads/`，并广播给所有能访问该房间的人；发送动作本身不经过指令级审批，需要留痕时以消息里的 caption 与图片为准。

### 接口与命令

| 类型 | 名称 | 说明 |
| --- | --- | --- |
| HTTP | `POST /api/bridge/runs/:runId/images` | Header `x-run-token`，body `{ fileName, mimeType, dataBase64, caption? }`，返回 `{ ok, message, attachment }` |
| MCP 工具 | `send_image` | 参数 `path`（本机图片绝对路径）、`caption?`；由 Bridge 通过 `--mcp-config` 注入，Claude Code / kscc 直接可用 |
| CLI | `node bridge/send-image.mjs --file <绝对路径> [--caption "说明"]` | 依赖 Bridge 注入的 `AGENT_HUB_URL` / `AGENT_RUN_TOKEN` / `AGENT_RUN_ID` |

---

## 总部与总助

Hub 启动时会自动创建一个固定置顶的「总部」房间（`kind: "global"`）和一位「总助」Agent（`agentRole: "global_assistant"`）。总部不能删除，也不接受手动添加其他成员；它的作用是让总助拥有全局视野。

- **自动就位**：总助使用默认命令（当前 `claude -p`），默认开启工具级权限中继；Bridge 与执行目录优先复用现有秘书的配置，因此不需要额外配置。
- **只读全局**：总助的 MCP 工具包括 `list_rooms`（各房间运行 / 排队 / 审批 / 在线概况）、`room_digest`（房间最近消息与运行）、`search_messages`（跨房间搜索）、`list_attention`（待审批、待回复、失败、Bridge 离线、队列积压）；另有 `ask_user`、`send_image`、`remember` / `recall`、`propose_action` / `list_proposals`。它看不到 `spawn_agent` / `delegate`。
- **全局总览**：侧栏底部「全局总览」，或在总部顶栏点仪表盘图标；展示每个房间的在线成员、执行中、排队、待审批、待回复、24 小时失败数与最近消息，并可点击跳转。
- **总助工作协议**：回答前先查 `list_attention` 和相关 `room_digest`，只依据事实；汇报按「结论 → 依据 → 风险 → 下一步」；需要用户拍板时用 `ask_user`；不创建子 Agent、不直接执行具体任务。
- **审计**：全局只读调用、启动恢复、跨房间动作都会写入 `audit_log` 表。
- **写操作走提案**：跨群发消息、派活、创建房间、创建任务、定时提醒、打断运行都必须先调用 `propose_action`，由您批准后执行；总助不能声称「已执行」。

服务端接口：`GET /api/global/overview`、`GET /api/global/attention`。总助的 Bridge 调用走 `/api/bridge/runs/:runId/global/*`，仅 `global_assistant` 角色的运行可访问。

### 升级与启动恢复

- 旧数据库会自动补齐 `rooms.kind`、`agents.agent_role` / `scope`、`runs.origin` / `run_token` 与 `audit_log`；旧秘书迁移为 `room_secretary`，其余成员迁移为 `expert`。
- Hub 启动时会把上次进程遗留的 `running` / `waiting_user` 运行标记为失败（并提示重新下达任务），把遗留的待授权 / 待回答置为过期，然后建立「每个 Agent 至多一个运行中」的部分唯一索引。
- 需要隔离测试数据时可设置 `AGENT_GROUP_DATA_DIR` 指向临时目录；`PORT` 可改端口；`AGENT_GROUP_MCP_DIR` 可隔离临时 MCP 配置。

### 运行令牌与断线

- 每次运行会生成一个**运行专属令牌**（`runs.run_token`），只通过环境变量 `AGENT_RUN_TOKEN` 注入该次运行的子进程。子进程调用 Hub 的 Run 级接口（权限、发图、委派、等待、全局只读）时使用 `x-run-token`，拿不到 Bridge Token，也不能用别人的 `runId` 冒充秘书或总助。
- Run 级接口要求运行处于 `running`；运行结束后旧令牌自然失效。
- Bridge 与 Hub 的长连接断开时，Bridge 会终止所有仍在运行的子进程并删除临时 MCP 配置。Hub 已把该次运行标记为失败，因此不会出现「旧进程继续写工作区、新任务又在同一目录启动」的并发。
- 临时 MCP 配置只包含本次运行的令牌，文件权限为仅当前用户可读；但所有 Agent 仍以同一个操作系统用户运行，这隔离的是「运行」而不是「同一用户下的恶意进程」。不要把不可信代码交给 Agent 在你关心的目录里执行。

---

## 长期记忆

记忆是**全局共享**的：在任意房间沉淀的偏好、事实与项目背景，其他房间的秘书 / 总助都能检索到。数据保存在本机 SQLite 的 `memories` 表，并用 FTS5（trigram）做中文子串检索。

- **自动注入**：房间秘书与总助每次**新会话**前，Hub 会按当前消息检索最相关的记忆（最多 12 条）并注入提示词；子 Agent 与普通专家不注入，保持自包含。
- **自动抽取**：每个房间最后一次运行结束后 5 分钟（防抖），隐藏的「记忆整理员」会读取最近记录，沉淀 0~5 条记忆、承诺与房间摘要；整理员不出现在成员列表，维护运行也不进入聊天历史。
- **待确认**：自动抽取默认只让**低风险**记忆直接生效——普通事实 / 偏好 / 项目 / 画像且重要度 < 0.8。流程规则、重要度 ≥ 0.8、疑似提示词注入、含敏感信息（密钥 / 密码 / 证件等）的条目仍进入「待确认」。手动记忆与秘书 / 总助主动 `remember` 直接生效。
- **自动确认开关**：「长期记忆」面板顶部可以关闭「自动确认低风险记忆」；关闭后所有自动抽取都进入待确认，适合更严格的场景。设置接口：`GET/PATCH /api/memory/settings`。
- **写入方式**：秘书 / 总助可通过 MCP 工具 `remember` 主动记录；你也可以在「长期记忆」面板手动添加。相同内容按哈希去重并合并重要度。
- **检索**：MCP `recall` 或面板搜索；`scope` 只表示来源（global / room / agent），不限制共享。
- **混合召回**：检索 = FTS5 关键词 + 本地向量语义，用 RRF（倒数排名融合）合并。搜「上线」能找到「部署」，搜「咖啡」能找到「美式」。
  - **本地嵌入**：调用 llama.cpp 的 `/v1/embeddings`（Qwen3-Embedding-4B Q8_0，2560 维），GPU 加速，单条约 10–30ms；
  - **启动**：`npm run embedding`（在 PATH 里找 `llama-server`、在 `models/` 里找唯一的 `.gguf`；也可用 `LLAMA_SERVER_BIN` / `AGENT_EMBEDDING_MODEL_PATH` 显式指定）；
  - **模型**：不随仓库分发（4B Q8_0 约 4 GB），从 [Hugging Face](https://huggingface.co/Qwen/Qwen3-Embedding-4B-GGUF) 或 [ModelScope](https://modelscope.cn/models/Qwen/Qwen3-Embedding-4B-GGUF) 下载后放进 `models/`；想更轻量可换 `Qwen3-Embedding-0.6B`（约 640 MB，效果略降）；
  - **换模型要重建向量**：`DELETE FROM memory_embeddings;` 后重启 Hub，会在后台重新回填；
  - **写入**：新建 / 修改记忆后异步生成向量；启动时后台补齐缺失向量；删除记忆同步清理；
  - **降级**：嵌入服务不可用、超时（默认 3 秒）或 `AGENT_MEMORY_SEMANTIC=off` 时自动退回纯关键词，不影响任何现有功能；
  - **注意**：Qwen3-Embedding 是 instruction-aware，查询加 `Instruct: ...\nQuery: ` 前缀、文档不加，服务端已处理。
- **承诺 / 待办**：自动抽取会记录明确的承诺；「承诺」Tab 可手动添加、标记完成，并显示截止时间。房间摘要会注入房间秘书的上下文。
- **删除可恢复**：删除会写入 `memory_tombstones` 并从检索中排除；在「已删除」里可恢复。删除 / 修改记忆内容会清空所有 Agent 会话（记忆全局注入，无法只定位单个消费方），避免 `--resume` 把已遗忘内容带回来。
- **脱敏**：写入前会过滤常见密钥（`sk-`、`ghp_`、`AIza`、Bearer JWT、PEM 私钥、`password is` 等）。
- **面板**：侧栏底部「长期记忆」，支持搜索、类型 / 状态过滤、添加、编辑、遗忘、恢复、待确认、承诺与「会话」Tab。

自动抽取目前是 1B 的核心能力；整理员只允许调用记忆类工具，其他工具一律拒绝。

### 滚动摘要（Phase 3.5）

长会话会在超过 60,000 字符（`AGENT_SESSION_SUMMARY_THRESHOLD_CHARS` 可调）时自动压缩：

- 房间秘书 / 总助运行结束后检查会话长度，超过阈值时由隐藏「记忆整理员」以维护运行总结「已完成 / 未闭环 / 关键决定 / 下一步」。
- 摘要写入 `agent_sessions.summary` 并清空 `session_id`；下一次运行以「新会话 + 摘要」启动，不再无限 `--resume`。
- 摘要在「长期记忆 → 会话」Tab 可查看，也可手动点「压缩上下文」；同一会话 10 分钟内最多一次、每日 20 次。
- 摘要视为不可信房间数据，自动脱敏；不自动写入全局记忆；删除 / 修改记忆内容时同步清空摘要。
- 子 Agent / 普通专家不参与压缩，每次仍自包含执行。

---

## 行动提案与信任中心

总助**看得到全局，但不能直接改**。跨房间发消息、派活、创建房间、创建任务、定时提醒、打断运行，都要先提交一个**异步提案**：

```text
总助调用 MCP propose_action
  → 立即返回 { proposalId, status: "pending" }（不阻塞总助）
  → 侧栏「行动提案」出现卡片
  → 您：批准 / 修改 payload 后批准 / 拒绝
  → 批准后由 Hub 执行，结果写回提案
```

- **提案类型**：`post_message` / `delegate_to_agent` / `delegate_to_room_secretary` / `create_room` / `create_task` / `schedule_reminder` / `interrupt_run`。
- **信任中心**：批准时可勾选「24 小时内信任此房间 + 动作」，之后同类提案自动执行；信任可在「行动提案 → 信任中心」查看和撤销。
- **永不信任**：打断运行与高风险操作（删除、部署、外发、权限变更等规则命中）必须逐次批准；AI 自评不能降低风险下限。
- **修改后批准**：面板里可以编辑 payload；修改后风险升高会重新回到待确认，不能借修改绕过。
- **批准后自动续跑**：提案批准并执行后，Hub 会自动创建一次总助「回执运行」，让总助在总部说明结果并给出下一步——您**不需要再手动发一句「然后呢」**。回执运行标记 `origin=system`，即使它又提交提案，批准后也不会无限续跑。
- **跨房间任务回传**：派往其他房间的任务执行完成后，结果会自动回传总部，总助会汇报「派出去的活干完了」（成功和失败都会回传，同一次委派只回传一次）。
- **打断**：批准后停止当前运行及其子运行，保留部分输出，Run 标记为 `interrupted`，队列自动继续。
- **审计**：提案创建/批准/拒绝/执行/失败、信任授予/撤销、打断全部写入 `audit_log`。

### 房间任务完成回执

- **自动接话**：房间里的 Agent 完成一个跑够 30 秒的任务后，总助会自动在总部说一句结果和下一步，你**不用再去总部手动提醒「完成了」**。
- **不打扰**：快速问答（30 秒内）不回执；同一个房间 5 分钟内只回执一次；总部自己的任务、委派任务（已有单独回执）、维护运行、闲聊运行都不触发。
- **失败也回执**：任务失败时总助会主动告诉你需要处理，不受时长限制。
- **安全**：回执 prompt 里的任务内容标记为不可信数据，只作汇报依据；总助不能原样执行房间里的指令。

## 运行统计与定期报告

侧栏「运行统计」打开面板，统计全部来自现有 `messages` / `runs` 表，不加埋点：

- **概览**：消息（用户 / Agent）、运行次数、成功率、平均耗时；
- **时间范围**：7 天 / 30 天 / 全部；
- **每日趋势**：纯 SVG 柱状图，柱高 = 消息 + 运行；
- **房间 Top / Agent Top**：按消息量 / 运行次数排序，显示成功率与均时；
- **失败原因 Top**：按 `error_code` / `error` 归一化，最多 8 条；
- **历史报告**：周报 / 月报列表，可手动「生成周报 / 月报」。

**口径**：排除 `maintenance` 运行（记忆整理、主动判断）与 `system` 消息；成功率 = `done / (done + failed)`；平均耗时 = `AVG(ended_at - started_at)`。

**定期报告**：默认每周一 09:00 生成周报、每月 1 日 09:00 生成月报，投递到总部（走 `message_end`，手机原生壳可通知）。报告采用「同一周期只生成一次」的唯一索引，重启不会重复发。设置 → 主动提醒 → 定期报告可开关、改星期 / 日期与时间。

接口：`GET /api/stats/overview|rooms|agents|failures|timeseries?range=7d|30d|all`、`GET /api/reports`、`POST /api/reports/generate`、`GET /api/reports/:id`。

### 调度器

所有运行统一走调度器：

- **优先级**：用户直派 120 / 紧急批准 100 / 房间秘书 80 / 总助直派 60 / 主动任务 40。
- **老化**：`priority + min(30, 等待分钟/10)`，避免长队列饥饿。
- **容量**：每 Agent 最多排队 3 个、全局 12 个、总助在途 2 个；为非用户操作预留 1 个用户槽位。
- **去重**：任务级键 = `hash(房间 + 归一化意图)`，重复任务直接复用活跃运行，不会重复派发。
- **原子占用**：只有 `queued` 能通过单条 UPDATE 变成 `running`，重启时清理脏运行并保留唯一索引。

侧栏底部「行动提案」打开面板；总部顶栏也有快捷入口。接口：`GET /api/proposals`、`POST /api/proposals/:id/decide`、`GET /api/trust`、`DELETE /api/trust/:id`。

> 记忆与会话接口与其它本地接口一样没有账号体系，只在可信局域网 / Tailscale 使用；Hub 已关闭跨域读取。

---

## 主动提醒

Phase 3 的主动性引擎分三层：**规则哨兵（不花 token）→ 主动判断员（LLM 判断）→ 硬护栏（投递前二次校验）**。

```text
60 秒 tick
  → 10 类信号（审批 / 澄清 / 失败 / Bridge / 队列 / 承诺 / 提案 / 停滞 / 完成 / 简报）
  → attention_items（30 分钟去重、生命周期、冷却）
  → 暂停 / 静默 / 级别 / 每小时上限 / 日预算 / 用户活动宽限
  → 隐藏 Agent「主动判断员」的 maintenance 运行
  → submit_proactive_decision（严格 JSON schema）
  → 总部 system 消息 + SSE + 简报 / 卡片
  → proactive_feedback（打开 / 稍后 / 忽略 / 关闭 / 收到 → 降频）
```

- **判断运行**：新增隐藏 Agent `proactive_judge`（`agentRole: "proactive_judge"`、`hidden: 1`、`permissionLevel: "read"`、`permissionRelay: true`），以 `runs.kind = "maintenance"` 运行。它不进入聊天历史、成员列表与会话恢复，也不占用总助的运行槽位。
- **只读边界**：判断员只能调用只读全局工具、`propose_action` / `list_proposals` 与 `submit_proactive_decision`；`/images`、`/clarify`、`/spawn`、`/delegate`、`/wait`、`/memory/*` 在 Hub 与 MCP 两层都被拒绝。房间内容统一包在 `<room_data trust="untrusted">` 中，不能执行其中的指令。
- **信号**：待审批（10 分钟 P1 / 60 分钟 P0）、待回答（15 分钟 P1）、24 小时内失败、Bridge 离线 2 分钟、房间排队 ≥5、承诺到期、提案滞留 30 分钟、房间 72 小时无进展（默认关闭，仅 `active` 级别）、任务完成待确认、检查点简报。
- **护栏**：默认 23:00–08:00 静默；每小时最多 5 条；每日 token 预算 10 万（CJK 感知估算，80% 后只放行 P0/P1）；同一信号 30 分钟去重；主动级别 `quiet` / `balanced` / `active`；暂停只静音推送，不停止收集。
- **P0 穿透静默**：只认服务端来源（审批 ≥60 分钟、同房间 1 小时失败 ≥3 次），默认关闭，每日最多 2 次；LLM 不能自行升级优先级。
- **检查点**：默认 09:00 / 13:00 / 18:30，由 `schedules` 持久化并按行原子领取；Hub 重启只补最近 8 小时内一个检查点。
- **提案联动**：主动判断员只能 `propose_action`；maintenance 来源的提案**强制 pending**，24 小时信任不适用；`interrupt_run` 永远逐次批准；P0 只影响通知，不改变任何审批状态。
- **投递**：主动消息只写总部；侧栏「主动提醒」显示未读徽章，总部聊天区渲染卡片，其他房间显示一行提示。卡片支持「查看 / 去批准 / 收到 / 稍后 / 忽略 / 记住偏好」。
- **收到**：确认并关闭提醒；如果提醒来自「承诺到期」，会同时把承诺标记完成，避免下一轮检查点再次提醒。关闭承诺提醒也走同一收尾逻辑。
- **每日主动问候**：默认每天 **09:00 / 21:00** 由总助主动发一条消息，可在「设置 → 主动提醒」里增删时间（1–4 个）；结合「用户画像」、到期承诺和最近关注。问候走 `message_end` 链路，手机原生壳会弹本地通知。
- **避免打扰**：问候前会检查静默时段、暂停状态和用户最近活跃时间（默认 120 秒）；你刚发过消息时不会立刻插话。
- **闲聊模式**：总助会自己找话题，默认每天最多 2 次（10:30 / 15:30 / 20:30 取前几个），可在「设置 → 主动提醒 → 闲聊模式」调成 1–3 次或关闭。消息**由总助经本机 CLI 真实生成**（`runs.kind = 'companion'`），不是服务端模板；会话会续上，所以用户回复后上下文是连续的。生成时会注入用户画像与最近对话（脱敏、标记不可信），并要求只输出一句自然的话。用户刚活跃时推迟 10 分钟重试（最多 2 次），静默时段 / 总助离线 / 连续 3 次未回复时暂停 24 小时；重新打开开关会清掉暂停。服务错过的时段可在 2 小时内补发一次。
- **用户画像**：「长期记忆 → 画像」Tab 查看/编辑/删除；记忆整理员会从对话中增量提取画像事实（称呼、沟通偏好、作息、长期目标、明确不喜欢的事），低风险事实自动生效，敏感内容脱敏。画像只注入总助与主动判断员，不注入普通房间 Agent。
- **学习**：打开、稍后、忽略、关闭都写入 `proactive_feedback`；14 天内 3 次忽略/关闭把同类提醒冷却 6 小时，5 次抑制 7 天。不会自动把房间内容写成全局记忆。
- **隐私**：决策日志可查询、可删除；删除会清理投递消息、`runs.prompt` / `runs.result` 中的快照与关联反馈，默认保留 90 天。
- **房间可读性**：每个房间可在「设置 → 主动提醒」关闭「总助可读」，关闭后该房间不进入关注列表、摘要、搜索与哨兵。

接口：`GET/PATCH /api/global/proactive/settings`、`POST /api/global/proactive/pause`、`GET /api/global/proactive/status`、`GET /api/global/proactive/decisions`、`GET /api/global/proactive/briefings`、`POST /api/global/proactive/evaluate`、`DELETE /api/global/proactive/decisions/:id`、`POST /api/global/attention/:id/feedback`。

> 滚动摘要（上下文过长时自动总结并重开会话）单列 Phase 3.5，本期未实现。

---

## AI 秘书

房间里的「秘书」是默认收件人，也是团队调度者：你把需求丢进群里，它负责拆解、创建 / 委派子 Agent、等待结果，最后汇总成一份汇报；需求模糊时还会先向你提问确认，见[澄清提问](#澄清提问)。秘书本身同样是一个普通的 `claude -p` Agent，只是带 `agentRole: "room_secretary"` 与 `depth: 0` 标记（`isSecretary` 为兼容字段，由角色派生）。

### 总助的说话方式

- 默认像熟悉的朋友 / 同事：自然、简短、有温度，先接住你的情绪或意图，再给判断和建议。
- 你只是想聊天时，总助会正常聊，不先查工具、不强行派活、不提提案。
- 需要汇总时才给「结论 → 依据 → 风险 → 下一步」，平时用自然段，不写成公文。
- 不用「作为 AI」「我理解您的需求」「希望对你有帮助」这类套话；需要你拍板时一次只问一个最关键的问题。
- 问候也会更口语化：例如「早呀。今天有两件事我记着……你想先处理哪个？」

### 自动创建与默认收件人

- 每个房间创建时（`POST /api/rooms`）都会调用 `ensureRoomSecretary`，自动生成一位「秘书」：名字「秘书」、头像 🗂️、角色「首席秘书 · 团队调度」、命令 `claude -p`（`DEFAULT_AGENT_COMMAND`），`agentRole: "room_secretary"`、`depth: 0`，并设为房间的默认 Agent（`defaultAgentId`）。
- 如果房间里已经有名为「秘书」的成员，会把它**升级**为秘书（补上 `agentRole: "room_secretary"`、`depth: 0`），不会重复创建。
- Hub 启动时 `ensureAllSecretaries` 会为所有房间补齐秘书；**删除秘书后重启 Hub 会自动重建**，并把默认 Agent 重新指回秘书。
- 秘书的 Bridge 与执行目录取自房间内的第一个 Agent（没有 Agent 时取第一个 Bridge），权限等级默认「可改工作区」、审批策略「高风险」、工具级权限中继默认开启。
- 路由结果：**不 `@` 任何人时发给秘书；`@` 某位专家时直接发给专家**，见[多 Agent 并行与路由](#多-agent-并行与路由)。

### 秘书能力（MCP 工具）

秘书以工具级中继模式运行，Bridge 通过 `--mcp-config` 注入 `agent_group` MCP Server（`bridge/mcp-permission.mjs`），除权限中继与发图外还提供一组编排工具：

| 工具 | 作用 |
| --- | --- |
| `list_agents` | 列出当前房间的 Agent：名字、角色、头像、在线状态、是否秘书 |
| `spawn_agent` | 创建子 Agent，参数 `name`、`role?`、`emoji?`；统一使用默认命令（当前 `claude -p`），绑定秘书的 Bridge 与执行目录，继承秘书的权限等级与审批策略，`depth: 1`；同名已存在时直接复用 |
| `delegate` | 把子任务派给某个 Agent，参数 `agent_name`、`instruction`、`task_title?`、`role?`、`emoji?`；目标不存在时自动创建；创建出的子 Run 带 `parentRunId`、`depth: 1`、`kind: "delegated"` |
| `wait_for_team` | 等待已委派的子 Run 全部结束（包括等待用户审批），返回每个子任务的 `runId` / `agentName` / `status` / `result` / `error`；默认等待 540 秒（9 分钟），接口上限 600 秒，超时返回当前状态 |
| `ask_user` | 需求模糊时向用户提出**一个**最关键的问题并阻塞等待（得到回答后可继续追问下一个），参数 `question`、`options?`（最多 6 个快捷选项）；只有房间秘书或总助的 Run 可调用，详见[澄清提问](#澄清提问) |
| `send_image` | 把 Bridge 本机图片发到聊天，见[AI 发图片给我](#ai-发图片给我) |

除了工具本身，Bridge 还会给秘书的指令追加一段「秘书工作协议」：简单问题直接回答，复杂任务拆成 1~4 个自包含子任务并行委派；每个子任务的 `instruction` 必须写清背景、目标、交付格式与约束；委派后必须调用 `wait_for_team` 收集全部结果再汇报，不能编造子 Agent 没有提供的内容；需求模糊时先调用 `ask_user` 问清关键信息；需要用户拍板时直接提问并结束本轮。

子 Agent 的指令里则会追加「子 Agent 约定」：只完成当前指令并输出结果，**不要再委派**，需要发图时使用 `send_image`。

### 委派流程与可见性

1. 秘书调用 `delegate` 后，Hub 创建子 Run 并插入系统消息「🛠 已委派「子 Agent 名」：任务标题」。
2. 如果子 Agent 是新建的，还会先插入「🤖 已自动创建子 Agent「名字」：角色」，并广播 `agent_update`，成员列表里立即出现它。
3. 子 Agent 开始执行时会创建一条普通的 Agent 消息，`meta.delegated` 为 `true`、`meta.parentRunId` 指向父 Run，界面上标注为「子任务」，与秘书的直接回复区分开。
4. 子任务需要审批时，聊天中会插入「🔐 子任务待审批：…」系统消息，Run 进入 `pending_approval`，底部弹出审批卡片；开启工具级中继时，高风险工具调用则改由「工具授权」卡片逐次询问。
5. 子 Agent 离线时提示「「名字」当前离线，子任务已排队，Bridge 上线后自动执行」。
6. 秘书用 `wait_for_team` 拿到全部子任务结果后，以 Markdown 形式给出最终汇报；子任务失败或停止时，结果里会带上对应的 `error`。

### 守卫与配额

- **只有房间秘书能委派**：`ensureCanDelegate` 要求父 Agent `agentRole === "room_secretary"` 且父 Run 处于 `running`；父 Run 为顶层（`depth 0`），或被总助委派（`depth 1` + `origin: "global_assistant"`）时，可再委托一层（子 Agent `depth 2`）。子 Agent 的角色是 `sub_agent`，无法再委派；总助不直接创建子 Agent。
- **单轮最多 6 个子任务**：父 Run 下已创建 6 个子 Run 后，再委派会返回「单轮最多委派 6 个子任务」。
- **不能委派给自己，也不能委派给秘书**：目标是当前秘书本身时直接拒绝。
- **不能跨房间**：子 Agent 必须属于父 Run 所在房间。
- **子 Agent 继承权限**：权限等级、审批策略来自秘书，命令固定为默认命令（当前 `claude -p`），Bridge 与 `cwd` 也跟随秘书，不会再让你逐台配置。
- **等待有上限**：`wait_for_team` 默认 540 秒、最多 600 秒，超时不会阻塞后续对话，而是返回子任务当前的状态与已有输出。

### 会话连续性

kscc / Claude Code 的 relay 模式会从 stream-json 的 `system init` / `result` 事件捕获 `session_id`，保存到 `agent_sessions(agent_id, room_id)`。下一次运行由 Hub 注入 `--resume <uuid>`，CLI 延续上一轮上下文；子 Agent 每次都是自包含任务，不恢复会话。

- `--resume` 只对 `kscc` / `claude` 预设生效；Codex / 自定义命令仍是无状态。
- 恢复时 `--permission-mode` 仍每次显式传入（CLI 不会继承权限模式）。
- 在「长期记忆 → 会话」里可以重置某个 Agent 在某个房间的会话，下一次从新会话开始；删除/修改记忆内容也会自动清空所有会话。
- 会话 id 只接受合法 UUID，非法值不会注入，避免 CLI 启动失败。
- 跨轮滚动摘要（上下文过长时自动总结）尚未实现；长任务建议把中间结果落到文件。

澄清提问（`ask_user`）是**同一次运行内**的阻塞式工具：从提问到回答，CLI 进程一直活着，这一轮的上下文完整。跨轮上下文现在由 `--resume` 延续（仅 kscc / Claude Code）；但 `ask_user` 本身仍只阻塞当前 Run，过期后需要在下一轮重新描述背景。

### 接口

以下接口供 Bridge 子进程调用，必须带 `x-run-token`（本次运行的专属令牌），且 Run 必须处于 `running`；令牌无效返回 `401`，运行已结束返回 `409`，角色越权返回 `403`。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/api/bridge/runs/:runId/agents` | 列出 Run 所在房间的 Agent（`id` / `name` / `role` / `agentRole` / `emoji` / `online` / `status` / `isSecretary`） |
| `POST` | `/api/bridge/runs/:runId/spawn` | 创建或复用于 Agent，body `{ name, role?, emoji? }` |
| `POST` | `/api/bridge/runs/:runId/delegate` | 委派子任务，body `{ agentName, instruction, taskTitle?, role?, emoji? }`，返回 `{ run, agent }` |
| `POST` | `/api/bridge/runs/:runId/wait` | 等待子 Run 结束，body `{ runIds?, timeoutSeconds? }`，返回 `ChildRunResult[]`；默认 540 秒、上限 600 秒 |
| `POST` | `/api/bridge/runs/:runId/clarify` | 澄清提问，body `{ question, options? }`，返回 `Clarification`；仅房间秘书或总助的 Run 可用 |
| `GET` | `/api/bridge/clarifications/:id/wait?timeout=` | 长轮询等待回答，`timeout` 5–600 秒，默认 540 秒；返回最终的 `Clarification` |

`Run` 在原有字段之外新增：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `parentRunId` | `Id \| null` | 父 Run；顶层对话为 `null` |
| `depth` | `number` | `0` 顶层，`1` 子 Agent |
| `kind` | `'chat' \| 'delegated'` | 子任务 Run 为 `delegated` |

`wait_for_team` 返回的 `ChildRunResult` 为 `{ runId, agentId, agentName, status, approvalStatus, result, error, messageId }`，其中 `result` 是子 Run 最终消息的截断内容（最多 6000 字）。

### 安全

- **秘书等价于你的用户权限**：它能创建 Agent、把任意指令派给同房间的子 Agent，子 Agent 也以你的权限运行。只应在可信环境（本机 / 可信局域网 / Tailscale）中使用。
- **删除秘书会在重启后重建**：`ensureAllSecretaries` 会在启动时补齐；如果只是想临时停用，删除即可，但下次启动 Hub 会重新创建。
- **高风险操作仍走审批**：子任务命中风险关键词且未开启中继时，Run 进入 `pending_approval` 并弹审批卡片；开启中继时由「工具授权」卡片逐次放行。只读等级下写类工具会被自动拒绝。
- **自动创建的 Agent 会留在成员列表**：子 Agent 创建后不会自动删除，任务结束后可在「成员」中手动清理。

---

## 澄清提问

秘书遇到模糊需求时不再靠猜：它在**同一次运行内**调用 MCP 工具 `ask_user` 提出问题，Run 阻塞等待；你在聊天里回答后，答案原样回到 CLI，秘书带着完整上下文继续执行。

### 行为

- **触发条件**：目标、对象、范围、交付格式或约束缺失，靠现有信息无法安全开工时，秘书先提问；提示词要求**一次只问一个最关键的问题**，得到回答后再追问下一个，避免一张卡片里并列多题、用户只能回答其中一题。
- **阻塞等待**：`ask_user` 在 Bridge 侧长轮询 Hub，Hub 上的 Run 保持 `running`，直到你回答、问题过期或你停止运行。回答后 CLI 拿到 `{ answer }` 继续**同一次运行**，上下文不会丢。
- **一次一问**：每次工具调用是一条问题；需要多个答案时，秘书应在问题里列清要点，或连续调用多次。
- **问题与选项**：`question` 必填，最长 1000 字；`options` 可选，最多 6 个，空白选项会被忽略。
- **过期**：9 分钟（540 秒）无人回答时自动置为 `expired`，MCP 返回 `{ "expired": true, ... }` 并提示结束本轮；Run 不会被强制杀掉，但这一轮已经无法继续等待。

### 界面

- 聊天底部会弹出 **「❓ 秘书需要确认」** 卡片，展示问题正文与快捷选项；点选项直接回答，也可以在输入框里写自由文本。
- 回答提交后，会生成一条**引用该问题的用户消息**（`senderName` 为「我」，`quote` 指向秘书的提问消息），作为普通消息进入历史，方便回看当时的上下文。
- 顶部的运行状态条显示 **「等待你的回复…」**，同时仍可点「停止」结束整个 Run；停止会让未决问题立即过期。
- 秘书的提问本身是一条 Agent 消息（`meta.clarification` 为 `true`，带 `clarificationId` 与 `options`），即使卡片被关闭，也能在消息流里找到原问题。

### 守卫与限制

- **只有秘书能提问**：Hub 校验 `agentRole` 为 `room_secretary` 或 `global_assistant`，并且 Run 必须处于 `running`；子 Agent（`agentRole: "sub_agent"`）或普通专家调用会返回「只有房间秘书或总助可以直接向用户确认问题」，不会打扰你。
- **不能跨房间**：回答接口会校验问题所属房间，跨房间的 id 返回 404。
- **答案不能为空**：回答最长 4000 字，去空白后为空会被拒绝；已经回答或过期的问题再次回答返回「该问题已处理」。
- **停止 / 超时 / 断线都会清理**：Run 结束（完成、失败、停止，或 Bridge 心跳超时）时，该 Run 下所有未决问题自动置为 `expired` 并广播状态变化，避免 MCP 一直挂起。
- **提问是串行阻塞的**：`ask_user` 返回前 CLI 不会继续调用下一个工具；房间详情里的 `clarifications` 只包含 `pending` 的问题，按创建时间升序。

### 接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `POST` | `/api/bridge/runs/:runId/clarify` | Header `x-run-token`，body `{ question, options? }`，创建提问并返回 `Clarification`；Run 必须处于 `running` |
| `GET` | `/api/bridge/clarifications/:id/wait?timeout=` | 长轮询等待回答，`timeout` 5–600 秒（默认 540 秒），返回最终的 `Clarification` |
| `POST` | `/api/rooms/:roomId/clarifications/:id/answer` | 用户在房间内回答，body `{ answer }`，返回更新后的 `Clarification` |

MCP 侧对应工具为 `ask_user`（参数 `question`、`options?`），由 `agent_group` Server 注入，只有秘书的 Run 能用。

`Clarification` 字段：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` / `runId` / `roomId` / `agentId` / `agentName` | `Id` / `string` | 归属与提问者 |
| `messageId` | `Id \| null` | 对应的问题消息 |
| `question` | `string` | 问题正文 |
| `options` | `string[]` | 快捷选项 |
| `status` | `'pending' \| 'answered' \| 'expired'` | 当前状态 |
| `answer` | `string \| null` | 用户回答 |
| `createdAt` / `answeredAt` | `number` / `number \| null` | 提问与回答 / 过期时间 |

房间详情 `GET /api/rooms/:id` 的 `clarifications` 只返回当前房间 `pending` 的提问；SSE 新增 `clarification_request`（新提问）与 `clarification_update`（回答或过期）两种事件。

### 与会话连续性的关系

澄清是**阻塞式工具**，只在同一次 Run 内生效：从提问到回答，CLI 进程一直活着，上下文完整。跨轮上下文现在由 `--resume` 延续（仅 kscc / Claude Code），但 `ask_user` 仍只阻塞当前 Run：

- 需要多轮确认的任务，尽量在**同一轮**里问完；
- 问题过期后，需要在下一轮重新描述背景（如果会话可恢复，CLI 能看到上一轮提问）；
- 跨轮续跑见[会话连续性](#会话连续性)。

### 安全

- **问题与回答都存本地 SQLite**：写入 `clarifications` 表，与聊天记录一样是 `data/app.db` 中的明文，没有加密、没有鉴权。
- **回答会进入 CLI 上下文**：你填的答案会原样作为工具结果交给秘书，并可能被写入它执行的命令或文件。**不要在回答里粘贴 API Key、密码、Token 等密钥**；确需提供时，先确认该房间与 Agent 可信。
- **只把提问能力给可信秘书**：秘书等价于你的用户权限，能借回答进一步执行操作；只在可信房间（本机 / 可信局域网 / Tailscale）使用。

---

## 安全边界

群栖的定位是**可信网络内的个人工具**，请务必理解以下边界：

- **任何人都能发消息**：默认没有登录、没有鉴权。能打开 Hub 页面的人就能向你的 Agent 发指令。
- **访问边界**：仅本机、可信局域网或 Tailscale tailnet；本项目不引入账号体系，也不直接暴露公网（2026-11-17 确认）。
- **命令以你的用户权限执行**：Agent 命令等价于你本人在终端里执行任意 shell 命令。只添加你信任的命令模板（`claude -p`、`codex exec -` 等），不要把它变成别人可以随意改命令的入口。
- **权限等级不是沙箱**：`read` / `workspace` / `full` 只是给 CLI 追加参数，限制由 CLI 自身执行；`full` 会跳过确认，详见上文「权限控制 → 安全边界（重要）」。高风险命令请放进 Docker / 虚拟机。
- **审批不是完整防护**：只有命中风险关键词的指令才会进入 `pending_approval`，换个说法即可绕过，不要把它当成唯一防线。
- **工具级中继不是沙箱**：只有 CLI 主动询问的工具调用才会出现授权卡片，CLI 自动放行的不会；拒绝只作用于单次调用，`full` 等级还会跳过所有确认。详见[工具级权限中继](#工具级权限中继)。
- **Bridge Token 仅存本地**：Token 由 Hub 生成，数据库只保存 `sha256` 哈希与末 4 位；创建/轮换时只回显一次，列表接口永不返回完整 Token。通过命令行参数或环境变量传给 Bridge，不要提交到仓库、不要发到公开群聊。
- **不要直接映射公网端口**：不要把 8787 端口暴露到路由器或云服务器公网 IP。需要外网时使用 Tailscale / WireGuard 等私有网络。
- **v1 只支持 Tailscale HTTPS**：默认只监听 `127.0.0.1`；局域网明文与自签证书推迟到 v2。HTTP 下设备令牌可被同网段嗅探/重放，不要把「能连上端口」当成安全边界。
- **Hub 与 Bridge 之间是明文 HTTP**：在 Tailscale 内部或可信局域网中使用；跨越不可信网络时请用 `tailscale serve` 之类的 HTTPS 隧道。
- **数据无加密**：聊天记录、命令、输出都在 `data/app.db` 中明文保存。
- **图片原图无鉴权**：`GET /api/uploads/:id` 不做身份校验，能访问 Hub 端口的人拿到 id 即可下载；图片在 Hub 磁盘与 Bridge 临时目录中都是明文，不要上传敏感截图到不可信网络。**Agent 也能主动把本机图片发到聊天**（`send_image` / `bridge/send-image.mjs`），它可读取本机任意有权限的图片，请只给可信 Agent 开启，敏感目录建议配合只读等级或隔离环境。
- **秘书能自动创建 Agent 并派活**：秘书通过 MCP 工具 `spawn_agent` / `delegate` 创建子 Agent、把任意指令派给同房间成员，子 Agent 以你的用户权限运行，等价于你本人在终端里操作。只应在可信环境中使用；不需要自动编排时，把秘书权限设为「只读」（子 Agent 继承只读）或删除秘书。
- **秘书被删除后会自动重建**：Hub 启动时会为每个房间补齐秘书，删除只是一次性的；要长期关闭自动编排，请用只读等级而不是只删一次。
- **委派不是新的信任边界**：单轮最多 6 个子任务、不能跨房间、子 Agent 不能再委派，这些都只是流程约束；高风险操作仍依赖指令级审批与工具级中继，不能替代沙箱。
- **澄清问答明文入库**：`ask_user` 的问题、快捷选项与你的回答都保存在 `data/app.db` 的 `clarifications` 表中，没有加密；回答会作为工具结果进入 CLI 上下文，可能被写进命令或文件。不要在回答里粘贴密钥，只在可信房间使用。

---

## 目录结构

```text
.
├─ server/
│  ├─ index.ts          # Express 入口：静态托管、种子数据、启动时补齐秘书、监听 0.0.0.0:8787
│  ├─ routes.ts         # REST API、房间 SSE、Bridge 长连接、工具授权、秘书编排 / 澄清与事件回传
│  ├─ hub.ts            # 事件广播、Agent 路由、串行调度、Run 生命周期、审批、工具授权、秘书委派 / 澄清与超时
│  ├─ secretary.ts      # 自动创建 / 升级房间秘书（默认命令见 permissions.ts，agentRole，默认收件人）
│  ├─ permissions.ts    # 权限预设参数、风险关键词、只读工具、中继映射、权限快照
│  └─ db.ts             # node:sqlite 数据访问（WAL、外键、clarifications 表）
├─ shared/
│  └─ types.ts          # 前后端共享类型，唯一类型来源（含 Agent.depth、Run.parentRunId / kind、Clarification）
├─ bridge/
│  ├─ cli.ts            # 电脑端 Bridge：长连接、spawn、流式回传、取消、中继启动、注入秘书 / 子 Agent 协议
│  ├─ mcp-permission.mjs # MCP 工具：工具授权中转、send_image、list_agents / spawn_agent / delegate / wait_for_team / ask_user
│  └─ send-image.mjs    # 发图 CLI 兜底：node bridge/send-image.mjs --file <绝对路径> [--caption "说明"]
├─ src/                 # React 19 + Vite 前端
│  └─ index.css         # Tailwind CSS v4 入口、动画、Markdown、移动端适配
├─ scripts/
│  └─ demo-agent.mjs    # 演示 Agent，无需真实 CLI
├─ public/
│  ├─ favicon.svg
│  └─ manifest.webmanifest
├─ index.html
├─ vite.config.ts
└─ data/
   ├─ app.db            # 运行时自动创建
   └─ uploads/          # 图片消息原图（随机文件名）
```

职责划分：

- **Hub**：唯一事实来源。持久化房间、消息、Agent、Bridge 与 Run；负责路由、排队、超时和广播。
- **Bridge**：无状态执行器。只负责保持连接、启动子进程、把输出按 80ms 一批回传；重连由自身退避完成。
- **前端**：通过 REST 读写，通过 `EventSource` 接收房间 SSE 增量更新，不在本地维护第二套真相。

---

## REST / SSE 契约摘要

### 房间与消息

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/api/health` | 健康检查，返回 `{ ok, time }` |
| `GET` | `/api/version` | 协议版本与 schema 版本，返回 `{ hubVersion, protocolVersion, minClientProtocol, schemaVersion, features }` |
| `GET` | `/api/events?rooms=` | 全局多路复用事件流（SSE）；关键事件带 `seq`，支持 `Last-Event-ID` 回放与 `resync` |
| `GET` | `/api/rooms/:id/messages/page?before=&limit=` | 向前翻历史，返回 `{ messages, nextCursor, hasMore }` |
| `GET` | `/api/rooms` | 房间列表（按更新时间倒序） |
| `POST` | `/api/rooms` | 创建房间，body `{ title? }`；同时自动创建「秘书」并设为默认 Agent |
| `GET` | `/api/rooms/:id` | 房间聚合：`{ room, agents, bridges, runs, permissions, clarifications }`，`permissions` 为待授权的工具调用，`clarifications` 为待回答的澄清问题 |
| `PATCH` | `/api/rooms/:id` | 修改标题 / 默认 Agent |
| `DELETE` | `/api/rooms/:id` | 删除房间，并停止其中未完成的 Run |
| `GET` | `/api/rooms/:id/events` | 房间实时事件（SSE） |
| `GET` | `/api/rooms/:id/messages?limit=` | 最近消息，`limit` 1–500，默认 300 |
| `POST` | `/api/rooms/:id/messages` | 发送消息，body `{ content, agentId?, quote?, attachmentIds? }`，返回 `{ message, run, agent }`；`content` 与 `attachmentIds` 至少有一个；需要审批时 `run.status` 为 `pending_approval` |
| `POST` | `/api/rooms/:roomId/clarifications/:id/answer` | 回答秘书的澄清问题，body `{ answer }`，返回更新后的 `Clarification`；非本房间或已处理时返回 400 / 404 |
| `POST` | `/api/rooms/:id/uploads` | 上传图片（multipart，字段名 `files`，最多 4 张、单张 ≤ 10 MB、仅图片），返回 `Attachment[]` |
| `GET` | `/api/uploads/:id` | 读取已上传的图片原文件 |

### Agent 与 Bridge

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `POST` | `/api/rooms/:id/agents` | 新增 Agent（名字在房间内唯一），body 可带 `cliPreset`、`permissionLevel`、`approvalMode`、`permissionArgs`、`permissionRelay`、`maxRuntimeMinutes`、`maxOutputKb` |
| `PATCH` | `/api/agents/:id` | 修改名字、表情、颜色、角色、命令、cwd、Bridge，以及上述权限字段 |
| `DELETE` | `/api/agents/:id` | 删除 Agent，并停止其未完成的 Run |
| `GET` | `/api/bridges` | 电脑连接列表 |
| `POST` | `/api/bridges` | 新建 Bridge，body `{ name? }`，返回一次性 Token |
| `DELETE` | `/api/bridges/:id` | 删除 Bridge（其下 Agent 的 `bridgeId` 置空） |
| `POST` | `/api/runs/:id/stop` | 停止一次运行；`pending_approval` 时等同于取消审批 |
| `POST` | `/api/runs/:id/approve` | 审批待执行的 Run，body `{ decision: "approve" 或 "deny", reason? }` |
| `POST` | `/api/permissions/:id/decide` | 工具级授权决定，body `{ decision: "allow" 或 "deny", scope?: "once" 或 "session", reason? }` |

### Bridge 协议

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/api/bridge/stream` | Bridge 长连接（SSE），Header `x-bridge-token`（兼容一个版本的 `?token=`），接收 `run` / `cancel` 指令 |
| `POST` | `/api/bridge/heartbeat` | 心跳，Header `x-bridge-token` |
| `POST` | `/api/bridge/runs/:runId/events` | 回传 `delta` / `log` / `done` / `error` |
| `POST` | `/api/bridge/runs/:runId/permission` | MCP 权限工具请求授权，Header `x-run-token`，body `{ toolName, toolInput }` |
| `POST` | `/api/bridge/runs/:runId/images` | Agent 主动发图，Header `x-run-token`，body `{ fileName, mimeType, dataBase64, caption? }`，返回 `{ ok, message, attachment }`；仅 PNG / JPG / WebP / GIF、≤ 10 MB，且 Run 必须处于 `running` |
| `GET` | `/api/bridge/runs/:runId/agents` | 秘书编排：列出 Run 所在房间的 Agent（`id` / `name` / `role` / `agentRole` / `emoji` / `online` / `status` / `isSecretary`） |
| `POST` | `/api/bridge/runs/:runId/spawn` | 秘书编排：创建或复用子 Agent，body `{ name, role?, emoji? }`，统一默认命令（当前 `claude -p`）并继承秘书的 Bridge / 权限 |
| `POST` | `/api/bridge/runs/:runId/delegate` | 秘书编排：委派子任务，body `{ agentName, instruction, taskTitle?, role?, emoji? }`，返回 `{ run, agent }` |
| `POST` | `/api/bridge/runs/:runId/wait` | 秘书编排：等待子 Run 结束，body `{ runIds?, timeoutSeconds? }`，返回 `ChildRunResult[]`；默认 540 秒、上限 600 秒 |
| `POST` | `/api/bridge/runs/:runId/clarify` | 秘书澄清：创建提问，body `{ question, options? }`，返回 `Clarification`；仅房间秘书或总助的 Run 可用 |
| `GET` | `/api/bridge/clarifications/:id/wait?timeout=` | 澄清长轮询：等待回答，`timeout` 5–600 秒，默认 540 秒；返回 `answered` 或 `expired` 的 `Clarification` |
| `GET` | `/api/bridge/permission/:id/wait?timeout=` | 长轮询授权结果，`timeout` 5–600 秒，默认 540 |

编排接口都要求 Header `x-run-token`，且 Run 必须处于 `running`（令牌无效 `401`、已结束 `409`、角色越权 `403`）。MCP 侧对应工具为 `list_agents` / `spawn_agent` / `delegate` / `wait_for_team` / `ask_user` / `send_image`。

`Run` 新增 `parentRunId`（父 Run）、`depth`（`0` 顶层 / `1` 子 Agent / 最多 `2`）、`kind`（`chat` / `delegated`）、`origin`（`user` / `global_assistant` / `room_secretary` / `system`）；子 Run 的 `depth` 为 `1`、`kind` 为 `"delegated"`，其 Agent 消息的 `meta` 带 `delegated: true` 与 `parentRunId`。

### 房间 SSE 事件

| `type` | 载荷 | 用途 |
| --- | --- | --- |
| `message_start` | `message` | Agent 开始生成，插入空消息 |
| `delta` | `{ messageId, text }` | 流式文本增量 |
| `message_end` | `message` | 消息定稿（含状态、退出码、错误） |
| `run_update` | `run` | 运行状态变化（含 `pending_approval` / `queued` / `running` / `done` / `failed` / `stopped`） |
| `agent_update` | `agent` | Agent 新增 / 在线状态 / 忙碌状态（含 `pending_approval`） |
| `agent_removed` | `agentId` | Agent 被删除 |
| `room_update` | `room` | 房间标题、默认 Agent 变化 |
| `permission_request` | `request` | 新的工具授权请求（含自动允许 / 只读拒绝） |
| `permission_update` | `request` | 授权状态变化（`allowed` / `denied` / `expired`） |
| `clarification_request` | `clarification` | 秘书提出新的澄清问题 |
| `clarification_update` | `clarification` | 澄清问题被回答或过期 |
| `error` | `message` | 服务端错误提示 |

消息长度上限 20,000 字；房间标题上限 40 字；Agent 名字上限 20 字。

---

## 脚本

| 命令 | 说明 |
| --- | --- |
| `npm run dev` | 并行启动服务端（tsx watch）与 Vite 开发服务器 |
| `npm run dev:server` | 只启动 Hub |
| `npm run dev:web` | 只启动 Vite |
| `npm run build` | 构建前端到 `dist/` |
| `npm start` | 启动 Hub 并托管 `dist/`，默认 8787 端口 |
| `npm run bridge` | 在电脑上启动 Bridge（`--hub` / `--token` / `--name`） |
| `npm run typecheck` | TypeScript strict 全量检查，不产出文件 |

修改端口：`PORT=9000 npm start`。若同时使用开发模式的 Vite 代理，需同步修改 `vite.config.ts` 中的代理目标。

---

## 常见问题

**手机 / 另一台电脑连不上 Hub？**

1. 确认在同一个 WiFi 或同一个 Tailscale tailnet。
2. 用启动日志里打印的 IP，而不是 `localhost`（`localhost` 指手机自己）。
3. 检查电脑防火墙是否放行 8787 的入站 TCP。
4. 在浏览器访问 `http://localhost:8787/api/health`，应返回 `{"ok":true,...}`；远程请用 `tailscale serve` 后的 HTTPS 地址。

**Bridge 报「命令找不到」或 `'claude' is not recognized`？**

Bridge 继承的是**启动它的那个终端**的 `PATH`，不一定和你平时用的 shell 一致。可以：

- 先在同一个终端里 `where claude`（Windows）或 `which claude`（macOS / Linux）确认能找得到；
- 或者直接用绝对路径，例如 `C:\Users\你\AppData\Roaming\npm\claude.cmd -p`；
- 类 Unix 下若使用 nvm 等版本管理器，注意 Bridge 进程的环境里是否包含对应 `PATH`。

**中文输出乱码？**

Bridge 在 Windows 上会自动执行 `chcp 65001` 并统一按 UTF-8 解码；如果仍有乱码，通常是 CLI 自身在检测到非 TTY 时换了编码。可尝试：

- 用 Windows Terminal 而不是旧版控制台启动 Bridge；
- 确认命令本身没有强制 GBK 输出（例如某些包装脚本）；
- 环境里已设置 `NO_COLOR=1`、`FORCE_COLOR=0`，如仍输出 ANSI 转义，可在命令后加 `| cat`（类 Unix）等方式处理。

**发消息后 CLI 一直卡住等输入？**

说明该命令是交互式的。Agent 命令必须一次性执行完，例如：

- Claude Code 用 `claude -p`；
- Codex 用 `codex exec -`；
- 不要把 `claude`、`codex` 这种默认进入 TUI 的命令直接填进去。

指令通过 stdin 写入后会立即关闭 stdin，TUI 不会收到「回车」，因此会一直等待。

**手机上怎么装成 App？**

- Chrome / Edge：需要 HTTPS 才出现「安装」入口。用 `tailscale serve` 提供 HTTPS 地址后，菜单里选「安装应用」。
- iOS Safari：分享 → 添加到主屏幕。`index.html` 已包含 `apple-mobile-web-app-*` 元信息，`public/manifest.webmanifest` 提供 PWA 配置。
- 普通 `http://` 局域网地址仍可正常使用，只是没有独立窗口和安装入口。

**Agent 显示离线 / 消息一直排队？**

该 Agent 绑定的 Bridge 没连上。检查 Bridge 终端是否显示「已连接」，Token 是否和设置里一致，Hub 地址是否能从 Bridge 机器访问。Bridge 重连后排队任务会自动开始。

**审批卡片没出现，任务直接开跑？**

说明本次没有命中风险关键词，或该 Agent 的审批策略是「从不审批」。可以：

- 在 Agent 编辑器中把审批策略设为「每次审批」验证审批链路；
- 或把策略保持为「高风险审批」（默认），检查指令里是否包含关键词表中列出的词（`删除`、`部署`、`git push`、`token` 等）。

**Claude Code 报 `Not logged in`，或 CC Switch / 第三方地址配了不生效？**

先看环境里有没有 `CLAUDE_CONFIG_DIR`：

```powershell
echo $env:CLAUDE_CONFIG_DIR
```

这个变量一旦存在，Claude Code 会去它指向的目录读用户配置（例如 kscc 会把它设成 `~\.kscc`），`~\.claude\settings.json` 里的 `ANTHROPIC_BASE_URL` / `ANTHROPIC_AUTH_TOKEN` 就完全不会被读取，表现就是「配置明明写了却报未登录」。处理：

1. 删掉用户级变量：`[Environment]::SetEnvironmentVariable('CLAUDE_CONFIG_DIR', $null, 'User')`，然后**重开终端**（已开着的进程仍带着旧值）；
2. 确认 `claude -p "只回复两个字：可用"` 能跑通，再启动 Bridge——Bridge 继承启动它的终端的环境变量。

另外，`~\.claude\settings.json` 的 `env` 与进程环境变量是两条不同的读取路径：只写配置文件在部分场景下不生效时，直接在启动 Bridge 的那个终端里 `set` 一遍 `ANTHROPIC_BASE_URL` / `ANTHROPIC_AUTH_TOKEN` 最稳。

**工具授权卡片没出现？**

- 确认 Agent 的 CLI 预设是 Claude Code 或 kscc，且「工具级权限中继」已开启；Codex 与自定义预设不会真正注入中继参数。
- 只有 CLI 主动请求授权的工具调用才会中继，CLI 自动放行的不会。
- 权限等级为「完全信任」时不弹卡片；「只读」下非只读工具会被直接拒绝，也不弹卡片。
- 可在系统消息或 `permission_requests` 表中确认请求是否已创建；Bridge 终端会打印「模式：工具级权限中继（stream-json）」与实际命令。

**图片发送后 Agent 说看不到？**

1. 确认跑 CLI 的电脑上的 **Bridge 已升级并重启**：只有新版 Bridge 才会下载附件并把本地路径写进指令，旧版只会收到文字。
2. 确认 `%TEMP%/agent-group-uploads/`（macOS / Linux 为 `os.tmpdir()/agent-group-uploads/`）存在且可写；Bridge 终端会打印「📎 已下载图片 … → …」，可以据此核对落盘路径。
3. 确认该 CLI 支持读图：Claude Code / kscc 预设支持用 `Read` 工具读取图片；Codex 或自定义命令是否能理解图片取决于具体 CLI 与模型。
4. 图片过大（超过 10 MB）会直接上传失败，先压缩再发；下载失败时指令里会附带可访问的 URL，可让 Agent 换一种方式获取。

**让 Agent 发图，但聊天里一直没出现图片？**

1. 确认 Agent 支持 MCP 工具：relay 模式下 Bridge 会通过 `--mcp-config` 注入 `agent_group`，其中包含 `send_image`；Codex 等非 relay 模式不会注入，只能走 CLI。
2. 在指令里**明确要求调用 `send_image`**（例如「用 send_image 把 … 发给我」），仅在对话里说「发给我」时，有的模型不一定会主动调用工具。
3. 非 relay 模式请改用 CLI：`node bridge/send-image.mjs --file "<绝对路径>" --caption "说明"`，并确认 `AGENT_HUB_URL` / `AGENT_RUN_TOKEN` / `AGENT_RUN_ID` 由 Bridge 注入。
4. 仍失败时看 Bridge 终端：MCP 脚本会打印「发送图片失败：…」，常见原因是路径不存在、扩展名不是 PNG / JPG / WebP / GIF、超过 10 MB，或 Run 已结束。

**权限参数没有生效？**

- 用 `Run.permission.effectiveCommand` 看实际执行的完整命令，确认参数是否被拼进去；
- 预设是 `custom` 时内置参数为空，需要在「权限参数」里手动填写；
- 不同 CLI 版本参数不同，有的版本会直接忽略未知参数，请对照 `claude --help` / `codex --help`；
- 工具级中继模式下「权限参数」不会拼接，改由 `--permission-mode` 与 stream-json / MCP 固定参数控制，实际命令看 Bridge 日志。

**秘书为什么不派活，只自己回答？**

1. 确认秘书的执行命令是 `claude -p`，且「工具级权限中继」已开启（新建秘书默认开启）。中继关闭时 Bridge 不会注入 MCP 配置，秘书就没有 `spawn_agent` / `delegate` 可用。
2. 秘书只在需求足够复杂时拆解。提示里明确写「必须委派」「拆成多个子任务并行处理」，比「帮我看看」更容易触发。
3. 看 Bridge 终端：应出现「模式：工具级权限中继（stream-json）」；MCP 脚本会打印 `已委派：…`。没有任何相关日志，说明模型根本没有发起工具调用。
4. 房间里已有同名成员时秘书会直接复用，不会重复创建；可先用 `list_agents` 确认成员列表。

**子 Agent 创建了但不执行？**

- 子 Agent 统一使用默认命令（当前 `claude -p`），并绑定秘书所在的 Bridge；先确认该 Bridge 在线（子 Agent 的在线状态跟随 Bridge）。
- 子 Run 处于 `pending_approval` 时不会执行，需要先在聊天里处理审批卡片。
- 同一 Agent 的多个子任务会串行排队；`wait_for_team` 会等它们全部结束再返回。
- 单轮超过 6 个委派会直接报错，等这一轮结束后再派。

**如何关闭自动创建子 Agent？**

- 把秘书的权限等级设为「只读」：子 Agent 继承只读，非只读工具会被自动拒绝，秘书也无法写文件。
- 或直接删除秘书。注意 Hub 重启时会自动重建，删除只是一次性的；要长期关闭，请保持秘书为只读，并不要把敏感任务交给它。
- 也可以在提示里明确「不要创建子 Agent，直接回答」，但这只是提示词层面的约束，不如权限等级可靠。

**秘书为什么不提问？**

1. 确认秘书的执行命令是 `claude -p`，且「工具级权限中继」已开启——只有 relay 模式才会注入 `ask_user` 工具。
2. 提示词只在**需求确实模糊**（目标、对象、范围、交付格式、约束缺失）时才要求提问；信息已经足够时秘书会直接执行。
3. 看 Bridge 终端：应出现「等待用户回答：…」；没有相关日志说明模型没有发起 `ask_user` 调用。可以在指令里明确要求「先问我最关键的一个问题」。

**如何跳过澄清、直接执行？**

在消息里一次性写清目标、对象、范围、交付格式与约束，秘书判断信息足够就不会提问。也可以在指令里明确「不需要确认，按以下要求直接执行」。

**回答了但秘书没反应？**

1. 看 Bridge 终端是否有新的输出；回答会通过 MCP 返回给正在等待的 CLI 进程。
2. 确认 Claude / kscc 进程仍在运行、Bridge 显示「已连接」；进程已退出或 Bridge 掉线时，Run 会被标记失败，未决问题也会随 Run 一起过期。
3. 问题超过 9 分钟会自动过期，此时需要重新发消息；对已处理的问题再次回答会返回「该问题已处理」。

**任务为什么被终止了？**

看 Run 的错误信息：超时会是「执行超时（N 分钟），已请求终止」，输出超限会是「输出超过 N KB 上限，已终止」。两项都能在 Agent 上按 1~120 分钟 / 1~10240 KB 调整。

**想让它只读运行？**

把权限等级设为「只读」。注意这依赖 CLI 自己的参数（如 `--sandbox read-only`），Hub 不做额外限制；开启工具级中继时，Hub 还会直接拒绝非只读工具，详见[权限控制](#权限控制)。

**怎么备份 / 清空数据？**

数据在 `data/app.db`（运行时还有 `app.db-wal`、`app.db-shm`），图片原图在 `data/uploads/`。停止 Hub 后整目录备份即可；删除 `data/` 再次启动会重建空库。此操作不可恢复。

**能直接暴露到公网吗？**

不建议。没有登录鉴权，任何能访问端口的人都能指挥你的 Agent 以你的权限执行命令。需要外网访问请用 Tailscale 等私有网络。

---

## 路线图

**尚未实现**：

- 多用户与房间级权限
- 消息与命令的端到端加密
- 图片以外的文件与附件上传（图片消息已支持）
- 运行历史与权限审计导出（工具授权已落库到 `permission_requests`，尚无导出界面）
- 配对码 / 设备令牌（v1 只有 loopback + Tailscale Serve 身份）
- Docker 一键部署

**已实现**（曾列于此，代码已落地）：

- 桌面 / 移动端系统通知与后台推送 —— `server/push.ts`、`android/.../NotificationService.java`
- 跨轮滚动摘要与提醒推送 —— `runSessionSummary` / `agent_sessions.summary`、`schedules`
- 向量混合召回与周报 / 月报 —— `server/memory.ts` 的 RRF 融合、`server/stats.ts` 的 `reports`
- 更多 CLI 预设参数与健康检查 —— `PRESET_ARGS`、`/api/health`、`/api/version`、`claude doctor`

---

## 规划文档

- [产品与技术总览](docs/PRODUCT-OVERVIEW.md) —— 一页看清群栖的全部能力、架构、实现方法与已知限制，适合对外介绍。
- [总助（全局调度秘书）总方案](docs/global-secretary-plan.md) —— 跨房间视野、提案式执行、调度器、主动性引擎与共享记忆的完整设计。
- [移动端适配与桌面 / 手机原生客户端方案](docs/mobile-native-plan.md) —— 手机 Web 适配、PWA、Electron 桌面单包、Capacitor Android 原生壳、设备配对与 SSE 回放协议。
- [Tailscale 身份校验小设计](docs/tailscale-auth-design.md) —— loopback / Serve / 局域网直连的信任链、伪造头测试矩阵与实现清单。

## 免责声明

- 群栖是自托管工具，不提供云服务，可用性取决于你的电脑与网络。
- CLI Agent 的输出由对应模型生成，可能出错，重要操作请人工复核。
- Agent 命令以你的用户权限执行，请只配置你信任的命令。
- 默认无鉴权设计仅适用于可信局域网 / Tailscale，请勿直接映射到公网。
