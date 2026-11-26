// ============================================================
// 运行统计与定期报告
//
// 全部数据来自现有 messages / runs 表，不加埋点：
// - 排除 maintenance 运行（记忆整理 / 主动判断）
// - 排除 system 消息
// - 成功率 = done / (done + failed)
// - 平均耗时 = AVG(ended_at - started_at)
// ============================================================
import type {
  AgentStats,
  FailureStats,
  Report,
  RoomStats,
  StatsOverview,
  StatsRange,
  TimeseriesPoint,
} from '../shared/types.js';
import { db, store } from './db.js';
import { ensureGlobalAssistant } from './global.js';
import { broadcastRoom } from './hub.js';
import type { ServerEvent } from '../shared/types.js';

type Row = Record<string, unknown>;

const RANGE_DAYS: Record<StatsRange, number | null> = {
  '7d': 7,
  '30d': 30,
  all: null,
};

const REPORT_WINDOW_MS = 10 * 60 * 1000;
const REPORT_MAX_TOP = 8;

export interface StatsPeriod {
  range: StatsRange;
  from: number | null;
  to: number;
}

export function parseStatsRange(range: unknown, now = Date.now()): StatsPeriod {
  const value: StatsRange = range === '7d' || range === '30d' || range === 'all' ? range : '7d';
  const days = RANGE_DAYS[value];
  return {
    range: value,
    from: days === null ? null : now - days * 24 * 60 * 60 * 1000,
    to: now,
  };
}

function periodClause(column: string, from: number | null): { sql: string; params: Array<number> } {
  return from === null
    ? { sql: '', params: [] }
    : { sql: ` AND ${column} >= ?`, params: [from] };
}

function num(value: unknown): number {
  return Number(value ?? 0) || 0;
}

function ratio(succeeded: number, failed: number): number | null {
  const total = succeeded + failed;
  return total > 0 ? succeeded / total : null;
}

// ---------------- 概览 ----------------
export function getStatsOverview(range: StatsRange = '7d', now = Date.now()): StatsOverview {
  const period = parseStatsRange(range, now);
  const messageClause = periodClause('created_at', period.from);
  const runClause = periodClause('ended_at', period.from);

  const messages = db
    .prepare(
      `SELECT
         SUM(CASE WHEN sender_type = 'user' THEN 1 ELSE 0 END) AS user_messages,
         SUM(CASE WHEN sender_type = 'agent' THEN 1 ELSE 0 END) AS agent_messages
       FROM messages
       WHERE sender_type IN ('user','agent')${messageClause.sql}`,
    )
    .get(...messageClause.params) as Row | undefined;

  const runs = db
    .prepare(
      `SELECT
         COUNT(*) AS runs,
         SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END) AS succeeded,
         SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
         AVG(CASE WHEN started_at IS NOT NULL AND ended_at IS NOT NULL THEN ended_at - started_at END) AS avg_duration
       FROM runs
       WHERE kind <> 'maintenance' AND status IN ('done','failed','interrupted','stopped')
         AND ended_at IS NOT NULL${runClause.sql}`,
    )
    .get(...runClause.params) as Row | undefined;

  const succeeded = num(runs?.succeeded);
  const failed = num(runs?.failed);
  return {
    range: period.range,
    from: period.from,
    to: period.to,
    userMessages: num(messages?.user_messages),
    agentMessages: num(messages?.agent_messages),
    runs: num(runs?.runs),
    succeeded,
    failed,
    successRate: ratio(succeeded, failed),
    avgDurationMs: runs?.avg_duration === null || runs?.avg_duration === undefined ? null : Math.round(num(runs.avg_duration)),
  };
}

// ---------------- 每房间 ----------------
export function getRoomStats(range: StatsRange = '7d', now = Date.now()): RoomStats[] {
  const period = parseStatsRange(range, now);
  const runClause = periodClause('ended_at', period.from);

  const messageRows = db
    .prepare(
      `SELECT room_id,
         SUM(CASE WHEN sender_type = 'user' THEN 1 ELSE 0 END) AS user_messages,
         SUM(CASE WHEN sender_type = 'agent' THEN 1 ELSE 0 END) AS agent_messages
       FROM messages
       WHERE sender_type IN ('user','agent') AND created_at >= COALESCE(?, created_at)
       GROUP BY room_id`,
    )
    .all(period.from ?? 0) as Row[];
  const messageMap = new Map(
    messageRows.map((row) => [
      String(row.room_id),
      { user: num(row.user_messages), agent: num(row.agent_messages) },
    ]),
  );

  const runRows = db
    .prepare(
      `SELECT room_id,
         COUNT(*) AS runs,
         SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END) AS succeeded,
         SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
         AVG(CASE WHEN started_at IS NOT NULL AND ended_at IS NOT NULL THEN ended_at - started_at END) AS avg_duration
       FROM runs
       WHERE kind <> 'maintenance' AND status IN ('done','failed','interrupted','stopped')
         AND ended_at IS NOT NULL${runClause.sql}
       GROUP BY room_id`,
    )
    .all(...runClause.params) as Row[];
  const runMap = new Map(runRows.map((row) => [String(row.room_id), row]));

  return store.rooms
    .list()
    .map((room) => {
      const messages = messageMap.get(room.id) ?? { user: 0, agent: 0 };
      const runs = runMap.get(room.id);
      const succeeded = num(runs?.succeeded);
      const failed = num(runs?.failed);
      return {
        roomId: room.id,
        roomTitle: room.title,
        roomKind: room.kind,
        userMessages: messages.user,
        agentMessages: messages.agent,
        runs: num(runs?.runs),
        succeeded,
        failed,
        successRate: ratio(succeeded, failed),
        avgDurationMs:
          runs?.avg_duration === null || runs?.avg_duration === undefined
            ? null
            : Math.round(num(runs.avg_duration)),
      } satisfies RoomStats;
    })
    .filter((item) => item.userMessages + item.agentMessages + item.runs > 0)
    .sort((a, b) => b.userMessages + b.agentMessages - (a.userMessages + a.agentMessages));
}

// ---------------- 每 Agent ----------------
export function getAgentStats(range: StatsRange = '7d', now = Date.now()): AgentStats[] {
  const period = parseStatsRange(range, now);
  const runClause = periodClause('ended_at', period.from);

  const rows = db
    .prepare(
      `SELECT r.agent_id, r.room_id,
         COUNT(*) AS runs,
         SUM(CASE WHEN r.status = 'done' THEN 1 ELSE 0 END) AS succeeded,
         SUM(CASE WHEN r.status = 'failed' THEN 1 ELSE 0 END) AS failed,
         AVG(CASE WHEN r.started_at IS NOT NULL AND r.ended_at IS NOT NULL THEN r.ended_at - r.started_at END) AS avg_duration
       FROM runs r
       JOIN agents a ON a.id = r.agent_id
       JOIN rooms rm ON rm.id = r.room_id
       WHERE r.kind <> 'maintenance' AND a.hidden = 0
         AND r.status IN ('done','failed','interrupted','stopped')
         AND r.ended_at IS NOT NULL${runClause.sql}
       GROUP BY r.agent_id, r.room_id
       ORDER BY runs DESC
       LIMIT 50`,
    )
    .all(...runClause.params) as Row[];

  return rows.map((row) => {
    const agent = store.agents.get(String(row.agent_id));
    const room = store.rooms.get(String(row.room_id));
    const succeeded = num(row.succeeded);
    const failed = num(row.failed);
    return {
      agentId: String(row.agent_id),
      agentName: agent?.name ?? String(row.agent_id),
      roomId: String(row.room_id),
      roomTitle: room?.title ?? '',
      agentRole: (agent?.agentRole ?? 'expert') as AgentStats['agentRole'],
      runs: num(row.runs),
      succeeded,
      failed,
      successRate: ratio(succeeded, failed),
      avgDurationMs:
        row.avg_duration === null || row.avg_duration === undefined ? null : Math.round(num(row.avg_duration)),
    } satisfies AgentStats;
  });
}

// ---------------- 失败原因 ----------------
export function getFailureStats(range: StatsRange = '7d', now = Date.now()): FailureStats[] {
  const period = parseStatsRange(range, now);
  const runClause = periodClause('ended_at', period.from);
  const rows = db
    .prepare(
      `SELECT COALESCE(NULLIF(error_code, ''), NULLIF(error, ''), '未知原因') AS reason,
         COUNT(*) AS count,
         MAX(ended_at) AS last_at
       FROM runs
       WHERE kind <> 'maintenance' AND status = 'failed' AND ended_at IS NOT NULL${runClause.sql}
       GROUP BY reason
       ORDER BY count DESC
       LIMIT 8`,
    )
    .all(...runClause.params) as Row[];
  return rows.map((row) => ({
    reason: String(row.reason),
    count: num(row.count),
    lastAt: num(row.last_at),
  }));
}

// ---------------- 每日趋势 ----------------
export function getTimeseries(range: StatsRange = '7d', now = Date.now()): TimeseriesPoint[] {
  const period = parseStatsRange(range, now);
  const days = RANGE_DAYS[period.range] ?? 14;
  const start = now - days * 24 * 60 * 60 * 1000;
  const dayExpr = "strftime('%Y-%m-%d', created_at / 1000, 'unixepoch', 'localtime')";
  const runDayExpr = "strftime('%Y-%m-%d', ended_at / 1000, 'unixepoch', 'localtime')";

  const messageRows = db
    .prepare(
      `SELECT ${dayExpr} AS day,
         SUM(CASE WHEN sender_type = 'user' THEN 1 ELSE 0 END) AS user_messages,
         SUM(CASE WHEN sender_type = 'agent' THEN 1 ELSE 0 END) AS agent_messages
       FROM messages
       WHERE sender_type IN ('user','agent') AND created_at >= ?
       GROUP BY day`,
    )
    .all(start) as Row[];
  const runRows = db
    .prepare(
      `SELECT ${runDayExpr} AS day,
         COUNT(*) AS runs,
         SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed
       FROM runs
       WHERE kind <> 'maintenance' AND status IN ('done','failed','interrupted','stopped')
         AND ended_at IS NOT NULL AND ended_at >= ?
       GROUP BY day`,
    )
    .all(start) as Row[];

  const messageMap = new Map(messageRows.map((row) => [String(row.day), row]));
  const runMap = new Map(runRows.map((row) => [String(row.day), row]));
  const points: TimeseriesPoint[] = [];
  for (let index = days - 1; index >= 0; index -= 1) {
    const date = new Date(now - index * 24 * 60 * 60 * 1000);
    const key = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(
      date.getDate(),
    ).padStart(2, '0')}`;
    const messages = messageMap.get(key);
    const runs = runMap.get(key);
    points.push({
      date: key,
      userMessages: num(messages?.user_messages),
      agentMessages: num(messages?.agent_messages),
      runs: num(runs?.runs),
      failed: num(runs?.failed),
    });
  }
  return points;
}

// ---------------- 报告 ----------------
function formatDuration(ms: number | null): string {
  if (ms === null) return '—';
  if (ms < 1000) return `${ms}ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m${Math.round(seconds % 60)}s`;
}

function formatRate(rate: number | null): string {
  return rate === null ? '—' : `${(rate * 100).toFixed(1)}%`;
}

function formatDate(ts: number): string {
  const date = new Date(ts);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(
    date.getDate(),
  ).padStart(2, '0')}`;
}

/** 用固定区间聚合，供报告使用 */
function statsForPeriod(from: number, to: number): {
  overview: StatsOverview;
  rooms: RoomStats[];
  agents: AgentStats[];
  failures: FailureStats[];
} {
  const overview = getStatsOverview('all', to);
  // 概览用的是「至今」，报告需要严格区间，这里重算
  const periodOverview = (() => {
    const messages = db
      .prepare(
        `SELECT
           SUM(CASE WHEN sender_type = 'user' THEN 1 ELSE 0 END) AS user_messages,
           SUM(CASE WHEN sender_type = 'agent' THEN 1 ELSE 0 END) AS agent_messages
         FROM messages
         WHERE sender_type IN ('user','agent') AND created_at >= ? AND created_at < ?`,
      )
      .get(from, to) as Row | undefined;
    const runs = db
      .prepare(
        `SELECT
           COUNT(*) AS runs,
           SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END) AS succeeded,
           SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
           AVG(CASE WHEN started_at IS NOT NULL AND ended_at IS NOT NULL THEN ended_at - started_at END) AS avg_duration
         FROM runs
         WHERE kind <> 'maintenance' AND status IN ('done','failed','interrupted','stopped')
           AND ended_at IS NOT NULL AND ended_at >= ? AND ended_at < ?`,
      )
      .get(from, to) as Row | undefined;
    const succeeded = num(runs?.succeeded);
    const failed = num(runs?.failed);
    return {
      ...overview,
      userMessages: num(messages?.user_messages),
      agentMessages: num(messages?.agent_messages),
      runs: num(runs?.runs),
      succeeded,
      failed,
      successRate: ratio(succeeded, failed),
      avgDurationMs:
        runs?.avg_duration === null || runs?.avg_duration === undefined
          ? null
          : Math.round(num(runs.avg_duration)),
    } satisfies StatsOverview;
  })();

  const roomRows = db
    .prepare(
      `SELECT r.room_id, rm.title, rm.kind,
         COUNT(*) AS runs,
         SUM(CASE WHEN r.status = 'done' THEN 1 ELSE 0 END) AS succeeded,
         SUM(CASE WHEN r.status = 'failed' THEN 1 ELSE 0 END) AS failed,
         AVG(CASE WHEN r.started_at IS NOT NULL AND r.ended_at IS NOT NULL THEN r.ended_at - r.started_at END) AS avg_duration
       FROM runs r JOIN rooms rm ON rm.id = r.room_id
       WHERE r.kind <> 'maintenance' AND r.status IN ('done','failed','interrupted','stopped')
         AND r.ended_at IS NOT NULL AND r.ended_at >= ? AND r.ended_at < ?
       GROUP BY r.room_id
       ORDER BY runs DESC LIMIT ?`,
    )
    .all(from, to, REPORT_MAX_TOP) as Row[];
  const rooms = roomRows.map((row) => {
    const succeeded = num(row.succeeded);
    const failed = num(row.failed);
    return {
      roomId: String(row.room_id),
      roomTitle: String(row.title ?? ''),
      roomKind: String(row.kind ?? 'chat') as RoomStats['roomKind'],
      userMessages: 0,
      agentMessages: 0,
      runs: num(row.runs),
      succeeded,
      failed,
      successRate: ratio(succeeded, failed),
      avgDurationMs:
        row.avg_duration === null || row.avg_duration === undefined ? null : Math.round(num(row.avg_duration)),
    } satisfies RoomStats;
  });

  const agentRows = db
    .prepare(
      `SELECT r.agent_id, r.room_id, r.agent_name,
         COUNT(*) AS runs,
         SUM(CASE WHEN r.status = 'done' THEN 1 ELSE 0 END) AS succeeded,
         SUM(CASE WHEN r.status = 'failed' THEN 1 ELSE 0 END) AS failed,
         AVG(CASE WHEN r.started_at IS NOT NULL AND r.ended_at IS NOT NULL THEN r.ended_at - r.started_at END) AS avg_duration
       FROM runs r JOIN agents a ON a.id = r.agent_id
       WHERE r.kind <> 'maintenance' AND a.hidden = 0
         AND r.status IN ('done','failed','interrupted','stopped')
         AND r.ended_at IS NOT NULL AND r.ended_at >= ? AND r.ended_at < ?
       GROUP BY r.agent_id, r.room_id
       ORDER BY runs DESC LIMIT ?`,
    )
    .all(from, to, REPORT_MAX_TOP) as Row[];
  const agents = agentRows.map((row) => {
    const succeeded = num(row.succeeded);
    const failed = num(row.failed);
    return {
      agentId: String(row.agent_id),
      agentName: String(row.agent_name ?? ''),
      roomId: String(row.room_id),
      roomTitle: store.rooms.get(String(row.room_id))?.title ?? '',
      agentRole: (store.agents.get(String(row.agent_id))?.agentRole ?? 'expert') as AgentStats['agentRole'],
      runs: num(row.runs),
      succeeded,
      failed,
      successRate: ratio(succeeded, failed),
      avgDurationMs:
        row.avg_duration === null || row.avg_duration === undefined ? null : Math.round(num(row.avg_duration)),
    } satisfies AgentStats;
  });

  const failureRows = db
    .prepare(
      `SELECT COALESCE(NULLIF(error_code, ''), NULLIF(error, ''), '未知原因') AS reason, COUNT(*) AS count
       FROM runs
       WHERE kind <> 'maintenance' AND status = 'failed' AND ended_at IS NOT NULL
         AND ended_at >= ? AND ended_at < ?
       GROUP BY reason ORDER BY count DESC LIMIT 8`,
    )
    .all(from, to) as Row[];
  const failures = failureRows.map((row) => ({
    reason: String(row.reason),
    count: num(row.count),
    lastAt: to,
  }));

  return { overview: periodOverview, rooms, agents, failures };
}

/** 生成报告 Markdown 正文 */
export function buildReportMarkdown(kind: Report['kind'], from: number, to: number): string {
  const stats = statsForPeriod(from, to);
  const title = kind === 'weekly' ? '周报' : '月报';
  const lines: string[] = [
    `# ${title} · ${formatDate(from)} ~ ${formatDate(to - 1)}`,
    '',
    '## 概览',
    `- 消息：用户 ${stats.overview.userMessages} 条 / Agent ${stats.overview.agentMessages} 条`,
    `- 运行：${stats.overview.runs} 次，成功 ${stats.overview.succeeded} 次，失败 ${stats.overview.failed} 次`,
    `- 成功率：${formatRate(stats.overview.successRate)}`,
    `- 平均耗时：${formatDuration(stats.overview.avgDurationMs)}`,
  ];

  if (stats.rooms.length) {
    lines.push('', '## 房间 Top');
    for (const room of stats.rooms) {
      lines.push(
        `- ${room.roomTitle || room.roomId}: ${room.runs} 次运行，成功率 ${formatRate(
          room.successRate,
        )}，均时 ${formatDuration(room.avgDurationMs)}`,
      );
    }
  }

  if (stats.agents.length) {
    lines.push('', '## Agent Top');
    for (const agent of stats.agents) {
      lines.push(
        `- ${agent.agentName || agent.agentId}（${agent.roomTitle}）: ${agent.runs} 次，成功率 ${formatRate(
          agent.successRate,
        )}，均时 ${formatDuration(agent.avgDurationMs)}`,
      );
    }
  }

  if (stats.failures.length) {
    lines.push('', '## 失败原因');
    for (const failure of stats.failures) {
      lines.push(`- ${failure.reason}: ${failure.count} 次`);
    }
  }

  return lines.join('\n');
}

/** 生成本期报告并投递到总部；已存在同周期报告时直接返回 */
export function generateReport(kind: Report['kind'], now = Date.now()): Report | undefined {
  const settings = store.proactiveSettings.get();
  const period = reportPeriod(kind, now, settings);
  const existing = store.reports.findByPeriod(kind, period.start, null);
  if (existing) return existing;

  const stats = statsForPeriod(period.start, period.end);
  const report = store.reports.create({
    kind,
    periodStart: period.start,
    periodEnd: period.end,
    roomId: null,
    payload: {
      overview: stats.overview,
      rooms: stats.rooms,
      agents: stats.agents,
      failures: stats.failures,
    },
  });
  if (!report) return undefined;

  const content = buildReportMarkdown(kind, period.start, period.end);
  const { room, assistant } = ensureGlobalAssistant();
  const message = store.messages.create({
    roomId: room.id,
    senderType: 'agent',
    senderId: assistant.id,
    senderName: assistant.name,
    content,
    kind: 'chat',
    meta: { proactive: true, report: kind },
  });
  store.reports.updateMessage(report.id, message.id);
  broadcastRoom(room.id, { type: 'message_end', message } satisfies ServerEvent);
  store.audit.log({
    actorType: 'system',
    action: 'report_generated',
    target: report.id,
    detail: { kind, periodStart: period.start, periodEnd: period.end },
  });
  return store.reports.get(report.id) ?? report;
}

/** 周报 / 月报的区间：周报为上周一 00:00 ~ 本周一 00:00，月报为上月 1 日 ~ 本月 1 日 */
export function reportPeriod(
  kind: Report['kind'],
  now: number,
  settings: { weeklyReportDay: number; monthlyReportDay: number },
): { start: number; end: number } {
  const date = new Date(now);
  date.setHours(0, 0, 0, 0);
  if (kind === 'weekly') {
    const day = date.getDay();
    const diff = (day - settings.weeklyReportDay + 7) % 7;
    const thisWeek = new Date(date.getTime() - diff * 24 * 60 * 60 * 1000);
    const start = new Date(thisWeek.getTime() - 7 * 24 * 60 * 60 * 1000);
    return { start: start.getTime(), end: thisWeek.getTime() };
  }
  const monthStart = new Date(date.getFullYear(), date.getMonth(), settings.monthlyReportDay).getTime();
  const anchor = monthStart > now ? new Date(date.getFullYear(), date.getMonth() - 1, settings.monthlyReportDay).getTime() : monthStart;
  const prev = new Date(anchor);
  prev.setMonth(prev.getMonth() - 1);
  return { start: prev.getTime(), end: anchor };
}

/** 定时物化：到点后创建 report 调度（唯一索引去重） */
export function materializeReports(now = Date.now()): void {
  const settings = store.proactiveSettings.get();
  if (!settings.reportEnabled) return;
  const { dateKey } = localDateParts(now, settings.timezone);

  const weekly = reportSlot(
    'weekly',
    settings.weeklyReportTime,
    reportPeriod('weekly', now, settings),
    dateKey,
    now,
  );
  if (weekly) createReportSchedule(weekly, now);

  const monthly = reportSlot(
    'monthly',
    settings.monthlyReportTime,
    reportPeriod('monthly', now, settings),
    dateKey,
    now,
  );
  if (monthly) createReportSchedule(monthly, now);
}

function reportSlot(
  kind: Report['kind'],
  time: string,
  period: { start: number; end: number },
  dateKey: string,
  now: number,
): { kind: Report['kind']; key: string; runAt: number; timeOfDay: string } | undefined {
  const [hour, minute] = time.split(':').map((value) => Number(value));
  if (!Number.isFinite(hour) || !Number.isFinite(minute)) return undefined;
  const date = new Date(now);
  date.setHours(hour, minute, 0, 0);
  const runAt = date.getTime();
  if (now < runAt || now - runAt > REPORT_WINDOW_MS) return undefined;
  return { kind, key: `${kind}:${dateKey}@${time}`, runAt, timeOfDay: time };
}

function createReportSchedule(
  slot: { kind: Report['kind']; key: string; runAt: number; timeOfDay: string },
  now: number,
): void {
  const hit = db
    .prepare("SELECT 1 AS hit FROM schedules WHERE kind = 'report' AND \"key\" = ? LIMIT 1")
    .get(slot.key) as Row | undefined;
  if (hit) return;
  store.schedules.create({
    kind: 'report',
    key: slot.key,
    runAt: slot.runAt,
    timeOfDay: slot.timeOfDay,
    timezone: store.proactiveSettings.get().timezone,
    payload: { reportKind: slot.kind },
  });
}

/** 投递到期的报告调度 */
export function deliverReport(
  schedule: { id: string; payload: Record<string, unknown> | null },
  now = Date.now(),
): void {
  const settings = store.proactiveSettings.get();
  if (!settings.reportEnabled) {
    store.schedules.update(schedule.id, { status: 'skipped', error: '定期报告已关闭' });
    return;
  }
  const kind = schedule.payload?.reportKind === 'monthly' ? 'monthly' : 'weekly';
  try {
    generateReport(kind, now);
    store.schedules.update(schedule.id, { status: 'done', lastRunAt: now });
  } catch (err) {
    store.schedules.update(schedule.id, {
      status: 'failed',
      error: err instanceof Error ? err.message : '报告生成失败',
    });
  }
}

function localDateParts(ts: number, timezone: string): { dateKey: string } {
  if (timezone && timezone !== 'local') {
    try {
      const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: timezone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(new Date(ts));
      return { dateKey: parts };
    } catch {
      // 无效时区回退到本地
    }
  }
  const date = new Date(ts);
  return {
    dateKey: `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(
      date.getDate(),
    ).padStart(2, '0')}`,
  };
}
