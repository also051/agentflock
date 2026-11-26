import { useMemo, useState } from 'react';
import type { MouseEvent } from 'react';
import {
  BarChart3,
  Brain,
  Building2,
  Gavel,
  LayoutDashboard,
  MessageSquare,
  Plus,
  Settings,
  Sparkles,
  Trash2,
  Wifi,
  WifiOff,
  X,
} from 'lucide-react';
import type { Room } from '@shared/types';
import { useStore } from '../store';

function formatTime(ts: number): string {
  const date = new Date(ts);
  const now = new Date();
  if (date.toDateString() === now.toDateString()) {
    return date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
  }
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (date.toDateString() === yesterday.toDateString()) return '昨天';
  if (date.getFullYear() === now.getFullYear()) return `${date.getMonth() + 1}月${date.getDate()}日`;
  return `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()}`;
}

function RoomRow({
  room,
  isActive,
  unread = 0,
  onOpen,
  onDelete,
}: {
  room: Room;
  isActive: boolean;
  unread?: number;
  onOpen: () => void;
  onDelete?: (event: MouseEvent<HTMLButtonElement>) => void;
}) {
  const isGlobal = room.kind === 'global';
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onOpen}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          onOpen();
        }
      }}
      className={`group relative flex cursor-pointer items-center gap-3 rounded-xl px-3 py-2.5 transition ${
        isActive ? 'bg-white/10 shadow-inner' : 'hover:bg-white/5'
      }`}
    >
      <div
        className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl ${
          isGlobal
            ? isActive
              ? 'bg-teal-400/25 text-teal-300'
              : 'bg-teal-400/10 text-teal-400/80'
            : isActive
              ? 'bg-indigo-500/25 text-indigo-300'
              : 'bg-white/5 text-slate-400'
        }`}
      >
        {isGlobal ? <Building2 className="h-4 w-4" /> : <MessageSquare className="h-4 w-4" />}
      </div>
      <div className="min-w-0 flex-1 pr-5">
        <div className="flex items-center gap-2">
          <span className="truncate text-sm font-medium text-slate-100">{room.title}</span>
          {isGlobal && (
            <span className="shrink-0 rounded-full border border-teal-400/30 bg-teal-400/10 px-1.5 py-0.5 text-[9px] font-medium text-teal-300">
              总助
            </span>
          )}
          {unread > 0 && (
            <span className="shrink-0 rounded-full bg-rose-500 px-1.5 py-0.5 text-[9px] font-semibold text-white">
              {unread > 99 ? '99+' : unread}
            </span>
          )}
          {isActive && <span className="animate-pulse-dot h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-400" />}
        </div>
        <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-slate-500">
          <span>{formatTime(room.updatedAt)}</span>
          <span className="text-slate-600">·</span>
          <span>{isGlobal ? '全局调度与总览' : isActive ? '当前群聊' : 'Agent 协作'}</span>
        </div>
      </div>
      {onDelete && (
        <button
          type="button"
          title="删除群聊"
          onClick={onDelete}
          onKeyDown={(event) => event.stopPropagation()}
          className="absolute right-2 top-2 rounded-lg p-1.5 text-slate-500 opacity-100 transition hover:bg-rose-500/20 hover:text-rose-300 md:opacity-0 md:group-hover:opacity-100 md:focus:opacity-100"
        >
          <Trash2 className="h-3.5 w-3.5" />
        </button>
      )}
    </div>
  );
}

export function Sidebar() {
  const rooms = useStore((s) => s.rooms);
  const activeRoomId = useStore((s) => s.activeRoomId);
  const sidebarOpen = useStore((s) => s.sidebarOpen);
  const setSidebarOpen = useStore((s) => s.setSidebarOpen);
  const selectRoom = useStore((s) => s.selectRoom);
  const createRoom = useStore((s) => s.createRoom);
  const deleteRoom = useStore((s) => s.deleteRoom);
  const setSettingsOpen = useStore((s) => s.setSettingsOpen);
  const setOverviewOpen = useStore((s) => s.setOverviewOpen);
  const setMemoryOpen = useStore((s) => s.setMemoryOpen);
  const setProposalOpen = useStore((s) => s.setProposalOpen);
  const proposalPending = useStore((s) => s.proposalPending);
  const setProactiveOpen = useStore((s) => s.setProactiveOpen);
  const setStatsOpen = useStore((s) => s.setStatsOpen);
  const proactiveUnread = useStore((s) => s.proactiveUnread);
  const unreadByRoom = useStore((s) => s.unreadByRoom);
  const bridges = useStore((s) => s.bridges);

  const [creating, setCreating] = useState(false);

  const sorted = useMemo(() => [...rooms].sort((a, b) => b.updatedAt - a.updatedAt), [rooms]);
  const globalRooms = useMemo(() => sorted.filter((room) => room.kind === 'global'), [sorted]);
  const chatRooms = useMemo(() => sorted.filter((room) => room.kind !== 'global'), [sorted]);
  const bridgeOnline = bridges.some((bridge) => bridge.online);

  const handleCreate = async (): Promise<void> => {
    if (creating) return;
    setCreating(true);
    try {
      await createRoom();
    } finally {
      setCreating(false);
    }
  };

  const handleDelete = (event: MouseEvent<HTMLButtonElement>, room: Room): void => {
    event.stopPropagation();
    if (room.kind === 'global') return;
    if (!window.confirm(`确定删除「${room.title}」吗？群内消息与成员都会被清除。`)) return;
    void deleteRoom(room.id);
  };

  const openRoom = (id: string): void => {
    setSidebarOpen(false);
    if (id !== activeRoomId) void selectRoom(id);
  };

  return (
    <>
      {/* 移动端遮罩 */}
      {sidebarOpen && (
        <div
          className="fixed inset-0 z-40 bg-slate-900/50 md:hidden"
          aria-hidden="true"
          onClick={() => setSidebarOpen(false)}
        />
      )}

      <aside
        className={`fixed inset-y-0 left-0 z-50 flex w-[min(300px,86vw)] shrink-0 flex-col bg-slate-900 pb-[env(safe-area-inset-bottom)] pt-[env(safe-area-inset-top)] text-white shadow-2xl transition-transform duration-300 ease-out md:static md:z-auto md:translate-x-0 md:shadow-none ${
          sidebarOpen ? 'translate-x-0' : '-translate-x-full md:translate-x-0'
        }`}
      >
        {/* 品牌 */}
        <div className="flex items-center gap-3 px-4 pb-4 pt-5">
          <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-gradient-to-br from-indigo-400 via-indigo-500 to-violet-600 shadow-lg shadow-indigo-900/40">
            <Sparkles className="h-5 w-5 text-white" />
          </div>
          <div className="min-w-0 flex-1">
            <h1 className="text-[17px] font-semibold tracking-wide">Agent 群</h1>
            <p className="mt-0.5 text-[11px] text-slate-400">远程指挥你的 CLI</p>
          </div>
          <button
            type="button"
            onClick={() => setSidebarOpen(false)}
            title="关闭"
            className="rounded-lg p-1.5 text-slate-400 transition hover:bg-white/10 hover:text-white md:hidden"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* 新建群聊 */}
        <div className="px-4 pb-4">
          <button
            type="button"
            onClick={() => void handleCreate()}
            disabled={creating}
            className="flex w-full items-center justify-center gap-2 rounded-xl bg-gradient-to-r from-indigo-500 to-violet-500 px-4 py-2.5 text-sm font-medium text-white shadow-lg shadow-indigo-900/30 transition hover:brightness-110 active:scale-[0.99] disabled:cursor-not-allowed disabled:opacity-60"
          >
            <Plus className="h-4 w-4" />
            新建群聊
          </button>
        </div>

        <div className="scrollbar-thin flex-1 overflow-y-auto px-3 pb-4">
          {/* 总部 */}
          {globalRooms.length > 0 && (
            <div className="mb-4">
              <div className="flex items-center justify-between px-2 pb-2 text-[11px] tracking-wider text-slate-500">
                <span>总部</span>
                <span>{globalRooms.length}</span>
              </div>
              <div className="space-y-1">
                {globalRooms.map((room) => (
                  <RoomRow
                    key={room.id}
                    room={room}
                    isActive={room.id === activeRoomId}
                    unread={unreadByRoom[room.id] ?? 0}
                    onOpen={() => openRoom(room.id)}
                  />
                ))}
              </div>
            </div>
          )}

          {/* 群聊列表 */}
          <div className="flex items-center justify-between px-2 pb-2 text-[11px] tracking-wider text-slate-500">
            <span>群聊</span>
            <span>{chatRooms.length}</span>
          </div>
          <div className="space-y-1">
            {chatRooms.map((room) => (
              <RoomRow
                key={room.id}
                room={room}
                isActive={room.id === activeRoomId}
                unread={unreadByRoom[room.id] ?? 0}
                onOpen={() => openRoom(room.id)}
                onDelete={(event) => handleDelete(event, room)}
              />
            ))}
            {!chatRooms.length && (
              <p className="px-3 py-8 text-center text-xs leading-relaxed text-slate-500">
                还没有群聊
                <br />
                点击上方按钮创建
              </p>
            )}
          </div>
        </div>

        {/* 底部设置 */}
        <div className="space-y-1 border-t border-white/10 p-3">
          <button
            type="button"
            onClick={() => {
              setSidebarOpen(false);
              setOverviewOpen(true);
            }}
            className="flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-sm text-slate-300 transition hover:bg-white/5 hover:text-white"
          >
            <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-white/5">
              <LayoutDashboard className="h-4 w-4" />
            </span>
            <span className="flex-1 text-left">全局总览</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setSidebarOpen(false);
              setMemoryOpen(true);
            }}
            className="flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-sm text-slate-300 transition hover:bg-white/5 hover:text-white"
          >
            <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-white/5">
              <Brain className="h-4 w-4" />
            </span>
            <span className="flex-1 text-left">长期记忆</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setSidebarOpen(false);
              setProposalOpen(true);
            }}
            className="flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-sm text-slate-300 transition hover:bg-white/5 hover:text-white"
          >
            <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-white/5">
              <Gavel className="h-4 w-4" />
            </span>
            <span className="flex-1 text-left">行动提案</span>
            {proposalPending > 0 && (
              <span className="shrink-0 rounded-full bg-amber-400 px-1.5 py-0.5 text-[10px] font-semibold text-slate-900">
                {proposalPending > 99 ? '99+' : proposalPending}
              </span>
            )}
          </button>
          <button
            type="button"
            onClick={() => {
              setSidebarOpen(false);
              setStatsOpen(true);
            }}
            className="flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-sm text-slate-300 transition hover:bg-white/5 hover:text-white"
          >
            <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-violet-400/10">
              <BarChart3 className="h-4 w-4 text-violet-300" />
            </span>
            <span className="flex-1 text-left">运行统计</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setSidebarOpen(false);
              setProactiveOpen(true);
            }}
            className="flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-sm text-slate-300 transition hover:bg-white/5 hover:text-white"
          >
            <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-teal-400/10">
              <Sparkles className="h-4 w-4 text-teal-300" />
            </span>
            <span className="flex-1 text-left">主动提醒</span>
            {proactiveUnread > 0 && (
              <span className="shrink-0 rounded-full bg-teal-400 px-1.5 py-0.5 text-[10px] font-semibold text-slate-900">
                {proactiveUnread > 99 ? '99+' : proactiveUnread}
              </span>
            )}
          </button>
          <button
            type="button"
            onClick={() => setSettingsOpen(true)}
            className="flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-sm text-slate-300 transition hover:bg-white/5 hover:text-white"
          >
            <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-white/5">
              <Settings className="h-4 w-4" />
            </span>
            <span className="flex-1 text-left">连接与设置</span>
            <span
              className={`flex shrink-0 items-center gap-1 text-[11px] ${
                bridgeOnline ? 'text-emerald-400' : 'text-slate-500'
              }`}
            >
              {bridgeOnline ? <Wifi className="h-3 w-3" /> : <WifiOff className="h-3 w-3" />}
              {bridgeOnline ? 'Bridge 在线' : '未连接'}
            </span>
          </button>
        </div>
      </aside>
    </>
  );
}
