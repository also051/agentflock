/**
 * 运行统计面板（z-[77]）
 *
 * - 时间范围：7 天 / 30 天 / 全部
 * - 概览指标、每日趋势、房间 Top、Agent Top、失败原因
 * - 历史周报 / 月报，可手动生成
 *
 * 统计全部来自现有 messages / runs 表（排除 maintenance 与 system），不加埋点。
 * 加载使用序号守卫，避免快速切换范围时旧响应覆盖新数据。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { BarChart3, FileText, Loader2, RefreshCw, X } from 'lucide-react';
import type {
  AgentStats,
  FailureStats,
  Report,
  RoomStats,
  StatsOverview,
  StatsRange,
  TimeseriesPoint,
} from '@shared/types';
import { api } from '../api';
import { useStore } from '../store';
import { isTopModal, useModalLayer } from './modalStack';

const RANGE_LABEL: Record<StatsRange, string> = {
  '7d': '7 天',
  '30d': '30 天',
  all: '全部',
};

const RANGES: StatsRange[] = ['7d', '30d', 'all'];

function formatDuration(ms: number | null): string {
  if (ms === null) return '—';
  if (ms < 1000) return `${ms}ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m${Math.round(seconds % 60)}s`;
}

function formatRate(rate: number | null): string {
  return rate === null ? '—' : `${(rate * 100).toFixed(1)}%`;
}

function formatNumber(value: number): string {
  return value.toLocaleString('zh-CN');
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function TrendChart({ points }: { points: TimeseriesPoint[] }) {
  const max = Math.max(1, ...points.map((point) => point.userMessages + point.agentMessages + point.runs));
  return (
    <svg
      viewBox={`0 0 ${Math.max(1, points.length) * 12} 60`}
      className="h-24 w-full"
      role="img"
      aria-label="每日趋势"
    >
      {points.map((point, index) => {
        const total = point.userMessages + point.agentMessages + point.runs;
        const height = (total / max) * 56;
        return (
          <rect
            key={point.date}
            x={index * 12 + 2}
            y={60 - height}
            width={8}
            height={Math.max(1, height)}
            rx={1.5}
            className="fill-violet-400"
          >
            <title>{`${point.date}：消息 ${point.userMessages + point.agentMessages}，运行 ${point.runs}，失败 ${point.failed}`}</title>
          </rect>
        );
      })}
    </svg>
  );
}

function MetricCard({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="rounded-xl border border-slate-200 bg-white px-3 py-2.5">
      <p className="text-[10.5px] text-slate-500">{label}</p>
      <p className="mt-0.5 text-[17px] font-semibold text-slate-800">{value}</p>
      {hint && <p className="mt-0.5 text-[10px] text-slate-400">{hint}</p>}
    </div>
  );
}

function BarRow({
  label,
  sub,
  value,
  max,
  tone = 'violet',
}: {
  label: string;
  sub?: string;
  value: number;
  max: number;
  tone?: 'violet' | 'emerald' | 'rose';
}) {
  const width = max > 0 ? Math.max(2, Math.round((value / max) * 100)) : 0;
  const color = tone === 'emerald' ? 'bg-emerald-400' : tone === 'rose' ? 'bg-rose-400' : 'bg-violet-400';
  return (
    <div className="flex items-center gap-2 py-1">
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline justify-between gap-2">
          <span className="truncate text-[11.5px] text-slate-700">{label}</span>
          <span className="shrink-0 text-[10.5px] tabular-nums text-slate-500">{value}</span>
        </div>
        {sub && <p className="truncate text-[10px] text-slate-400">{sub}</p>}
        <div className="mt-1 h-1 overflow-hidden rounded-full bg-slate-100">
          <div className={`h-full rounded-full ${color}`} style={{ width: `${width}%` }} />
        </div>
      </div>
    </div>
  );
}

export function StatsPanel() {
  const open = useStore((s) => s.statsOpen);
  const setOpen = useStore((s) => s.setStatsOpen);
  const showToast = useStore((s) => s.showToast);

  const [range, setRange] = useState<StatsRange>('7d');
  const [overview, setOverview] = useState<StatsOverview | null>(null);
  const [rooms, setRooms] = useState<RoomStats[]>([]);
  const [agents, setAgents] = useState<AgentStats[]>([]);
  const [failures, setFailures] = useState<FailureStats[]>([]);
  const [points, setPoints] = useState<TimeseriesPoint[]>([]);
  const [reports, setReports] = useState<Report[]>([]);
  const [loading, setLoading] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const seqRef = useRef(0);

  useModalLayer('stats', open);

  const load = useCallback(async (): Promise<void> => {
    const seq = ++seqRef.current;
    setLoading(true);
    setError(null);
    try {
      const results = await Promise.allSettled([
        api.getStatsOverview(range),
        api.getRoomStats(range),
        api.getAgentStats(range),
        api.getFailureStats(range),
        api.getTimeseries(range),
        api.listReports('all', 12),
      ]);
      if (seq !== seqRef.current) return;
      const [overviewResult, roomResult, agentResult, failureResult, pointResult, reportResult] = results;
      if (overviewResult.status === 'fulfilled') setOverview(overviewResult.value);
      if (roomResult.status === 'fulfilled') setRooms(roomResult.value);
      if (agentResult.status === 'fulfilled') setAgents(agentResult.value);
      if (failureResult.status === 'fulfilled') setFailures(failureResult.value);
      if (pointResult.status === 'fulfilled') setPoints(pointResult.value);
      if (reportResult.status === 'fulfilled') setReports(reportResult.value.reports);
      const failed = results.find((result) => result.status === 'rejected');
      if (failed && failed.status === 'rejected') setError(errorText(failed.reason));
    } catch (err) {
      if (seq === seqRef.current) setError(errorText(err));
    } finally {
      if (seq === seqRef.current) setLoading(false);
    }
  }, [range]);

  useEffect(() => {
    if (!open) {
      seqRef.current += 1;
      setOverview(null);
      setRooms([]);
      setAgents([]);
      setFailures([]);
      setPoints([]);
      setReports([]);
      setError(null);
      setLoading(false);
      return;
    }
    void load();
  }, [open, load]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && isTopModal('stats')) setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, setOpen]);

  const generate = async (kind: Report['kind']): Promise<void> => {
    if (generating) return;
    setGenerating(true);
    try {
      const result = await api.generateReport(kind);
      showToast(result.report ? `${kind === 'weekly' ? '周报' : '月报'}已生成` : '生成失败');
      await load();
    } catch (err) {
      showToast(errorText(err));
    } finally {
      setGenerating(false);
    }
  };

  if (!open) return null;

  const roomMax = Math.max(0, ...rooms.map((room) => room.userMessages + room.agentMessages));
  const agentMax = Math.max(0, ...agents.map((agent) => agent.runs));
  const failureMax = Math.max(0, ...failures.map((failure) => failure.count));

  return (
    <div
      className="fixed inset-0 z-[77] flex items-end justify-center bg-slate-900/50 p-0 backdrop-blur-[2px] sm:items-center sm:p-6"
      role="dialog"
      aria-modal="true"
      aria-label="运行统计"
      onClick={() => {
        if (isTopModal('stats')) setOpen(false);
      }}
    >
      <div
        className="animate-slide-up flex h-[92dvh] w-full max-w-4xl flex-col overflow-hidden rounded-t-2xl bg-slate-50 pb-[env(safe-area-inset-bottom)] shadow-2xl sm:h-[88vh] sm:rounded-2xl"
        onClick={(event) => event.stopPropagation()}
      >
        <header className="flex shrink-0 items-center gap-3 border-b border-slate-200 bg-white px-4 py-3 sm:px-5">
          <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-gradient-to-br from-violet-500 to-fuchsia-600 text-white shadow-sm">
            <BarChart3 className="h-4 w-4" />
          </span>
          <div className="min-w-0 flex-1">
            <h2 className="text-[15px] font-semibold text-slate-800">运行统计</h2>
            <p className="text-[11px] text-slate-500">消息量 · 成功率 · 平均耗时 · 定期报告</p>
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
          {RANGES.map((value) => (
            <button
              key={value}
              type="button"
              onClick={() => setRange(value)}
              className={`border-b-2 px-3 py-2.5 text-[12.5px] font-medium transition ${
                range === value
                  ? 'border-violet-500 text-violet-600'
                  : 'border-transparent text-slate-500 hover:text-slate-700'
              }`}
            >
              {RANGE_LABEL[value]}
            </button>
          ))}
          <span className="ml-auto text-[10.5px] text-slate-400">排除维护运行与系统消息</span>
        </div>

        <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-5">
          {error && (
            <div className="mb-3 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-[11.5px] text-rose-700">
              {error}
            </div>
          )}

          {loading && !overview ? (
            <div className="flex h-40 items-center justify-center gap-2 text-[12px] text-slate-400">
              <Loader2 className="h-4 w-4 animate-spin" />
              正在统计…
            </div>
          ) : (
            <div className="space-y-4">
              {overview && (
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                  <MetricCard
                    label="消息"
                    value={formatNumber(overview.userMessages + overview.agentMessages)}
                    hint={`用户 ${formatNumber(overview.userMessages)} · Agent ${formatNumber(overview.agentMessages)}`}
                  />
                  <MetricCard label="运行" value={formatNumber(overview.runs)} hint={`成功 ${overview.succeeded} · 失败 ${overview.failed}`} />
                  <MetricCard label="成功率" value={formatRate(overview.successRate)} />
                  <MetricCard label="平均耗时" value={formatDuration(overview.avgDurationMs)} />
                </div>
              )}

              {points.length > 0 && (
                <section className="rounded-2xl border border-slate-200 bg-white p-4">
                  <h3 className="text-xs font-semibold text-slate-600">每日趋势</h3>
                  <p className="mt-0.5 text-[10.5px] text-slate-400">柱高 = 消息 + 运行</p>
                  <div className="mt-2">
                    <TrendChart points={points} />
                  </div>
                </section>
              )}

              <div className="grid gap-4 lg:grid-cols-2">
                <section className="rounded-2xl border border-slate-200 bg-white p-4">
                  <h3 className="text-xs font-semibold text-slate-600">房间 Top</h3>
                  {rooms.length === 0 ? (
                    <p className="mt-2 text-[11.5px] text-slate-400">暂无数据</p>
                  ) : (
                    <div className="mt-1">
                      {rooms.slice(0, 8).map((room) => (
                        <BarRow
                          key={room.roomId}
                          label={room.roomTitle || room.roomId}
                          sub={`运行 ${room.runs} · 成功率 ${formatRate(room.successRate)}`}
                          value={room.userMessages + room.agentMessages}
                          max={roomMax}
                        />
                      ))}
                    </div>
                  )}
                </section>

                <section className="rounded-2xl border border-slate-200 bg-white p-4">
                  <h3 className="text-xs font-semibold text-slate-600">Agent Top</h3>
                  {agents.length === 0 ? (
                    <p className="mt-2 text-[11.5px] text-slate-400">暂无数据</p>
                  ) : (
                    <div className="mt-1">
                      {agents.slice(0, 8).map((agent) => (
                        <BarRow
                          key={`${agent.agentId}:${agent.roomId}`}
                          label={agent.agentName || agent.agentId}
                          sub={`${agent.roomTitle} · 成功率 ${formatRate(agent.successRate)} · 均时 ${formatDuration(agent.avgDurationMs)}`}
                          value={agent.runs}
                          max={agentMax}
                          tone="emerald"
                        />
                      ))}
                    </div>
                  )}
                </section>
              </div>

              {failures.length > 0 && (
                <section className="rounded-2xl border border-rose-200 bg-rose-50/40 p-4">
                  <h3 className="text-xs font-semibold text-rose-700">失败原因 Top</h3>
                  <div className="mt-1">
                    {failures.map((failure) => (
                      <BarRow
                        key={failure.reason}
                        label={failure.reason}
                        value={failure.count}
                        max={failureMax}
                        tone="rose"
                      />
                    ))}
                  </div>
                </section>
              )}

              <section className="rounded-2xl border border-slate-200 bg-white p-4">
                <div className="flex items-center gap-2">
                  <h3 className="flex-1 text-xs font-semibold text-slate-600">历史报告</h3>
                  <button
                    type="button"
                    disabled={generating}
                    onClick={() => void generate('weekly')}
                    className="rounded-lg border border-violet-200 bg-white px-2.5 py-1.5 text-[11px] font-medium text-violet-600 transition hover:bg-violet-50 disabled:opacity-50"
                  >
                    生成周报
                  </button>
                  <button
                    type="button"
                    disabled={generating}
                    onClick={() => void generate('monthly')}
                    className="rounded-lg border border-violet-200 bg-white px-2.5 py-1.5 text-[11px] font-medium text-violet-600 transition hover:bg-violet-50 disabled:opacity-50"
                  >
                    生成月报
                  </button>
                </div>
                {reports.length === 0 ? (
                  <p className="mt-2 text-[11.5px] text-slate-400">还没有生成过报告</p>
                ) : (
                  <ul className="mt-2 space-y-1.5">
                    {reports.map((report) => (
                      <li
                        key={report.id}
                        className="flex items-center gap-2 rounded-xl border border-slate-100 bg-slate-50/60 px-3 py-2"
                      >
                        <FileText className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                        <span className="shrink-0 rounded-full bg-violet-100 px-1.5 py-0.5 text-[10px] font-medium text-violet-700">
                          {report.kind === 'weekly' ? '周报' : '月报'}
                        </span>
                        <span className="min-w-0 flex-1 truncate text-[11.5px] text-slate-600">
                          {new Date(report.periodStart).toLocaleDateString('zh-CN')} ~{' '}
                          {new Date(report.periodEnd - 1).toLocaleDateString('zh-CN')}
                        </span>
                        {report.messageId && (
                          <span className="shrink-0 text-[10px] text-emerald-600">已投递</span>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
