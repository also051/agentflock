/**
 * Agent 群 · 全局状态
 * 房间 / 成员 / 运行 / 消息 / 面板开关，全部不可变更新。
 */
import { create } from 'zustand';
import type {
  Agent,
  AgentSessionInfo,
  Attachment,
  AttentionItem,
  Bridge,
  Clarification,
  Message,
  PermissionRequest,
  PermissionScope,
  ProactiveStatus,
  QuoteRef,
  Room,
  Run,
  ServerEvent,
} from '@shared/types';
import { api, getHubBase, isNativeApp } from './api';
import { ForegroundSync } from './native';

/** 单条消息最多 4 张图片（与服务端一致） */
const MAX_ATTACHMENTS = 4;
/** 单张图片上限 10 MB */
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

const IMAGE_TYPE_HINT = '只支持图片文件（PNG / JPG / WebP / GIF）';

export interface AppState {
  rooms: Room[];
  activeRoomId: string | null;
  room: Room | null;
  agents: Agent[];
  bridges: Bridge[];
  runs: Run[];
  /** 待审批的运行（按创建时间倒序，由 runs 派生） */
  pendingApprovals: Run[];
  /** 房间内待处理的工具级授权请求（按创建时间正序） */
  permissions: PermissionRequest[];
  /** 房间内待回答的澄清提问（按创建时间正序） */
  clarifications: Clarification[];
  messages: Message[];
  draft: string;
  /** 回车是否发送；手机默认关闭（Enter 换行） */
  sendOnEnter: boolean;
  setSendOnEnter: (value: boolean) => void;
  quote: QuoteRef | null;
  /** 待发送的图片（已上传，最多 4 张） */
  pendingAttachments: Attachment[];
  /** 当前消息列表最旧一条的游标（createdAt_id），用于向前翻页 */
  messageCursor: string | null;
  hasMoreMessages: boolean;
  loadingOlder: boolean;
  /** 是否有图片正在上传 */
  uploading: boolean;
  /** 上传进度 0–100；null 表示未上传 */
  uploadProgress: number | null;
  toast: string | null;
  settingsOpen: boolean;
  membersOpen: boolean;
  sidebarOpen: boolean;
  /** 总部总览弹窗 */
  overviewOpen: boolean;
  /** 长期记忆面板 */
  memoryOpen: boolean;
  /** 行动提案 / 信任中心 */
  proposalOpen: boolean;
  /** 待处理提案数（侧栏未读提醒） */
  proposalPending: number;
  /** 主动提醒面板 */
  proactiveOpen: boolean;
  /** 运行统计面板 */
  statsOpen: boolean;
  /** 未读提醒数（open / delivered），来自 /global/proactive/status */
  proactiveUnread: number;
  /** 主动引擎运行状态（暂停 / 静默 / 今日用量） */
  proactiveStatus: ProactiveStatus | null;
  /** 待处理关注项（open / delivered / snoozed，按优先级排序） */
  proactiveItems: AttentionItem[];
  /** 会话（--resume）列表：含滚动摘要状态，供「长期记忆 → 会话」与成员卡片共享 */
  sessions: AgentSessionInfo[];
  /** 浏览器客户端 ID（已读游标用） */
  clientId: string;
  unreadByRoom: Record<string, number>;
  unreadTotal: number;
  pushEnabled: boolean;
  pushBusy: boolean;
  pushSupported: boolean;
  pushError: string | null;
  nativeSync: boolean;
  nativeSyncBusy: boolean;
  nativeSyncConnected: boolean;
  nativeSyncError: string;
  nativeSyncLastEventAt: number;
  refreshUnread: () => Promise<void>;
  markRoomRead: (roomId: string, messageId: string) => Promise<void>;
  enablePush: () => Promise<void>;
  disablePush: () => Promise<void>;
  testPush: () => Promise<void>;
  refreshNativeSync: () => Promise<void>;
  enableNativeSync: () => Promise<void>;
  disableNativeSync: () => Promise<void>;
  testNativeSync: () => Promise<void>;
  loading: boolean;
  connected: boolean;

  init: () => Promise<void>;
  selectRoom: (id: string) => Promise<void>;
  createRoom: (title?: string) => Promise<void>;
  deleteRoom: (id: string) => Promise<void>;
  send: (content: string, quote?: QuoteRef | null, agentId?: string | null) => Promise<void>;
  stopRun: (runId: string) => Promise<void>;
  approveRun: (runId: string, decision: 'approve' | 'deny') => Promise<void>;
  decidePermission: (
    requestId: string,
    decision: 'allow' | 'deny',
    scope?: PermissionScope,
  ) => Promise<void>;
  /** 回答秘书的澄清提问；卡片由 clarification_update 事件移除 */
  answerClarification: (clarificationId: string, answer: string) => Promise<void>;
  setDraft: (text: string) => void;
  setQuote: (quote: QuoteRef | null) => void;
  /** 校验并上传图片，成功后追加到待发送列表 */
  addAttachments: (files: File[]) => Promise<void>;
  removeAttachment: (id: string) => void;
  clearAttachments: () => void;
  setSettingsOpen: (open: boolean) => void;
  setMembersOpen: (open: boolean) => void;
  setSidebarOpen: (open: boolean) => void;
  setOverviewOpen: (open: boolean) => void;
  setMemoryOpen: (open: boolean) => void;
  setProposalOpen: (open: boolean) => void;
  refreshProposalPending: () => Promise<void>;
  setProactiveOpen: (open: boolean) => void;
  setStatsOpen: (open: boolean) => void;
  /** 拉取主动引擎状态（徽章未读数 / 暂停 / 静默 / 今日用量） */
  refreshProactiveStatus: () => Promise<void>;
  /** 拉取待处理关注项（关注 Tab / 总部卡片区共享） */
  refreshProactiveItems: () => Promise<void>;
  /** 提醒稍后（15 分钟 / 1 小时 / 明天），写入 feedback 用于降频 */
  snooze: (itemId: string, minutes: number) => Promise<void>;
  /** 确认收到：关闭提醒，承诺类同时标记完成 */
  acknowledge: (itemId: string) => Promise<void>;
  /** 忽略提醒（写入 feedback，服务端据此降频） */
  dismiss: (itemId: string) => Promise<void>;
  /** 重新拉取房间列表（提案创建房间后刷新侧栏） */
  reloadRooms: () => Promise<void>;
  /** 拉取会话列表（含滚动摘要状态）；成功后合并保留本地更新的摘要 */
  refreshSessions: () => Promise<void>;
  /** 手动压缩上下文：成功后刷新会话（摘要由 SSE 广播） */
  compactSession: (agentId: string, roomId: string) => Promise<void>;
  showToast: (text: string) => void;
  refreshRoom: () => Promise<void>;
  /** 向前翻页，加载更早的消息 */
  loadOlderMessages: () => Promise<void>;
  /** 取消正在进行的图片上传 */
  cancelUpload: () => void;
  upsertAgent: (agent: Agent) => void;
  removeAgent: (id: string) => void;
  upsertRun: (run: Run) => void;
}

let closeEvents: (() => void) | null = null;
let uploadAbort: AbortController | null = null;
let toastTimer: ReturnType<typeof setTimeout> | null = null;
let initStarted = false;
let selectSeq = 0;
/**
 * 已提示过的决策 id：同一条 P0/P1 提醒只 toast 一次。
 * 服务端可能因重连重放 SSE，这里做去重；上限防止无限增长。
 */
const toastedDecisions = new Set<string>();
const TOASTED_LIMIT = 500;

function markToasted(key: string): boolean {
  if (toastedDecisions.has(key)) return false;
  toastedDecisions.add(key);
  if (toastedDecisions.size > TOASTED_LIMIT) {
    const first = toastedDecisions.values().next();
    if (!first.done) toastedDecisions.delete(first.value);
  }
  return true;
}

function errorText(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  return '操作失败，请稍后重试';
}

function sortRooms(rooms: Room[]): Room[] {
  return [...rooms].sort((a, b) => b.updatedAt - a.updatedAt);
}

function sortRuns(runs: Run[]): Run[] {
  return [...runs].sort((a, b) => b.createdAt - a.createdAt);
}

function sortPermissions(list: PermissionRequest[]): PermissionRequest[] {
  return [...list].sort((a, b) => a.createdAt - b.createdAt);
}

/** 只保留待处理的权限请求；非 pending 视为已结束，从列表移除 */
function upsertPermission(list: PermissionRequest[], request: PermissionRequest): PermissionRequest[] {
  const rest = list.filter((item) => item.id !== request.id);
  if (request.status !== 'pending') return rest;
  return sortPermissions([...rest, request]);
}

function sortClarifications(list: Clarification[]): Clarification[] {
  return [...list].sort((a, b) => a.createdAt - b.createdAt);
}

/** 只保留待回答的澄清提问；已回答 / 已过期视为结束，从列表移除 */
function upsertClarification(list: Clarification[], clarification: Clarification): Clarification[] {
  const rest = list.filter((item) => item.id !== clarification.id);
  if (clarification.status !== 'pending') return rest;
  return sortClarifications([...rest, clarification]);
}

/** 详情里的澄清提问只保留待回答的（服务端已过滤，这里再兜底） */
function pendingClarifications(detail: Clarification[] | undefined): Clarification[] {
  return sortClarifications((detail ?? []).filter((item) => item.status === 'pending'));
}

/**
 * 合并会话列表：以服务端为准，但保留本地更新的摘要。
 * 一次过期刷新（先于 SSE 发起、后于 SSE 返回）不应把刚压缩好的摘要覆盖掉。
 */
function mergeSessions(local: AgentSessionInfo[], incoming: AgentSessionInfo[]): AgentSessionInfo[] {
  const localMap = new Map(local.map((item) => [`${item.agentId}:${item.roomId}`, item]));
  return incoming.map((item) => {
    const prev = localMap.get(`${item.agentId}:${item.roomId}`);
    if (prev && (prev.summaryUpdatedAt ?? 0) > (item.summaryUpdatedAt ?? 0)) {
      return {
        ...item,
        summary: prev.summary,
        summaryUpdatedAt: prev.summaryUpdatedAt,
        summaryUpToMessageId: prev.summaryUpToMessageId,
        summaryAttempts: prev.summaryAttempts,
      };
    }
    return item;
  });
}

/** session_summary_update 只带摘要字段，就地更新对应会话（压缩后 session_id 清空） */
function applySessionSummary(
  sessions: AgentSessionInfo[],
  event: { agentId: string; roomId: string; summary: string; updatedAt: number },
): AgentSessionInfo[] {
  return sessions.map((item) =>
    item.agentId === event.agentId && item.roomId === event.roomId
      ? {
          ...item,
          summary: event.summary,
          summaryUpdatedAt: event.updatedAt,
          summaryAttempts: 0,
          sessionId: '',
          updatedAt: event.updatedAt,
        }
      : item,
  );
}

/** 同步派生待审批列表（runs 已按创建时间倒序） */
function withPending(runs: Run[]): Pick<AppState, 'runs' | 'pendingApprovals'> {
  return { runs, pendingApprovals: runs.filter((run) => run.status === 'pending_approval') };
}

/** 按 id 插入或替换消息，保持时间顺序 */
function insertMessage(list: Message[], message: Message): Message[] {
  const index = list.findIndex((item) => item.id === message.id);
  if (index >= 0) {
    const next = [...list];
    next[index] = message;
    return next;
  }
  const next = [...list, message];
  next.sort((a, b) => a.createdAt - b.createdAt);
  return next;
}

function appendDelta(list: Message[], messageId: string, text: string): Message[] {
  let found = false;
  const next = list.map((item) => {
    if (item.id !== messageId) return item;
    found = true;
    return { ...item, content: item.content + text };
  });
  return found ? next : list;
}

function oldestCursor(messages: Message[]): string | null {
  if (!messages.length) return null;
  const oldest = messages[0];
  return `${oldest.createdAt}_${oldest.id}`;
}

function getClientId(): string {
  if (typeof window === 'undefined') return 'server';
  const key = 'agent-group:client-id';
  let id = window.localStorage.getItem(key);
  if (!id) {
    id = typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`;
    window.localStorage.setItem(key, id);
  }
  return id;
}

function urlBase64ToUint8Array(base64: string): Uint8Array {
  const padding = '='.repeat((4 - (base64.length % 4)) % 4);
  const raw = atob((base64 + padding).replace(/-/g, '+').replace(/_/g, '/'));
  const output = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) output[i] = raw.charCodeAt(i);
  return output;
}

export const useStore = create<AppState>()((set, get) => {
  const pushToast = (text: string): void => {
    if (toastTimer) clearTimeout(toastTimer);
    set({ toast: text });
    toastTimer = setTimeout(() => {
      set({ toast: null });
      toastTimer = null;
    }, 3000);
  };

  const closeSource = (): void => {
    if (!closeEvents) return;
    closeEvents();
    closeEvents = null;
  };

  const upsertRun = (run: Run): void => {
    set((state) => {
      // 切换房间后，旧房间的响应不能写进当前房间
      if (run.roomId !== state.activeRoomId) return {};
      return withPending(sortRuns([run, ...state.runs.filter((item) => item.id !== run.id)]));
    });
  };

  const upsertAgent = (agent: Agent): void => {
    set((state) => ({
      agents: state.agents.some((item) => item.id === agent.id)
        ? state.agents.map((item) => (item.id === agent.id ? agent : item))
        : [...state.agents, agent],
    }));
  };

  const resyncActiveRoom = async (): Promise<void> => {
    const id = get().activeRoomId;
    if (!id) return;
    try {
      const [detail, messages] = await Promise.all([api.getRoom(id), api.listMessages(id, 300)]);
      if (get().activeRoomId !== id) return;
      set({
        room: detail.room,
        agents: detail.agents,
        bridges: detail.bridges,
        ...withPending(sortRuns(detail.runs)),
        permissions: sortPermissions(detail.permissions),
        clarifications: pendingClarifications(detail.clarifications),
        messages,
        messageCursor: oldestCursor(messages),
        hasMoreMessages: messages.length >= 300,
      });
    } catch {
      // 网络仍不可用时保持现状，等待下一次重连
    }
  };

  const applyEvent = (event: ServerEvent): void => {
    switch (event.type) {
      case 'message_start':
        set((state) => ({
          messages: state.messages.some((item) => item.id === event.message.id)
            ? state.messages
            : [...state.messages, event.message],
        }));
        break;
      case 'delta': {
        const current = get().messages;
        const next = appendDelta(current, event.messageId, event.text);
        if (next === current) void resyncActiveRoom();
        else set({ messages: next });
        break;
      }
      case 'message_end': {
        const roomId = event.message.roomId;
        set((state) => ({
          messages: insertMessage(state.messages, event.message),
          unreadByRoom:
            roomId === state.activeRoomId
              ? state.unreadByRoom
              : { ...state.unreadByRoom, [roomId]: (state.unreadByRoom[roomId] ?? 0) + 1 },
          unreadTotal:
            roomId === state.activeRoomId ? state.unreadTotal : state.unreadTotal + 1,
        }));
        if (roomId === get().activeRoomId) void get().markRoomRead(roomId, event.message.id);
        break;
      }
      case 'run_update':
        upsertRun(event.run);
        break;
      case 'agent_update':
        upsertAgent(event.agent);
        break;
      case 'agent_removed':
        set((state) => ({
          agents: state.agents.filter((item) => item.id !== event.agentId),
          room:
            state.room && state.room.defaultAgentId === event.agentId
              ? { ...state.room, defaultAgentId: null }
              : state.room,
        }));
        break;
      case 'permission_request':
        set((state) => ({ permissions: upsertPermission(state.permissions, event.request) }));
        break;
      case 'permission_update':
        set((state) => ({ permissions: upsertPermission(state.permissions, event.request) }));
        break;
      case 'clarification_request':
      case 'clarification_update':
        set((state) => ({
          clarifications: upsertClarification(state.clarifications, event.clarification),
        }));
        break;
      case 'room_update':
        set((state) => ({
          room: state.room && state.room.id === event.room.id ? event.room : state.room,
          rooms: sortRooms(
            state.rooms.some((item) => item.id === event.room.id)
              ? state.rooms.map((item) => (item.id === event.room.id ? event.room : item))
              : [event.room, ...state.rooms],
          ),
        }));
        break;
      case 'proposal_request':
        pushToast(`📋 新的行动提案：${event.proposal.rationale || '等待您批准'}`);
        void get().refreshProposalPending();
        break;
      case 'proposal_update':
        void get().refreshProposalPending();
        break;
      case 'trust_update':
        break;
      case 'attention_update':
        // 关注项新增或状态变化：本地 upsert，未读数由服务端计算
        set((state) => {
          const rest = state.proactiveItems.filter((item) => item.id !== event.item.id);
          const active = event.item.status === 'open' || event.item.status === 'delivered' || event.item.status === 'snoozed';
          return {
            proactiveItems: active
              ? [...rest, event.item].sort((a, b) => {
                  if (a.priority !== b.priority) return a.priority < b.priority ? -1 : 1;
                  return b.lastSeenAt - a.lastSeenAt;
                })
              : rest,
          };
        });
        break;
      case 'proactive_message': {
        const { item, decisionId } = event;
        // 主动消息只落总部；当前正在看该房间时插入一条 system 消息
        const roomId = item.roomId;
        if (roomId && roomId === get().activeRoomId) {
          set((state) => {
            // 服务端投递的真实消息也带 decisionId，避免重复插入
            if (state.messages.some((message) => message.meta?.decisionId === (decisionId ?? item.decisionId))) {
              return {};
            }
            const message: Message = {
              id: `proactive:${decisionId ?? item.decisionId ?? item.id}`,
              roomId,
              senderType: 'system',
              senderId: null,
              senderName: '总助',
              content: item.detail || item.title,
              kind: 'system',
              runId: null,
              quote: null,
              attachments: [],
              meta: { proactive: true, attentionId: item.id, decisionId, priority: item.priority },
              createdAt: item.lastSeenAt || item.createdAt || Date.now(),
            };
            return { messages: insertMessage(state.messages, message) };
          });
        }
        // 同步关注项列表
        set((state) => ({
          proactiveItems: state.proactiveItems.some((entry) => entry.id === item.id)
            ? state.proactiveItems.map((entry) => (entry.id === item.id ? item : entry))
            : [item, ...state.proactiveItems],
        }));
        // P0/P1 才推送 toast，且同一决策只提示一次
        if ((item.priority === 'P0' || item.priority === 'P1') && markToasted(decisionId ?? item.id)) {
          pushToast(`${item.priority === 'P0' ? '🔴' : '🟠'} ${item.title}`);
        }
        break;
      }
      case 'proactive_status':
        set({
          proactiveStatus: event.status,
          proactiveUnread: event.status.unread,
        });
        break;
      case 'message_deleted':
        set((state) => ({
          messages: state.messages.filter((message) => message.id !== event.messageId),
        }));
        break;
      case 'session_summary_update':
        // 压缩成功：就地更新摘要与更新时间（session_id 已由服务端清空）
        set((state) => ({ sessions: applySessionSummary(state.sessions, event) }));
        break;
      case 'resync':
        void resyncActiveRoom();
        break;
      case 'error':
        pushToast(event.message || '服务端错误');
        break;
      default:
        break;
    }
  };

  let eventOpened = false;
  const GLOBAL_EVENTS = new Set<string>([
    'proposal_request',
    'proposal_update',
    'trust_update',
    'attention_update',
    'proactive_message',
    'proactive_status',
    'session_summary_update',
    'message_deleted',
    'room_update',
    'error',
  ]);

  const subscribe = (roomId: string): void => {
    closeSource();
    eventOpened = false;
    const globalRoomId = get().rooms.find((room) => room.kind === 'global')?.id;
    const rooms = [roomId, globalRoomId].filter((id): id is string => Boolean(id));
    closeEvents = api.events(rooms, {
      onEvent: (event, eventRoomId) => {
        if (event.type === 'resync') {
          void resyncActiveRoom();
          return;
        }
        if (eventRoomId && eventRoomId !== get().activeRoomId) {
          // 非当前房间：只处理全局状态，不把别的房间的消息/成员写进当前列表。
          if (event.type === 'message_end') {
            set((state) => ({
              unreadByRoom: {
                ...state.unreadByRoom,
                [event.message.roomId]: (state.unreadByRoom[event.message.roomId] ?? 0) + 1,
              },
              unreadTotal: state.unreadTotal + 1,
            }));
            return;
          }
          if (GLOBAL_EVENTS.has(event.type)) applyEvent(event);
          return;
        }
        applyEvent(event);
      },
      onOpen: () => {
        set({ connected: true });
        if (eventOpened) void resyncActiveRoom();
        eventOpened = true;
      },
      onError: () => set({ connected: false }),
    });
  };

  return {
    rooms: [],
    activeRoomId: null,
    room: null,
    agents: [],
    bridges: [],
    runs: [],
    pendingApprovals: [],
    permissions: [],
    clarifications: [],
    messages: [],
    draft: '',
    sendOnEnter:
      typeof window === 'undefined'
        ? true
        : window.localStorage.getItem('agent-group:send-on-enter') === null
          ? !window.matchMedia('(pointer: coarse)').matches
          : window.localStorage.getItem('agent-group:send-on-enter') === '1',
    quote: null,
    pendingAttachments: [],
    messageCursor: null,
    hasMoreMessages: false,
    loadingOlder: false,
    uploading: false,
    uploadProgress: null,
    toast: null,
    settingsOpen: false,
    membersOpen: false,
    sidebarOpen: false,
    overviewOpen: false,
    memoryOpen: false,
    proposalOpen: false,
    proposalPending: 0,
    proactiveOpen: false,
    statsOpen: false,
    proactiveUnread: 0,
    proactiveStatus: null,
    proactiveItems: [],
    sessions: [],
    clientId: getClientId(),
    unreadByRoom: {},
    unreadTotal: 0,
    pushEnabled: false,
    pushBusy: false,
    pushSupported:
      typeof window !== 'undefined' &&
      window.isSecureContext &&
      'serviceWorker' in navigator &&
      'PushManager' in window &&
      'Notification' in window,
    pushError: null,
    nativeSync: false,
    nativeSyncBusy: false,
    nativeSyncConnected: false,
    nativeSyncError: '',
    nativeSyncLastEventAt: 0,
    loading: false,
    connected: false,

    init: async () => {
      if (initStarted) return;
      initStarted = true;
      set({ loading: true });
      try {
        let rooms = await api.listRooms();
        if (!rooms.length) {
          const created = await api.createRoom('Agent 群');
          rooms = [created];
        }
        const bridges = await api.listBridges();
        const sorted = sortRooms(rooms);
        set({ rooms: sorted, bridges });
        void get().refreshProposalPending();
        void get().refreshProactiveStatus();
        void get().refreshUnread();
        if ('serviceWorker' in navigator) {
          void navigator.serviceWorker.ready
            .then((registration) => registration.pushManager.getSubscription())
            .then(async (subscription) => {
              if (!subscription) return;
              set({ pushEnabled: true });
              // 服务端数据库可能重建过：用现有订阅重新同步一次
              await api.subscribePush(subscription.toJSON()).catch(() => {});
            })
            .catch(() => {});
        }
        if (isNativeApp()) {
          void get().refreshNativeSync();
          const hub = getHubBase();
          if (hub) {
            void ForegroundSync.start({ hubUrl: hub })
              .then(() => {
                set({ nativeSync: true });
                void get().refreshNativeSync();
              })
              .catch(() => {});
          }
        }
        const params = new URLSearchParams(window.location.search);
        const targetRoom = params.get('room');
        const first = (targetRoom ? sorted.find((room) => room.id === targetRoom) : null) ?? sorted[0];
        if (first) await get().selectRoom(first.id);
        if (targetRoom) window.history.replaceState({}, '', window.location.pathname);
      } catch (err) {
        pushToast(`无法连接服务端：${errorText(err)}`);
      } finally {
        set({ loading: false });
        initStarted = false;
      }
    },

    selectRoom: async (id) => {
      if (!id) return;
      const seq = ++selectSeq;
      closeSource();
      set({
        activeRoomId: id,
        loading: true,
        connected: false,
        room: null,
        agents: [],
        ...withPending([]),
        permissions: [],
        clarifications: [],
        messages: [],
        quote: null,
        pendingAttachments: [],
      });
      try {
        const [detail, messages] = await Promise.all([api.getRoom(id), api.listMessages(id, 300)]);
        if (seq !== selectSeq) return;
        set({
          room: detail.room,
          agents: detail.agents,
          bridges: detail.bridges,
          ...withPending(sortRuns(detail.runs)),
          permissions: sortPermissions(detail.permissions),
          clarifications: pendingClarifications(detail.clarifications),
          messages,
          messageCursor: oldestCursor(messages),
          hasMoreMessages: messages.length >= 300,
        });
        if (messages.length) void get().markRoomRead(id, messages[messages.length - 1].id);
        subscribe(id);
      } catch (err) {
        if (seq !== selectSeq) return;
        pushToast(errorText(err));
      } finally {
        if (seq === selectSeq) set({ loading: false });
      }
    },

    createRoom: async (title) => {
      try {
        const room = await api.createRoom(title?.trim() || '新的群聊');
        set((state) => ({
          rooms: sortRooms([room, ...state.rooms.filter((item) => item.id !== room.id)]),
          sidebarOpen: false,
        }));
        await get().selectRoom(room.id);
      } catch (err) {
        pushToast(errorText(err));
      }
    },

    deleteRoom: async (id) => {
      try {
        await api.deleteRoom(id);
        const remaining = get().rooms.filter((item) => item.id !== id);
        if (get().activeRoomId === id) {
          closeSource();
          set({
            rooms: remaining,
            activeRoomId: null,
            room: null,
            agents: [],
            ...withPending([]),
            permissions: [],
            clarifications: [],
            messages: [],
            quote: null,
            pendingAttachments: [],
            connected: false,
          });
          const next = remaining[0];
          if (next) await get().selectRoom(next.id);
        } else {
          set({ rooms: remaining });
        }
      } catch (err) {
        pushToast(errorText(err));
      }
    },

    send: async (content, quote = null, agentId = null) => {
      const roomId = get().activeRoomId;
      const text = content.trim();
      const attachments = get().pendingAttachments;
      const attachmentIds = attachments.map((item) => item.id);
      // 允许内容为空但有图片：由服务端补充默认指令
      if (!roomId || (!text && !attachmentIds.length)) return;
      if (!get().agents.length) {
        pushToast('还没有可用成员，请先添加 Agent');
        return;
      }
      set({ draft: '', quote: null, pendingAttachments: [] });
      try {
        const result = await api.sendMessage(roomId, {
          content: text,
          quote: quote ?? null,
          agentId: agentId ?? null,
          attachmentIds,
        });
        // 切换房间后忽略旧房间的响应
        if (get().activeRoomId !== roomId) return;
        set((state) => ({
          messages: insertMessage(state.messages, result.message),
          agents: state.agents.some((item) => item.id === result.agent.id)
            ? state.agents.map((item) => (item.id === result.agent.id ? result.agent : item))
            : state.agents,
        }));
        upsertRun(result.run);
      } catch (err) {
        if (get().activeRoomId !== roomId) return;
        pushToast(errorText(err));
        // 发送失败时把内容和图片还给用户，避免丢失
        set((state) => ({
          draft: state.draft ? state.draft : text,
          quote: state.draft ? state.quote : quote ?? null,
          pendingAttachments: state.pendingAttachments.length ? state.pendingAttachments : attachments,
        }));
      }
    },

    stopRun: async (runId) => {
      try {
        const run = await api.stopRun(runId);
        if (run) upsertRun(run);
      } catch (err) {
        pushToast(errorText(err));
      }
    },

    approveRun: async (runId, decision) => {
      try {
        const run = await api.approveRun(runId, decision);
        if (run) upsertRun(run);
        pushToast(decision === 'approve' ? '已批准执行' : '已拒绝执行');
      } catch (err) {
        pushToast(errorText(err));
      }
    },

    decidePermission: async (requestId, decision, scope = 'once') => {
      try {
        const updated = await api.decidePermission(requestId, decision, scope);
        if (updated) {
          set((state) => ({ permissions: upsertPermission(state.permissions, updated) }));
        }
        pushToast(decision === 'allow' ? '已授权' : '已拒绝');
      } catch (err) {
        pushToast(errorText(err));
      }
    },

    answerClarification: async (clarificationId, answer) => {
      const roomId = get().activeRoomId;
      const text = answer.trim();
      if (!roomId || !text) return;
      try {
        const updated = await api.answerClarification(roomId, clarificationId, text);
        if (get().activeRoomId !== roomId) return;
        if (updated) {
          set((state) => ({ clarifications: upsertClarification(state.clarifications, updated) }));
        }
        pushToast('已回复');
      } catch (err) {
        if (get().activeRoomId !== roomId) return;
        pushToast(errorText(err));
      }
    },

    setDraft: (text) => set({ draft: text }),

    setSendOnEnter: (value) => {
      if (typeof window !== 'undefined') {
        window.localStorage.setItem('agent-group:send-on-enter', value ? '1' : '0');
      }
      set({ sendOnEnter: value });
    },
    setQuote: (quote) => set({ quote }),

    addAttachments: async (files) => {
      if (!files.length) return;
      const roomId = get().activeRoomId;
      if (!roomId) {
        pushToast('请先选择一个群聊');
        return;
      }
      if (get().uploading) {
        pushToast('图片正在上传，请稍候');
        return;
      }
      const images = files.filter((file) => file.type.startsWith('image/'));
      if (!images.length) {
        pushToast(IMAGE_TYPE_HINT);
        return;
      }
      const remaining = MAX_ATTACHMENTS - get().pendingAttachments.length;
      if (remaining <= 0) {
        pushToast(`最多只能添加 ${MAX_ATTACHMENTS} 张图片`);
        return;
      }
      const tooLarge = images.find((file) => file.size > MAX_ATTACHMENT_BYTES);
      if (tooLarge) {
        pushToast(`「${tooLarge.name}」超过 10 MB，请压缩后再上传`);
        return;
      }
      const selected = images.slice(0, remaining);
      if (images.length > remaining) {
        pushToast(`最多 ${MAX_ATTACHMENTS} 张图片，已添加前 ${remaining} 张`);
      }
      set({ uploading: true, uploadProgress: 0 });
      uploadAbort = new AbortController();
      try {
        const uploaded = await api.uploadImages(roomId, selected, {
          signal: uploadAbort.signal,
          onProgress: (percent) => set({ uploadProgress: percent }),
        });
        // 切换房间后不再写入旧的待发送列表
        if (get().activeRoomId !== roomId) return;
        set((state) => ({
          pendingAttachments: [...state.pendingAttachments, ...uploaded].slice(0, MAX_ATTACHMENTS),
        }));
      } catch (err) {
        if (!(err instanceof DOMException && err.name === 'AbortError')) {
          pushToast(errorText(err));
        }
      } finally {
        uploadAbort = null;
        set({ uploading: false, uploadProgress: null });
      }
    },

    removeAttachment: (id) =>
      set((state) => ({ pendingAttachments: state.pendingAttachments.filter((item) => item.id !== id) })),

    cancelUpload: () => {
      uploadAbort?.abort();
    },

    clearAttachments: () => set({ pendingAttachments: [] }),

    setSettingsOpen: (open) => set({ settingsOpen: open }),
    setMembersOpen: (open) => set({ membersOpen: open }),
    setSidebarOpen: (open) => set({ sidebarOpen: open }),
    setOverviewOpen: (open) => set({ overviewOpen: open }),
    setMemoryOpen: (open) => set({ memoryOpen: open }),
    setProposalOpen: (open) => set({ proposalOpen: open }),

    refreshProposalPending: async () => {
      try {
        const result = await api.listProposals('pending');
        set({ proposalPending: result.pending });
      } catch {
        // 徽章不是关键路径，失败时保持原值
      }
    },

    setProactiveOpen: (open) => set({ proactiveOpen: open }),

    setStatsOpen: (open) => set({ statsOpen: open }),

    refreshProactiveStatus: async () => {
      try {
        const status = await api.getProactiveStatus();
        set({ proactiveStatus: status, proactiveUnread: status.unread });
      } catch {
        // 徽章不是关键路径，失败时保持原值
      }
    },

    refreshProactiveItems: async () => {
      try {
        const result = await api.globalAttention();
        const items = Array.isArray(result?.items) ? result.items : [];
        set({
          proactiveItems: [...items]
            .filter(
              (item) =>
                item.status === 'open' || item.status === 'delivered' || item.status === 'snoozed',
            )
            .sort((a, b) => {
              if (a.priority !== b.priority) return a.priority < b.priority ? -1 : 1;
              return b.lastSeenAt - a.lastSeenAt;
            }),
        });
      } catch {
        // 关注列表失败时保留旧值
      }
    },

    snooze: async (itemId, minutes) => {
      try {
        await api.submitFeedback(itemId, { action: 'snooze', minutes });
        pushToast(`已稍后 ${minutes} 分钟`);
        await get().refreshProactiveStatus();
        await get().refreshProactiveItems();
      } catch (err) {
        pushToast(errorText(err));
      }
    },

    dismiss: async (itemId) => {
      try {
        await api.submitFeedback(itemId, { action: 'ignore' });
        await get().refreshProactiveStatus();
        await get().refreshProactiveItems();
      } catch (err) {
        pushToast(errorText(err));
      }
    },

    acknowledge: async (itemId) => {
      try {
        await api.submitFeedback(itemId, { action: 'acknowledge' });
        pushToast('已收到，提醒已关闭');
        await get().refreshProactiveStatus();
        await get().refreshProactiveItems();
      } catch (err) {
        pushToast(errorText(err));
      }
    },

    reloadRooms: async () => {
      try {
        const rooms = await api.listRooms();
        set({ rooms: sortRooms(rooms) });
      } catch {
        // 静默失败，下一次操作会重新拉取
      }
    },

    refreshSessions: async () => {
      try {
        const incoming = await api.listAgentSessions();
        set((state) => ({ sessions: mergeSessions(state.sessions, incoming) }));
      } catch {
        // 会话列表不是关键路径，失败时保留旧值
      }
    },

    compactSession: async (agentId, roomId) => {
      try {
        await api.compactSession(agentId, roomId);
        pushToast('已开始压缩上下文，完成后会自动更新');
        // 维护运行异步完成；先拉一次兜底，最终摘要以 session_summary_update 为准
        await get().refreshSessions();
      } catch (err) {
        pushToast(errorText(err));
      }
    },

    showToast: (text) => pushToast(text),

    refreshUnread: async () => {
      try {
        const data = await api.getUnread(get().clientId);
        set({ unreadByRoom: data.rooms, unreadTotal: data.total });
      } catch {
        // 离线时保留本地未读数
      }
    },

    markRoomRead: async (roomId, messageId) => {
      try {
        await api.markRead(get().clientId, roomId, messageId);
        set((state) => {
          const count = state.unreadByRoom[roomId] ?? 0;
          const next = { ...state.unreadByRoom };
          delete next[roomId];
          return { unreadByRoom: next, unreadTotal: Math.max(0, state.unreadTotal - count) };
        });
      } catch {
        // 已读失败不阻塞聊天
      }
    },

    enablePush: async () => {
      if (get().pushBusy) return;
      if (!get().pushSupported) {
        const message = window.isSecureContext
          ? '当前浏览器不支持系统通知；请用 Chrome / Edge / Safari 打开，不要在微信内打开'
          : '系统通知需要 HTTPS；请通过 tailscale serve 的 HTTPS 地址访问';
        set({ pushError: message });
        pushToast(message);
        return;
      }
      set({ pushBusy: true, pushError: null });
      try {
        const permission = await Notification.requestPermission();
        if (permission !== 'granted') {
          const message = '通知权限未开启，请在浏览器 / 系统设置中允许通知';
          set({ pushError: message });
          pushToast(message);
          return;
        }
        const registration = await navigator.serviceWorker.ready;
        const { publicKey } = await api.getVapidPublicKey();
        const existing = await registration.pushManager.getSubscription();
        const subscription =
          existing ??
          (await registration.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: urlBase64ToUint8Array(publicKey) as BufferSource,
          }));
        await api.subscribePush(subscription.toJSON());
        set({ pushEnabled: true, pushError: null });
        pushToast('系统通知已开启');
      } catch (err) {
        const message = errorText(err);
        set({ pushError: message });
        pushToast(message);
      } finally {
        set({ pushBusy: false });
      }
    },

    disablePush: async () => {
      try {
        if ('serviceWorker' in navigator) {
          const registration = await navigator.serviceWorker.ready;
          const subscription = await registration.pushManager.getSubscription();
          if (subscription) {
            await api.unsubscribePush(subscription.endpoint);
            await subscription.unsubscribe();
          }
        }
        set({ pushEnabled: false, pushError: null });
        pushToast('系统通知已关闭');
      } catch (err) {
        pushToast(errorText(err));
      }
    },

    testPush: async () => {
      if (get().pushBusy) return;
      set({ pushBusy: true, pushError: null });
      try {
        const result = await api.testPush();
        if (result.sent > 0) {
          pushToast('测试通知已发送，请查看通知栏');
        } else {
          const message = result.errors[0] || '测试通知发送失败';
          set({ pushError: message });
          pushToast(message);
        }
      } catch (err) {
        const message = errorText(err);
        set({ pushError: message });
        pushToast(message);
      } finally {
        set({ pushBusy: false });
      }
    },

    refreshNativeSync: async () => {
      if (!isNativeApp()) return;
      try {
        const state = await ForegroundSync.isRunning();
        set({
          nativeSync: state.running,
          nativeSyncConnected: state.connected,
          nativeSyncError: state.lastError ?? '',
          nativeSyncLastEventAt: state.lastEventAt ?? 0,
        });
      } catch {
        // 插件未注册时忽略
      }
    },

    enableNativeSync: async () => {
      if (get().nativeSyncBusy) return;
      const hub = getHubBase();
      if (!hub) {
        pushToast('请先连接 Hub');
        return;
      }
      set({ nativeSyncBusy: true });
      try {
        await ForegroundSync.start({ hubUrl: hub });
        set({ nativeSync: true });
        pushToast('后台通知已开启；请在系统设置中允许通知');
      } catch (err) {
        pushToast(errorText(err));
      } finally {
        set({ nativeSyncBusy: false });
      }
    },

    disableNativeSync: async () => {
      set({ nativeSyncBusy: true });
      try {
        await ForegroundSync.stop();
        set({ nativeSync: false, nativeSyncConnected: false, nativeSyncError: '' });
        pushToast('后台通知已关闭');
      } catch (err) {
        pushToast(errorText(err));
      } finally {
        set({ nativeSyncBusy: false });
      }
    },

    testNativeSync: async () => {
      try {
        await ForegroundSync.testNotification();
        pushToast('已发送测试通知，请查看通知栏');
      } catch (err) {
        pushToast(errorText(err));
      }
    },

    refreshRoom: async () => {
      const id = get().activeRoomId;
      if (!id) return;
      try {
        const detail = await api.getRoom(id);
        set({
          room: detail.room,
          agents: detail.agents,
          bridges: detail.bridges,
          ...withPending(sortRuns(detail.runs)),
          permissions: sortPermissions(detail.permissions),
          clarifications: pendingClarifications(detail.clarifications),
        });
      } catch (err) {
        pushToast(errorText(err));
      }
    },

    loadOlderMessages: async () => {
      const id = get().activeRoomId;
      const cursor = get().messageCursor;
      if (!id || !cursor || get().loadingOlder) return;
      set({ loadingOlder: true });
      try {
        const page = await api.listMessagesPage(id, cursor, 50);
        if (get().activeRoomId !== id) return;
        set((state) => ({
          messages: [...page.messages, ...state.messages],
          messageCursor: page.nextCursor,
          hasMoreMessages: page.hasMore,
        }));
      } catch (err) {
        pushToast(errorText(err));
      } finally {
        set({ loadingOlder: false });
      }
    },

    upsertAgent,
    removeAgent: (id) =>
      set((state) => ({
        agents: state.agents.filter((item) => item.id !== id),
        room:
          state.room && state.room.defaultAgentId === id
            ? { ...state.room, defaultAgentId: null }
            : state.room,
      })),
    upsertRun,
  };
});
