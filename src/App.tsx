import { useEffect } from 'react';
import { Loader2, X } from 'lucide-react';
import { useStore } from './store';
import { Sidebar } from './components/Sidebar';
import { ChatView } from './components/ChatView';
import { AgentsPanel } from './components/AgentsPanel';
import { SettingsModal } from './components/SettingsModal';
import { GlobalOverviewModal } from './components/GlobalOverviewModal';
import { MemoryPanel } from './components/MemoryPanel';
import { ProposalPanel } from './components/ProposalPanel';
import { ProactivePanel } from './components/ProactivePanel';
import { StatsPanel } from './components/StatsPanel';
import { useModalLayer } from './components/modalStack';

export default function App() {
  const init = useStore((s) => s.init);
  const loading = useStore((s) => s.loading);
  const toast = useStore((s) => s.toast);
  const membersOpen = useStore((s) => s.membersOpen);
  const setMembersOpen = useStore((s) => s.setMembersOpen);
  const refreshProposalPending = useStore((s) => s.refreshProposalPending);
  const refreshProactiveStatus = useStore((s) => s.refreshProactiveStatus);

  useModalLayer('members', membersOpen);

  useEffect(() => {
    void init();
  }, [init]);

  // 提案事件只推送到总部房间，其他房间靠轮询维持未处理徽章（后台暂停）
  useEffect(() => {
    const tick = (): void => {
      if (document.visibilityState === 'visible') void refreshProposalPending();
    };
    tick();
    const timer = setInterval(tick, 30_000);
    document.addEventListener('visibilitychange', tick);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [refreshProposalPending]);

  // 主动提醒未读数 / 暂停 / 静默状态：20 秒轮询兜底（SSE 也会推送 proactive_status）
  useEffect(() => {
    const tick = (): void => {
      if (document.visibilityState === 'visible') void refreshProactiveStatus();
    };
    tick();
    const timer = setInterval(tick, 20_000);
    document.addEventListener('visibilitychange', tick);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [refreshProactiveStatus]);

  return (
    <div className="app-shell flex h-[100dvh] min-h-0 overflow-hidden bg-slate-100 text-slate-900">
      <Sidebar />
      <ChatView />
      <div className="hidden lg:flex">
        <AgentsPanel className="w-[340px] shrink-0" />
      </div>
      <SettingsModal />
      <GlobalOverviewModal />
      <MemoryPanel />
      <ProposalPanel />
      <ProactivePanel />
      <StatsPanel />

      {/* 移动端成员抽屉 */}
      {membersOpen && (
        <div
          className="fixed inset-0 z-[60] flex flex-col justify-end bg-slate-900/50 lg:hidden"
          role="dialog"
          aria-modal="true"
          aria-label="群成员与连接"
          onClick={() => setMembersOpen(false)}
        >
          <div
            className="animate-slide-up flex h-[78vh] max-h-[720px] flex-col overflow-hidden rounded-t-2xl bg-white pb-[env(safe-area-inset-bottom)] shadow-2xl"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-slate-200 px-4 py-3">
              <span className="text-sm font-semibold text-slate-700">成员与连接</span>
              <button
                type="button"
                onClick={() => setMembersOpen(false)}
                title="关闭"
                className="rounded-lg p-1.5 text-slate-400 transition hover:bg-slate-100 hover:text-slate-600"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="min-h-0 flex-1">
              <AgentsPanel className="h-full w-full" />
            </div>
          </div>
        </div>
      )}

      {/* 轻提示 */}
      {toast && (
        <div className="animate-fade-in pointer-events-none fixed bottom-[calc(1.5rem+env(safe-area-inset-bottom))] left-1/2 z-[80] max-w-[82vw] -translate-x-1/2 rounded-full bg-slate-900/90 px-4 py-2.5 text-center text-[13px] leading-snug text-white shadow-xl sm:bottom-6 sm:left-auto sm:right-6 sm:translate-x-0 sm:text-left">
          {toast}
        </div>
      )}

      {/* 加载遮罩 */}
      {loading && (
        <div className="fixed inset-0 z-[70] flex flex-col items-center justify-center gap-3 bg-slate-100/70 backdrop-blur-[2px]">
          <Loader2 className="h-7 w-7 animate-spin text-indigo-500" />
          <p className="text-xs text-slate-500">正在同步 Agent 群…</p>
        </div>
      )}
    </div>
  );
}
