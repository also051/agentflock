import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Building2,
  ChevronRight,
  Hourglass,
  Layers,
  Loader2,
  MessageCircleQuestion,
  PlayCircle,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Users,
  WifiOff,
  X,
} from 'lucide-react';
import type { AttentionItem, GlobalOverview, ProactivePriority } from '@shared/types';
import { api } from '../api';
import { useStore } from '../store';
import { isTopModal, useModalLayer } from './modalStack';

function formatTime(ts: number | null): string {
  if (!ts) return '暂无消息';
  const date = new Date(ts);
  const now = new Date();
  if (date.toDateString() === now.toDateString()) {
    return date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
  }
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (date.toDateString() === yesterday.toDateString()) return '昨天';
  return `${date.getMonth() + 1}月${date.getDate()}日`;
}

type AttentionMeta = { icon: typeof AlertTriangle; tone: string };

const ATTENTION_META: Partial<Record<AttentionItem['kind'], AttentionMeta>> = {
  pending_approval: { icon: ShieldAlert, tone: 'text-amber-600 bg-amber-50 border-amber-200' },
  pending_clarification: { icon: MessageCircleQuestion, tone: 'text-indigo-600 bg-indigo-50 border-indigo-200' },
  failed_run: { icon: AlertTriangle, tone: 'text-rose-600 bg-rose-50 border-rose-200' },
  bridge_offline: { icon: WifiOff, tone: 'text-slate-600 bg-slate-100 border-slate-200' },
  queue_backlog: { icon: Hourglass, tone: 'text-orange-600 bg-orange-50 border-orange-200' },
};

/** Phase 3 新增信号（承诺到期 / 提案滞留 / 房间停滞 / 任务完成 / 简报 / 建议）的兜底样式 */
const ATTENTION_META_FALLBACK: AttentionMeta = {
  icon: Layers,
  tone: 'text-teal-600 bg-teal-50 border-teal-200',
};

const PRIORITY_BADGE: Record<ProactivePriority, string> = {
  P0: 'border-rose-300 bg-rose-50 text-rose-700',
  P1: 'border-orange-300 bg-orange-50 text-orange-700',
  P2: 'border-sky-200 bg-sky-50 text-sky-700',
  P3: 'border-slate-200 bg-slate-50 text-slate-500',
};

function Stat({ icon: Icon, label, value, tone }: { icon: typeof Users; label: string; value: number; tone: string }) {
  return (
    <div className="flex items-center gap-2 rounded-xl border border-slate-200 bg-white px-3 py-2">
      <span className={`flex h-7 w-7 items-center justify-center rounded-lg ${tone}`}>
        <Icon className="h-3.5 w-3.5" />
      </span>
      <div className="leading-tight">
        <div className="text-[15px] font-semibold text-slate-800">{value}</div>
        <div className="text-[10px] text-slate-500">{label}</div>
      </div>
    </div>
  );
}

export function GlobalOverviewModal() {
  const open = useStore((s) => s.overviewOpen);
  const setOpen = useStore((s) => s.setOverviewOpen);
  const setProactiveOpen = useStore((s) => s.setProactiveOpen);
  const selectRoom = useStore((s) => s.selectRoom);
  const activeRoomId = useStore((s) => s.activeRoomId);
  const rooms = useStore((s) => s.rooms);

  const [overview, setOverview] = useState<GlobalOverview | null>(null);
  const [attention, setAttention] = useState<AttentionItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** 请求序号：关闭弹窗或并发刷新时丢弃过期响应 */
  const seqRef = useRef(0);

  useModalLayer('overview', open);

  const load = useCallback(async (): Promise<void> => {
    const seq = ++seqRef.current;
    setLoading(true);
    setError(null);
    try {
      const [data, attentionData] = await Promise.all([api.globalOverview(), api.globalAttention()]);
      if (seq !== seqRef.current) return;
      setOverview(data);
      setAttention(Array.isArray(attentionData?.items) ? attentionData.items : []);
    } catch (err) {
      if (seq !== seqRef.current) return;
      setError(err instanceof Error ? err.message : '加载总览失败');
    } finally {
      if (seq === seqRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) {
      // 关闭时丢弃旧快照，避免下次打开先显示过期数据或已删除房间
      seqRef.current += 1;
      setOverview(null);
      setAttention([]);
      setError(null);
      setLoading(false);
      return;
    }
    setOverview(null);
    setAttention([]);
    setError(null);
    void load();
    const timer = setInterval(() => void load(), 15_000);
    return () => {
      clearInterval(timer);
      seqRef.current += 1;
    };
  }, [open, load]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent): void => {
      // 只关闭最上层弹窗
      if (event.key === 'Escape' && isTopModal('overview')) setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, setOpen]);

  /** 「需要关注」按优先级排序（P0 在前），同级按最近出现时间倒序 */
  const sortedAttention = useMemo(
    () =>
      [...attention].sort((a, b) => {
        if (a.priority !== b.priority) return a.priority < b.priority ? -1 : 1;
        return b.lastSeenAt - a.lastSeenAt;
      }),
    [attention],
  );

  if (!open) return null;

  const totals = overview?.totals;


  const openRoom = (roomId: string): void => {
    setOpen(false);
    // 点击当前房间不应断开并重连 SSE（会丢失窗口期内的流式事件）
    if (roomId === activeRoomId) return;
    // 房间可能已在其他标签页删除
    if (!rooms.some((room) => room.id === roomId)) {
      void load();
      return;
    }
    void selectRoom(roomId);
  };

  return (
    <div
      className="fixed inset-0 z-[75] flex items-end justify-center bg-slate-900/50 p-0 backdrop-blur-[2px] sm:items-center sm:p-6"
      role="dialog"
      aria-modal="true"
      aria-label="全局总览"
      onClick={() => {
        if (isTopModal('overview')) setOpen(false);
      }}
    >
      <div
        className="animate-slide-up flex h-[88dvh] w-full max-w-3xl flex-col overflow-hidden rounded-t-2xl bg-slate-50 pb-[env(safe-area-inset-bottom)] shadow-2xl sm:h-[82vh] sm:rounded-2xl"
        onClick={(event) => event.stopPropagation()}
      >
        <header className="flex shrink-0 items-center gap-3 border-b border-slate-200 bg-white px-4 py-3 sm:px-5">
          <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-gradient-to-br from-teal-500 to-emerald-600 text-white shadow-sm">
            <Building2 className="h-4 w-4" />
          </span>
          <div className="min-w-0 flex-1">
            <h2 className="text-[15px] font-semibold text-slate-800">全局总览</h2>
            <p className="text-[11px] text-slate-500">所有群聊的运行、审批与异常</p>
          </div>
          <button
            type="button"
            onClick={() => void load()}
            disabled={loading}
            title="刷新"
            className="rounded-xl p-2 text-slate-400 transition hover:bg-slate-100 hover:text-slate-600 disabled:opacity-50"
          >
            <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
          </button>
          <button
            type="button"
            onClick={() => setOpen(false)}
            title="关闭"
            className="rounded-xl p-2 text-slate-400 transition hover:bg-slate-100 hover:text-slate-600"
          >
            <X className="h-4 w-4" />
          </button>
        </header>

        <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-5">
          {error && (
            <div className="mb-3 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-600">
              {error}
            </div>
          )}

          {!overview && loading && (
            <div className="flex items-center justify-center py-16 text-slate-400">
              <Loader2 className="h-6 w-6 animate-spin" />
            </div>
          )}

          {totals && (
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
              <Stat icon={Layers} label="房间" value={totals.rooms} tone="bg-slate-100 text-slate-600" />
              <Stat icon={Users} label="在线成员" value={totals.agentsOnline} tone="bg-emerald-50 text-emerald-600" />
              <Stat icon={PlayCircle} label="执行中" value={totals.running} tone="bg-indigo-50 text-indigo-600" />
              <Stat icon={Hourglass} label="排队" value={totals.queued} tone="bg-orange-50 text-orange-600" />
              <Stat icon={ShieldAlert} label="待审批" value={totals.pendingApprovals} tone="bg-amber-50 text-amber-600" />
              <Stat
                icon={MessageCircleQuestion}
                label="待回复"
                value={totals.pendingClarifications}
                tone="bg-sky-50 text-sky-600"
              />
            </div>
          )}

          {sortedAttention.length > 0 && (
            <section className="mt-5">
              <h3 className="mb-2 flex items-center gap-1.5 text-[12px] font-semibold text-slate-600">
                需要关注
                <span className="rounded-full bg-slate-200 px-1.5 text-[10px] font-medium text-slate-600">
                  {sortedAttention.length}
                </span>
              </h3>
              <div className="space-y-2">
                {sortedAttention.slice(0, 6).map((item) => {
                  const meta = ATTENTION_META[item.kind] ?? ATTENTION_META_FALLBACK;
                  const Icon = meta.icon;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => item.roomId && openRoom(item.roomId)}
                      disabled={!item.roomId}
                      className="flex w-full items-start gap-2.5 rounded-xl border border-slate-200 bg-white px-3 py-2.5 text-left transition hover:border-slate-300 hover:bg-white disabled:cursor-default"
                    >
                      <span className={`mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-lg border ${meta.tone}`}>
                        <Icon className="h-3.5 w-3.5" />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center gap-2">
                          <span
                            className={`shrink-0 rounded-full border px-1.5 py-0.5 text-[9.5px] font-semibold ${
                              PRIORITY_BADGE[item.priority] ?? PRIORITY_BADGE.P3
                            }`}
                          >
                            {item.priority}
                          </span>
                          <span className="truncate text-[12.5px] font-medium text-slate-700">{item.title}</span>
                          {item.roomTitle && (
                            <span className="shrink-0 rounded bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-500">
                              {item.roomTitle}
                            </span>
                          )}
                        </span>
                        <span className="mt-0.5 block truncate text-[11px] text-slate-500">{item.detail}</span>
                      </span>
                    </button>
                  );
                })}
              </div>
              <button
                type="button"
                onClick={() => {
                  setOpen(false);
                  setProactiveOpen(true);
                }}
                className="mt-2 flex w-full items-center justify-center gap-1.5 rounded-xl border border-teal-200 bg-teal-50/60 px-3 py-2 text-[11.5px] font-medium text-teal-700 transition hover:bg-teal-50"
              >
                <Sparkles className="h-3 w-3" />
                查看全部提醒
                <ChevronRight className="h-3 w-3" />
              </button>
            </section>
          )}

          <section className="mt-5">
            <h3 className="mb-2 text-[12px] font-semibold text-slate-600">全部房间</h3>
            <div className="space-y-2">
              {overview?.rooms.map((item) => {
                const isGlobal = item.room.kind === 'global';
                return (
                  <button
                    key={item.room.id}
                    type="button"
                    onClick={() => openRoom(item.room.id)}
                    className="group flex w-full items-center gap-3 rounded-xl border border-slate-200 bg-white px-3 py-3 text-left transition hover:border-indigo-200 hover:shadow-sm"
                  >
                    <span
                      className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl ${
                        isGlobal ? 'bg-teal-50 text-teal-600' : 'bg-slate-100 text-slate-500'
                      }`}
                    >
                      {isGlobal ? <Building2 className="h-4 w-4" /> : <Layers className="h-4 w-4" />}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-2">
                        <span className="truncate text-[13px] font-medium text-slate-800">{item.room.title}</span>
                        {isGlobal && (
                          <span className="shrink-0 rounded-full border border-teal-200 bg-teal-50 px-1.5 py-0.5 text-[10px] font-medium text-teal-700">
                            总部
                          </span>
                        )}
                      </span>
                      <span className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10.5px] text-slate-500">
                        <span className="text-emerald-600">{item.agentsOnline}/{item.agentsTotal} 在线</span>
                        {item.running > 0 && <span className="text-indigo-600">{item.running} 执行中</span>}
                        {item.queued > 0 && <span className="text-orange-600">{item.queued} 排队</span>}
                        {item.pendingApprovals > 0 && <span className="text-amber-600">{item.pendingApprovals} 待审批</span>}
                        {item.pendingClarifications > 0 && (
                          <span className="text-sky-600">{item.pendingClarifications} 待回复</span>
                        )}
                        {item.failedRuns24h > 0 && <span className="text-rose-600">{item.failedRuns24h} 失败</span>}
                        <span className="text-slate-400">{formatTime(item.lastMessageAt)}</span>
                      </span>
                      {item.lastMessagePreview && (
                        <span className="mt-1 block truncate text-[11px] text-slate-400">{item.lastMessagePreview}</span>
                      )}
                    </span>
                    <ChevronRight className="h-4 w-4 shrink-0 text-slate-300 transition group-hover:text-indigo-400" />
                  </button>
                );
              })}
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
