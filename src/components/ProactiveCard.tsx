/**
 * 主动提醒卡片
 *
 * 展示一条 attention_item：优先级徽章、标题、房间、时间；
 * 展开「为什么提醒我」显示判断理由与信号；
 * 动作：查看 / 去批准 / 稍后（15 分钟 / 1 小时 / 明天）/ 忽略 / 记住这个偏好。
 *
 * 所有写操作（稍后 / 忽略 / 记住偏好）都只走既有接口：
 * - 稍后 / 忽略：POST /api/global/attention/:id/feedback（用于学习降频）
 * - 记住偏好：POST /api/memories（sourceType=user，仅用户点击时写入）
 * 卡片本身不携带任何写指令，也不改变任何审批状态。
 */
import { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  Clock,
  Eye,
  Gavel,
  Hourglass,
  Layers,
  Loader2,
  MessageCircleQuestion,
  ShieldAlert,
  Sparkles,
  StickyNote,
  WifiOff,
  X,
} from 'lucide-react';
import type { AttentionItem, ProactivePriority } from '@shared/types';
import { api } from '../api';
import { useStore } from '../store';

const PRIORITY_META: Record<ProactivePriority, { label: string; badge: string; bar: string }> = {
  P0: {
    label: 'P0 紧急',
    badge: 'border-rose-300 bg-rose-50 text-rose-700',
    bar: 'bg-rose-500',
  },
  P1: {
    label: 'P1 重要',
    badge: 'border-orange-300 bg-orange-50 text-orange-700',
    bar: 'bg-orange-400',
  },
  P2: {
    label: 'P2 一般',
    badge: 'border-sky-200 bg-sky-50 text-sky-700',
    bar: 'bg-sky-300',
  },
  P3: {
    label: 'P3 简报',
    badge: 'border-slate-200 bg-slate-50 text-slate-500',
    bar: 'bg-slate-300',
  },
};

type KindMeta = { icon: typeof AlertTriangle; tone: string; label: string };

const KIND_META: Partial<Record<AttentionItem['kind'], KindMeta>> = {
  pending_approval: { icon: ShieldAlert, tone: 'text-amber-600 bg-amber-50 border-amber-200', label: '待审批' },
  pending_clarification: {
    icon: MessageCircleQuestion,
    tone: 'text-indigo-600 bg-indigo-50 border-indigo-200',
    label: '待回复',
  },
  failed_run: { icon: AlertTriangle, tone: 'text-rose-600 bg-rose-50 border-rose-200', label: '运行失败' },
  bridge_offline: { icon: WifiOff, tone: 'text-slate-600 bg-slate-100 border-slate-200', label: 'Bridge 离线' },
  queue_backlog: { icon: Hourglass, tone: 'text-orange-600 bg-orange-50 border-orange-200', label: '队列积压' },
  commitment_due: { icon: Clock, tone: 'text-violet-600 bg-violet-50 border-violet-200', label: '承诺到期' },
  proposal_stale: { icon: Gavel, tone: 'text-amber-600 bg-amber-50 border-amber-200', label: '提案滞留' },
  room_stall: { icon: Layers, tone: 'text-slate-600 bg-slate-100 border-slate-200', label: '无进展' },
  task_completion: { icon: Check, tone: 'text-emerald-600 bg-emerald-50 border-emerald-200', label: '任务完成' },
  briefing: { icon: Sparkles, tone: 'text-teal-600 bg-teal-50 border-teal-200', label: '每日简报' },
  suggestion: { icon: Sparkles, tone: 'text-teal-600 bg-teal-50 border-teal-200', label: '主动建议' },
};

const KIND_META_FALLBACK: KindMeta = {
  icon: Sparkles,
  tone: 'text-teal-600 bg-teal-50 border-teal-200',
  label: '提醒',
};

const SNOOZE_OPTIONS: Array<{ label: string; minutes: number }> = [
  { label: '15 分钟', minutes: 15 },
  { label: '1 小时', minutes: 60 },
  { label: '明天', minutes: 24 * 60 },
];

function formatClock(ts: number | null): string {
  if (!ts) return '';
  const date = new Date(ts);
  const now = new Date();
  const sameDay = date.toDateString() === now.toDateString();
  const time = date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
  if (sameDay) return time;
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (date.toDateString() === yesterday.toDateString()) return `昨天 ${time}`;
  return `${date.getMonth() + 1}月${date.getDate()}日 ${time}`;
}

/** 相对时间：用于「3 分钟前」这类描述 */
function formatAgo(ts: number | null): string {
  if (!ts) return '';
  const diff = Date.now() - ts;
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  return `${Math.floor(diff / 86_400_000)} 天前`;
}

export interface ProactiveCardProps {
  item: AttentionItem;
  /** 紧凑模式：总部聊天区使用，隐藏部分次要信息 */
  compact?: boolean;
  /** 操作完成后回调（面板里用于从列表移除） */
  onResolved?: (itemId: string) => void;
}

export function ProactiveCard({ item, compact = false, onResolved }: ProactiveCardProps) {
  const selectRoom = useStore((s) => s.selectRoom);
  const setProactiveOpen = useStore((s) => s.setProactiveOpen);
  const setProposalOpen = useStore((s) => s.setProposalOpen);
  const rooms = useStore((s) => s.rooms);
  const snooze = useStore((s) => s.snooze);
  const dismiss = useStore((s) => s.dismiss);
  const acknowledge = useStore((s) => s.acknowledge);
  const showToast = useStore((s) => s.showToast);

  const [expanded, setExpanded] = useState(false);
  const [snoozeOpen, setSnoozeOpen] = useState(false);
  const [busy, setBusy] = useState<'open' | 'approve' | 'snooze' | 'dismiss' | 'remember' | 'acknowledge' | null>(
    null,
  );

  /** 卸载后不再 setState */
  const aliveRef = useRef(true);
  useEffect(
    () => () => {
      aliveRef.current = false;
    },
    [],
  );

  const priorityMeta = PRIORITY_META[item.priority] ?? PRIORITY_META.P3;
  const kindMeta = KIND_META[item.kind] ?? KIND_META_FALLBACK;
  const KindIcon = kindMeta.icon;

  const proposalAction = item.actions.find((action) => action.kind === 'open_proposal');
  const roomAction = item.actions.find((action) => action.kind === 'open_room');
  const targetRoomId = roomAction?.roomId ?? item.roomId;
  // 只有显式 open_proposal 动作才显示「去批准」；refId 可能是 run / commitment / 房间，不能回退
  const targetProposalId = proposalAction?.proposalId ?? null;

  /** 记录反馈：失败时只提示，不阻断跳转 */
  const feedback = async (action: 'open' | 'approve' | 'ignore' | 'snooze' | 'close', minutes?: number) => {
    try {
      await api.submitFeedback(item.id, minutes === undefined ? { action } : { action, minutes });
    } catch {
      // 反馈是学习用的次要路径，失败不阻断主操作
    }
  };

  const openRoom = async (): Promise<void> => {
    if (!targetRoomId) return;
    if (busy) return;
    setBusy('open');
    try {
      await feedback('open');
      setProactiveOpen(false);
      if (rooms.some((room) => room.id === targetRoomId)) {
        void selectRoom(targetRoomId);
      } else {
        showToast('房间已被删除');
      }
      onResolved?.(item.id);
    } finally {
      if (aliveRef.current) setBusy(null);
    }
  };

  const openProposal = async (): Promise<void> => {
    if (busy) return;
    setBusy('approve');
    try {
      await feedback('approve');
      setProactiveOpen(false);
      setProposalOpen(true);
      onResolved?.(item.id);
    } finally {
      if (aliveRef.current) setBusy(null);
    }
  };

  const handleSnooze = async (minutes: number): Promise<void> => {
    if (busy) return;
    setBusy('snooze');
    setSnoozeOpen(false);
    try {
      await snooze(item.id, minutes);
      onResolved?.(item.id);
    } finally {
      if (aliveRef.current) setBusy(null);
    }
  };

  const handleDismiss = async (): Promise<void> => {
    if (busy) return;
    setBusy('dismiss');
    try {
      await dismiss(item.id);
      onResolved?.(item.id);
    } finally {
      if (aliveRef.current) setBusy(null);
    }
  };

  const handleAcknowledge = async (): Promise<void> => {
    if (busy) return;
    setBusy('acknowledge');
    try {
      await acknowledge(item.id);
      onResolved?.(item.id);
    } finally {
      if (aliveRef.current) setBusy(null);
    }
  };

  /** 「记住这个偏好」：只有用户点击才写入全局偏好，不自动抽取房间内容 */
  const rememberPreference = async (): Promise<void> => {
    if (busy) return;
    setBusy('remember');
    try {
      const content = `关于「${item.title}」：${item.reason || item.detail || '以后同类提醒请降低频率'}`.slice(0, 500);
      await api.createMemory({ content, kind: 'preference', importance: 0.9, scope: 'global' });
      await feedback('close');
      showToast('已记住这个偏好');
      onResolved?.(item.id);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '记住偏好失败');
    } finally {
      if (aliveRef.current) setBusy(null);
    }
  };

  const actionButton =
    'flex items-center gap-1 rounded-lg border px-2 py-1 text-[11px] font-medium transition active:scale-95 disabled:cursor-not-allowed disabled:opacity-50';

  return (
    <div
      className={`relative overflow-hidden rounded-xl border bg-white transition ${
        item.priority === 'P0' ? 'border-rose-200 shadow-sm' : 'border-slate-200'
      }`}
    >
      {/* P0 左侧 2px 竖线 */}
      {item.priority === 'P0' && <span className={`absolute inset-y-0 left-0 w-0.5 ${priorityMeta.bar}`} />}

      <div className={`flex items-start gap-2.5 ${compact ? 'px-3 py-2.5' : 'px-3.5 py-3'}`}>
        <span
          className={`mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-lg border ${kindMeta.tone}`}
        >
          <KindIcon className="h-3.5 w-3.5" />
        </span>

        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className={`shrink-0 rounded-full border px-1.5 py-0.5 text-[10px] font-semibold ${priorityMeta.badge}`}>
              {priorityMeta.label}
            </span>
            <span className="shrink-0 text-[10px] text-slate-400">{kindMeta.label}</span>
            {item.roomTitle && (
              <span className="shrink-0 max-w-[9rem] truncate rounded bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-500">
                {item.roomTitle}
              </span>
            )}
            {item.occurrenceCount > 1 && (
              <span className="shrink-0 rounded bg-amber-50 px-1.5 py-0.5 text-[10px] text-amber-600">
                ×{item.occurrenceCount}
              </span>
            )}
            <span className="ml-auto shrink-0 text-[10px] text-slate-400" title={new Date(item.lastSeenAt).toLocaleString('zh-CN')}>
              {formatAgo(item.lastSeenAt) || formatClock(item.lastSeenAt)}
            </span>
          </div>

          <p className="mt-1 break-words text-[13px] font-medium leading-snug text-slate-800">{item.title}</p>
          {item.detail && !compact && (
            <p className="mt-0.5 break-words text-[11.5px] leading-relaxed text-slate-500">{item.detail}</p>
          )}

          {/* 为什么提醒我 */}
          {item.reason && (
            <div className="mt-1.5">
              <button
                type="button"
                onClick={() => setExpanded((value) => !value)}
                className="flex items-center gap-1 text-[11px] font-medium text-teal-600 transition hover:text-teal-700"
                aria-expanded={expanded}
              >
                <ChevronDown className={`h-3 w-3 transition-transform ${expanded ? 'rotate-180' : ''}`} />
                为什么提醒我
              </button>
              {expanded && (
                <div className="animate-fade-in mt-1.5 rounded-lg border border-teal-100 bg-teal-50/60 px-2.5 py-2">
                  <p className="break-words text-[11.5px] leading-relaxed text-teal-900">{item.reason}</p>
                  <p className="mt-1 text-[10px] text-teal-700/70">
                    首次出现 {formatClock(item.firstSeenAt) || '—'}
                    {item.snoozedUntil ? ` · 已稍后至 ${formatClock(item.snoozedUntil)}` : ''}
                  </p>
                </div>
              )}
            </div>
          )}

          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            {targetRoomId && (
              <button
                type="button"
                onClick={() => void openRoom()}
                disabled={busy !== null}
                className={`${actionButton} border-indigo-200 bg-indigo-50 text-indigo-700 hover:bg-indigo-100`}
              >
                {busy === 'open' ? <Loader2 className="h-3 w-3 animate-spin" /> : <Eye className="h-3 w-3" />}
                查看
              </button>
            )}
            {targetProposalId && (
              <button
                type="button"
                onClick={() => void openProposal()}
                disabled={busy !== null}
                className={`${actionButton} border-amber-200 bg-amber-50 text-amber-700 hover:bg-amber-100`}
              >
                {busy === 'approve' ? <Loader2 className="h-3 w-3 animate-spin" /> : <Gavel className="h-3 w-3" />}
                去批准
              </button>
            )}

            <button
              type="button"
              onClick={() => void handleAcknowledge()}
              disabled={busy !== null}
              title="确认收到并关闭这条提醒；承诺类会同时标记完成"
              className={`${actionButton} border-emerald-200 bg-emerald-50 text-emerald-700 hover:bg-emerald-100`}
            >
              {busy === 'acknowledge' ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : (
                <Check className="h-3 w-3" />
              )}
              收到
            </button>

            <div className="relative">
              <button
                type="button"
                onClick={() => setSnoozeOpen((value) => !value)}
                disabled={busy !== null}
                className={`${actionButton} border-slate-200 bg-white text-slate-600 hover:bg-slate-50`}
              >
                {busy === 'snooze' ? <Loader2 className="h-3 w-3 animate-spin" /> : <Clock className="h-3 w-3" />}
                稍后
              </button>
              {snoozeOpen && (
                <>
                  <div
                    className="fixed inset-0 z-[89] bg-slate-900/30 sm:hidden"
                    aria-hidden="true"
                    onClick={() => setSnoozeOpen(false)}
                  />
                  <div className="fixed inset-x-0 bottom-0 z-[90] overflow-hidden rounded-t-2xl border-t border-slate-200 bg-white p-2 pb-[env(safe-area-inset-bottom)] shadow-2xl sm:absolute sm:inset-x-auto sm:bottom-full sm:left-0 sm:mb-1 sm:w-28 sm:rounded-lg sm:border sm:p-0 sm:shadow-lg">
                    <p className="px-2 pb-1 text-[11px] font-medium text-slate-400 sm:hidden">稍后提醒</p>
                    {SNOOZE_OPTIONS.map((option) => (
                      <button
                        key={option.minutes}
                        type="button"
                        onClick={() => void handleSnooze(option.minutes)}
                        className="block w-full px-2.5 py-3 text-left text-[11px] text-slate-600 transition hover:bg-slate-50 sm:py-1.5"
                      >
                        {option.label}
                      </button>
                    ))}
                  </div>
                </>
              )}
            </div>

            <button
              type="button"
              onClick={() => void handleDismiss()}
              disabled={busy !== null}
              className={`${actionButton} border-slate-200 bg-white text-slate-500 hover:bg-slate-50`}
            >
              {busy === 'dismiss' ? <Loader2 className="h-3 w-3 animate-spin" /> : <X className="h-3 w-3" />}
              忽略
            </button>

            <button
              type="button"
              onClick={() => void rememberPreference()}
              disabled={busy !== null}
              title="把这个偏好写入长期记忆，以后同类提醒会更克制"
              className={`${actionButton} border-teal-200 bg-teal-50 text-teal-700 hover:bg-teal-100`}
            >
              {busy === 'remember' ? <Loader2 className="h-3 w-3 animate-spin" /> : <StickyNote className="h-3 w-3" />}
              记住偏好
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
