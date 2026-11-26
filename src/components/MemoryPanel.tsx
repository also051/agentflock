import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import {
  Archive,
  Brain,
  Check,
  CheckCircle2,
  ChevronDown,
  ClipboardList,
  FileText,
  History,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Trash2,
  UserRound,
  X,
  XCircle,
} from 'lucide-react';
import type { AgentSessionInfo, Commitment, CommitmentStatus, Memory, MemoryKind, RoomSummary } from '@shared/types';
import { api } from '../api';
import { useStore } from '../store';
import { isTopModal, useModalLayer } from './modalStack';

const KIND_LABELS: Record<MemoryKind, string> = {
  profile: '画像',
  preference: '偏好',
  project: '项目',
  fact: '事实',
  procedure: '流程',
  event: '事件',
  relationship: '关系',
};

const KIND_OPTIONS = Object.keys(KIND_LABELS) as MemoryKind[];

function formatTime(ts: number | null): string {
  if (!ts) return '';
  const date = new Date(ts);
  const now = new Date();
  if (date.toDateString() === now.toDateString()) {
    return date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
  }
  return `${date.getMonth() + 1}月${date.getDate()}日`;
}

function errorText(err: unknown): string {
  return err instanceof Error && err.message ? err.message : '操作失败';
}

type SummaryStatus = 'none' | 'compacted' | 'failed';

interface SummaryStatusMeta {
  status: SummaryStatus;
  label: string;
  className: string;
}

/**
 * 会话摘要状态（与成员卡片提示保持一致）：
 * - 有摘要 → 已压缩
 * - 无摘要但有失败计数 → 压缩失败（可重试）
 * - 其余 → 未压缩
 */
function summaryStatusOf(session: AgentSessionInfo): SummaryStatusMeta {
  if (session.summary) {
    return { status: 'compacted', label: '已压缩', className: 'border-emerald-200 bg-emerald-50 text-emerald-600' };
  }
  if (session.summaryAttempts > 0) {
    return { status: 'failed', label: '压缩失败', className: 'border-rose-200 bg-rose-50 text-rose-500' };
  }
  return { status: 'none', label: '未压缩', className: 'border-slate-200 bg-slate-100 text-slate-500' };
}

/** 摘要预览：去掉多余空白并截断，避免撑破卡片 */
function summaryPreview(summary: string, max = 160): string {
  const text = summary.replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

export function MemoryPanel() {
  const open = useStore((s) => s.memoryOpen);
  const setOpen = useStore((s) => s.setMemoryOpen);
  const showToast = useStore((s) => s.showToast);
  const rooms = useStore((s) => s.rooms);
  // 会话列表放在全局 store：与成员卡片共享摘要状态，SSE 更新时两边同步
  const sessions = useStore((s) => s.sessions);
  const refreshSessions = useStore((s) => s.refreshSessions);
  const compactSession = useStore((s) => s.compactSession);

  const [tab, setTab] = useState<'memories' | 'profile' | 'commitments' | 'sessions'>('memories');
  const [memories, setMemories] = useState<Memory[]>([]);
  const [commitments, setCommitments] = useState<Commitment[]>([]);
  const [summaries, setSummaries] = useState<RoomSummary[]>([]);
  const [pendingCount, setPendingCount] = useState(0);
  const [query, setQuery] = useState('');
  const [appliedQuery, setAppliedQuery] = useState('');
  const [kindFilter, setKindFilter] = useState<MemoryKind | 'all'>('all');
  const [statusFilter, setStatusFilter] = useState<'active' | 'pending_confirmation' | 'deleted' | 'all'>(
    'active',
  );
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** 自动抽取的低风险记忆是否直接生效 */
  const [autoConfirm, setAutoConfirm] = useState(true);
  /** 展开摘要预览的会话 key（agentId:roomId），null 表示全部收起 */
  const [expandedSessionKey, setExpandedSessionKey] = useState<string | null>(null);
  /** 正在手动压缩的会话 key（按钮 loading） */
  const [compactingKey, setCompactingKey] = useState<string | null>(null);

  useModalLayer('memory', open);

  const [draft, setDraft] = useState('');
  const [draftKind, setDraftKind] = useState<MemoryKind>('fact');
  const [draftImportance, setDraftImportance] = useState(0.6);

  const [commitDraft, setCommitDraft] = useState('');
  const [commitOwner, setCommitOwner] = useState('我');
  const [commitDue, setCommitDue] = useState('');
  const [commitStatus, setCommitStatus] = useState<CommitmentStatus | 'all'>('open');

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editContent, setEditContent] = useState('');
  const [editKind, setEditKind] = useState<MemoryKind>('fact');
  const [editImportance, setEditImportance] = useState(0.6);
  /** 请求序号：过滤切换或关闭时丢弃过期响应 */
  const seqRef = useRef(0);
  /** 始终使用最新筛选条件，避免操作后的刷新用旧闭包覆盖 */
  const filtersRef = useRef({ appliedQuery, kindFilter, statusFilter });
  filtersRef.current = { appliedQuery, kindFilter, statusFilter };

  const load = useCallback(async (): Promise<void> => {
    const seq = ++seqRef.current;
    const { appliedQuery: q, kindFilter: kind, statusFilter: status } = filtersRef.current;
    setLoading(true);
    setError(null);
    try {
      const results = await Promise.allSettled([
        api.listMemories({
          q: q.trim() || undefined,
          kind,
          status,
          limit: 200,
        }),
        refreshSessions(),
        api.listCommitments('all'),
        api.listRoomSummaries(),
        api.listMemories({ status: 'pending_confirmation', limit: 100 }),
        api.getMemorySettings(),
      ]);
      if (seq !== seqRef.current) return;
      const [memoryResult, , commitmentResult, summaryResult, pendingResult, settingsResult] = results;
      if (memoryResult.status === 'fulfilled') setMemories(memoryResult.value);
      if (commitmentResult.status === 'fulfilled') setCommitments(commitmentResult.value);
      if (summaryResult.status === 'fulfilled') setSummaries(summaryResult.value);
      if (pendingResult.status === 'fulfilled') setPendingCount(pendingResult.value.length);
      if (settingsResult.status === 'fulfilled') setAutoConfirm(settingsResult.value.autoConfirmLowRisk);
      const failed = results.find((result) => result.status === 'rejected');
      if (failed && failed.status === 'rejected') setError(errorText(failed.reason));
    } catch (err) {
      if (seq !== seqRef.current) return;
      setError(errorText(err));
    } finally {
      if (seq === seqRef.current) setLoading(false);
    }
  }, [refreshSessions]);

  useEffect(() => {
    if (!open) {
      seqRef.current += 1;
      setMemories([]);
      setCommitments([]);
      setSummaries([]);
      setPendingCount(0);
      setError(null);
      setLoading(false);
      setExpandedSessionKey(null);
      return;
    }
    void load();
  }, [open, appliedQuery, kindFilter, statusFilter, load]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && isTopModal('memory')) setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, setOpen]);

  if (!open) return null;

  const submitSearch = (event: FormEvent): void => {
    event.preventDefault();
    setAppliedQuery(query.trim());
  };

  const addMemory = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    const content = draft.trim();
    if (!content || busy) return;
    setBusy(true);
    try {
      const result = await api.createMemory({ content, kind: draftKind, importance: draftImportance });
      showToast(result.deduped ? '已合并到相同内容的记忆' : '已添加记忆');
      setDraft('');
      setStatusFilter('active');
      setKindFilter('all');
      setAppliedQuery('');
      setQuery('');
      await load();
    } catch (err) {
      showToast(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const startEdit = (memory: Memory): void => {
    setEditingId(memory.id);
    setEditContent(memory.content);
    setEditKind(memory.kind);
    setEditImportance(memory.importance);
  };

  const saveEdit = async (): Promise<void> => {
    if (!editingId || busy) return;
    if (!editContent.trim()) {
      showToast('记忆内容不能为空');
      return;
    }
    setBusy(true);
    try {
      await api.updateMemory(editingId, {
        content: editContent,
        kind: editKind,
        importance: editImportance,
      });
      showToast('已保存');
      setEditingId(null);
      await load();
    } catch (err) {
      showToast(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const removeMemory = async (memory: Memory): Promise<void> => {
    if (!window.confirm('确定遗忘这条记忆吗？删除后可以在「已删除」里恢复。')) return;
    try {
      await api.deleteMemory(memory.id);
      showToast('已遗忘（可恢复）');
      await load();
    } catch (err) {
      showToast(errorText(err));
    }
  };

  const restore = async (memory: Memory): Promise<void> => {
    try {
      await api.restoreMemory(memory.id);
      showToast('已恢复');
      await load();
    } catch (err) {
      showToast(errorText(err));
    }
  };

  const confirm = async (memory: Memory): Promise<void> => {
    try {
      await api.confirmMemory(memory.id);
      showToast('已确认，记忆会参与后续检索');
      await load();
    } catch (err) {
      showToast(errorText(err));
    }
  };

  const reject = async (memory: Memory): Promise<void> => {
    if (!window.confirm('确定拒绝这条待确认记忆吗？')) return;
    try {
      await api.rejectMemory(memory.id);
      showToast('已拒绝');
      await load();
    } catch (err) {
      showToast(errorText(err));
    }
  };

  const toggleAutoConfirm = async (enabled: boolean): Promise<void> => {
    if (busy) return;
    setBusy(true);
    try {
      const next = await api.updateMemorySettings({ autoConfirmLowRisk: enabled });
      setAutoConfirm(next.autoConfirmLowRisk);
      showToast(
        next.autoConfirmLowRisk
          ? '低风险记忆将自动生效，不再逐条确认'
          : '已关闭自动确认，所有自动抽取都会进入待确认',
      );
    } catch (err) {
      showToast(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const addCommitment = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    const content = commitDraft.trim();
    if (!content || busy) return;
    setBusy(true);
    try {
      await api.createCommitment({
        content,
        owner: commitOwner.trim() || '我',
        dueAt: commitDue ? new Date(commitDue).toISOString() : null,
      });
      showToast('已添加承诺');
      setCommitDraft('');
      setCommitDue('');
      setCommitStatus('open');
      await load();
    } catch (err) {
      showToast(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const closeCommitment = async (commitment: Commitment): Promise<void> => {
    try {
      await api.closeCommitment(commitment.id, 'done');
      showToast('已标记完成');
      await load();
    } catch (err) {
      showToast(errorText(err));
    }
  };

  const resetSession = async (session: AgentSessionInfo): Promise<void> => {
    if (!window.confirm(`确定让「${session.agentName}」在「${session.roomName}」开始新会话吗？`)) return;
    try {
      await api.resetAgentSession(session.agentId, session.roomId);
      showToast('已重置会话，下次运行会重新开始');
      await load();
    } catch (err) {
      showToast(errorText(err));
    }
  };

  const compact = async (session: AgentSessionInfo): Promise<void> => {
    const key = `${session.agentId}:${session.roomId}`;
    if (compactingKey) return;
    setCompactingKey(key);
    try {
      await compactSession(session.agentId, session.roomId);
    } finally {
      setCompactingKey(null);
    }
  };

  const toggleSummary = (session: AgentSessionInfo): void => {
    const key = `${session.agentId}:${session.roomId}`;
    setExpandedSessionKey((current) => (current === key ? null : key));
  };

  const filteredCommitments = commitments.filter(
    (commitment) => commitStatus === 'all' || commitment.status === commitStatus,
  );

  return (
    <div
      className="fixed inset-0 z-[76] flex items-end justify-center bg-slate-900/50 p-0 backdrop-blur-[2px] sm:items-center sm:p-6"
      role="dialog"
      aria-modal="true"
      aria-label="长期记忆"
      onClick={() => {
        if (isTopModal('memory')) setOpen(false);
      }}
    >
      <div
        className="animate-slide-up flex h-[90dvh] w-full max-w-4xl flex-col overflow-hidden rounded-t-2xl bg-slate-50 pb-[env(safe-area-inset-bottom)] shadow-2xl sm:h-[86vh] sm:rounded-2xl"
        onClick={(event) => event.stopPropagation()}
      >
        <header className="flex shrink-0 items-center gap-3 border-b border-slate-200 bg-white px-4 py-3 sm:px-5">
          <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-gradient-to-br from-violet-500 to-fuchsia-600 text-white shadow-sm">
            <Brain className="h-4 w-4" />
          </span>
          <div className="min-w-0 flex-1">
            <h2 className="text-[15px] font-semibold text-slate-800">长期记忆</h2>
            <p className="text-[11px] text-slate-500">全局共享 · 删除写入 tombstone，可恢复</p>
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

        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-slate-200 bg-violet-50/50 px-4 py-2.5 sm:px-5">
          <div className="min-w-0">
            <p className="text-[11.5px] font-medium text-violet-700">自动确认低风险记忆</p>
            <p className="mt-0.5 text-[10.5px] leading-snug text-slate-500">
              普通事实 / 偏好 / 项目 / 画像直接生效；流程规则、高重要度、疑似指令和敏感内容仍需你确认。
            </p>
          </div>
          <label className="flex shrink-0 items-center gap-2">
            <input
              type="checkbox"
              checked={autoConfirm}
              disabled={busy}
              onChange={(event) => void toggleAutoConfirm(event.target.checked)}
              className="h-4 w-4 rounded border-slate-300 text-violet-600"
            />
          </label>
        </div>

        <div className="flex shrink-0 items-center gap-1 border-b border-slate-200 bg-white px-3 sm:px-5">
          {([
            ['memories', '记忆', Brain],
            ['profile', '画像', UserRound],
            ['commitments', '承诺', ClipboardList],
            ['sessions', '会话', History],
          ] as const).map(([key, label, Icon]) => (
            <button
              key={key}
              type="button"
              onClick={() => {
                setTab(key);
                if (key === 'profile') setKindFilter('profile');
                else if (key === 'memories' && kindFilter === 'profile') setKindFilter('all');
              }}
              className={`flex items-center gap-1.5 border-b-2 px-3 py-2.5 text-[12.5px] font-medium transition ${
                tab === key
                  ? 'border-violet-500 text-violet-600'
                  : 'border-transparent text-slate-500 hover:text-slate-700'
              }`}
            >
              <Icon className="h-3.5 w-3.5" />
              {label}
              {key === 'memories' && pendingCount > 0 && (
                <span className="rounded-full bg-amber-100 px-1.5 text-[10px] font-medium text-amber-700">
                  {pendingCount}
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

          {tab === 'memories' || tab === 'profile' ? (
            <>
              <form onSubmit={submitSearch} className="flex flex-wrap items-center gap-2">
                <div className="relative min-w-[180px] flex-1">
                  <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
                  <input
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                    placeholder="搜索记忆内容…"
                    className="w-full rounded-xl border border-slate-200 bg-white py-2 pl-8 pr-3 text-[13px] text-slate-700 outline-none transition placeholder:text-slate-400 focus:border-violet-300 focus:ring-2 focus:ring-violet-100"
                  />
                </div>
                <select
                  value={kindFilter}
                  onChange={(event) => setKindFilter(event.target.value as MemoryKind | 'all')}
                  className="rounded-xl border border-slate-200 bg-white px-2.5 py-2 text-[12px] text-slate-600 outline-none focus:border-violet-300"
                >
                  <option value="all">全部类型</option>
                  {KIND_OPTIONS.map((kind) => (
                    <option key={kind} value={kind}>
                      {KIND_LABELS[kind]}
                    </option>
                  ))}
                </select>
                <select
                  value={statusFilter}
                  onChange={(event) =>
                    setStatusFilter(
                      event.target.value as 'active' | 'pending_confirmation' | 'deleted' | 'all',
                    )
                  }
                  className="rounded-xl border border-slate-200 bg-white px-2.5 py-2 text-[12px] text-slate-600 outline-none focus:border-violet-300"
                >
                  <option value="active">有效</option>
                  <option value="pending_confirmation">待确认</option>
                  <option value="deleted">已删除</option>
                  <option value="all">全部</option>
                </select>
                <button
                  type="submit"
                  className="rounded-xl bg-violet-500 px-3 py-2 text-[12px] font-medium text-white transition hover:bg-violet-600 active:scale-95"
                >
                  搜索
                </button>
              </form>

              <form
                onSubmit={(event) => void addMemory(event)}
                className="mt-3 rounded-2xl border border-violet-100 bg-white p-3"
              >
                <div className="flex items-center gap-1.5 text-[12px] font-semibold text-violet-700">
                  <Plus className="h-3.5 w-3.5" />
                  添加记忆
                </div>
                <textarea
                  value={draft}
                  onChange={(event) => setDraft(event.target.value)}
                  rows={2}
                  maxLength={4000}
                  placeholder="例如：用户偏好先看方案再开发；项目使用 Tailscale 局域网访问…"
                  className="scrollbar-thin mt-2 w-full resize-none rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-[13px] leading-relaxed text-slate-700 outline-none transition placeholder:text-slate-400 focus:border-violet-300 focus:bg-white focus:ring-2 focus:ring-violet-100"
                />
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <select
                    value={draftKind}
                    onChange={(event) => setDraftKind(event.target.value as MemoryKind)}
                    className="rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-[11.5px] text-slate-600 outline-none"
                  >
                    {KIND_OPTIONS.map((kind) => (
                      <option key={kind} value={kind}>
                        {KIND_LABELS[kind]}
                      </option>
                    ))}
                  </select>
                  <label className="flex items-center gap-1.5 text-[11px] text-slate-500">
                    重要度
                    <input
                      type="range"
                      min={0}
                      max={1}
                      step={0.1}
                      value={draftImportance}
                      onChange={(event) => setDraftImportance(Number(event.target.value))}
                      className="h-1 w-20 accent-violet-500"
                    />
                    <span className="w-6 text-slate-600">{draftImportance.toFixed(1)}</span>
                  </label>
                  <button
                    type="submit"
                    disabled={!draft.trim() || busy}
                    className="ml-auto flex items-center gap-1 rounded-xl bg-violet-500 px-3 py-1.5 text-[12px] font-medium text-white transition hover:bg-violet-600 active:scale-95 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}
                    保存
                  </button>
                </div>
              </form>

              <div className="mt-3 space-y-2">
                {loading && !memories.length && (
                  <div className="flex items-center justify-center py-12 text-slate-400">
                    <Loader2 className="h-6 w-6 animate-spin" />
                  </div>
                )}
                {!loading && !error && !memories.length && (
                  <div className="rounded-2xl border border-dashed border-slate-200 bg-white px-4 py-10 text-center text-[12px] leading-relaxed text-slate-400">
                    {appliedQuery || kindFilter !== 'all' || statusFilter !== 'active'
                      ? '没有匹配的记忆'
                      : '还没有记忆'}
                    <br />
                    {appliedQuery || kindFilter !== 'all' || statusFilter !== 'active'
                      ? '试试清空搜索或切换筛选'
                      : '让秘书完成任务后自动沉淀，或在上方手动添加'}
                  </div>
                )}
                {memories.map((memory) => (
                  <div
                    key={memory.id}
                    className={`rounded-2xl border bg-white p-3 ${
                      memory.status === 'deleted' ? 'border-slate-200 opacity-70' : 'border-slate-200'
                    }`}
                  >
                    {editingId === memory.id ? (
                      <>
                        <textarea
                          value={editContent}
                          onChange={(event) => setEditContent(event.target.value)}
                          rows={3}
                          maxLength={4000}
                          className="scrollbar-thin w-full resize-none rounded-xl border border-violet-200 bg-slate-50 px-3 py-2 text-[13px] leading-relaxed text-slate-700 outline-none focus:border-violet-300 focus:bg-white"
                        />
                        <div className="mt-2 flex flex-wrap items-center gap-2">
                          <select
                            value={editKind}
                            onChange={(event) => setEditKind(event.target.value as MemoryKind)}
                            className="rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-[11.5px] text-slate-600 outline-none"
                          >
                            {KIND_OPTIONS.map((kind) => (
                              <option key={kind} value={kind}>
                                {KIND_LABELS[kind]}
                              </option>
                            ))}
                          </select>
                          <label className="flex items-center gap-1.5 text-[11px] text-slate-500">
                            重要度
                            <input
                              type="range"
                              min={0}
                              max={1}
                              step={0.1}
                              value={editImportance}
                              onChange={(event) => setEditImportance(Number(event.target.value))}
                              className="h-1 w-20 accent-violet-500"
                            />
                            <span className="w-6 text-slate-600">{editImportance.toFixed(1)}</span>
                          </label>
                          <div className="ml-auto flex gap-1.5">
                            <button
                              type="button"
                              onClick={() => setEditingId(null)}
                              className="rounded-lg border border-slate-200 px-2.5 py-1.5 text-[11.5px] text-slate-500 hover:bg-slate-50"
                            >
                              取消
                            </button>
                            <button
                              type="button"
                              onClick={() => void saveEdit()}
                              disabled={busy}
                              className="rounded-lg bg-violet-500 px-2.5 py-1.5 text-[11.5px] font-medium text-white hover:bg-violet-600 disabled:opacity-50"
                            >
                              保存
                            </button>
                          </div>
                        </div>
                      </>
                    ) : (
                      <>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="rounded-full border border-violet-200 bg-violet-50 px-1.5 py-0.5 text-[10px] font-medium text-violet-700">
                            {KIND_LABELS[memory.kind]}
                          </span>
                          <span className="rounded-full bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-500">
                            重要度 {memory.importance.toFixed(1)}
                          </span>
                          {memory.status === 'deleted' && (
                            <span className="rounded-full bg-rose-50 px-1.5 py-0.5 text-[10px] text-rose-500">
                              已删除
                            </span>
                          )}
                          {memory.status === 'pending_confirmation' && (
                            <span className="rounded-full bg-amber-50 px-1.5 py-0.5 text-[10px] text-amber-600">
                              待确认
                            </span>
                          )}
                          <span className="ml-auto text-[10px] text-slate-400">
                            {formatTime(memory.updatedAt)}
                          </span>
                        </div>
                        <p className="mt-2 whitespace-pre-wrap break-words text-[13px] leading-relaxed text-slate-700">
                          {memory.content}
                        </p>
                        <div className="mt-2 flex items-center gap-2 text-[10px] text-slate-400">
                          <span>
                            {memory.sourceRoomId ? '来自群聊' : '手动添加'} · 置信度{' '}
                            {memory.confidence.toFixed(2)}
                          </span>
                          <div className="ml-auto flex items-center gap-1">
                            {memory.status === 'deleted' ? (
                              <button
                                type="button"
                                onClick={() => void restore(memory)}
                                className="flex items-center gap-1 rounded-lg border border-emerald-200 px-2 py-1 text-[11px] text-emerald-600 hover:bg-emerald-50"
                              >
                                <RotateCcw className="h-3 w-3" />
                                恢复
                              </button>
                            ) : memory.status === 'pending_confirmation' ? (
                              <>
                                <button
                                  type="button"
                                  onClick={() => void confirm(memory)}
                                  className="flex items-center gap-1 rounded-lg border border-emerald-200 px-2 py-1 text-[11px] text-emerald-600 hover:bg-emerald-50"
                                >
                                  <CheckCircle2 className="h-3 w-3" />
                                  确认
                                </button>
                                <button
                                  type="button"
                                  onClick={() => void reject(memory)}
                                  className="flex items-center gap-1 rounded-lg border border-rose-200 px-2 py-1 text-[11px] text-rose-500 hover:bg-rose-50"
                                >
                                  <XCircle className="h-3 w-3" />
                                  拒绝
                                </button>
                              </>
                            ) : (
                              <>
                                <button
                                  type="button"
                                  onClick={() => startEdit(memory)}
                                  className="flex items-center gap-1 rounded-lg border border-slate-200 px-2 py-1 text-[11px] text-slate-500 hover:bg-slate-50"
                                >
                                  <Pencil className="h-3 w-3" />
                                  编辑
                                </button>
                                <button
                                  type="button"
                                  onClick={() => void removeMemory(memory)}
                                  className="flex items-center gap-1 rounded-lg border border-rose-200 px-2 py-1 text-[11px] text-rose-500 hover:bg-rose-50"
                                >
                                  <Trash2 className="h-3 w-3" />
                                  遗忘
                                </button>
                              </>
                            )}
                          </div>
                        </div>
                      </>
                    )}
                  </div>
                ))}
              </div>
            </>
          ) : tab === 'commitments' ? (
            <div className="space-y-3">
              {summaries.length > 0 && (
                <section className="rounded-2xl border border-sky-100 bg-white p-3">
                  <h3 className="flex items-center gap-1.5 text-[12px] font-semibold text-sky-700">
                    <FileText className="h-3.5 w-3.5" />
                    房间摘要
                  </h3>
                  <div className="mt-2 space-y-2">
                    {summaries.map((summary) => {
                      const room = rooms.find((item) => item.id === summary.roomId);
                      return (
                        <div key={summary.roomId} className="rounded-xl bg-slate-50 p-2.5">
                          <div className="flex items-center justify-between text-[11px] text-slate-500">
                            <span>{room?.title ?? '已删除房间'}</span>
                            <span>{formatTime(summary.updatedAt)}</span>
                          </div>
                          <p className="mt-1 whitespace-pre-wrap text-[12px] leading-relaxed text-slate-700">
                            {summary.summary}
                          </p>
                        </div>
                      );
                    })}
                  </div>
                </section>
              )}

              <form
                onSubmit={(event) => void addCommitment(event)}
                className="rounded-2xl border border-violet-100 bg-white p-3"
              >
                <div className="flex items-center gap-1.5 text-[12px] font-semibold text-violet-700">
                  <Plus className="h-3.5 w-3.5" />
                  添加承诺 / 待办
                </div>
                <textarea
                  value={commitDraft}
                  onChange={(event) => setCommitDraft(event.target.value)}
                  rows={2}
                  maxLength={1000}
                  placeholder="例如：本周五前给出部署方案"
                  className="scrollbar-thin mt-2 w-full resize-none rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-[13px] leading-relaxed text-slate-700 outline-none transition placeholder:text-slate-400 focus:border-violet-300 focus:bg-white focus:ring-2 focus:ring-violet-100"
                />
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <input
                    value={commitOwner}
                    onChange={(event) => setCommitOwner(event.target.value)}
                    placeholder="负责人"
                    className="w-24 rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-[11.5px] text-slate-600 outline-none focus:border-violet-300"
                  />
                  <input
                    type="datetime-local"
                    value={commitDue}
                    onChange={(event) => setCommitDue(event.target.value)}
                    className="rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-[11.5px] text-slate-600 outline-none focus:border-violet-300"
                  />
                  <button
                    type="submit"
                    disabled={!commitDraft.trim() || busy}
                    className="ml-auto flex items-center gap-1 rounded-xl bg-violet-500 px-3 py-1.5 text-[12px] font-medium text-white transition hover:bg-violet-600 active:scale-95 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}
                    保存
                  </button>
                </div>
              </form>

              <div className="flex items-center gap-2">
                <select
                  value={commitStatus}
                  onChange={(event) => setCommitStatus(event.target.value as CommitmentStatus | 'all')}
                  className="rounded-xl border border-slate-200 bg-white px-2.5 py-2 text-[12px] text-slate-600 outline-none focus:border-violet-300"
                >
                  <option value="open">进行中</option>
                  <option value="done">已完成</option>
                  <option value="cancelled">已取消</option>
                  <option value="all">全部</option>
                </select>
                <span className="text-[11px] text-slate-400">{filteredCommitments.length} 条</span>
              </div>

              <div className="space-y-2">
                {!filteredCommitments.length && (
                  <div className="rounded-2xl border border-dashed border-slate-200 bg-white px-4 py-10 text-center text-[12px] text-slate-400">
                    暂无承诺
                  </div>
                )}
                {filteredCommitments.map((commitment) => (
                  <div key={commitment.id} className="rounded-2xl border border-slate-200 bg-white p-3">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span
                        className={`rounded-full px-1.5 py-0.5 text-[10px] ${
                          commitment.status === 'open'
                            ? 'bg-amber-50 text-amber-600'
                            : 'bg-slate-100 text-slate-500'
                        }`}
                      >
                        {commitment.status === 'open'
                          ? '进行中'
                          : commitment.status === 'done'
                            ? '已完成'
                            : '已取消'}
                      </span>
                      <span className="text-[11px] text-slate-500">{commitment.owner}</span>
                      {commitment.dueAt && (
                        <span className="text-[10px] text-slate-400">
                          截止 {new Date(commitment.dueAt).toLocaleString('zh-CN')}
                        </span>
                      )}
                      {commitment.status === 'open' && (
                        <button
                          type="button"
                          onClick={() => void closeCommitment(commitment)}
                          className="ml-auto rounded-lg border border-emerald-200 px-2 py-1 text-[11px] text-emerald-600 hover:bg-emerald-50"
                        >
                          标记完成
                        </button>
                      )}
                    </div>
                    <p className="mt-1.5 whitespace-pre-wrap break-words text-[13px] leading-relaxed text-slate-700">
                      {commitment.content}
                    </p>
                  </div>
                ))}
              </div>
            </div>
          ) : (
            <div className="space-y-2">
              <p className="rounded-xl border border-sky-100 bg-sky-50/60 px-3 py-2 text-[11px] leading-relaxed text-sky-700">
                会话 id 来自 CLI 的 stream-json（kscc / Claude Code）。下一次运行会自动带上
                <code className="mx-1 rounded bg-white/70 px-1">--resume</code>
                延续上下文；上下文过长时由记忆整理员滚动压缩，压缩后以「新会话 + 摘要」继续。
              </p>
              {loading && !sessions.length && (
                <div className="flex items-center justify-center py-12 text-slate-400">
                  <Loader2 className="h-6 w-6 animate-spin" />
                </div>
              )}
              {!loading && !error && !sessions.length && (
                <div className="rounded-2xl border border-dashed border-slate-200 bg-white px-4 py-10 text-center text-[12px] text-slate-400">
                  还没有可恢复的会话
                </div>
              )}
              {sessions.map((session) => {
                const key = `${session.agentId}:${session.roomId}`;
                const meta = summaryStatusOf(session);
                const expanded = expandedSessionKey === key;
                return (
                  <div key={key} className="rounded-2xl border border-slate-200 bg-white p-3">
                    <div className="flex items-start gap-3">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-[13px] font-medium text-slate-700">
                            {session.agentName || '已删除的 Agent'}
                          </span>
                          <span className="rounded-full bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-500">
                            {session.roomName || '已删除的群聊'}
                          </span>
                          <span
                            className={`rounded-full border px-1.5 py-0.5 text-[10px] font-medium leading-none ${meta.className}`}
                          >
                            {meta.label}
                          </span>
                        </div>
                        <p className="mt-1 truncate font-mono text-[10.5px] text-slate-400">
                          {session.sessionId || '（无会话 id · 将带摘要新建）'}
                        </p>
                        <p className="mt-0.5 text-[10px] text-slate-400">
                          最后更新 {formatTime(session.updatedAt)}
                          {session.summaryUpdatedAt ? ` · 摘要于 ${formatTime(session.summaryUpdatedAt)}` : ''}
                        </p>
                      </div>
                      <div className="flex shrink-0 flex-col items-end gap-1.5">
                        <button
                          type="button"
                          onClick={() => void compact(session)}
                          disabled={compactingKey === key}
                          title="让记忆整理员总结最近上下文（仅房间秘书 / 总助支持，10 分钟内最多一次）"
                          className="flex items-center gap-1 rounded-xl border border-violet-200 px-2.5 py-1.5 text-[11.5px] text-violet-600 transition hover:bg-violet-50 disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          {compactingKey === key ? (
                            <Loader2 className="h-3 w-3 animate-spin" />
                          ) : (
                            <Archive className="h-3 w-3" />
                          )}
                          压缩上下文
                        </button>
                        <button
                          type="button"
                          onClick={() => void resetSession(session)}
                          className="rounded-xl border border-slate-200 px-2.5 py-1.5 text-[11.5px] text-slate-500 transition hover:border-rose-200 hover:bg-rose-50 hover:text-rose-500"
                        >
                          新会话
                        </button>
                      </div>
                    </div>

                    {session.summary ? (
                      <button
                        type="button"
                        onClick={() => toggleSummary(session)}
                        title={expanded ? '收起摘要' : '展开完整摘要'}
                        className="mt-2 flex w-full items-start gap-1.5 rounded-xl bg-slate-50 px-2.5 py-2 text-left transition hover:bg-slate-100"
                      >
                        <ChevronDown
                          className={`mt-0.5 h-3 w-3 shrink-0 text-slate-400 transition ${
                            expanded ? 'rotate-180' : ''
                          }`}
                        />
                        <span
                          className={`min-w-0 flex-1 text-[11.5px] leading-relaxed text-slate-600 ${
                            expanded ? 'whitespace-pre-wrap break-words' : 'line-clamp-2'
                          }`}
                        >
                          {expanded ? session.summary : summaryPreview(session.summary)}
                        </span>
                      </button>
                    ) : (
                      <p className="mt-2 rounded-xl border border-dashed border-slate-200 px-2.5 py-2 text-[11px] text-slate-400">
                        {session.summaryAttempts > 0
                          ? `最近一次压缩失败（已尝试 ${session.summaryAttempts} 次），可稍后重试`
                          : '还没有压缩过上下文'}
                      </p>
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
