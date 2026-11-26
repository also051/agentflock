import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import {
  Bell,
  Check,
  Copy,
  HardDrive,
  Info,
  Laptop,
  Loader2,
  Network,
  Plug,
  Plus,
  Radio,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  Square,
  Terminal,
  Timer,
  Trash2,
  X,
  Zap,
} from 'lucide-react';
import type {
  Bridge,
  ProactiveLevel,
  ProactiveSettings,
  ProactiveStatus,
  Room,
} from '@shared/types';
import { api, isNativeApp } from '../api';
import { useStore } from '../store';
import { isTopModal, useModalLayer } from './modalStack';

type Tab = 'connection' | 'proactive' | 'about';

const LEVEL_META: Record<ProactiveLevel, { label: string; desc: string; badge: string }> = {
  quiet: {
    label: '安静',
    desc: '只推送 P0 紧急与 P1 重要，其余进简报',
    badge: 'border-slate-300 bg-white text-slate-600',
  },
  balanced: {
    label: '平衡',
    desc: '推送 P0-P2，P3 只进简报（推荐）',
    badge: 'border-teal-300 bg-teal-50 text-teal-700',
  },
  active: {
    label: '主动',
    desc: '推送 P0-P3，提醒更密集',
    badge: 'border-indigo-300 bg-indigo-50 text-indigo-700',
  },
};

const LEVEL_OPTIONS: ProactiveLevel[] = ['quiet', 'balanced', 'active'];

/** 检查点预设（时间 HH:mm） */
const CHECKPOINT_PRESETS = ['09:00', '12:00', '13:00', '15:00', '18:30', '21:00'];

function formatTokens(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  return String(value);
}

interface Capability {
  icon: ReactNode;
  title: string;
  desc: string;
}

const CAPABILITIES: Capability[] = [
  { icon: <Terminal className="h-3.5 w-3.5" />, title: '远程指挥', desc: '手机或浏览器直接向 CLI 下指令' },
  { icon: <Zap className="h-3.5 w-3.5" />, title: '并行多 Agent', desc: '同群多个成员各自执行、互不阻塞' },
  { icon: <Radio className="h-3.5 w-3.5" />, title: '流式回传', desc: 'stdout 实时写入消息流' },
  { icon: <Square className="h-3.5 w-3.5" />, title: '中断', desc: '随时停止正在执行的任务' },
  { icon: <RotateCcw className="h-3.5 w-3.5" />, title: '断线重连', desc: 'Bridge 掉线后自动恢复排队任务' },
  { icon: <HardDrive className="h-3.5 w-3.5" />, title: '本地存储', desc: '消息与配置保存在本机 SQLite' },
];

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : '操作失败，请稍后重试';
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
    const area = document.createElement('textarea');
    area.value = text;
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    document.execCommand('copy');
    area.remove();
    return true;
  } catch {
    return false;
  }
}

function launchCommand(bridge: Bridge, token?: string): string {
  const value = token || '<轮换 Token 后复制>';
  return `npm run bridge -- --hub ${window.location.origin} --token ${value} --name "${bridge.name}"`;
}

function maskToken(last4: string): string {
  return last4 ? `••••••••${last4}` : '••••••••';
}

const STEPS: Array<{ title: string; body: ReactNode }> = [
  {
    title: '启动 Hub',
    body: (
      <>
        在这台电脑执行 <code className="rounded bg-white px-1 py-0.5 font-mono text-[10px] text-indigo-600">npm start</code>
      </>
    ),
  },
  {
    title: '启动 Bridge',
    body: '在运行 CLI 的电脑执行下面的「启动命令」',
  },
  {
    title: '开始协作',
    body: (
      <>
        在群里 <code className="rounded bg-white px-1 py-0.5 font-mono text-[10px] text-indigo-600">@Agent</code> 下指令
      </>
    ),
  },
];

export function SettingsModal() {
  const settingsOpen = useStore((s) => s.settingsOpen);
  const setSettingsOpen = useStore((s) => s.setSettingsOpen);
  const storeBridges = useStore((s) => s.bridges);
  const sendOnEnter = useStore((s) => s.sendOnEnter);
  const setSendOnEnter = useStore((s) => s.setSendOnEnter);
  const pushEnabled = useStore((s) => s.pushEnabled);
  const pushBusy = useStore((s) => s.pushBusy);
  const pushSupported = useStore((s) => s.pushSupported);
  const pushError = useStore((s) => s.pushError);
  const enablePush = useStore((s) => s.enablePush);
  const disablePush = useStore((s) => s.disablePush);
  const testPush = useStore((s) => s.testPush);
  const nativeSync = useStore((s) => s.nativeSync);
  const nativeSyncBusy = useStore((s) => s.nativeSyncBusy);
  const nativeSyncConnected = useStore((s) => s.nativeSyncConnected);
  const nativeSyncError = useStore((s) => s.nativeSyncError);
  const nativeSyncLastEventAt = useStore((s) => s.nativeSyncLastEventAt);
  const enableNativeSync = useStore((s) => s.enableNativeSync);
  const disableNativeSync = useStore((s) => s.disableNativeSync);
  const refreshNativeSync = useStore((s) => s.refreshNativeSync);
  const testNativeSync = useStore((s) => s.testNativeSync);
  const showToast = useStore((s) => s.showToast);

  const [tab, setTab] = useState<Tab>('connection');
  const [bridges, setBridges] = useState<Bridge[]>(storeBridges);
  const [bridgeName, setBridgeName] = useState('');
  const [creating, setCreating] = useState(false);
  const [rotatingId, setRotatingId] = useState<string | null>(null);
  const [revealedTokens, setRevealedTokens] = useState<Record<string, string>>({});
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  // ---------------- 主动提醒设置 ----------------
  const storeRooms = useStore((s) => s.rooms);
  const [proactiveSettings, setProactiveSettings] = useState<ProactiveSettings | null>(null);
  const [proactiveStatus, setProactiveStatus] = useState<ProactiveStatus | null>(null);
  const [proactiveRooms, setProactiveRooms] = useState<Room[]>([]);
  const [proactiveLoading, setProactiveLoading] = useState(false);
  const [proactiveError, setProactiveError] = useState<string | null>(null);
  const [proactiveBusy, setProactiveBusy] = useState(false);
  const [evaluating, setEvaluating] = useState(false);
  const [customCheckpoint, setCustomCheckpoint] = useState('');
  const [customGreeting, setCustomGreeting] = useState('');
  const [roomBusyId, setRoomBusyId] = useState<string | null>(null);

  useModalLayer('settings', settingsOpen);

  // store 中的 Bridge 变化时同步（如其他端新建）
  useEffect(() => {
    setBridges(storeBridges);
  }, [storeBridges]);

  useEffect(() => {
    if (!settingsOpen) return;
    if (isNativeApp()) void refreshNativeSync();
  }, [settingsOpen, refreshNativeSync]);

  // 打开时拉取最新列表
  useEffect(() => {
    if (!settingsOpen) return;
    let cancelled = false;
    void (async () => {
      try {
        const list = (await api.listBridges()) as Bridge[];
        if (!cancelled) setBridges(list);
      } catch {
        // 拉取失败时沿用 store 数据
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [settingsOpen]);

  // 切换到「主动提醒」Tab 时加载配置 / 状态 / 房间可读性
  const loadProactive = async (): Promise<void> => {
    setProactiveLoading(true);
    setProactiveError(null);
    try {
      const [settings, status, rooms] = await Promise.all([
        api.getProactiveSettings(),
        api.getProactiveStatus(),
        api.listRooms(),
      ]);
      setProactiveSettings(settings);
      setProactiveStatus(status);
      setProactiveRooms(rooms);
    } catch (err) {
      setProactiveError(errorText(err));
    } finally {
      setProactiveLoading(false);
    }
  };

  useEffect(() => {
    if (!settingsOpen || tab !== 'proactive') return;
    void loadProactive();
  }, [settingsOpen, tab]);

  // Esc 关闭
  useEffect(() => {
    if (!settingsOpen) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && isTopModal('settings')) setSettingsOpen(false);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [settingsOpen, setSettingsOpen]);

  if (!settingsOpen) return null;

  const close = (): void => setSettingsOpen(false);

  const handleCopy = async (text: string, key: string, message: string): Promise<void> => {
    const ok = await copyText(text);
    showToast(ok ? message : '复制失败，请手动复制');
    if (!ok) return;
    setCopiedKey(key);
    window.setTimeout(() => {
      setCopiedKey((current) => (current === key ? null : current));
    }, 1500);
  };

  const handleCreate = async (): Promise<void> => {
    const name = bridgeName.trim();
    if (!name) {
      showToast('请先填写 Bridge 名称');
      return;
    }
    if (creating) return;
    setCreating(true);
    try {
      const created = await api.createBridge(name);
      setRevealedTokens((prev) => ({ ...prev, [created.id]: created.token }));
      const list = (await api.listBridges()) as Bridge[];
      setBridges(list);
      setBridgeName('');
      showToast(`已创建 Bridge「${name}」，完整 Token 只显示这一次`);
    } catch (err) {
      showToast(errorText(err));
    } finally {
      setCreating(false);
    }
  };

  const handleRotate = async (bridge: Bridge): Promise<void> => {
    if (rotatingId) return;
    if (!window.confirm(`确定轮换「${bridge.name}」的 Token 吗？旧 Token 5 分钟后失效。`)) return;
    setRotatingId(bridge.id);
    try {
      const rotated = await api.rotateBridge(bridge.id);
      setRevealedTokens((prev) => ({ ...prev, [rotated.id]: rotated.token }));
      const list = (await api.listBridges()) as Bridge[];
      setBridges(list);
      showToast('新 Token 已生成，旧 Token 5 分钟后失效');
    } catch (err) {
      showToast(errorText(err));
    } finally {
      setRotatingId(null);
    }
  };

  const handleDelete = async (bridge: Bridge): Promise<void> => {
    if (!window.confirm(`确定删除 Bridge「${bridge.name}」吗？绑定它的 Agent 会离线。`)) return;
    try {
      await api.deleteBridge(bridge.id);
      setBridges((prev) => prev.filter((item) => item.id !== bridge.id));
      showToast(`已删除「${bridge.name}」`);
    } catch (err) {
      showToast(errorText(err));
    }
  };

  // ---------------- 主动提醒操作 ----------------
  const patchProactive = async (
    patch: Parameters<typeof api.updateProactiveSettings>[0],
    successText?: string,
  ): Promise<void> => {
    if (proactiveBusy) return;
    setProactiveBusy(true);
    try {
      const next = await api.updateProactiveSettings(patch);
      setProactiveSettings(next);
      // 状态里的 level / paused / quiet 可能同步变化，顺手刷新一次
      try {
        setProactiveStatus(await api.getProactiveStatus());
      } catch {
        // 状态刷新失败不影响保存结果
      }
      if (successText) showToast(successText);
    } catch (err) {
      showToast(errorText(err));
    } finally {
      setProactiveBusy(false);
    }
  };

  const togglePaused = async (): Promise<void> => {
    if (proactiveBusy || !proactiveSettings) return;
    const nextPaused = !proactiveSettings.paused;
    setProactiveBusy(true);
    try {
      await api.pauseProactive({ paused: nextPaused });
      showToast(nextPaused ? '已暂停主动提醒' : '已恢复主动提醒');
      await loadProactive();
    } catch (err) {
      showToast(errorText(err));
    } finally {
      setProactiveBusy(false);
    }
  };

  const handleTestCompanion = async (): Promise<void> => {
    if (proactiveBusy) return;
    setProactiveBusy(true);
    try {
      const result = await api.testCompanion();
      showToast(result.message);
    } catch (err) {
      showToast(errorText(err));
    } finally {
      setProactiveBusy(false);
    }
  };

  const handleEvaluateNow = async (): Promise<void> => {
    if (evaluating) return;
    setEvaluating(true);
    try {
      const result = await api.evaluateNow();
      showToast(result.message ?? (result.queued ? '已排队一次判断' : '已触发判断'));
      await loadProactive();
    } catch (err) {
      showToast(errorText(err));
    } finally {
      setEvaluating(false);
    }
  };

  const toggleCheckpoint = (time: string): void => {
    if (!proactiveSettings) return;
    const exists = proactiveSettings.checkpoints.includes(time);
    const next = exists
      ? proactiveSettings.checkpoints.filter((item) => item !== time)
      : [...proactiveSettings.checkpoints, time].sort();
    void patchProactive({ checkpoints: next });
  };

  const addCustomCheckpoint = (): void => {
    const value = customCheckpoint.trim();
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) {
      showToast('时间格式应为 HH:mm');
      return;
    }
    if (proactiveSettings?.checkpoints.includes(value)) {
      setCustomCheckpoint('');
      return;
    }
    const next = [...(proactiveSettings?.checkpoints ?? []), value].sort();
    setCustomCheckpoint('');
    void patchProactive({ checkpoints: next });
  };

  const addGreetingTime = (): void => {
    const value = customGreeting.trim();
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) {
      showToast('时间格式应为 HH:mm');
      return;
    }
    const current = proactiveSettings?.greetingTimes ?? [];
    if (current.includes(value)) {
      setCustomGreeting('');
      return;
    }
    if (current.length >= 4) {
      showToast('最多 4 个问候时间');
      return;
    }
    const next = [...current, value].sort();
    setCustomGreeting('');
    void patchProactive({ greetingTimes: next }, '问候时间已保存');
  };

  const removeGreetingTime = (time: string): void => {
    const current = proactiveSettings?.greetingTimes ?? [];
    if (current.length <= 1) {
      showToast('至少保留一个问候时间');
      return;
    }
    void patchProactive(
      { greetingTimes: current.filter((item) => item !== time) },
      '问候时间已保存',
    );
  };

  const toggleRoomReadable = async (room: Room): Promise<void> => {
    if (roomBusyId) return;
    setRoomBusyId(room.id);
    try {
      const updated = await api.updateRoomReadable(room.id, !room.readable);
      setProactiveRooms((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
      showToast(updated.readable ? '已允许总助读取该房间' : '已禁止总助读取该房间');
    } catch (err) {
      showToast(errorText(err));
    } finally {
      setRoomBusyId(null);
    }
  };

  return (
    <div
      className="animate-fade-in fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-label="设置"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && isTopModal('settings')) close();
      }}
    >
      <div className="animate-slide-up flex max-h-[calc(100dvh-2rem)] w-full max-w-3xl flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white pb-[env(safe-area-inset-bottom)] shadow-2xl sm:max-h-[85vh]">
        {/* 头部 */}
        <header className="flex shrink-0 items-center gap-3 border-b border-slate-100 px-5 py-4">
          <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-gradient-to-br from-indigo-500 to-violet-500 text-white shadow-sm">
            <Plug className="h-4 w-4" />
          </div>
          <div className="min-w-0 flex-1">
            <h2 className="text-[15px] font-semibold text-slate-800">设置</h2>
            <p className="mt-0.5 text-[11px] text-slate-400">连接电脑上的 CLI Agent，远程下达指令</p>
          </div>
          <button
            type="button"
            onClick={close}
            title="关闭"
            className="rounded-lg p-1.5 text-slate-400 transition hover:bg-slate-100 hover:text-slate-600"
          >
            <X className="h-4 w-4" />
          </button>
        </header>

        <div className="flex min-h-0 flex-1 flex-col md:flex-row">
          {/* 手机顶部横向 tab / 桌面左侧竖向 tab */}
          <nav className="flex w-full shrink-0 flex-row gap-1 overflow-x-auto border-b border-slate-100 bg-slate-50/70 p-2 md:w-36 md:flex-col md:border-b-0 md:border-r md:p-3">
            <button
              type="button"
              onClick={() => setTab('connection')}
              className={`flex items-center gap-2 rounded-xl px-3 py-2 text-left text-sm font-medium transition ${
                tab === 'connection'
                  ? 'bg-white text-indigo-600 shadow-sm'
                  : 'text-slate-500 hover:bg-white/70 hover:text-slate-700'
              }`}
            >
              <Laptop className="h-4 w-4" />
              连接
            </button>
            <button
              type="button"
              onClick={() => setTab('proactive')}
              className={`flex items-center gap-2 rounded-xl px-3 py-2 text-left text-sm font-medium transition ${
                tab === 'proactive'
                  ? 'bg-white text-teal-600 shadow-sm'
                  : 'text-slate-500 hover:bg-white/70 hover:text-slate-700'
              }`}
            >
              <Sparkles className="h-4 w-4" />
              主动提醒
            </button>
            <button
              type="button"
              onClick={() => setTab('about')}
              className={`flex items-center gap-2 rounded-xl px-3 py-2 text-left text-sm font-medium transition ${
                tab === 'about'
                  ? 'bg-white text-indigo-600 shadow-sm'
                  : 'text-slate-500 hover:bg-white/70 hover:text-slate-700'
              }`}
            >
              <Info className="h-4 w-4" />
              关于
            </button>
          </nav>

          {/* 内容 */}
          <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto p-5">
            {tab === 'connection' ? (
              <div className="space-y-5">
                {/* 三步说明 */}
                <section className="rounded-2xl border border-indigo-100 bg-indigo-50/60 p-4">
                  <h3 className="text-xs font-semibold text-indigo-700">三步接入</h3>
                  <ol className="mt-3 space-y-2.5">
                    {STEPS.map((step, index) => (
                      <li key={step.title} className="flex items-start gap-2.5">
                        <span className="mt-px flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-indigo-500 text-[10px] font-semibold text-white">
                          {index + 1}
                        </span>
                        <div className="min-w-0 text-[12px] leading-relaxed text-slate-600">
                          <span className="font-medium text-slate-700">{step.title}：</span>
                          {step.body}
                        </div>
                      </li>
                    ))}
                  </ol>
                </section>

                {/* Bridge 列表 */}
                <section>
                  <div className="mb-2 flex items-center justify-between">
                    <h3 className="text-xs font-semibold text-slate-600">Bridge（电脑连接）</h3>
                    <span className="text-[11px] text-slate-400">
                      {bridges.filter((bridge) => bridge.online).length}/{bridges.length} 在线
                    </span>
                  </div>

                  <div className="space-y-2">
                    {bridges.map((bridge) => (
                      <div
                        key={bridge.id}
                        className="rounded-xl border border-slate-200 bg-white p-3 transition hover:border-slate-300"
                      >
                        <div className="flex items-center gap-2">
                          <span
                            title={bridge.online ? '在线' : '离线'}
                            className={`h-2 w-2 shrink-0 rounded-full ${
                              bridge.online ? 'animate-pulse-dot bg-emerald-500' : 'bg-slate-300'
                            }`}
                          />
                          <span className="min-w-0 flex-1 truncate text-sm font-medium text-slate-700">
                            {bridge.name}
                          </span>
                          <span
                            className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium ${
                              bridge.online ? 'bg-emerald-50 text-emerald-600' : 'bg-slate-100 text-slate-500'
                            }`}
                          >
                            {bridge.online ? '在线' : '离线'}
                          </span>
                          <button
                            type="button"
                            title="删除 Bridge"
                            onClick={() => void handleDelete(bridge)}
                            className="rounded-lg p-1.5 text-slate-400 transition hover:bg-rose-50 hover:text-rose-500"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>

                        <div className="mt-2 flex items-center gap-2">
                          <div className="flex min-w-0 flex-1 items-center gap-1.5 rounded-lg bg-slate-50 px-2 py-1.5">
                            <span className="shrink-0 text-[10px] font-medium text-slate-400">Token</span>
                            <code className="min-w-0 flex-1 truncate font-mono text-[11px] text-slate-600">
                              {revealedTokens[bridge.id] ?? maskToken(bridge.last4)}
                            </code>
                            {revealedTokens[bridge.id] ? (
                              <button
                                type="button"
                                title="复制 Token"
                                onClick={() =>
                                  void handleCopy(revealedTokens[bridge.id], `token-${bridge.id}`, 'Token 已复制')
                                }
                                className="shrink-0 rounded p-0.5 text-slate-400 transition hover:text-slate-600"
                              >
                                {copiedKey === `token-${bridge.id}` ? (
                                  <Check className="h-3.5 w-3.5 text-emerald-500" />
                                ) : (
                                  <Copy className="h-3.5 w-3.5" />
                                )}
                              </button>
                            ) : (
                              <button
                                type="button"
                                title="轮换 Token（旧 Token 5 分钟后失效）"
                                onClick={() => void handleRotate(bridge)}
                                disabled={rotatingId === bridge.id}
                                className="shrink-0 rounded p-0.5 text-slate-400 transition hover:text-slate-600 disabled:opacity-50"
                              >
                                <RefreshCw
                                  className={`h-3.5 w-3.5 ${rotatingId === bridge.id ? 'animate-spin' : ''}`}
                                />
                              </button>
                            )}
                          </div>
                          <button
                            type="button"
                            disabled={!revealedTokens[bridge.id]}
                            title={
                              revealedTokens[bridge.id]
                                ? '复制启动命令'
                                : '请先轮换 Token 获取完整令牌'
                            }
                            onClick={() =>
                              void handleCopy(
                                launchCommand(bridge, revealedTokens[bridge.id]),
                                `launch-${bridge.id}`,
                                '启动命令已复制',
                              )
                            }
                            className="flex shrink-0 items-center gap-1 rounded-lg border border-indigo-200 bg-indigo-50 px-2.5 py-1.5 text-[11px] font-medium text-indigo-600 transition hover:border-indigo-300 hover:bg-indigo-100 disabled:cursor-not-allowed disabled:opacity-50"
                          >
                            {copiedKey === `launch-${bridge.id}` ? (
                              <Check className="h-3 w-3" />
                            ) : (
                              <Copy className="h-3 w-3" />
                            )}
                            复制启动命令
                          </button>
                        </div>

                        <p
                          title={launchCommand(bridge, revealedTokens[bridge.id])}
                          className="mt-1.5 truncate font-mono text-[10px] leading-relaxed text-slate-400"
                        >
                          {launchCommand(bridge, revealedTokens[bridge.id])}
                        </p>
                      </div>
                    ))}

                    {bridges.length === 0 && (
                      <div className="rounded-xl border border-dashed border-slate-200 bg-slate-50/60 px-3 py-6 text-center text-xs text-slate-400">
                        还没有 Bridge，先新建一个
                      </div>
                    )}

                    <label className="flex items-center gap-2 text-[11px] text-slate-500">
                      <input
                        type="checkbox"
                        checked={sendOnEnter}
                        onChange={(event) => setSendOnEnter(event.target.checked)}
                        className="h-4 w-4 rounded border-slate-300 text-indigo-600"
                      />
                      回车发送（关闭后 Enter 换行，适合手机软键盘）
                    </label>

                    {isNativeApp() ? (
                      <div className="flex items-center justify-between gap-3 rounded-xl border border-slate-200 bg-slate-50/60 px-3 py-2.5">
                        <div className="min-w-0">
                          <p className="flex items-center gap-1.5 text-[12px] font-medium text-slate-700">
                            <Bell className="h-3.5 w-3.5 text-indigo-500" />
                            后台通知（Android 前台服务）
                          </p>
                          <p className="mt-0.5 text-[10px] leading-relaxed text-slate-400">
                            {nativeSync
                              ? nativeSyncConnected
                                ? '已连接 Hub · 锁屏保持连接'
                                : `重连中${nativeSyncError ? `：${nativeSyncError}` : ''}`
                              : '未启用 · 需要保持 Tailscale 连接'}
                          </p>
                          {nativeSyncLastEventAt > 0 && (
                            <p className="mt-1 text-[10px] text-emerald-600">
                              最近事件：{new Date(nativeSyncLastEventAt).toLocaleTimeString()}
                            </p>
                          )}
                        </div>
                        <div className="flex shrink-0 items-center gap-1.5">
                          {nativeSync && (
                            <button
                              type="button"
                              onClick={() => void testNativeSync()}
                              className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-[11px] font-medium text-slate-500 transition hover:text-indigo-600"
                            >
                              测试
                            </button>
                          )}
                          <button
                            type="button"
                            disabled={nativeSyncBusy}
                            onClick={() => void (nativeSync ? disableNativeSync() : enableNativeSync())}
                            className={`rounded-lg border px-2.5 py-1.5 text-[11px] font-medium transition disabled:opacity-50 ${
                              nativeSync
                                ? 'border-slate-200 bg-white text-slate-500 hover:text-rose-500'
                                : 'border-indigo-200 bg-indigo-50 text-indigo-600 hover:bg-indigo-100'
                            }`}
                          >
                            {nativeSyncBusy ? '处理中…' : nativeSync ? '关闭通知' : '开启通知'}
                          </button>
                        </div>
                      </div>
                    ) : (
                      <div className="flex items-center justify-between gap-3 rounded-xl border border-slate-200 bg-slate-50/60 px-3 py-2.5">
                        <div className="min-w-0">
                          <p className="flex items-center gap-1.5 text-[12px] font-medium text-slate-700">
                            <Bell className="h-3.5 w-3.5 text-indigo-500" />
                            系统通知
                          </p>
                          <p className="mt-0.5 text-[10px] leading-relaxed text-slate-400">
                            锁屏 / 后台时接收 Agent 回复与审批提醒（需要 HTTPS）
                          </p>
                          {pushError ? (
                            <p className="mt-1 text-[10px] leading-relaxed text-rose-500">{pushError}</p>
                          ) : !pushSupported ? (
                            <p className="mt-1 text-[10px] leading-relaxed text-amber-600">
                              当前浏览器不支持；请用 Chrome / Edge / Safari 打开，不要在微信内打开
                            </p>
                          ) : (
                            <p className={`mt-1 text-[10px] ${pushEnabled ? 'text-emerald-600' : 'text-slate-400'}`}>
                              {pushEnabled ? '已订阅系统通知' : '未订阅'}
                            </p>
                          )}
                        </div>
                        <div className="flex shrink-0 items-center gap-1.5">
                          {pushEnabled && (
                            <button
                              type="button"
                              disabled={pushBusy}
                              onClick={() => void testPush()}
                              className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-[11px] font-medium text-slate-500 transition hover:text-indigo-600 disabled:opacity-50"
                            >
                              测试
                            </button>
                          )}
                          <button
                            type="button"
                            disabled={pushBusy}
                            onClick={() => void (pushEnabled ? disablePush() : enablePush())}
                            className={`rounded-lg border px-2.5 py-1.5 text-[11px] font-medium transition disabled:opacity-50 ${
                              pushEnabled
                                ? 'border-slate-200 bg-white text-slate-500 hover:text-rose-500'
                                : 'border-indigo-200 bg-indigo-50 text-indigo-600 hover:bg-indigo-100'
                            }`}
                          >
                            {pushBusy ? '处理中…' : pushEnabled ? '关闭通知' : '开启通知'}
                          </button>
                        </div>
                      </div>
                    )}
                  </div>

                  {/* 新建 Bridge */}
                  <div className="mt-2 flex items-center gap-2">
                    <input
                      value={bridgeName}
                      onChange={(event) => setBridgeName(event.target.value)}
                      maxLength={40}
                      placeholder="新建 Bridge，例如：我的电脑"
                      className="min-w-0 flex-1 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-sm text-slate-800 outline-none transition placeholder:text-slate-400 focus:border-indigo-300 focus:bg-white focus:ring-2 focus:ring-indigo-100"
                    />
                    <button
                      type="button"
                      onClick={() => void handleCreate()}
                      disabled={creating}
                      className="flex shrink-0 items-center gap-1 rounded-xl bg-gradient-to-r from-indigo-500 to-violet-500 px-3 py-2 text-xs font-medium text-white shadow-sm transition hover:brightness-110 active:scale-95 disabled:cursor-not-allowed disabled:opacity-60"
                    >
                      {creating ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Plus className="h-3.5 w-3.5" />}
                      新建 Bridge
                    </button>
                  </div>
                </section>

                {/* Tailscale 提示 */}
                <section className="rounded-2xl border border-slate-200 bg-slate-50/80 p-4">
                  <h3 className="flex items-center gap-1.5 text-xs font-semibold text-slate-600">
                    <Network className="h-3.5 w-3.5 text-slate-400" />
                    手机访问（Tailscale）
                  </h3>
                  <p className="mt-2 text-[11px] leading-relaxed text-slate-500">
                    手机通过{' '}
                    <code className="break-all rounded bg-white px-1 py-0.5 font-mono text-[10px] text-slate-600">
                      http://&lt;Tailscale IP&gt;:8787
                    </code>{' '}
                    访问；如需 PWA / 通知等 HTTPS 能力，可执行{' '}
                    <code className="break-all rounded bg-white px-1 py-0.5 font-mono text-[10px] text-slate-600">
                      tailscale serve https / http://localhost:8787
                    </code>{' '}
                    后用 https 域名访问。
                  </p>
                </section>
              </div>
            ) : tab === 'proactive' ? (
              <div className="space-y-5">
                <div className="flex items-start gap-3 rounded-2xl border border-teal-100 bg-teal-50/60 p-4">
                  <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-teal-500 to-emerald-600 text-white shadow-sm">
                    <Sparkles className="h-4 w-4" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <h3 className="text-sm font-semibold text-teal-800">主动提醒</h3>
                    <p className="mt-1 text-[11px] leading-relaxed text-teal-700/80">
                      总助在检查点或事件触发时判断是否值得打扰您。跨房间写操作仍只会生成行动提案，需您批准。
                    </p>
                  </div>
                </div>

                {proactiveError && (
                  <div className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-600">
                    {proactiveError}
                  </div>
                )}

                {!proactiveSettings && proactiveLoading && (
                  <div className="flex items-center justify-center py-12 text-slate-400">
                    <Loader2 className="h-6 w-6 animate-spin" />
                  </div>
                )}

                {proactiveSettings && (
                  <>
                    {/* 级别 */}
                    <section className="rounded-2xl border border-slate-200 bg-white p-4">
                      <h3 className="text-xs font-semibold text-slate-600">提醒级别</h3>
                      <div className="mt-2.5 grid gap-2 sm:grid-cols-3">
                        {LEVEL_OPTIONS.map((level) => {
                          const meta = LEVEL_META[level];
                          const active = proactiveSettings.level === level;
                          return (
                            <button
                              key={level}
                              type="button"
                              disabled={proactiveBusy}
                              onClick={() => void patchProactive({ level }, `已切换到「${meta.label}」`)}
                              className={`rounded-xl border px-3 py-2.5 text-left transition disabled:opacity-60 ${
                                active
                                  ? `${meta.badge} ring-1 ring-teal-300`
                                  : 'border-slate-200 bg-white text-slate-500 hover:border-slate-300'
                              }`}
                            >
                              <div className="flex items-center justify-between">
                                <span className="text-[13px] font-semibold">{meta.label}</span>
                                {active && <Check className="h-3.5 w-3.5" />}
                              </div>
                              <p className="mt-0.5 text-[10.5px] leading-relaxed opacity-80">{meta.desc}</p>
                            </button>
                          );
                        })}
                      </div>
                    </section>

                    {/* 静默时段 */}
                    <section className="rounded-2xl border border-slate-200 bg-white p-4">
                      <div className="flex items-center justify-between">
                        <h3 className="flex items-center gap-1.5 text-xs font-semibold text-slate-600">
                          <Timer className="h-3.5 w-3.5 text-slate-400" />
                          静默时段
                        </h3>
                        <label className="flex cursor-pointer items-center gap-1.5 text-[11px] text-slate-500">
                          <input
                            type="checkbox"
                            checked={proactiveSettings.quietEnabled}
                            disabled={proactiveBusy}
                            onChange={(event) => void patchProactive({ quietEnabled: event.target.checked })}
                            className="h-3.5 w-3.5 accent-teal-500"
                          />
                          启用
                        </label>
                      </div>
                      <div className="mt-2.5 flex items-center gap-2">
                        <input
                          type="time"
                          value={proactiveSettings.quietStart}
                          disabled={proactiveBusy || !proactiveSettings.quietEnabled}
                          onChange={(event) => void patchProactive({ quietStart: event.target.value })}
                          className="rounded-lg border border-slate-200 bg-slate-50 px-2 py-1.5 text-[12px] text-slate-700 outline-none focus:border-teal-300 disabled:opacity-50"
                        />
                        <span className="text-[11px] text-slate-400">至</span>
                        <input
                          type="time"
                          value={proactiveSettings.quietEnd}
                          disabled={proactiveBusy || !proactiveSettings.quietEnabled}
                          onChange={(event) => void patchProactive({ quietEnd: event.target.value })}
                          className="rounded-lg border border-slate-200 bg-slate-50 px-2 py-1.5 text-[12px] text-slate-700 outline-none focus:border-teal-300 disabled:opacity-50"
                        />
                        <label className="ml-auto flex cursor-pointer items-center gap-1.5 text-[11px] text-slate-500">
                          <input
                            type="checkbox"
                            checked={proactiveSettings.allowP0BypassQuiet}
                            disabled={proactiveBusy}
                            onChange={(event) => void patchProactive({ allowP0BypassQuiet: event.target.checked })}
                            className="h-3.5 w-3.5 accent-rose-500"
                          />
                          P0 可突破静默
                        </label>
                      </div>
                      <p className="mt-1.5 text-[10.5px] leading-relaxed text-slate-400">
                        静默期间只收集不推送，恢复后按未读汇总。
                      </p>
                    </section>

                    {/* 检查点 */}
                    <section className="rounded-2xl border border-slate-200 bg-white p-4">
                      <h3 className="text-xs font-semibold text-slate-600">检查点（每天主动巡视）</h3>
                      <div className="mt-2.5 flex flex-wrap gap-1.5">
                        {CHECKPOINT_PRESETS.map((time) => {
                          const active = proactiveSettings.checkpoints.includes(time);
                          return (
                            <button
                              key={time}
                              type="button"
                              disabled={proactiveBusy}
                              onClick={() => toggleCheckpoint(time)}
                              className={`rounded-lg border px-2.5 py-1 text-[11.5px] font-medium transition disabled:opacity-60 ${
                                active
                                  ? 'border-teal-300 bg-teal-50 text-teal-700'
                                  : 'border-slate-200 bg-white text-slate-500 hover:border-slate-300'
                              }`}
                            >
                              {time}
                            </button>
                          );
                        })}
                      </div>
                      <div className="mt-2 flex items-center gap-2">
                        <input
                          type="time"
                          value={customCheckpoint}
                          onChange={(event) => setCustomCheckpoint(event.target.value)}
                          className="rounded-lg border border-slate-200 bg-slate-50 px-2 py-1.5 text-[12px] text-slate-700 outline-none focus:border-teal-300"
                        />
                        <button
                          type="button"
                          onClick={addCustomCheckpoint}
                          disabled={proactiveBusy}
                          className="flex items-center gap-1 rounded-lg border border-teal-200 bg-teal-50 px-2.5 py-1.5 text-[11.5px] font-medium text-teal-700 transition hover:bg-teal-100 disabled:opacity-60"
                        >
                          <Plus className="h-3 w-3" />
                          添加
                        </button>
                      </div>
                      {proactiveSettings.checkpoints.length > 0 && (
                        <p className="mt-2 text-[10.5px] text-slate-400">
                          当前：{proactiveSettings.checkpoints.join('、')}
                        </p>
                      )}
                    </section>

                    {/* 每日主动问候 */}
                    <section className="rounded-2xl border border-emerald-200 bg-emerald-50/40 p-4">
                      <h3 className="text-xs font-semibold text-emerald-700">每日主动问候</h3>
                      <label className="mt-2.5 flex items-start gap-2 text-[11.5px] leading-relaxed text-slate-600">
                        <input
                          type="checkbox"
                          checked={proactiveSettings.greetingEnabled}
                          disabled={proactiveBusy}
                          onChange={(event) =>
                            void patchProactive(
                              { greetingEnabled: event.target.checked },
                              event.target.checked ? '已开启每日问候' : '已关闭每日问候',
                            )
                          }
                          className="mt-0.5 h-4 w-4 rounded border-slate-300 text-emerald-600"
                        />
                        <span>
                          开启每日主动问候
                          <span className="mt-0.5 block text-[10.5px] text-slate-400">
                            结合「用户画像」、到期承诺和最近关注；遵守静默时段与频率上限。
                          </span>
                        </span>
                      </label>
                      <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                        {(proactiveSettings.greetingTimes ?? ['09:00', '21:00']).map((time) => (
                          <button
                            key={time}
                            type="button"
                            disabled={proactiveBusy}
                            onClick={() => removeGreetingTime(time)}
                            title="移除这个问候时间"
                            className="rounded-lg border border-emerald-200 bg-white px-2.5 py-1.5 text-[11.5px] font-medium text-emerald-700 transition hover:bg-emerald-50 disabled:opacity-60"
                          >
                            {time} ×
                          </button>
                        ))}
                      </div>
                      <div className="mt-2 flex items-center gap-2">
                        <input
                          type="time"
                          value={customGreeting}
                          onChange={(event) => setCustomGreeting(event.target.value)}
                          className="rounded-lg border border-slate-200 bg-slate-50 px-2 py-1.5 text-[12px] text-slate-700 outline-none focus:border-emerald-300"
                        />
                        <button
                          type="button"
                          onClick={addGreetingTime}
                          disabled={proactiveBusy}
                          className="flex items-center gap-1 rounded-lg border border-emerald-200 bg-white px-2.5 py-1.5 text-[11.5px] font-medium text-emerald-700 transition hover:bg-emerald-50 disabled:opacity-60"
                        >
                          <Plus className="h-3 w-3" />
                          添加时间
                        </button>
                      </div>
                    </section>

                    {/* 闲聊模式 */}
                    <section className="rounded-2xl border border-sky-200 bg-sky-50/40 p-4">
                      <h3 className="text-xs font-semibold text-sky-700">闲聊模式</h3>
                      <label className="mt-2.5 flex items-start gap-2 text-[11.5px] leading-relaxed text-slate-600">
                        <input
                          type="checkbox"
                          checked={proactiveSettings.companionEnabled}
                          disabled={proactiveBusy}
                          onChange={(event) =>
                            void patchProactive(
                              { companionEnabled: event.target.checked },
                              event.target.checked ? '已开启闲聊模式' : '已关闭闲聊模式',
                            )
                          }
                          className="mt-0.5 h-4 w-4 rounded border-slate-300 text-sky-600"
                        />
                        <span>
                          让总助自己找话题
                          <span className="mt-0.5 block text-[10.5px] text-slate-400">
                            总助会经本机 CLI 真实生成一句话，像朋友一样偶尔发来；静默时段、连续多次没回复或总助离线时不会打扰。
                          </span>
                        </span>
                      </label>
                      <div className="mt-2.5 flex items-center gap-2">
                        <span className="text-[11px] text-slate-500">每天最多</span>
                        <select
                          value={proactiveSettings.companionPerDay}
                          disabled={proactiveBusy}
                          onChange={(event) =>
                            void patchProactive(
                              { companionPerDay: Number(event.target.value) },
                              '闲聊频率已保存',
                            )
                          }
                          className="rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-[12px] text-slate-700 outline-none focus:border-sky-300"
                        >
                          <option value={1}>1 次</option>
                          <option value={2}>2 次</option>
                          <option value={3}>3 次</option>
                        </select>
                        <button
                          type="button"
                          disabled={proactiveBusy || !proactiveSettings.companionEnabled}
                          onClick={() => void handleTestCompanion()}
                          className="ml-auto rounded-lg border border-sky-200 bg-white px-2.5 py-1.5 text-[11.5px] font-medium text-sky-600 transition hover:bg-sky-50 disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          现在试一条
                        </button>
                      </div>
                    </section>

                    {/* 定期报告 */}
                    <section className="rounded-2xl border border-violet-200 bg-violet-50/40 p-4">
                      <h3 className="text-xs font-semibold text-violet-700">定期报告</h3>
                      <label className="mt-2.5 flex items-start gap-2 text-[11.5px] leading-relaxed text-slate-600">
                        <input
                          type="checkbox"
                          checked={proactiveSettings.reportEnabled}
                          disabled={proactiveBusy}
                          onChange={(event) =>
                            void patchProactive(
                              { reportEnabled: event.target.checked },
                              event.target.checked ? '已开启定期报告' : '已关闭定期报告',
                            )
                          }
                          className="mt-0.5 h-4 w-4 rounded border-slate-300 text-violet-600"
                        />
                        <span>
                          每周 / 每月自动生成运行报告
                          <span className="mt-0.5 block text-[10.5px] text-slate-400">
                            报告发到总部，包含消息量、成功率、平均耗时、房间 / Agent Top 与失败原因。
                          </span>
                        </span>
                      </label>
                      <div className="mt-3 space-y-2">
                        <div className="flex items-center gap-2">
                          <span className="w-12 text-[11px] text-slate-500">周报</span>
                          <select
                            value={proactiveSettings.weeklyReportDay}
                            disabled={proactiveBusy || !proactiveSettings.reportEnabled}
                            onChange={(event) =>
                              void patchProactive({ weeklyReportDay: Number(event.target.value) }, '周报时间已保存')
                            }
                            className="rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-[12px] text-slate-700 outline-none focus:border-violet-300 disabled:opacity-50"
                          >
                            {['周日', '周一', '周二', '周三', '周四', '周五', '周六'].map((label, index) => (
                              <option key={label} value={index}>
                                {label}
                              </option>
                            ))}
                          </select>
                          <input
                            type="time"
                            value={proactiveSettings.weeklyReportTime}
                            disabled={proactiveBusy || !proactiveSettings.reportEnabled}
                            onChange={(event) => {
                              if (event.target.value) {
                                void patchProactive({ weeklyReportTime: event.target.value }, '周报时间已保存');
                              }
                            }}
                            className="rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-[12px] text-slate-700 outline-none focus:border-violet-300 disabled:opacity-50"
                          />
                        </div>
                        <div className="flex items-center gap-2">
                          <span className="w-12 text-[11px] text-slate-500">月报</span>
                          <span className="text-[11px] text-slate-500">每月</span>
                          <input
                            type="number"
                            min={1}
                            max={28}
                            value={proactiveSettings.monthlyReportDay}
                            disabled={proactiveBusy || !proactiveSettings.reportEnabled}
                            onChange={(event) =>
                              void patchProactive(
                                { monthlyReportDay: Number(event.target.value) },
                                '月报时间已保存',
                              )
                            }
                            className="w-16 rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-[12px] text-slate-700 outline-none focus:border-violet-300 disabled:opacity-50"
                          />
                          <span className="text-[11px] text-slate-500">日</span>
                          <input
                            type="time"
                            value={proactiveSettings.monthlyReportTime}
                            disabled={proactiveBusy || !proactiveSettings.reportEnabled}
                            onChange={(event) => {
                              if (event.target.value) {
                                void patchProactive({ monthlyReportTime: event.target.value }, '月报时间已保存');
                              }
                            }}
                            className="rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-[12px] text-slate-700 outline-none focus:border-violet-300 disabled:opacity-50"
                          />
                        </div>
                      </div>
                    </section>

                    {/* 预算与用量 */}
                    <section className="rounded-2xl border border-slate-200 bg-white p-4">
                      <h3 className="text-xs font-semibold text-slate-600">每日预算</h3>
                      <div className="mt-2.5 flex items-center gap-2">
                        <span className="text-[11px] text-slate-500">Token 上限</span>
                        <input
                          type="number"
                          min={0}
                          step={1000}
                          value={proactiveSettings.dailyTokenBudget}
                          disabled={proactiveBusy}
                          onChange={(event) => {
                            const value = Number(event.target.value);
                            if (!Number.isFinite(value) || value < 0) return;
                            setProactiveSettings((prev) => (prev ? { ...prev, dailyTokenBudget: value } : prev));
                          }}
                          onBlur={(event) => {
                            const value = Number(event.target.value);
                            if (Number.isFinite(value) && value >= 0 && value !== proactiveStatus?.dailyTokenBudget) {
                              void patchProactive({ dailyTokenBudget: value }, '预算已保存');
                            }
                          }}
                          className="w-28 rounded-lg border border-slate-200 bg-slate-50 px-2 py-1.5 text-[12px] text-slate-700 outline-none focus:border-teal-300"
                        />
                        {proactiveStatus && (
                          <span className="text-[10.5px] text-slate-400">
                            今日已用 {formatTokens(proactiveStatus.todayTokens)} / {formatTokens(proactiveStatus.dailyTokenBudget)}
                            · 已投递 {proactiveStatus.todaySent} 条
                          </span>
                        )}
                      </div>
                      <div className="mt-2.5 flex items-center gap-2">
                        <span className="text-[11px] text-slate-500">每小时上限</span>
                        <input
                          type="number"
                          min={1}
                          max={100}
                          value={proactiveSettings.maxPerHour}
                          disabled={proactiveBusy}
                          onChange={(event) => {
                            const value = Number(event.target.value);
                            if (!Number.isFinite(value) || value < 1) return;
                            setProactiveSettings((prev) => (prev ? { ...prev, maxPerHour: value } : prev));
                          }}
                          onBlur={(event) => {
                            const value = Number(event.target.value);
                            if (Number.isFinite(value) && value >= 1) {
                              void patchProactive({ maxPerHour: value }, '每小时上限已保存');
                            }
                          }}
                          className="w-20 rounded-lg border border-slate-200 bg-slate-50 px-2 py-1.5 text-[12px] text-slate-700 outline-none focus:border-teal-300"
                        />
                        <span className="text-[10.5px] text-slate-400">条 / 小时</span>
                      </div>
                    </section>

                    {/* 暂停 / 现在检查 */}
                    <section className="flex flex-wrap items-center gap-2 rounded-2xl border border-slate-200 bg-white p-4">
                      <button
                        type="button"
                        onClick={() => void togglePaused()}
                        disabled={proactiveBusy}
                        className={`flex items-center gap-1.5 rounded-xl px-3 py-2 text-[12px] font-medium transition disabled:opacity-60 ${
                          proactiveSettings.paused
                            ? 'bg-teal-500 text-white hover:bg-teal-600'
                            : 'border border-slate-200 bg-white text-slate-600 hover:bg-slate-50'
                        }`}
                      >
                        {proactiveSettings.paused ? <Square className="h-3.5 w-3.5" /> : <Timer className="h-3.5 w-3.5" />}
                        {proactiveSettings.paused ? '恢复主动提醒' : '暂停主动提醒'}
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleEvaluateNow()}
                        disabled={evaluating}
                        className="flex items-center gap-1.5 rounded-xl border border-teal-200 bg-teal-50 px-3 py-2 text-[12px] font-medium text-teal-700 transition hover:bg-teal-100 disabled:opacity-60"
                      >
                        {evaluating ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
                        现在检查
                      </button>
                      {proactiveStatus?.quiet && (
                        <span className="rounded-full border border-slate-200 bg-slate-50 px-2 py-1 text-[10.5px] text-slate-500">
                          静默中
                        </span>
                      )}
                      {proactiveSettings.paused && (
                        <span className="rounded-full border border-amber-200 bg-amber-50 px-2 py-1 text-[10.5px] text-amber-600">
                          已暂停
                        </span>
                      )}
                      <p className="w-full text-[10.5px] leading-relaxed text-slate-400">
                        暂停只静音推送，仍会收集关注项；手动检查受服务端限流（约 5 分钟一次）。
                      </p>
                    </section>

                    {/* 每房间可读性 */}
                    <section className="rounded-2xl border border-slate-200 bg-white p-4">
                      <h3 className="text-xs font-semibold text-slate-600">房间可读性</h3>
                      <p className="mt-1 text-[10.5px] leading-relaxed text-slate-400">
                        关闭后总助不会读取该房间内容，也不会为其生成提醒。
                      </p>
                      <div className="mt-2.5 space-y-1.5">
                        {(proactiveRooms.length ? proactiveRooms : storeRooms).map((room) => (
                          <div
                            key={room.id}
                            className="flex items-center gap-2 rounded-xl border border-slate-200 bg-slate-50/60 px-3 py-2"
                          >
                            <span className="min-w-0 flex-1 truncate text-[12px] text-slate-700">{room.title}</span>
                            {room.kind === 'global' && (
                              <span className="shrink-0 rounded-full border border-teal-200 bg-teal-50 px-1.5 py-0.5 text-[9.5px] text-teal-700">
                                总部
                              </span>
                            )}
                            <button
                              type="button"
                              disabled={roomBusyId === room.id}
                              onClick={() => void toggleRoomReadable(room)}
                              className={`relative h-5 w-9 shrink-0 rounded-full transition disabled:opacity-60 ${
                                room.readable ? 'bg-teal-500' : 'bg-slate-300'
                              }`}
                              title={room.readable ? '总助可读' : '总助不可读'}
                            >
                              <span
                                className={`absolute top-0.5 h-4 w-4 rounded-full bg-white shadow transition-all ${
                                  room.readable ? 'left-[1.125rem]' : 'left-0.5'
                                }`}
                              />
                            </button>
                          </div>
                        ))}
                        {!proactiveRooms.length && !proactiveLoading && (
                          <div className="rounded-xl border border-dashed border-slate-200 px-3 py-6 text-center text-[11px] text-slate-400">
                            还没有房间
                          </div>
                        )}
                      </div>
                    </section>
                  </>
                )}
              </div>
            ) : (
              <div className="space-y-5">
                <section>
                  <h3 className="flex items-center gap-1.5 text-sm font-semibold text-slate-800">
                    <Plug className="h-4 w-4 text-indigo-500" />
                    Agent 群
                  </h3>
                  <p className="mt-2 text-[12px] leading-relaxed text-slate-500">
                    自托管的即时通讯中枢：手机或电脑浏览器与本机的 CLI Agent
                    （Claude Code / Codex / kscc / DeepSeek Harness）在同一个房间聊天，消息通过电脑上的
                    Bridge 启动子进程执行，输出流式回传。
                  </p>
                </section>

                <section>
                  <h3 className="mb-2 text-xs font-semibold text-slate-600">能力</h3>
                  <ul className="grid grid-cols-2 gap-2">
                    {CAPABILITIES.map((item) => (
                      <li
                        key={item.title}
                        className="flex items-start gap-2 rounded-xl border border-slate-200 bg-white p-2.5"
                      >
                        <span className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-indigo-50 text-indigo-500">
                          {item.icon}
                        </span>
                        <span className="min-w-0">
                          <span className="block text-[12px] font-medium text-slate-700">{item.title}</span>
                          <span className="mt-0.5 block text-[11px] leading-relaxed text-slate-400">
                            {item.desc}
                          </span>
                        </span>
                      </li>
                    ))}
                  </ul>
                </section>

                <section className="rounded-2xl border border-indigo-100 bg-indigo-50/40 p-4">
                  <h3 className="flex items-center gap-1.5 text-xs font-semibold text-indigo-700">
                    <ShieldCheck className="h-3.5 w-3.5" />
                    AI 权限
                  </h3>
                  <p className="mt-2 text-[11px] leading-relaxed text-slate-500">
                    每个 Agent 单独设置权限等级、审批策略与执行限制，权限参数随命令一起交给 CLI 执行。
                  </p>

                  <ul className="mt-2.5 space-y-1.5">
                    <li className="flex items-start gap-2 text-[11px] leading-relaxed text-slate-600">
                      <span className="mt-px shrink-0 rounded-full border border-slate-200 bg-white px-1.5 py-0.5 text-[10px] font-medium text-slate-500">
                        只读
                      </span>
                      <span>只能读取与规划，不修改文件</span>
                    </li>
                    <li className="flex items-start gap-2 text-[11px] leading-relaxed text-slate-600">
                      <span className="mt-px shrink-0 rounded-full border border-indigo-100 bg-white px-1.5 py-0.5 text-[10px] font-medium text-indigo-600">
                        可改工作区
                      </span>
                      <span>允许编辑当前工作目录的文件（默认）</span>
                    </li>
                    <li className="flex items-start gap-2 text-[11px] leading-relaxed text-slate-600">
                      <span className="mt-px shrink-0 rounded-full border border-rose-100 bg-white px-1.5 py-0.5 text-[10px] font-medium text-rose-600">
                        完全信任
                      </span>
                      <span>不限制，自动跳过 CLI 确认，仅在隔离目录使用</span>
                    </li>
                  </ul>

                  <p className="mt-2.5 text-[11px] leading-relaxed text-slate-500">
                    审批策略：从不审批 / 高风险审批（默认，命中风险关键词先暂停）/ 每次审批，可在房间内批准或拒绝。
                  </p>
                  <p className="mt-1 text-[11px] leading-relaxed text-slate-500">
                    Hub 侧限制：单次执行默认超时 30 分钟、输出上限 512 KB，超限自动终止。
                  </p>

                  <p className="mt-2.5 rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-2 text-[11px] leading-relaxed text-amber-700">
                    提醒：Hub 不能沙箱化任意 shell 命令，权限参数由 CLI 自身执行，务必只添加可信命令。
                  </p>
                </section>

                <section className="rounded-2xl border border-amber-200 bg-amber-50/80 p-4">
                  <h3 className="flex items-center gap-1.5 text-xs font-semibold text-amber-700">
                    <ShieldCheck className="h-3.5 w-3.5" />
                    安全提示
                  </h3>
                  <p className="mt-2 text-[11px] leading-relaxed text-amber-700/90">
                    Bridge Token 仅保存在本机数据库，不会上传到任何第三方；请勿将 Hub
                    直接暴露在公网，建议通过 Tailscale 等私有网络访问。
                  </p>
                </section>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
