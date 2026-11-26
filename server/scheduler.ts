import crypto from 'node:crypto';
import type { Agent, Run } from '../shared/types.js';
import { store } from './db.js';

/** 调度优先级（数字越大越先执行） */
export const PRIORITY = {
  user: 120,
  approved_urgent: 100,
  room_secretary: 80,
  global_direct: 60,
  proactive: 40,
} as const;

export const MAX_QUEUE_PER_AGENT = 3;
export const MAX_QUEUE_GLOBAL = 12;
export const MAX_INFLIGHT_GLOBAL_ASSISTANT = 2;
export const RESERVE_USER_SLOTS = 1;

export function normalizeIntent(text: string): string {
  return String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
    .slice(0, 300);
}

/** 任务级去重键：房间 + 归一化意图，不包含 agentId */
export function dedupeKey(roomId: string, prompt: string): string {
  return crypto
    .createHash('sha256')
    .update(`${roomId}|${normalizeIntent(prompt)}`)
    .digest('hex')
    .slice(0, 32);
}

/** 入队前的容量检查；为用户操作预留槽位 */
export function assertCapacity(agent: Agent, origin: Run['origin']): void {
  const perAgent = store.runs.countQueuedByAgent(agent.id);
  if (perAgent >= MAX_QUEUE_PER_AGENT) {
    throw new Error(`「${agent.name}」排队已满（${MAX_QUEUE_PER_AGENT} 个）`);
  }
  const globalQueued = store.runs.countQueuedGlobal();
  const limit = origin === 'user' ? MAX_QUEUE_GLOBAL : MAX_QUEUE_GLOBAL - RESERVE_USER_SLOTS;
  if (globalQueued >= limit) {
    throw new Error(
      origin === 'user' ? `全局队列已满（${MAX_QUEUE_GLOBAL} 个）` : '为用户操作预留了队列槽位，请稍后再试',
    );
  }
  if (agent.agentRole === 'global_assistant') {
    const open = store.runs.openByAgent(agent.id).filter((run) => run.status !== 'pending_approval').length;
    if (open >= MAX_INFLIGHT_GLOBAL_ASSISTANT) {
      throw new Error(`总助在途任务已达上限（${MAX_INFLIGHT_GLOBAL_ASSISTANT} 个）`);
    }
  }
}

/**
 * 原子占用：取该 Agent 当前最该执行的排队任务并置为 running。
 * 使用 SQLite 单条 UPDATE ... WHERE status='queued' 保证不会重复占用。
 */
export function claimNext(agentId: string): Run | undefined {
  const t = Date.now();
  const candidate = store.runs.nextQueuedForAgent(agentId, t);
  if (!candidate) return undefined;
  const claimed = store.runs.claim(candidate.id, t);
  return claimed;
}

export interface QueueStats {
  globalQueued: number;
  perAgent: Array<{ agentId: string; agentName: string; queued: number }>;
}

export function queueStats(): QueueStats {
  const perAgent: QueueStats['perAgent'] = [];
  for (const room of store.rooms.list()) {
    for (const agent of store.agents.list(room.id)) {
      const queued = store.runs.countQueuedByAgent(agent.id);
      if (queued) perAgent.push({ agentId: agent.id, agentName: agent.name, queued });
    }
  }
  perAgent.sort((a, b) => b.queued - a.queued);
  return { globalQueued: store.runs.countQueuedGlobal(), perAgent };
}
