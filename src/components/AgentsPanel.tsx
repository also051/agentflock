import { useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import {
  Bot,
  Cable,
  Copy,
  Pencil,
  Plus,
  Settings2,
  Trash2,
  Users,
} from 'lucide-react';
import type { Agent, AgentSessionInfo, ApprovalMode, PermissionLevel } from '@shared/types';
import { api } from '../api';
import { useStore } from '../store';
import { AgentEditorModal } from './AgentEditorModal';

interface AgentsPanelProps {
  className?: string;
}

interface PermissionBadgeMeta {
  label: string;
  className: string;
}

/** 权限等级徽章：只读 slate / 可改工作区 indigo / 完全信任 rose */
const LEVEL_BADGE: Record<PermissionLevel, PermissionBadgeMeta> = {
  read: { label: '只读', className: 'border-slate-200 bg-slate-100 text-slate-500' },
  workspace: { label: '可改工作区', className: 'border-indigo-100 bg-indigo-50 text-indigo-600' },
  full: { label: '完全信任', className: 'border-rose-100 bg-rose-50 text-rose-600' },
};

/** 审批策略徽章：每次审批 amber / 高风险审批 slate / 从不审批 emerald */
const APPROVAL_BADGE: Record<ApprovalMode, PermissionBadgeMeta> = {
  never: { label: '从不审批', className: 'border-emerald-100 bg-emerald-50 text-emerald-600' },
  risky: { label: '高风险审批', className: 'border-slate-200 bg-slate-100 text-slate-500' },
  always: { label: '每次审批', className: 'border-amber-100 bg-amber-50 text-amber-600' },
};

/** 工具中继徽章：只有支持 --permission-prompt-tool 的预设才真正中继 */
function relayBadge(agent: Agent): PermissionBadgeMeta {
  const supported = agent.cliPreset === 'claude' || agent.cliPreset === 'kscc';
  return supported
    ? { label: '工具中继', className: 'border-indigo-100 bg-indigo-50 text-indigo-600' }
    : { label: '仅运行前审批', className: 'border-slate-200 bg-slate-100 text-slate-500' };
}

function relayTitle(agent: Agent): string {
  const supported = agent.cliPreset === 'claude' || agent.cliPreset === 'kscc';
  return supported
    ? '工具级权限中继已开启：危险工具调用会先推送到聊天'
    : '该预设不支持工具级中继，只会走运行前审批；需要逐次工具授权请改用 kscc / Claude Code';
}

type ContextStatus = 'normal' | 'compacted' | 'pending';

interface ContextStatusMeta {
  status: ContextStatus;
  label: string;
  className: string;
}

const CONTEXT_BADGE: Record<ContextStatus, ContextStatusMeta> = {
  normal: {
    status: 'normal',
    label: '正常',
    className: 'border-slate-200 bg-slate-100 text-slate-500',
  },
  compacted: {
    status: 'compacted',
    label: '已压缩',
    className: 'border-emerald-100 bg-emerald-50 text-emerald-600',
  },
  pending: {
    status: 'pending',
    label: '待压缩',
    className: 'border-amber-100 bg-amber-50 text-amber-600',
  },
};

/**
 * 只有房间秘书 / 总助的会话参与滚动压缩；其他角色返回 null（不显示上下文徽章）。
 * - 有摘要 → 已压缩
 * - 无摘要但有失败计数 → 待压缩（上下文较长，建议压缩）
 * - 其余 → 正常
 */
function contextStatusOf(agent: Agent, session: AgentSessionInfo | undefined): ContextStatusMeta | null {
  if (agent.agentRole !== 'room_secretary' && agent.agentRole !== 'global_assistant') return null;
  if (!session) return CONTEXT_BADGE.normal;
  if (session.summary) return CONTEXT_BADGE.compacted;
  if (session.summaryAttempts > 0) return CONTEXT_BADGE.pending;
  return CONTEXT_BADGE.normal;
}

interface StatusMeta {
  label: string;
  badge: string;
  dot: string;
}

const STATUS_META: Record<Agent['status'], StatusMeta> = {
  idle: {
    label: '空闲',
    badge: 'border-emerald-100 bg-emerald-50 text-emerald-600',
    dot: 'bg-emerald-500',
  },
  running: {
    label: '执行中',
    badge: 'border-indigo-100 bg-indigo-50 text-indigo-600',
    dot: 'bg-indigo-500 animate-pulse-dot',
  },
  pending_approval: {
    label: '待审批',
    badge: 'border-amber-100 bg-amber-50 text-amber-600',
    dot: 'bg-amber-500 animate-pulse-dot',
  },
  error: {
    label: '错误',
    badge: 'border-rose-100 bg-rose-50 text-rose-600',
    dot: 'bg-rose-500',
  },
  offline: {
    label: '离线',
    badge: 'border-slate-200 bg-slate-100 text-slate-500',
    dot: 'bg-slate-400',
  },
};

function statusOf(agent: Agent): StatusMeta {
  if (!agent.online) return STATUS_META.offline;
  return STATUS_META[agent.status] ?? STATUS_META.idle;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : '操作失败，请稍后重试';
}

interface AgentRowProps {
  agent: Agent;
  bridgeName: string;
  context: ContextStatusMeta | null;
  busy: boolean;
  onEdit: (agent: Agent) => void;
  onDelete: (agent: Agent) => void;
}

function AgentRow({ agent, bridgeName, context, busy, onEdit, onDelete }: AgentRowProps): ReactNode {
  const meta = statusOf(agent);
  const level = LEVEL_BADGE[agent.permissionLevel] ?? LEVEL_BADGE.workspace;
  const approval = APPROVAL_BADGE[agent.approvalMode] ?? APPROVAL_BADGE.risky;
  const relay = relayBadge(agent);

  return (
    <div className="group relative rounded-xl border border-slate-200 bg-white p-3 transition hover:border-indigo-200 hover:shadow-sm">
      {/* 悬浮操作 */}
      <div className="absolute right-2 top-2 flex items-center gap-0.5 opacity-0 transition group-hover:opacity-100 focus-within:opacity-100">
        <button
          type="button"
          title="编辑 Agent"
          onClick={() => onEdit(agent)}
          className="rounded-lg p-1.5 text-slate-400 transition hover:bg-indigo-50 hover:text-indigo-500"
        >
          <Pencil className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          title="删除 Agent"
          onClick={() => onDelete(agent)}
          disabled={busy}
          className="rounded-lg p-1.5 text-slate-400 transition hover:bg-rose-50 hover:text-rose-500 disabled:cursor-not-allowed disabled:opacity-50"
        >
          <Trash2 className="h-3.5 w-3.5" />
        </button>
      </div>

      <div className="flex items-start gap-2.5">
        <div
          className="relative flex h-9 w-9 shrink-0 items-center justify-center rounded-xl text-lg"
          style={{
            backgroundColor: `${agent.color}1f`,
            border: `1px solid ${agent.color}55`,
          }}
        >
          <span aria-hidden>{agent.emoji}</span>
          <span
            title={agent.online ? '在线' : '离线'}
            className={`absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full border-2 border-white ${meta.dot}`}
          />
        </div>

        <div className="min-w-0 flex-1 pr-10">
          <div className="flex items-center gap-1.5">
            <span className="truncate text-sm font-semibold text-slate-800">{agent.name}</span>
            {agent.isSecretary && (
              <span
                title="本房间的 AI 秘书 · 默认收件人"
                className="shrink-0 rounded-full border border-indigo-200 bg-indigo-50 px-1.5 py-0.5 text-[10px] font-semibold leading-none text-indigo-600"
              >
                秘书
              </span>
            )}
            {agent.depth === 1 && (
              <span
                title="由秘书自动创建 / 委派的子 Agent"
                className="shrink-0 rounded-full border border-slate-200 bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium leading-none text-slate-500"
              >
                子 Agent
              </span>
            )}
            <span
              className={`shrink-0 rounded-full border px-1.5 py-0.5 text-[10px] font-medium leading-none ${meta.badge}`}
            >
              {meta.label}
            </span>
          </div>
          <p className="mt-0.5 truncate text-[11px] text-slate-400">
            {agent.role || (agent.isSecretary ? '首席秘书 · 团队调度' : '未设置角色')}
          </p>
          <p className="mt-1 flex items-center gap-1 text-[11px] text-slate-400">
            <Cable className="h-3 w-3 shrink-0" />
            <span className="truncate" title={bridgeName}>
              {bridgeName}
            </span>
          </p>
        </div>
      </div>

      {/* 权限徽章 */}
      <div className="mt-2 flex flex-wrap items-center gap-1" title={agent.permissionArgs || '未注入权限参数'}>
        <span
          className={`rounded-full border px-1.5 py-0.5 text-[10px] font-medium leading-none ${level.className}`}
        >
          {level.label}
        </span>
        <span
          className={`rounded-full border px-1.5 py-0.5 text-[10px] font-medium leading-none ${approval.className}`}
        >
          {approval.label}
        </span>
        {agent.permissionRelay && (
          <span
            title={relayTitle(agent)}
            className={`rounded-full border px-1.5 py-0.5 text-[10px] font-medium leading-none ${relay.className}`}
          >
            {relay.label}
          </span>
        )}
        {context && (
          <span
            title={
              context.status === 'pending'
                ? '上下文较长或上次压缩未成功，建议在「长期记忆 → 会话」中压缩'
                : context.status === 'compacted'
                  ? '已压缩：下次运行以新会话 + 摘要继续'
                  : '上下文正常，会沿用 --resume 延续'
            }
            className={`rounded-full border px-1.5 py-0.5 text-[10px] font-medium leading-none ${context.className}`}
          >
            上下文：{context.label}
          </span>
        )}
      </div>

      <div
        title={agent.command}
        className="mt-1.5 truncate rounded-lg bg-slate-50 px-2 py-1.5 font-mono text-[11px] leading-relaxed text-slate-500"
      >
        {agent.command || '（未配置命令）'}
      </div>
    </div>
  );
}

export function AgentsPanel({ className = '' }: AgentsPanelProps) {
  const agents = useStore((s) => s.agents);
  const bridges = useStore((s) => s.bridges);
  const activeRoomId = useStore((s) => s.activeRoomId);
  const isGlobalRoom = useStore((s) => s.room?.kind === 'global');
  const setSettingsOpen = useStore((s) => s.setSettingsOpen);
  const removeAgent = useStore((s) => s.removeAgent);
  const showToast = useStore((s) => s.showToast);
  const sessions = useStore((s) => s.sessions);
  const refreshSessions = useStore((s) => s.refreshSessions);

  const [editorOpen, setEditorOpen] = useState(false);
  const [editing, setEditing] = useState<Agent | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  // 当前房间的会话摘要状态：成员卡片据此显示「上下文：正常 / 已压缩 / 待压缩」
  const sessionByAgent = useMemo(() => {
    const map = new Map<string, AgentSessionInfo>();
    for (const session of sessions) {
      if (activeRoomId && session.roomId !== activeRoomId) continue;
      map.set(session.agentId, session);
    }
    return map;
  }, [sessions, activeRoomId]);

  // 打开成员列表时拉一次会话状态（SSE 会在压缩完成后推送更新）
  useEffect(() => {
    if (!activeRoomId) return;
    void refreshSessions();
  }, [activeRoomId, refreshSessions]);

  // 秘书置顶；其余在线优先，再按创建时间
  const sortedAgents = useMemo(
    () =>
      [...agents].sort((a, b) => {
        if (a.isSecretary !== b.isSecretary) return a.isSecretary ? -1 : 1;
        if (a.online !== b.online) return a.online ? -1 : 1;
        return a.createdAt - b.createdAt;
      }),
    [agents],
  );

  const onlineCount = agents.filter((agent) => agent.online).length;

  const openCreate = (): void => {
    if (!activeRoomId) {
      showToast('请先选择或创建一个群聊');
      return;
    }
    setEditing(null);
    setEditorOpen(true);
  };

  const openEdit = (agent: Agent): void => {
    setEditing(agent);
    setEditorOpen(true);
  };

  const closeEditor = (): void => {
    setEditorOpen(false);
    setEditing(null);
  };

  const handleCopyLaunch = async (): Promise<void> => {
    const bridge = bridges[0];
    if (!bridge) {
      showToast('还没有 Bridge，请先在设置中新建');
      setSettingsOpen(true);
      return;
    }
    showToast('完整 Token 只在创建或轮换时显示，请在「设置 → 连接」中复制启动命令');
    setSettingsOpen(true);
  };

  const handleDelete = async (agent: Agent): Promise<void> => {
    if (deletingId) return;
    if (agent.agentRole === 'global_assistant') {
      showToast('总助是固定成员，不能删除');
      return;
    }
    const confirmText = agent.isSecretary
      ? `确定删除秘书「${agent.name}」吗？删除后重启 Hub 会自动重建秘书。`
      : `确定删除 Agent「${agent.name}」吗？此操作不可恢复。`;
    if (!window.confirm(confirmText)) return;
    setDeletingId(agent.id);
    try {
      await api.deleteAgent(agent.id);
      removeAgent(agent.id);
      showToast(`已删除「${agent.name}」`);
    } catch (err) {
      showToast(errorText(err));
    } finally {
      setDeletingId(null);
    }
  };

  return (
    <aside className={`flex min-h-0 flex-col border-l border-slate-200 bg-white ${className}`}>
      {/* 头部 */}
      <div className="shrink-0 border-b border-slate-100 px-4 pb-3 pt-4">
        <div className="flex items-center gap-2">
          <Users className="h-4 w-4 text-indigo-500" />
          <h2 className="text-[15px] font-semibold text-slate-800">成员</h2>
          <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-500">
            {onlineCount}/{agents.length} 在线
          </span>
          <button
            type="button"
            onClick={openCreate}
            className={`ml-auto flex items-center gap-1 rounded-xl bg-gradient-to-r from-indigo-500 to-violet-500 px-2.5 py-1.5 text-xs font-medium text-white shadow-sm transition hover:brightness-110 active:scale-95 ${
              isGlobalRoom ? 'hidden' : ''
            }`}
          >
            <Plus className="h-3.5 w-3.5" />添加 Agent
          </button>
        </div>
      </div>

      {/* 顶部提示条 */}
      <div className="mx-3 mt-3 shrink-0 rounded-xl border border-indigo-100 bg-indigo-50/70 p-3">
        <p className="flex items-start gap-1.5 text-[11px] leading-relaxed text-indigo-700/90">
          <Settings2 className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>秘书会自动拆解任务并创建/委派子 Agent；你只需要对秘书下达需求。</span>
        </p>
        {isGlobalRoom && (
          <p className="mt-1 pl-5 text-[10px] leading-relaxed text-indigo-500/70">
            总部只保留总助；其他成员请添加到普通群聊
          </p>
        )}
        <p className="mt-1 pl-5 text-[10px] leading-relaxed text-indigo-500/70">
          Agent 运行在电脑上，先在「设置 → 连接」启动 Bridge
        </p>
        <button
          type="button"
          onClick={() => void handleCopyLaunch()}
          className="mt-2 flex w-full items-center justify-center gap-1.5 rounded-lg border border-indigo-200 bg-white px-2.5 py-1.5 text-[11px] font-medium text-indigo-600 transition hover:border-indigo-300 hover:bg-indigo-50 active:scale-[0.99]"
        >
          <Copy className="h-3 w-3" />
          复制启动命令
        </button>
      </div>

      {/* 列表 */}
      <div className="scrollbar-thin min-h-0 flex-1 space-y-2 overflow-y-auto p-3">
        {sortedAgents.map((agent) => (
          <AgentRow
            key={agent.id}
            agent={agent}
            bridgeName={bridges.find((bridge) => bridge.id === agent.bridgeId)?.name ?? '未绑定 Bridge'}
            context={contextStatusOf(agent, sessionByAgent.get(agent.id))}
            busy={deletingId === agent.id}
            onEdit={openEdit}
            onDelete={(target) => void handleDelete(target)}
          />
        ))}

        {agents.length === 0 && (
          <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-slate-200 bg-slate-50/60 px-4 py-10 text-center">
            <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-white text-slate-300 shadow-sm">
              <Bot className="h-6 w-6" />
            </div>
            <p className="mt-3 text-sm font-medium text-slate-600">还没有 Agent</p>
            <p className="mt-1 text-[11px] leading-relaxed text-slate-400">
              添加一个 CLI Agent，就能在群里远程指挥它
            </p>
            <button
              type="button"
              onClick={openCreate}
              className="mt-4 flex items-center gap-1.5 rounded-xl bg-indigo-500 px-3 py-1.5 text-xs font-medium text-white shadow-sm transition hover:bg-indigo-600 active:scale-95"
            >
              <Plus className="h-3.5 w-3.5" />添加 Agent
            </button>
          </div>
        )}
      </div>

      {editorOpen && activeRoomId ? (
        <AgentEditorModal
          open={editorOpen}
          onClose={closeEditor}
          roomId={activeRoomId}
          agent={editing ?? undefined}
        />
      ) : null}
    </aside>
  );
}
