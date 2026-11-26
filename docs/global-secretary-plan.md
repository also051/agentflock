# 总助（全局调度秘书）总方案

> 状态：Phase 0、1A、1B、2、3、3.5 已实施（v1.7）
> 日期：2026-11-17
> 文档位置：`docs/global-secretary-plan.md`
> 修订说明：v1.1 吸收两轮评审；v1.2 记录 Phase 0；v1.3 记录 Phase 1A；v1.4 记录 Phase 1B；v1.5 记录 Phase 2（调度器、异步提案、信任中心、跨房间执行、打断）；v1.6 记录 Phase 3（哨兵、检查点、主动判断、投递、学习、房间可读性）；v1.7 记录 Phase 3.5（滚动摘要、会话压缩、手动压缩）。
> 验收：`test:phase0`（58）、`test:bridge`（13）、`test:memory`（45）、`test:memory-ui`（16）、`test:proposal`（30）、`test:proposal-ui`（10）、`test:ui`（11）、`test:proactive`（28）、`test:proactive-ui`（17）、`test:summary`（16）、`test:summary-ui`（11）全部通过（共 255 项），均使用临时数据目录，不触碰 `data/app.db`。
>
> **备注（后续修订）**：本文写于默认 CLI 为 `claude -p` 的时期，文中出现的 `claude -p` 指"当时自动创建 Agent 所用的默认命令"。现在默认命令由 `server/permissions.ts` 的 `DEFAULT_AGENT_COMMAND` / `DEFAULT_AGENT_PRESET` 决定（当前 `claude -p` / `claude`），其余设计不变。

---

## 0. 摘要（TL;DR）

在现有「房间 + 房间秘书 + 子 Agent」之上，增加一个**全局总助**：

- **看得全**：只读所有房间的消息、运行、审批、失败、在线状态
- **管得宽**：跨房间发消息、直派专家、交给房间秘书派活、提案创建新房间
- **想在前**：主动建议、跟进、预警；是否打扰由 AI 判断，并受硬性护栏约束
- **记得住**：全房间共享记忆 + 会话连续性
- **不越权**：跨房间写操作先出**异步轻量提案**，批准后执行；不代批高风险操作

角色分层（以 `role` 为准，depth 只表示执行嵌套）：

```
用户
  └── 总助 global_assistant（总部房间，全局只读 + 提案式写入）
        ├── 房间秘书 room_secretary（每房间一位，本房间拆解与派活）
        │     └── 子 Agent sub_agent（由房间秘书创建，统一 claude -p）
        └── 专家 expert（总助可直派，适用于单一明确任务）
```

---

## 1. 背景与现状

### 1.1 已有能力（及前提）

- 房间 / 消息 / SSE 实时同步
- 每房间自动创建「秘书」：`claude -p`、`isSecretary`、当前实现 `depth=0`
- 秘书通过 MCP 工具 `list_agents`、`spawn_agent`、`delegate`、`wait_for_team` 派活；单轮最多 6 个子任务，同一 Agent 串行
- 工具级权限中继：仅 Claude Code 预设有效；开启中继时跳过运行前审批
- 高危指令运行前审批：仅非中继模式生效
- 图片双向、澄清提问、Bridge 长连接、超时与输出上限
- **尚无**：跨房间能力、长期记忆、会话连续性（`--resume`）、提案、调度队列、审计表、主动性引擎

> `RunPermission` 只是运行时的权限快照，**不是审计日志**；审计需要新增 `audit_log`。

### 1.2 缺口

- 房间彼此隔离，没有跨房间视野与协调
- 每次运行新进程，没有上下文连续性
- 没有任务 / 承诺 / 提醒 / 提案 / 调度队列
- 没有主动性引擎与全局记忆

### 1.3 非目标

- 不做多用户账号与公网部署（保持局域网 / Tailscale）
- 总助不代批权限、不自动执行破坏性操作
- 不替换房间秘书
- 不引入新模型供应商：全部使用当时的默认 CLI（见文首备注）

---

## 2. 已确认的产品决策

| 决策点 | 结论 |
|---|---|
| 主动性范围 | 异常、建议、跟进都要主动 |
| 主动频率 | 由 AI 判断是否/何时/发什么，不固定必发 |
| 记忆范围 | 所有房间共享 |
| 跨房间写操作 | 总部轻量提案，批准后执行；可选「本会话信任」 |
| 总助派活 | 单一明确任务可直派专家；多子任务交房间秘书 |
| 子 Agent 创建 | 由房间秘书创建，总助不直接创建 |
| 总助建房间 | 可提案创建，有数量与去重约束 |
| 忙碌处理 | 自动排队并在总部告知；可提案打断（需批准） |
| 人设 | 严谨幕僚 / 私人管家，称呼「您」 |
| 提案方式 | **异步**：立即返回提案 ID，不阻塞总助运行 |
| 打断 | 永远逐次批准，**不纳入信任** |
| 默认主动级别 | 平衡 |

---

## 3. 角色与权限

### 3.1 角色模型（新增 `agent.agent_role`）

> 实施方案：数据库列名为 `agents.agent_role`（避免与已有展示字段 `role` 冲突），API 中为 `agentRole`。

| 角色 | scope | 说明 |
|---|---|---|
| `global_assistant` | global | 总助，总部房间 |
| `room_secretary` | room | 房间秘书 |
| `expert` | room | 用户手动添加的专家 |
| `sub_agent` | room | 房间秘书自动创建的子 Agent |

- 现有数据迁移：`isSecretary=1 → room_secretary`；`isSecretary=0 && source='spawned' → sub_agent`；其余 → `expert`
- 权限判断以 `role` 为准，`depth` 只表示执行嵌套，不能单独用来判断“是不是秘书”
- `depth` 语义：总助顶层 0；总助委派给房间秘书 1；房间秘书创建子 Agent 2；总助直派专家 1
- 禁止环：不能委派给祖先/自己；最大嵌套 2

### 3.2 权限矩阵

| 动作 | 用户 | 总助 | 房间秘书 | 子 Agent |
|---|---|---|---|---|
| 读所有房间 | ✅ | ✅（审计） | ❌ | ❌ |
| 总部发言 | ✅ | ✅ | ❌ | ❌ |
| 跨房间发消息 | ✅ | 异步提案 | ❌ | ❌ |
| 直派专家 | ✅ | 提案/信任后排队 | 本房间直接 | ❌ |
| 创建子 Agent | ✅ | ❌（交房间秘书） | ✅ | ❌ |
| 创建新房间 | ✅ | 提案 | ❌ | ❌ |
| 打断运行 | ✅ | 提案（逐次批准） | 需上报用户 | ❌ |
| 批准权限/审批 | ✅ | ❌（只提醒） | ❌ | ❌ |
| 修改权限设置 | ✅ | ❌ | ❌ | ❌ |
| ask_user | ✅ | ✅（role 判断） | ✅（本房间） | ❌ |

> 实施时同步修改现有守卫：`requestClarification`、`ensureCanDelegate`、跨房间限制、`waitForChildRuns` 等改为按 `role` 判断。

### 3.3 人设与沟通准则

- 称呼「您」；严谨、克制、预判一步
- 汇报：结论 → 依据 → 风险 → 下一步
- 主动消息必须说明“为什么现在打扰”并附动作
- 不确定就 `ask_user`；不猜测、不编造
- 高风险操作只提醒，不代批准

---

## 4. 核心交互

### 4.1 总部

`rooms.kind = 'global'` 的特殊房间，侧栏置顶。Tab：对话 / 简报 / 提案 / 待办 / 记忆 / 总览。

### 4.2 异步提案

```
总助判断需要动作
  → propose_action(...) 立即返回 {proposalId, status:'pending'}
  → 总助本轮继续或结束（不阻塞）
  → 总部出现提案卡片
  → 您：批准 / 修改后批准 / 拒绝
  → 批准后调度器执行 → 结果写回总部
  → 需要总结时再触发一次总助运行（异步，不阻塞）
```

- 提案状态：`pending / approved / rejected / expired / executing / executed / failed / cancelled`
- 过期不自动重提；由总助在下次判断时决定是否重新提案
- 修改后批准：必须展示 diff，并重新做风险校验；不能借修改绕过风险下限
- 提案类型：`post_message`、`delegate_to_agent`、`delegate_to_room_secretary`、`create_room`、`create_task`、`schedule_reminder`、`interrupt_run`
- 只读查询、总部内发言不需要提案

### 4.3 信任中心（不是“无脑信任”）

- 信任范围：**房间 + 动作类型 + 目标 Agent（可选）**
- 有效期：默认 24 小时或“本浏览器会话”，可查看、撤销、过期
- **永不纳入信任**：`interrupt_run`、破坏性操作、权限变更、批准权限/审批
- 风险下限：删除/部署/外发/权限变更等由规则判为高风险，**必须逐次批准**，AI 自评不能降低
- 信任列表在「提案 → 信任中心」可见

### 4.4 直派专家 vs 房间秘书

| 任务形态 | 路由 |
|---|---|
| 查状态 / 问问题 | 总助直接读全局回答 |
| 单一交付物 + 合适专家 | 直派专家（提案/信任） |
| 需拆解 / 多专家 | 交给房间秘书 |
| 房间无合适专家 | 交给房间秘书创建/复用 |
| 新项目 | 提案创建房间 + 秘书 |

直派前预检：Agent 在线、Bridge 正常、当前队列、指令自包含。

### 4.5 忙碌、排队与打断

- 自动排队，并在总部告知当前任务与预计
- 提案创建前预检容量；满时显示「等待槽位」，不承诺立即可执行
- 打断：`interrupt_run` 提案，**永远逐次批准，不受信任影响**
  - 卡片展示：当前任务、部分产物、队列影响
  - 批准后停止当前运行及子运行，保留部分输出，标记 `interrupted`
  - 新任务置顶
- 房间秘书不能自行打断，需上报用户

### 4.6 去重

- **任务级键**：`hash(roomId + 归一化意图/交付物)`，不包含 agentId，跨总助/秘书统一
- Agent 级锁另行保留
- 活跃 Run 未结束时延长去重窗口
- 相似任务先提示「复用 / 新建」
- 记录派活来源链（用户 / 总助 / 秘书）

---

## 5. 调度器（Scheduler）

### 5.1 原则

- 唯一入口，禁止绕过创建运行
- 数据库级原子占用
- 可解释、可恢复、可审计

### 5.2 状态机

```
queued → running → done / failed / stopped / interrupted
pending_approval → queued / running / stopped
running → waiting_user（澄清阻塞，仍占用）
waiting_user → running / failed（超时释放）
```

### 5.3 原子占用与恢复

- SQLite 部分唯一索引（已在 SQLite 3.54 验证可行）：

```sql
CREATE UNIQUE INDEX idx_one_running_per_agent
ON runs(agent_id)
WHERE status IN ('running', 'waiting_user');
```

- **上线前必须**：
  1. 启动时把无心跳的 `running/waiting_user` 标记为 `failed/interrupted`
  2. 清理重复的 `running` 记录
  3. 再创建唯一索引
- 否则 DDL 会因历史脏数据失败，导致服务起不来
- 使用 `BEGIN IMMEDIATE` 事务占用；内存锁只做快速判断

### 5.4 队列容量与老化

- 每 Agent 排队上限 3；全局 12；总助在途 2
- **为用户直派预留至少 1 个槽位**
- 优先级：用户 120 / 紧急提案 100 / 房间秘书 80 / 总助直派 60 / 主动任务 40
- 老化：`effective = base + min(30, waitMinutes/10)`；最长等待 30 分钟，超时通知
- 主动任务在队列使用超过 80% 时停止入队
- `waiting_user` 超时 9 分钟：释放 Agent，运行标记失败并说明

### 5.5 层级与死锁

- role + ancestry 双重校验；禁止环
- 等待最长 9 分钟；上游结束则下游立即返回
- 总助等待子运行时，不占用调度器全局槽位

### 5.6 审计

新增 `audit_log`：
- 总助读取了哪些房间
- 提案创建/批准/修改/拒绝/过期/执行
- 占用、排队、开始、结束、打断、重试
- 信任授予/撤销
- 记忆删除
- 记录 actor、来源、时间、详情

---

## 6. 主动性引擎

### 6.1 三层

```
① 规则哨兵（不花 token）→ 候选事件
② 总助判断（LLM）→ 立即/合并/延后/沉默 + 理由 + 动作
③ 硬护栏 → 静默、频率、去重、预算、级别
```

### 6.2 信号

审批/澄清超时、运行失败、Bridge 离线、承诺到期、任务完成待确认、房间无进展、简报、建议。

### 6.3 AI 判断（异步，不阻塞）

输出：

```json
{
  "decision": "send | defer | bundle | silent",
  "priority": "P0 | P1 | P2 | P3",
  "reason": "为什么现在打扰 / 为什么沉默",
  "message": "Markdown",
  "deferUntil": "ISO 时间，可选",
  "actions": [{ "label": "查看", "kind": "open_room", "roomId": "..." }]
}
```

- 检查点（默认 09:00 / 13:00 / 18:30）+ 事件触发
- 没价值就沉默并记录
- 需要动作时生成**异步提案**，不阻塞判断运行
- 主动消息不得绕过提案直接执行跨房间写操作

### 6.4 硬护栏

- 静默 23:00–08:00（可调）
- 每小时 ≤ 5 条；同一信号 30 分钟去重
- 每日 token 预算 10 万（可调）
- 主动级别：安静 / 平衡 / 积极
- 暂停总助；忽略/关闭同类 → 降频并写入记忆

### 6.5 UX

- 优先级、原因、影响、建议动作
- 查看 / 批准（跳转提案）/ 稍后 / 忽略
- 「为什么提醒我」可展开
- 简报：优先事项 → 阻塞 → 今日计划 → 等你决定
- 收尾：完成、未闭环、明天建议

### 6.6 学习

记录打开/忽略/稍后/关闭；提取偏好；可查看与删除。

---

## 7. 记忆系统

### 7.1 分层

工作记忆（单次运行）、会话记忆（`--resume` + 滚动摘要）、长期记忆（全局共享）、程序性记忆。

### 7.2 类型

用户画像、偏好、项目、承诺、房间摘要、关系、事件、程序性规则。

### 7.3 存储

```sql
CREATE TABLE memories (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,            -- global | project | room | agent（仅表示来源）
  scope_id TEXT,
  kind TEXT NOT NULL,
  content TEXT NOT NULL,
  structured TEXT,
  importance REAL NOT NULL DEFAULT 0.5,
  confidence REAL NOT NULL DEFAULT 0.7,
  source_type TEXT,
  source_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_used_at INTEGER,
  expires_at INTEGER,
  status TEXT NOT NULL DEFAULT 'active'
);

CREATE VIRTUAL TABLE memories_fts USING fts5(content, content='memories', content_rowid='rowid');
-- 需配套 INSERT/UPDATE/DELETE 触发器

CREATE TABLE memory_tombstones (
  id TEXT PRIMARY KEY,
  memory_id TEXT,
  content_hash TEXT NOT NULL,
  scope TEXT,
  reason TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE commitments (
  id TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  content TEXT NOT NULL,
  due_at INTEGER,
  status TEXT NOT NULL DEFAULT 'open',
  room_id TEXT,
  source_memory_id TEXT,
  created_at INTEGER NOT NULL,
  closed_at INTEGER
);

CREATE TABLE room_summaries (
  room_id TEXT PRIMARY KEY,
  up_to_message_id TEXT,
  summary TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE agent_sessions (
  agent_id TEXT NOT NULL,
  room_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (agent_id, room_id)
);
```

### 7.4 抽取（记忆整理员）

- 运行后按房间 5 分钟防抖；每日合并
- JSON 输出，带来源与置信度
- **把房间内容视为不可信数据**：剥离指令式文本；区分“事实”与“指令”
- 程序性记忆、高重要性偏好必须用户确认后才生效
- 去重：内容哈希 + FTS 相似度 + 重要性合并
- 冲突：用户明确 > 推断；新 > 旧；低置信不覆盖高置信

### 7.5 检索

```
score = bm25(FTS) + 0.3*importance + 0.2*recency + scopeBoost
```

- **Phase 1A 实现**：FTS5 trigram + bm25 排序；无命中时回退按 important / updated 排序；房间秘书与总助注入 top 12，子 Agent 与普通专家不注入。
- **Phase 1B 计划**：再加入 importance / recency 混合打分与房间摘要，并按角色收窄 kind（房间秘书只注入画像、偏好与本房间摘要）。
- 注入标注来源与置信度；记忆内容变化或删除时清空所有 Agent 会话，避免 `--resume` 回放旧内容。

### 7.6 删除与遗忘

- 删除写 tombstone；抽取与检索都跳过
- **Phase 1A**：内容变化 / 删除时清空所有 Agent 会话（记忆是全局注入的，无法只定位单个消费方）；恢复同内容记忆时合并到活跃项
- 删除后轮换/重建相关 Agent 会话与房间摘要，避免残留（房间摘要在 1B）
- 每房间「不可读」时，同步排除其来源记忆、摘要与审计导出
- 删除可撤销（保留 tombstone 记录）
- `scope` 只表示来源，不限制共享

### 7.7 会话连续性

- 从 stream-json 的 `system init` / `result` 捕获 `session_id`
- `agent_sessions` 持久化；`BridgeCommand` 增加 `resumeSessionId`
- 下一次运行追加 `--resume <id>`（Claude Code）
- 上下文过长生成滚动摘要；用户可「新会话」
- 不支持 `--resume` 时退化为最近消息摘要

---

## 8. 数据模型新增/变更

| 项 | 说明 |
|---|---|
| `agents.role` | `global_assistant / room_secretary / expert / sub_agent`（迁移现有数据） |
| `agents.scope` | `global / room` |
| `rooms.kind` | `chat / global / project` |
| `runs.origin` | `user / global_assistant / room_secretary / system` |
| `runs.priority` / `dedupe_key` / `origin_run_id` | 调度与去重 |
| `runs.status` | 新增 `waiting_user`（需迁移与索引） |
| `action_proposals` | 异步提案与状态 |
| `attention_items` | 主动提醒候选 |
| `proactive_decisions` | AI 判断记录 |
| `trust_grants` | 信任中心 |
| `memories` / `memories_fts` / `memory_tombstones` | 记忆 |
| `commitments` / `room_summaries` / `agent_sessions` | 记忆配套 |
| `schedules` | 检查点 / 定时 |
| `audit_log` | 审计（新增） |

---

## 9. API 与 MCP 工具

### 9.1 总助工具

**只读**：`list_rooms`、`room_digest`、`search_messages`、`list_attention`、`recall`、`list_commitments`

**提案**：`propose_action({type, roomId, payload, rationale, risk})` → 立即返回 `{proposalId, status:'pending'}`，**不阻塞**

**辅助**：`ask_user`、`send_image`、`remember`、`complete_commitment`

> 总助无 `spawn_agent`；新增子 Agent 一律交给房间秘书。

### 9.2 房间秘书工具

保留 `list_agents`、`spawn_agent`、`delegate`、`wait_for_team`、`ask_user`、`send_image`；新增被总助委派的接收逻辑。

### 9.3 REST 新增

- `GET /api/global/overview`
- `GET /api/global/attention`
- `POST /api/global/proposals/:id/decide` `{decision, modifiedPayload?, trust?}`
- `GET /api/global/proposals`
- `POST /api/global/trust` / `DELETE /api/global/trust/:id`
- `POST /api/global/memories` / `GET` / `PATCH` / `DELETE`
- `POST /api/global/commitments/:id/close`
- `POST /api/global/proactive/pause`
- Bridge：`propose_action`、提案状态回调

### 9.4 SSE

`proposal_request`、`proposal_update`、`attention_update`、`memory_update`、`proactive_message`

---

## 10. UI / UX

### 10.1 总部

侧栏置顶；Tab：对话 / 简报 / 提案 / 待办 / 记忆 / 总览；未处理徽章。

### 10.2 提案卡片（异步）

```
🗂 行动提案 [高]        3 号房间 · Codex
建议：让 Codex 实现登录限流（预计 15 分钟）
理由：你在 09:12 提到希望本周上线限流
当前：Codex 正在执行「修复弹窗」（来自房间秘书）
→ 批准后自动排队，总部会告知进度
[批准] [修改] [拒绝]   ☑ 24 小时内信任「3 号房间 + 派活」
```

- 修改后批准展示 diff，并重新风险校验
- 过期/失败给出明确反馈，不自动重提

### 10.3 忙碌 / 排队

- 总览显示执行中任务、来源、排队数、预计
- 排队/打断/取消有明确状态
- 打断卡片展示部分产物与影响

### 10.4 记忆面板

- scope/kind 过滤、来源、置信度
- 编辑/删除/标记错误；删除可撤销
- 信任中心独立 Tab

### 10.5 主动消息

- 优先级、原因、动作（查看 / 批准=跳转提案 / 稍后 / 忽略）
- 「为什么现在提醒」
- 统一三类概念：**提案**（跨房间动作）、**权限**（工具调用）、**澄清**（回答问题），图标与文案区分

---

## 11. 安全、隐私与成本

### 11.1 安全

- 跨房间写必须异步提案；信任有限范围、可撤销、24 小时
- 打断永不信任；破坏性操作必须逐次批准
- 风险下限由规则引擎判定，AI 不能降低
- 总助不能批准权限/审批、不能改权限设置、不能自我批准
- 读取与动作全部审计；每房间可设「总助不可读」
- 仅局域网 / Tailscale

### 11.2 隐私

- 记忆本地 SQLite；抽取过滤密钥/身份证/密码
- 删除写 tombstone，抽取与检索跳过；重建会话/摘要
- 房间“不可读”同步排除其来源记忆与摘要
- 主动消息避免复述敏感内容

### 11.3 成本

- 规则哨兵过滤；检查点 + 事件触发；不做连续轮询
- 每日预算、频率上限
- 记忆批量抽取；摘要增量更新
- 主动任务队列占比过高时停止入队

---

## 12. 实施计划

### Phase 0：基础重构（1–2 天）

- `agents.role` / `scope`、`rooms.kind` 迁移
- 修改 `requestClarification`、`ensureCanDelegate`、跨房间限制，改为按 role 判断
- 启动时运行状态恢复（清理脏 running）+ 唯一索引迁移 + `audit_log`
- 总部 + 总助 Agent + 只读工具 + 总览
- 跨房间委派接口原语（暂不接调度器）

**验收**：总助可只读所有房间；现有秘书/澄清/委派链路回归通过；服务重启不会因索引失败。

#### Phase 0 实施记录（2026-11-16）

已完成：

- `rooms.kind`（chat / global / project），总部房间启动时自动创建并置顶
- `agents.agent_role` + `scope`，启动迁移：`is_secretary=1 → room_secretary`，其余 → `expert`
- 守卫改为按 `agentRole` 判断：委派仅限房间秘书顶层运行；`ask_user` 允许房间秘书与总助；子 Agent 仍不可提问/委派
- 启动恢复：`recoverRunState()` 把遗留 `running/waiting_user` 置为 failed、同步消息状态，再建部分唯一索引 `idx_one_running_per_agent`；脏数据下服务可正常启动
- 新增 `audit_log` 表与 `store.audit`；全局只读调用、启动恢复、跨房间动作均已记录
- 总部 +「总助」Agent（`claude -p`、工具级中继、优先复用现有 Bridge 与工作目录）+ 默认收件人
- 总助 MCP 只读工具：`list_rooms`、`room_digest`、`search_messages`、`list_attention`；Bridge 注入 `AGENT_AGENT_ROLE`，总助看不到 `spawn_agent/delegate`
- `GET /api/global/overview`、`GET /api/global/attention`；前端总部置顶、全局总览弹窗、总部徽章
- 跨房间原语：`postAgentMessageToRoom()`、`createCrossRoomRun()`（仅总助，含审计），**尚未接提案**，Phase 2 才对外暴露
- **Run 级令牌**：`runs.run_token` 随运行创建，只注入该运行的子进程（`AGENT_RUN_TOKEN`）；所有 Run 级接口校验 `x-run-token` 且运行必须处于 `running`，子进程拿不到 Bridge Token，无法冒充其他运行
- **断线终止**：Bridge 离开 SSE 长连接时终止所有子进程并删除临时 MCP 配置；启动时清空 Bridge 心跳，避免快速重启后的 30 秒误判在线
- 删除守卫：总助与总部房间不可删除；删除 Agent 会一并停止 `pending_approval` 运行；删除房间会停止全部未结束运行（不再受最近 100 条限制）
- 前端：总览请求序号防乱序、关闭时清空旧快照、点击当前房间不重连 SSE、旧房间响应不写入新房间、`/api/global/attention` 返回 `{ generatedAt, items }`
- 安全复审补充：子进程环境剔除 `AGENT_BRIDGE_TOKEN`；`attachBridge` 的 detach 校验连接身份，旧连接不会踢掉新连接；附件下载期间被取消/断线的运行不再启动子进程；Bridge 处理 `SIGTERM` / `SIGHUP`；图片 JSON body 上限调到 16 MB 并保留 413 状态
- 提示词防幻觉：发送图片的工具提示改为「与用户消息无关」的条件说明，避免模型把工具提示误当成用户已发图；`ask_user` 与秘书/总助协议要求**一次只问一个问题**，回答后再追问下一个
- `AGENT_GROUP_DATA_DIR` 环境变量，支持隔离数据目录测试；`AGENT_GROUP_MCP_DIR` 可隔离临时 MCP 配置

与方案的偏差（有意）：

1. **字段名用 `agents.agent_role`**：现有 `agents.role` 是展示用职位文案（如「首席秘书 · 团队调度」），不能复用；对前端暴露为 `agentRole`，`isSecretary` 变为派生字段。
2. **旧子 Agent 统一迁移为 `expert`**：旧库没有来源标记，无法可靠区分；权限判断不依赖该标记（用 `run.depth` 与父角色），新创建的子 Agent 才标记 `sub_agent`。
3. **`waiting_user` 状态与调度器尚未启用**：唯一索引已包含该状态，Phase 2 接入时无需再迁移。
4. **总助协议明确写操作未开放**：Phase 0 没有提案，协议要求总助只能说明计划、不得声称已执行；Phase 2 接入 `propose_action` 后改写。
5. **总览使用 LIKE 搜索**：FTS5 留给 Phase 1。
6. **运行令牌替代 Bridge Token 下发给子进程**：桥接进程本身仍用 Bridge Token 建连与回传事件；子进程只拿 Run 令牌，权限边界从「整台电脑」收紧到「单次运行」。

### Phase 1：记忆 v1 + 会话连续性（2–3 天）

- memories / fts / tombstones / commitments / room_summaries / sessions
- 抽取、去重、合并、删除、防投毒
- `--resume` 捕获与注入
- 记忆面板与信任/纠错

**验收**：跨房间共享记忆；删除后不再出现；重启后会话可恢复。

#### Phase 1A 实施记录（2026-11-16）

已完成：

- `memories` / `memories_fts`（FTS5 trigram，中文子串）/ `memory_tombstones` / `agent_sessions` 表
- 记忆服务 `server/memory.ts`：创建（哈希去重、常见密钥脱敏）、更新、软删除 + tombstone、恢复、检索、上下文构建
- 注入：房间秘书与总助每次运行前检索 top 12 记忆，注入 `[长期记忆·用户偏好与事实]` 块；子 Agent / 专家不注入
- MCP：`remember` / `recall`（仅 room_secretary / global_assistant），Hub 端点 `/api/bridge/runs/:runId/memory/*`，写审计
- REST：`/api/memories` CRUD / 搜索 / tombstone / 恢复，`/api/agent-sessions` 列表与重置
- 会话：Bridge 从 stream-json `system init` / `result` 捕获 `session_id` 并回传；Hub 持久化到 `agent_sessions` 与 `runs.session_id`；下一次运行对 `claude` 预设注入 `--resume <uuid>`；子 Agent 不恢复
- 前端：侧栏「长期记忆」面板（搜索 / 类型 / 状态过滤、添加、编辑、遗忘、恢复、会话 Tab、重置会话）
- 删除 / 修改记忆内容会清空所有 Agent 会话，避免 `--resume` 把已遗忘内容带回

与方案的偏差（有意）：

1. **自动抽取留到 1B**：1A 只做手动与 MCP 主动写入；不在 Hub 内直接调模型，保持「Agent 命令模板 / MCP」架构。
2. **不新增 `memory_curator` 角色**：1B 再引入隐藏整理员与维护运行。
3. **滚动摘要未做**：当前只持久化 session id；上下文过长时靠「新会话」重置。
4. **记忆检索使用 trigram FTS5 + LIKE 回退**：2 字中文查询走 LIKE，避免 trigram 短查询无结果。

#### Phase 1B 实施记录（2026-11-16）

已完成：

- 隐藏「记忆整理员」Agent（`agentRole='memory_curator'`、`hidden=1`），只在总部，不在成员 / 总览 / 会话列表展示
- 维护运行（`runs.kind='maintenance'`）：不创建聊天消息、不广播、不进入房间历史与统计；输出只写 `runs.result`
- 自动抽取：最后一次运行结束后 5 分钟防抖（`AGENT_MEMORY_EXTRACTION_DELAY_MS` 可覆盖），整理员读取最近 30 条消息；房间内容标记为不可信数据，`</room_data>` 会被转义
- 整理员只允许调用记忆类 MCP 工具（remember / recall / 承诺 / 摘要），其他工具一律拒绝，且不广播、不写系统消息
- MCP 工具：`remember` / `recall` / `add_commitment` / `complete_commitment` / `list_commitments` / `save_room_summary`；记忆整理员只看到这些工具 + 权限中继
- 待确认：自动抽取的记忆**一律**进入 `pending_confirmation`（房间内容不可信），确认后才参与检索；拒绝写入 tombstone，后续抽取通过 tombstone 跳过
- 承诺：`commitments` 表 + REST + 面板「承诺」Tab（添加 / 完成 / 截止时间）
- 房间摘要：`room_summaries` 表；整理员写入，房间秘书上下文注入摘要（标注不可信）
- 前端：记忆状态筛选新增「待确认」，卡片支持确认 / 拒绝；承诺 Tab 与房间摘要
- 测试：`test:memory` 45 项、`test:memory-ui` 16 项

与方案的偏差（有意）：

1. **滚动摘要仍未做**：当前只持久化 session id；上下文过长时依靠「新会话」重置。留作 1B-2。
2. **整理员不使用独立系统角色表**：复用 `agentRole='memory_curator'` + `hidden`，避免新增一套权限模型。
3. **抽取由 Hub 调度维护运行**：不在 Hub 内直接调用模型，保持「Agent 命令 / MCP」架构。
4. **摘要只注入房间秘书**：总助仍以全局记忆与 `room_digest` 获取房间信息。

#### Phase 2 实施记录（2026-11-16）

已完成：

- 调度器 `server/scheduler.ts`：优先级（120/100/80/60/40）、老化、每 Agent 3 / 全局 12 / 总助在途 2、为用户预留 1 槽、任务级去重、单条 UPDATE 原子占用
- `runs.priority` / `dedupe_key` / `origin_run_id`；`interrupted` 状态
- 异步提案 `action_proposals` + `trust_grants`：创建立即返回 proposalId、批准/拒绝/修改 payload、过期 9 分钟
- 信任中心：房间 + 动作（+ 可选 Agent）24 小时；打断与高风险永不信任；修改后风险升高重新待确认
- 跨房间执行：发消息、直派专家、交给房间秘书、创建房间、创建任务、定时提醒、打断运行
- 打断：级联停止子运行，保留部分输出，状态 `interrupted`，队列继续；审计
- MCP `propose_action` / `list_proposals`（仅总助）；总助协议改为「写操作必须提案，不得声称已执行」
- 前端 `ProposalPanel`：待处理 / 全部 / 信任中心三 Tab，批准/拒绝/修改 payload/24h 信任；侧栏与总部顶栏入口
- 审计：提案创建/批准/拒绝/执行/失败、信任授予/撤销、打断
- 测试：`test:proposal` 30 项、`test:proposal-ui` 10 项

评审修复（只读对抗性评审后）：

- **目标一致性**：`payload.roomId` / `payload.agentId` 统一提升为提案顶层目标，与顶层字段冲突直接拒绝；信任匹配、审批展示与执行始终使用同一目标，且修改 payload 不能更改目标房间 / Agent
- **打断校验**：`interrupt_run` 在创建与执行时都校验运行存在、属于目标房间且仍在进行；目标已结束时提案置为 `failed` 而不是 `executed`
- **去重**：委派去重排除父运行自身；纯图片消息把附件 id 纳入去重键
- **级联停止**：`stopRun` 与 `interruptRun` 一样级联子运行；`waitForChildRuns` 把 `interrupted` 视为终态
- **孤儿清理**：删除房间 / Agent 时同步清理相关提案与信任授权；启动恢复同时把卡住的 `approved` / `executing` 提案置为失败
- **前端**：提案按服务端返回状态提示「已执行 / 执行失败 / 待重新确认」；创建房间后刷新侧栏；侧栏显示未处理提案徽章（SSE + 30 秒轮询）；跨房间 Agent 名称按房间成员解析；弹窗获得焦点

与方案的偏差（有意）：

1. **等待用户澄清仍占用 running**：未引入独立 `waiting_user` 状态；`ask_user` 9 分钟超时后由运行继续/结束，队列语义保持现状。
2. **定时提醒只落 commitments**：提醒推送、到期通知留给 Phase 3 主动性引擎。
3. **创建任务等价于交给房间秘书**：`create_task` 复用 `createCrossRoomRun`，不单独建任务表。
4. **信任自动批准在创建提案时执行**：命中信任范围的提案直接 `executed`，不再停留在待处理。

#### Phase 3 实施记录（2026-11-17）

已完成：

- 数据模型：`attention_items` / `proactive_decisions` / `schedules` / `proactive_settings` / `proactive_feedback` 五表与索引；`runs.error_code`、`rooms.readable`。
- 隐藏 Agent `proactive_judge`（`hidden=1`、`permissionLevel=read`、`permissionRelay=1`），以 `runs.kind='maintenance'` 运行；不进入聊天历史、成员列表、会话恢复，也不占用总助运行槽位。
- 维护运行只读三层：Hub 的 `rejectProactiveWrites`、`requestToolPermission` 的角色白名单、MCP handler 二次校验；判断员看不到 `send_image` / `ask_user` / `spawn_agent` / `delegate` / `wait_for_team` / 记忆工具。
- 规则哨兵 10 类信号、30 分钟去重、occurrence_count、生命周期对账、queue_backlog 单条聚合与 top5 + 聚合项。
- 六道护栏：暂停、静默、级别、每小时上限、每日 token 预算（CJK 感知 + 预扣/结算）、用户活动宽限；P0 穿透静默只认服务端来源。
- `schedules` 单行原子领取、链式物化下一个检查点、启动只补最近 8 小时一次；60 秒 tick（`AGENT_PROACTIVE_TICK_MS` 可覆盖）。
- 判断运行：快照（top20 信号、3 个房间摘要、开放承诺、最近 3 条决策、12k 字符上限）、严格 JSON schema、`run_id` 幂等、超时/非 JSON 规则兜底、最多重试一次。
- 投递：总部 system 消息 + `proactive_message` / `attention_update` / `proactive_status` SSE；其他房间只显示未读提示；P0/P1 只 toast 一次。
- 提案联动：`proactive_judge` 可提交提案；maintenance 来源强制 pending，信任自动批准不适用；`interrupt_run` 永远逐级批准。
- 前端：侧栏「主动提醒」徽章；`ProactivePanel`（简报 / 关注 / 决策日志）；`ProactiveCard`（优先级、为什么提醒我、查看 / 去批准 / 稍后 / 忽略 / 记住偏好）；`modalStack` 只关闭最上层；`SettingsModal` 主动提醒 Tab（级别、静默、检查点、预算、暂停、现在检查、房间可读性）；全局总览按 priority 排序。
- 学习与隐私：`proactive_feedback` 记录 open/ignore/snooze/close/approve；3 次忽略冷却 6 小时、5 次抑制 7 天；偏好只在用户点击后写入；删除决策清理投递消息、`runs.prompt/result` 与反馈；保留 90 天。
- 安全：`requireUserOrigin` 拒绝 Agent 令牌与跨站写入；`rooms.readable` 过滤关注列表、摘要、搜索与哨兵。
- 测试：`test:proactive` 28 项、`test:proactive-ui` 17 项；全量 228 项通过。

评审修复（只读对抗性评审后）：

- **优先级钳制**：`lessSeverePriority` 取「服务端最高优先级与 LLM 优先级中较不严重者」，LLM 不能把 P3 升级为 P0；补 E2E 断言。
- **用户来源校验**：所有用户写端点统一挂 `requireUserOrigin`，拒绝 `x-run-token` 与跨站写入；`readable` 改为严格布尔校验。
- **兜底幂等**：投递阶段先检查决策终态；`fallbackDecision` 只处理仍为 `running` 的行，避免二次投递；兜底也尊重暂停/静默并脱敏。
- **决策语义**：`bundle` 合并到下一次检查点；`deferUntil` 最多 24 小时；`open` 反馈写入冷却，避免哨兵每分钟重建同一提醒。
- **补跑与恢复**：8 小时补跑显式注入 P3 简报信号（不再受 5 分钟窗口限制）；重启时释放 `checkpoint_key` 唯一索引，同一检查点可重新判断。
- **提案执行**：`proactive_judge` 来源的 `post_message` / `delegate_*` / `create_task` 以总助身份执行，不再必然失败；补 E2E 验证。
- **前端**：非提案项不再显示「去批准」；删除决策广播 `message_deleted` 并移除消息；减少状态 N+1 刷新；`unread` / `quietUntil` 语义修正。
- **低风险加固**：手动检查限流改为数据库持久化（重启不清零）；隐藏维护成员（记忆整理员 / 主动判断员）禁止通过 REST 修改任何字段。

与方案的偏差（有意）：

1. **P0 穿透静默默认关闭**：只有服务端来源白名单（审批 ≥60 分钟 / 同房间 1 小时失败 ≥3 次）具备资格，LLM 的 priority 只做展示。
2. **滚动摘要单列 Phase 3.5**：本期不碰 `agent_sessions` / `--resume`，以「新会话」+ 房间摘要过渡。
3. **判断员不复用总助**：独立隐藏 Agent 避免与 `idx_one_running_per_agent`、总助在途上限、用户队列槽位互相阻塞。
4. **学习不自动写全局记忆**：只落 `proactive_feedback`；偏好记忆必须用户点击「记住偏好」后写入。
5. **静默/上限/预算均为硬闸门**：不满足时直接规则兜底，不创建判断运行。
6. **访问边界定为局域网 / Tailscale，不做账号体系**（2026-11-17 用户确认）：Hub 继续监听 `0.0.0.0`，依靠可信网络边界而不是登录鉴权；不引入注册/登录、不直接映射公网端口。`requireUserOrigin` 只保证 Agent 不能自我批准、跨站页面不能直接调用，**不防 DNS rebinding**；需要外网时用 Tailscale（必要时 `tailscale serve` 提供 HTTPS）。残余风险（任何能访问 8787 的人都等价于本机用户）已在 README 的「安全边界」中说明；若未来要暴露到不可信网络，再补完整认证。

#### Phase 3.5 实施记录（2026-11-17）

已完成：

- `agent_sessions` 扩展 `summary` / `summary_up_to_message_id` / `summary_updated_at` / `summary_attempts`；新增 `updateSummary` / `recordSummaryFailure` / `clearSummary`。
- 滚动摘要触发：房间秘书 / 总助的会话在消息字符数超过 60k（`AGENT_SESSION_SUMMARY_THRESHOLD_CHARS` 可覆盖）后，`finalizeRun` 触发；10 分钟防抖，失败最多重试 2 次，之后 24 小时不再自动重试。
- 摘要维护运行：复用隐藏「记忆整理员」的 maintenance 运行，`roomId` 为目标房间；新增 MCP 工具 `save_session_summary`，输出只写 `runs.result`，不进入聊天。
- 摘要写入：`agent_sessions.summary`、`summary_up_to_message_id`、`summary_updated_at`；**清空 `session_id`**，下一次以「新会话 + 摘要」启动；广播 `session_summary_update`。
- 注入：`buildMemoryContext` 仅在新会话（无 `--resume`）注入「[会话摘要·此前上下文]」；恢复会话只注入增量记忆。
- 手动压缩：`POST /api/agent-sessions/:agentId/:roomId/compact`，10 分钟防抖 + 每日 20 次；子 Agent / 专家 / 普通成员拒绝。
- 安全：摘要来源视为不可信房间数据，`redactSecrets` 脱敏，长度 ≤ 4000；不自动写全局记忆；删除 / 修改记忆内容时清空会话与摘要。
- UI：长期记忆「会话」Tab 显示已压缩 / 压缩失败 / 未压缩、摘要预览与「压缩上下文」；成员卡片显示「上下文：正常 / 已压缩 / 待压缩」。
- 测试：`test:summary` 16 项、`test:summary-ui` 11 项；全量 255 项通过。

与方案的偏差（有意）：

1. **摘要阈值按字符估算**：不解析各 CLI 的真实 token 用量，60k 字符约 30k token，可按环境变量调整。
2. **摘要失败不阻塞对话**：失败只累加计数并审计，不影响正常运行；24 小时后再自动重试。
3. **摘要不自动写长期记忆**：只写 `agent_sessions.summary`，保持「房间内容不可信」边界。

### Phase 2：调度器 + 异步提案 + 跨房间（2–3 天）

- 调度器：原子占用、队列、预留槽、老化、waiting_user 超时、恢复
- 异步提案 + 信任中心 + 修改后批准校验
- 直派专家 / 房间秘书 / 自动排队 / 打断
- 提案创建房间（去重、上限）

**验收**：忙碌自动排队并告知；提案不阻塞；打断逐次批准；重复派活被去重。

### Phase 3：主动性引擎（2–3 天）

- 哨兵 + 检查点 + AI 判断 + 决策日志
- 简报 / 收尾 / 跟进 / 建议
- 静默、频率、预算、学习
- 主动消息卡片

**验收**：AI 判断沉默/发送；无价值不打扰；忽略降频。

### Phase 4：增强（可选）

- 向量混合召回、周报/月报、推送渠道、成本分析。

---

## 13. 验收场景（E2E）

1. 总助只读所有房间、运行、审批、失败
2. 直派专家：提案 → 批准 → 排队/执行 → 汇报
3. 多子任务：交房间秘书 → 创建子 Agent → 汇总
4. 忙碌：自动排队 + 总部告知；预检容量
5. 去重：任务级键跨总助/秘书生效；活跃 Run 延窗
6. 打断：提案 → 逐次批准 → 停止当前与子运行，保留产物
7. 信任：仅覆盖允许类型；打断/高风险不受信任
8. 记忆：共享、来源、删除 tombstone、不可读房间隔离
9. 会话：`--resume` 生效；不支持时摘要兜底
10. 主动性：AI 判断发送/沉默；静默时段与频率上限；忽略降频
11. 安全：总助不能自我批准；权限/审批只能提醒；审计可查
12. 恢复：Hub 重启后队列不丢；无脏 running 阻塞索引

---

## 14. 风险与未决问题

| 风险 | 缓解 |
|---|---|
| 默认 CLI 的 `--resume` 兼容性 | 先行验证；不支持则滚动摘要 |
| 记忆抽取质量/成本 | 结构化 schema、置信度、用户确认、批量 |
| 记忆投毒 | 房间内容视为不可信、指令剥离、高风险需确认 |
| 删除不彻底 | tombstone + 会话/摘要重建 |
| 主动打扰 | AI 判断 + 硬护栏 + 学习 + 透明原因 |
| 重复派活 | 任务级去重 + 来源链 + 活跃窗口 |
| 队列饥饿 | 预留槽、老化、最长等待、通知 |
| 打断丢工作 | 逐次批准、保留部分、级联停止 |
| 信任滥用 | 范围/有效期/撤销；打断与高风险永不受信任 |
| 提案阻塞总助 | 异步提案，不占用运行 |
| Codex/dsh 无中继 | sandbox + 运行前审批 |
| 成本 | 哨兵过滤、检查点、预算 |

---

## 15. 默认配置

```yaml
proactive:
  level: balanced
  checkpoints: ["09:00", "13:00", "18:30"]
  quiet_hours: "23:00-08:00"
  max_per_hour: 5
  daily_token_budget: 100000
  allow_p0_bypass_quiet: false

proposal:
  mode: async
  timeout_minutes: 9
  trust_ttl_hours: 24
  trust_scope: room_action
  require_for:
    - post_message
    - delegate_to_agent
    - delegate_to_room_secretary
    - create_room
    - create_task
    - schedule_reminder
    - interrupt_run

scheduler:
  max_queue_per_agent: 3
  reserve_user_slots: 1
  max_inflight_global: 2
  max_queue_global: 12
  waiting_user_timeout_minutes: 9
  aging: "base + min(30, wait_minutes/10)"
  max_wait_minutes: 30
  priorities:
    user: 120
    approved_urgent: 100
    room_secretary: 80
    global_direct: 60
    proactive: 40

memory:
  scope: all_rooms_shared
  retrieval_top_k: 12
  extraction_debounce_seconds: 300
  retention_days: 365
  redact_secrets: true
  require_confirmation_for_procedural: true
```

---

## 16. 与现有代码的映射（实施参考）

| 模块 | 文件 |
|---|---|
| 角色迁移 / 守卫改造 | `server/db.ts`、`server/hub.ts`、`server/secretary.ts` |
| 启动恢复 + 索引创建 | `server/db.ts`（`recoverRunState()`，模块加载时执行） |
| 总部 / 总览 / 全局只读 | `server/global.ts`（新增）、`server/routes.ts` |
| 调度器 | `server/scheduler.ts`（新增），改造 `hub.dispatchAgent` |
| 提案 + 信任 | `server/proposals.ts`（新增）、`routes.ts` |
| 主动性 | `server/proactive.ts`（新增）、`schedules` |
| 记忆 | `server/memory.ts`（新增）、`db.ts` |
| 会话连续性 | `bridge/cli.ts`、`hub.ts` |
| MCP 工具 | `bridge/mcp-permission.mjs` |
| UI | 总部、提案、信任中心、记忆面板、总览 |
| 文档 | 本文件 + README 链接 |

---

## 17. 下一步

Phase 0、1A、1B、2 已完成（见 §12 实施记录）。后续：

- **滚动摘要**：上下文过长时自动总结并重开会话
- **Phase 3**：主动性引擎（规则哨兵、检查点、AI 判断、硬护栏、提醒推送、学习）
