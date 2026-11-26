import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Copy, Quote, Square, X } from 'lucide-react';
import { memo, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import type { ReactNode } from 'react';
import type { Attachment, Message, PermissionLevel, QuoteRef, RunStatus } from '@shared/types';
import { useStore } from '../store';

const STATUS_META: Record<RunStatus, { label: string; className: string; dot: string }> = {
  queued: { label: '排队中', className: 'bg-amber-50 text-amber-600', dot: 'bg-amber-500' },
  running: { label: '执行中', className: 'bg-indigo-50 text-indigo-600', dot: 'bg-indigo-500' },
  pending_approval: { label: '待审批', className: 'bg-amber-50 text-amber-600', dot: 'bg-amber-500' },
  done: { label: '已完成', className: 'bg-emerald-50 text-emerald-600', dot: 'bg-emerald-500' },
  failed: { label: '失败', className: 'bg-rose-50 text-rose-600', dot: 'bg-rose-500' },
  stopped: { label: '已停止', className: 'bg-slate-100 text-slate-500', dot: 'bg-slate-400' },
  interrupted: { label: '已打断', className: 'bg-orange-50 text-orange-600', dot: 'bg-orange-500' },
};

const LEVEL_META: Record<PermissionLevel, { label: string; className: string }> = {
  read: { label: '只读', className: 'border-slate-200 bg-slate-100 text-slate-600' },
  workspace: { label: '可改工作区', className: 'border-indigo-200 bg-indigo-50 text-indigo-600' },
  full: { label: '完全信任', className: 'border-rose-200 bg-rose-50 text-rose-600' },
};

const RUN_STATUSES: RunStatus[] = [
  'queued',
  'running',
  'pending_approval',
  'done',
  'failed',
  'stopped',
  'interrupted',
];

function isRunStatus(value: unknown): value is RunStatus {
  return typeof value === 'string' && (RUN_STATUSES as string[]).includes(value);
}

function isPermissionLevel(value: unknown): value is PermissionLevel {
  return value === 'read' || value === 'workspace' || value === 'full';
}

function formatClock(ts: number): string {
  return new Date(ts).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
}

function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 KB';
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** 消息内图片网格：1 张自适应，2~4 张两列 */
function AttachmentGrid({
  attachments,
  onOpen,
}: {
  attachments: Attachment[];
  onOpen: (attachment: Attachment) => void;
}) {
  if (!attachments.length) return null;

  if (attachments.length === 1) {
    const attachment = attachments[0];
    return (
      <button
        type="button"
        onClick={() => onOpen(attachment)}
        title={attachment.name}
        className="block max-w-full overflow-hidden rounded-xl bg-slate-900/5 transition active:scale-[0.99]"
      >
        <img
          src={attachment.url}
          alt={attachment.name}
          loading="lazy"
          draggable={false}
          className="block max-h-[280px] max-w-[360px] object-cover"
        />
      </button>
    );
  }

  return (
    <div className="grid w-full max-w-[360px] grid-cols-2 gap-1.5">
      {attachments.map((attachment) => (
        <button
          key={attachment.id}
          type="button"
          onClick={() => onOpen(attachment)}
          title={attachment.name}
          className="block aspect-square overflow-hidden rounded-xl bg-slate-900/5 transition active:scale-[0.99]"
        >
          <img
            src={attachment.url}
            alt={attachment.name}
            loading="lazy"
            draggable={false}
            className="h-full w-full object-cover"
          />
        </button>
      ))}
    </div>
  );
}

/** 灯箱：点击遮罩 / 关闭按钮 / Esc 关闭；挂到 body 避免被消息动画的 transform 影响 */
function Lightbox({ attachment, onClose }: { attachment: Attachment; onClose: () => void }) {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  return createPortal(
    <div
      className="fixed inset-0 z-[80] flex flex-col items-center justify-center bg-slate-950/80 p-4 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-label={attachment.name}
      onClick={onClose}
    >
      <button
        type="button"
        onClick={onClose}
        title="关闭"
        className="absolute right-4 top-4 flex h-9 w-9 items-center justify-center rounded-full bg-white/10 text-white transition hover:bg-white/20 active:scale-95"
      >
        <X className="h-5 w-5" />
      </button>

      <img
        src={attachment.url}
        alt={attachment.name}
        loading="lazy"
        draggable={false}
        onClick={(event) => event.stopPropagation()}
        className="max-h-[85vh] max-w-[90vw] rounded-xl object-contain shadow-2xl"
      />

      <div
        className="mt-3 flex max-w-[90vw] flex-wrap items-center justify-center gap-x-3 gap-y-1 text-xs text-slate-300"
        onClick={(event) => event.stopPropagation()}
      >
        <span className="max-w-[60vw] truncate">{attachment.name}</span>
        <span className="text-slate-500">{formatSize(attachment.size)}</span>
        <a
          href={attachment.url}
          target="_blank"
          rel="noreferrer"
          className="text-indigo-300 underline decoration-indigo-400/40 underline-offset-2 transition hover:text-indigo-200"
        >
          在新标签页打开
        </a>
      </div>
    </div>,
    document.body,
  );
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // 继续尝试降级方案
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

function QuoteBlock({ quote, tone }: { quote: QuoteRef; tone: 'light' | 'dark' }) {
  return (
    <div
      className={`mb-2 rounded-lg border-l-[3px] px-2.5 py-1.5 text-[12px] leading-relaxed ${
        tone === 'dark'
          ? 'border-white/60 bg-white/15 text-white/85'
          : 'border-slate-300 bg-slate-50 text-slate-500'
      }`}
    >
      <span className="font-medium">引用 {quote.senderName}：</span>
      <span className="line-clamp-2">{quote.excerpt}</span>
    </div>
  );
}

function ActionButton({
  title,
  onClick,
  danger,
  children,
}: {
  title: string;
  onClick: () => void;
  danger?: boolean;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      title={title}
      onClick={onClick}
      className={`flex h-7 w-7 items-center justify-center rounded-full transition ${
        danger
          ? 'text-rose-500 hover:bg-rose-50 hover:text-rose-600'
          : 'text-slate-400 hover:bg-slate-100 hover:text-slate-700'
      }`}
    >
      {children}
    </button>
  );
}

function StatusBadge({ status, title }: { status: RunStatus; title?: string }) {
  const meta = STATUS_META[status];
  const pulsing = status === 'running' || status === 'queued' || status === 'pending_approval';
  return (
    <span
      title={title}
      className={`inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px] font-medium ${meta.className}`}
    >
      {pulsing && <span className={`animate-pulse-dot h-1 w-1 rounded-full ${meta.dot}`} />}
      {meta.label}
    </span>
  );
}

export const MessageBubble = memo(function MessageBubble({ message }: { message: Message }) {
  const agent = useStore((s) =>
    message.senderId ? s.agents.find((item) => item.id === message.senderId) ?? null : null,
  );
  const run = useStore((s) =>
    message.runId ? s.runs.find((item) => item.id === message.runId) ?? null : null,
  );
  const pendingPermission = useStore((s) =>
    message.runId
      ? s.permissions.find((item) => item.runId === message.runId && item.status === 'pending') ?? null
      : null,
  );
  const awaitingPermission = useStore((s) => {
    const requestId = typeof message.meta?.requestId === 'string' ? message.meta.requestId : null;
    if (message.meta?.action !== 'permission' || !requestId) return false;
    return s.permissions.some((item) => item.id === requestId && item.status === 'pending');
  });
  const setQuote = useStore((s) => s.setQuote);
  const showToast = useStore((s) => s.showToast);
  const stopRun = useStore((s) => s.stopRun);
  const [preview, setPreview] = useState<Attachment | null>(null);
  const lightbox = preview ? <Lightbox attachment={preview} onClose={() => setPreview(null)} /> : null;

  const quoteAction = (): void => {
    setQuote({
      messageId: message.id,
      senderName: message.senderName,
      excerpt: message.content.slice(0, 100) || (message.attachments.length ? '（图片）' : '（空消息）'),
    });
    showToast('已引用，继续输入你的指令');
  };

  const copyAction = async (): Promise<void> => {
    const ok = await copyText(message.content);
    showToast(ok ? '已复制到剪贴板' : '复制失败，请手动选择文本');
  };

  // 系统消息：居中小胶囊
  if (message.kind === 'system' || message.senderType === 'system') {
    // 服务端文案已自带 emoji（🛠 已委派 / 🤖 已创建 等）时不再补默认图钉
    const contentHasEmoji = /^\p{Extended_Pictographic}/u.test(message.content);
    const emoji =
      typeof message.meta?.emoji === 'string' ? message.meta.emoji : contentHasEmoji ? '' : '📌';
    return (
      <>
        <div className="flex flex-col items-center gap-1.5">
          {message.attachments.length > 0 && (
            <AttachmentGrid attachments={message.attachments} onOpen={setPreview} />
          )}
          <div
            className={`flex max-w-[85%] items-center gap-1.5 rounded-full px-3 py-1 text-center text-[11px] leading-relaxed ${
              awaitingPermission
                ? 'border border-amber-300 bg-amber-50 text-amber-700'
                : 'bg-slate-200/70 text-slate-500'
            }`}
          >
            {emoji && <span>{emoji}</span>}
            <span>{message.content}</span>
            {awaitingPermission && (
              <span className="flex shrink-0 items-center gap-1 rounded-full bg-white px-1.5 py-0.5 text-[10px] font-medium text-amber-700">
                <span className="animate-pulse-dot h-1 w-1 rounded-full bg-amber-500" />
                待授权
              </span>
            )}
          </div>
        </div>
        {lightbox}
      </>
    );
  }

  // 用户消息：右对齐
  if (message.senderType === 'user') {
    return (
      <>
        <div className="group animate-fade-in flex justify-end">
          <div className="relative min-w-0 max-w-[85%] sm:max-w-[78%]">
            <div className="rounded-2xl rounded-br-md bg-emerald-500 px-3.5 py-2.5 text-[15px] leading-relaxed text-white shadow-sm shadow-emerald-100">
              {message.quote && <QuoteBlock quote={message.quote} tone="dark" />}
              {message.attachments.length > 0 && (
                <div className={message.content ? 'mb-2' : ''}>
                  <AttachmentGrid attachments={message.attachments} onOpen={setPreview} />
                </div>
              )}
              {message.content && (
                <p className="whitespace-pre-wrap break-words">{message.content}</p>
              )}
            </div>
            <div className="mt-1 flex items-center justify-end gap-1 opacity-100 transition md:opacity-0 md:group-hover:opacity-100 md:group-focus-within:opacity-100">
              <ActionButton title="引用" onClick={quoteAction}>
                <Quote className="h-3.5 w-3.5" />
              </ActionButton>
              <ActionButton title="复制" onClick={() => void copyAction()}>
                <Copy className="h-3.5 w-3.5" />
              </ActionButton>
            </div>
          </div>
        </div>
        {lightbox}
      </>
    );
  }

  // Agent 消息：左对齐卡片
  const metaAgent =
    message.meta && typeof message.meta.agent === 'object' && message.meta.agent !== null
      ? (message.meta.agent as Record<string, unknown>)
      : null;

  const emoji = agent?.emoji ?? (typeof metaAgent?.emoji === 'string' ? metaAgent.emoji : '🤖');
  const color = agent?.color ?? (typeof metaAgent?.color === 'string' ? metaAgent.color : '#5B8DEF');
  const role = agent?.role ?? (typeof metaAgent?.role === 'string' ? metaAgent.role : '');

  const status: RunStatus | null =
    run?.status ?? (isRunStatus(message.meta?.status) ? message.meta.status : null);
  const stopTarget =
    run && (run.status === 'running' || run.status === 'queued' || run.status === 'pending_approval')
      ? run
      : null;
  const streaming = status === 'running';

  const metaPermission =
    message.meta && typeof message.meta.permission === 'object' && message.meta.permission !== null
      ? (message.meta.permission as Record<string, unknown>)
      : null;
  const permissionLevel = isPermissionLevel(metaPermission?.level) ? metaPermission.level : null;
  const statusTitle =
    status === 'pending_approval' && run?.permission?.riskyReasons.length
      ? `风险：${run.permission.riskyReasons.join('、')}`
      : status === 'failed' && run?.error
        ? run.error
        : undefined;

  return (
    <div className="group animate-fade-in flex gap-2.5">
      <div
        className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-base shadow-sm"
        style={{ backgroundColor: `${color}1f`, border: `1px solid ${color}55` }}
      >
        {emoji}
      </div>

      <div className="min-w-0 flex-1">
        <div className="mb-1 flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="text-[13px] font-semibold text-slate-700">{message.senderName}</span>
          {message.meta?.clarification === true && (
            <span
              title="秘书正在等待你的回答"
              className="shrink-0 rounded-full border border-amber-300 bg-amber-50 px-1.5 py-0.5 text-[10px] font-medium text-amber-700"
            >
              需要确认
            </span>
          )}
          {message.meta?.delegated === true && (
            <span
              title="由秘书委派"
              className="shrink-0 rounded-full border border-amber-200 bg-amber-50 px-1.5 py-0.5 text-[10px] font-medium text-amber-600"
            >
              子任务
            </span>
          )}
          {role && (
            <span className="rounded-full bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-500">{role}</span>
          )}
          {permissionLevel && (
            <span
              className={`shrink-0 rounded-full border px-1.5 py-0.5 text-[10px] font-medium ${LEVEL_META[permissionLevel].className}`}
            >
              {LEVEL_META[permissionLevel].label}
            </span>
          )}
          {status && <StatusBadge status={status} title={statusTitle} />}
          <span className="text-[10px] text-slate-300">{formatClock(message.createdAt)}</span>
        </div>

        <div className="rounded-2xl rounded-tl-md border border-slate-200 bg-white px-3.5 py-2.5 shadow-sm">
          {message.quote && <QuoteBlock quote={message.quote} tone="light" />}
          {message.attachments.length > 0 && (
            <div className={message.content ? 'mb-2' : ''}>
              <AttachmentGrid attachments={message.attachments} onOpen={setPreview} />
            </div>
          )}
          {message.content ? (
            <div className="md-body">
              <ReactMarkdown remarkPlugins={[remarkGfm]}>{message.content}</ReactMarkdown>
              {streaming && (
                <span className="ml-0.5 inline-block h-3.5 w-0.5 animate-blink rounded-full bg-indigo-500 align-text-bottom" />
              )}
            </div>
          ) : status === 'running' || status === 'queued' || status === 'pending_approval' ? (
            <div className="flex items-center gap-2 py-0.5 text-xs text-slate-400">
              <span className="flex items-center gap-1">
                <span
                  className={`animate-pulse-dot h-1.5 w-1.5 rounded-full [animation-delay:-0.36s] ${
                    status === 'pending_approval' ? 'bg-amber-400' : 'bg-slate-400'
                  }`}
                />
                <span
                  className={`animate-pulse-dot h-1.5 w-1.5 rounded-full [animation-delay:-0.18s] ${
                    status === 'pending_approval' ? 'bg-amber-400' : 'bg-slate-400'
                  }`}
                />
                <span
                  className={`animate-pulse-dot h-1.5 w-1.5 rounded-full ${
                    status === 'pending_approval' ? 'bg-amber-400' : 'bg-slate-400'
                  }`}
                />
              </span>
              {status === 'queued' ? '等待执行…' : status === 'pending_approval' ? '等待审批…' : '正在思考…'}
            </div>
          ) : message.attachments.length === 0 ? (
            <span className="text-xs text-slate-400">（无回复）</span>
          ) : null}
          {pendingPermission && (
            <div className="mt-2 flex w-fit items-center gap-1.5 rounded-lg border border-amber-200 bg-amber-50 px-2 py-1 text-[11px] font-medium text-amber-700">
              <span className="animate-pulse-dot h-1.5 w-1.5 rounded-full bg-amber-500" />
              等待授权…
            </div>
          )}
        </div>

        <div className="mt-1 flex items-center gap-1 opacity-100 transition md:opacity-0 md:group-hover:opacity-100 md:group-focus-within:opacity-100">
          <ActionButton title="引用" onClick={quoteAction}>
            <Quote className="h-3.5 w-3.5" />
          </ActionButton>
          <ActionButton title="复制" onClick={() => void copyAction()}>
            <Copy className="h-3.5 w-3.5" />
          </ActionButton>
          {stopTarget && (
            <ActionButton
              title={stopTarget.status === 'pending_approval' ? '取消审批' : '停止执行'}
              danger
              onClick={() => void stopRun(stopTarget.id)}
            >
              <Square className="h-3.5 w-3.5" />
            </ActionButton>
          )}
        </div>
      </div>

      {lightbox}
    </div>
  );
});
