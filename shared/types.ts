// ============================================================
// Agent 群 · 共享类型契约（前后端唯一事实来源）
// 定位：手机/电脑与 Codex、Claude Code、kscc、DeepSeek Harness 等
// CLI Agent 通过 Bridge 接入同一个群聊，远程指挥与协作。
// ============================================================

export type Id = string;

// ---------------- 房间（群聊） ----------------
/** chat = 普通群聊；global = 总部（总助所在，全局只读）；project = 项目房间（预留） */
export type RoomKind = 'chat' | 'global' | 'project';

export interface Room {
  id: Id;
  title: string;
  /** 默认接收消息的 Agent（未 @ 任何人时） */
  defaultAgentId: Id | null;
  kind: RoomKind;
  /**
   * 总助可读性：0 表示该房间内容不进入任何全局读取
   * （总览、关注、摘要、搜索、记忆抽取）。默认 1。
   */
  readable: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface RoomInput {
  title?: string;
  defaultAgentId?: Id | null;
  readable?: boolean;
}

// ---------------- 电脑连接（Bridge） ----------------
export interface Bridge {
  id: Id;
  name: string;
  /** 只暴露末 4 位；完整 Token 仅在创建/轮换响应里回显一次 */
  last4: string;
  online: boolean;
  lastSeenAt: number | null;
  createdAt: number;
}

/** 创建或轮换 Bridge 时的一次性响应（完整 Token 只在这里出现） */
export interface BridgeWithToken extends Bridge {
  token: string;
  /** 轮换时旧 Token 的宽限到期时间 */
  previousTokenExpiresAt?: number;
}

// ---------------- Agent（群成员） ----------------
export type AgentStatus = 'idle' | 'running' | 'offline' | 'error' | 'pending_approval';

/** CLI 预设：用于自动生成权限参数 */
export type CliPreset = 'claude' | 'codex' | 'kscc' | 'custom';

/**
 * Agent 角色：权限判断以此为准，depth 只表示执行嵌套。
 * - global_assistant：总部总助（全局只读 + 提案式写入）
 * - room_secretary：房间秘书（本房间拆解与派活）
 * - expert：用户手动添加的专家
 * - sub_agent：房间秘书自动创建的子 Agent
 */
export type AgentRole =
  | 'global_assistant'
  | 'room_secretary'
  | 'expert'
  | 'sub_agent'
  /** 隐藏的记忆整理员（维护运行专用） */
  | 'memory_curator'
  /** 隐藏的主动判断员（Phase 3 维护运行专用，只读 + 提案） */
  | 'proactive_judge';

/** 作用域：global 仅总助；room 表示房间内成员 */
export type AgentScope = 'global' | 'room';

/** 权限等级：只读 / 可修改工作区 / 完全信任 */
export type PermissionLevel = 'read' | 'workspace' | 'full';

/** 审批策略：从不 / 高风险指令 / 每次执行 */
export type ApprovalMode = 'never' | 'risky' | 'always';

export interface Agent {
  id: Id;
  roomId: Id;
  name: string;
  emoji: string;
  color: string;
  role: string;
  /**
   * 命令模板：在 Bridge 所在电脑上执行。
   * - 不含 {{prompt}}：prompt 通过 stdin 传入（推荐，最安全）
   * - 含 {{prompt}}：prompt 作为命令行参数替换（支持基本转义）
   * 例：claude -p / codex exec - / kscc -p / dsh {{prompt}}
   */
  command: string;
  /** 执行目录，留空为 Bridge 当前目录 */
  cwd: string;
  bridgeId: Id | null;
  online: boolean;
  status: AgentStatus;
  createdAt: number;
  /** 角色（权限判断依据） */
  agentRole: AgentRole;
  /** 是否隐藏（记忆整理员等系统 Agent 不在成员列表展示） */
  hidden: boolean;
  /** global_assistant 为 global，其余为 room */
  scope: AgentScope;
  /**
   * 是否为本房间的 AI 秘书（默认收件人，可委派子 Agent）。
   * 兼容字段，等价于 agentRole === 'room_secretary'。
   */
  isSecretary: boolean;
  /** 组织层级：秘书 0，子 Agent 1 */
  depth: number;

  // ---- 权限控制 ----
  cliPreset: CliPreset;
  permissionLevel: PermissionLevel;
  approvalMode: ApprovalMode;
  /** 自动追加到命令的权限参数（可按 CLI 版本编辑） */
  permissionArgs: string;
  /** 单次执行超时（分钟） */
  maxRuntimeMinutes: number;
  /** 单次输出上限（KB），超过后终止 */
  maxOutputKb: number;
  /**
   * 工具级权限中继：开启后 CLI 每次需要授权的工具调用都会推送到聊天，
   * 由用户点「允许/拒绝」。需要 CLI 支持 --permission-prompt-tool（Claude Code / kscc）。
   */
  permissionRelay: boolean;
}

export interface AgentInput {
  name: string;
  emoji?: string;
  color?: string;
  role?: string;
  command: string;
  cwd?: string;
  bridgeId?: Id | null;
  cliPreset?: CliPreset;
  permissionLevel?: PermissionLevel;
  approvalMode?: ApprovalMode;
  permissionArgs?: string;
  maxRuntimeMinutes?: number;
  maxOutputKb?: number;
  permissionRelay?: boolean;
}

// ---------------- 运行（一次远程执行） ----------------
export type RunStatus =
  | 'queued'
  | 'running'
  | 'pending_approval'
  | 'done'
  | 'failed'
  | 'stopped'
  | 'interrupted';
export type ApprovalStatus = 'auto' | 'pending' | 'approved' | 'denied';

/**
 * 基础设施失败码：哨兵据此排除「不是 Agent 自身问题」的失败，
 * 避免桥断开 / 重启 / 超时刷屏。
 */
export type RunErrorCode = 'hub_restart' | 'bridge_disconnect' | 'timeout' | 'spawn_failed';

/** 运行来源：谁发起了这次执行（用于审计与调度优先级） */
export type RunOrigin = 'user' | 'global_assistant' | 'room_secretary' | 'system';

export interface RunPermission {
  cliPreset: CliPreset;
  level: PermissionLevel;
  approvalMode: ApprovalMode;
  /** 实际追加到命令的权限参数 */
  args: string;
  /** 实际执行的完整命令（审计用） */
  effectiveCommand: string;
  maxRuntimeMinutes: number;
  maxOutputKb: number;
  /** 命中的风险关键词（用于审批说明） */
  riskyReasons: string[];
  approvedBy: 'auto' | 'user' | null;
  approvedAt: number | null;
  deniedReason: string | null;
}

export interface Run {
  id: Id;
  roomId: Id;
  agentId: Id;
  agentName: string;
  prompt: string;
  status: RunStatus;
  exitCode: number | null;
  error: string | null;
  /** 基础设施失败码（hub_restart / bridge_disconnect / timeout / spawn_failed） */
  errorCode: RunErrorCode | null;
  /** 对应的 Agent 消息 id（流式输出承载在该消息上） */
  messageId: Id | null;
  createdAt: number;
  startedAt: number | null;
  endedAt: number | null;
  approvalStatus: ApprovalStatus;
  approvedAt: number | null;
  /** 本次运行的权限快照（审计） */
  permission: RunPermission | null;
  /** 触发本次运行的图片附件（Bridge 会下载到本机） */
  attachments: Attachment[];
  /** 委派链：父 Run */
  parentRunId: Id | null;
  /** 0 = 顶层（秘书/直接对话），1 = 子 Agent */
  depth: number;
  /**
   * 运行类型：
   * - chat / delegated：正常对话与子 Agent 委派，输出进入聊天
   * - maintenance：记忆整理 / 主动判断等隐藏维护运行，输出只写 runs.result
   * - companion：总助主动开口（闲聊模式），输出进入总部聊天，但不算用户任务
   */
  kind: 'chat' | 'delegated' | 'maintenance' | 'companion';
  /** 发起来源 */
  origin: RunOrigin;
  /** CLI 会话 id（stream-json 的 session_id），用于下一次 --resume */
  sessionId: Id | null;
  /** 维护运行（记忆整理员）的输出，不进入聊天 */
  result: string | null;
  /** 调度优先级 */
  priority: number;
  /** 任务级去重键（房间 + 归一化意图） */
  dedupeKey: string | null;
  /** 跨房间委派的来源 Run（总助提案） */
  originRunId: Id | null;
}

// ---------------- 附件 ----------------
export interface Attachment {
  id: Id;
  name: string;
  mimeType: string;
  size: number;
  /** 访问地址（/api/uploads/:id） */
  url: string;
  createdAt: number;
}

// ---------------- 消息 ----------------
export type MessageKind = 'chat' | 'log' | 'system';

export interface QuoteRef {
  messageId: Id;
  senderName: string;
  excerpt: string;
}

export interface Message {
  id: Id;
  roomId: Id;
  senderType: 'user' | 'agent' | 'system';
  senderId: Id | null;
  senderName: string;
  content: string;
  kind: MessageKind;
  runId: Id | null;
  quote: QuoteRef | null;
  attachments: Attachment[];
  meta: Record<string, unknown> | null;
  createdAt: number;
}

// ---------------- 工具级权限请求 ----------------
export type PermissionStatus = 'pending' | 'allowed' | 'denied' | 'expired';
export type PermissionScope = 'once' | 'session';

export interface PermissionRequest {
  id: Id;
  runId: Id;
  roomId: Id;
  agentId: Id;
  agentName: string;
  toolName: string;
  toolInput: Record<string, unknown>;
  status: PermissionStatus;
  /** 授权/拒绝原因（拒绝时展示给 CLI） */
  reason: string | null;
  riskyReasons: string[];
  scope: PermissionScope | null;
  createdAt: number;
  decidedAt: number | null;
}

// ---------------- 聚合 ----------------
export type ClarificationStatus = 'pending' | 'answered' | 'expired';

export interface Clarification {
  id: Id;
  runId: Id;
  roomId: Id;
  agentId: Id;
  agentName: string;
  /** 对应的问题消息 */
  messageId: Id | null;
  question: string;
  options: string[];
  status: ClarificationStatus;
  answer: string | null;
  createdAt: number;
  answeredAt: number | null;
}

export interface RoomDetail {
  room: Room;
  agents: Agent[];
  bridges: Bridge[];
  runs: Run[];
  permissions: PermissionRequest[];
  clarifications: Clarification[];
}

// ---------------- 实时事件（房间 SSE） ----------------
export type ServerEvent =
  | { type: 'message_start'; message: Message }
  | { type: 'delta'; messageId: Id; text: string }
  | { type: 'message_end'; message: Message }
  | { type: 'run_update'; run: Run }
  | { type: 'agent_update'; agent: Agent }
  | { type: 'agent_removed'; agentId: Id }
  | { type: 'room_update'; room: Room }
  | { type: 'permission_request'; request: PermissionRequest }
  | { type: 'permission_update'; request: PermissionRequest }
  | { type: 'clarification_request'; clarification: Clarification }
  | { type: 'clarification_update'; clarification: Clarification }
  | { type: 'proposal_request'; proposal: ActionProposal }
  | { type: 'proposal_update'; proposal: ActionProposal }
  | { type: 'trust_update'; grant: TrustGrant | null; grantId?: Id }
  /** 关注项（attention_items）新增或状态变化 */
  | { type: 'attention_update'; item: AttentionItem }
  /** 主动消息投递（总部 system 消息 + 卡片） */
  | { type: 'proactive_message'; item: AttentionItem; decisionId: Id | null }
  /** 主动引擎状态（暂停/静默/今日用量）变化 */
  | { type: 'proactive_status'; status: ProactiveStatus }
  /** 消息被删除（如清理主动判断记录） */
  | { type: 'message_deleted'; roomId: Id; messageId: Id }
  /** 会话滚动摘要更新（压缩成功后广播，session_id 已清空） */
  | { type: 'session_summary_update'; agentId: Id; roomId: Id; summary: string; updatedAt: number }
  /** 客户端游标过旧或服务端重启：需要整房快照重同步 */
  | { type: 'resync'; reason?: string }
  | { type: 'error'; message: string };

/** 全局事件流信封：关键事件带 seq，可回放；delta 不带 seq，不回放 */
export interface SequencedServerEvent {
  seq?: number;
  roomId: Id | null;
  event: ServerEvent;
}

// ---------------- Bridge 协议 ----------------
export type BridgeCommand =
  | {
      type: 'run';
      /**
       * run.runToken 是本次运行专属令牌，用于子进程调用 Hub 的 Run 级接口；
       * resumeSessionId / contextBlock 由 Hub 在派发时计算。
       */
      run: Run & { runToken?: string; resumeSessionId?: string; contextBlock?: string };
      agent: Agent;
      /** 是否使用 stream-json + MCP 权限中继 */
      relay: boolean;
      /** relay 模式下传给 --permission-mode 的值 */
      permissionMode: string;
    }
  | { type: 'cancel'; runId: Id };

export type BridgeEvent =
  | { type: 'delta'; text: string }
  | { type: 'log'; text: string }
  | { type: 'done'; exitCode: number }
  | { type: 'error'; message: string }
  /** CLI 会话 id（用于持久化与下一次 --resume） */
  | { type: 'session'; sessionId: string };

// ---------------- 请求体 ----------------
export interface SendMessageInput {
  content: string;
  /** 明确指定 Agent；不传则按 @ 或房间默认 Agent 路由 */
  agentId?: Id | null;
  quote?: QuoteRef | null;
  /** 已上传的图片附件 id */
  attachmentIds?: Id[];
}

export interface BridgeInput {
  name: string;
}

export interface ApprovalInput {
  decision: 'approve' | 'deny';
  reason?: string;
}

export interface PermissionDecisionInput {
  decision: 'allow' | 'deny';
  scope?: PermissionScope;
  reason?: string;
}

// ---------------- 秘书委派 ----------------
export interface SpawnAgentInput {
  name: string;
  role?: string;
  emoji?: string;
}

export interface DelegateInput {
  agentName: string;
  instruction: string;
  taskTitle?: string;
  role?: string;
  emoji?: string;
}

export interface ChildRunResult {
  runId: Id;
  agentId: Id;
  agentName: string;
  status: RunStatus;
  approvalStatus: ApprovalStatus;
  result: string | null;
  error: string | null;
  messageId: Id | null;
}

export interface ClarifyInput {
  question: string;
  options?: string[];
}

export interface AnswerInput {
  answer: string;
}

// ---------------- 总部 / 总览 ----------------
export interface RoomOverview {
  room: Room;
  agentsTotal: number;
  agentsOnline: number;
  running: number;
  queued: number;
  pendingApprovals: number;
  pendingClarifications: number;
  failedRuns24h: number;
  lastMessageAt: number | null;
  lastMessagePreview: string | null;
}

export interface GlobalTotals {
  rooms: number;
  agentsOnline: number;
  agentsTotal: number;
  running: number;
  queued: number;
  pendingApprovals: number;
  pendingClarifications: number;
}

export interface GlobalOverview {
  generatedAt: number;
  rooms: RoomOverview[];
  totals: GlobalTotals;
}

export type AttentionKind =
  | 'pending_approval'
  | 'pending_clarification'
  | 'failed_run'
  | 'bridge_offline'
  | 'queue_backlog'
  | 'commitment_due'
  | 'proposal_stale'
  | 'room_stall'
  | 'task_completion'
  | 'briefing'
  | 'suggestion';

/** 提醒优先级：P0 最高（可穿透静默），P3 只进简报 */
export type ProactivePriority = 'P0' | 'P1' | 'P2' | 'P3';

/**
 * 关注项生命周期：
 * open（待处理）→ delivered（已投递）/ snoozed（已稍后）；
 * opened / dismissed / resolved / expired 为终态。
 */
export type AttentionStatus =
  | 'open'
  | 'delivered'
  | 'snoozed'
  | 'opened'
  | 'dismissed'
  | 'resolved'
  | 'expired';

/** 用户对提醒的动作：只允许跳转 / 稍后 / 忽略，不携带任何写指令 */
export type ProactiveActionKind = 'open_room' | 'open_proposal' | 'snooze' | 'dismiss';

export interface ProactiveAction {
  label: string;
  kind: ProactiveActionKind;
  roomId?: Id;
  proposalId?: Id;
  /** kind = snooze 时的稍后分钟数 */
  minutes?: number;
}

export interface AttentionItem {
  id: string;
  dedupeKey: string;
  kind: AttentionKind;
  priority: ProactivePriority;
  status: AttentionStatus;
  roomId: string | null;
  roomTitle: string | null;
  /** 关联实体 id（run / clarification / proposal / commitment / bridge 等） */
  refId: string | null;
  title: string;
  detail: string;
  /** 为什么现在提醒（≤500 字） */
  reason: string;
  actions: ProactiveAction[];
  /** 同一信号被重复命中的次数 */
  occurrenceCount: number;
  firstSeenAt: number;
  lastSeenAt: number;
  /** 冷却截止时间（30 分钟内不重复投递） */
  cooldownUntil: number | null;
  snoozedUntil: number | null;
  decisionId: string | null;
  deliveredAt: number | null;
  resolvedAt: number | null;
  resolveReason: string | null;
  createdAt: number;
  updatedAt: number;
}

// ---------------- 主动引擎（Phase 3） ----------------
/** 主动级别：只决定允许的优先级集合 */
export type ProactiveLevel = 'quiet' | 'balanced' | 'active';

export interface ProactiveSettings {
  /** 单行配置，恒为 1 */
  id: 1;
  level: ProactiveLevel;
  /** 检查点，形如 ["09:00","13:00","18:30"] */
  checkpoints: string[];
  /** IANA 时区名，或 'local' */
  timezone: string;
  quietEnabled: boolean;
  quietStart: string;
  quietEnd: string;
  /** 每小时上限（计 send + bundle） */
  maxPerHour: number;
  dailyTokenBudget: number;
  allowP0BypassQuiet: boolean;
  maxP0BypassPerDay: number;
  /** 暂停只静音推送，不停止收集 */
  paused: boolean;
  pausedUntil: number | null;
  briefingEnabled: boolean;
  /** 每日主动问候 */
  greetingEnabled: boolean;
  /** 问候时间，形如 ["09:00","21:00"] */
  greetingTimes: string[];
  /** 闲聊模式：总助自己找话题 */
  companionEnabled: boolean;
  /** 每天最多主动找话题的次数 1-3 */
  companionPerDay: number;
  /** 定期报告：周报 / 月报 */
  reportEnabled: boolean;
  /** 周报：星期几（1 = 周一，0 = 周日） */
  weeklyReportDay: number;
  /** 周报发送时间 HH:MM */
  weeklyReportTime: string;
  /** 月报：每月几号（1-28） */
  monthlyReportDay: number;
  /** 月报发送时间 HH:MM */
  monthlyReportTime: string;
  retentionDays: number;
  /** 用户刚发消息 120 秒内跳过判断 */
  userActivityGraceSeconds: number;
  updatedAt: number;
}

export interface ProactiveSettingsPatch {
  level?: ProactiveLevel;
  checkpoints?: string[];
  timezone?: string;
  quietEnabled?: boolean;
  quietStart?: string;
  quietEnd?: string;
  maxPerHour?: number;
  dailyTokenBudget?: number;
  allowP0BypassQuiet?: boolean;
  maxP0BypassPerDay?: number;
  paused?: boolean;
  pausedUntil?: number | null;
  briefingEnabled?: boolean;
  greetingEnabled?: boolean;
  greetingTimes?: string[];
  companionEnabled?: boolean;
  companionPerDay?: number;
  reportEnabled?: boolean;
  weeklyReportDay?: number;
  weeklyReportTime?: string;
  monthlyReportDay?: number;
  monthlyReportTime?: string;
  retentionDays?: number;
  userActivityGraceSeconds?: number;
}

/** 判断触发来源 */
export type ProactiveTrigger = 'checkpoint' | 'event' | 'manual' | 'catchup' | 'defer';

/** 判断结论 */
export type ProactiveDecisionKind = 'send' | 'defer' | 'bundle' | 'silent';

export type ProactiveDecisionStatus =
  | 'running'
  | 'evaluated'
  | 'sent'
  | 'deferred'
  | 'silent'
  | 'failed'
  | 'skipped';

export interface ProactiveDecision {
  id: Id;
  trigger: ProactiveTrigger;
  checkpointKey: string | null;
  roomId: Id | null;
  decision: ProactiveDecisionKind | null;
  priority: ProactivePriority | null;
  reason: string | null;
  message: string | null;
  deferUntil: number | null;
  actions: ProactiveAction[];
  attentionIds: Id[];
  candidateIds: Id[];
  /** 判断运行（proactive_judge 的 maintenance run） */
  runId: Id | null;
  attempt: number;
  tokenEstimate: number | null;
  status: ProactiveDecisionStatus;
  errorCode: string | null;
  error: string | null;
  /** 投递到总部的 system 消息 */
  deliveredMessageId: Id | null;
  createdAt: number;
  evaluatedAt: number | null;
  sentAt: number | null;
}

export type ScheduleKind = 'checkpoint' | 'defer' | 'greeting' | 'companion' | 'report';
export type ScheduleStatus = 'pending' | 'running' | 'done' | 'skipped' | 'failed';

export interface Schedule {
  id: Id;
  kind: ScheduleKind;
  key: string;
  runAt: number;
  timeOfDay: string | null;
  timezone: string | null;
  status: ScheduleStatus;
  payload: Record<string, unknown> | null;
  attempt: number;
  error: string | null;
  lastRunAt: number | null;
  createdAt: number;
  updatedAt: number;
}

// ---------------- 运行统计与定期报告 ----------------

/** 统计时间范围 */
export type StatsRange = '7d' | '30d' | 'all';

export interface StatsOverview {
  range: StatsRange;
  from: number | null;
  to: number;
  userMessages: number;
  agentMessages: number;
  runs: number;
  succeeded: number;
  failed: number;
  /** 成功率 0-1；无已完成运行时为 null */
  successRate: number | null;
  /** 平均耗时毫秒；无数据时为 null */
  avgDurationMs: number | null;
}

export interface RoomStats {
  roomId: Id;
  roomTitle: string;
  roomKind: RoomKind;
  userMessages: number;
  agentMessages: number;
  runs: number;
  succeeded: number;
  failed: number;
  successRate: number | null;
  avgDurationMs: number | null;
}

export interface AgentStats {
  agentId: Id;
  agentName: string;
  roomId: Id;
  roomTitle: string;
  agentRole: AgentRole;
  runs: number;
  succeeded: number;
  failed: number;
  successRate: number | null;
  avgDurationMs: number | null;
}

export interface FailureStats {
  reason: string;
  count: number;
  lastAt: number;
}

export interface TimeseriesPoint {
  /** YYYY-MM-DD（服务器本地时区） */
  date: string;
  userMessages: number;
  agentMessages: number;
  runs: number;
  failed: number;
}

export type ReportKind = 'weekly' | 'monthly';

export interface Report {
  id: Id;
  kind: ReportKind;
  periodStart: number;
  periodEnd: number;
  /** null = 全局报告 */
  roomId: Id | null;
  payload: Record<string, unknown>;
  messageId: Id | null;
  createdAt: number;
}

/** 用户反馈动作：学习降频的唯一来源 */
export type ProactiveFeedbackAction = 'open' | 'ignore' | 'snooze' | 'close' | 'approve' | 'acknowledge';
export interface ProactiveFeedback {
  id: Id;
  attentionId: Id | null;
  decisionId: Id | null;
  signalKind: AttentionKind | null;
  signalRef: string | null;
  roomId: Id | null;
  action: ProactiveFeedbackAction;
  snoozeUntil: number | null;
  note: string | null;
  createdAt: number;
}

/** 主动引擎运行状态（/api/global/proactive/status） */
export interface ProactiveStatus {
  paused: boolean;
  pausedUntil: number | null;
  quiet: boolean;
  quietUntil: number | null;
  level: ProactiveLevel;
  /** 今日已投递（send + bundle） */
  todaySent: number;
  /** 今日已用 token 估算 */
  todayTokens: number;
  dailyTokenBudget: number;
  /** 未读提醒数（open / delivered） */
  unread: number;
  updatedAt: number;
}

export interface DigestMessage {
  id: Id;
  senderName: string;
  senderType: Message['senderType'];
  content: string;
  createdAt: number;
}

export interface RoomDigest {
  room: Room;
  messages: DigestMessage[];
  runs: Array<{
    id: Id;
    agentName: string;
    status: RunStatus;
    origin: RunOrigin;
    error: string | null;
    createdAt: number;
  }>;
  pendingApprovals: number;
  pendingClarifications: number;
}

export interface GlobalSearchHit {
  roomId: Id;
  roomTitle: string;
  message: DigestMessage;
}

// ---------------- 长期记忆（Phase 1） ----------------
export type MemoryKind =
  | 'profile'
  | 'preference'
  | 'project'
  | 'fact'
  | 'procedure'
  | 'event'
  | 'relationship';

/** active 可检索；pending_confirmation 需用户确认；deleted 已遗忘（有 tombstone） */
export type MemoryStatus = 'active' | 'pending_confirmation' | 'deleted';

/** 来源：用户手动 / Agent 主动 / 自动抽取 / 系统 */
export type MemorySourceType = 'user' | 'agent' | 'extraction' | 'system';

/** scope 只表示来源范围，不限制全局共享 */
export type MemoryScope = 'global' | 'room' | 'agent';

export interface Memory {
  id: Id;
  scope: MemoryScope;
  scopeId: Id | null;
  kind: MemoryKind;
  content: string;
  importance: number;
  confidence: number;
  sourceType: MemorySourceType;
  sourceId: Id | null;
  sourceRoomId: Id | null;
  sourceAgentId: Id | null;
  status: MemoryStatus;
  contentHash: string;
  createdAt: number;
  updatedAt: number;
  lastUsedAt: number | null;
}

export interface MemoryInput {
  content: string;
  kind?: MemoryKind;
  importance?: number;
  scope?: MemoryScope;
}

export interface MemoryPatch {
  content?: string;
  kind?: MemoryKind;
  importance?: number;
}

export interface MemoryFilterInput {
  q?: string;
  kind?: MemoryKind | 'all';
  status?: MemoryStatus | 'all';
  scope?: MemoryScope | 'all';
  limit?: number;
}

export interface MemoryTombstone {
  id: Id;
  memoryId: Id | null;
  contentHash: string;
  scope: MemoryScope | null;
  reason: string | null;
  createdAt: number;
}

export interface AgentSessionInfo {
  agentId: Id;
  roomId: Id;
  agentName: string;
  roomName: string;
  /** 为空表示下一次运行不带 --resume（压缩后或从未建立会话） */
  sessionId: string;
  updatedAt: number;
  /** 上一次滚动摘要（Markdown，≤ 4000 字）；null 表示未压缩 */
  summary: string | null;
  summaryUpdatedAt: number | null;
  /** 摘要失败重试次数（最多 2 次） */
  summaryAttempts: number;
  /** 摘要覆盖到的最后一条消息 id；下一次只统计其后的消息 */
  summaryUpToMessageId: Id | null;
}

// ---------------- 承诺 / 房间摘要（Phase 1B） ----------------
export type CommitmentStatus = 'open' | 'done' | 'cancelled';

export interface Commitment {
  id: Id;
  owner: string;
  content: string;
  dueAt: number | null;
  status: CommitmentStatus;
  roomId: Id | null;
  sourceMemoryId: Id | null;
  createdAt: number;
  closedAt: number | null;
}

export interface RoomSummary {
  roomId: Id;
  summary: string;
  updatedAt: number;
}

// ---------------- 异步提案 / 信任中心（Phase 2） ----------------
export type ProposalType =
  | 'post_message'
  | 'delegate_to_agent'
  | 'delegate_to_room_secretary'
  | 'create_room'
  | 'create_task'
  | 'schedule_reminder'
  | 'interrupt_run';

export type ProposalStatus =
  | 'pending'
  | 'approved'
  | 'rejected'
  | 'expired'
  | 'executing'
  | 'executed'
  | 'failed'
  | 'cancelled';

export type RiskLevel = 'low' | 'medium' | 'high';

export interface ActionProposal {
  id: Id;
  type: ProposalType;
  status: ProposalStatus;
  /** 目标房间 */
  roomId: Id | null;
  /** 目标 Agent（可选） */
  agentId: Id | null;
  payload: Record<string, unknown>;
  rationale: string;
  risk: RiskLevel;
  /** 发起提案的总助 Run */
  originRunId: Id | null;
  createdAt: number;
  decidedAt: number | null;
  executedAt: number | null;
  error: string | null;
}

export interface ProposalDecisionInput {
  decision: 'approve' | 'reject';
  modifiedPayload?: Record<string, unknown>;
  /** 24 小时内信任「房间 + 动作」 */
  trust?: boolean;
  reason?: string;
}

export interface TrustGrant {
  id: Id;
  roomId: Id;
  actionType: ProposalType;
  agentId: Id | null;
  expiresAt: number;
  createdAt: number;
  revokedAt: number | null;
}
