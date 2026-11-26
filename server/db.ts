import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type {
  ActionProposal,
  Agent,
  AgentRole,
  AgentSessionInfo,
  AgentStatus,
  Attachment,
  AttentionItem,
  AttentionKind,
  AttentionStatus,
  Bridge,
  Clarification,
  ClarificationStatus,
  Commitment,
  CommitmentStatus,
  Memory,
  MemoryKind,
  MemoryScope,
  MemorySourceType,
  MemoryStatus,
  MemoryTombstone,
  Message,
  MessageKind,
  PermissionRequest,
  PermissionScope,
  PermissionStatus,
  ProactiveAction,
  ProactiveDecision,
  ProactiveDecisionKind,
  ProactiveDecisionStatus,
  ProactiveFeedback,
  ProactiveFeedbackAction,
  ProactiveLevel,
  ProactivePriority,
  ProactiveSettings,
  ProactiveSettingsPatch,
  ProactiveTrigger,
  ProposalStatus,
  ProposalType,
  QuoteRef,
  Report,
  RiskLevel,
  Room,
  RoomKind,
  RoomSummary,
  Run,
  RunErrorCode,
  RunOrigin,
  RunStatus,
  Schedule,
  ScheduleKind,
  ScheduleStatus,
  TrustGrant,
} from '../shared/types.js';

const dataDir = path.resolve(process.env.AGENT_GROUP_DATA_DIR || path.join(process.cwd(), 'data'));
mkdirSync(dataDir, { recursive: true });

export const db = new DatabaseSync(path.join(dataDir, 'app.db'));

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  -- 主动性引擎的 tick 与用户写操作可能并发；同步 API 需要等待锁而不是直接报 SQLITE_BUSY
  PRAGMA busy_timeout = 5000;

  CREATE TABLE IF NOT EXISTS rooms (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    default_agent_id TEXT,
    kind TEXT NOT NULL DEFAULT 'chat',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS bridges (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    token TEXT NOT NULL UNIQUE,
    token_hash TEXT,
    token_last4 TEXT,
    token_rotated_at INTEGER,
    previous_token_hash TEXT,
    previous_token_expires_at INTEGER,
    created_at INTEGER NOT NULL,
    last_seen_at INTEGER
  );

  -- Phase 4：Web Push 订阅与按客户端的已读游标
  CREATE TABLE IF NOT EXISTS push_subscriptions (
    id TEXT PRIMARY KEY,
    endpoint TEXT NOT NULL UNIQUE,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_seen_at INTEGER
  );

  CREATE TABLE IF NOT EXISTS read_cursors (
    client_id TEXT NOT NULL,
    room_id TEXT NOT NULL,
    last_message_id TEXT,
    last_created_at INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (client_id, room_id)
  );

  CREATE INDEX IF NOT EXISTS idx_read_cursors_client ON read_cursors(client_id);

  CREATE TABLE IF NOT EXISTS agents (
    id TEXT PRIMARY KEY,
    room_id TEXT NOT NULL,
    name TEXT NOT NULL,
    emoji TEXT NOT NULL DEFAULT '🤖',
    color TEXT NOT NULL DEFAULT '#5B8DEF',
    role TEXT NOT NULL DEFAULT '',
    command TEXT NOT NULL DEFAULT '',
    cwd TEXT NOT NULL DEFAULT '',
    bridge_id TEXT,
    status TEXT NOT NULL DEFAULT 'idle',
    cli_preset TEXT NOT NULL DEFAULT 'custom',
    permission_level TEXT NOT NULL DEFAULT 'workspace',
    approval_mode TEXT NOT NULL DEFAULT 'risky',
    permission_args TEXT NOT NULL DEFAULT '',
    max_runtime_minutes INTEGER NOT NULL DEFAULT 30,
    max_output_kb INTEGER NOT NULL DEFAULT 512,
    permission_relay INTEGER NOT NULL DEFAULT 0,
    is_secretary INTEGER NOT NULL DEFAULT 0,
    agent_role TEXT NOT NULL DEFAULT '',
    scope TEXT NOT NULL DEFAULT 'room',
    hidden INTEGER NOT NULL DEFAULT 0,
    depth INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS runs (
    id TEXT PRIMARY KEY,
    room_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    agent_name TEXT NOT NULL,
    prompt TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued',
    exit_code INTEGER,
    error TEXT,
    message_id TEXT,
    approval_status TEXT NOT NULL DEFAULT 'auto',
    approved_at INTEGER,
    permission_json TEXT,
    attachments TEXT NOT NULL DEFAULT '[]',
    parent_run_id TEXT,
    depth INTEGER NOT NULL DEFAULT 0,
    kind TEXT NOT NULL DEFAULT 'chat',
    origin TEXT NOT NULL DEFAULT 'user',
    run_token TEXT,
    session_id TEXT,
    result TEXT,
    priority INTEGER NOT NULL DEFAULT 60,
    dedupe_key TEXT,
    origin_run_id TEXT,
    created_at INTEGER NOT NULL,
    started_at INTEGER,
    ended_at INTEGER
  );

  CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    room_id TEXT NOT NULL,
    sender_type TEXT NOT NULL,
    sender_id TEXT,
    sender_name TEXT NOT NULL,
    content TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL DEFAULT 'chat',
    run_id TEXT,
    quote TEXT,
    meta TEXT,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS permission_requests (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    room_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    agent_name TEXT NOT NULL,
    tool_name TEXT NOT NULL,
    tool_input TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'pending',
    reason TEXT,
    risky_reasons TEXT NOT NULL DEFAULT '[]',
    scope TEXT,
    created_at INTEGER NOT NULL,
    decided_at INTEGER
  );

  CREATE INDEX IF NOT EXISTS idx_messages_room ON messages(room_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_messages_room_cursor ON messages(room_id, created_at, id);
  CREATE INDEX IF NOT EXISTS idx_agents_room ON agents(room_id);
  CREATE INDEX IF NOT EXISTS idx_runs_room ON runs(room_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_runs_status ON runs(status);
  CREATE INDEX IF NOT EXISTS idx_perm_room ON permission_requests(room_id, status);
  CREATE INDEX IF NOT EXISTS idx_perm_run ON permission_requests(run_id, status);

  CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  -- 数据库 schema 版本（启动迁移用；当前基线为 1）
  CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    applied_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS uploads (
    id TEXT PRIMARY KEY,
    room_id TEXT NOT NULL,
    name TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    size INTEGER NOT NULL,
    path TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_uploads_room ON uploads(room_id, created_at);

  CREATE TABLE IF NOT EXISTS clarifications (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    room_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    agent_name TEXT NOT NULL,
    message_id TEXT,
    question TEXT NOT NULL,
    options TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'pending',
    answer TEXT,
    created_at INTEGER NOT NULL,
    answered_at INTEGER
  );

  CREATE INDEX IF NOT EXISTS idx_clar_room ON clarifications(room_id, status);

  CREATE TABLE IF NOT EXISTS audit_log (
    id TEXT PRIMARY KEY,
    actor_type TEXT NOT NULL,
    actor_id TEXT,
    action TEXT NOT NULL,
    target TEXT,
    detail TEXT,
    created_at INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_log(created_at);
  CREATE INDEX IF NOT EXISTS idx_audit_action ON audit_log(action, created_at);

  CREATE TABLE IF NOT EXISTS memories (
    id TEXT PRIMARY KEY,
    scope TEXT NOT NULL DEFAULT 'global',
    scope_id TEXT,
    kind TEXT NOT NULL DEFAULT 'fact',
    content TEXT NOT NULL,
    importance REAL NOT NULL DEFAULT 0.5,
    confidence REAL NOT NULL DEFAULT 0.8,
    source_type TEXT NOT NULL DEFAULT 'user',
    source_id TEXT,
    source_room_id TEXT,
    source_agent_id TEXT,
    status TEXT NOT NULL DEFAULT 'active',
    content_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    last_used_at INTEGER
  );

  CREATE INDEX IF NOT EXISTS idx_memories_status ON memories(status, updated_at);
  CREATE INDEX IF NOT EXISTS idx_memories_hash ON memories(content_hash);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_memories_active_hash
    ON memories(content_hash) WHERE status = 'active';

  CREATE TABLE IF NOT EXISTS memory_tombstones (
    id TEXT PRIMARY KEY,
    memory_id TEXT,
    content_hash TEXT NOT NULL,
    scope TEXT,
    reason TEXT,
    created_at INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_tombstones_hash ON memory_tombstones(content_hash);
  CREATE INDEX IF NOT EXISTS idx_tombstones_created ON memory_tombstones(created_at);

  CREATE TABLE IF NOT EXISTS agent_sessions (
    agent_id TEXT NOT NULL,
    room_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (agent_id, room_id)
  );

  CREATE INDEX IF NOT EXISTS idx_agent_sessions_room ON agent_sessions(room_id);

  CREATE TABLE IF NOT EXISTS commitments (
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

  CREATE INDEX IF NOT EXISTS idx_commitments_status ON commitments(status, due_at);
  CREATE INDEX IF NOT EXISTS idx_commitments_room ON commitments(room_id, created_at);

  CREATE TABLE IF NOT EXISTS room_summaries (
    room_id TEXT PRIMARY KEY,
    summary TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS action_proposals (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    room_id TEXT,
    agent_id TEXT,
    payload TEXT NOT NULL DEFAULT '{}',
    rationale TEXT NOT NULL DEFAULT '',
    risk TEXT NOT NULL DEFAULT 'low',
    origin_run_id TEXT,
    created_at INTEGER NOT NULL,
    decided_at INTEGER,
    executed_at INTEGER,
    error TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_proposals_status ON action_proposals(status, created_at);
  CREATE INDEX IF NOT EXISTS idx_proposals_room ON action_proposals(room_id, status);

  CREATE TABLE IF NOT EXISTS trust_grants (
    id TEXT PRIMARY KEY,
    room_id TEXT NOT NULL,
    action_type TEXT NOT NULL,
    agent_id TEXT,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    revoked_at INTEGER
  );

  CREATE INDEX IF NOT EXISTS idx_trust_lookup ON trust_grants(room_id, action_type, expires_at);

  -- ---------------- Phase 3：主动性引擎 ----------------
  -- 信号候选与生命周期。status 只允许活跃态参与去重；
  -- 唯一部分索引保证同一 dedupe_key 同时最多一条活跃记录。
  CREATE TABLE IF NOT EXISTS attention_items (
    id TEXT PRIMARY KEY,
    dedupe_key TEXT NOT NULL,
    kind TEXT NOT NULL,
    priority TEXT NOT NULL DEFAULT 'P3',
    status TEXT NOT NULL DEFAULT 'open',
    room_id TEXT,
    room_title TEXT,
    ref_id TEXT,
    title TEXT NOT NULL DEFAULT '',
    detail TEXT NOT NULL DEFAULT '',
    reason TEXT NOT NULL DEFAULT '',
    actions_json TEXT NOT NULL DEFAULT '[]',
    occurrence_count INTEGER NOT NULL DEFAULT 1,
    first_seen_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL,
    cooldown_until INTEGER,
    snoozed_until INTEGER,
    decision_id TEXT,
    delivered_at INTEGER,
    resolved_at INTEGER,
    resolve_reason TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE UNIQUE INDEX IF NOT EXISTS idx_attention_dedupe
    ON attention_items(dedupe_key) WHERE status IN ('open','delivered','snoozed');
  CREATE INDEX IF NOT EXISTS idx_attention_status
    ON attention_items(status, priority, last_seen_at);
  CREATE INDEX IF NOT EXISTS idx_attention_room ON attention_items(room_id, status);
  CREATE INDEX IF NOT EXISTS idx_attention_snoozed ON attention_items(snoozed_until);
  CREATE INDEX IF NOT EXISTS idx_attention_delivered ON attention_items(delivered_at);

  -- 每次判断的事实源与审计。重试复用同一行（attempt++、更换 run_id）。
  CREATE TABLE IF NOT EXISTS proactive_decisions (
    id TEXT PRIMARY KEY,
    trigger TEXT NOT NULL,
    checkpoint_key TEXT,
    room_id TEXT,
    decision TEXT,
    priority TEXT,
    reason TEXT,
    message TEXT,
    defer_until INTEGER,
    actions_json TEXT NOT NULL DEFAULT '[]',
    attention_ids TEXT NOT NULL DEFAULT '[]',
    candidate_ids TEXT NOT NULL DEFAULT '[]',
    run_id TEXT,
    attempt INTEGER NOT NULL DEFAULT 1,
    token_estimate INTEGER,
    status TEXT NOT NULL DEFAULT 'running',
    error_code TEXT,
    error TEXT,
    delivered_message_id TEXT,
    created_at INTEGER NOT NULL,
    evaluated_at INTEGER,
    sent_at INTEGER
  );

  CREATE UNIQUE INDEX IF NOT EXISTS idx_decision_checkpoint
    ON proactive_decisions(checkpoint_key) WHERE checkpoint_key IS NOT NULL;
  CREATE UNIQUE INDEX IF NOT EXISTS idx_decision_run
    ON proactive_decisions(run_id) WHERE run_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_decision_created ON proactive_decisions(created_at);
  CREATE INDEX IF NOT EXISTS idx_decision_room ON proactive_decisions(room_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_decision_status ON proactive_decisions(status, created_at);

  -- 检查点与 defer 重评；按行原子领取。
  CREATE TABLE IF NOT EXISTS schedules (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    "key" TEXT NOT NULL,
    run_at INTEGER NOT NULL,
    time_of_day TEXT,
    timezone TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    payload_json TEXT,
    attempt INTEGER NOT NULL DEFAULT 0,
    error TEXT,
    last_run_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE UNIQUE INDEX IF NOT EXISTS idx_schedule_unique ON schedules(kind, "key", run_at);
  CREATE INDEX IF NOT EXISTS idx_schedule_status ON schedules(status, run_at);

  -- 单行配置（id 恒为 1）
  CREATE TABLE IF NOT EXISTS proactive_settings (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    level TEXT NOT NULL DEFAULT 'balanced',
    checkpoints TEXT NOT NULL DEFAULT '["09:00","13:00","18:30"]',
    timezone TEXT NOT NULL DEFAULT 'local',
    quiet_enabled INTEGER NOT NULL DEFAULT 1,
    quiet_start TEXT NOT NULL DEFAULT '23:00',
    quiet_end TEXT NOT NULL DEFAULT '08:00',
    max_per_hour INTEGER NOT NULL DEFAULT 5,
    daily_token_budget INTEGER NOT NULL DEFAULT 100000,
    allow_p0_bypass_quiet INTEGER NOT NULL DEFAULT 0,
    max_p0_bypass_per_day INTEGER NOT NULL DEFAULT 2,
    paused INTEGER NOT NULL DEFAULT 0,
    paused_until INTEGER,
    briefing_enabled INTEGER NOT NULL DEFAULT 1,
    greeting_enabled INTEGER NOT NULL DEFAULT 1,
    greeting_times TEXT NOT NULL DEFAULT '["09:00","21:00"]',
    companion_enabled INTEGER NOT NULL DEFAULT 1,
    companion_per_day INTEGER NOT NULL DEFAULT 2,
    report_enabled INTEGER NOT NULL DEFAULT 1,
    weekly_report_day INTEGER NOT NULL DEFAULT 1,
    weekly_report_time TEXT NOT NULL DEFAULT '09:00',
    monthly_report_day INTEGER NOT NULL DEFAULT 1,
    monthly_report_time TEXT NOT NULL DEFAULT '09:00',
    retention_days INTEGER NOT NULL DEFAULT 90,
    user_activity_grace_seconds INTEGER NOT NULL DEFAULT 120,
    updated_at INTEGER NOT NULL
  );

  -- 用户反馈：学习降频的唯一存储
  CREATE TABLE IF NOT EXISTS proactive_feedback (
    id TEXT PRIMARY KEY,
    attention_id TEXT,
    decision_id TEXT,
    signal_kind TEXT,
    signal_ref TEXT,
    room_id TEXT,
    action TEXT NOT NULL,
    snooze_until INTEGER,
    note TEXT,
    created_at INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_feedback_signal ON proactive_feedback(signal_kind, room_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_feedback_attention ON proactive_feedback(attention_id);
  CREATE INDEX IF NOT EXISTS idx_feedback_decision ON proactive_feedback(decision_id);
  CREATE INDEX IF NOT EXISTS idx_feedback_created ON proactive_feedback(created_at);

  -- 记忆向量：混合召回用；失败时整表为空，检索降级到 FTS5
  CREATE TABLE IF NOT EXISTS memory_embeddings (
    memory_id TEXT PRIMARY KEY,
    model TEXT NOT NULL,
    dim INTEGER NOT NULL,
    vector BLOB NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_memory_embeddings_model ON memory_embeddings(model);

  -- 定期报告（周报 / 月报）：预计算 payload，历史不随数据变动
  CREATE TABLE IF NOT EXISTS reports (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    period_start INTEGER NOT NULL,
    period_end INTEGER NOT NULL,
    room_id TEXT,
    payload_json TEXT NOT NULL DEFAULT '{}',
    message_id TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_reports_period ON reports(kind, period_start, room_id);
  CREATE INDEX IF NOT EXISTS idx_reports_created ON reports(created_at);
`);

// ---------------- FTS5（trigram 支持中文子串检索） ----------------
// 虚拟表创建失败时（极旧 SQLite）自动退化为 LIKE 检索。
export let memoriesFtsAvailable = false;
try {
  db.exec(
    `CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(memory_id UNINDEXED, content, tokenize='trigram');`,
  );
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories BEGIN
      INSERT INTO memories_fts(memory_id, content) VALUES (new.id, new.content);
    END;
    CREATE TRIGGER IF NOT EXISTS memories_au AFTER UPDATE OF content ON memories BEGIN
      UPDATE memories_fts SET content = new.content WHERE memory_id = old.id;
    END;
    CREATE TRIGGER IF NOT EXISTS memories_ad AFTER DELETE ON memories BEGIN
      DELETE FROM memories_fts WHERE memory_id = old.id;
    END;
  `);
  // 升级已有库时补齐索引内容
  db.exec(
    `INSERT INTO memories_fts(memory_id, content)
     SELECT id, content FROM memories WHERE id NOT IN (SELECT memory_id FROM memories_fts)`,
  );
  memoriesFtsAvailable = true;
} catch (err) {
  console.warn('FTS5 不可用，记忆检索退化为 LIKE：', err instanceof Error ? err.message : err);
}

// 旧库兼容迁移：为已存在的表补充权限相关列
function ensureColumn(table: string, column: string, ddl: string): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Row[];
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
  }
}

ensureColumn('agents', 'cli_preset', "TEXT NOT NULL DEFAULT 'custom'");
ensureColumn('agents', 'permission_level', "TEXT NOT NULL DEFAULT 'workspace'");
ensureColumn('agents', 'approval_mode', "TEXT NOT NULL DEFAULT 'risky'");
ensureColumn('agents', 'permission_args', "TEXT NOT NULL DEFAULT ''");
ensureColumn('agents', 'max_runtime_minutes', 'INTEGER NOT NULL DEFAULT 30');
ensureColumn('agents', 'max_output_kb', 'INTEGER NOT NULL DEFAULT 512');
ensureColumn('runs', 'approval_status', "TEXT NOT NULL DEFAULT 'auto'");
ensureColumn('runs', 'approved_at', 'INTEGER');
ensureColumn('runs', 'permission_json', 'TEXT');
ensureColumn('agents', 'permission_relay', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('messages', 'attachments', "TEXT NOT NULL DEFAULT '[]'");
ensureColumn('runs', 'attachments', "TEXT NOT NULL DEFAULT '[]'");
ensureColumn('agents', 'is_secretary', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('agents', 'depth', 'INTEGER NOT NULL DEFAULT 1');
ensureColumn('runs', 'parent_run_id', 'TEXT');
ensureColumn('runs', 'depth', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('runs', 'kind', "TEXT NOT NULL DEFAULT 'chat'");
ensureColumn('rooms', 'kind', "TEXT NOT NULL DEFAULT 'chat'");
ensureColumn('agents', 'agent_role', "TEXT NOT NULL DEFAULT ''");
ensureColumn('agents', 'scope', "TEXT NOT NULL DEFAULT 'room'");
ensureColumn('agents', 'hidden', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('runs', 'origin', "TEXT NOT NULL DEFAULT 'user'");
ensureColumn('runs', 'run_token', 'TEXT');
ensureColumn('runs', 'session_id', 'TEXT');
ensureColumn('runs', 'result', 'TEXT');
ensureColumn('runs', 'priority', 'INTEGER NOT NULL DEFAULT 60');
ensureColumn('runs', 'dedupe_key', 'TEXT');
ensureColumn('runs', 'origin_run_id', 'TEXT');
// Phase 3：基础设施失败码 + 房间可读性
ensureColumn('runs', 'error_code', 'TEXT');
ensureColumn('rooms', 'readable', 'INTEGER NOT NULL DEFAULT 1');
ensureColumn('proactive_settings', 'greeting_enabled', 'INTEGER NOT NULL DEFAULT 1');
ensureColumn('proactive_settings', 'greeting_times', "TEXT NOT NULL DEFAULT '[\"09:00\",\"21:00\"]'");
ensureColumn('proactive_settings', 'companion_enabled', 'INTEGER NOT NULL DEFAULT 1');
ensureColumn('proactive_settings', 'companion_per_day', 'INTEGER NOT NULL DEFAULT 2');
ensureColumn('proactive_settings', 'report_enabled', 'INTEGER NOT NULL DEFAULT 1');
ensureColumn('proactive_settings', 'weekly_report_day', 'INTEGER NOT NULL DEFAULT 1');
ensureColumn('proactive_settings', 'weekly_report_time', "TEXT NOT NULL DEFAULT '09:00'");
ensureColumn('proactive_settings', 'monthly_report_day', 'INTEGER NOT NULL DEFAULT 1');
ensureColumn('proactive_settings', 'monthly_report_time', "TEXT NOT NULL DEFAULT '09:00'");
// Phase 3.5：滚动摘要（会话压缩）
ensureColumn('agent_sessions', 'summary', 'TEXT');
ensureColumn('agent_sessions', 'summary_up_to_message_id', 'TEXT');
ensureColumn('agent_sessions', 'summary_updated_at', 'INTEGER');
ensureColumn('agent_sessions', 'summary_attempts', 'INTEGER NOT NULL DEFAULT 0');
// Phase 4：Bridge Token 只存哈希；token 列迁移后写 retired 占位
ensureColumn('bridges', 'token_hash', 'TEXT');
ensureColumn('bridges', 'token_last4', 'TEXT');
ensureColumn('bridges', 'token_rotated_at', 'INTEGER');
ensureColumn('bridges', 'previous_token_hash', 'TEXT');
ensureColumn('bridges', 'previous_token_expires_at', 'INTEGER');

function hashBridgeToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

/**
 * 迁移旧库的明文 Bridge Token：写入哈希与末 4 位，并把 token 列改成不可猜测的占位。
 * 旧 Bridge 不需要改配置：findByToken 会对收到的 token 做同样的哈希再比对。
 */
function migrateBridgeTokens(): void {
  const rows = db.prepare('SELECT id, token, token_hash FROM bridges').all() as Row[];
  for (const row of rows) {
    if (row.token_hash) continue;
    const legacy = String(row.token ?? '');
    db.prepare('UPDATE bridges SET token_hash=?, token_last4=?, token=? WHERE id=?').run(
      hashBridgeToken(legacy),
      legacy.slice(-4),
      `retired:${String(row.id)}`,
      String(row.id),
    );
  }
}

migrateBridgeTokens();
db.prepare('INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (?, ?)').run(1, Date.now());

// 角色迁移：旧库没有 agent_role，用 is_secretary 推导。
// 子 Agent 无法可靠区分（旧库无来源标记），统一视为 expert；
// 权限守卫以 run.depth / parent role 判断嵌套，不依赖该标记。
const roleMigrated = db.prepare("SELECT value FROM meta WHERE key = 'role_migration_v1'").get() as
  | Row
  | undefined;
if (!roleMigrated) {
  db.prepare(
    "UPDATE agents SET agent_role = 'room_secretary' WHERE is_secretary = 1 AND (agent_role = '' OR agent_role IS NULL)",
  ).run();
  db.prepare("UPDATE agents SET agent_role = 'expert' WHERE agent_role = '' OR agent_role IS NULL").run();
  db.prepare("UPDATE agents SET scope = 'global' WHERE agent_role = 'global_assistant'").run();
  db.prepare("UPDATE agents SET scope = 'room' WHERE agent_role <> 'global_assistant'").run();
  db.prepare("UPDATE rooms SET kind = 'chat' WHERE kind = '' OR kind IS NULL").run();
  db.prepare("INSERT INTO meta (key, value) VALUES ('role_migration_v1', '1')").run();
}

// 一次性迁移：为命令中包含 kscc / claude 的 Agent 开启工具级中继
// （该能力上线前创建的 Agent 默认是关闭的，会导致 CLI 在终端里弹权限框）
const relayMigrated = db.prepare("SELECT value FROM meta WHERE key = 'relay_migration_v2'").get() as
  | Row
  | undefined;
if (!relayMigrated) {
  // 只迁移真正的 CLI 命令，避免把演示脚本（node scripts/demo-agent.mjs）也切到 stream-json
  db.prepare(
    `UPDATE agents SET permission_relay = 1
     WHERE lower(command) LIKE '%kscc%' OR lower(command) LIKE '%claude%'`,
  ).run();
  db.prepare("INSERT INTO meta (key, value) VALUES ('relay_migration_v2', '1')").run();
}

// 一次性迁移：kscc 预设已移除，历史 Agent 统一迁移到 claude 预设
const presetMigrated = db.prepare("SELECT value FROM meta WHERE key = 'cli_preset_migration_v1'").get() as
  | Row
  | undefined;
if (!presetMigrated) {
  db.prepare(
    `UPDATE agents
        SET cli_preset = 'claude',
            command = CASE WHEN lower(command) LIKE '%kscc%' THEN 'claude -p' ELSE command END,
            permission_args = ''
      WHERE cli_preset = 'kscc' OR lower(command) LIKE '%kscc%'`,
  ).run();
  db.prepare("INSERT INTO meta (key, value) VALUES ('cli_preset_migration_v1', '1')").run();
}

export function uid(): string {
  return crypto.randomUUID();
}

export function now(): number {
  return Date.now();
}

export function schemaVersion(): number {
  const row = db.prepare('SELECT MAX(version) AS version FROM schema_migrations').get() as Row | undefined;
  return Number(row?.version ?? 0);
}

/**
 * 立即事务：主动引擎的「领取 → 判断 → 写回」需要跨语句原子性。
 *
 * `BEGIN IMMEDIATE` 在事务开始时就取得写锁（配合 busy_timeout 等待），
 * 避免 WAL 下先读后写时的升级失败。嵌套调用会继承外层事务，
 * 只有最外层负责 COMMIT / ROLLBACK。
 */
let txDepth = 0;

export function withImmediateTx<T>(fn: () => T): T {
  if (txDepth > 0) {
    txDepth += 1;
    try {
      return fn();
    } finally {
      txDepth -= 1;
    }
  }
  db.exec('BEGIN IMMEDIATE');
  txDepth = 1;
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // 事务可能已被 SQLite 自动回滚
    }
    throw err;
  } finally {
    txDepth = 0;
  }
}

function json<T>(value: unknown, fallback: T): T {
  if (typeof value !== 'string' || !value) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

type Row = Record<string, unknown>;

/** 全局作用域角色：总助与主动判断员（Phase 3 维护运行） */
function isGlobalRole(role: AgentRole): boolean {
  return role === 'global_assistant' || role === 'proactive_judge';
}

// ---------------- mappers ----------------
function toRoom(r: Row): Room {
  return {
    id: String(r.id),
    title: String(r.title),
    defaultAgentId: r.default_agent_id ? String(r.default_agent_id) : null,
    kind: (String(r.kind ?? 'chat') as RoomKind) || 'chat',
    readable: Number(r.readable ?? 1) !== 0,
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
  };
}

function toBridge(r: Row): Bridge {
  const lastSeenAt = r.last_seen_at ? Number(r.last_seen_at) : null;
  return {
    id: String(r.id),
    name: String(r.name),
    last4: String(r.token_last4 ?? ''),
    online: lastSeenAt !== null && Date.now() - lastSeenAt < 30_000,
    lastSeenAt,
    createdAt: Number(r.created_at),
  };
}

function toAgent(r: Row, online: boolean): Agent {
  const agentRole = (String(r.agent_role ?? '') as AgentRole) || 'expert';
  return {
    id: String(r.id),
    roomId: String(r.room_id),
    name: String(r.name),
    emoji: String(r.emoji ?? '🤖'),
    color: String(r.color ?? '#5B8DEF'),
    role: String(r.role ?? ''),
    command: String(r.command ?? ''),
    cwd: String(r.cwd ?? ''),
    bridgeId: r.bridge_id ? String(r.bridge_id) : null,
    online,
    status: online ? (String(r.status) as AgentStatus) : 'offline',
    createdAt: Number(r.created_at),
    cliPreset: (String(r.cli_preset ?? 'custom') as Agent['cliPreset']) || 'custom',
    permissionLevel: (String(r.permission_level ?? 'workspace') as Agent['permissionLevel']) || 'workspace',
    approvalMode: (String(r.approval_mode ?? 'risky') as Agent['approvalMode']) || 'risky',
    permissionArgs: String(r.permission_args ?? ''),
    maxRuntimeMinutes: Number(r.max_runtime_minutes ?? 30),
    maxOutputKb: Number(r.max_output_kb ?? 512),
    permissionRelay: Number(r.permission_relay ?? 0) === 1,
    agentRole,
    hidden: Number(r.hidden ?? 0) === 1,
    // 全局角色（总助 / 主动判断员）作用域为 global，其余房间内成员为 room
    scope: isGlobalRole(agentRole) ? 'global' : 'room',
    isSecretary: agentRole === 'room_secretary',
    depth: Number(r.depth ?? 1),
  };
}

function toRun(r: Row): Run {
  return {
    id: String(r.id),
    roomId: String(r.room_id),
    agentId: String(r.agent_id),
    agentName: String(r.agent_name),
    prompt: String(r.prompt),
    status: String(r.status) as RunStatus,
    exitCode: r.exit_code === null || r.exit_code === undefined ? null : Number(r.exit_code),
    error: r.error ? String(r.error) : null,
    errorCode: r.error_code ? (String(r.error_code) as RunErrorCode) : null,
    messageId: r.message_id ? String(r.message_id) : null,
    createdAt: Number(r.created_at),
    startedAt: r.started_at ? Number(r.started_at) : null,
    endedAt: r.ended_at ? Number(r.ended_at) : null,
    approvalStatus: (String(r.approval_status ?? 'auto') as Run['approvalStatus']) || 'auto',
    approvedAt: r.approved_at ? Number(r.approved_at) : null,
    permission: json<Run['permission']>(r.permission_json, null),
    attachments: json<Attachment[]>(r.attachments, []),
    parentRunId: r.parent_run_id ? String(r.parent_run_id) : null,
    depth: Number(r.depth ?? 0),
    kind: (String(r.kind ?? 'chat') as Run['kind']) || 'chat',
    origin: (String(r.origin ?? 'user') as RunOrigin) || 'user',
    sessionId: r.session_id ? String(r.session_id) : null,
    result: r.result ? String(r.result) : null,
    priority: Number(r.priority ?? 60),
    dedupeKey: r.dedupe_key ? String(r.dedupe_key) : null,
    originRunId: r.origin_run_id ? String(r.origin_run_id) : null,
  };
}

function toMessage(r: Row): Message {
  return {
    id: String(r.id),
    roomId: String(r.room_id),
    senderType: String(r.sender_type) as Message['senderType'],
    senderId: r.sender_id ? String(r.sender_id) : null,
    senderName: String(r.sender_name),
    content: String(r.content ?? ''),
    kind: String(r.kind) as MessageKind,
    runId: r.run_id ? String(r.run_id) : null,
    quote: json<QuoteRef | null>(r.quote, null),
    attachments: json<Attachment[]>(r.attachments, []),
    meta: json<Record<string, unknown> | null>(r.meta, null),
    createdAt: Number(r.created_at),
  };
}

function toPermissionRequest(r: Row): PermissionRequest {
  return {
    id: String(r.id),
    runId: String(r.run_id),
    roomId: String(r.room_id),
    agentId: String(r.agent_id),
    agentName: String(r.agent_name),
    toolName: String(r.tool_name),
    toolInput: json<Record<string, unknown>>(r.tool_input, {}),
    status: String(r.status) as PermissionStatus,
    reason: r.reason ? String(r.reason) : null,
    riskyReasons: json<string[]>(r.risky_reasons, []),
    scope: r.scope ? (String(r.scope) as PermissionScope) : null,
    createdAt: Number(r.created_at),
    decidedAt: r.decided_at ? Number(r.decided_at) : null,
  };
}

export interface UploadRecord {
  id: string;
  roomId: string;
  name: string;
  mimeType: string;
  size: number;
  path: string;
  createdAt: number;
}

function toUploadRecord(r: Row): UploadRecord {
  return {
    id: String(r.id),
    roomId: String(r.room_id),
    name: String(r.name),
    mimeType: String(r.mime_type),
    size: Number(r.size),
    path: String(r.path),
    createdAt: Number(r.created_at),
  };
}

function toAttachment(record: UploadRecord): Attachment {
  return {
    id: record.id,
    name: record.name,
    mimeType: record.mimeType,
    size: record.size,
    url: `/api/uploads/${record.id}`,
    createdAt: record.createdAt,
  };
}

function toClarification(r: Row): Clarification {
  return {
    id: String(r.id),
    runId: String(r.run_id),
    roomId: String(r.room_id),
    agentId: String(r.agent_id),
    agentName: String(r.agent_name),
    messageId: r.message_id ? String(r.message_id) : null,
    question: String(r.question),
    options: json<string[]>(r.options, []),
    status: String(r.status) as ClarificationStatus,
    answer: r.answer ? String(r.answer) : null,
    createdAt: Number(r.created_at),
    answeredAt: r.answered_at ? Number(r.answered_at) : null,
  };
}

function toMemory(r: Row): Memory {
  return {
    id: String(r.id),
    scope: (String(r.scope ?? 'global') as MemoryScope) || 'global',
    scopeId: r.scope_id ? String(r.scope_id) : null,
    kind: (String(r.kind ?? 'fact') as MemoryKind) || 'fact',
    content: String(r.content ?? ''),
    importance: Number(r.importance ?? 0.5),
    confidence: Number(r.confidence ?? 0.8),
    sourceType: (String(r.source_type ?? 'user') as MemorySourceType) || 'user',
    sourceId: r.source_id ? String(r.source_id) : null,
    sourceRoomId: r.source_room_id ? String(r.source_room_id) : null,
    sourceAgentId: r.source_agent_id ? String(r.source_agent_id) : null,
    status: (String(r.status ?? 'active') as MemoryStatus) || 'active',
    contentHash: String(r.content_hash ?? ''),
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
    lastUsedAt: r.last_used_at ? Number(r.last_used_at) : null,
  };
}

function toTombstone(r: Row): MemoryTombstone {
  return {
    id: String(r.id),
    memoryId: r.memory_id ? String(r.memory_id) : null,
    contentHash: String(r.content_hash),
    scope: r.scope ? (String(r.scope) as MemoryScope) : null,
    reason: r.reason ? String(r.reason) : null,
    createdAt: Number(r.created_at),
  };
}

function toAgentSessionInfo(r: Row): AgentSessionInfo {
  return {
    agentId: String(r.agent_id),
    roomId: String(r.room_id),
    agentName: String(r.agent_name ?? ''),
    roomName: String(r.room_name ?? ''),
    sessionId: String(r.session_id ?? ''),
    updatedAt: Number(r.updated_at),
    summary: r.summary ? String(r.summary) : null,
    summaryUpdatedAt: r.summary_updated_at ? Number(r.summary_updated_at) : null,
    summaryAttempts: Number(r.summary_attempts ?? 0),
    summaryUpToMessageId: r.summary_up_to_message_id ? String(r.summary_up_to_message_id) : null,
  };
}

function toCommitment(r: Row): Commitment {
  return {
    id: String(r.id),
    owner: String(r.owner ?? ''),
    content: String(r.content),
    dueAt: r.due_at ? Number(r.due_at) : null,
    status: (String(r.status ?? 'open') as CommitmentStatus) || 'open',
    roomId: r.room_id ? String(r.room_id) : null,
    sourceMemoryId: r.source_memory_id ? String(r.source_memory_id) : null,
    createdAt: Number(r.created_at),
    closedAt: r.closed_at ? Number(r.closed_at) : null,
  };
}

function toRoomSummary(r: Row): RoomSummary {
  return {
    roomId: String(r.room_id),
    summary: String(r.summary),
    updatedAt: Number(r.updated_at),
  };
}

function toProposal(r: Row): ActionProposal {
  return {
    id: String(r.id),
    type: String(r.type) as ProposalType,
    status: String(r.status) as ProposalStatus,
    roomId: r.room_id ? String(r.room_id) : null,
    agentId: r.agent_id ? String(r.agent_id) : null,
    payload: json<Record<string, unknown>>(r.payload, {}),
    rationale: String(r.rationale ?? ''),
    risk: (String(r.risk ?? 'low') as RiskLevel) || 'low',
    originRunId: r.origin_run_id ? String(r.origin_run_id) : null,
    createdAt: Number(r.created_at),
    decidedAt: r.decided_at ? Number(r.decided_at) : null,
    executedAt: r.executed_at ? Number(r.executed_at) : null,
    error: r.error ? String(r.error) : null,
  };
}

function toTrustGrant(r: Row): TrustGrant {
  return {
    id: String(r.id),
    roomId: String(r.room_id),
    actionType: String(r.action_type) as ProposalType,
    agentId: r.agent_id ? String(r.agent_id) : null,
    expiresAt: Number(r.expires_at),
    createdAt: Number(r.created_at),
    revokedAt: r.revoked_at ? Number(r.revoked_at) : null,
  };
}

// ---------------- Phase 3 mappers ----------------
export function toAttentionItem(r: Row): AttentionItem {
  return {
    id: String(r.id),
    dedupeKey: String(r.dedupe_key),
    kind: String(r.kind) as AttentionKind,
    priority: (String(r.priority ?? 'P3') as ProactivePriority) || 'P3',
    status: (String(r.status ?? 'open') as AttentionStatus) || 'open',
    roomId: r.room_id ? String(r.room_id) : null,
    roomTitle: r.room_title ? String(r.room_title) : null,
    refId: r.ref_id ? String(r.ref_id) : null,
    title: String(r.title ?? ''),
    detail: String(r.detail ?? ''),
    reason: String(r.reason ?? ''),
    actions: json<ProactiveAction[]>(r.actions_json, []),
    occurrenceCount: Number(r.occurrence_count ?? 1),
    firstSeenAt: Number(r.first_seen_at),
    lastSeenAt: Number(r.last_seen_at),
    cooldownUntil: r.cooldown_until ? Number(r.cooldown_until) : null,
    snoozedUntil: r.snoozed_until ? Number(r.snoozed_until) : null,
    decisionId: r.decision_id ? String(r.decision_id) : null,
    deliveredAt: r.delivered_at ? Number(r.delivered_at) : null,
    resolvedAt: r.resolved_at ? Number(r.resolved_at) : null,
    resolveReason: r.resolve_reason ? String(r.resolve_reason) : null,
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
  };
}

function toProactiveDecision(r: Row): ProactiveDecision {
  return {
    id: String(r.id),
    trigger: (String(r.trigger) as ProactiveTrigger) || 'event',
    checkpointKey: r.checkpoint_key ? String(r.checkpoint_key) : null,
    roomId: r.room_id ? String(r.room_id) : null,
    decision: r.decision ? (String(r.decision) as ProactiveDecisionKind) : null,
    priority: r.priority ? (String(r.priority) as ProactivePriority) : null,
    reason: r.reason ? String(r.reason) : null,
    message: r.message ? String(r.message) : null,
    deferUntil: r.defer_until ? Number(r.defer_until) : null,
    actions: json<ProactiveAction[]>(r.actions_json, []),
    attentionIds: json<string[]>(r.attention_ids, []),
    candidateIds: json<string[]>(r.candidate_ids, []),
    runId: r.run_id ? String(r.run_id) : null,
    attempt: Number(r.attempt ?? 1),
    tokenEstimate: r.token_estimate === null || r.token_estimate === undefined ? null : Number(r.token_estimate),
    status: (String(r.status ?? 'running') as ProactiveDecisionStatus) || 'running',
    errorCode: r.error_code ? String(r.error_code) : null,
    error: r.error ? String(r.error) : null,
    deliveredMessageId: r.delivered_message_id ? String(r.delivered_message_id) : null,
    createdAt: Number(r.created_at),
    evaluatedAt: r.evaluated_at ? Number(r.evaluated_at) : null,
    sentAt: r.sent_at ? Number(r.sent_at) : null,
  };
}

function toSchedule(r: Row): Schedule {
  return {
    id: String(r.id),
    kind: (String(r.kind) as ScheduleKind) || 'checkpoint',
    key: String(r.key),
    runAt: Number(r.run_at),
    timeOfDay: r.time_of_day ? String(r.time_of_day) : null,
    timezone: r.timezone ? String(r.timezone) : null,
    status: (String(r.status ?? 'pending') as ScheduleStatus) || 'pending',
    payload: json<Record<string, unknown> | null>(r.payload_json, null),
    attempt: Number(r.attempt ?? 0),
    error: r.error ? String(r.error) : null,
    lastRunAt: r.last_run_at ? Number(r.last_run_at) : null,
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
  };
}

function toProactiveSettings(r: Row): ProactiveSettings {
  return {
    id: 1,
    level: (String(r.level ?? 'balanced') as ProactiveLevel) || 'balanced',
    checkpoints: json<string[]>(r.checkpoints, ['09:00', '13:00', '18:30']),
    timezone: String(r.timezone ?? 'local'),
    quietEnabled: Number(r.quiet_enabled ?? 1) === 1,
    quietStart: String(r.quiet_start ?? '23:00'),
    quietEnd: String(r.quiet_end ?? '08:00'),
    maxPerHour: Number(r.max_per_hour ?? 5),
    dailyTokenBudget: Number(r.daily_token_budget ?? 100000),
    allowP0BypassQuiet: Number(r.allow_p0_bypass_quiet ?? 0) === 1,
    maxP0BypassPerDay: Number(r.max_p0_bypass_per_day ?? 2),
    paused: Number(r.paused ?? 0) === 1,
    pausedUntil: r.paused_until ? Number(r.paused_until) : null,
    briefingEnabled: Number(r.briefing_enabled ?? 1) === 1,
    greetingEnabled: Number(r.greeting_enabled ?? 1) === 1,
    greetingTimes: json<string[]>(r.greeting_times, ['09:00', '21:00']),
    companionEnabled: Number(r.companion_enabled ?? 1) === 1,
    companionPerDay: Math.min(3, Math.max(1, Number(r.companion_per_day ?? 2))),
    reportEnabled: Number(r.report_enabled ?? 1) === 1,
    weeklyReportDay: Math.min(6, Math.max(0, Number(r.weekly_report_day ?? 1))),
    weeklyReportTime: String(r.weekly_report_time ?? '09:00'),
    monthlyReportDay: Math.min(28, Math.max(1, Number(r.monthly_report_day ?? 1))),
    monthlyReportTime: String(r.monthly_report_time ?? '09:00'),
    retentionDays: Number(r.retention_days ?? 90),
    userActivityGraceSeconds: Number(r.user_activity_grace_seconds ?? 120),
    updatedAt: Number(r.updated_at),
  };
}

function toProactiveFeedback(r: Row): ProactiveFeedback {
  return {
    id: String(r.id),
    attentionId: r.attention_id ? String(r.attention_id) : null,
    decisionId: r.decision_id ? String(r.decision_id) : null,
    signalKind: r.signal_kind ? (String(r.signal_kind) as AttentionKind) : null,
    signalRef: r.signal_ref ? String(r.signal_ref) : null,
    roomId: r.room_id ? String(r.room_id) : null,
    action: String(r.action) as ProactiveFeedbackAction,
    snoozeUntil: r.snooze_until ? Number(r.snooze_until) : null,
    note: r.note ? String(r.note) : null,
    createdAt: Number(r.created_at),
  };
}

// ---------------- rooms ----------------
export const rooms = {
  list(): Room[] {
    return (db.prepare('SELECT * FROM rooms ORDER BY updated_at DESC').all() as Row[]).map(toRoom);
  },
  get(id: string): Room | undefined {
    const row = db.prepare('SELECT * FROM rooms WHERE id = ?').get(id) as Row | undefined;
    return row ? toRoom(row) : undefined;
  },
  create(title: string, kind: RoomKind = 'chat'): Room {
    const id = uid();
    const t = now();
    db.prepare(
      'INSERT INTO rooms (id, title, default_agent_id, kind, readable, created_at, updated_at) VALUES (?,?,?,?,?,?,?)',
    ).run(id, title, null, kind, 1, t, t);
    return this.get(id)!;
  },
  /** 总部房间（kind = global），全库唯一 */
  getGlobal(): Room | undefined {
    const row = db.prepare("SELECT * FROM rooms WHERE kind = 'global' ORDER BY created_at ASC LIMIT 1").get() as
      | Row
      | undefined;
    return row ? toRoom(row) : undefined;
  },
  update(id: string, patch: { title?: string; defaultAgentId?: string | null; readable?: boolean }): Room | undefined {
    const cur = this.get(id);
    if (!cur) return undefined;
    const next = {
      title: patch.title ?? cur.title,
      defaultAgentId: patch.defaultAgentId === undefined ? cur.defaultAgentId : patch.defaultAgentId,
      readable: patch.readable === undefined ? cur.readable : patch.readable,
    };
    db.prepare('UPDATE rooms SET title=?, default_agent_id=?, readable=?, updated_at=? WHERE id=?').run(
      next.title,
      next.defaultAgentId,
      next.readable ? 1 : 0,
      now(),
      id,
    );
    return this.get(id);
  },
  touch(id: string): void {
    db.prepare('UPDATE rooms SET updated_at=? WHERE id=?').run(now(), id);
  },
  remove(id: string): void {
    // 提案/信任与运行、房间绑定，先清理，避免留下孤儿目标
    db.prepare('DELETE FROM trust_grants WHERE room_id = ?').run(id);
    db.prepare(
      'DELETE FROM action_proposals WHERE room_id = ? OR origin_run_id IN (SELECT id FROM runs WHERE room_id = ?)',
    ).run(id, id);
    db.prepare('DELETE FROM messages WHERE room_id = ?').run(id);
    db.prepare('DELETE FROM runs WHERE room_id = ?').run(id);
    db.prepare('DELETE FROM agent_sessions WHERE room_id = ?').run(id);
    db.prepare('DELETE FROM commitments WHERE room_id = ?').run(id);
    db.prepare('DELETE FROM room_summaries WHERE room_id = ?').run(id);
    // Phase 3：关注项 / 决策 / 反馈与房间绑定，级联清理避免孤儿
    db.prepare('DELETE FROM attention_items WHERE room_id = ?').run(id);
    db.prepare('DELETE FROM proactive_decisions WHERE room_id = ?').run(id);
    db.prepare('DELETE FROM proactive_feedback WHERE room_id = ?').run(id);
    db.prepare('DELETE FROM agents WHERE room_id = ?').run(id);
    db.prepare('DELETE FROM rooms WHERE id = ?').run(id);
  },
};

// ---------------- bridges ----------------
export const bridges = {
  list(): Bridge[] {
    return (db.prepare('SELECT * FROM bridges ORDER BY created_at ASC').all() as Row[]).map(toBridge);
  },
  get(id: string): Bridge | undefined {
    const row = db.prepare('SELECT * FROM bridges WHERE id = ?').get(id) as Row | undefined;
    return row ? toBridge(row) : undefined;
  },
  findByToken(token: string): Bridge | undefined {
    // 占位值不可用于鉴权；其余 token 一律先哈希再比对。
    if (!token || token.startsWith('retired:')) return undefined;
    const hash = hashBridgeToken(token);
    const row = db
      .prepare(
        `SELECT * FROM bridges
         WHERE token_hash = ?
            OR (previous_token_hash = ? AND previous_token_expires_at > ?)`,
      )
      .get(hash, hash, now()) as Row | undefined;
    return row ? toBridge(row) : undefined;
  },
  create(name: string, seedToken?: string): { bridge: Bridge; token: string } {
    const token = seedToken?.trim() || crypto.randomBytes(24).toString('hex');
    const id = uid();
    db.prepare(
      `INSERT INTO bridges
        (id, name, token, token_hash, token_last4, created_at, last_seen_at)
       VALUES (?,?,?,?,?,?,NULL)`,
    ).run(id, name, `retired:${id}`, hashBridgeToken(token), token.slice(-4), now());
    return { bridge: this.get(id)!, token };
  },
  rotate(id: string): { bridge: Bridge; token: string; previousTokenExpiresAt: number } | undefined {
    const existing = db.prepare('SELECT * FROM bridges WHERE id = ?').get(id) as Row | undefined;
    if (!existing) return undefined;
    const token = crypto.randomBytes(24).toString('hex');
    const previousTokenExpiresAt = now() + 5 * 60_000;
    db.prepare(
      `UPDATE bridges
       SET previous_token_hash = token_hash,
           previous_token_expires_at = ?,
           token_hash = ?,
           token_last4 = ?,
           token_rotated_at = ?
       WHERE id = ?`,
    ).run(previousTokenExpiresAt, hashBridgeToken(token), token.slice(-4), now(), id);
    return { bridge: this.get(id)!, token, previousTokenExpiresAt };
  },
  touch(id: string): void {
    db.prepare('UPDATE bridges SET last_seen_at=? WHERE id=?').run(now(), id);
  },
  markOffline(id: string): void {
    db.prepare('UPDATE bridges SET last_seen_at=NULL WHERE id=?').run(id);
  },
  remove(id: string): void {
    db.prepare('UPDATE agents SET bridge_id=NULL WHERE bridge_id=?').run(id);
    db.prepare('DELETE FROM bridges WHERE id=?').run(id);
  },
};

/** Agent 的在线状态取决于其绑定的 Bridge 是否在线 */
function bridgeOnline(bridgeId: string | null): boolean {
  if (!bridgeId) return false;
  return bridges.get(bridgeId)?.online ?? false;
}

// ---------------- 应用级键值（VAPID 等） ----------------
export const appMeta = {
  get(key: string): string | undefined {
    const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as Row | undefined;
    return row ? String(row.value) : undefined;
  },
  set(key: string, value: string): void {
    db.prepare(
      'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    ).run(key, value);
  },
};

// ---------------- Web Push 订阅 ----------------
export interface PushSubscriptionRecord {
  id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  createdAt: number;
}

export const pushSubscriptions = {
  list(): PushSubscriptionRecord[] {
    const rows = db.prepare('SELECT * FROM push_subscriptions ORDER BY created_at ASC').all() as Row[];
    return rows.map((row) => ({
      id: String(row.id),
      endpoint: String(row.endpoint),
      p256dh: String(row.p256dh),
      auth: String(row.auth),
      createdAt: Number(row.created_at),
    }));
  },
  upsert(endpoint: string, p256dh: string, auth: string): void {
    const id = uid();
    db.prepare(
      `INSERT INTO push_subscriptions (id, endpoint, p256dh, auth, created_at, last_seen_at)
       VALUES (?,?,?,?,?,?)
       ON CONFLICT(endpoint) DO UPDATE SET
         p256dh = excluded.p256dh,
         auth = excluded.auth,
         last_seen_at = excluded.last_seen_at`,
    ).run(id, endpoint, p256dh, auth, now(), now());
  },
  remove(endpoint: string): void {
    db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?').run(endpoint);
  },
};

// ---------------- 已读游标 ----------------
export const readCursors = {
  mark(clientId: string, roomId: string, messageId: string, createdAt: number): void {
    db.prepare(
      `INSERT INTO read_cursors (client_id, room_id, last_message_id, last_created_at, updated_at)
       VALUES (?,?,?,?,?)
       ON CONFLICT(client_id, room_id) DO UPDATE SET
         last_message_id = excluded.last_message_id,
         last_created_at = excluded.last_created_at,
         updated_at = excluded.updated_at`,
    ).run(clientId, roomId, messageId, createdAt, now());
  },
  unread(clientId: string): { total: number; rooms: Record<string, number> } {
    const roomRows = db.prepare('SELECT DISTINCT room_id FROM messages').all() as Row[];
    const cursorStmt = db.prepare(
      'SELECT last_created_at, last_message_id FROM read_cursors WHERE client_id = ? AND room_id = ?',
    );
    const countStmt = db.prepare(
      `SELECT COUNT(*) AS count FROM messages
       WHERE room_id = ?
         AND (created_at > ? OR (created_at = ? AND id > ?))`,
    );
    const rooms: Record<string, number> = {};
    let total = 0;
    for (const row of roomRows) {
      const roomId = String(row.room_id);
      const cursor = cursorStmt.get(clientId, roomId) as Row | undefined;
      const lastCreatedAt = cursor ? Number(cursor.last_created_at ?? 0) : 0;
      const lastMessageId = cursor ? String(cursor.last_message_id ?? '') : '';
      const count = Number(
        (countStmt.get(roomId, lastCreatedAt, lastCreatedAt, lastMessageId) as Row | undefined)?.count ?? 0,
      );
      if (count > 0) {
        rooms[roomId] = count;
        total += count;
      }
    }
    return { total, rooms };
  },
};

// ---------------- agents ----------------
export const agents = {
  list(roomId: string): Agent[] {
    return (
      db
        .prepare('SELECT * FROM agents WHERE room_id = ? AND hidden = 0 ORDER BY created_at ASC')
        .all(roomId) as Row[]
    ).map((r) => toAgent(r, bridgeOnline(r.bridge_id ? String(r.bridge_id) : null)));
  },
  /** 含隐藏 Agent（记忆整理员等内部角色） */
  listAll(roomId: string): Agent[] {
    return (db.prepare('SELECT * FROM agents WHERE room_id = ? ORDER BY created_at ASC').all(roomId) as Row[]).map(
      (r) => toAgent(r, bridgeOnline(r.bridge_id ? String(r.bridge_id) : null)),
    );
  },
  get(id: string): Agent | undefined {
    const row = db.prepare('SELECT * FROM agents WHERE id = ?').get(id) as Row | undefined;
    if (!row) return undefined;
    return toAgent(row, bridgeOnline(row.bridge_id ? String(row.bridge_id) : null));
  },
  /** 获取原始 Agent（不计算 online），供内部调度使用 */
  raw(id: string): Agent | undefined {
    const row = db.prepare('SELECT * FROM agents WHERE id = ?').get(id) as Row | undefined;
    if (!row) return undefined;
    return toAgent(row, false);
  },
  findByName(roomId: string, name: string): Agent | undefined {
    const row = db
      .prepare('SELECT * FROM agents WHERE room_id = ? AND name = ? AND hidden = 0 LIMIT 1')
      .get(roomId, name) as Row | undefined;
    return row ? this.get(String(row.id)) : undefined;
  },
  create(a: {
    roomId: string;
    name: string;
    emoji?: string;
    color?: string;
    role?: string;
    command: string;
    cwd?: string;
    bridgeId?: string | null;
    status?: AgentStatus;
    cliPreset?: Agent['cliPreset'];
    permissionLevel?: Agent['permissionLevel'];
    approvalMode?: Agent['approvalMode'];
    permissionArgs?: string;
    maxRuntimeMinutes?: number;
    maxOutputKb?: number;
    permissionRelay?: boolean;
    isSecretary?: boolean;
    agentRole?: AgentRole;
    hidden?: boolean;
    depth?: number;
  }): Agent {
    const id = uid();
    const agentRole: AgentRole = a.agentRole ?? (a.isSecretary ? 'room_secretary' : 'expert');
    const isSecretary = agentRole === 'room_secretary';
    const scope = isGlobalRole(agentRole) ? 'global' : 'room';
    db.prepare(
      `INSERT INTO agents (id, room_id, name, emoji, color, role, command, cwd, bridge_id, status,
        cli_preset, permission_level, approval_mode, permission_args, max_runtime_minutes, max_output_kb,
        permission_relay, is_secretary, agent_role, scope, hidden, depth, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      id,
      a.roomId,
      a.name,
      a.emoji ?? '🤖',
      a.color ?? '#5B8DEF',
      a.role ?? '',
      a.command,
      a.cwd ?? '',
      a.bridgeId ?? null,
      a.status ?? 'idle',
      a.cliPreset ?? 'custom',
      a.permissionLevel ?? 'workspace',
      a.approvalMode ?? 'risky',
      a.permissionArgs ?? '',
      a.maxRuntimeMinutes ?? 30,
      a.maxOutputKb ?? 512,
      a.permissionRelay ? 1 : 0,
      isSecretary ? 1 : 0,
      agentRole,
      scope,
      a.hidden ? 1 : 0,
      a.depth ?? 1,
      now(),
    );
    return this.get(id)!;
  },
  update(
    id: string,
    patch: Partial<{
      name: string;
      emoji: string;
      color: string;
      role: string;
      command: string;
      cwd: string;
      bridgeId: string | null;
      status: AgentStatus;
      cliPreset: Agent['cliPreset'];
      permissionLevel: Agent['permissionLevel'];
      approvalMode: Agent['approvalMode'];
      permissionArgs: string;
      maxRuntimeMinutes: number;
      maxOutputKb: number;
      permissionRelay: boolean;
      isSecretary: boolean;
      agentRole: AgentRole;
      hidden: boolean;
      depth: number;
    }>,
  ): Agent | undefined {
    const cur = this.raw(id);
    if (!cur) return undefined;
    const next = {
      ...cur,
      ...patch,
      bridgeId: patch.bridgeId === undefined ? cur.bridgeId : patch.bridgeId,
    };
    const agentRole: AgentRole = next.agentRole;
    const isSecretary = agentRole === 'room_secretary';
    const scope = isGlobalRole(agentRole) ? 'global' : 'room';
    db.prepare(
      `UPDATE agents SET name=?, emoji=?, color=?, role=?, command=?, cwd=?, bridge_id=?, status=?,
        cli_preset=?, permission_level=?, approval_mode=?, permission_args=?, max_runtime_minutes=?, max_output_kb=?,
        permission_relay=?, is_secretary=?, agent_role=?, scope=?, hidden=?, depth=? WHERE id=?`,
    ).run(
      next.name,
      next.emoji,
      next.color,
      next.role,
      next.command,
      next.cwd,
      next.bridgeId,
      next.status,
      next.cliPreset,
      next.permissionLevel,
      next.approvalMode,
      next.permissionArgs,
      next.maxRuntimeMinutes,
      next.maxOutputKb,
      next.permissionRelay ? 1 : 0,
      isSecretary ? 1 : 0,
      agentRole,
      scope,
      next.hidden ? 1 : 0,
      next.depth,
      id,
    );
    return this.get(id);
  },
  setStatus(id: string, status: AgentStatus): Agent | undefined {
    db.prepare('UPDATE agents SET status=? WHERE id=?').run(status, id);
    return this.get(id);
  },
  remove(id: string): void {
    // 目标 Agent 删除后，相关提案与信任授权随之失效，避免孤儿数据
    db.prepare('DELETE FROM trust_grants WHERE agent_id = ?').run(id);
    db.prepare('DELETE FROM action_proposals WHERE agent_id = ?').run(id);
    db.prepare('DELETE FROM agent_sessions WHERE agent_id = ?').run(id);
    db.prepare('DELETE FROM agents WHERE id = ?').run(id);
  },
};

// ---------------- runs ----------------
export const runs = {
  list(roomId: string, limit = 30): Run[] {
    return (
      db.prepare('SELECT * FROM runs WHERE room_id = ? ORDER BY created_at DESC LIMIT ?').all(roomId, limit) as Row[]
    ).map(toRun);
  },
  /** 用户可见的运行（隐藏维护运行） */
  listVisible(roomId: string, limit = 30): Run[] {
    return (
      db
        .prepare("SELECT * FROM runs WHERE room_id = ? AND kind <> 'maintenance' ORDER BY created_at DESC LIMIT ?")
        .all(roomId, limit) as Row[]
    ).map(toRun);
  },
  get(id: string): Run | undefined {
    const row = db.prepare('SELECT * FROM runs WHERE id = ?').get(id) as Row | undefined;
    return row ? toRun(row) : undefined;
  },
  create(r: {
    roomId: string;
    agentId: string;
    agentName: string;
    prompt: string;
    status?: RunStatus;
    approvalStatus?: Run['approvalStatus'];
    errorCode?: RunErrorCode | null;
    permission?: Run['permission'];
    attachments?: Attachment[];
    parentRunId?: string | null;
    depth?: number;
    kind?: Run['kind'];
    origin?: RunOrigin;
    priority?: number;
    dedupeKey?: string | null;
    originRunId?: string | null;
  }): Run {
    const id = uid();
    db.prepare(
      'INSERT INTO runs (id, room_id, agent_id, agent_name, prompt, status, exit_code, error, error_code, message_id, approval_status, approved_at, permission_json, attachments, parent_run_id, depth, kind, origin, run_token, session_id, result, priority, dedupe_key, origin_run_id, created_at, started_at, ended_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    ).run(
      id,
      r.roomId,
      r.agentId,
      r.agentName,
      r.prompt,
      r.status ?? 'queued',
      null,
      null,
      r.errorCode ?? null,
      null,
      r.approvalStatus ?? 'auto',
      null,
      r.permission ? JSON.stringify(r.permission) : null,
      JSON.stringify(r.attachments ?? []),
      r.parentRunId ?? null,
      r.depth ?? 0,
      r.kind ?? 'chat',
      r.origin ?? 'user',
      crypto.randomBytes(24).toString('hex'),
      null,
      null,
      r.priority ?? 60,
      r.dedupeKey ?? null,
      r.originRunId ?? null,
      now(),
      null,
      null,
    );
    return this.get(id)!;
  },
  /** 运行专属令牌：只交给该运行的子进程，避免 Bridge Token 外泄后冒充其他运行 */
  token(id: string): string | null {
    const row = db.prepare('SELECT run_token FROM runs WHERE id = ?').get(id) as Row | undefined;
    return row && row.run_token ? String(row.run_token) : null;
  },
  /** 常量时间校验运行令牌 */
  tokenOk(id: string, token: string): boolean {
    if (!token) return false;
    const expected = this.token(id);
    if (!expected) return false;
    const a = Buffer.from(expected);
    const b = Buffer.from(token);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  },
  update(
    id: string,
    patch: Partial<{
      status: RunStatus;
      exitCode: number | null;
      error: string | null;
      errorCode: RunErrorCode | null;
      messageId: string | null;
      startedAt: number | null;
      endedAt: number | null;
      approvalStatus: Run['approvalStatus'];
      approvedAt: number | null;
      permission: Run['permission'];
      sessionId: string | null;
      result: string | null;
      priority: number;
      dedupeKey: string | null;
      originRunId: string | null;
    }>,
  ): Run | undefined {
    const cur = this.get(id);
    if (!cur) return undefined;
    const next = {
      ...cur,
      ...patch,
      exitCode: patch.exitCode === undefined ? cur.exitCode : patch.exitCode,
      error: patch.error === undefined ? cur.error : patch.error,
      errorCode: patch.errorCode === undefined ? cur.errorCode : patch.errorCode,
      messageId: patch.messageId === undefined ? cur.messageId : patch.messageId,
      startedAt: patch.startedAt === undefined ? cur.startedAt : patch.startedAt,
      endedAt: patch.endedAt === undefined ? cur.endedAt : patch.endedAt,
      approvalStatus: patch.approvalStatus === undefined ? cur.approvalStatus : patch.approvalStatus,
      approvedAt: patch.approvedAt === undefined ? cur.approvedAt : patch.approvedAt,
      permission: patch.permission === undefined ? cur.permission : patch.permission,
      sessionId: patch.sessionId === undefined ? cur.sessionId : patch.sessionId,
      result: patch.result === undefined ? cur.result : patch.result,
      priority: patch.priority === undefined ? cur.priority : patch.priority,
      dedupeKey: patch.dedupeKey === undefined ? cur.dedupeKey : patch.dedupeKey,
      originRunId: patch.originRunId === undefined ? cur.originRunId : patch.originRunId,
    };
    db.prepare(
      'UPDATE runs SET status=?, exit_code=?, error=?, error_code=?, message_id=?, approval_status=?, approved_at=?, permission_json=?, started_at=?, ended_at=?, session_id=?, result=?, priority=?, dedupe_key=?, origin_run_id=? WHERE id=?',
    ).run(
      next.status,
      next.exitCode,
      next.error,
      next.errorCode,
      next.messageId,
      next.approvalStatus,
      next.approvedAt,
      next.permission ? JSON.stringify(next.permission) : null,
      next.startedAt,
      next.endedAt,
      next.sessionId,
      next.result,
      next.priority,
      next.dedupeKey,
      next.originRunId,
      id,
    );
    return this.get(id);
  },
  /** 某个 Agent 尚未结束的运行（含排队与待审批） */
  openByAgent(agentId: string): Run[] {
    return (
      db
        .prepare(
          "SELECT * FROM runs WHERE agent_id = ? AND status IN ('queued','running','pending_approval') ORDER BY created_at ASC",
        )
        .all(agentId) as Row[]
    ).map(toRun);
  },
  countQueuedByAgent(agentId: string): number {
    const row = db
      .prepare("SELECT COUNT(*) AS count FROM runs WHERE agent_id = ? AND status = 'queued'")
      .get(agentId) as Row;
    return Number(row?.count ?? 0);
  },
  countQueuedGlobal(): number {
    const row = db.prepare("SELECT COUNT(*) AS count FROM runs WHERE status = 'queued'").get() as Row;
    return Number(row?.count ?? 0);
  },
  /** 按「优先级 + 老化」选取下一个排队任务 */
  nextQueuedForAgent(agentId: string, nowTs: number): Run | undefined {
    const row = db
      .prepare(
        `SELECT * FROM runs
         WHERE agent_id = ? AND status = 'queued'
         ORDER BY (priority + MIN(30.0, ((? - created_at) / 60000.0) / 10.0)) DESC, created_at ASC
         LIMIT 1`,
      )
      .get(agentId, nowTs) as Row | undefined;
    return row ? toRun(row) : undefined;
  },
  /** 原子占用：只有 queued 才能变成 running */
  claim(id: string, nowTs: number): Run | undefined {
    const result = db
      .prepare(
        "UPDATE runs SET status = 'running', started_at = ?, ended_at = NULL, exit_code = NULL, error = NULL, error_code = NULL WHERE id = ? AND status = 'queued'",
      )
      .run(nowTs, id);
    if (!Number(result.changes ?? 0)) return undefined;
    return this.get(id);
  },
  /** 查找同任务键的活跃运行；excludeRunId 用于委派时排除父运行自身 */
  findActiveByDedupe(key: string | null, excludeRunId?: string | null): Run | undefined {
    if (!key) return undefined;
    const row = db
      .prepare(
        `SELECT * FROM runs
         WHERE dedupe_key = ? AND kind <> 'maintenance'
           AND status IN ('queued','running','pending_approval')
           AND (? IS NULL OR id <> ?)
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(key, excludeRunId ?? null, excludeRunId ?? null) as Row | undefined;
    return row ? toRun(row) : undefined;
  },
  /** 房间内所有未结束的运行（删除房间时使用，不能只取最近 N 条） */
  openByRoom(roomId: string): Run[] {
    return (
      db
        .prepare(
          "SELECT * FROM runs WHERE room_id = ? AND status IN ('queued','running','pending_approval') ORDER BY created_at ASC",
        )
        .all(roomId) as Row[]
    ).map(toRun);
  },
  /** Bridge 上线后，拉取分配给其 Agent 的排队任务 */
  queuedForBridge(bridgeId: string): Run[] {
    return (
      db
        .prepare(
          "SELECT r.* FROM runs r JOIN agents a ON a.id = r.agent_id WHERE r.status = 'queued' AND a.bridge_id = ? ORDER BY r.created_at ASC",
        )
        .all(bridgeId) as Row[]
    ).map(toRun);
  },
  runningForBridge(bridgeId: string): Run[] {
    return (
      db
        .prepare(
          "SELECT r.* FROM runs r JOIN agents a ON a.id = r.agent_id WHERE r.status = 'running' AND a.bridge_id = ?",
        )
        .all(bridgeId) as Row[]
    ).map(toRun);
  },
  listChildren(parentRunId: string): Run[] {
    return (
      db.prepare('SELECT * FROM runs WHERE parent_run_id = ? ORDER BY created_at ASC').all(parentRunId) as Row[]
    ).map(toRun);
  },
  countChildren(parentRunId: string): number {
    const row = db
      .prepare('SELECT COUNT(*) AS count FROM runs WHERE parent_run_id = ?')
      .get(parentRunId) as Row | undefined;
    return Number(row?.count ?? 0);
  },
};

// ---------------- messages ----------------
export const messages = {
  list(roomId: string, limit = 300): Message[] {
    const rows = db
      .prepare(
        'SELECT * FROM (SELECT * FROM messages WHERE room_id = ? ORDER BY created_at DESC LIMIT ?) ORDER BY created_at ASC',
      )
      .all(roomId, limit) as Row[];
    return rows.map(toMessage);
  },
  /** 向前翻历史：复合游标 (created_at, id)，返回升序消息与下一页游标 */
  listPage(
    roomId: string,
    options: { beforeCreatedAt?: number | null; beforeId?: string | null; limit?: number } = {},
  ): { messages: Message[]; nextCursor: string | null; hasMore: boolean } {
    const limit = Math.min(200, Math.max(1, Math.floor(options.limit ?? 50)));
    const fetchLimit = limit + 1;
    const beforeCreatedAt = options.beforeCreatedAt ?? null;
    const beforeId = options.beforeId ?? null;
    const rows =
      beforeCreatedAt !== null && beforeId
        ? (db
            .prepare(
              `SELECT * FROM messages
               WHERE room_id = ?
                 AND (created_at < ? OR (created_at = ? AND id < ?))
               ORDER BY created_at DESC, id DESC
               LIMIT ?`,
            )
            .all(roomId, beforeCreatedAt, beforeCreatedAt, beforeId, fetchLimit) as Row[])
        : (db
            .prepare(
              'SELECT * FROM messages WHERE room_id = ? ORDER BY created_at DESC, id DESC LIMIT ?',
            )
            .all(roomId, fetchLimit) as Row[]);
    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const oldest = pageRows[pageRows.length - 1];
    return {
      messages: pageRows.reverse().map(toMessage),
      nextCursor: oldest ? `${Number(oldest.created_at)}_${String(oldest.id)}` : null,
      hasMore,
    };
  },
  get(id: string): Message | undefined {
    const row = db.prepare('SELECT * FROM messages WHERE id = ?').get(id) as Row | undefined;
    return row ? toMessage(row) : undefined;
  },
  create(m: {
    roomId: string;
    senderType: Message['senderType'];
    senderId: string | null;
    senderName: string;
    content?: string;
    kind?: MessageKind;
    runId?: string | null;
    quote?: QuoteRef | null;
    attachments?: Attachment[];
    meta?: Record<string, unknown> | null;
  }): Message {
    const id = uid();
    db.prepare(
      'INSERT INTO messages (id, room_id, sender_type, sender_id, sender_name, content, kind, run_id, quote, attachments, meta, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
    ).run(
      id,
      m.roomId,
      m.senderType,
      m.senderId,
      m.senderName,
      m.content ?? '',
      m.kind ?? 'chat',
      m.runId ?? null,
      m.quote ? JSON.stringify(m.quote) : null,
      JSON.stringify(m.attachments ?? []),
      m.meta ? JSON.stringify(m.meta) : null,
      now(),
    );
    rooms.touch(m.roomId);
    return this.get(id)!;
  },
  update(id: string, patch: { content?: string; meta?: Record<string, unknown> | null }): Message | undefined {
    const cur = this.get(id);
    if (!cur) return undefined;
    const next = { ...cur, ...patch };
    db.prepare('UPDATE messages SET content=?, meta=? WHERE id=?').run(
      next.content,
      next.meta ? JSON.stringify(next.meta) : null,
      id,
    );
    return this.get(id);
  },
  /** 摘要统计：某条消息之后（不含）的聊天/日志消息字符数，排除系统消息 */
  countSummaryChars(roomId: string, afterMessageId: string | null): { chars: number; count: number } {
    const after = afterMessageId ? this.get(afterMessageId)?.createdAt ?? 0 : 0;
    const row = db
      .prepare(
        `SELECT COALESCE(SUM(LENGTH(content)), 0) AS chars, COUNT(*) AS count
         FROM messages
         WHERE room_id = ? AND created_at > ? AND kind IN ('chat', 'log')`,
      )
      .get(roomId, after) as Row | undefined;
    return { chars: Number(row?.chars ?? 0), count: Number(row?.count ?? 0) };
  },
  /** 摘要输入：某条消息之后最近的聊天/日志消息（按时间正序） */
  listForSummary(roomId: string, afterMessageId: string | null, limit = 120): Message[] {
    const after = afterMessageId ? this.get(afterMessageId)?.createdAt ?? 0 : 0;
    const rows = db
      .prepare(
        `SELECT * FROM (
           SELECT * FROM messages
           WHERE room_id = ? AND created_at > ? AND kind IN ('chat', 'log')
           ORDER BY created_at DESC LIMIT ?
         ) ORDER BY created_at ASC`,
      )
      .all(roomId, after, limit) as Row[];
    return rows.map(toMessage);
  },
};

// ---------------- permission requests ----------------
export const permissionRequests = {
  create(r: {
    runId: string;
    roomId: string;
    agentId: string;
    agentName: string;
    toolName: string;
    toolInput: Record<string, unknown>;
    status: PermissionStatus;
    reason?: string | null;
    riskyReasons?: string[];
    scope?: PermissionScope | null;
  }): PermissionRequest {
    const id = uid();
    db.prepare(
      `INSERT INTO permission_requests (id, run_id, room_id, agent_id, agent_name, tool_name, tool_input, status,
        reason, risky_reasons, scope, created_at, decided_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      id,
      r.runId,
      r.roomId,
      r.agentId,
      r.agentName,
      r.toolName,
      JSON.stringify(r.toolInput ?? {}),
      r.status,
      r.reason ?? null,
      JSON.stringify(r.riskyReasons ?? []),
      r.scope ?? null,
      now(),
      r.status === 'pending' ? null : now(),
    );
    return this.get(id)!;
  },
  get(id: string): PermissionRequest | undefined {
    const row = db.prepare('SELECT * FROM permission_requests WHERE id = ?').get(id) as Row | undefined;
    return row ? toPermissionRequest(row) : undefined;
  },
  update(
    id: string,
    patch: Partial<{
      status: PermissionStatus;
      reason: string | null;
      scope: PermissionScope | null;
      decidedAt: number | null;
    }>,
  ): PermissionRequest | undefined {
    const cur = this.get(id);
    if (!cur) return undefined;
    const next = { ...cur, ...patch };
    db.prepare(
      'UPDATE permission_requests SET status=?, reason=?, scope=?, decided_at=? WHERE id=?',
    ).run(next.status, next.reason, next.scope, next.decidedAt, id);
    return this.get(id);
  },
  listPending(roomId: string): PermissionRequest[] {
    return (
      db
        .prepare("SELECT * FROM permission_requests WHERE room_id = ? AND status = 'pending' ORDER BY created_at ASC")
        .all(roomId) as Row[]
    ).map(toPermissionRequest);
  },
  listByRun(runId: string): PermissionRequest[] {
    return (
      db.prepare('SELECT * FROM permission_requests WHERE run_id = ? ORDER BY created_at ASC').all(runId) as Row[]
    ).map(toPermissionRequest);
  },
  /** 结束运行时，将未决请求置为过期 */
  expirePendingForRun(runId: string, reason = '运行已结束'): PermissionRequest[] {
    const pending = (
      db
        .prepare("SELECT * FROM permission_requests WHERE run_id = ? AND status = 'pending'")
        .all(runId) as Row[]
    ).map(toPermissionRequest);
    const updated: PermissionRequest[] = [];
    for (const item of pending) {
      const next = this.update(item.id, {
        status: 'expired',
        reason,
        decidedAt: now(),
      });
      if (next) updated.push(next);
    }
    return updated;
  },
};

// ---------------- uploads ----------------
export const uploads = {
  create(u: { roomId: string; name: string; mimeType: string; size: number; path: string }): Attachment {
    const id = uid();
    db.prepare(
      'INSERT INTO uploads (id, room_id, name, mime_type, size, path, created_at) VALUES (?,?,?,?,?,?,?)',
    ).run(id, u.roomId, u.name, u.mimeType, u.size, u.path, now());
    return toAttachment(this.getRecord(id)!);
  },
  getRecord(id: string): UploadRecord | undefined {
    const row = db.prepare('SELECT * FROM uploads WHERE id = ?').get(id) as Row | undefined;
    return row ? toUploadRecord(row) : undefined;
  },
  listByIds(ids: string[]): UploadRecord[] {
    if (!ids.length) return [];
    const placeholders = ids.map(() => '?').join(',');
    return (db.prepare(`SELECT * FROM uploads WHERE id IN (${placeholders})`).all(...ids) as Row[]).map(
      toUploadRecord,
    );
  },
  listOlderThan(cutoff: number): UploadRecord[] {
    return (db.prepare('SELECT * FROM uploads WHERE created_at < ?').all(cutoff) as Row[]).map(toUploadRecord);
  },
  toAttachment(record: UploadRecord): Attachment {
    return toAttachment(record);
  },
  cleanupOlderThan(cutoff: number): number {
    const result = db.prepare('DELETE FROM uploads WHERE created_at < ?').run(cutoff);
    return Number(result.changes ?? 0);
  },
};

// ---------------- clarifications ----------------
export const clarifications = {
  create(r: {
    runId: string;
    roomId: string;
    agentId: string;
    agentName: string;
    messageId?: string | null;
    question: string;
    options?: string[];
  }): Clarification {
    const id = uid();
    db.prepare(
      'INSERT INTO clarifications (id, run_id, room_id, agent_id, agent_name, message_id, question, options, status, answer, created_at, answered_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
    ).run(
      id,
      r.runId,
      r.roomId,
      r.agentId,
      r.agentName,
      r.messageId ?? null,
      r.question,
      JSON.stringify(r.options ?? []),
      'pending',
      null,
      now(),
      null,
    );
    return this.get(id)!;
  },
  get(id: string): Clarification | undefined {
    const row = db.prepare('SELECT * FROM clarifications WHERE id = ?').get(id) as Row | undefined;
    return row ? toClarification(row) : undefined;
  },
  update(
    id: string,
    patch: Partial<{
      status: ClarificationStatus;
      answer: string | null;
      answeredAt: number | null;
      messageId: string | null;
    }>,
  ): Clarification | undefined {
    const cur = this.get(id);
    if (!cur) return undefined;
    const next = { ...cur, ...patch };
    db.prepare(
      'UPDATE clarifications SET status=?, answer=?, answered_at=?, message_id=? WHERE id=?',
    ).run(next.status, next.answer, next.answeredAt, next.messageId, id);
    return this.get(id);
  },
  listPending(roomId: string): Clarification[] {
    return (
      db
        .prepare("SELECT * FROM clarifications WHERE room_id = ? AND status = 'pending' ORDER BY created_at ASC")
        .all(roomId) as Row[]
    ).map(toClarification);
  },
  expirePendingForRun(runId: string): Clarification[] {
    const pending = (
      db
        .prepare("SELECT * FROM clarifications WHERE run_id = ? AND status = 'pending'")
        .all(runId) as Row[]
    ).map(toClarification);
    const updated: Clarification[] = [];
    for (const item of pending) {
      const next = this.update(item.id, { status: 'expired', answeredAt: now() });
      if (next) updated.push(next);
    }
    return updated;
  },
};

// ---------------- audit ----------------
export interface AuditEntry {
  id: string;
  actorType: 'user' | 'agent' | 'system';
  actorId: string | null;
  action: string;
  target: string | null;
  detail: Record<string, unknown> | null;
  createdAt: number;
}

function toAudit(r: Row): AuditEntry {
  return {
    id: String(r.id),
    actorType: String(r.actor_type) as AuditEntry['actorType'],
    actorId: r.actor_id ? String(r.actor_id) : null,
    action: String(r.action),
    target: r.target ? String(r.target) : null,
    detail: json<Record<string, unknown> | null>(r.detail, null),
    createdAt: Number(r.created_at),
  };
}

export const audit = {
  log(e: {
    actorType: AuditEntry['actorType'];
    actorId?: string | null;
    action: string;
    target?: string | null;
    detail?: Record<string, unknown> | null;
  }): void {
    try {
      db.prepare(
        'INSERT INTO audit_log (id, actor_type, actor_id, action, target, detail, created_at) VALUES (?,?,?,?,?,?,?)',
      ).run(
        uid(),
        e.actorType,
        e.actorId ?? null,
        e.action,
        e.target ?? null,
        e.detail ? JSON.stringify(e.detail) : null,
        now(),
      );
    } catch (err) {
      // 审计失败不能影响主流程
      console.error('写入审计日志失败：', err instanceof Error ? err.message : err);
    }
  },
  list(limit = 200): AuditEntry[] {
    return (
      db.prepare('SELECT * FROM audit_log ORDER BY created_at DESC LIMIT ?').all(Math.min(Math.max(limit, 1), 1000)) as Row[]
    ).map(toAudit);
  },
};

// ---------------- memories ----------------
export interface MemoryFilter {
  q?: string;
  kind?: MemoryKind | 'all';
  status?: MemoryStatus | 'all';
  scope?: MemoryScope | 'all';
  limit?: number;
}

function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

export interface MemoryEmbeddingRow {
  memoryId: string;
  model: string;
  dim: number;
  vector: Uint8Array;
  updatedAt: number;
}

/** 记忆向量：混合召回用；失败时整表为空，检索降级到 FTS5 */
export const memoryEmbeddings = {
  get(memoryId: string): MemoryEmbeddingRow | undefined {
    const row = db
      .prepare('SELECT memory_id, model, dim, vector, updated_at FROM memory_embeddings WHERE memory_id = ?')
      .get(memoryId) as Row | undefined;
    if (!row) return undefined;
    return {
      memoryId: String(row.memory_id),
      model: String(row.model),
      dim: Number(row.dim),
      vector: row.vector as Uint8Array,
      updatedAt: Number(row.updated_at),
    };
  },
  upsert(memoryId: string, model: string, dim: number, vector: Uint8Array): void {
    db.prepare(
      `INSERT INTO memory_embeddings (memory_id, model, dim, vector, updated_at)
       VALUES (?,?,?,?,?)
       ON CONFLICT(memory_id) DO UPDATE SET
         model=excluded.model, dim=excluded.dim, vector=excluded.vector, updated_at=excluded.updated_at`,
    ).run(memoryId, model, dim, vector, now());
  },
  remove(memoryId: string): void {
    db.prepare('DELETE FROM memory_embeddings WHERE memory_id = ?').run(memoryId);
  },
  list(model?: string): Array<{ memoryId: string; vector: Uint8Array }> {
    const rows = (
      model
        ? db.prepare('SELECT memory_id, vector FROM memory_embeddings WHERE model = ?').all(model)
        : db.prepare('SELECT memory_id, vector FROM memory_embeddings').all()
    ) as Row[];
    return rows.map((row) => ({ memoryId: String(row.memory_id), vector: row.vector as Uint8Array }));
  },
  count(model?: string): number {
    const row = (
      model
        ? db.prepare('SELECT COUNT(*) AS count FROM memory_embeddings WHERE model = ?').get(model)
        : db.prepare('SELECT COUNT(*) AS count FROM memory_embeddings').get()
    ) as Row | undefined;
    return Number(row?.count ?? 0);
  },
  clear(): void {
    db.prepare('DELETE FROM memory_embeddings').run();
  },
};

export const memories = {
  list(filter: MemoryFilter = {}): Memory[] {
    const limit = Math.min(Math.max(Math.round(filter.limit ?? 100) || 100, 1), 500);
    // 默认只看有效记忆；status='all' 时包含已删除
    const statusValue: MemoryStatus | 'all' = filter.status ?? 'active';
    const status = statusValue === 'all' ? null : statusValue;
    const kind = filter.kind && filter.kind !== 'all' ? filter.kind : null;
    const scope = filter.scope && filter.scope !== 'all' ? filter.scope : null;

    if (filter.q?.trim()) {
      return this.search(filter.q.trim(), limit, statusValue, kind, scope);
    }

    const clauses: string[] = [];
    const params: Array<string | number | null> = [];
    if (status) {
      clauses.push('status = ?');
      params.push(status);
    }
    if (kind) {
      clauses.push('kind = ?');
      params.push(kind);
    }
    if (scope) {
      clauses.push('scope = ?');
      params.push(scope);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    params.push(limit);
    return (
      db
        .prepare(
          `SELECT * FROM memories ${where} ORDER BY status = 'active' DESC, importance DESC, updated_at DESC LIMIT ?`,
        )
        .all(...params) as Row[]
    ).map(toMemory);
  },
  /** 全文检索：trigram FTS5；不可用或过短时退化为 LIKE。status='all' 时包含已删除 */
  search(
    query: string,
    limit = 20,
    status: MemoryStatus | 'all' = 'active',
    kind: MemoryKind | null = null,
    scope: MemoryScope | null = null,
  ): Memory[] {
    const q = query.trim();
    if (!q) return [];
    const safeLimit = Math.min(Math.max(Math.round(limit) || 20, 1), 100);

    if (memoriesFtsAvailable && q.length >= 3) {
      const phrase = `"${q.replace(/"/g, '""')}"`;
      const conditions: string[] = [];
      const params: Array<string | number> = [phrase];
      if (status !== 'all') {
        conditions.push('m.status = ?');
        params.push(status);
      }
      if (kind) {
        conditions.push('m.kind = ?');
        params.push(kind);
      }
      if (scope) {
        conditions.push('m.scope = ?');
        params.push(scope);
      }
      params.push(safeLimit);
      try {
        const rows = db
          .prepare(
            `SELECT m.* FROM memories_fts JOIN memories m ON m.id = memories_fts.memory_id
             WHERE memories_fts MATCH ?${conditions.length ? ` AND ${conditions.join(' AND ')}` : ''}
             ORDER BY bm25(memories_fts) LIMIT ?`,
          )
          .all(...params) as Row[];
        if (rows.length) return rows.map(toMemory);
      } catch {
        // 查询语法问题（如特殊符号）时走 LIKE
      }
    }

    const conditions = [`content LIKE ? ESCAPE '\\'`];
    const params: Array<string | number> = [`%${escapeLike(q)}%`];
    if (status !== 'all') {
      conditions.push('status = ?');
      params.push(status);
    }
    if (kind) {
      conditions.push('kind = ?');
      params.push(kind);
    }
    if (scope) {
      conditions.push('scope = ?');
      params.push(scope);
    }
    params.push(safeLimit);
    return (
      db
        .prepare(
          `SELECT * FROM memories WHERE ${conditions.join(' AND ')}
           ORDER BY status = 'active' DESC, importance DESC, updated_at DESC LIMIT ?`,
        )
        .all(...params) as Row[]
    ).map(toMemory);
  },
  get(id: string): Memory | undefined {
    const row = db.prepare('SELECT * FROM memories WHERE id = ?').get(id) as Row | undefined;
    return row ? toMemory(row) : undefined;
  },
  findActiveByHash(hash: string): Memory | undefined {
    const row = db.prepare("SELECT * FROM memories WHERE content_hash = ? AND status = 'active' LIMIT 1").get(hash) as
      | Row
      | undefined;
    return row ? toMemory(row) : undefined;
  },
  /** active 或 pending_confirmation（去重时使用） */
  findByHash(hash: string): Memory | undefined {
    const row = db
      .prepare(
        "SELECT * FROM memories WHERE content_hash = ? AND status IN ('active','pending_confirmation') ORDER BY status = 'active' DESC LIMIT 1",
      )
      .get(hash) as Row | undefined;
    return row ? toMemory(row) : undefined;
  },
  findTombstoneByHash(hash: string): MemoryTombstone | undefined {
    const row = db
      .prepare('SELECT * FROM memory_tombstones WHERE content_hash = ? ORDER BY created_at DESC LIMIT 1')
      .get(hash) as Row | undefined;
    return row ? toTombstone(row) : undefined;
  },
  /** 指定时间之后更新的活跃记忆（--resume 时注入增量） */
  listUpdatedSince(since: number, limit = 8): Memory[] {
    return (
      db
        .prepare("SELECT * FROM memories WHERE status = 'active' AND updated_at > ? ORDER BY updated_at DESC LIMIT ?")
        .all(since, Math.min(Math.max(Math.round(limit) || 8, 1), 50)) as Row[]
    ).map(toMemory);
  },
  create(m: {
    scope?: MemoryScope;
    scopeId?: string | null;
    kind?: MemoryKind;
    content: string;
    importance?: number;
    confidence?: number;
    sourceType?: MemorySourceType;
    sourceId?: string | null;
    sourceRoomId?: string | null;
    sourceAgentId?: string | null;
    status?: MemoryStatus;
    contentHash: string;
  }): Memory {
    const id = uid();
    const t = now();
    db.prepare(
      `INSERT INTO memories (id, scope, scope_id, kind, content, importance, confidence, source_type,
        source_id, source_room_id, source_agent_id, status, content_hash, created_at, updated_at, last_used_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      id,
      m.scope ?? 'global',
      m.scopeId ?? null,
      m.kind ?? 'fact',
      m.content,
      m.importance ?? 0.5,
      m.confidence ?? 0.8,
      m.sourceType ?? 'user',
      m.sourceId ?? null,
      m.sourceRoomId ?? null,
      m.sourceAgentId ?? null,
      m.status ?? 'active',
      m.contentHash,
      t,
      t,
      null,
    );
    return this.get(id)!;
  },
  update(
    id: string,
    patch: Partial<{
      kind: MemoryKind;
      content: string;
      importance: number;
      confidence: number;
      status: MemoryStatus;
      contentHash: string;
    }>,
  ): Memory | undefined {
    const cur = this.get(id);
    if (!cur) return undefined;
    const next = { ...cur, ...patch };
    db.prepare(
      'UPDATE memories SET kind=?, content=?, importance=?, confidence=?, status=?, content_hash=?, updated_at=? WHERE id=?',
    ).run(
      next.kind,
      next.content,
      next.importance,
      next.confidence,
      next.status,
      next.contentHash,
      now(),
      id,
    );
    return this.get(id);
  },
  touch(ids: string[]): void {
    if (!ids.length) return;
    const t = now();
    const stmt = db.prepare('UPDATE memories SET last_used_at = ? WHERE id = ?');
    for (const id of ids) stmt.run(t, id);
  },
  remove(id: string): void {
    db.prepare('DELETE FROM memories WHERE id = ?').run(id);
  },
  listTombstones(limit = 50): MemoryTombstone[] {
    return (
      db
        .prepare('SELECT * FROM memory_tombstones ORDER BY created_at DESC LIMIT ?')
        .all(Math.min(Math.max(Math.round(limit) || 50, 1), 200)) as Row[]
    ).map(toTombstone);
  },
  createTombstone(t: {
    memoryId: string | null;
    contentHash: string;
    scope?: MemoryScope | null;
    reason?: string | null;
  }): MemoryTombstone {
    const id = uid();
    db.prepare(
      'INSERT INTO memory_tombstones (id, memory_id, content_hash, scope, reason, created_at) VALUES (?,?,?,?,?,?)',
    ).run(id, t.memoryId, t.contentHash, t.scope ?? null, t.reason ?? null, now());
    const row = db.prepare('SELECT * FROM memory_tombstones WHERE id = ?').get(id) as Row;
    return toTombstone(row);
  },
  removeTombstonesByHash(hash: string): void {
    db.prepare('DELETE FROM memory_tombstones WHERE content_hash = ?').run(hash);
  },
  removeTombstonesForMemory(memoryId: string): void {
    db.prepare('DELETE FROM memory_tombstones WHERE memory_id = ?').run(memoryId);
  },
};

// ---------------- agent sessions ----------------
export const agentSessions = {
  get(agentId: string, roomId: string): string | null {
    const info = this.getInfo(agentId, roomId);
    // 摘要后 session_id 被清空（''），不应再触发 --resume
    return info && info.sessionId ? info.sessionId : null;
  },
  getInfo(
    agentId: string,
    roomId: string,
  ): {
    sessionId: string;
    updatedAt: number;
    summary: string | null;
    summaryUpdatedAt: number | null;
    summaryAttempts: number;
    summaryUpToMessageId: string | null;
  } | null {
    const row = db
      .prepare('SELECT * FROM agent_sessions WHERE agent_id = ? AND room_id = ?')
      .get(agentId, roomId) as Row | undefined;
    if (!row) return null;
    return {
      sessionId: String(row.session_id ?? ''),
      updatedAt: Number(row.updated_at),
      summary: row.summary ? String(row.summary) : null,
      summaryUpdatedAt: row.summary_updated_at ? Number(row.summary_updated_at) : null,
      summaryAttempts: Number(row.summary_attempts ?? 0),
      summaryUpToMessageId: row.summary_up_to_message_id ? String(row.summary_up_to_message_id) : null,
    };
  },
  upsert(agentId: string, roomId: string, sessionId: string): void {
    db.prepare(
      `INSERT INTO agent_sessions (agent_id, room_id, session_id, updated_at) VALUES (?,?,?,?)
       ON CONFLICT(agent_id, room_id) DO UPDATE SET session_id = excluded.session_id, updated_at = excluded.updated_at`,
    ).run(agentId, roomId, sessionId, now());
  },
  /**
   * 写入滚动摘要并清空 session_id：下一次运行不带 --resume，改用摘要作为上下文。
   * 成功后重置失败计数。
   */
  updateSummary(agentId: string, roomId: string, summary: string, upToMessageId: string): void {
    const timestamp = now();
    db.prepare(
      `INSERT INTO agent_sessions (agent_id, room_id, session_id, updated_at, summary, summary_up_to_message_id, summary_updated_at, summary_attempts)
       VALUES (?,?,'',?,?,?,?,0)
       ON CONFLICT(agent_id, room_id) DO UPDATE SET
         session_id = '',
         updated_at = excluded.updated_at,
         summary = excluded.summary,
         summary_up_to_message_id = excluded.summary_up_to_message_id,
         summary_updated_at = excluded.summary_updated_at,
         summary_attempts = 0`,
    ).run(agentId, roomId, timestamp, summary, upToMessageId, timestamp);
  },
  /** 摘要失败/非 JSON：只累加尝试次数与时间（不覆盖已有摘要与 session） */
  recordSummaryFailure(agentId: string, roomId: string): number {
    const timestamp = now();
    db.prepare(
      `INSERT INTO agent_sessions (agent_id, room_id, session_id, updated_at, summary_updated_at, summary_attempts)
       VALUES (?,?,'',?,?,1)
       ON CONFLICT(agent_id, room_id) DO UPDATE SET
         summary_updated_at = excluded.summary_updated_at,
         summary_attempts = summary_attempts + 1`,
    ).run(agentId, roomId, timestamp, timestamp);
    const row = db
      .prepare('SELECT summary_attempts FROM agent_sessions WHERE agent_id = ? AND room_id = ?')
      .get(agentId, roomId) as Row | undefined;
    return Number(row?.summary_attempts ?? 0);
  },
  /** 清空摘要（修改/删除记忆时复用会话重置逻辑） */
  clearSummary(agentId: string, roomId: string): void {
    db.prepare(
      `UPDATE agent_sessions
       SET summary = NULL, summary_up_to_message_id = NULL, summary_updated_at = NULL, summary_attempts = 0
       WHERE agent_id = ? AND room_id = ?`,
    ).run(agentId, roomId);
  },
  list(filter: { roomId?: string } = {}): AgentSessionInfo[] {
    const where: string[] = ["(a.agent_role IS NULL OR a.agent_role NOT IN ('sub_agent', 'memory_curator'))"];
    const params: string[] = [];
    if (filter.roomId) {
      where.push('s.room_id = ?');
      params.push(filter.roomId);
    }
    return (
      db
        .prepare(
          `SELECT s.*, a.name AS agent_name, r.title AS room_name
           FROM agent_sessions s
           LEFT JOIN agents a ON a.id = s.agent_id
           LEFT JOIN rooms r ON r.id = s.room_id
           WHERE ${where.join(' AND ')}
           ORDER BY s.updated_at DESC`,
        )
        .all(...params) as Row[]
    ).map(toAgentSessionInfo);
  },
  listByRoom(roomId: string): AgentSessionInfo[] {
    return this.list({ roomId });
  },
  remove(agentId: string, roomId: string): void {
    db.prepare('DELETE FROM agent_sessions WHERE agent_id = ? AND room_id = ?').run(agentId, roomId);
  },
  removeByAgent(agentId: string): void {
    db.prepare('DELETE FROM agent_sessions WHERE agent_id = ?').run(agentId);
  },
  removeByRoom(roomId: string): void {
    db.prepare('DELETE FROM agent_sessions WHERE room_id = ?').run(roomId);
  },
  clearAll(): void {
    db.prepare('DELETE FROM agent_sessions').run();
  },
};

// ---------------- commitments ----------------
export const commitments = {
  list(filter: { status?: CommitmentStatus | 'all'; roomId?: string; limit?: number } = {}): Commitment[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter.status && filter.status !== 'all') {
      clauses.push('status = ?');
      params.push(filter.status);
    }
    if (filter.roomId) {
      clauses.push('room_id = ?');
      params.push(filter.roomId);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    params.push(Math.min(Math.max(Math.round(filter.limit ?? 100) || 100, 1), 500));
    return (
      db
        .prepare(
          `SELECT * FROM commitments ${where} ORDER BY status = 'open' DESC, due_at IS NULL, due_at ASC, created_at DESC LIMIT ?`,
        )
        .all(...params) as Row[]
    ).map(toCommitment);
  },
  get(id: string): Commitment | undefined {
    const row = db.prepare('SELECT * FROM commitments WHERE id = ?').get(id) as Row | undefined;
    return row ? toCommitment(row) : undefined;
  },
  create(c: {
    owner?: string;
    content: string;
    dueAt?: number | null;
    roomId?: string | null;
    sourceMemoryId?: string | null;
  }): Commitment {
    const id = uid();
    db.prepare(
      'INSERT INTO commitments (id, owner, content, due_at, status, room_id, source_memory_id, created_at, closed_at) VALUES (?,?,?,?,?,?,?,?,?)',
    ).run(
      id,
      c.owner ?? '我',
      c.content,
      c.dueAt ?? null,
      'open',
      c.roomId ?? null,
      c.sourceMemoryId ?? null,
      now(),
      null,
    );
    return this.get(id)!;
  },
  close(id: string, status: CommitmentStatus = 'done'): Commitment | undefined {
    if (status === 'open') return this.get(id);
    db.prepare('UPDATE commitments SET status = ?, closed_at = ? WHERE id = ?').run(status, now(), id);
    return this.get(id);
  },
  findOpenByContent(roomId: string | null, content: string): Commitment | undefined {
    const row = (
      roomId
        ? db
            .prepare("SELECT * FROM commitments WHERE room_id = ? AND content = ? AND status = 'open' LIMIT 1")
            .get(roomId, content)
        : db.prepare("SELECT * FROM commitments WHERE content = ? AND status = 'open' LIMIT 1").get(content)
    ) as Row | undefined;
    return row ? toCommitment(row) : undefined;
  },
  removeByRoom(roomId: string): void {
    db.prepare('DELETE FROM commitments WHERE room_id = ?').run(roomId);
  },
};

// ---------------- room summaries ----------------
export const roomSummaries = {
  get(roomId: string): RoomSummary | undefined {
    const row = db.prepare('SELECT * FROM room_summaries WHERE room_id = ?').get(roomId) as Row | undefined;
    return row ? toRoomSummary(row) : undefined;
  },
  upsert(roomId: string, summary: string): RoomSummary {
    db.prepare(
      `INSERT INTO room_summaries (room_id, summary, updated_at) VALUES (?,?,?)
       ON CONFLICT(room_id) DO UPDATE SET summary = excluded.summary, updated_at = excluded.updated_at`,
    ).run(roomId, summary, now());
    return this.get(roomId)!;
  },
  list(): RoomSummary[] {
    return (db.prepare('SELECT * FROM room_summaries ORDER BY updated_at DESC').all() as Row[]).map(
      toRoomSummary,
    );
  },
  remove(roomId: string): void {
    db.prepare('DELETE FROM room_summaries WHERE room_id = ?').run(roomId);
  },
};

// ---------------- proposals / trust ----------------
export const proposals = {
  list(filter: { status?: ProposalStatus | 'all'; limit?: number } = {}): ActionProposal[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter.status && filter.status !== 'all') {
      clauses.push('status = ?');
      params.push(filter.status);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    params.push(Math.min(Math.max(Math.round(filter.limit ?? 100) || 100, 1), 500));
    return (
      db
        .prepare(`SELECT * FROM action_proposals ${where} ORDER BY created_at DESC LIMIT ?`)
        .all(...params) as Row[]
    ).map(toProposal);
  },
  get(id: string): ActionProposal | undefined {
    const row = db.prepare('SELECT * FROM action_proposals WHERE id = ?').get(id) as Row | undefined;
    return row ? toProposal(row) : undefined;
  },
  create(p: {
    type: ProposalType;
    roomId?: string | null;
    agentId?: string | null;
    payload: Record<string, unknown>;
    rationale?: string;
    risk?: RiskLevel;
    originRunId?: string | null;
  }): ActionProposal {
    const id = uid();
    db.prepare(
      `INSERT INTO action_proposals (id, type, status, room_id, agent_id, payload, rationale, risk, origin_run_id, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      id,
      p.type,
      'pending',
      p.roomId ?? null,
      p.agentId ?? null,
      JSON.stringify(p.payload ?? {}),
      p.rationale ?? '',
      p.risk ?? 'low',
      p.originRunId ?? null,
      now(),
    );
    return this.get(id)!;
  },
  update(
    id: string,
    patch: Partial<{
      status: ProposalStatus;
      payload: Record<string, unknown>;
      risk: RiskLevel;
      decidedAt: number | null;
      executedAt: number | null;
      error: string | null;
    }>,
  ): ActionProposal | undefined {
    const cur = this.get(id);
    if (!cur) return undefined;
    const next = { ...cur, ...patch };
    db.prepare(
      'UPDATE action_proposals SET status=?, payload=?, risk=?, decided_at=?, executed_at=?, error=? WHERE id=?',
    ).run(
      next.status,
      JSON.stringify(next.payload ?? {}),
      next.risk,
      next.decidedAt,
      next.executedAt,
      next.error,
      id,
    );
    return this.get(id);
  },
  pendingCount(): number {
    const row = db.prepare("SELECT COUNT(*) AS count FROM action_proposals WHERE status = 'pending'").get() as Row;
    return Number(row?.count ?? 0);
  },
  expireOlderThan(cutoff: number): ActionProposal[] {
    const rows = db
      .prepare("SELECT * FROM action_proposals WHERE status = 'pending' AND created_at < ?")
      .all(cutoff) as Row[];
    const expired: ActionProposal[] = [];
    for (const row of rows) {
      const updated = this.update(String(row.id), { status: 'expired', decidedAt: now(), error: '提案已过期' });
      if (updated) expired.push(updated);
    }
    return expired;
  },
};

export const trustGrants = {
  list(): TrustGrant[] {
    return (
      db
        .prepare('SELECT * FROM trust_grants WHERE revoked_at IS NULL ORDER BY created_at DESC')
        .all() as Row[]
    ).map(toTrustGrant);
  },
  findMatch(roomId: string, actionType: ProposalType, agentId: string | null): TrustGrant | undefined {
    const row = db
      .prepare(
        `SELECT * FROM trust_grants
         WHERE room_id = ? AND action_type = ? AND revoked_at IS NULL AND expires_at > ?
           AND (agent_id IS NULL OR agent_id = ?)
         ORDER BY expires_at DESC LIMIT 1`,
      )
      .get(roomId, actionType, now(), agentId) as Row | undefined;
    return row ? toTrustGrant(row) : undefined;
  },
  create(g: { roomId: string; actionType: ProposalType; agentId?: string | null; ttlMs: number }): TrustGrant {
    const id = uid();
    const t = now();
    db.prepare(
      'INSERT INTO trust_grants (id, room_id, action_type, agent_id, expires_at, created_at, revoked_at) VALUES (?,?,?,?,?,?,NULL)',
    ).run(id, g.roomId, g.actionType, g.agentId ?? null, t + Math.max(60_000, g.ttlMs), t);
    const row = db.prepare('SELECT * FROM trust_grants WHERE id = ?').get(id) as Row;
    return toTrustGrant(row);
  },
  revoke(id: string): TrustGrant | undefined {
    db.prepare('UPDATE trust_grants SET revoked_at = ? WHERE id = ?').run(now(), id);
    const row = db.prepare('SELECT * FROM trust_grants WHERE id = ?').get(id) as Row | undefined;
    return row ? toTrustGrant(row) : undefined;
  },
  cleanupExpired(): void {
    db.prepare('DELETE FROM trust_grants WHERE expires_at < ?').run(now());
  },
};

// ============================================================
// Phase 3：主动性引擎切片
// 本步骤只提供基础 CRUD 与配置读写；信号扫描与生命周期在后续步骤补充。
// ============================================================

/** 参与唯一去重的活跃状态（与 idx_attention_dedupe 的部分索引保持一致） */
const ATTENTION_ACTIVE_STATUSES: AttentionStatus[] = ['open', 'delivered', 'snoozed'];

export const attentionItems = {
  list(
    filter: { status?: AttentionStatus | 'all'; kind?: AttentionKind; roomId?: string; limit?: number } = {},
  ): AttentionItem[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter.status && filter.status !== 'all') {
      clauses.push('status = ?');
      params.push(filter.status);
    }
    if (filter.kind) {
      clauses.push('kind = ?');
      params.push(filter.kind);
    }
    if (filter.roomId) {
      clauses.push('room_id = ?');
      params.push(filter.roomId);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    params.push(Math.min(Math.max(Math.round(filter.limit ?? 100) || 100, 1), 500));
    return (
      db
        .prepare(`SELECT * FROM attention_items ${where} ORDER BY last_seen_at DESC LIMIT ?`)
        .all(...params) as Row[]
    ).map(toAttentionItem);
  },
  get(id: string): AttentionItem | undefined {
    const row = db.prepare('SELECT * FROM attention_items WHERE id = ?').get(id) as Row | undefined;
    return row ? toAttentionItem(row) : undefined;
  },
  /** 活跃去重键命中（open / delivered / snoozed） */
  findActiveByDedupe(dedupeKey: string): AttentionItem | undefined {
    const placeholders = ATTENTION_ACTIVE_STATUSES.map(() => '?').join(',');
    const row = db
      .prepare(`SELECT * FROM attention_items WHERE dedupe_key = ? AND status IN (${placeholders}) LIMIT 1`)
      .get(dedupeKey, ...ATTENTION_ACTIVE_STATUSES) as Row | undefined;
    return row ? toAttentionItem(row) : undefined;
  },
  create(a: {
    dedupeKey: string;
    kind: AttentionKind;
    priority: ProactivePriority;
    status?: AttentionStatus;
    roomId?: string | null;
    roomTitle?: string | null;
    refId?: string | null;
    title: string;
    detail?: string;
    reason?: string;
    actions?: ProactiveAction[];
    occurrenceCount?: number;
    cooldownUntil?: number | null;
    snoozedUntil?: number | null;
    decisionId?: string | null;
    deliveredAt?: number | null;
  }): AttentionItem {
    const id = uid();
    const t = now();
    db.prepare(
      `INSERT INTO attention_items (id, dedupe_key, kind, priority, status, room_id, room_title, ref_id,
        title, detail, reason, actions_json, occurrence_count, first_seen_at, last_seen_at,
        cooldown_until, snoozed_until, decision_id, delivered_at, resolved_at, resolve_reason,
        created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,NULL,?,?)`,
    ).run(
      id,
      a.dedupeKey,
      a.kind,
      a.priority,
      a.status ?? 'open',
      a.roomId ?? null,
      a.roomTitle ?? null,
      a.refId ?? null,
      a.title,
      a.detail ?? '',
      a.reason ?? '',
      JSON.stringify(a.actions ?? []),
      Math.max(1, Math.round(a.occurrenceCount ?? 1)),
      t,
      t,
      a.cooldownUntil ?? null,
      a.snoozedUntil ?? null,
      a.decisionId ?? null,
      a.deliveredAt ?? null,
      t,
      t,
    );
    return this.get(id)!;
  },
  update(
    id: string,
    patch: Partial<
      Pick<
        AttentionItem,
        | 'priority'
        | 'status'
        | 'roomTitle'
        | 'title'
        | 'detail'
        | 'reason'
        | 'actions'
        | 'occurrenceCount'
        | 'lastSeenAt'
        | 'cooldownUntil'
        | 'snoozedUntil'
        | 'decisionId'
        | 'deliveredAt'
        | 'resolvedAt'
        | 'resolveReason'
      >
    >,
  ): AttentionItem | undefined {
    const cur = this.get(id);
    if (!cur) return undefined;
    const next = { ...cur, ...patch };
    db.prepare(
      `UPDATE attention_items SET priority=?, status=?, room_title=?, title=?, detail=?, reason=?,
        actions_json=?, occurrence_count=?, last_seen_at=?, cooldown_until=?, snoozed_until=?,
        decision_id=?, delivered_at=?, resolved_at=?, resolve_reason=?, updated_at=? WHERE id=?`,
    ).run(
      next.priority,
      next.status,
      next.roomTitle,
      next.title,
      next.detail,
      next.reason,
      JSON.stringify(next.actions ?? []),
      next.occurrenceCount,
      next.lastSeenAt,
      next.cooldownUntil,
      next.snoozedUntil,
      next.decisionId,
      next.deliveredAt,
      next.resolvedAt,
      next.resolveReason,
      now(),
      id,
    );
    return this.get(id);
  },
  remove(id: string): void {
    db.prepare('DELETE FROM attention_items WHERE id = ?').run(id);
  },
  removeByRoom(roomId: string): void {
    db.prepare('DELETE FROM attention_items WHERE room_id = ?').run(roomId);
  },
};

export const proactiveDecisions = {
  list(
    filter: {
      status?: ProactiveDecisionStatus | 'all';
      trigger?: ProactiveTrigger;
      roomId?: string;
      limit?: number;
    } = {},
  ): ProactiveDecision[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter.status && filter.status !== 'all') {
      clauses.push('status = ?');
      params.push(filter.status);
    }
    if (filter.trigger) {
      clauses.push('trigger = ?');
      params.push(filter.trigger);
    }
    if (filter.roomId) {
      clauses.push('room_id = ?');
      params.push(filter.roomId);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    params.push(Math.min(Math.max(Math.round(filter.limit ?? 100) || 100, 1), 500));
    return (
      db
        .prepare(`SELECT * FROM proactive_decisions ${where} ORDER BY created_at DESC LIMIT ?`)
        .all(...params) as Row[]
    ).map(toProactiveDecision);
  },
  get(id: string): ProactiveDecision | undefined {
    const row = db.prepare('SELECT * FROM proactive_decisions WHERE id = ?').get(id) as Row | undefined;
    return row ? toProactiveDecision(row) : undefined;
  },
  /** 检查点键幂等（同一检查点最多一条决策） */
  findByCheckpoint(checkpointKey: string): ProactiveDecision | undefined {
    const row = db
      .prepare('SELECT * FROM proactive_decisions WHERE checkpoint_key = ? LIMIT 1')
      .get(checkpointKey) as Row | undefined;
    return row ? toProactiveDecision(row) : undefined;
  },
  /** 判断运行幂等（同一 run 重复提交返回已有决策） */
  findByRun(runId: string): ProactiveDecision | undefined {
    const row = db.prepare('SELECT * FROM proactive_decisions WHERE run_id = ? LIMIT 1').get(runId) as
      | Row
      | undefined;
    return row ? toProactiveDecision(row) : undefined;
  },
  create(d: {
    trigger: ProactiveTrigger;
    checkpointKey?: string | null;
    roomId?: string | null;
    decision?: ProactiveDecisionKind | null;
    priority?: ProactivePriority | null;
    reason?: string | null;
    message?: string | null;
    deferUntil?: number | null;
    actions?: ProactiveAction[];
    attentionIds?: string[];
    candidateIds?: string[];
    runId?: string | null;
    attempt?: number;
    tokenEstimate?: number | null;
    status?: ProactiveDecisionStatus;
  }): ProactiveDecision {
    const id = uid();
    db.prepare(
      `INSERT INTO proactive_decisions (id, trigger, checkpoint_key, room_id, decision, priority, reason,
        message, defer_until, actions_json, attention_ids, candidate_ids, run_id, attempt, token_estimate,
        status, error_code, error, delivered_message_id, created_at, evaluated_at, sent_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,NULL,NULL,?,NULL,NULL)`,
    ).run(
      id,
      d.trigger,
      d.checkpointKey ?? null,
      d.roomId ?? null,
      d.decision ?? null,
      d.priority ?? null,
      d.reason ?? null,
      d.message ?? null,
      d.deferUntil ?? null,
      JSON.stringify(d.actions ?? []),
      JSON.stringify(d.attentionIds ?? []),
      JSON.stringify(d.candidateIds ?? []),
      d.runId ?? null,
      Math.max(1, Math.round(d.attempt ?? 1)),
      d.tokenEstimate ?? null,
      d.status ?? 'running',
      now(),
    );
    return this.get(id)!;
  },
  update(
    id: string,
    patch: Partial<
      Pick<
        ProactiveDecision,
        | 'trigger'
        | 'checkpointKey'
        | 'roomId'
        | 'decision'
        | 'priority'
        | 'reason'
        | 'message'
        | 'deferUntil'
        | 'actions'
        | 'attentionIds'
        | 'candidateIds'
        | 'runId'
        | 'attempt'
        | 'tokenEstimate'
        | 'status'
        | 'errorCode'
        | 'error'
        | 'deliveredMessageId'
        | 'evaluatedAt'
        | 'sentAt'
      >
    >,
  ): ProactiveDecision | undefined {
    const cur = this.get(id);
    if (!cur) return undefined;
    const next = { ...cur, ...patch };
    db.prepare(
      `UPDATE proactive_decisions SET trigger=?, checkpoint_key=?, room_id=?, decision=?, priority=?, reason=?,
        message=?, defer_until=?, actions_json=?, attention_ids=?, candidate_ids=?, run_id=?, attempt=?,
        token_estimate=?, status=?, error_code=?, error=?, delivered_message_id=?, evaluated_at=?, sent_at=?
       WHERE id=?`,
    ).run(
      next.trigger,
      next.checkpointKey,
      next.roomId,
      next.decision,
      next.priority,
      next.reason,
      next.message,
      next.deferUntil,
      JSON.stringify(next.actions ?? []),
      JSON.stringify(next.attentionIds ?? []),
      JSON.stringify(next.candidateIds ?? []),
      next.runId,
      next.attempt,
      next.tokenEstimate,
      next.status,
      next.errorCode,
      next.error,
      next.deliveredMessageId,
      next.evaluatedAt,
      next.sentAt,
      id,
    );
    return this.get(id);
  },
  remove(id: string): void {
    db.prepare('DELETE FROM proactive_decisions WHERE id = ?').run(id);
  },
  removeByRoom(roomId: string): void {
    db.prepare('DELETE FROM proactive_decisions WHERE room_id = ?').run(roomId);
  },
};

export const schedules = {
  list(filter: { status?: ScheduleStatus | 'all'; kind?: ScheduleKind; limit?: number } = {}): Schedule[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter.status && filter.status !== 'all') {
      clauses.push('status = ?');
      params.push(filter.status);
    }
    if (filter.kind) {
      clauses.push('kind = ?');
      params.push(filter.kind);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    params.push(Math.min(Math.max(Math.round(filter.limit ?? 200) || 200, 1), 1000));
    return (
      db.prepare(`SELECT * FROM schedules ${where} ORDER BY run_at ASC LIMIT ?`).all(...params) as Row[]
    ).map(toSchedule);
  },
  get(id: string): Schedule | undefined {
    const row = db.prepare('SELECT * FROM schedules WHERE id = ?').get(id) as Row | undefined;
    return row ? toSchedule(row) : undefined;
  },
  /**
   * 单行原子领取：只有仍为 `pending` 时才能置为 `running`。
   * 依赖 `UPDATE ... WHERE status='pending'` 的影响行数做判断，
   * 因此 60 秒 tick、手动检查与启动补跑并发时不会重复领取同一行。
   */
  claim(id: string, nowTs = now()): Schedule | undefined {
    const result = db
      .prepare(
        `UPDATE schedules SET status = 'running', attempt = attempt + 1, last_run_at = ?, updated_at = ?
         WHERE id = ? AND status = 'pending'`,
      )
      .run(nowTs, nowTs, id);
    if (!Number(result.changes ?? 0)) return undefined;
    return this.get(id);
  },
  /**
   * 领取最早到期的 pending 调度。
   * 「先 SELECT 再 UPDATE」必须放在同一个 `BEGIN IMMEDIATE` 里，
   * 否则 WAL 下两处调用可能读到同一行。
   */
  claimNextDue(nowTs = now()): Schedule | undefined {
    return withImmediateTx(() => {
      const row = db
        .prepare(`SELECT id FROM schedules WHERE status = 'pending' AND run_at <= ? ORDER BY run_at ASC LIMIT 1`)
        .get(nowTs) as Row | undefined;
      if (!row) return undefined;
      return this.claim(String(row.id), nowTs);
    });
  },
  create(s: {
    kind: ScheduleKind;
    key: string;
    runAt: number;
    timeOfDay?: string | null;
    timezone?: string | null;
    status?: ScheduleStatus;
    payload?: Record<string, unknown> | null;
    attempt?: number;
  }): Schedule | undefined {
    const id = uid();
    const t = now();
    // 唯一索引 (kind, key, run_at)：重复物化直接忽略（返回已有行）
    const result = db
      .prepare(
        `INSERT OR IGNORE INTO schedules (id, kind, "key", run_at, time_of_day, timezone, status,
          payload_json, attempt, error, last_run_at, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,NULL,NULL,?,?)`,
      )
      .run(
        id,
        s.kind,
        s.key,
        s.runAt,
        s.timeOfDay ?? null,
        s.timezone ?? null,
        s.status ?? 'pending',
        s.payload === undefined || s.payload === null ? null : JSON.stringify(s.payload),
        Math.max(0, Math.round(s.attempt ?? 0)),
        t,
        t,
      );
    if (!Number(result.changes ?? 0)) {
      const row = db
        .prepare('SELECT * FROM schedules WHERE kind = ? AND "key" = ? AND run_at = ? LIMIT 1')
        .get(s.kind, s.key, s.runAt) as Row | undefined;
      return row ? toSchedule(row) : undefined;
    }
    return this.get(id);
  },
  update(
    id: string,
    patch: Partial<
      Pick<
        Schedule,
        'runAt' | 'timeOfDay' | 'timezone' | 'status' | 'payload' | 'attempt' | 'error' | 'lastRunAt'
      >
    >,
  ): Schedule | undefined {
    const cur = this.get(id);
    if (!cur) return undefined;
    const next = { ...cur, ...patch };
    db.prepare(
      `UPDATE schedules SET run_at=?, time_of_day=?, timezone=?, status=?, payload_json=?, attempt=?,
        error=?, last_run_at=?, updated_at=? WHERE id=?`,
    ).run(
      next.runAt,
      next.timeOfDay,
      next.timezone,
      next.status,
      next.payload === null ? null : JSON.stringify(next.payload),
      next.attempt,
      next.error,
      next.lastRunAt,
      now(),
      id,
    );
    return this.get(id);
  },
  remove(id: string): void {
    db.prepare('DELETE FROM schedules WHERE id = ?').run(id);
  },
};

export const proactiveSettings = {
  /** 读取单行配置；缺行时按默认值创建 */
  get(): ProactiveSettings {
    return this.ensure();
  },
  ensure(): ProactiveSettings {
    const row = db.prepare('SELECT * FROM proactive_settings WHERE id = 1').get() as Row | undefined;
    if (row) return toProactiveSettings(row);
    db.prepare('INSERT OR IGNORE INTO proactive_settings (id, updated_at) VALUES (1, ?)').run(now());
    const created = db.prepare('SELECT * FROM proactive_settings WHERE id = 1').get() as Row;
    return toProactiveSettings(created);
  },
  update(patch: ProactiveSettingsPatch): ProactiveSettings {
    const cur = this.ensure();
    const next: ProactiveSettings = { ...cur, ...patch, id: 1 };
    db.prepare(
      `UPDATE proactive_settings SET level=?, checkpoints=?, timezone=?, quiet_enabled=?, quiet_start=?,
        quiet_end=?, max_per_hour=?, daily_token_budget=?, allow_p0_bypass_quiet=?, max_p0_bypass_per_day=?,
        paused=?, paused_until=?, briefing_enabled=?, greeting_enabled=?, greeting_times=?, companion_enabled=?, companion_per_day=?,
        report_enabled=?, weekly_report_day=?, weekly_report_time=?, monthly_report_day=?, monthly_report_time=?,
        retention_days=?, user_activity_grace_seconds=?,
        updated_at=?
       WHERE id = 1`,
    ).run(
      next.level,
      JSON.stringify(next.checkpoints),
      next.timezone,
      next.quietEnabled ? 1 : 0,
      next.quietStart,
      next.quietEnd,
      next.maxPerHour,
      next.dailyTokenBudget,
      next.allowP0BypassQuiet ? 1 : 0,
      next.maxP0BypassPerDay,
      next.paused ? 1 : 0,
      next.pausedUntil,
      next.briefingEnabled ? 1 : 0,
      next.greetingEnabled ? 1 : 0,
      JSON.stringify(next.greetingTimes),
      next.companionEnabled ? 1 : 0,
      next.companionPerDay,
      next.reportEnabled ? 1 : 0,
      next.weeklyReportDay,
      next.weeklyReportTime,
      next.monthlyReportDay,
      next.monthlyReportTime,
      next.retentionDays,
      next.userActivityGraceSeconds,
      now(),
    );
    return this.ensure();
  },
};

export const proactiveFeedback = {
  list(
    filter: {
      attentionId?: string;
      decisionId?: string;
      signalKind?: AttentionKind;
      roomId?: string;
      since?: number;
      limit?: number;
    } = {},
  ): ProactiveFeedback[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter.attentionId) {
      clauses.push('attention_id = ?');
      params.push(filter.attentionId);
    }
    if (filter.decisionId) {
      clauses.push('decision_id = ?');
      params.push(filter.decisionId);
    }
    if (filter.signalKind) {
      clauses.push('signal_kind = ?');
      params.push(filter.signalKind);
    }
    if (filter.roomId) {
      clauses.push('room_id = ?');
      params.push(filter.roomId);
    }
    if (filter.since !== undefined) {
      clauses.push('created_at >= ?');
      params.push(filter.since);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    params.push(Math.min(Math.max(Math.round(filter.limit ?? 200) || 200, 1), 1000));
    return (
      db
        .prepare(`SELECT * FROM proactive_feedback ${where} ORDER BY created_at DESC LIMIT ?`)
        .all(...params) as Row[]
    ).map(toProactiveFeedback);
  },
  get(id: string): ProactiveFeedback | undefined {
    const row = db.prepare('SELECT * FROM proactive_feedback WHERE id = ?').get(id) as Row | undefined;
    return row ? toProactiveFeedback(row) : undefined;
  },
  create(f: {
    attentionId?: string | null;
    decisionId?: string | null;
    signalKind?: AttentionKind | null;
    signalRef?: string | null;
    roomId?: string | null;
    action: ProactiveFeedbackAction;
    snoozeUntil?: number | null;
    note?: string | null;
  }): ProactiveFeedback {
    const id = uid();
    db.prepare(
      `INSERT INTO proactive_feedback (id, attention_id, decision_id, signal_kind, signal_ref, room_id,
        action, snooze_until, note, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      id,
      f.attentionId ?? null,
      f.decisionId ?? null,
      f.signalKind ?? null,
      f.signalRef ?? null,
      f.roomId ?? null,
      f.action,
      f.snoozeUntil ?? null,
      f.note ?? null,
      now(),
    );
    return this.get(id)!;
  },
  remove(id: string): void {
    db.prepare('DELETE FROM proactive_feedback WHERE id = ?').run(id);
  },
  removeByAttention(attentionId: string): void {
    db.prepare('DELETE FROM proactive_feedback WHERE attention_id = ?').run(attentionId);
  },
  removeByDecision(decisionId: string): void {
    db.prepare('DELETE FROM proactive_feedback WHERE decision_id = ?').run(decisionId);
  },
  removeByRoom(roomId: string): void {
    db.prepare('DELETE FROM proactive_feedback WHERE room_id = ?').run(roomId);
  },
};

function toReport(r: Row): Report {
  return {
    id: String(r.id),
    kind: String(r.kind) as Report['kind'],
    periodStart: Number(r.period_start),
    periodEnd: Number(r.period_end),
    roomId: r.room_id ? String(r.room_id) : null,
    payload: json<Record<string, unknown>>(r.payload_json, {}),
    messageId: r.message_id ? String(r.message_id) : null,
    createdAt: Number(r.created_at),
  };
}

export const reports = {
  get(id: string): Report | undefined {
    const row = db.prepare('SELECT * FROM reports WHERE id = ?').get(id) as Row | undefined;
    return row ? toReport(row) : undefined;
  },
  /** 同一周期只生成一次：唯一索引 + 这里返回已有行 */
  findByPeriod(kind: Report['kind'], periodStart: number, roomId: string | null = null): Report | undefined {
    const row = db
      .prepare(
        'SELECT * FROM reports WHERE kind = ? AND period_start = ? AND (room_id IS ? OR room_id = ?) LIMIT 1',
      )
      .get(kind, periodStart, roomId, roomId) as Row | undefined;
    return row ? toReport(row) : undefined;
  },
  list(filter: { kind?: Report['kind'] | 'all'; limit?: number } = {}): Report[] {
    const clauses: string[] = [];
    const params: Array<string | number | null> = [];
    if (filter.kind && filter.kind !== 'all') {
      clauses.push('kind = ?');
      params.push(filter.kind);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    params.push(Math.min(Math.max(Math.round(filter.limit ?? 50) || 50, 1), 200));
    return (
      db.prepare(`SELECT * FROM reports ${where} ORDER BY period_start DESC LIMIT ?`).all(...params) as Row[]
    ).map(toReport);
  },
  create(r: {
    kind: Report['kind'];
    periodStart: number;
    periodEnd: number;
    roomId?: string | null;
    payload: Record<string, unknown>;
  }): Report | undefined {
    const id = uid();
    const result = db
      .prepare(
        `INSERT OR IGNORE INTO reports (id, kind, period_start, period_end, room_id, payload_json, message_id, created_at)
         VALUES (?,?,?,?,?,?,NULL,?)`,
      )
      .run(id, r.kind, r.periodStart, r.periodEnd, r.roomId ?? null, JSON.stringify(r.payload), now());
    if (!Number(result.changes ?? 0)) {
      return this.findByPeriod(r.kind, r.periodStart, r.roomId ?? null);
    }
    return this.get(id);
  },
  updateMessage(id: string, messageId: string): void {
    db.prepare('UPDATE reports SET message_id = ? WHERE id = ?').run(messageId, id);
  },
  remove(id: string): void {
    db.prepare('DELETE FROM reports WHERE id = ?').run(id);
  },
};

export const store = {
  rooms,
  bridges,
  agents,
  runs,
  messages,
  permissionRequests,
  uploads,
  clarifications,
  audit,
  memories,
  agentSessions,
  commitments,
  roomSummaries,
  proposals,
  trustGrants,
  attentionItems,
  proactiveDecisions,
  schedules,
  proactiveSettings,
  proactiveFeedback,
  reports,
  memoryEmbeddings,
};

// ============================================================
// 启动恢复：清理上次进程遗留的运行状态，再建立「每 Agent 至多一个运行中」唯一索引。
// 必须在服务开始调度前执行，否则唯一索引会因历史脏数据创建失败。
// ============================================================
export interface RunRecoveryResult {
  interrupted: number;
  indexReady: boolean;
}

export function recoverRunState(): RunRecoveryResult {
  const stale = (db.prepare("SELECT * FROM runs WHERE status IN ('running','waiting_user')").all() as Row[]).map(toRun);

  for (const run of stale) {
    runs.update(run.id, {
      status: 'failed',
      error: 'Hub 重启，本次执行已中断，请重新下达任务',
      errorCode: 'hub_restart',
      endedAt: now(),
    });
    if (run.messageId) {
      const message = messages.get(run.messageId);
      if (message) {
        const note = '> ⚠️ Hub 重启，本次执行已中断，请重新下达任务。';
        const trimmed = message.content.trim();
        messages.update(message.id, {
          content: trimmed ? `${trimmed}\n\n${note}` : note,
          meta: {
            ...(message.meta ?? {}),
            status: 'failed',
            error: 'Hub 重启，执行已中断',
          },
        });
      }
    }
  }

  // Agent 的运行状态在进程重启后不可信，统一回到 idle（在线状态由 Bridge 心跳决定）
  db.prepare("UPDATE agents SET status = 'idle' WHERE status = 'running'").run();
  // 新进程没有任何 Bridge 长连接；不清心跳会让快速重启后的 30 秒内误判为在线
  db.prepare('UPDATE bridges SET last_seen_at = NULL').run();

  // 旧库的排队/待审批运行没有令牌，补发后再参与调度（否则子进程无法调用 Run 级接口）
  db.prepare("UPDATE runs SET run_token = lower(hex(randomblob(24))) WHERE run_token IS NULL").run();

  // 遗留的待授权 / 待回答已没有等待方，启动时统一过期，避免界面出现无法处理的卡片
  db.prepare(
    "UPDATE permission_requests SET status = 'expired', reason = 'Hub 重启，授权已失效', decided_at = ? WHERE status = 'pending'",
  ).run(now());
  db.prepare(
    "UPDATE clarifications SET status = 'expired', answered_at = ? WHERE status = 'pending'",
  ).run(now());

  let indexReady = false;
  try {
    db.exec(
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_one_running_per_agent
       ON runs(agent_id)
       WHERE status IN ('running','waiting_user')`,
    );
    indexReady = true;
  } catch (err) {
    console.error('创建运行唯一索引失败（服务继续启动）：', err instanceof Error ? err.message : err);
  }

  if (stale.length) {
    audit.log({
      actorType: 'system',
      action: 'run_recovery',
      target: 'runs',
      detail: { interrupted: stale.length, indexReady },
    });
    console.log(`启动恢复：已中断 ${stale.length} 个遗留的运行中任务`);
  }

  return { interrupted: stale.length, indexReady };
}

recoverRunState();
