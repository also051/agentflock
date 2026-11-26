import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Check,
  Gavel,
  Inbox,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react';
import type { ActionProposal, ProposalType, RiskLevel, TrustGrant } from '@shared/types';
import { api } from '../api';
import { useStore } from '../store';
import { isTopModal, useModalLayer } from './modalStack';

const TYPE_LABEL: Record<ProposalType, string> = {
  post_message: '发消息',
  delegate_to_agent: '直派专家',
  delegate_to_room_secretary: '交给房间秘书',
  create_room: '创建房间',
  create_task: '创建任务',
  schedule_reminder: '定时提醒',
  interrupt_run: '打断运行',
};

const STATUS_LABEL: Record<ActionProposal['status'], string> = {
  pending: '待处理',
  approved: '已批准',
  rejected: '已拒绝',
  expired: '已过期',
  executing: '执行中',
  executed: '已执行',
  failed: '执行失败',
  cancelled: '已取消',
};

const STATUS_CLASS: Record<ActionProposal['status'], string> = {
  pending: 'bg-amber-50 text-amber-600',
  approved: 'bg-emerald-50 text-emerald-600',
  rejected: 'bg-rose-50 text-rose-500',
  expired: 'bg-slate-100 text-slate-500',
  executing: 'bg-indigo-50 text-indigo-600',
  executed: 'bg-emerald-50 text-emerald-600',
  failed: 'bg-rose-50 text-rose-500',
  cancelled: 'bg-slate-100 text-slate-500',
};

const RISK_LABEL: Record<RiskLevel, string> = { low: '低风险', medium: '中风险', high: '高风险' };
const RISK_CLASS: Record<RiskLevel, string> = {
  low: 'border-slate-200 bg-slate-50 text-slate-500',
  medium: 'border-amber-200 bg-amber-50 text-amber-600',
  high: 'border-rose-200 bg-rose-50 text-rose-600',
};

function errorText(err: unknown): string {
  return err instanceof Error && err.message ? err.message : '操作失败';
}

function formatTime(ts: number | null): string {
  if (!ts) return '';
  return new Date(ts).toLocaleString('zh-CN', { hour12: false });
}

function payloadSummary(proposal: ActionProposal): string {
  const p = proposal.payload ?? {};
  for (const key of ['content', 'instruction', 'title', 'summary', 'runId']) {
    if (typeof p[key] === 'string' && p[key]) return p[key] as string;
  }
  try {
    return JSON.stringify(p);
  } catch {
    return '';
  }
}

export function ProposalPanel() {
  const open = useStore((s) => s.proposalOpen);
  const setOpen = useStore((s) => s.setProposalOpen);
  const showToast = useStore((s) => s.showToast);
  const rooms = useStore((s) => s.rooms);
  const agents = useStore((s) => s.agents);
  const reloadRooms = useStore((s) => s.reloadRooms);

  const [tab, setTab] = useState<'pending' | 'all' | 'trust'>('pending');
  const [proposals, setProposals] = useState<ActionProposal[]>([]);
  const [trust, setTrust] = useState<TrustGrant[]>([]);
  const [directory, setDirectory] = useState<Record<string, string>>({});
  const [pendingCount, setPendingCount] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [modified, setModified] = useState<Record<string, string>>({});
  const [trustChecked, setTrustChecked] = useState<Record<string, boolean>>({});
  const seqRef = useRef(0);
  const dialogRef = useRef<HTMLDivElement | null>(null);

  useModalLayer('proposal', open);

  const load = useCallback(async (): Promise<void> => {
    const seq = ++seqRef.current;
    setLoading(true);
    setError(null);
    try {
      const [result, grants] = await Promise.all([
        api.listProposals('all'),
        api.listTrustGrants(),
      ]);
      if (seq !== seqRef.current) return;

      // 提案与信任可能指向其他房间，按房间拉取一次成员名，避免显示 id 片段
      const roomIds = new Set<string>();
      for (const proposal of result.proposals) if (proposal.roomId) roomIds.add(proposal.roomId);
      for (const grant of grants) roomIds.add(grant.roomId);
      const entries: Record<string, string> = {};
      await Promise.all(
        [...roomIds].map(async (roomId) => {
          try {
            const detail = await api.getRoom(roomId);
            for (const agent of detail.agents) entries[agent.id] = agent.name;
          } catch {
            // 房间可能已被删除，回退显示 id
          }
        }),
      );
      if (seq !== seqRef.current) return;

      setProposals(result.proposals);
      setPendingCount(result.pending);
      setTrust(grants);
      setDirectory(entries);
      useStore.setState({ proposalPending: result.pending });
    } catch (err) {
      if (seq !== seqRef.current) return;
      setError(errorText(err));
    } finally {
      if (seq === seqRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) {
      seqRef.current += 1;
      return;
    }
    void load();
    const timer = setInterval(() => void load(), 10_000);
    return () => clearInterval(timer);
  }, [open, load]);

  useEffect(() => {
    if (!open) return;
    dialogRef.current?.focus();
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && isTopModal('proposal')) setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, setOpen]);

  if (!open) return null;

  const roomName = (id: string | null): string =>
    id ? rooms.find((room) => room.id === id)?.title ?? id.slice(0, 8) : '';
  const agentName = (id: string | null): string =>
    id
      ? agents.find((agent) => agent.id === id)?.name ?? directory[id] ?? id.slice(0, 8)
      : '';

  const decide = async (
    proposal: ActionProposal,
    decision: 'approve' | 'reject',
  ): Promise<void> => {
    if (busyId === proposal.id) return;
    let modifiedPayload: Record<string, unknown> | undefined;
    const text = modified[proposal.id]?.trim();
    if (decision === 'approve' && text) {
      try {
        modifiedPayload = JSON.parse(text) as Record<string, unknown>;
      } catch {
        showToast('修改后的 payload 不是合法 JSON');
        return;
      }
    }
    setBusyId(proposal.id);
    try {
      const result = await api.decideProposal(proposal.id, {
        decision,
        modifiedPayload,
        trust: Boolean(trustChecked[proposal.id]),
        reason: decision === 'reject' ? '用户拒绝' : undefined,
      });
      if (decision === 'reject') {
        showToast('已拒绝');
      } else if (result.status === 'executed') {
        showToast('已批准并执行');
      } else if (result.status === 'failed') {
        showToast(`执行失败：${result.error ?? '请稍后重试'}`);
      } else if (result.status === 'pending') {
        showToast(result.error || '修改后风险升高，请重新确认');
      } else if (result.status === 'approved' || result.status === 'executing') {
        showToast('已批准，正在执行');
      } else {
        showToast(`提案状态：${STATUS_LABEL[result.status]}`);
      }
      if (result.type === 'create_room' && result.status === 'executed') {
        await reloadRooms();
      }
      setModified((prev) => ({ ...prev, [proposal.id]: '' }));
      setTrustChecked((prev) => ({ ...prev, [proposal.id]: false }));
      await load();
    } catch (err) {
      showToast(errorText(err));
    } finally {
      setBusyId(null);
    }
  };

  const revoke = async (grant: TrustGrant): Promise<void> => {
    try {
      await api.revokeTrustGrant(grant.id);
      showToast('已撤销信任');
      await load();
    } catch (err) {
      showToast(errorText(err));
    }
  };

  const visible = tab === 'pending' ? proposals.filter((item) => item.status === 'pending') : proposals;
  const canTrust = (proposal: ActionProposal): boolean =>
    proposal.type !== 'interrupt_run' && proposal.risk !== 'high';

  return (
    <div
      className="fixed inset-0 z-[77] flex items-end justify-center bg-slate-900/50 p-0 backdrop-blur-[2px] sm:items-center sm:p-6"
      role="dialog"
      aria-modal="true"
      aria-label="行动提案"
      onClick={() => {
        if (isTopModal('proposal')) setOpen(false);
      }}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="animate-slide-up flex h-[90dvh] w-full max-w-3xl flex-col overflow-hidden rounded-t-2xl bg-slate-50 pb-[env(safe-area-inset-bottom)] shadow-2xl outline-none sm:h-[86vh] sm:rounded-2xl"
        onClick={(event) => event.stopPropagation()}
      >
        <header className="flex shrink-0 items-center gap-3 border-b border-slate-200 bg-white px-4 py-3 sm:px-5">
          <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-gradient-to-br from-amber-500 to-orange-600 text-white shadow-sm">
            <Gavel className="h-4 w-4" />
          </span>
          <div className="min-w-0 flex-1">
            <h2 className="text-[15px] font-semibold text-slate-800">
              行动提案
              {pendingCount > 0 && (
                <span className="ml-2 rounded-full bg-amber-100 px-1.5 py-0.5 text-[10px] font-medium text-amber-700">
                  {pendingCount} 待处理
                </span>
              )}
            </h2>
            <p className="text-[11px] text-slate-500">总助的跨房间写操作都需要您批准</p>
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
          {([
            ['pending', '待处理', Inbox],
            ['all', '全部', Gavel],
            ['trust', '信任中心', ShieldCheck],
          ] as const).map(([key, label, Icon]) => (
            <button
              key={key}
              type="button"
              onClick={() => setTab(key)}
              className={`flex items-center gap-1.5 border-b-2 px-3 py-2.5 text-[12.5px] font-medium transition ${
                tab === key
                  ? 'border-amber-500 text-amber-600'
                  : 'border-transparent text-slate-500 hover:text-slate-700'
              }`}
            >
              <Icon className="h-3.5 w-3.5" />
              {label}
            </button>
          ))}
        </div>

        <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-5">
          {error && (
            <div className="mb-3 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-600">
              {error}
            </div>
          )}

          {tab === 'trust' ? (
            <div className="space-y-2">
              <p className="rounded-xl border border-emerald-100 bg-emerald-50/60 px-3 py-2 text-[11px] leading-relaxed text-emerald-700">
                信任按「房间 + 动作」授权，默认 24 小时；打断与高风险操作永不纳入信任。
              </p>
              {!trust.length && (
                <div className="rounded-2xl border border-dashed border-slate-200 bg-white px-4 py-10 text-center text-[12px] text-slate-400">
                  还没有信任授权
                </div>
              )}
              {trust.map((grant) => (
                <div key={grant.id} className="flex items-center gap-3 rounded-2xl border border-slate-200 bg-white p-3">
                  <ShieldCheck className="h-4 w-4 shrink-0 text-emerald-500" />
                  <div className="min-w-0 flex-1">
                    <div className="text-[12.5px] font-medium text-slate-700">
                      {roomName(grant.roomId)} · {TYPE_LABEL[grant.actionType]}
                      {grant.agentId ? ` · ${agentName(grant.agentId)}` : ''}
                    </div>
                    <div className="mt-0.5 text-[10.5px] text-slate-400">
                      有效至 {formatTime(grant.expiresAt)}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => void revoke(grant)}
                    className="flex shrink-0 items-center gap-1 rounded-lg border border-rose-200 px-2 py-1 text-[11px] text-rose-500 hover:bg-rose-50"
                  >
                    <Trash2 className="h-3 w-3" />
                    撤销
                  </button>
                </div>
              ))}
            </div>
          ) : (
            <div className="space-y-2">
              {loading && !visible.length && (
                <div className="flex items-center justify-center py-12 text-slate-400">
                  <Loader2 className="h-6 w-6 animate-spin" />
                </div>
              )}
              {!loading && !visible.length && (
                <div className="rounded-2xl border border-dashed border-slate-200 bg-white px-4 py-10 text-center text-[12px] text-slate-400">
                  {tab === 'pending' ? '没有待处理的提案' : '还没有提案'}
                </div>
              )}
              {visible.map((proposal) => (
                <div key={proposal.id} className="rounded-2xl border border-slate-200 bg-white p-3">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="rounded-full border border-amber-200 bg-amber-50 px-1.5 py-0.5 text-[10px] font-medium text-amber-700">
                      {TYPE_LABEL[proposal.type]}
                    </span>
                    <span className={`rounded-full px-1.5 py-0.5 text-[10px] font-medium ${STATUS_CLASS[proposal.status]}`}>
                      {STATUS_LABEL[proposal.status]}
                    </span>
                    <span className={`rounded-full border px-1.5 py-0.5 text-[10px] font-medium ${RISK_CLASS[proposal.risk]}`}>
                      {RISK_LABEL[proposal.risk]}
                    </span>
                    {proposal.roomId && (
                      <span className="text-[11px] text-slate-500">→ {roomName(proposal.roomId)}</span>
                    )}
                    {proposal.agentId && (
                      <span className="text-[11px] text-slate-500">· {agentName(proposal.agentId)}</span>
                    )}
                    <span className="ml-auto text-[10px] text-slate-400">{formatTime(proposal.createdAt)}</span>
                  </div>

                  {proposal.rationale && (
                    <p className="mt-2 whitespace-pre-wrap break-words text-[13px] leading-relaxed text-slate-700">
                      {proposal.rationale}
                    </p>
                  )}
                  <pre className="scrollbar-thin mt-2 max-h-28 overflow-auto whitespace-pre-wrap break-all rounded-xl bg-slate-50 px-2.5 py-2 text-[11px] leading-relaxed text-slate-600">
                    {payloadSummary(proposal)}
                  </pre>

                  {proposal.status === 'pending' && (
                    <>
                      <details className="mt-2">
                        <summary className="cursor-pointer text-[11px] text-slate-400 hover:text-slate-600">
                          修改 payload（可选）
                        </summary>
                        <textarea
                          value={modified[proposal.id] ?? ''}
                          onChange={(event) =>
                            setModified((prev) => ({ ...prev, [proposal.id]: event.target.value }))
                          }
                          rows={3}
                          placeholder={JSON.stringify(proposal.payload, null, 2)}
                          className="scrollbar-thin mt-1 w-full resize-none rounded-xl border border-slate-200 bg-white px-2.5 py-2 font-mono text-[11px] text-slate-700 outline-none focus:border-amber-300"
                        />
                      </details>
                      <div className="mt-2 flex flex-wrap items-center gap-2">
                        {canTrust(proposal) && (
                          <label className="flex items-center gap-1.5 text-[11px] text-slate-500">
                            <input
                              type="checkbox"
                              checked={Boolean(trustChecked[proposal.id])}
                              onChange={(event) =>
                                setTrustChecked((prev) => ({ ...prev, [proposal.id]: event.target.checked }))
                              }
                              className="h-3.5 w-3.5 accent-emerald-500"
                            />
                            24 小时内信任此房间 + 动作
                          </label>
                        )}
                        <div className="ml-auto flex gap-1.5">
                          <button
                            type="button"
                            onClick={() => void decide(proposal, 'reject')}
                            disabled={busyId === proposal.id}
                            className="flex items-center gap-1 rounded-xl border border-rose-200 px-2.5 py-1.5 text-[11.5px] text-rose-500 hover:bg-rose-50 disabled:opacity-50"
                          >
                            <X className="h-3 w-3" />
                            拒绝
                          </button>
                          <button
                            type="button"
                            onClick={() => void decide(proposal, 'approve')}
                            disabled={busyId === proposal.id}
                            className="flex items-center gap-1 rounded-xl bg-emerald-500 px-2.5 py-1.5 text-[11.5px] font-medium text-white hover:bg-emerald-600 disabled:opacity-50"
                          >
                            {busyId === proposal.id ? (
                              <Loader2 className="h-3 w-3 animate-spin" />
                            ) : (
                              <Check className="h-3 w-3" />
                            )}
                            批准
                          </button>
                        </div>
                      </div>
                    </>
                  )}
                  {proposal.error && (
                    <p className="mt-1.5 text-[10.5px] text-rose-500">{proposal.error}</p>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
