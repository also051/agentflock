/**
 * 主动提醒面板（z-[78]）
 *
 * 三个 Tab：
 * - 简报：按天分组的检查点决策（只读）；
 * - 关注：open / delivered / snoozed 的 attention 项，按 P0-P3 排序，渲染 ProactiveCard；
 * - 决策日志：全部判断记录，可展开原因、可删除（DELETE /global/proactive/decisions/:id）。
 *
 * 面板只做「查看 / 跳转 / 反馈」，不执行任何写操作；所有跨房间写仍走行动提案。
 * 加载使用序号守卫，避免快速切换 Tab 时旧响应覆盖新数据。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CalendarDays,
  Hash,
  History,
  Loader2,
  RefreshCw,
  Trash2,
  X,
} from 'lucide-react';
import type { ProactiveDecision, ProactivePriority } from '@shared/types';
import { api } from '../api';
import { useStore } from '../store';
import { ProactiveCard } from './ProactiveCard';
import { isTopModal, useModalLayer } from './modalStack';

type Tab = 'briefing' | 'attention' | 'log';

const PRIORITY_BADGE: Record<ProactivePriority, string> = {
  P0: 'border-rose-300 bg-rose-50 text-rose-700',
  P1: 'border-orange-300 bg-orange-50 text-orange-700',
  P2: 'border-sky-200 bg-sky-50 text-sky-700',
  P3: 'border-slate-200 bg-slate-50 text-slate-500',
};

const DECISION_LABEL: Record<string, string> = {
  send: '已投递',
  defer: '延后',
  bundle: '合并',
  silent: '沉默',
};

const STATUS_LABEL: Record<string, string> = {
  running: '判断中',
  evaluated: '已评估',
  sent: '已投递',
  deferred: '已延后',
  silent: '沉默',
  failed: '失败',
  skipped: '跳过',
};

const STATUS_TONE: Record<string, string> = {
  running: 'bg-indigo-50 text-indigo-600',
  evaluated: 'bg-slate-100 text-slate-500',
  sent: 'bg-emerald-50 text-emerald-600',
  deferred: 'bg-amber-50 text-amber-600',
  silent: 'bg-slate-100 text-slate-500',
  failed: 'bg-rose-50 text-rose-500',
  skipped: 'bg-slate-100 text-slate-400',
};

const TRIGGER_LABEL: Record<string, string> = {
  checkpoint: '检查点',
  event: '事件',
  manual: '手动',
  catchup: '补跑',
  defer: '延后',
};

function errorText(err: unknown): string {
  return err instanceof Error && err.message ? err.message : '操作失败';
}

function formatClock(ts: number | null): string {
  if (!ts) return '';
  return new Date(ts).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
}

function dayKey(ts: number | null): string {
  if (!ts) return '未知时间';
  const date = new Date(ts);
  const now = new Date();
  const sameDay = date.toDateString() === now.toDateString();
  if (sameDay) return '今天';
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (date.toDateString() === yesterday.toDateString()) return '昨天';
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

export function ProactivePanel() {
  const open = useStore((s) => s.proactiveOpen);
  const setOpen = useStore((s) => s.setProactiveOpen);
  const showToast = useStore((s) => s.showToast);
  const proactiveItems = useStore((s) => s.proactiveItems);
  const proactiveStatus = useStore((s) => s.proactiveStatus);
  const refreshProactiveItems = useStore((s) => s.refreshProactiveItems);
  const refreshProactiveStatus = useStore((s) => s.refreshProactiveStatus);

  const [tab, setTab] = useState<Tab>('briefing');
  const [briefings, setBriefings] = useState<ProactiveDecision[]>([]);
  const [decisions, setDecisions] = useState<ProactiveDecision[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const seqRef = useRef(0);
  const dialogRef = useRef<HTMLDivElement | null>(null);

  useModalLayer('proactive', open);

  const load = useCallback(async (): Promise<void> => {
    const seq = ++seqRef.current;
    setLoading(true);
    setError(null);
    try {
      const [briefingList, decisionList] = await Promise.all([
        api.listBriefings(),
        api.listProactiveDecisions(100),
      ]);
      if (seq !== seqRef.current) return;
      setBriefings(Array.isArray(briefingList) ? briefingList : []);
      setDecisions(Array.isArray(decisionList) ? decisionList : []);
      await refreshProactiveItems();
      await refreshProactiveStatus();
    } catch (err) {
      if (seq !== seqRef.current) return;
      setError(errorText(err));
    } finally {
      if (seq === seqRef.current) setLoading(false);
    }
  }, [refreshProactiveItems, refreshProactiveStatus]);

  useEffect(() => {
    if (!open) {
      seqRef.current += 1;
      setExpandedId(null);
      return;
    }
    void load();
  }, [open, load]);

  useEffect(() => {
    if (!open) return;
    dialogRef.current?.focus();
    const onKey = (event: KeyboardEvent): void => {
      // 只关闭最上层弹窗，避免一次 Escape 关掉全部
      if (event.key === 'Escape' && isTopModal('proactive')) setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, setOpen]);

  /** 简报按天分组（保持服务端顺序：新的一天在前） */
  const briefingGroups = useMemo(() => {
    const groups: Array<{ key: string; items: ProactiveDecision[] }> = [];
    for (const decision of briefings) {
      const key = dayKey(decision.sentAt ?? decision.createdAt);
      const last = groups[groups.length - 1];
      if (last && last.key === key) last.items.push(decision);
      else groups.push({ key, items: [decision] });
    }
    return groups;
  }, [briefings]);

  const attentionItems = useMemo(
    () =>
      [...proactiveItems].sort((a, b) => {
        if (a.priority !== b.priority) return a.priority < b.priority ? -1 : 1;
        return b.lastSeenAt - a.lastSeenAt;
      }),
    [proactiveItems],
  );

  const removeDecision = async (decision: ProactiveDecision): Promise<void> => {
    if (deletingId) return;
    if (!window.confirm('删除这条判断记录？投递到总部的消息也会一并清理。')) return;
    setDeletingId(decision.id);
    try {
      await api.deleteDecision(decision.id);
      setBriefings((prev) => prev.filter((item) => item.id !== decision.id));
      setDecisions((prev) => prev.filter((item) => item.id !== decision.id));
      showToast('已删除判断记录');
      void refreshProactiveItems();
      void refreshProactiveStatus();
    } catch (err) {
      showToast(errorText(err));
    } finally {
      setDeletingId(null);
    }
  };

  if (!open) return null;

  const tabs: Array<{ key: Tab; label: string; icon: typeof CalendarDays; count?: number }> = [
    { key: 'briefing', label: '简报', icon: CalendarDays },
    { key: 'attention', label: '关注', icon: AlertTriangle, count: attentionItems.length },
    { key: 'log', label: '决策日志', icon: History },
  ];

  return (
    <div
      className="fixed inset-0 z-[78] flex items-end justify-center bg-slate-900/50 p-0 backdrop-blur-[2px] sm:items-center sm:p-6"
      role="dialog"
      aria-modal="true"
      aria-label="主动提醒"
      onClick={() => {
        if (isTopModal('proactive')) setOpen(false);
      }}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="animate-slide-up flex h-[90dvh] w-full max-w-3xl flex-col overflow-hidden rounded-t-2xl bg-slate-50 pb-[env(safe-area-inset-bottom)] shadow-2xl outline-none sm:h-[86vh] sm:rounded-2xl"
        onClick={(event) => event.stopPropagation()}
      >
        <header className="flex shrink-0 items-center gap-3 border-b border-slate-200 bg-white px-4 py-3 sm:px-5">
          <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-gradient-to-br from-teal-500 to-emerald-600 text-white shadow-sm">
            <AlertTriangle className="h-4 w-4" />
          </span>
          <div className="min-w-0 flex-1">
            <h2 className="flex items-center gap-2 text-[15px] font-semibold text-slate-800">
              主动提醒
              {proactiveStatus?.paused && (
                <span className="rounded-full bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium text-slate-500">
                  已暂停
                </span>
              )}
              {proactiveStatus?.quiet && !proactiveStatus.paused && (
                <span className="rounded-full bg-indigo-50 px-1.5 py-0.5 text-[10px] font-medium text-indigo-600">
                  静默中
                </span>
              )}
            </h2>
            <p className="text-[11px] text-slate-500">总助在检查点判断是否打扰你，所有操作都可追溯</p>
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

        <div className="flex shrink-0 items-center gap-1 border-b border-slate-200 bg-white px-3 sm:px-5">
          {tabs.map(({ key, label, icon: Icon, count }) => (
            <button
              key={key}
              type="button"
              onClick={() => setTab(key)}
              className={`flex items-center gap-1.5 border-b-2 px-3 py-2.5 text-[12.5px] font-medium transition ${
                tab === key
                  ? 'border-teal-500 text-teal-600'
                  : 'border-transparent text-slate-500 hover:text-slate-700'
              }`}
            >
              <Icon className="h-3.5 w-3.5" />
              {label}
              {count !== undefined && count > 0 && (
                <span className="rounded-full bg-teal-100 px-1.5 text-[10px] font-semibold text-teal-700">
                  {count}
                </span>
              )}
            </button>
          ))}
        </div>

        <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-5">
          {error && (
            <div className="mb-3 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-600">
              {error}
            </div>
          )}

          {tab === 'briefing' && (
            <div className="space-y-4">
              {loading && !briefings.length && (
                <div className="flex items-center justify-center py-12 text-slate-400">
                  <Loader2 className="h-6 w-6 animate-spin" />
                </div>
              )}
              {!loading && !briefings.length && (
                <div className="rounded-2xl border border-dashed border-slate-200 bg-white px-4 py-10 text-center text-[12px] text-slate-400">
                  还没有简报
                </div>
              )}
              {briefingGroups.map((group) => (
                <section key={group.key}>
                  <h3 className="mb-2 flex items-center gap-1.5 px-1 text-[11px] font-semibold tracking-wide text-slate-500">
                    <CalendarDays className="h-3 w-3" />
                    {group.key}
                    <span className="text-slate-400">· {group.items.length} 条</span>
                  </h3>
                  <div className="space-y-2">
                    {group.items.map((decision) => (
                      <div
                        key={decision.id}
                        className="rounded-2xl border border-slate-200 bg-white p-3"
                      >
                        <div className="flex flex-wrap items-center gap-1.5">
                          {decision.priority && (
                            <span
                              className={`rounded-full border px-1.5 py-0.5 text-[10px] font-semibold ${
                                PRIORITY_BADGE[decision.priority] ?? PRIORITY_BADGE.P3
                              }`}
                            >
                              {decision.priority}
                            </span>
                          )}
                          <span className="rounded-full bg-teal-50 px-1.5 py-0.5 text-[10px] font-medium text-teal-600">
                            {TRIGGER_LABEL[decision.trigger] ?? decision.trigger}
                          </span>
                          {decision.checkpointKey && (
                            <span className="flex items-center gap-0.5 text-[10px] text-slate-400">
                              <Hash className="h-2.5 w-2.5" />
                              {decision.checkpointKey}
                            </span>
                          )}
                          <span className="ml-auto text-[10px] text-slate-400">
                            {formatClock(decision.sentAt ?? decision.createdAt)}
                          </span>
                        </div>
                        {decision.message && (
                          <p className="mt-1.5 whitespace-pre-wrap break-words text-[12.5px] leading-relaxed text-slate-700">
                            {decision.message}
                          </p>
                        )}
                        {decision.reason && (
                          <p className="mt-1 break-words text-[11px] leading-relaxed text-slate-400">
                            判断：{decision.reason}
                          </p>
                        )}
                      </div>
                    ))}
                  </div>
                </section>
              ))}
            </div>
          )}

          {tab === 'attention' && (
            <div className="space-y-2">
              {!attentionItems.length && (
                <div className="rounded-2xl border border-dashed border-slate-200 bg-white px-4 py-10 text-center text-[12px] text-slate-400">
                  暂时没有需要关注的提醒
                </div>
              )}
              {attentionItems.map((item) => (
                <ProactiveCard key={item.id} item={item} />
              ))}
            </div>
          )}

          {tab === 'log' && (
            <div className="space-y-2">
              {loading && !decisions.length && (
                <div className="flex items-center justify-center py-12 text-slate-400">
                  <Loader2 className="h-6 w-6 animate-spin" />
                </div>
              )}
              {!loading && !decisions.length && (
                <div className="rounded-2xl border border-dashed border-slate-200 bg-white px-4 py-10 text-center text-[12px] text-slate-400">
                  还没有判断记录
                </div>
              )}
              {decisions.map((decision) => {
                const expanded = expandedId === decision.id;
                return (
                  <div key={decision.id} className="rounded-2xl border border-slate-200 bg-white p-3">
                    <div className="flex flex-wrap items-center gap-1.5">
                      {decision.priority && (
                        <span
                          className={`rounded-full border px-1.5 py-0.5 text-[10px] font-semibold ${
                            PRIORITY_BADGE[decision.priority] ?? PRIORITY_BADGE.P3
                          }`}
                        >
                          {decision.priority}
                        </span>
                      )}
                      <span
                        className={`rounded-full px-1.5 py-0.5 text-[10px] font-medium ${
                          STATUS_TONE[decision.status] ?? 'bg-slate-100 text-slate-500'
                        }`}
                      >
                        {STATUS_LABEL[decision.status] ?? decision.status}
                      </span>
                      {decision.decision && (
                        <span className="text-[10px] text-slate-500">
                          {DECISION_LABEL[decision.decision] ?? decision.decision}
                        </span>
                      )}
                      <span className="text-[10px] text-slate-400">
                        {TRIGGER_LABEL[decision.trigger] ?? decision.trigger}
                      </span>
                      <span className="ml-auto text-[10px] text-slate-400">
                        {formatClock(decision.createdAt)}
                      </span>
                      <button
                        type="button"
                        title="删除记录"
                        onClick={() => void removeDecision(decision)}
                        disabled={deletingId === decision.id}
                        className="rounded-lg p-1 text-slate-400 transition hover:bg-rose-50 hover:text-rose-500 disabled:opacity-50"
                      >
                        {deletingId === decision.id ? (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        ) : (
                          <Trash2 className="h-3 w-3" />
                        )}
                      </button>
                    </div>

                    {(decision.message || decision.reason) && (
                      <button
                        type="button"
                        onClick={() => setExpandedId(expanded ? null : decision.id)}
                        className="mt-1.5 text-left text-[11px] font-medium text-teal-600 transition hover:text-teal-700"
                      >
                        {expanded ? '收起' : '展开原因与内容'}
                      </button>
                    )}
                    {expanded && (
                      <div className="mt-1.5 space-y-1.5 rounded-lg border border-slate-100 bg-slate-50 px-2.5 py-2">
                        {decision.reason && (
                          <p className="break-words text-[11.5px] leading-relaxed text-slate-600">
                            判断理由：{decision.reason}
                          </p>
                        )}
                        {decision.message && (
                          <p className="whitespace-pre-wrap break-words text-[11.5px] leading-relaxed text-slate-600">
                            投递内容：{decision.message}
                          </p>
                        )}
                        {decision.error && (
                          <p className="break-words text-[11px] leading-relaxed text-rose-500">
                            错误：{decision.error}
                          </p>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
