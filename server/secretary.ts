import type { Agent, Room } from '../shared/types.js';
import { store } from './db.js';
import { DEFAULT_AGENT_COMMAND, DEFAULT_AGENT_PRESET } from './permissions.js';

/**
 * 确保房间有一位 AI 秘书（默认命令见 permissions.ts 的 DEFAULT_AGENT_COMMAND）。
 * - 总部（kind = global）不创建房间秘书，由总助负责
 * - 优先复用已有的 room_secretary 成员
 * - 其次把名为「秘书」的成员升级为秘书
 * - 都没有则创建
 */
export function ensureRoomSecretary(room: Room): Agent | null {
  if (room.kind === 'global') return null;

  const agents = store.agents.list(room.id);
  let secretary: Agent | null = agents.find((agent) => agent.agentRole === 'room_secretary') ?? null;

  if (!secretary) {
    const named = agents.find((agent) => agent.name === '秘书');
    if (named) {
      secretary =
        store.agents.update(named.id, {
          agentRole: 'room_secretary',
          depth: 0,
          role: named.role || '首席秘书 · 团队调度',
        }) ?? null;
    } else {
      const bridgeId = agents[0]?.bridgeId ?? store.bridges.list()[0]?.id ?? null;
      secretary = store.agents.create({
        roomId: room.id,
        name: '秘书',
        emoji: '🗂️',
        color: '#6366F1',
        role: '首席秘书 · 团队调度',
        command: DEFAULT_AGENT_COMMAND,
        cwd: agents[0]?.cwd ?? '',
        bridgeId,
        cliPreset: DEFAULT_AGENT_PRESET,
        permissionLevel: 'workspace',
        approvalMode: 'risky',
        permissionArgs: '',
        maxRuntimeMinutes: 30,
        maxOutputKb: 512,
        permissionRelay: true,
        agentRole: 'room_secretary',
        depth: 0,
      });
    }
  }

  if (secretary && room.defaultAgentId !== secretary.id) {
    store.rooms.update(room.id, { defaultAgentId: secretary.id });
  }
  return secretary;
}

/** 启动时为所有普通房间补齐秘书（总部由 ensureGlobalAssistant 负责） */
export function ensureAllSecretaries(): number {
  let created = 0;
  for (const room of store.rooms.list()) {
    if (room.kind === 'global') continue;
    const before = store.agents.list(room.id).filter((agent) => agent.agentRole === 'room_secretary').length;
    ensureRoomSecretary(room);
    const after = store.agents.list(room.id).filter((agent) => agent.agentRole === 'room_secretary').length;
    if (after > before) created += 1;
  }
  return created;
}
