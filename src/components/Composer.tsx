import { useEffect, useRef, useState } from 'react';
import type {
  ChangeEvent as ReactChangeEvent,
  ClipboardEvent as ReactClipboardEvent,
  DragEvent as ReactDragEvent,
  KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { AtSign, Image as ImageIcon, Loader2, Quote, Send, UserPlus, X } from 'lucide-react';
import { useStore } from '../store';

const MAX_ATTACHMENTS = 4;

function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 KB';
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function Composer() {
  const draft = useStore((s) => s.draft);
  const setDraft = useStore((s) => s.setDraft);
  const quote = useStore((s) => s.quote);
  const setQuote = useStore((s) => s.setQuote);
  const agents = useStore((s) => s.agents);
  const activeRoomId = useStore((s) => s.activeRoomId);
  const pendingAttachments = useStore((s) => s.pendingAttachments);
  const uploading = useStore((s) => s.uploading);
  const uploadProgress = useStore((s) => s.uploadProgress);
  const cancelUpload = useStore((s) => s.cancelUpload);
  const sendOnEnter = useStore((s) => s.sendOnEnter);
  const addAttachments = useStore((s) => s.addAttachments);
  const removeAttachment = useStore((s) => s.removeAttachment);
  const send = useStore((s) => s.send);
  const setMembersOpen = useStore((s) => s.setMembersOpen);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const mentionRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [mentionOpen, setMentionOpen] = useState(false);
  const [dragging, setDragging] = useState(false);
  // 窄屏输入框很窄，长提示会被发送按钮压住，改用短文案
  const [narrow, setNarrow] = useState(false);

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mq = window.matchMedia('(max-width: 640px)');
    const sync = (): void => setNarrow(mq.matches);
    sync();
    mq.addEventListener('change', sync);
    return () => mq.removeEventListener('change', sync);
  }, []);

  const noAgents = agents.length === 0;
  const hasContent = draft.trim() !== '' || pendingAttachments.length > 0;
  const canSend = hasContent && !noAgents && Boolean(activeRoomId) && !uploading;

  // 自适应高度，最多 200px
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  }, [draft]);

  // 引用消息后聚焦输入框
  useEffect(() => {
    if (quote) textareaRef.current?.focus();
  }, [quote]);

  // 点击外部关闭 @ 菜单
  useEffect(() => {
    if (!mentionOpen) return;
    const onPointerDown = (event: MouseEvent): void => {
      if (mentionRef.current && !mentionRef.current.contains(event.target as Node)) setMentionOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    return () => document.removeEventListener('mousedown', onPointerDown);
  }, [mentionOpen]);

  const submit = (): void => {
    const text = draft.trim();
    if ((!text && pendingAttachments.length === 0) || !activeRoomId || uploading) return;
    if (noAgents) {
      setMembersOpen(true);
      return;
    }
    void send(text, quote);
    setMentionOpen(false);
    requestAnimationFrame(() => textareaRef.current?.focus());
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key === 'Enter' && !event.shiftKey && sendOnEnter) {
      if (event.nativeEvent.isComposing) return;
      event.preventDefault();
      submit();
    }
  };

  const insertMention = (name: string): void => {
    const mention = `@${name} `;
    const el = textareaRef.current;
    if (!el) {
      setDraft(draft + mention);
      setMentionOpen(false);
      return;
    }
    const start = el.selectionStart ?? draft.length;
    const end = el.selectionEnd ?? draft.length;
    setDraft(draft.slice(0, start) + mention + draft.slice(end));
    setMentionOpen(false);
    requestAnimationFrame(() => {
      el.focus();
      const pos = start + mention.length;
      el.setSelectionRange(pos, pos);
    });
  };

  // 选择文件：先取快照再重置，保证同一张图可以重复选择
  const onPickFiles = (event: ReactChangeEvent<HTMLInputElement>): void => {
    const files = event.target.files ? Array.from(event.target.files) : [];
    event.target.value = '';
    if (files.length) void addAttachments(files);
  };

  // 粘贴图片
  const onPaste = (event: ReactClipboardEvent<HTMLTextAreaElement>): void => {
    const files = Array.from(event.clipboardData?.files ?? []);
    if (!files.length) return;
    const images = files.filter((file) => file.type.startsWith('image/'));
    if (!images.length) return;
    event.preventDefault();
    void addAttachments(images);
  };

  // 拖拽图片：整个 composer 容器都接受
  const onDragOver = (event: ReactDragEvent<HTMLDivElement>): void => {
    const types = Array.from(event.dataTransfer?.types ?? []);
    if (!types.includes('Files')) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
    setDragging(true);
  };

  const onDragLeave = (event: ReactDragEvent<HTMLDivElement>): void => {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
    setDragging(false);
  };

  const onDrop = (event: ReactDragEvent<HTMLDivElement>): void => {
    event.preventDefault();
    setDragging(false);
    const files = Array.from(event.dataTransfer?.files ?? []);
    if (files.length) void addAttachments(files);
  };

  return (
    <div className="shrink-0 border-t border-slate-200 bg-white px-3 pb-3 pt-2.5 md:px-6 md:pb-4 md:pt-3">
      <div
        className={`mx-auto w-full max-w-4xl rounded-2xl transition ${dragging ? 'bg-indigo-50/40 ring-2 ring-indigo-300' : ''}`}
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
      >
        {noAgents && (
          <button
            type="button"
            onClick={() => setMembersOpen(true)}
            className="mb-2 flex w-full items-center gap-2 rounded-xl border border-dashed border-indigo-200 bg-indigo-50/60 px-3 py-2 text-left text-xs text-indigo-600 transition hover:bg-indigo-50"
          >
            <UserPlus className="h-3.5 w-3.5 shrink-0" />
            当前群还没有成员，点击添加 Agent 后再下达指令
          </button>
        )}

        {/* 待发送图片预览 */}
        {(pendingAttachments.length > 0 || uploading) && (
          <div className="mb-2 flex gap-2 overflow-x-auto pb-0.5">
            {pendingAttachments.map((attachment) => (
              <div
                key={attachment.id}
                className="relative flex w-44 shrink-0 items-center gap-2 rounded-xl border border-slate-200 bg-white p-1.5 shadow-sm"
              >
                <div className="relative h-16 w-16 shrink-0 overflow-hidden rounded-lg bg-slate-900/5">
                  <img
                    src={attachment.url}
                    alt={attachment.name}
                    loading="lazy"
                    draggable={false}
                    className="h-full w-full object-cover"
                  />
                </div>
                <div className="min-w-0 flex-1">
                  <p className="truncate text-[11px] font-medium text-slate-600" title={attachment.name}>
                    {attachment.name}
                  </p>
                  <p className="mt-0.5 text-[10px] text-slate-400">{formatSize(attachment.size)}</p>
                </div>
                <button
                  type="button"
                  onClick={() => removeAttachment(attachment.id)}
                  disabled={uploading}
                  title="移除图片"
                  className="absolute -right-1 -top-1 flex h-5 w-5 items-center justify-center rounded-full border border-slate-200 bg-white text-slate-400 shadow-sm transition hover:text-rose-500 active:scale-95 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
            ))}

            {uploading && (
              <div className="flex w-36 shrink-0 items-center justify-center gap-1.5 rounded-xl border border-dashed border-indigo-200 bg-indigo-50/50 px-2 py-1.5">
                <Loader2 className="h-4 w-4 shrink-0 animate-spin text-indigo-500" />
                <span className="truncate text-[11px] text-indigo-500">
                  {uploadProgress === null ? '上传中…' : `${uploadProgress}%`}
                </span>
                <button
                  type="button"
                  onClick={cancelUpload}
                  title="取消上传"
                  className="shrink-0 rounded p-0.5 text-indigo-400 transition hover:text-rose-500"
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
            )}
          </div>
        )}

        {quote && (
          <div className="mb-2 flex items-start gap-2 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2">
            <Quote className="mt-0.5 h-3.5 w-3.5 shrink-0 text-indigo-400" />
            <div className="min-w-0 flex-1 text-xs leading-relaxed text-slate-500">
              <span className="font-medium text-slate-600">引用 {quote.senderName}：</span>
              <span className="line-clamp-2">{quote.excerpt}</span>
            </div>
            <button
              type="button"
              onClick={() => setQuote(null)}
              title="取消引用"
              className="rounded p-0.5 text-slate-400 transition hover:bg-slate-200 hover:text-slate-600"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        <div className="relative flex items-end gap-2 rounded-2xl border border-slate-200 bg-slate-50 px-1.5 py-1.5 transition focus-within:border-indigo-300 focus-within:bg-white focus-within:ring-2 focus-within:ring-indigo-100">
          {/* 上传图片 */}
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            disabled={uploading || pendingAttachments.length >= MAX_ATTACHMENTS}
            title={
              pendingAttachments.length >= MAX_ATTACHMENTS ? `最多 ${MAX_ATTACHMENTS} 张图片` : '添加图片'
            }
            className="flex h-10 w-10 items-center justify-center rounded-xl text-slate-400 transition hover:bg-slate-200/60 hover:text-slate-600 disabled:cursor-not-allowed disabled:opacity-40"
          >
            {uploading ? <Loader2 className="h-4 w-4 animate-spin" /> : <ImageIcon className="h-4 w-4" />}
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            multiple
            className="hidden"
            onChange={onPickFiles}
          />

          {/* @ 成员 */}
          <div className="relative" ref={mentionRef}>
            <button
              type="button"
              onClick={() => setMentionOpen((value) => !value)}
              disabled={noAgents}
              title={noAgents ? '先添加成员' : '提及成员'}
              className={`flex h-10 w-10 items-center justify-center rounded-xl transition ${
                mentionOpen
                  ? 'bg-indigo-50 text-indigo-500'
                  : 'text-slate-400 hover:bg-slate-200/60 hover:text-slate-600'
              } disabled:cursor-not-allowed disabled:opacity-40`}
            >
              <AtSign className="h-4 w-4" />
            </button>

            {mentionOpen && (
              <div className="animate-slide-up absolute bottom-12 left-0 z-20 w-64 max-w-[calc(100vw-2rem)] overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xl">
                <div className="border-b border-slate-100 px-3 py-2 text-[11px] text-slate-400">选择成员提及</div>
                <div className="scrollbar-thin max-h-56 overflow-y-auto p-1">
                  {agents.map((agent) => (
                    <button
                      key={agent.id}
                      type="button"
                      onClick={() => insertMention(agent.name)}
                      className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition hover:bg-slate-50"
                    >
                      <span
                        className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-sm"
                        style={{ backgroundColor: `${agent.color}1f`, color: agent.color }}
                      >
                        {agent.emoji}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm text-slate-700">{agent.name}</span>
                        <span className="block truncate text-[11px] text-slate-400">
                          {agent.role || (agent.online ? '在线' : '离线')}
                        </span>
                      </span>
                      <span
                        className={`h-1.5 w-1.5 shrink-0 rounded-full ${agent.online ? 'bg-emerald-500' : 'bg-slate-300'}`}
                        title={agent.online ? '在线' : '离线'}
                      />
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>

          <textarea
            ref={textareaRef}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={onKeyDown}
            onPaste={onPaste}
            rows={1}
            enterKeyHint={sendOnEnter ? 'send' : 'enter'}
            placeholder={
              noAgents
                ? narrow
                  ? '先添加成员…'
                  : '先添加成员，才能向 CLI 下达指令…'
                : narrow
                  ? '对 Agent 下达指令…'
                  : '向 Agent 下达指令，或添加图片…'
            }
            className="scrollbar-thin max-h-[200px] min-h-[44px] flex-1 resize-none bg-transparent px-1 py-2 text-[15px] leading-relaxed text-slate-800 outline-none placeholder:text-slate-400"
          />

          <button
            type="button"
            onClick={submit}
            disabled={!canSend}
            title={uploading ? '图片上传中' : noAgents ? '先添加成员' : '发送'}
            className="flex h-10 shrink-0 items-center gap-1.5 rounded-xl bg-gradient-to-r from-indigo-500 to-violet-500 px-3.5 text-sm font-medium text-white shadow-sm transition hover:brightness-110 active:scale-95 disabled:cursor-not-allowed disabled:opacity-40 sm:px-4"
          >
            {uploading ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
            <span className="hidden sm:inline">{uploading ? '上传中…' : '发送'}</span>
          </button>

          {dragging && (
            <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded-2xl border-2 border-dashed border-indigo-300 bg-indigo-50/70">
              <span className="flex items-center gap-1.5 text-xs font-medium text-indigo-500">
                <ImageIcon className="h-4 w-4" />
                松手即可添加图片
              </span>
            </div>
          )}
        </div>

        <div className="mt-1.5 flex items-center justify-between gap-2 px-1 text-[11px] text-slate-400">
          <span className="truncate">
            {sendOnEnter ? 'Enter 发送 · Shift+Enter 换行' : 'Enter 换行 · 点按发送'} · 由电脑上的 Bridge 执行
          </span>
          {draft.length > 0 && <span className="shrink-0 pl-2">{draft.length} 字</span>}
        </div>
        <div className="mt-0.5 flex items-center gap-1.5 px-1 text-[11px] text-slate-400">
          <ImageIcon className="h-3 w-3 shrink-0" />
          <span className="truncate">支持 PNG / JPG / WebP / GIF，单张 ≤ 10MB，最多 4 张</span>
          {pendingAttachments.length > 0 && (
            <span className="shrink-0 text-slate-300">
              {pendingAttachments.length}/{MAX_ATTACHMENTS}
            </span>
          )}
        </div>
      </div>
    </div>
  );
}
