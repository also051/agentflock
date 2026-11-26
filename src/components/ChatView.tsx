import { useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, UIEvent } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Building2, Check, Clock, Gavel, LayoutDashboard, Loader2, Menu, Settings, Sparkles, Square, Users, X } from 'lucide-react';
import type {
  ApprovalMode,
  Clarification,
  PermissionLevel,
  PermissionRequest,
  PermissionScope,
  Run,
} from '@shared/types';
import { useStore } from '../store';
import { MessageBubble } from './MessageBubble';
import { Composer } from './Composer';
import { ProactiveCard } from './ProactiveCard';

const STEPS = [
  { title: '添加 Agent', desc: '在「成员」中创建 Claude Code、Codex、kscc 等 CLI 成员' },
  { title: '启动 Bridge', desc: '在电脑上运行 npm run bridge，用 Token 接入这台 Hub' },
  { title: '@ 下指令', desc: '在输入框 @ 成员并发送，执行输出会实时回流到群里' },
];

const EXAMPLES = [
  '查看当前目录结构，说明这个项目是做什么的',
  '运行测试并修复失败的用例',
  '把最近的改动整理成一份发布说明',
];

const LEVEL_META: Record<PermissionLevel, { label: string; badge: string }> = {
  read: { label: '只读', badge: 'border-slate-200 bg-slate-100 text-slate-600' },
  workspace: { label: '可改工作区', badge: 'border-indigo-200 bg-indigo-50 text-indigo-600' },
  full: { label: '完全信任', badge: 'border-rose-200 bg-rose-50 text-rose-600' },
};

const APPROVAL_META: Record<ApprovalMode, { label: string; badge: string }> = {
  never: { label: '从不审批', badge: 'border-slate-200 bg-white text-slate-500' },
  risky: { label: '高风险审批', badge: 'border-amber-200 bg-white text-amber-700' },
  always: { label: '每次审批', badge: 'border-amber-300 bg-amber-100 text-amber-800' },
};

/** 命中这些风险时用更醒目的玫红 chip */
const SEVERE_REASONS = new Set(['删除/清空', '数据库破坏', '系统级操作', '强制推送']);

function ApprovalCard({ run }: { run: Run }) {
  const agents = useStore((s) => s.agents);
  const approveRun = useStore((s) => s.approveRun);
  const [busy, setBusy] = useState<'approve' | 'deny' | null>(null);

  const agent = agents.find((item) => item.id === run.agentId);
  const permission = run.permission;
  const levelMeta = LEVEL_META[permission?.level ?? 'workspace'];
  const approvalMeta = APPROVAL_META[permission?.approvalMode ?? 'risky'];
  const riskyReasons = permission?.riskyReasons ?? [];
  const color = agent?.color ?? '#5B8DEF';
  const emoji = agent?.emoji ?? '🤖';

  const decide = async (decision: 'approve' | 'deny'): Promise<void> => {
    if (busy) return;
    setBusy(decision);
    try {
      await approveRun(run.id, decision);
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="animate-fade-in rounded-2xl border border-amber-300 bg-amber-50/70 p-4">
      <div className="flex flex-wrap items-center gap-2">
        <span className="flex shrink-0 items-center gap-1.5 text-[13px] font-semibold text-amber-800">
          🔐 待审批
        </span>
        <div
          title={run.agentName}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-sm"
          style={{ backgroundColor: `${color}1f`, border: `1px solid ${color}55` }}
        >
          {emoji}
        </div>
        <span className="min-w-0 truncate text-[13px] font-medium text-slate-700">{run.agentName}</span>
        <span className={`shrink-0 rounded-full border px-1.5 py-0.5 text-[10px] font-medium ${levelMeta.badge}`}>
          {levelMeta.label}
        </span>
        <span
          className={`shrink-0 rounded-full border px-1.5 py-0.5 text-[10px] font-medium ${approvalMeta.badge}`}
        >
          {approvalMeta.label}
        </span>
      </div>

      <p className="mt-2.5 line-clamp-3 whitespace-pre-wrap break-words text-[13px] leading-relaxed text-slate-700">
        {run.prompt}
      </p>

      {riskyReasons.length > 0 && (
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          <span className="text-[11px] text-slate-500">命中风险</span>
          {riskyReasons.map((reason) => (
            <span
              key={reason}
              className={`rounded-full border px-2 py-0.5 text-[10px] font-medium ${
                SEVERE_REASONS.has(reason)
                  ? 'border-rose-200 bg-rose-50 text-rose-600'
                  : 'border-amber-200 bg-amber-100 text-amber-700'
              }`}
            >
              {reason}
            </span>
          ))}
        </div>
      )}

      {permission?.effectiveCommand && (
        <div className="mt-2.5">
          <p className="mb-1 text-[11px] font-medium text-slate-500">实际执行命令</p>
          <pre className="scrollbar-thin max-h-24 overflow-auto whitespace-pre-wrap break-all rounded-lg border border-amber-200 bg-white/80 px-2.5 py-2 font-mono text-xs leading-relaxed text-slate-700">
            {permission.effectiveCommand}
          </pre>
        </div>
      )}

      <p className="mt-2 text-[11px] text-slate-500">
        超时 {permission?.maxRuntimeMinutes ?? 30} 分钟 · 输出上限 {permission?.maxOutputKb ?? 512} KB
      </p>

      <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
        <button
          type="button"
          onClick={() => void decide('deny')}
          disabled={busy !== null}
          className="flex items-center gap-1.5 rounded-xl border border-rose-300 bg-white px-3 py-1.5 text-xs font-medium text-rose-600 transition hover:bg-rose-50 active:scale-95 disabled:cursor-not-allowed disabled:opacity-60"
        >
          {busy === 'deny' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <X className="h-3.5 w-3.5" />}
          拒绝
        </button>
        <button
          type="button"
          onClick={() => void decide('approve')}
          disabled={busy !== null}
          className="flex items-center gap-1.5 rounded-xl bg-emerald-500 px-3.5 py-1.5 text-xs font-medium text-white shadow-sm transition hover:bg-emerald-600 active:scale-95 disabled:cursor-not-allowed disabled:opacity-60"
        >
          {busy === 'approve' ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <Check className="h-3.5 w-3.5" />
          )}
          允许执行
        </button>
      </div>
    </div>
  );
}

/** 工具输入摘要：命令 / 文件路径 / JSON */
function ToolInputBlock({ request }: { request: PermissionRequest }) {
  const input = request.toolInput ?? {};
  const command = typeof input.command === 'string' ? input.command : null;
  const filePath = typeof input.file_path === 'string' ? input.file_path : null;
  const text =
    command ?? filePath ?? (Object.keys(input).length ? JSON.stringify(input, null, 2) : '');
  if (!text) return null;
  return (
    <div className="mt-2.5">
      <p className="mb-1 text-[11px] font-medium text-slate-500">
        {command ? '执行命令' : filePath ? '文件路径' : '工具参数'}
      </p>
      <pre className="scrollbar-thin max-h-40 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-slate-900 px-2.5 py-2 font-mono text-xs leading-relaxed text-slate-100">
        {command ? <span className="text-emerald-300">$ {command}</span> : text}
      </pre>
    </div>
  );
}

/** 工具级授权卡片：CLI 通过 MCP 权限工具把危险调用推送到聊天 */
function PermissionCard({ request }: { request: PermissionRequest }) {
  const agents = useStore((s) => s.agents);
  const decidePermission = useStore((s) => s.decidePermission);
  const [busy, setBusy] = useState<PermissionScope | 'deny' | null>(null);

  const agent = agents.find((item) => item.id === request.agentId);
  const color = agent?.color ?? '#5B8DEF';
  const emoji = agent?.emoji ?? '🤖';

  const decide = async (decision: 'allow' | 'deny', scope: PermissionScope): Promise<void> => {
    if (busy) return;
    setBusy(decision === 'deny' ? 'deny' : scope);
    try {
      await decidePermission(request.id, decision, scope);
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="animate-fade-in rounded-2xl border-2 border-indigo-300 bg-indigo-50/70 p-4 shadow-sm">
      <div className="flex flex-wrap items-center gap-2">
        <span className="flex shrink-0 items-center gap-1.5 text-[13px] font-semibold text-indigo-800">
          🛡 工具授权
        </span>
        <div
          title={request.agentName}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-sm"
          style={{ backgroundColor: `${color}1f`, border: `1px solid ${color}55` }}
        >
          {emoji}
        </div>
        <span className="min-w-0 truncate text-[13px] font-medium text-slate-700">{request.agentName}</span>
        <span className="shrink-0 rounded-md border border-indigo-200 bg-white px-1.5 py-0.5 font-mono text-[11px] font-semibold text-indigo-600">
          {request.toolName}
        </span>
        {request.riskyReasons.map((reason) => (
          <span
            key={reason}
            className={`shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-medium ${
              SEVERE_REASONS.has(reason)
                ? 'border-rose-300 bg-rose-50 text-rose-600'
                : 'border-amber-300 bg-amber-100 text-amber-700'
            }`}
          >
            {reason}
          </span>
        ))}
      </div>

      <ToolInputBlock request={request} />

      <p className="mt-2.5 text-[12px] leading-relaxed text-slate-600">
        该操作将在你电脑上执行。允许本次 / 本会话允许后，CLI 才会继续。
      </p>

      <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
        <button
          type="button"
          onClick={() => void decide('deny', 'once')}
          disabled={busy !== null}
          className="flex items-center gap-1.5 rounded-xl border border-rose-300 bg-white px-3 py-1.5 text-xs font-medium text-rose-600 transition hover:bg-rose-50 active:scale-95 disabled:cursor-not-allowed disabled:opacity-60"
        >
          {busy === 'deny' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <X className="h-3.5 w-3.5" />}
          拒绝
        </button>
        <button
          type="button"
          onClick={() => void decide('allow', 'session')}
          disabled={busy !== null}
          title="同一 Agent 的同类工具 / 风险，本会话内不再询问"
          className="flex items-center gap-1.5 rounded-xl border border-indigo-400 bg-white px-3 py-1.5 text-xs font-medium text-indigo-600 transition hover:bg-indigo-50 active:scale-95 disabled:cursor-not-allowed disabled:opacity-60"
        >
          {busy === 'session' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Clock className="h-3.5 w-3.5" />}
          本会话允许
        </button>
        <button
          type="button"
          onClick={() => void decide('allow', 'once')}
          disabled={busy !== null}
          className="flex items-center gap-1.5 rounded-xl bg-indigo-600 px-3.5 py-1.5 text-xs font-medium text-white shadow-sm transition hover:bg-indigo-700 active:scale-95 disabled:cursor-not-allowed disabled:opacity-60"
        >
          {busy === 'once' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}
          允许本次
        </button>
      </div>
      <p className="mt-1.5 text-right text-[10px] leading-relaxed text-slate-400">
        「本会话允许」：同一 Agent 的同类工具 / 风险，本会话内不再询问
      </p>
    </div>
  );
}

/** 澄清提问卡片：秘书遇到模糊需求时阻塞等待用户回答 */
function ClarificationCard({ clarification }: { clarification: Clarification }) {
  const agents = useStore((s) => s.agents);
  const answerClarification = useStore((s) => s.answerClarification);
  const [answer, setAnswer] = useState('');
  const [selected, setSelected] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const agent = agents.find((item) => item.id === clarification.agentId);
  const color = agent?.color ?? '#5B8DEF';
  const emoji = agent?.emoji ?? '🤖';
  const canSubmit = answer.trim().length > 0 && !busy;

  // 最多 3 行自适应高度
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 92)}px`;
  }, [answer]);

  const choose = (option: string): void => {
    if (busy) return;
    setSelected(option);
    setAnswer(option);
    requestAnimationFrame(() => textareaRef.current?.focus());
  };

  const submit = async (): Promise<void> => {
    if (!canSubmit) return;
    setBusy(true);
    try {
      await answerClarification(clarification.id, answer.trim());
      setAnswer('');
      setSelected(null);
    } finally {
      setBusy(false);
    }
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      if (event.nativeEvent.isComposing) return;
      event.preventDefault();
      void submit();
    }
  };

  return (
    <div className="animate-fade-in rounded-2xl border-2 border-amber-300 bg-amber-50/70 p-4 shadow-sm">
      <div className="flex flex-wrap items-center gap-2">
        <span className="flex shrink-0 items-center gap-1.5 text-[13px] font-semibold text-amber-800">
          ❓ {clarification.agentName === '总助' ? '总助' : '秘书'}需要确认
        </span>
        <div
          title={clarification.agentName}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-sm"
          style={{ backgroundColor: `${color}1f`, border: `1px solid ${color}55` }}
        >
          {emoji}
        </div>
        <span className="min-w-0 truncate text-[13px] font-medium text-slate-700">
          {clarification.agentName}
        </span>
        <span className="ml-auto shrink-0 text-[10px] text-slate-400">
          {new Date(clarification.createdAt).toLocaleTimeString('zh-CN', {
            hour: '2-digit',
            minute: '2-digit',
          })}
        </span>
      </div>

      <div className="scrollbar-thin md-body mt-2.5 max-h-44 overflow-y-auto break-words text-[14px] leading-relaxed text-slate-800 sm:text-[15px]">
        <ReactMarkdown remarkPlugins={[remarkGfm]}>
          {clarification.question.replace(/\\n/g, '\n').replace(/\\t/g, '\t')}
        </ReactMarkdown>
      </div>

      {clarification.options.length > 0 && (
        <div className="mt-3 flex flex-wrap gap-1.5">
          {clarification.options.map((option) => {
            const active = selected === option;
            return (
              <button
                key={option}
                type="button"
                onClick={() => choose(option)}
                disabled={busy}
                className={`max-w-full truncate rounded-full border px-2.5 py-1 text-xs font-medium transition active:scale-95 disabled:cursor-not-allowed disabled:opacity-60 ${
                  active
                    ? 'border-amber-400 bg-amber-500 text-white shadow-sm'
                    : 'border-amber-300 bg-white text-amber-700 hover:bg-amber-100'
                }`}
              >
                {option}
              </button>
            );
          })}
        </div>
      )}

      <div className="mt-3 flex items-end gap-2">
        <textarea
          ref={textareaRef}
          value={answer}
          onChange={(event) => {
            setAnswer(event.target.value);
            setSelected(null);
          }}
          onKeyDown={onKeyDown}
          rows={1}
          placeholder="输入你的回答…"
          className="scrollbar-thin max-h-[92px] min-h-[40px] flex-1 resize-none rounded-xl border border-amber-200 bg-white px-3 py-2 text-[14px] leading-relaxed text-slate-800 outline-none transition placeholder:text-slate-400 focus:border-amber-400 focus:ring-2 focus:ring-amber-200/60"
        />
        <button
          type="button"
          onClick={() => void submit()}
          disabled={!canSubmit}
          title="Ctrl+Enter 提交"
          className="flex h-10 shrink-0 items-center gap-1.5 rounded-xl bg-amber-500 px-3.5 text-sm font-medium text-white shadow-sm transition hover:bg-amber-600 active:scale-95 disabled:cursor-not-allowed disabled:opacity-40"
        >
          {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />}
          提交回答
        </button>
      </div>
      <p className="mt-1.5 text-right text-[10px] leading-relaxed text-slate-400">
        Ctrl+Enter 提交 · 每次回答一个问题，需要时会继续追问 · 9 分钟内未回复将自动过期
      </p>
    </div>
  );
}

function EmptyState() {
  const setDraft = useStore((s) => s.setDraft);
  const setMembersOpen = useStore((s) => s.setMembersOpen);
  const agents = useStore((s) => s.agents);

  return (
    <div className="animate-fade-in mx-auto mt-[5vh] w-full max-w-2xl px-1">
      <div className="rounded-3xl border border-slate-200 bg-white p-5 shadow-sm sm:p-7">
        <div className="flex items-center gap-3">
          <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl bg-gradient-to-br from-indigo-500 to-violet-500 text-white shadow-lg shadow-indigo-200">
            <Sparkles className="h-6 w-6" />
          </div>
          <div className="min-w-0">
            <h3 className="text-base font-semibold text-slate-800">开始远程指挥</h3>
            <p className="mt-0.5 text-xs text-slate-500">手机或浏览器发出指令，电脑上的 CLI 立即执行</p>
          </div>
        </div>

        <ol className="mt-5 space-y-3">
          {STEPS.map((step, index) => (
            <li key={step.title} className="flex items-start gap-3">
              <span className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-indigo-50 text-[11px] font-semibold text-indigo-500">
                {index + 1}
              </span>
              <div className="min-w-0">
                <p className="text-[13px] font-medium text-slate-700">{step.title}</p>
                <p className="mt-0.5 text-xs leading-relaxed text-slate-400">{step.desc}</p>
              </div>
            </li>
          ))}
        </ol>

        <div className="mt-5 flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setMembersOpen(true)}
            className="flex items-center gap-1.5 rounded-xl bg-gradient-to-r from-indigo-500 to-violet-500 px-3.5 py-2 text-xs font-medium text-white shadow-sm transition hover:brightness-110 active:scale-95"
          >
            <Users className="h-3.5 w-3.5" />
            {agents.length ? '管理成员' : '添加成员'}
          </button>
          <span className="text-[11px] text-slate-400">试试这些指令：</span>
        </div>

        <div className="mt-2.5 flex flex-col gap-2">
          {EXAMPLES.map((text) => (
            <button
              key={text}
              type="button"
              onClick={() => setDraft(text)}
              className="group flex w-full items-center gap-3 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2.5 text-left text-[13px] text-slate-600 transition hover:border-indigo-300 hover:bg-white hover:text-slate-800"
            >
              <span className="min-w-0 flex-1 truncate">{text}</span>
              <span className="shrink-0 text-[11px] text-slate-300 transition group-hover:text-indigo-400">
                填入 →
              </span>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

export function ChatView() {
  const room = useStore((s) => s.room);
  const agents = useStore((s) => s.agents);
  const messages = useStore((s) => s.messages);
  const runs = useStore((s) => s.runs);
  const pendingApprovals = useStore((s) => s.pendingApprovals);
  const permissions = useStore((s) => s.permissions);
  const clarifications = useStore((s) => s.clarifications);
  const connected = useStore((s) => s.connected);
  const setSidebarOpen = useStore((s) => s.setSidebarOpen);
  const setMembersOpen = useStore((s) => s.setMembersOpen);
  const setSettingsOpen = useStore((s) => s.setSettingsOpen);
  const setOverviewOpen = useStore((s) => s.setOverviewOpen);
  const setProposalOpen = useStore((s) => s.setProposalOpen);
  const setProactiveOpen = useStore((s) => s.setProactiveOpen);
  const proactiveItems = useStore((s) => s.proactiveItems);
  const refreshProactiveItems = useStore((s) => s.refreshProactiveItems);
  const stopRun = useStore((s) => s.stopRun);
  const hasMoreMessages = useStore((s) => s.hasMoreMessages);
  const loadingOlder = useStore((s) => s.loadingOlder);
  const loadOlderMessages = useStore((s) => s.loadOlderMessages);

  const scrollRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);

  const onlineAgents = useMemo(() => agents.filter((agent) => agent.online), [agents]);
  // 进行中的任务：执行中 / 排队中 / 待审批
  const activeRuns = useMemo(
    () =>
      runs.filter(
        (run) => run.status === 'running' || run.status === 'queued' || run.status === 'pending_approval',
      ),
    [runs],
  );
  const activeRun = activeRuns[0] ?? null;
  const multiActive = activeRuns.length > 1;
  const pendingActive = activeRun?.status === 'pending_approval';

  const pendingClarifications = useMemo(
    () => clarifications.filter((item) => item.status === 'pending').sort((a, b) => a.createdAt - b.createdAt),
    [clarifications],
  );
  /** 有未回答的澄清提问时，状态条优先提示等待回复 */
  const waitingClarification = pendingClarifications.length > 0;
  const showStatusBar = activeRun !== null || waitingClarification;
  const pulseTone = waitingClarification
    ? 'bg-amber-500'
    : multiActive
      ? 'bg-indigo-500'
      : pendingActive
        ? 'bg-amber-500'
        : 'bg-emerald-500';
  const statusTone = waitingClarification
    ? 'border-amber-200 bg-amber-50/80 text-amber-800'
    : multiActive
      ? 'border-indigo-100 bg-indigo-50/80 text-indigo-700'
      : pendingActive
        ? 'border-amber-200 bg-amber-50/80 text-amber-800'
        : 'border-emerald-100 bg-emerald-50/80 text-emerald-700';

  /** 多个任务：逐个停止 */
  const stopAllRuns = async (): Promise<void> => {
    for (const run of activeRuns) {
      await stopRun(run.id);
    }
  };

  const scheduledNames = activeRuns
    .slice(0, 3)
    .map((run) => run.agentName)
    .join('、');

  const pendingPermissions = useMemo(
    () => permissions.filter((item) => item.status === 'pending').sort((a, b) => a.createdAt - b.createdAt),
    [permissions],
  );

  // 切换房间时重新贴底
  useEffect(() => {
    stickRef.current = true;
  }, [room?.id]);

  // 新消息 / 流式输出时自动贴底（用户上滑查看历史时不打扰）
  useEffect(() => {
    if (!stickRef.current) return;
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages]);

  const handleScroll = (event: UIEvent<HTMLDivElement>): void => {
    const el = event.currentTarget;
    stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
  };

  return (
    <section className="flex min-w-0 flex-1 flex-col bg-slate-50">
      {/* 顶栏 */}
      <header className="flex shrink-0 items-center gap-2 border-b border-slate-200 bg-white px-3 py-2.5 md:gap-3 md:px-6 md:py-3">
        <button
          type="button"
          onClick={() => setSidebarOpen(true)}
          title="打开群聊列表"
          className="-ml-1 rounded-xl p-2 text-slate-500 transition hover:bg-slate-100 hover:text-slate-700 md:hidden"
        >
          <Menu className="h-5 w-5" />
        </button>

        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <h2 className="truncate text-[15px] font-semibold text-slate-800">{room?.title ?? 'Agent 群'}</h2>
            {room?.kind === 'global' && (
              <span className="flex shrink-0 items-center gap-1 rounded-full border border-teal-200 bg-teal-50 px-1.5 py-0.5 text-[10px] font-medium text-teal-700">
                <Building2 className="h-3 w-3" />
                总部
              </span>
            )}
            <span
              className={`flex shrink-0 items-center gap-1 text-[11px] font-medium ${
                connected ? 'text-emerald-600' : 'text-slate-400'
              }`}
              title={connected ? '实时连接正常' : '正在连接…'}
            >
              <span
                className={`h-1.5 w-1.5 rounded-full ${connected ? 'animate-pulse-dot bg-emerald-500' : 'bg-slate-300'}`}
              />
              <span className="hidden sm:inline">{connected ? '已连接' : '连接中'}</span>
            </span>
            {activeRuns.length > 0 && (
              <span
                title={`${activeRuns.length} 个任务进行中`}
                className="flex shrink-0 items-center gap-1 rounded-full border border-indigo-200 bg-indigo-50 px-1.5 py-0.5 text-[10px] font-medium text-indigo-600"
              >
                <span className="animate-pulse-dot h-1 w-1 rounded-full bg-indigo-500" />
                协作中
              </span>
            )}
          </div>
          <p className="mt-0.5 flex items-center gap-1 text-[11px] text-slate-400">
            <Users className="h-3 w-3" />
            {agents.length} 位成员
            <span className="text-slate-300">·</span>
            {onlineAgents.length} 在线
          </p>
        </div>

        {/* 在线成员头像堆叠 */}
        {onlineAgents.length > 0 && (
          <div className="hidden items-center -space-x-2 sm:flex">
            {onlineAgents.slice(0, 4).map((agent) => (
              <div
                key={agent.id}
                title={`${agent.name}${agent.role ? ` · ${agent.role}` : ''} · 在线`}
                className="relative flex h-8 w-8 items-center justify-center rounded-full text-sm ring-2 ring-white"
                style={{ backgroundColor: `${agent.color}1f`, border: `1px solid ${agent.color}55` }}
              >
                {agent.emoji}
                <span className="absolute -bottom-0.5 -right-0.5 h-2 w-2 rounded-full border border-white bg-emerald-500" />
              </div>
            ))}
            {onlineAgents.length > 4 && (
              <div className="flex h-8 w-8 items-center justify-center rounded-full bg-slate-100 text-[10px] font-medium text-slate-500 ring-2 ring-white">
                +{onlineAgents.length - 4}
              </div>
            )}
          </div>
        )}

        <div className="flex items-center gap-1">
          {room?.kind === 'global' && (
            <>
              <button
                type="button"
                onClick={() => setProposalOpen(true)}
                title="行动提案"
                className="rounded-xl p-2 text-slate-400 transition hover:bg-slate-100 hover:text-slate-600"
              >
                <Gavel className="h-4 w-4" />
              </button>
              <button
                type="button"
                onClick={() => setOverviewOpen(true)}
                title="全局总览"
                className="rounded-xl p-2 text-slate-400 transition hover:bg-slate-100 hover:text-slate-600"
              >
                <LayoutDashboard className="h-4 w-4" />
              </button>
            </>
          )}
          <button
            type="button"
            onClick={() => setMembersOpen(true)}
            title="群成员"
            className="rounded-xl p-2 text-slate-400 transition hover:bg-slate-100 hover:text-slate-600 lg:hidden"
          >
            <Users className="h-4 w-4" />
          </button>
          <button
            type="button"
            onClick={() => setSettingsOpen(true)}
            title="连接与设置"
            className="rounded-xl p-2 text-slate-400 transition hover:bg-slate-100 hover:text-slate-600"
          >
            <Settings className="h-4 w-4" />
          </button>
        </div>
      </header>

      {/* 运行状态条 */}
      {showStatusBar && (
        <div
          className={`animate-fade-in flex shrink-0 items-center gap-2 border-b px-4 py-2 text-xs md:px-6 ${statusTone}`}
        >
          <span className="flex shrink-0 items-center gap-1">
            <span
              className={`animate-pulse-dot h-1.5 w-1.5 rounded-full [animation-delay:-0.4s] ${pulseTone}`}
            />
            <span
              className={`animate-pulse-dot h-1.5 w-1.5 rounded-full [animation-delay:-0.2s] ${pulseTone}`}
            />
            <span className={`animate-pulse-dot h-1.5 w-1.5 rounded-full ${pulseTone}`} />
          </span>
          {waitingClarification ? (
            <span className="min-w-0 flex-1 truncate">等待你的回复…</span>
          ) : multiActive ? (
            <span className="min-w-0 flex-1 truncate">
              秘书正在调度 <span className="font-medium">{activeRuns.length}</span> 个任务：
              {scheduledNames}
              {activeRuns.length > 3 ? '…' : ''}
            </span>
          ) : (
            <span className="min-w-0 flex-1 truncate">
              <span className="font-medium">{activeRun?.agentName}</span>
              {activeRun?.status === 'running'
                ? ' 正在执行…'
                : activeRun?.status === 'pending_approval'
                  ? ' 待审批…'
                  : ' 排队中…'}
            </span>
          )}
          {activeRun && (
            <button
              type="button"
              onClick={() => {
                if (multiActive) {
                  void stopAllRuns();
                } else if (activeRun) {
                  void stopRun(activeRun.id);
                }
              }}
              className="flex shrink-0 items-center gap-1 rounded-lg bg-white px-2 py-1 text-[11px] font-medium text-rose-600 shadow-sm transition hover:bg-rose-50 active:scale-95"
            >
              <Square className="h-3 w-3" />
              {multiActive ? '全部停止' : pendingActive ? '取消审批' : '停止'}
            </button>
          )}
        </div>
      )}

      {/* 消息区 */}
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        className="scrollbar-thin flex-1 overflow-y-auto px-3 py-5 md:px-6"
      >
        {messages.length === 0 ? (
          <EmptyState />
        ) : (
          <div className="mx-auto flex w-full max-w-4xl flex-col gap-4">
            {hasMoreMessages && (
              <div className="flex justify-center pb-1">
                <button
                  type="button"
                  disabled={loadingOlder}
                  onClick={() => void loadOlderMessages()}
                  className="rounded-full border border-slate-200 bg-white px-3 py-1.5 text-[11px] font-medium text-slate-500 shadow-sm transition hover:border-indigo-200 hover:text-indigo-600 disabled:opacity-50"
                >
                  {loadingOlder ? '加载中…' : '加载更早消息'}
                </button>
              </div>
            )}
            {messages.map((message) => (
              <MessageBubble key={message.id} message={message} />
            ))}
          </div>
        )}
      </div>

      {/* 待办区：手机合并为一个滚动容器，保证 Composer 始终可见 */}
      <div className="scrollbar-thin max-h-[40dvh] shrink-0 overflow-y-auto">
        {/* 待审批卡片：Composer 上方 */}
        {pendingApprovals.length > 0 && (
          <div className="shrink-0 border-t border-amber-200 bg-amber-50/40 px-3 pb-2 pt-2 md:px-6">
            <div className="scrollbar-thin mx-auto flex w-full max-w-4xl flex-col gap-2">
              {pendingApprovals.map((run) => (
                <ApprovalCard key={run.id} run={run} />
              ))}
            </div>
          </div>
        )}

        {/* 工具授权卡片：CLI 等待用户允许 / 拒绝 */}
        {pendingPermissions.length > 0 && (
          <div className="shrink-0 border-t border-indigo-200 bg-indigo-50/40 px-3 pb-2 pt-2 md:px-6">
            <div className="scrollbar-thin mx-auto flex w-full max-w-4xl flex-col gap-2">
              {pendingPermissions.map((request) => (
                <PermissionCard key={request.id} request={request} />
              ))}
            </div>
          </div>
        )}

        {/* 澄清提问卡片：秘书阻塞等待你的回答 */}
        {pendingClarifications.length > 0 && (
          <div className="shrink-0 border-t border-amber-200 bg-amber-50/40 px-3 pb-2 pt-2 md:px-6">
            <div className="scrollbar-thin mx-auto flex w-full max-w-4xl flex-col gap-2">
              {pendingClarifications.map((clarification) => (
                <ClarificationCard key={clarification.id} clarification={clarification} />
              ))}
            </div>
          </div>
        )}

        {/* 主动提醒卡片：总部显示完整卡片，其他房间只给一行入口 */}
        {proactiveItems.length > 0 && (
          <div className="shrink-0 border-t border-teal-200 bg-teal-50/40 px-3 pb-2 pt-2 md:px-6">
            <div className="mx-auto w-full max-w-4xl">
              <div className="mb-1.5 flex items-center gap-1.5">
                <Sparkles className="h-3 w-3 text-teal-600" />
                <span className="text-[11px] font-medium text-teal-700">
                  总助有 {proactiveItems.length} 条提醒
                </span>
                <button
                  type="button"
                  onClick={() => setProactiveOpen(true)}
                  className="ml-auto text-[11px] font-medium text-teal-600 transition hover:text-teal-700"
                >
                  查看全部
                </button>
              </div>
              {room?.kind === 'global' ? (
                <div className="scrollbar-thin flex flex-col gap-2">
                  {proactiveItems.map((item) => (
                    <ProactiveCard
                      key={item.id}
                      item={item}
                      compact
                      onResolved={() => void refreshProactiveItems()}
                    />
                  ))}
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setProactiveOpen(true)}
                  className="w-full rounded-xl border border-teal-200 bg-white px-3 py-2 text-left text-[11.5px] text-slate-500 transition hover:bg-teal-50/60"
                >
                  总助有 {proactiveItems.length} 条提醒，点击查看（完整卡片只在总部显示）
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      <Composer />
    </section>
  );
}
