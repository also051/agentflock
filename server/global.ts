import type {
  Agent,
  AttentionItem,
  DigestMessage,
  GlobalOverview,
  GlobalSearchHit,
  Room,
  RoomDigest,
  RoomOverview,
  Run,
} from '../shared/types.js';
import { db, store, toAttentionItem } from './db.js';
import { DEFAULT_AGENT_COMMAND, DEFAULT_AGENT_PRESET } from './permissions.js';

export const GLOBAL_ROOM_TITLE = '总部';
export const GLOBAL_ASSISTANT_NAME = '总助';

type Row = Record<string, unknown>;

const GLOBAL_ROOM_GREETING = [
  '👋 这里是总部。',
  '',
  '总助会汇总所有群聊的进展、审批与异常，并接收您跨群的任务安排。',
  '它只读全局信息；跨群发消息、派活、建房间等写操作都需要您先批准。',
  '',
  '您可以直接在这里交代目标，总助会决定是交给某个群的秘书，还是直接派给专家。',
].join('\n');

/**
 * 确保总部房间与总助存在。
 * - 总部房间 kind = 'global'，全库唯一
 * - 总助是唯一 role = 'global_assistant' 的 Agent
 */
export function ensureGlobalAssistant(): { room: Room; assistant: Agent } {
  let room = store.rooms.getGlobal();
  let createdRoom = false;
  if (!room) {
    room = store.rooms.create(GLOBAL_ROOM_TITLE, 'global');
    createdRoom = true;
  }

  const roomAgents = store.agents.list(room.id);
  let assistant = roomAgents.find((agent) => agent.agentRole === 'global_assistant');
  if (!assistant) {
    const named = roomAgents.find((agent) => agent.name === GLOBAL_ASSISTANT_NAME);
    if (named) {
      assistant = store.agents.update(named.id, {
        agentRole: 'global_assistant',
        depth: 0,
        role: named.role || '总助 · 全局调度',
      });
    } else {
      const bridgeId = pickBridgeId();
      assistant = store.agents.create({
        roomId: room.id,
        name: GLOBAL_ASSISTANT_NAME,
        emoji: '🏛️',
        color: '#0F766E',
        role: '总助 · 全局调度',
        command: DEFAULT_AGENT_COMMAND,
        cwd: pickCwd(),
        bridgeId,
        cliPreset: DEFAULT_AGENT_PRESET,
        permissionLevel: 'workspace',
        approvalMode: 'risky',
        permissionArgs: '',
        maxRuntimeMinutes: 30,
        maxOutputKb: 512,
        permissionRelay: true,
        agentRole: 'global_assistant',
        depth: 0,
      });
    }
  }

  if (!assistant) throw new Error('无法创建总助');
  if (room.defaultAgentId !== assistant.id) {
    room = store.rooms.update(room.id, { defaultAgentId: assistant.id }) ?? room;
  }
  if (createdRoom) {
    store.messages.create({
      roomId: room.id,
      senderType: 'system',
      senderId: null,
      senderName: '系统',
      content: GLOBAL_ROOM_GREETING,
      kind: 'system',
    });
  }
  return { room, assistant };
}

/** 优先复用已有秘书所在的 Bridge / 工作目录，让总助开箱即用 */
function pickBridgeId(): string | null {
  for (const room of store.rooms.list()) {
    for (const agent of store.agents.list(room.id)) {
      if (agent.bridgeId && agent.agentRole !== 'global_assistant') return agent.bridgeId;
    }
  }
  return store.bridges.list()[0]?.id ?? null;
}

function pickCwd(): string {
  for (const room of store.rooms.list()) {
    for (const agent of store.agents.list(room.id)) {
      if (agent.cwd && agent.agentRole !== 'global_assistant') return agent.cwd;
    }
  }
  return '';
}

function lastMessage(roomId: string): { content: string; createdAt: number } | undefined {
  const row = db
    .prepare('SELECT content, created_at FROM messages WHERE room_id = ? ORDER BY created_at DESC LIMIT 1')
    .get(roomId) as Row | undefined;
  if (!row) return undefined;
  const text = String(row.content ?? '').replace(/\s+/g, ' ').trim();
  return { content: text.slice(0, 120), createdAt: Number(row.created_at) };
}

function countRuns(roomId: string): Record<string, number> {
  const rows = db
    .prepare(
      "SELECT status, COUNT(*) AS count FROM runs WHERE room_id = ? AND kind <> 'maintenance' AND status IN ('queued','running','pending_approval') GROUP BY status",
    )
    .all(roomId) as Row[];
  const counts: Record<string, number> = {};
  for (const row of rows) counts[String(row.status)] = Number(row.count);
  return counts;
}

function countFailedSince(roomId: string, since: number): number {
  const row = db
    .prepare("SELECT COUNT(*) AS count FROM runs WHERE room_id = ? AND kind <> 'maintenance' AND status = 'failed' AND created_at >= ?")
    .get(roomId, since) as Row | undefined;
  return Number(row?.count ?? 0);
}

/** 所有房间的只读总览（总部与总助工具共用） */
export function globalOverview(): GlobalOverview {
  const dayAgo = Date.now() - 24 * 60 * 60 * 1000;
  // 可读性关闭的房间对全局视角不可见（Phase 3 §10）
  const overviews: RoomOverview[] = store.rooms.list().filter((room) => room.readable).map((room) => {
    const agents = store.agents.list(room.id);
    const counts = countRuns(room.id);
    const last = lastMessage(room.id);
    return {
      room,
      agentsTotal: agents.length,
      agentsOnline: agents.filter((agent) => agent.online).length,
      running: counts.running ?? 0,
      queued: counts.queued ?? 0,
      pendingApprovals: counts.pending_approval ?? 0,
      pendingClarifications: store.clarifications.listPending(room.id).length,
      failedRuns24h: countFailedSince(room.id, dayAgo),
      lastMessageAt: last?.createdAt ?? null,
      lastMessagePreview: last?.content ?? null,
    };
  });

  overviews.sort((a, b) => {
    const aGlobal = a.room.kind === 'global' ? 1 : 0;
    const bGlobal = b.room.kind === 'global' ? 1 : 0;
    if (aGlobal !== bGlobal) return bGlobal - aGlobal;
    return b.room.updatedAt - a.room.updatedAt;
  });

  return {
    generatedAt: Date.now(),
    rooms: overviews,
    totals: {
      rooms: overviews.length,
      agentsTotal: overviews.reduce((sum, item) => sum + item.agentsTotal, 0),
      agentsOnline: overviews.reduce((sum, item) => sum + item.agentsOnline, 0),
      running: overviews.reduce((sum, item) => sum + item.running, 0),
      queued: overviews.reduce((sum, item) => sum + item.queued, 0),
      pendingApprovals: overviews.reduce((sum, item) => sum + item.pendingApprovals, 0),
      pendingClarifications: overviews.reduce((sum, item) => sum + item.pendingClarifications, 0),
    },
  };
}

/** 需要用户关注的事项（Phase 3：直接读取规则哨兵产出的 attention_items） */
export function listAttention(limit = 50): AttentionItem[] {
  const safeLimit = Math.min(Math.max(Math.round(limit) || 50, 1), 200);
  const rows = db
    .prepare(
      `SELECT a.* FROM attention_items a LEFT JOIN rooms rm ON rm.id = a.room_id
       WHERE a.status IN ('open','delivered','snoozed') AND (a.room_id IS NULL OR rm.readable = 1)
       ORDER BY a.last_seen_at DESC LIMIT ?`,
    )
    .all(safeLimit) as Row[];
  const rank: Record<string, number> = { P0: 0, P1: 1, P2: 2, P3: 3 };
  return rows
    .map((row) => toAttentionItem(row))
    .sort((a, b) => (rank[a.priority] ?? 3) - (rank[b.priority] ?? 3) || b.lastSeenAt - a.lastSeenAt);
}

function toDigestMessage(row: Row, maxChars = 800): DigestMessage {
  const content = String(row.content ?? '').replace(/\r/g, '');
  return {
    id: String(row.id),
    senderName: String(row.sender_name),
    senderType: String(row.sender_type) as DigestMessage['senderType'],
    content: content.length > maxChars ? `${content.slice(0, maxChars)}…` : content,
    createdAt: Number(row.created_at),
  };
}

/** 单个房间的摘要：最近消息 + 最近运行 + 待处理数量 */
export function roomDigest(roomId: string, limit = 40): RoomDigest | undefined {
  const room = store.rooms.get(roomId);
  // 可读性关闭的房间不对外提供摘要（Phase 3 §10）
  if (!room || !room.readable) return undefined;
  const safeLimit = Math.min(Math.max(Math.round(limit) || 40, 5), 200);

  const messageRows = db
    .prepare(
      `SELECT * FROM (SELECT * FROM messages WHERE room_id = ? ORDER BY created_at DESC LIMIT ?) ORDER BY created_at ASC`,
    )
    .all(room.id, safeLimit) as Row[];

  const runs = store.runs.listVisible(room.id, 10).map((run: Run) => ({
    id: run.id,
    agentName: run.agentName,
    status: run.status,
    origin: run.origin,
    error: run.error,
    createdAt: run.createdAt,
  }));

  return {
    room,
    messages: messageRows.map((row) => toDigestMessage(row)),
    runs,
    pendingApprovals: store.runs.list(room.id, 100).filter((run) => run.status === 'pending_approval').length,
    pendingClarifications: store.clarifications.listPending(room.id).length,
  };
}

/** 全局消息搜索（Phase 0 用 LIKE，Phase 1 换 FTS5） */
export function searchMessages(query: string, roomId?: string | null, limit = 20): GlobalSearchHit[] {
  const text = query.trim();
  if (!text) return [];
  const safeLimit = Math.min(Math.max(Math.round(limit) || 20, 1), 50);
  const pattern = `%${text.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;

  const rows = (
    roomId
      ? db
          .prepare(
            `SELECT m.*, rm.title AS room_title FROM messages m JOIN rooms rm ON rm.id = m.room_id
             WHERE m.room_id = ? AND rm.readable = 1 AND m.content LIKE ? ESCAPE '\\'
             ORDER BY m.created_at DESC LIMIT ?`,
          )
          .all(roomId, pattern, safeLimit)
      : db
          .prepare(
            `SELECT m.*, rm.title AS room_title FROM messages m JOIN rooms rm ON rm.id = m.room_id
             WHERE rm.readable = 1 AND m.content LIKE ? ESCAPE '\\'
             ORDER BY m.created_at DESC LIMIT ?`,
          )
          .all(pattern, safeLimit)
  ) as Row[];

  return rows.map((row) => ({
    roomId: String(row.room_id),
    roomTitle: String(row.room_title),
    message: toDigestMessage(row, 400),
  }));
}
