import { Router } from 'express';
import type { NextFunction, Request, Response } from 'express';
import crypto from 'node:crypto';
import path from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import multer from 'multer';
import { schemaVersion, store, pushSubscriptions, readCursors } from './db.js';
import { isAllowedOrigin, isNativeOrigin, MIN_CLIENT_PROTOCOL, PROTOCOL_VERSION } from './auth.js';
import { getVapidPublicKey, sendTestPush } from './push.js';
import {
  answerClarification,
  approveRun,
  attachBridge,
  attachEvents,
  attachRoom,
  broadcastRoom,
  createDelegatedRun,
  createRun,
  decidePermission,
  ensureSubAgent,
  handleBridgeEvent,
  pickAgent,
  requestClarification,
  requestToolPermission,
  roomDetail,
  stopRun,
  waitForChildRuns,
  waitForClarification,
  waitForPermission,
} from './hub.js';
import { PRESET_ARGS, supportsPermissionRelay } from './permissions.js';
import { ensureRoomSecretary } from './secretary.js';
import { assertCapacity, dedupeKey } from './scheduler.js';
import {
  generateReport,
  getAgentStats,
  getFailureStats,
  getRoomStats,
  getStatsOverview,
  getTimeseries,
  parseStatsRange,
} from './stats.js';
import { ensureGlobalAssistant, globalOverview, listAttention, roomDigest, searchMessages } from './global.js';
import {
  createProposal,
  decideProposal,
  listProposals,
  listTrustGrants,
  pendingProposalCount,
  revokeTrustGrant,
} from './proposals.js';
import {
  addCommitmentFromRun,
  autoConfirmLowRisk,
  completeCommitmentFromRun,
  confirmMemory,
  createMemory,
  deleteMemory,
  detectSessionCompaction,
  listCommitments,
  listMemories,
  memoryRoleAllowed,
  recallForRun,
  redactSecrets,
  rejectMemory,
  rememberFromRun,
  restoreMemory,
  runSessionSummary,
  saveRoomSummary,
  saveSessionSummaryFromRun,
  setAutoConfirmLowRisk,
  SESSION_SUMMARY_DAILY_LIMIT,
  updateMemory,
} from './memory.js';
import {
  applyFeedback,
  clearCompanionPause,
  deleteProactiveDecision,
  evaluateProactiveNow,
  getProactiveSettings,
  getProactiveStatus,
  listBriefings,
  listAttentionItems,
  submitProactiveDecision,
  triggerCompanionNow,
  updateProactiveSettings,
} from './proactive.js';
import type {
  AgentInput,
  AnswerInput,
  ApprovalInput,
  ApprovalMode,
  AttentionStatus,
  BridgeEvent,
  ClarifyInput,
  CliPreset,
  DelegateInput,
  MemoryKind,
  MemoryScope,
  MemoryStatus,
  PermissionDecisionInput,
  PermissionLevel,
  ProactiveFeedbackAction,
  ProactiveLevel,
  ProposalDecisionInput,
  ProposalType,
  QuoteRef,
  SendMessageInput,
  SpawnAgentInput,
} from '../shared/types.js';

const MAX_MESSAGE_LENGTH = 20_000;
const MAX_ATTACHMENTS = 4;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const CLI_PRESETS: CliPreset[] = ['claude', 'codex', 'kscc', 'custom'];
const PERMISSION_LEVELS: PermissionLevel[] = ['read', 'workspace', 'full'];
const APPROVAL_MODES: ApprovalMode[] = ['never', 'risky', 'always'];
const MEMORY_KINDS: MemoryKind[] = [
  'profile',
  'preference',
  'project',
  'fact',
  'procedure',
  'event',
  'relationship',
];
const MEMORY_SCOPES: MemoryScope[] = ['global', 'room', 'agent'];
const MEMORY_STATUSES: MemoryStatus[] = ['active', 'pending_confirmation', 'deleted'];

const dataRoot = path.resolve(process.env.AGENT_GROUP_DATA_DIR || path.join(process.cwd(), 'data'));
const uploadDir = path.join(dataRoot, 'uploads');
mkdirSync(uploadDir, { recursive: true });

/** 仅允许安全的位图格式，避免 SVG 内联脚本 */
const ALLOWED_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const IMAGE_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

const imageUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, uploadDir),
    filename: (_req, file, cb) =>
      cb(null, `${crypto.randomUUID()}${path.extname(file.originalname).toLowerCase()}`),
  }),
  limits: { fileSize: MAX_IMAGE_BYTES, files: MAX_ATTACHMENTS },
  fileFilter: (_req, file, cb) => {
    if (ALLOWED_IMAGE_TYPES.has(file.mimetype.toLowerCase())) {
      cb(null, true);
      return;
    }
    cb(new Error('只支持 PNG / JPG / WebP / GIF 图片'));
  },
});

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.round(value)));
}

function memoryKindValue(value: unknown, fallback: MemoryKind): MemoryKind {
  return MEMORY_KINDS.includes(value as MemoryKind) ? (value as MemoryKind) : fallback;
}

function memoryScopeValue(value: unknown, fallback: MemoryScope): MemoryScope {
  return MEMORY_SCOPES.includes(value as MemoryScope) ? (value as MemoryScope) : fallback;
}

function memoryKindFilter(value: unknown): MemoryKind | 'all' {
  return MEMORY_KINDS.includes(value as MemoryKind) ? (value as MemoryKind) : 'all';
}

function memoryScopeFilter(value: unknown): MemoryScope | 'all' {
  return MEMORY_SCOPES.includes(value as MemoryScope) ? (value as MemoryScope) : 'all';
}

function memoryStatusFilter(value: unknown): MemoryStatus | 'all' {
  return MEMORY_STATUSES.includes(value as MemoryStatus) ? (value as MemoryStatus) : 'all';
}

function sseHeaders(res: Response): void {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders?.();
}

function bridgeToken(req: Request): string {
  const header = req.header('x-bridge-token');
  const authorization = req.header('authorization');
  const bearer = authorization?.startsWith('Bearer ') ? authorization.slice(7).trim() : '';
  const query = typeof req.query.token === 'string' ? req.query.token : '';
  return header || bearer || query;
}

function str(value: unknown, max = 20_000): string {
  return typeof value === 'string' ? value.slice(0, max) : '';
}

/**
 * 维护运行只读边界（第一层强制）：
 * proactive_judge 的写端点（images / clarify / spawn / delegate / wait / memory/*）一律拒绝。
 * memory_curator 的 /memory/* 必须保持可用，因此这里只针对 proactive_judge 角色。
 * 只做拒绝、不做放行，其它角色继续走各自的令牌与角色校验。
 */
function rejectProactiveWrites(req: Request, res: Response, next: NextFunction): void {
  const run = store.runs.get(req.params.runId);
  if (!run) {
    next();
    return;
  }
  const agent = store.agents.get(run.agentId);
  if (agent?.agentRole === 'proactive_judge') {
    res.status(403).json({ error: '主动判断员为只读运行，禁止写入操作' });
    return;
  }
  next();
}

/**
 * 用户来源校验（第二层）：Agent 运行令牌不能修改主动配置 / 暂停 / 审批；
 * 跨站页面不能直接调用写接口。同源请求（含无 Origin 的 curl）继续放行，
 * 完整 Hub 认证仍列为开放问题。
 */
function requireUserOrigin(req: Request, res: Response, next: NextFunction): void {
  if (req.header('x-run-token')) {
    res.status(403).json({ error: 'Agent 运行不能修改主动提醒配置或代替用户审批' });
    return;
  }
  const origin = req.header('origin');
  const site = req.header('sec-fetch-site');
  const native = isNativeOrigin(origin);
  // 只放行同源、用户主动导航，以及 Capacitor 原生壳的本地页面；
  // 同 tailnet 的其他 *.ts.net 页面属于 same-site，必须拒绝。
  if (site && site !== 'same-origin' && site !== 'none' && !native) {
    res.status(403).json({ error: '不接受同站或跨站写入请求' });
    return;
  }
  if (origin) {
    try {
      const originUrl = new URL(origin);
      if (originUrl.host !== req.get('host') && !isAllowedOrigin(origin)) {
        res.status(403).json({ error: '不接受跨站写入请求' });
        return;
      }
    } catch {
      res.status(403).json({ error: '无效的 Origin' });
      return;
    }
  }
  next();
}

const PROACTIVE_LEVELS: ProactiveLevel[] = ['quiet', 'balanced', 'active'];
const PROACTIVE_FEEDBACK_ACTIONS: ProactiveFeedbackAction[] = [
  'open',
  'ignore',
  'snooze',
  'close',
  'approve',
  'acknowledge',
];
const HH_MM = /^(\d{1,2}):(\d{2})$/;

function validClock(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const match = HH_MM.exec(value.trim());
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return null;
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

function validTimezone(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  const timezone = value.trim();
  if (timezone === 'local') return timezone;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone }).format(new Date());
    return timezone;
  } catch {
    return null;
  }
}

export function createApiRouter(): Router {
  const router = Router();

  // ---------------- 健康检查 ----------------
  router.get('/health', (_req, res) => {
    res.json({ ok: true, time: Date.now() });
  });

  // ---------------- 协议版本（预认证） ----------------
  router.get('/version', (_req, res) => {
    res.json({
      hubVersion: process.env.npm_package_version || '0.1.0',
      protocolVersion: PROTOCOL_VERSION,
      minClientProtocol: MIN_CLIENT_PROTOCOL,
      schemaVersion: schemaVersion(),
      features: ['token-hash', 'host-guard', 'tailscale-identity', 'preauth-rate-limit', 'push'],
    });
  });

  // ---------------- Web Push 与已读游标 ----------------
  router.get('/push/vapid-public-key', (_req, res) => {
    res.json({ publicKey: getVapidPublicKey() });
  });

  router.post('/push/test', requireUserOrigin, async (_req, res) => {
    try {
      const result = await sendTestPush();
      if (!result.subscriptions) {
        res.status(400).json({ error: '还没有推送订阅，请先在手机上开启系统通知' });
        return;
      }
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : '测试通知发送失败' });
    }
  });

  router.post('/push/subscribe', requireUserOrigin, (req, res) => {
    const endpoint = str(req.body?.endpoint, 2_000).trim();
    const p256dh = str(req.body?.keys?.p256dh, 500).trim();
    const auth = str(req.body?.keys?.auth, 200).trim();
    if (!endpoint || !p256dh || !auth) {
      res.status(400).json({ error: '推送订阅参数不完整' });
      return;
    }
    pushSubscriptions.upsert(endpoint, p256dh, auth);
    res.json({ ok: true });
  });

  router.delete('/push/subscribe', requireUserOrigin, (req, res) => {
    const endpoint = str(req.body?.endpoint, 2_000).trim();
    if (!endpoint) {
      res.status(400).json({ error: '缺少 endpoint' });
      return;
    }
    pushSubscriptions.remove(endpoint);
    res.json({ ok: true });
  });

  router.post('/read', requireUserOrigin, (req, res) => {
    const clientId = str(req.body?.clientId, 128).trim();
    const roomId = str(req.body?.roomId, 128).trim();
    const messageId = str(req.body?.messageId, 128).trim();
    if (!clientId || !roomId || !messageId) {
      res.status(400).json({ error: '已读参数不完整' });
      return;
    }
    const message = store.messages.get(messageId);
    if (!message || message.roomId !== roomId) {
      res.status(404).json({ error: '消息不存在' });
      return;
    }
    readCursors.mark(clientId, roomId, message.id, message.createdAt);
    res.json({ ok: true });
  });

  router.get('/unread', (req, res) => {
    const clientId = typeof req.query.clientId === 'string' ? req.query.clientId.slice(0, 128) : '';
    if (!clientId) {
      res.json({ total: 0, rooms: {} });
      return;
    }
    res.json(readCursors.unread(clientId));
  });

  // ---------------- 房间 ----------------
  router.get('/rooms', (_req, res) => {
    res.json(store.rooms.list());
  });

  router.post('/rooms', requireUserOrigin, (req, res) => {
    const title = str(req.body?.title, 40).trim() || '新的群聊';
    const room = store.rooms.create(title);
    ensureRoomSecretary(room);
    const sys = store.messages.create({
      roomId: room.id,
      senderType: 'system',
      senderId: null,
      senderName: '系统',
      content: '群聊已创建，秘书已就位。直接对秘书下达需求，它会自动拆解并创建/委派子 Agent 执行。',
      kind: 'system',
    });
    broadcastRoom(room.id, { type: 'message_end', message: sys });
    res.json(store.rooms.get(room.id) ?? room);
  });

  router.get('/rooms/:id', (req, res) => {
    const room = store.rooms.get(req.params.id);
    if (!room) {
      res.status(404).json({ error: '房间不存在' });
      return;
    }
    res.json(roomDetail(room));
  });

  router.patch('/rooms/:id', requireUserOrigin, (req, res) => {
    const room = store.rooms.get(req.params.id);
    if (!room) {
      res.status(404).json({ error: '房间不存在' });
      return;
    }
    const title = req.body?.title !== undefined ? str(req.body.title, 40).trim() : undefined;
    if (title !== undefined && !title) {
      res.status(400).json({ error: '房间标题不能为空' });
      return;
    }
    const defaultAgentId =
      req.body?.defaultAgentId === undefined
        ? undefined
        : req.body.defaultAgentId === null
          ? null
          : str(req.body.defaultAgentId);
    let readable: boolean | undefined;
    if (req.body?.readable !== undefined) {
      if (typeof req.body.readable !== 'boolean') {
        res.status(400).json({ error: 'readable 必须是布尔值' });
        return;
      }
      readable = req.body.readable;
    }
    const updated = store.rooms.update(room.id, { title, defaultAgentId, readable });
    if (updated) broadcastRoom(room.id, { type: 'room_update', room: updated });
    res.json(updated);
  });

  router.delete('/rooms/:id', requireUserOrigin, (req, res) => {
    const room = store.rooms.get(req.params.id);
    if (!room) {
      res.status(404).json({ error: '房间不存在' });
      return;
    }
    if (room.kind === 'global') {
      res.status(400).json({ error: '总部是固定房间，不能删除' });
      return;
    }
    for (const run of store.runs.openByRoom(room.id)) {
      stopRun(run.id);
    }
    store.rooms.remove(room.id);
    res.json({ ok: true });
  });

  // ---------------- 运行统计与定期报告 ----------------
  router.get('/stats/overview', (req, res) => {
    res.json(getStatsOverview(parseStatsRange(req.query.range).range));
  });
  router.get('/stats/rooms', (req, res) => {
    res.json(getRoomStats(parseStatsRange(req.query.range).range));
  });
  router.get('/stats/agents', (req, res) => {
    res.json(getAgentStats(parseStatsRange(req.query.range).range));
  });
  router.get('/stats/failures', (req, res) => {
    res.json(getFailureStats(parseStatsRange(req.query.range).range));
  });
  router.get('/stats/timeseries', (req, res) => {
    res.json(getTimeseries(parseStatsRange(req.query.range).range));
  });
  router.get('/reports', (req, res) => {
    const kind = req.query.kind === 'weekly' || req.query.kind === 'monthly' ? req.query.kind : 'all';
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50));
    res.json({ reports: store.reports.list({ kind, limit }) });
  });
  router.post('/reports/generate', requireUserOrigin, (req, res) => {
    const kind = req.body?.kind === 'monthly' ? 'monthly' : 'weekly';
    res.json({ report: generateReport(kind) });
  });
  router.get('/reports/:id', (req, res) => {
    const report = store.reports.get(req.params.id);
    if (!report) {
      res.status(404).json({ error: '报告不存在' });
      return;
    }
    res.json(report);
  });

  // ---------------- 总部总览 ----------------
  router.get('/global/overview', (_req, res) => {
    ensureGlobalAssistant();
    res.json(globalOverview());
  });

  router.get('/global/attention', (req, res) => {
    const status = (typeof req.query.status === 'string' ? req.query.status : 'all') as
      | AttentionStatus
      | 'all'
      | 'active';
    const items =
      status === 'all' || status === 'active'
        ? listAttention()
        : listAttentionItems({ status, limit: 200 });
    res.json({ generatedAt: Date.now(), items });
  });

  // ---------------- 主动提醒 / 判断日志 ----------------
  router.get('/global/proactive/settings', (_req, res) => {
    res.json(getProactiveSettings());
  });

  router.patch('/global/proactive/settings', requireUserOrigin, (req, res) => {
    const input = (req.body ?? {}) as Record<string, unknown>;
    const patch: Record<string, unknown> = {};

    if (input.level !== undefined) {
      if (!PROACTIVE_LEVELS.includes(input.level as ProactiveLevel)) {
        res.status(400).json({ error: 'level 必须是 quiet / balanced / active' });
        return;
      }
      patch.level = input.level;
    }
    if (input.checkpoints !== undefined) {
      if (!Array.isArray(input.checkpoints) || input.checkpoints.length < 1 || input.checkpoints.length > 8) {
        res.status(400).json({ error: 'checkpoints 需要 1-8 个 HH:MM' });
        return;
      }
      const checkpoints = input.checkpoints.map(validClock);
      if (checkpoints.some((item) => item === null)) {
        res.status(400).json({ error: '检查点时间格式必须是 HH:MM' });
        return;
      }
      patch.checkpoints = [...new Set(checkpoints as string[])].sort();
    }
    if (input.greetingTimes !== undefined) {
      if (!Array.isArray(input.greetingTimes) || input.greetingTimes.length < 1 || input.greetingTimes.length > 4) {
        res.status(400).json({ error: 'greetingTimes 需要 1-4 个 HH:MM' });
        return;
      }
      const times = input.greetingTimes.map(validClock);
      if (times.some((item) => item === null)) {
        res.status(400).json({ error: '问候时间格式必须是 HH:MM' });
        return;
      }
      patch.greetingTimes = [...new Set(times as string[])].sort();
    }
    if (input.timezone !== undefined) {
      const timezone = validTimezone(input.timezone);
      if (!timezone) {
        res.status(400).json({ error: '无效的 IANA 时区' });
        return;
      }
      patch.timezone = timezone;
    }
    if (input.quietStart !== undefined) {
      const value = validClock(input.quietStart);
      if (!value) {
        res.status(400).json({ error: 'quietStart 格式必须是 HH:MM' });
        return;
      }
      patch.quietStart = value;
    }
    if (input.quietEnd !== undefined) {
      const value = validClock(input.quietEnd);
      if (!value) {
        res.status(400).json({ error: 'quietEnd 格式必须是 HH:MM' });
        return;
      }
      patch.quietEnd = value;
    }
    if (input.weeklyReportTime !== undefined) {
      const value = validClock(input.weeklyReportTime);
      if (!value) {
        res.status(400).json({ error: 'weeklyReportTime 格式必须是 HH:MM' });
        return;
      }
      patch.weeklyReportTime = value;
    }
    if (input.monthlyReportTime !== undefined) {
      const value = validClock(input.monthlyReportTime);
      if (!value) {
        res.status(400).json({ error: 'monthlyReportTime 格式必须是 HH:MM' });
        return;
      }
      patch.monthlyReportTime = value;
    }
    const numberFields: Array<[string, number, number]> = [
      ['maxPerHour', 1, 50],
      ['dailyTokenBudget', 1000, 10_000_000],
      ['maxP0BypassPerDay', 0, 10],
      ['companionPerDay', 1, 3],
      ['weeklyReportDay', 0, 6],
      ['monthlyReportDay', 1, 28],
      ['retentionDays', 1, 3650],
      ['userActivityGraceSeconds', 0, 3600],
    ];
    for (const [key, min, max] of numberFields) {
      if (input[key] === undefined) continue;
      const value = Number(input[key]);
      if (!Number.isFinite(value) || value < min || value > max) {
        res.status(400).json({ error: `${key} 必须在 ${min}-${max} 之间` });
        return;
      }
      patch[key] = Math.round(value);
    }
    for (const key of [
      'quietEnabled',
      'allowP0BypassQuiet',
      'briefingEnabled',
      'greetingEnabled',
      'companionEnabled',
      'reportEnabled',
      'paused',
    ]) {
      if (input[key] !== undefined) patch[key] = Boolean(input[key]);
    }
    if (input.pausedUntil !== undefined) {
      if (input.pausedUntil === null) patch.pausedUntil = null;
      else {
        const value = Number(input.pausedUntil);
        if (!Number.isFinite(value)) {
          res.status(400).json({ error: 'pausedUntil 必须是时间戳' });
          return;
        }
        patch.pausedUntil = value;
      }
    }

    const before = getProactiveSettings();
    const updated = updateProactiveSettings(patch);
    // 用户重新打开闲聊：清掉「连续未回复」的暂停与计数，避免开关看起来无效
    if (before.companionEnabled === false && updated.companionEnabled === true) {
      clearCompanionPause();
    }
    store.audit.log({
      actorType: 'user',
      action: 'proactive_settings_update',
      target: 'proactive_settings',
      detail: patch,
    });
    res.json(updated);
  });

  router.post('/global/proactive/companion/test', requireUserOrigin, (_req, res) => {
    res.json(triggerCompanionNow());
  });

  router.post('/global/proactive/pause', requireUserOrigin, (req, res) => {
    const paused = Boolean(req.body?.paused);
    const untilRaw = req.body?.until;
    let pausedUntil: number | null = null;
    if (untilRaw !== undefined && untilRaw !== null) {
      const value = Number(untilRaw);
      if (!Number.isFinite(value)) {
        res.status(400).json({ error: 'until 必须是时间戳' });
        return;
      }
      pausedUntil = value;
    }
    const updated = updateProactiveSettings({ paused, pausedUntil: paused ? pausedUntil : null });
    store.audit.log({
      actorType: 'user',
      action: 'proactive_pause',
      target: 'proactive_settings',
      detail: { paused, pausedUntil },
    });
    res.json(updated);
  });

  router.get('/global/proactive/status', (_req, res) => {
    res.json(getProactiveStatus());
  });

  router.get('/global/proactive/decisions', (req, res) => {
    const limit = Number(req.query.limit) || 100;
    res.json(store.proactiveDecisions.list({ limit }));
  });

  router.get('/global/proactive/briefings', (req, res) => {
    const date = typeof req.query.date === 'string' ? req.query.date : undefined;
    res.json(listBriefings(date));
  });

  router.post('/global/proactive/evaluate', requireUserOrigin, (_req, res) => {
    res.json(evaluateProactiveNow());
  });

  router.delete('/global/proactive/decisions/:id', requireUserOrigin, (req, res) => {
    if (!deleteProactiveDecision(req.params.id)) {
      res.status(404).json({ error: '判断记录不存在' });
      return;
    }
    res.json({ ok: true });
  });

  router.post('/global/attention/:id/feedback', requireUserOrigin, (req, res) => {
    const action = String(req.body?.action ?? '') as ProactiveFeedbackAction;
    if (!PROACTIVE_FEEDBACK_ACTIONS.includes(action)) {
      res.status(400).json({ error: '不支持的反馈动作' });
      return;
    }
    const minutes = req.body?.minutes === undefined ? undefined : Number(req.body.minutes);
    const item = applyFeedback(req.params.id, action, {
      minutes: Number.isFinite(minutes) ? minutes : undefined,
      note: typeof req.body?.note === 'string' ? req.body.note.slice(0, 200) : undefined,
    });
    if (!item) {
      res.status(404).json({ error: '关注项不存在' });
      return;
    }
    res.json(item);
  });

  // ---------------- 异步提案 / 信任中心 ----------------
  router.get('/proposals', (req, res) => {
    const status = typeof req.query.status === 'string' ? req.query.status : 'all';
    res.json({ pending: pendingProposalCount(), proposals: listProposals(status) });
  });

  router.post('/proposals/:id/decide', requireUserOrigin, (req, res) => {
    const input = (req.body ?? {}) as ProposalDecisionInput;
    if (input.decision !== 'approve' && input.decision !== 'reject') {
      res.status(400).json({ error: 'decision 必须是 approve 或 reject' });
      return;
    }
    const modifiedPayload =
      input.modifiedPayload && typeof input.modifiedPayload === 'object' && !Array.isArray(input.modifiedPayload)
        ? (input.modifiedPayload as Record<string, unknown>)
        : undefined;
    const proposal = decideProposal(
      req.params.id,
      input.decision,
      modifiedPayload,
      Boolean(input.trust),
      str(input.reason, 300),
    );
    if (!proposal) {
      res.status(404).json({ error: '提案不存在' });
      return;
    }
    res.json(proposal);
  });

  router.get('/trust', (_req, res) => {
    res.json(listTrustGrants());
  });

  router.delete('/trust/:id', requireUserOrigin, (req, res) => {
    const grant = revokeTrustGrant(req.params.id);
    if (!grant) {
      res.status(404).json({ error: '信任记录不存在' });
      return;
    }
    res.json(grant);
  });

  // ---------------- 长期记忆（用户 UI） ----------------
  router.get('/memory/settings', (_req, res) => {
    res.json({ autoConfirmLowRisk: autoConfirmLowRisk() });
  });

  router.patch('/memory/settings', requireUserOrigin, (req, res) => {
    if (typeof req.body?.autoConfirmLowRisk !== 'boolean') {
      res.status(400).json({ error: 'autoConfirmLowRisk 必须是布尔值' });
      return;
    }
    setAutoConfirmLowRisk(req.body.autoConfirmLowRisk);
    res.json({ autoConfirmLowRisk: autoConfirmLowRisk() });
  });

  router.get('/memories', (req, res) => {
    const q = typeof req.query.q === 'string' ? req.query.q.slice(0, 200) : '';
    const kind = memoryKindFilter(req.query.kind);
    const status = memoryStatusFilter(req.query.status);
    const scope = memoryScopeFilter(req.query.scope);
    const limit = Number(req.query.limit) || 100;
    res.json(listMemories({ q, kind, status, scope, limit }));
  });

  router.get('/memories/tombstones', (req, res) => {
    const limit = Number(req.query.limit) || 50;
    res.json(store.memories.listTombstones(limit));
  });

  router.post('/memories', requireUserOrigin, (req, res) => {
    const content = str(req.body?.content, 4000).trim();
    if (!content) {
      res.status(400).json({ error: '记忆内容不能为空' });
      return;
    }
    try {
      const result = createMemory({
        content,
        kind: memoryKindValue(req.body?.kind, 'fact'),
        importance: Number(req.body?.importance ?? 0.6),
        scope: memoryScopeValue(req.body?.scope, 'global'),
        sourceType: 'user',
        confidence: 0.95,
      });
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : '创建记忆失败' });
    }
  });

  router.patch('/memories/:id', requireUserOrigin, (req, res) => {
    const patch: { content?: string; kind?: MemoryKind; importance?: number; confidence?: number } = {};
    if (req.body?.content !== undefined) patch.content = str(req.body.content, 4000);
    if (req.body?.kind !== undefined) patch.kind = memoryKindValue(req.body.kind, 'fact');
    if (req.body?.importance !== undefined) patch.importance = Number(req.body.importance);
    if (req.body?.confidence !== undefined) patch.confidence = Number(req.body.confidence);
    try {
      res.json(updateMemory(req.params.id, patch));
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : '更新记忆失败' });
    }
  });

  router.delete('/memories/:id', requireUserOrigin, (req, res) => {
    try {
      res.json(deleteMemory(req.params.id, str(req.query.reason, 200) || '用户删除'));
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : '删除记忆失败' });
    }
  });

  router.post('/memories/:id/restore', requireUserOrigin, (req, res) => {
    try {
      res.json(restoreMemory(req.params.id));
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : '恢复记忆失败' });
    }
  });

  router.post('/memories/:id/confirm', requireUserOrigin, (req, res) => {
    try {
      res.json(confirmMemory(req.params.id));
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : '确认记忆失败' });
    }
  });

  router.post('/memories/:id/reject', requireUserOrigin, (req, res) => {
    try {
      res.json(rejectMemory(req.params.id, str(req.body?.reason, 200) || '用户拒绝'));
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : '拒绝记忆失败' });
    }
  });

  // ---------------- 承诺 / 房间摘要 ----------------
  router.get('/commitments', (req, res) => {
    const status = typeof req.query.status === 'string' ? req.query.status : 'all';
    const limit = Number(req.query.limit) || 100;
    res.json(
      listCommitments({
        status:
          status === 'open' || status === 'done' || status === 'cancelled' || status === 'all'
            ? status
            : 'all',
        limit,
      }),
    );
  });

  router.post('/commitments', requireUserOrigin, (req, res) => {
    const content = redactSecrets(str(req.body?.content, 1000).trim());
    if (!content) {
      res.status(400).json({ error: '承诺内容不能为空' });
      return;
    }
    const dueRaw = req.body?.dueAt;
    if (dueRaw !== undefined && dueRaw !== null && dueRaw !== '' && Number.isNaN(Date.parse(String(dueRaw)))) {
      res.status(400).json({ error: '截止时间格式无效' });
      return;
    }
    const dueAt = typeof dueRaw === 'number' ? dueRaw : dueRaw ? Date.parse(String(dueRaw)) : null;
    try {
      const commitment = store.commitments.create({
        owner: str(req.body?.owner, 40) || '我',
        content,
        dueAt: Number.isFinite(dueAt as number) ? (dueAt as number) : null,
      });
      store.audit.log({ actorType: 'user', action: 'commitment_create', target: commitment.id });
      res.json(commitment);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : '创建承诺失败' });
    }
  });

  router.post('/commitments/:id/close', requireUserOrigin, (req, res) => {
    const status = req.body?.status === 'cancelled' ? 'cancelled' : 'done';
    const commitment = store.commitments.close(req.params.id, status);
    if (!commitment) {
      res.status(404).json({ error: '承诺不存在' });
      return;
    }
    store.audit.log({ actorType: 'user', action: 'commitment_close', target: commitment.id, detail: { status } });
    res.json(commitment);
  });

  router.get('/room-summaries', (_req, res) => {
    res.json(store.roomSummaries.list());
  });

  // ---------------- 会话（--resume） ----------------
  router.get('/agent-sessions', (req, res) => {
    const roomId = typeof req.query.roomId === 'string' ? req.query.roomId : undefined;
    res.json(store.agentSessions.list(roomId ? { roomId } : {}));
  });

  // 手动压缩：受 10 分钟防抖 + 每日上限约束（runSessionSummary 内校验防抖）
  router.post('/agent-sessions/:agentId/:roomId/compact', requireUserOrigin, (req, res) => {
    const { agentId, roomId } = req.params;
    const agent = store.agents.get(agentId);
    if (!agent) {
      res.status(404).json({ error: 'Agent 不存在' });
      return;
    }
    if (agent.agentRole !== 'room_secretary' && agent.agentRole !== 'global_assistant') {
      res.status(400).json({ error: '只有房间秘书或总助的会话支持压缩' });
      return;
    }
    if (!store.rooms.get(roomId)) {
      res.status(404).json({ error: '房间不存在' });
      return;
    }
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    const usedToday = store.audit
      .list(1000)
      .filter(
        (entry) =>
          entry.action === 'session_summary_manual' &&
          entry.target === `${agentId}:${roomId}` &&
          entry.createdAt >= todayStart.getTime(),
      ).length;
    if (usedToday >= SESSION_SUMMARY_DAILY_LIMIT) {
      res.status(429).json({ error: `今日手动压缩已达上限（${SESSION_SUMMARY_DAILY_LIMIT} 次）` });
      return;
    }
    const check = detectSessionCompaction(agentId, roomId);
    if (check.reason === 'debounced') {
      res.status(429).json({ error: '10 分钟内已压缩过，请稍后再试' });
      return;
    }
    if (check.reason === 'retry_paused') {
      res.status(429).json({ error: '摘要连续失败，请 24 小时后再试' });
      return;
    }
    try {
      const run = runSessionSummary(agentId, roomId, 'manual');
      res.status(202).json({ ok: true, runId: run.id, status: run.status });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : '压缩上下文失败' });
    }
  });

  router.delete('/agent-sessions/:agentId/:roomId', requireUserOrigin, (req, res) => {
    store.agentSessions.remove(req.params.agentId, req.params.roomId);
    res.json({ ok: true });
  });

  // ---------------- 全局实时事件（单条多路复用流） ----------------
  router.get('/events', (req, res) => {
    console.log(
      '[events] connected',
      JSON.stringify({
        ua: (req.header('user-agent') ?? '').slice(0, 80),
        xff: req.header('x-forwarded-for') ?? null,
        login: req.header('tailscale-user-login') ?? null,
      }),
    );
    sseHeaders(res);
    res.write('retry: 3000\n\n');
    const roomsParam = typeof req.query.rooms === 'string' ? req.query.rooms : '';
    const rooms = roomsParam
      ? new Set(
          roomsParam
            .split(',')
            .map((item) => item.trim())
            .filter(Boolean),
        )
      : null;
    const rawSince =
      req.header('last-event-id') ?? (typeof req.query.since === 'string' ? req.query.since : '');
    const since = rawSince && Number.isInteger(Number(rawSince)) ? Number(rawSince) : null;
    const detach = attachEvents(res, rooms, since);
    const heartbeat = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        // 忽略断开
      }
    }, 15_000);
    req.on('close', () => {
      console.log('[events] closed', req.header('tailscale-user-login') ?? req.socket.remoteAddress);
      clearInterval(heartbeat);
      detach();
    });
  });

  // ---------------- 房间实时事件（SSE，兼容旧客户端） ----------------
  router.get('/rooms/:id/events', (req, res) => {
    const room = store.rooms.get(req.params.id);
    if (!room) {
      res.status(404).json({ error: '房间不存在' });
      return;
    }
    sseHeaders(res);
    res.write(': connected\n\n');
    const detach = attachRoom(room.id, res);
    const heartbeat = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        // 忽略断开
      }
    }, 15_000);
    req.on('close', () => {
      clearInterval(heartbeat);
      detach();
    });
  });

  // ---------------- 消息 ----------------
  router.get('/rooms/:id/messages', (req, res) => {
    const room = store.rooms.get(req.params.id);
    if (!room) {
      res.status(404).json({ error: '房间不存在' });
      return;
    }
    const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 300));
    res.json(store.messages.list(room.id, limit));
  });

  // 向前翻历史：?before=<createdAt>_<id>&limit=50
  router.get('/rooms/:id/messages/page', (req, res) => {
    const room = store.rooms.get(req.params.id);
    if (!room) {
      res.status(404).json({ error: '房间不存在' });
      return;
    }
    const before = typeof req.query.before === 'string' ? req.query.before : '';
    let beforeCreatedAt: number | null = null;
    let beforeId: string | null = null;
    if (before) {
      const match = /^(\d+)_(.+)$/.exec(before);
      if (!match) {
        res.status(400).json({ error: '无效的消息游标' });
        return;
      }
      beforeCreatedAt = Number(match[1]);
      beforeId = match[2];
    }
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
    res.json(store.messages.listPage(room.id, { beforeCreatedAt, beforeId, limit }));
  });

  router.post('/rooms/:id/messages', requireUserOrigin, (req, res) => {
    const room = store.rooms.get(req.params.id);
    if (!room) {
      res.status(404).json({ error: '房间不存在' });
      return;
    }
    const input = (req.body ?? {}) as SendMessageInput;
    const content = str(input.content).trim();

    const attachmentIds = Array.isArray(input.attachmentIds)
      ? input.attachmentIds.filter((id): id is string => typeof id === 'string').slice(0, MAX_ATTACHMENTS)
      : [];
    const attachments = store.uploads
      .listByIds(attachmentIds)
      .filter((record) => record.roomId === room.id)
      .map((record) => store.uploads.toAttachment(record));

    if (!content && !attachments.length) {
      res.status(400).json({ error: '消息不能为空' });
      return;
    }
    if (content.length > MAX_MESSAGE_LENGTH) {
      res.status(400).json({ error: '消息过长' });
      return;
    }

    const agent = pickAgent(room, content || '图片', input.agentId ?? null);
    if (!agent) {
      const hasAgents = store.agents.list(room.id).length > 0;
      res.status(400).json({
        error: hasAgents
          ? '请 @ 一个 Agent，或在房间设置中指定默认 Agent'
          : '还没有可用的 Agent，请先在右侧「成员」中添加并启动 Bridge',
      });
      return;
    }

    const quote: QuoteRef | null = input.quote
      ? {
          messageId: str(input.quote.messageId, 64),
          senderName: str(input.quote.senderName, 40),
          excerpt: str(input.quote.excerpt, 300),
        }
      : null;

    const prompt = content || '请查看并处理我发送的图片。';
    // 纯图片消息没有文本，用附件 id 参与去重，避免第二张图复用第一张的运行
    const dedupeSeed = content
      ? prompt
      : `${prompt}|${attachments
          .map((attachment) => attachment.id)
          .sort()
          .join(',')}`;
    // 队列已满时不要先落用户消息，避免出现“有消息没有运行”的孤儿
    if (!store.runs.findActiveByDedupe(dedupeKey(room.id, dedupeSeed))) {
      try {
        assertCapacity(agent, 'user');
      } catch (err) {
        res.status(429).json({ error: err instanceof Error ? err.message : '队列已满' });
        return;
      }
    }

    const message = store.messages.create({
      roomId: room.id,
      senderType: 'user',
      senderId: null,
      senderName: '我',
      content,
      kind: 'chat',
      quote,
      attachments,
    });
    broadcastRoom(room.id, { type: 'message_end', message });

    const run = createRun(room, agent, prompt, attachments, 'user', dedupeSeed);
    res.json({ message, run, agent });
  });

  // ---------------- 图片上传 ----------------
  router.post('/rooms/:id/uploads', requireUserOrigin, (req, res) => {
    const room = store.rooms.get(req.params.id);
    if (!room) {
      res.status(404).json({ error: '房间不存在' });
      return;
    }
    imageUpload.array('files', MAX_ATTACHMENTS)(req, res, (err) => {
      if (err) {
        const message = err instanceof Error ? err.message : '上传失败';
        res.status(400).json({ error: /File too large/i.test(message) ? '图片不能超过 10 MB' : message });
        return;
      }
      const files = (req.files as Express.Multer.File[]) ?? [];
      if (!files.length) {
        res.status(400).json({ error: '没有收到图片' });
        return;
      }
      const attachments = files.map((file) => {
        let original = file.originalname;
        try {
          original = Buffer.from(file.originalname, 'latin1').toString('utf8');
        } catch {
          // 保持原样
        }
        return store.uploads.create({
          roomId: room.id,
          name: original.slice(0, 120) || 'image',
          mimeType: file.mimetype,
          size: file.size,
          path: file.path,
        });
      });
      res.json(attachments);
    });
  });

  router.get('/uploads/:id', (req, res) => {
    const record = store.uploads.getRecord(req.params.id);
    if (!record) {
      res.status(404).json({ error: '图片不存在' });
      return;
    }
    res.setHeader('Content-Type', record.mimeType || 'application/octet-stream');
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    res.sendFile(path.resolve(record.path));
  });

  /** Agent 主动发图：Bridge 读取本机图片后以 base64 回传 */
  router.post('/bridge/runs/:runId/images', rejectProactiveWrites, (req, res) => {
    const token = typeof req.header('x-run-token') === 'string' ? req.header('x-run-token')! : '';
    const run = store.runs.get(req.params.runId);
    if (!run) {
      res.status(404).json({ error: '运行记录不存在' });
      return;
    }
    if (!store.runs.tokenOk(run.id, token)) {
      res.status(401).json({ error: '运行令牌无效' });
      return;
    }
    if (run.status !== 'running') {
      res.status(400).json({ error: '运行已结束，无法发送图片' });
      return;
    }
    const agent = store.agents.get(run.agentId);
    if (!agent) {
      res.status(404).json({ error: 'Agent 不存在' });
      return;
    }

    const mimeType = str(req.body?.mimeType, 80).toLowerCase();
    if (!ALLOWED_IMAGE_TYPES.has(mimeType)) {
      res.status(400).json({ error: '只支持 PNG / JPG / WebP / GIF 图片' });
      return;
    }
    const encoded = typeof req.body?.dataBase64 === 'string' ? req.body.dataBase64 : '';
    if (!encoded) {
      res.status(400).json({ error: '图片内容为空' });
      return;
    }
    let buffer: Buffer;
    try {
      buffer = Buffer.from(encoded, 'base64');
    } catch {
      res.status(400).json({ error: '图片编码无效' });
      return;
    }
    if (!buffer.length) {
      res.status(400).json({ error: '图片内容为空' });
      return;
    }
    if (buffer.length > MAX_IMAGE_BYTES) {
      res.status(400).json({ error: '图片不能超过 10 MB' });
      return;
    }

    const ext = IMAGE_EXT[mimeType] ?? 'png';
    const stored = path.join(uploadDir, `${crypto.randomUUID()}.${ext}`);
    try {
      writeFileSync(stored, buffer);
    } catch {
      res.status(500).json({ error: '保存图片失败' });
      return;
    }

    const name = str(req.body?.fileName, 160).trim() || `agent-image.${ext}`;
    const caption = str(req.body?.caption, 2000).trim();
    const attachment = store.uploads.create({
      roomId: run.roomId,
      name,
      mimeType,
      size: buffer.length,
      path: stored,
    });

    const message = store.messages.create({
      roomId: run.roomId,
      senderType: 'agent',
      senderId: agent.id,
      senderName: agent.name,
      content: caption,
      kind: 'chat',
      runId: run.id,
      attachments: [attachment],
      meta: {
        agent: {
          id: agent.id,
          name: agent.name,
          emoji: agent.emoji,
          color: agent.color,
          role: agent.role,
        },
        image: true,
      },
    });
    broadcastRoom(run.roomId, { type: 'message_end', message });
    res.json({ ok: true, message, attachment });
  });

  // ---------------- Agent ----------------
  router.post('/rooms/:id/agents', requireUserOrigin, (req, res) => {
    const room = store.rooms.get(req.params.id);
    if (!room) {
      res.status(404).json({ error: '房间不存在' });
      return;
    }
    if (room.kind === 'global') {
      res.status(400).json({ error: '总部只保留总助，成员请添加到普通群聊' });
      return;
    }
    const input = (req.body ?? {}) as AgentInput;
    const name = str(input.name, 20).trim();
    const command = str(input.command, 500).trim();
    if (!name) {
      res.status(400).json({ error: '请填写 Agent 名字' });
      return;
    }
    if (!command) {
      res.status(400).json({ error: '请填写执行命令' });
      return;
    }
    if (store.agents.findByName(room.id, name)) {
      res.status(409).json({ error: `「${name}」已存在` });
      return;
    }
    const bridgeId =
      input.bridgeId === undefined || input.bridgeId === null
        ? (store.bridges.list()[0]?.id ?? null)
        : str(input.bridgeId);

    const cliPreset: CliPreset = CLI_PRESETS.includes(input.cliPreset as CliPreset)
      ? (input.cliPreset as CliPreset)
      : 'custom';
    const permissionLevel: PermissionLevel = PERMISSION_LEVELS.includes(input.permissionLevel as PermissionLevel)
      ? (input.permissionLevel as PermissionLevel)
      : 'workspace';
    const approvalMode: ApprovalMode = APPROVAL_MODES.includes(input.approvalMode as ApprovalMode)
      ? (input.approvalMode as ApprovalMode)
      : 'risky';
    const permissionArgs =
      input.permissionArgs !== undefined
        ? str(input.permissionArgs, 300)
        : (PRESET_ARGS[cliPreset]?.[permissionLevel] ?? '');
    const permissionRelay =
      input.permissionRelay !== undefined
        ? Boolean(input.permissionRelay)
        : supportsPermissionRelay(cliPreset);

    const agent = store.agents.create({
      roomId: room.id,
      name,
      emoji: str(input.emoji, 8) || '🤖',
      color: str(input.color, 16) || undefined,
      role: str(input.role, 60),
      command,
      cwd: str(input.cwd, 300),
      bridgeId,
      cliPreset,
      permissionLevel,
      approvalMode,
      permissionArgs,
      maxRuntimeMinutes: clamp(Number(input.maxRuntimeMinutes ?? 30), 1, 120),
      maxOutputKb: clamp(Number(input.maxOutputKb ?? 512), 1, 10240),
      permissionRelay,
    });
    broadcastRoom(room.id, { type: 'agent_update', agent });
    res.json(agent);
  });

  router.patch('/agents/:id', requireUserOrigin, (req, res) => {
    const agent = store.agents.raw(req.params.id);
    if (!agent) {
      res.status(404).json({ error: 'Agent 不存在' });
      return;
    }
    // 隐藏的系统成员（记忆整理员 / 主动判断员）由 Hub 内部维护，
    // 不允许通过 REST 修改任何字段，避免把维护运行重定向到任意 Bridge / 工作目录。
    if (agent.hidden) {
      res.status(400).json({ error: '系统维护成员由 Hub 管理，不能通过接口修改' });
      return;
    }
    const input = (req.body ?? {}) as Partial<AgentInput>;
    const patch: Record<string, unknown> = {};
    if (input.name !== undefined) {
      const name = str(input.name, 20).trim();
      if (!name) {
        res.status(400).json({ error: '名字不能为空' });
        return;
      }
      patch.name = name;
    }
    if (input.emoji !== undefined) patch.emoji = str(input.emoji, 8) || '🤖';
    if (input.color !== undefined) patch.color = str(input.color, 16) || '#5B8DEF';
    if (input.role !== undefined) patch.role = str(input.role, 60);
    if (input.command !== undefined) {
      const command = str(input.command, 500).trim();
      if (!command) {
        res.status(400).json({ error: '执行命令不能为空' });
        return;
      }
      patch.command = command;
    }
    if (input.cwd !== undefined) patch.cwd = str(input.cwd, 300);
    if (input.bridgeId !== undefined) patch.bridgeId = input.bridgeId ? str(input.bridgeId) : null;

    // ---- 权限字段 ----
    const nextPreset: CliPreset = CLI_PRESETS.includes(input.cliPreset as CliPreset)
      ? (input.cliPreset as CliPreset)
      : agent.cliPreset;
    const nextLevel: PermissionLevel = PERMISSION_LEVELS.includes(input.permissionLevel as PermissionLevel)
      ? (input.permissionLevel as PermissionLevel)
      : agent.permissionLevel;
    if (input.cliPreset !== undefined) patch.cliPreset = nextPreset;
    if (input.permissionLevel !== undefined) patch.permissionLevel = nextLevel;
    if (input.approvalMode !== undefined) {
      if (!APPROVAL_MODES.includes(input.approvalMode as ApprovalMode)) {
        res.status(400).json({ error: '审批策略无效' });
        return;
      }
      patch.approvalMode = input.approvalMode as ApprovalMode;
    }
    if (input.permissionArgs !== undefined) {
      patch.permissionArgs = str(input.permissionArgs, 300);
    } else if (input.cliPreset !== undefined || input.permissionLevel !== undefined) {
      patch.permissionArgs = PRESET_ARGS[nextPreset]?.[nextLevel] ?? '';
    }
    if (input.maxRuntimeMinutes !== undefined) {
      patch.maxRuntimeMinutes = clamp(Number(input.maxRuntimeMinutes), 1, 120);
    }
    if (input.maxOutputKb !== undefined) {
      patch.maxOutputKb = clamp(Number(input.maxOutputKb), 1, 10240);
    }
    if (input.permissionRelay !== undefined) {
      patch.permissionRelay = Boolean(input.permissionRelay);
    }

    // 改了执行环境/命令/预设后，旧 session id 可能无法解析（CLI 会话按机器与目录保存）
    const sessionChanged =
      (patch.cwd !== undefined && patch.cwd !== agent.cwd) ||
      (patch.bridgeId !== undefined && patch.bridgeId !== agent.bridgeId) ||
      (patch.command !== undefined && patch.command !== agent.command) ||
      (patch.cliPreset !== undefined && patch.cliPreset !== agent.cliPreset) ||
      (patch.permissionRelay !== undefined && Boolean(patch.permissionRelay) !== agent.permissionRelay);
    if (sessionChanged) store.agentSessions.removeByAgent(agent.id);

    const updated = store.agents.update(agent.id, patch);
    if (updated) broadcastRoom(agent.roomId, { type: 'agent_update', agent: updated });
    res.json(updated);
  });

  router.delete('/agents/:id', requireUserOrigin, (req, res) => {
    const agent = store.agents.raw(req.params.id);
    if (!agent) {
      res.status(404).json({ error: 'Agent 不存在' });
      return;
    }
    if (agent.agentRole === 'global_assistant' || agent.hidden || agent.agentRole === 'memory_curator') {
      res.status(400).json({ error: '系统成员不能删除' });
      return;
    }
    for (const run of store.runs.openByAgent(agent.id)) stopRun(run.id);
    store.agents.remove(agent.id);
    const room = store.rooms.get(agent.roomId);
    if (room?.defaultAgentId === agent.id) store.rooms.update(room.id, { defaultAgentId: null });
    broadcastRoom(agent.roomId, { type: 'agent_removed', agentId: agent.id });
    res.json({ ok: true });
  });

  // ---------------- Bridge ----------------
  router.get('/bridges', (_req, res) => {
    res.json(store.bridges.list());
  });

  router.post('/bridges', requireUserOrigin, (req, res) => {
    const name = str(req.body?.name, 40).trim() || '我的电脑';
    const { bridge, token } = store.bridges.create(name);
    // 完整 Token 只在创建响应里回显一次，列表接口不再返回。
    res.json({ ...bridge, token });
  });

  router.post('/bridges/:id/rotate', requireUserOrigin, (req, res) => {
    const result = store.bridges.rotate(req.params.id);
    if (!result) {
      res.status(404).json({ error: 'Bridge 不存在' });
      return;
    }
    res.json({
      ...result.bridge,
      token: result.token,
      previousTokenExpiresAt: result.previousTokenExpiresAt,
    });
  });

  router.delete('/bridges/:id', requireUserOrigin, (req, res) => {
    const bridge = store.bridges.get(req.params.id);
    if (!bridge) {
      res.status(404).json({ error: 'Bridge 不存在' });
      return;
    }
    // 解绑后旧会话不再可恢复
    for (const room of store.rooms.list()) {
      for (const agent of store.agents.list(room.id)) {
        if (agent.bridgeId === bridge.id) store.agentSessions.removeByAgent(agent.id);
      }
    }
    store.bridges.remove(bridge.id);
    for (const room of store.rooms.list()) {
      for (const agent of store.agents.list(room.id)) {
        broadcastRoom(room.id, { type: 'agent_update', agent });
      }
    }
    res.json({ ok: true });
  });

  // ---------------- 运行控制 ----------------
  router.post('/runs/:id/stop', requireUserOrigin, (req, res) => {
    const run = stopRun(req.params.id);
    if (!run) {
      res.status(404).json({ error: '运行记录不存在' });
      return;
    }
    res.json(run);
  });

  /** 审批：approve 放行 / deny 拒绝 */
  router.post('/runs/:id/approve', requireUserOrigin, (req, res) => {
    const input = (req.body ?? {}) as ApprovalInput;
    if (input.decision !== 'approve' && input.decision !== 'deny') {
      res.status(400).json({ error: 'decision 必须是 approve 或 deny' });
      return;
    }
    const run = store.runs.get(req.params.id);
    if (!run) {
      res.status(404).json({ error: '运行记录不存在' });
      return;
    }
    if (run.status !== 'pending_approval') {
      res.status(400).json({ error: '该任务当前不在待审批状态' });
      return;
    }
    const result = approveRun(run.id, input.decision, str(input.reason, 200));
    res.json(result);
  });

  /** 工具级授权：用户在房间内允许 / 拒绝 */
  router.post('/permissions/:id/decide', requireUserOrigin, (req, res) => {
    const input = (req.body ?? {}) as PermissionDecisionInput;
    if (input.decision !== 'allow' && input.decision !== 'deny') {
      res.status(400).json({ error: 'decision 必须是 allow 或 deny' });
      return;
    }
    const scope = input.scope === 'session' ? 'session' : 'once';
    const updated = decidePermission(req.params.id, input.decision, scope, str(input.reason, 300));
    if (!updated) {
      res.status(404).json({ error: '权限请求不存在' });
      return;
    }
    res.json(updated);
  });

  /** 请求工具级授权（MCP 权限工具调用，Run 专属令牌） */
  router.post('/bridge/runs/:runId/permission', (req, res) => {
    const token = typeof req.header('x-run-token') === 'string' ? req.header('x-run-token')! : '';
    const run = store.runs.get(req.params.runId);
    if (!run) {
      res.status(404).json({ error: '运行记录不存在' });
      return;
    }
    if (!store.runs.tokenOk(run.id, token)) {
      res.status(401).json({ error: '运行令牌无效' });
      return;
    }
    const toolName = str(req.body?.toolName, 80) || 'UnknownTool';
    const rawInput = req.body?.toolInput;
    const toolInput =
      rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)
        ? (rawInput as Record<string, unknown>)
        : {};
    try {
      const request = requestToolPermission(run.id, toolName, toolInput);
      res.json(request);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : '无法创建权限请求' });
    }
  });

  /** 阻塞等待授权结果（Run 专属令牌） */
  router.get('/bridge/permission/:id/wait', async (req, res) => {
    const token = typeof req.header('x-run-token') === 'string' ? req.header('x-run-token')! : '';
    const request = store.permissionRequests.get(req.params.id);
    if (!request) {
      res.status(404).json({ error: '权限请求不存在' });
      return;
    }
    if (!store.runs.tokenOk(request.runId, token)) {
      res.status(401).json({ error: '运行令牌无效' });
      return;
    }
    const timeout = Math.min(Math.max(Number(req.query.timeout) || 540_000, 5_000), 600_000);
    const result = await waitForPermission(request.id, timeout);
    res.json(result);
  });

  // ---------------- 秘书编排（Bridge 子进程调用） ----------------
  // 子进程只持有本次 Run 的专属令牌（x-run-token），拿不到 Bridge Token，
  // 因此不能用别人的 runId 冒充房间秘书/总助。
  const authRun = (req: Request, res: Response) => {
    const token = typeof req.header('x-run-token') === 'string' ? req.header('x-run-token')! : '';
    const run = store.runs.get(req.params.runId);
    if (!run) {
      res.status(404).json({ error: '运行记录不存在' });
      return null;
    }
    if (!store.runs.tokenOk(run.id, token)) {
      res.status(401).json({ error: '运行令牌无效' });
      return null;
    }
    if (run.status !== 'running') {
      res.status(409).json({ error: '运行已结束' });
      return null;
    }
    const agent = store.agents.get(run.agentId);
    if (!agent) {
      res.status(404).json({ error: 'Agent 不存在' });
      return null;
    }
    return { run, agent };
  };

  router.get('/bridge/runs/:runId/agents', (req, res) => {
    const auth = authRun(req, res);
    if (!auth) return;
    res.json(
      store.agents.list(auth.run.roomId).map((agent) => ({
        id: agent.id,
        name: agent.name,
        role: agent.role,
        agentRole: agent.agentRole,
        emoji: agent.emoji,
        online: agent.online,
        status: agent.status,
        isSecretary: agent.isSecretary,
      })),
    );
  });

  router.post('/bridge/runs/:runId/spawn', rejectProactiveWrites, (req, res) => {
    const auth = authRun(req, res);
    if (!auth) return;
    const input = (req.body ?? {}) as SpawnAgentInput;
    const name = str(input.name, 20).trim();
    if (!name) {
      res.status(400).json({ error: '子 Agent 名字不能为空' });
      return;
    }
    try {
      const agent = ensureSubAgent(auth.run.id, auth.agent, name, str(input.role, 60), str(input.emoji, 8));
      res.json(agent);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : '创建子 Agent 失败' });
    }
  });

  router.post('/bridge/runs/:runId/delegate', rejectProactiveWrites, (req, res) => {
    const auth = authRun(req, res);
    if (!auth) return;
    const input = (req.body ?? {}) as DelegateInput;
    const agentName = str(input.agentName, 20).trim();
    const instruction = str(input.instruction, 20_000).trim();
    if (!agentName || !instruction) {
      res.status(400).json({ error: 'agentName 与 instruction 必填' });
      return;
    }
    try {
      let target = store.agents.findByName(auth.run.roomId, agentName);
      if (!target || target.isSecretary) {
        target = ensureSubAgent(auth.run.id, auth.agent, agentName, str(input.role, 60), str(input.emoji, 8));
      }
      const run = createDelegatedRun(auth.run.id, auth.agent, target, instruction, str(input.taskTitle, 80));
      res.json({ run, agent: target });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : '委派失败' });
    }
  });

  router.post('/bridge/runs/:runId/wait', rejectProactiveWrites, async (req, res) => {
    const auth = authRun(req, res);
    if (!auth) return;
    const input = (req.body ?? {}) as { runIds?: string[]; timeoutSeconds?: number };
    const runIds = Array.isArray(input.runIds)
      ? input.runIds.filter((id): id is string => typeof id === 'string').slice(0, 20)
      : undefined;
    const timeoutMs = Math.min(Math.max(Number(input.timeoutSeconds) || 540, 5), 600) * 1000;
    try {
      const results = await waitForChildRuns(auth.run.id, runIds, timeoutMs);
      res.json(results);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : '等待子任务失败' });
    }
  });

  // ---------------- 秘书澄清提问 ----------------
  router.post('/bridge/runs/:runId/clarify', rejectProactiveWrites, (req, res) => {
    const auth = authRun(req, res);
    if (!auth) return;
    const input = (req.body ?? {}) as ClarifyInput;
    const question = str(input.question, 1000).trim();
    if (!question) {
      res.status(400).json({ error: '问题不能为空' });
      return;
    }
    try {
      const clarification = requestClarification(auth.run.id, question, input.options);
      res.json(clarification);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : '提问失败' });
    }
  });

  router.get('/bridge/clarifications/:id/wait', async (req, res) => {
    const token = typeof req.header('x-run-token') === 'string' ? req.header('x-run-token')! : '';
    const clarification = store.clarifications.get(req.params.id);
    if (!clarification) {
      res.status(404).json({ error: '提问不存在' });
      return;
    }
    if (!store.runs.tokenOk(clarification.runId, token)) {
      res.status(401).json({ error: '运行令牌无效' });
      return;
    }
    const timeout = Math.min(Math.max(Number(req.query.timeout) || 540_000, 5_000), 600_000);
    const result = await waitForClarification(clarification.id, timeout);
    res.json(result);
  });

  /** 用户在房间内回答澄清问题 */
  router.post('/rooms/:roomId/clarifications/:id/answer', requireUserOrigin, (req, res) => {
    const room = store.rooms.get(req.params.roomId);
    if (!room) {
      res.status(404).json({ error: '房间不存在' });
      return;
    }
    const input = (req.body ?? {}) as AnswerInput;
    const answer = str(input.answer, 4000).trim();
    if (!answer) {
      res.status(400).json({ error: '回答不能为空' });
      return;
    }
    const clarification = store.clarifications.get(req.params.id);
    if (!clarification || clarification.roomId !== room.id) {
      res.status(404).json({ error: '提问不存在' });
      return;
    }
    if (clarification.status !== 'pending') {
      res.status(400).json({ error: '该问题已处理' });
      return;
    }
    const updated = answerClarification(clarification.id, answer);
    res.json(updated);
  });

  // ---------------- 总助全局只读工具（Bridge 调用） ----------------
  // 仅 role = global_assistant 的运行可调用；每次调用写审计。
  const authGlobal = (req: Request, res: Response) => {
    const auth = authRun(req, res);
    if (!auth) return null;
    if (auth.agent.agentRole !== 'global_assistant') {
      res.status(403).json({ error: '只有总助可以使用全局只读工具' });
      return null;
    }
    return auth;
  };

  // 只读全局 / 提案工具：总助与主动判断员均可调用（判断员只读，写操作仍走提案）
  const authGlobalRead = (req: Request, res: Response) => {
    const auth = authRun(req, res);
    if (!auth) return null;
    if (auth.agent.agentRole !== 'global_assistant' && auth.agent.agentRole !== 'proactive_judge') {
      res.status(403).json({ error: '只有总助或主动判断员可以使用全局只读工具' });
      return null;
    }
    return auth;
  };

  // 主动判断回传：只有 proactive_judge 的 maintenance 运行可以提交
  router.post('/bridge/runs/:runId/proactive/decision', (req, res) => {
    const auth = authRun(req, res);
    if (!auth) return;
    if (auth.run.kind !== 'maintenance' || auth.agent.agentRole !== 'proactive_judge') {
      res.status(403).json({ error: '只有主动判断运行可以提交决策' });
      return;
    }
    try {
      const decision = submitProactiveDecision(auth.run.id, req.body ?? {});
      res.json({ ok: true, decisionId: decision.id, status: decision.status, decision });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : '提交判断失败' });
    }
  });

  router.get('/bridge/runs/:runId/global/rooms', (req, res) => {
    const auth = authGlobalRead(req, res);
    if (!auth) return;
    const overview = globalOverview();
    store.audit.log({
      actorType: 'agent',
      actorId: auth.agent.id,
      action: 'global_read',
      target: 'rooms',
      detail: { runId: auth.run.id },
    });
    res.json({
      generatedAt: overview.generatedAt,
      rooms: overview.rooms.map((item) => ({
        id: item.room.id,
        title: item.room.title,
        kind: item.room.kind,
        agentsOnline: item.agentsOnline,
        agentsTotal: item.agentsTotal,
        running: item.running,
        queued: item.queued,
        pendingApprovals: item.pendingApprovals,
        pendingClarifications: item.pendingClarifications,
        failedRuns24h: item.failedRuns24h,
        lastMessageAt: item.lastMessageAt,
        lastMessagePreview: item.lastMessagePreview,
      })),
    });
  });

  router.get('/bridge/runs/:runId/global/rooms/:roomId/digest', (req, res) => {
    const auth = authGlobalRead(req, res);
    if (!auth) return;
    const limit = Number(req.query.limit) || 40;
    const digest = roomDigest(req.params.roomId, limit);
    if (!digest) {
      res.status(404).json({ error: '房间不存在' });
      return;
    }
    store.audit.log({
      actorType: 'agent',
      actorId: auth.agent.id,
      action: 'global_read',
      target: `room:${req.params.roomId}`,
      detail: { runId: auth.run.id, limit },
    });
    res.json(digest);
  });

  router.get('/bridge/runs/:runId/global/search', (req, res) => {
    const auth = authGlobalRead(req, res);
    if (!auth) return;
    const query = str(req.query.q, 200).trim();
    if (!query) {
      res.status(400).json({ error: '缺少查询词 q' });
      return;
    }
    const roomId = typeof req.query.roomId === 'string' ? req.query.roomId : null;
    const limit = Number(req.query.limit) || 20;
    const hits = searchMessages(query, roomId, limit);
    store.audit.log({
      actorType: 'agent',
      actorId: auth.agent.id,
      action: 'global_read',
      target: 'search',
      detail: { runId: auth.run.id, query, roomId, hits: hits.length },
    });
    res.json({ query, hits });
  });

  router.get('/bridge/runs/:runId/global/attention', (req, res) => {
    const auth = authGlobalRead(req, res);
    if (!auth) return;
    const items = listAttention();
    store.audit.log({
      actorType: 'agent',
      actorId: auth.agent.id,
      action: 'global_read',
      target: 'attention',
      detail: { runId: auth.run.id, count: items.length },
    });
    res.json({ generatedAt: Date.now(), items });
  });

  // ---------------- 异步提案（总助 MCP） ----------------
  const PROPOSAL_TYPES: ProposalType[] = [
    'post_message',
    'delegate_to_agent',
    'delegate_to_room_secretary',
    'create_room',
    'create_task',
    'schedule_reminder',
    'interrupt_run',
  ];

  router.post('/bridge/runs/:runId/proposals', (req, res) => {
    const auth = authGlobalRead(req, res);
    if (!auth) return;
    const type = String(req.body?.type ?? '') as ProposalType;
    if (!PROPOSAL_TYPES.includes(type)) {
      res.status(400).json({ error: '不支持的提案类型' });
      return;
    }
    const rawPayload = req.body?.payload;
    const payload =
      rawPayload && typeof rawPayload === 'object' && !Array.isArray(rawPayload)
        ? (rawPayload as Record<string, unknown>)
        : {};
    const riskRaw = String(req.body?.risk ?? '');
    const risk = riskRaw === 'high' || riskRaw === 'medium' || riskRaw === 'low' ? riskRaw : undefined;
    try {
      const proposal = createProposal({
        type,
        roomId: str(req.body?.roomId, 64) || null,
        agentId: str(req.body?.agentId, 64) || null,
        payload,
        rationale: str(req.body?.rationale, 1000),
        risk,
        originRunId: auth.run.id,
      });
      res.json({ ok: true, proposalId: proposal.id, status: proposal.status, proposal });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : '创建提案失败' });
    }
  });

  router.get('/bridge/runs/:runId/proposals', (req, res) => {
    const auth = authGlobalRead(req, res);
    if (!auth) return;
    const status = typeof req.query.status === 'string' ? req.query.status : 'all';
    res.json({ ok: true, proposals: listProposals(status) });
  });

  // ---------------- 长期记忆（Bridge 子进程） ----------------
  const authMemoryRun = (req: Request, res: Response) => {
    const auth = authRun(req, res);
    if (!auth) return null;
    if (!memoryRoleAllowed(auth.agent.agentRole)) {
      res.status(403).json({ error: '只有房间秘书或总助可以使用长期记忆工具' });
      return null;
    }
    return auth;
  };

  router.post('/bridge/runs/:runId/memory/remember', rejectProactiveWrites, (req, res) => {
    const auth = authMemoryRun(req, res);
    if (!auth) return;
    const content = str(req.body?.content, 4000).trim();
    if (!content) {
      res.status(400).json({ error: '记忆内容不能为空' });
      return;
    }
    try {
      const result = rememberFromRun(auth.run, auth.agent, {
        content,
        kind: memoryKindValue(req.body?.kind, 'fact'),
        importance: Number(req.body?.importance ?? 0.6),
        scope: memoryScopeValue(req.body?.scope, 'global'),
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : '写入记忆失败' });
    }
  });

  router.post('/bridge/runs/:runId/memory/recall', rejectProactiveWrites, async (req, res) => {
    const auth = authMemoryRun(req, res);
    if (!auth) return;
    const query = str(req.body?.query, 200).trim();
    if (!query) {
      res.status(400).json({ error: '缺少检索词 query' });
      return;
    }
    const limit = Math.min(Math.max(Number(req.body?.limit) || 10, 1), 20);
    try {
      const memories = await recallForRun(auth.run, auth.agent, query, limit);
      res.json({ ok: true, memories });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : '检索记忆失败' });
    }
  });

  router.post('/bridge/runs/:runId/memory/commitment', rejectProactiveWrites, (req, res) => {
    const auth = authMemoryRun(req, res);
    if (!auth) return;
    const content = str(req.body?.content, 1000).trim();
    if (!content) {
      res.status(400).json({ error: '承诺内容不能为空' });
      return;
    }
    try {
      const commitment = addCommitmentFromRun(auth.run, auth.agent, {
        content,
        owner: str(req.body?.owner, 40) || undefined,
        dueAt: req.body?.dueAt ?? null,
      });
      res.json({ ok: true, commitment });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : '创建承诺失败' });
    }
  });

  router.post('/bridge/runs/:runId/memory/commitment/:id/close', rejectProactiveWrites, (req, res) => {
    const auth = authMemoryRun(req, res);
    if (!auth) return;
    const status = req.body?.status === 'cancelled' ? 'cancelled' : 'done';
    try {
      const commitment = completeCommitmentFromRun(auth.run, auth.agent, req.params.id, status);
      res.json({ ok: true, commitment });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : '关闭承诺失败' });
    }
  });

  router.get('/bridge/runs/:runId/memory/commitments', rejectProactiveWrites, (req, res) => {
    const auth = authMemoryRun(req, res);
    if (!auth) return;
    const status = typeof req.query.status === 'string' ? req.query.status : 'open';
    const commitmentList = listCommitments({
      status:
        status === 'open' || status === 'done' || status === 'cancelled' || status === 'all'
          ? status
          : 'open',
      roomId: auth.run.roomId,
      limit: 50,
    });
    res.json({ ok: true, commitments: commitmentList });
  });

  router.post('/bridge/runs/:runId/memory/room-summary', rejectProactiveWrites, (req, res) => {
    const auth = authMemoryRun(req, res);
    if (!auth) return;
    const summary = str(req.body?.summary, 1200).trim();
    if (!summary) {
      res.status(400).json({ error: '摘要不能为空' });
      return;
    }
    try {
      res.json({ ok: true, summary: saveRoomSummary(auth.run, auth.agent, summary) });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : '保存摘要失败' });
    }
  });

  router.post('/bridge/runs/:runId/memory/session-summary', rejectProactiveWrites, (req, res) => {
    const auth = authMemoryRun(req, res);
    if (!auth) return;
    // 只有记忆整理员的维护运行可以回传会话摘要
    if (auth.agent.agentRole !== 'memory_curator' || auth.run.kind !== 'maintenance') {
      res.status(403).json({ error: '只有记忆整理员的维护运行可以写入会话摘要' });
      return;
    }
    const agentId = str(req.body?.agentId ?? req.body?.agent_id, 100).trim();
    const roomId = str(req.body?.roomId ?? req.body?.room_id, 100).trim();
    const upToMessageId = str(
      req.body?.upToMessageId ?? req.body?.up_to_message_id,
      100,
    ).trim();
    const summary = str(req.body?.summary, 4000).trim();
    if (!agentId) {
      res.status(400).json({ error: '缺少 agent_id' });
      return;
    }
    if (!roomId) {
      res.status(400).json({ error: '缺少 room_id' });
      return;
    }
    if (!upToMessageId) {
      res.status(400).json({ error: '缺少 up_to_message_id' });
      return;
    }
    if (!summary) {
      res.status(400).json({ error: '摘要不能为空' });
      return;
    }
    try {
      const result = saveSessionSummaryFromRun(auth.run, auth.agent, {
        agentId,
        roomId,
        summary,
        upToMessageId,
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : '保存会话摘要失败' });
    }
  });

  // ---------------- Bridge 长连接（电脑端） ----------------
  router.get('/bridge/stream', (req, res) => {
    const token = bridgeToken(req);
    if (typeof req.query.token === 'string') {
      console.warn('[deprecated] Bridge Token 通过 URL query 传递，请改用 Authorization / x-bridge-token 头');
    }
    const bridge = token ? store.bridges.findByToken(token) : undefined;
    if (!bridge) {
      res.status(401).json({ error: 'Bridge Token 无效' });
      return;
    }
    sseHeaders(res);
    res.write(': bridge connected\n\n');
    const detach = attachBridge(bridge, res);
    const heartbeat = setInterval(() => {
      store.bridges.touch(bridge.id);
      try {
        res.write(': ping\n\n');
      } catch {
        // 忽略断开
      }
    }, 10_000);
    req.on('close', () => {
      clearInterval(heartbeat);
      detach();
    });
  });

  router.post('/bridge/heartbeat', (req, res) => {
    const token = bridgeToken(req);
    const bridge = token ? store.bridges.findByToken(token) : undefined;
    if (!bridge) {
      res.status(401).json({ error: 'Bridge Token 无效' });
      return;
    }
    store.bridges.touch(bridge.id);
    res.json({ ok: true, time: Date.now() });
  });

  router.post('/bridge/runs/:runId/events', (req, res) => {
    const token = bridgeToken(req);
    const bridge = token ? store.bridges.findByToken(token) : undefined;
    if (!bridge) {
      res.status(401).json({ error: 'Bridge Token 无效' });
      return;
    }
    const event = (req.body ?? {}) as BridgeEvent;
    if (!event || typeof event.type !== 'string') {
      res.status(400).json({ error: '事件格式错误' });
      return;
    }
    handleBridgeEvent(bridge.id, req.params.runId, event);
    res.json({ ok: true });
  });

  return router;
}
