/**
 * Agent 群 · REST / SSE 客户端
 * 契约与 server/routes.ts 完全一致。
 */
import type {
  ActionProposal,
  Agent,
  AgentInput,
  AgentSessionInfo,
  AgentStats,
  AnswerInput,
  Attachment,
  AttentionItem,
  Bridge,
  BridgeWithToken,
  Clarification,
  Commitment,
  CommitmentStatus,
  FailureStats,
  GlobalOverview,
  Memory,
  MemoryFilterInput,
  MemoryKind,
  MemoryScope,
  MemoryTombstone,
  Message,
  PermissionRequest,
  PermissionScope,
  ProactiveDecision,
  ProactiveFeedback,
  ProactiveFeedbackAction,
  ProactiveSettings,
  ProactiveSettingsPatch,
  ProactiveStatus,
  ProposalDecisionInput,
  Report,
  Room,
  RoomDetail,
  RoomStats,
  RoomSummary,
  Run,
  SendMessageInput,
  SequencedServerEvent,
  ServerEvent,
  StatsOverview,
  StatsRange,
  TimeseriesPoint,
  TrustGrant,
} from '@shared/types';

const HUB_BASE_KEY = 'agent-group:hub-base';

/** 原生壳 / Capacitor 环境（WebView 本地页面） */
export function isNativeApp(): boolean {
  if (typeof window === 'undefined') return false;
  const capacitor = (window as unknown as { Capacitor?: { isNativePlatform?: () => boolean } }).Capacitor;
  if (capacitor?.isNativePlatform?.()) return true;
  // Capacitor Android 默认把本地页面放在 https://localhost
  return window.location.protocol === 'https:' && window.location.hostname === 'localhost' && !window.location.port;
}

export function getHubBase(): string {
  if (typeof window === 'undefined') return '';
  return (window.localStorage.getItem(HUB_BASE_KEY) ?? '').trim().replace(/\/+$/, '');
}

export function setHubBase(value: string): void {
  if (typeof window === 'undefined') return;
  const normalized = value.trim().replace(/\/+$/, '');
  if (normalized) window.localStorage.setItem(HUB_BASE_KEY, normalized);
  else window.localStorage.removeItem(HUB_BASE_KEY);
}

function apiBase(): string {
  const hub = getHubBase();
  return hub ? `${hub}/api` : '/api';
}

interface ErrorPayload {
  error?: string;
  message?: string;
}

async function errorMessage(res: Response): Promise<string> {
  try {
    const data = (await res.json()) as ErrorPayload;
    if (data && typeof data === 'object') {
      return data.error || data.message || `请求失败（${res.status}）`;
    }
  } catch {
    // 响应体不是 JSON
  }
  return `请求失败（${res.status}）`;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (init?.body !== undefined && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const res = await fetch(`${apiBase()}${path}`, { ...init, headers });
  if (!res.ok) throw new Error(await errorMessage(res));
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  return (text ? JSON.parse(text) : undefined) as T;
}

export interface RoomEventsHandlers {
  onEvent: (event: ServerEvent, roomId?: string | null, seq?: number | null) => void;
  onOpen?: () => void;
  onError?: () => void;
}

export const api = {
  listRooms: (): Promise<Room[]> => request<Room[]>('/rooms'),

  createRoom: (title: string): Promise<Room> =>
    request<Room>('/rooms', { method: 'POST', body: JSON.stringify({ title }) }),

  getRoom: (id: string): Promise<RoomDetail> => request<RoomDetail>(`/rooms/${encodeURIComponent(id)}`),

  updateRoom: (
    id: string,
    patch: { title?: string; defaultAgentId?: string | null; readable?: boolean },
  ): Promise<Room> =>
    request<Room>(`/rooms/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),

  deleteRoom: async (id: string): Promise<void> => {
    await request<{ ok: boolean }>(`/rooms/${encodeURIComponent(id)}`, { method: 'DELETE' });
  },

  listMessages: (roomId: string, limit = 300): Promise<Message[]> =>
    request<Message[]>(`/rooms/${encodeURIComponent(roomId)}/messages?limit=${limit}`),

  listMessagesPage: (
    roomId: string,
    before: string | null,
    limit = 50,
  ): Promise<{ messages: Message[]; nextCursor: string | null; hasMore: boolean }> => {
    const query = new URLSearchParams({ limit: String(limit) });
    if (before) query.set('before', before);
    return request(`/rooms/${encodeURIComponent(roomId)}/messages/page?${query.toString()}`);
  },

  sendMessage: (
    roomId: string,
    input: SendMessageInput,
  ): Promise<{ message: Message; run: Run; agent: Agent }> =>
    request<{ message: Message; run: Run; agent: Agent }>(`/rooms/${encodeURIComponent(roomId)}/messages`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),

  /**
   * 上传图片：multipart/form-data，字段名 files（可多个）。
   * 不要手动设置 Content-Type，浏览器会带上 boundary。
   */
  uploadImages: async (
    roomId: string,
    files: File[],
    options: { onProgress?: (percent: number) => void; signal?: AbortSignal } = {},
  ): Promise<Attachment[]> => {
    if (!files.length) return [];
    const form = new FormData();
    for (const file of files) form.append('files', file);
    const url = `${apiBase()}/rooms/${encodeURIComponent(roomId)}/uploads`;
    if (typeof XMLHttpRequest === 'undefined') {
      const res = await fetch(url, { method: 'POST', body: form, signal: options.signal });
      if (!res.ok) throw new Error(await errorMessage(res));
      const data = (await res.json()) as Attachment[];
      return Array.isArray(data) ? data : [];
    }
    return new Promise<Attachment[]>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', url);
      xhr.withCredentials = true;
      xhr.upload.onprogress = (event) => {
        if (event.lengthComputable && event.total > 0) {
          options.onProgress?.(Math.round((event.loaded / event.total) * 100));
        }
      };
      xhr.onload = () => {
        if (xhr.status < 200 || xhr.status >= 300) {
          reject(new Error(`上传失败（${xhr.status}）`));
          return;
        }
        try {
          const data = JSON.parse(xhr.responseText) as Attachment[];
          resolve(Array.isArray(data) ? data : []);
        } catch {
          reject(new Error('上传响应解析失败'));
        }
      };
      xhr.onerror = () => reject(new Error('网络错误，上传失败'));
      xhr.onabort = () => reject(new DOMException('上传已取消', 'AbortError'));
      options.signal?.addEventListener('abort', () => xhr.abort(), { once: true });
      xhr.send(form);
    });
  },

  createAgent: (roomId: string, input: AgentInput): Promise<Agent> =>
    request<Agent>(`/rooms/${encodeURIComponent(roomId)}/agents`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),

  updateAgent: (id: string, input: Partial<AgentInput>): Promise<Agent> =>
    request<Agent>(`/agents/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(input),
    }),

  deleteAgent: async (id: string): Promise<void> => {
    await request<{ ok: boolean }>(`/agents/${encodeURIComponent(id)}`, { method: 'DELETE' });
  },

  listBridges: (): Promise<Bridge[]> => request<Bridge[]>('/bridges'),

  /** 总部总览：所有房间的运行/审批/在线概况 */
  globalOverview: (): Promise<GlobalOverview> => request<GlobalOverview>('/global/overview'),

  /** 需要用户关注的事项 */
  globalAttention: (): Promise<{ generatedAt: number; items: AttentionItem[] }> =>
    request<{ generatedAt: number; items: AttentionItem[] }>('/global/attention'),

  // ---------------- 主动引擎（Phase 3） ----------------
  /** 读取主动引擎配置（单行） */
  getProactiveSettings: (): Promise<ProactiveSettings> =>
    request<ProactiveSettings>('/global/proactive/settings'),

  /** 更新主动引擎配置（只传要改的字段） */
  updateProactiveSettings: (patch: ProactiveSettingsPatch): Promise<ProactiveSettings> =>
    request<ProactiveSettings>('/global/proactive/settings', {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),

  /** 主动引擎运行状态：暂停 / 静默 / 今日用量 / 未读数 */
  getProactiveStatus: (): Promise<ProactiveStatus> =>
    request<ProactiveStatus>('/global/proactive/status'),

  /** 决策日志（默认最近 50 条） */
  listProactiveDecisions: (limit = 50): Promise<ProactiveDecision[]> =>
    request<ProactiveDecision[]>(`/global/proactive/decisions?limit=${limit}`),

  /** 每日简报；传 date 时按天过滤，不传时返回最近 200 条 */
  listBriefings: (date?: string): Promise<ProactiveDecision[]> =>
    request<ProactiveDecision[]>(
      `/global/proactive/briefings${date ? `?date=${encodeURIComponent(date)}` : ''}`,
    ),

  /** 用户对提醒的反馈（用于学习降频） */
  submitFeedback: (
    attentionId: string,
    input: { action: ProactiveFeedbackAction; minutes?: number; note?: string },
  ): Promise<AttentionItem> =>
    request<AttentionItem>(`/global/attention/${encodeURIComponent(attentionId)}/feedback`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),

  /** 手动触发一次判断（服务端限流 1 次 / 5 分钟） */
  evaluateNow: (): Promise<{ queued: boolean; message: string }> =>
    request<{ queued: boolean; message: string }>('/global/proactive/evaluate', {
      method: 'POST',
      body: JSON.stringify({}),
    }),

  /** 暂停 / 恢复主动提醒（可带截止时间） */
  pauseProactive: (input: { paused: boolean; until?: number | null }): Promise<ProactiveSettings> =>
    request<ProactiveSettings>('/global/proactive/pause', {
      method: 'POST',
      body: JSON.stringify(input),
    }),

  /** 闲聊模式「现在试一条」：跳过时间窗，立即让总助生成一句话 */
  testCompanion: (): Promise<{ queued: boolean; message: string }> =>
    request<{ queued: boolean; message: string }>('/global/proactive/companion/test', {
      method: 'POST',
      body: JSON.stringify({}),
    }),

  /** 删除决策并清理投递消息 / 反馈 / 判断 prompt */
  deleteDecision: async (id: string): Promise<void> => {
    await request<{ ok: boolean }>(`/global/proactive/decisions/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  /** 房间「总助可读」开关（PATCH /rooms/:id readable） */
  updateRoomReadable: (id: string, readable: boolean): Promise<Room> =>
    request<Room>(`/rooms/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ readable }),
    }),

  // ---------------- 运行统计与报告 ----------------
  getStatsOverview: (range: StatsRange): Promise<StatsOverview> =>
    request<StatsOverview>(`/stats/overview?range=${range}`),

  getRoomStats: (range: StatsRange): Promise<RoomStats[]> =>
    request<RoomStats[]>(`/stats/rooms?range=${range}`),

  getAgentStats: (range: StatsRange): Promise<AgentStats[]> =>
    request<AgentStats[]>(`/stats/agents?range=${range}`),

  getFailureStats: (range: StatsRange): Promise<FailureStats[]> =>
    request<FailureStats[]>(`/stats/failures?range=${range}`),

  getTimeseries: (range: StatsRange): Promise<TimeseriesPoint[]> =>
    request<TimeseriesPoint[]>(`/stats/timeseries?range=${range}`),

  listReports: (kind: Report['kind'] | 'all' = 'all', limit = 50): Promise<{ reports: Report[] }> =>
    request<{ reports: Report[] }>(`/reports?kind=${kind}&limit=${limit}`),

  generateReport: (kind: Report['kind']): Promise<{ report: Report | null }> =>
    request<{ report: Report | null }>('/reports/generate', {
      method: 'POST',
      body: JSON.stringify({ kind }),
    }),

  // ---------------- 长期记忆 ----------------
  getMemorySettings: (): Promise<{ autoConfirmLowRisk: boolean }> =>
    request<{ autoConfirmLowRisk: boolean }>('/memory/settings'),

  updateMemorySettings: (input: {
    autoConfirmLowRisk: boolean;
  }): Promise<{ autoConfirmLowRisk: boolean }> =>
    request<{ autoConfirmLowRisk: boolean }>('/memory/settings', {
      method: 'PATCH',
      body: JSON.stringify(input),
    }),

  listMemories: (filter: MemoryFilterInput = {}): Promise<Memory[]> => {
    const params = new URLSearchParams();
    if (filter.q) params.set('q', filter.q);
    if (filter.kind && filter.kind !== 'all') params.set('kind', filter.kind);
    if (filter.status && filter.status !== 'all') params.set('status', filter.status);
    if (filter.scope && filter.scope !== 'all') params.set('scope', filter.scope);
    if (filter.limit) params.set('limit', String(filter.limit));
    const suffix = params.toString();
    return request<Memory[]>(`/memories${suffix ? `?${suffix}` : ''}`);
  },

  createMemory: (input: {
    content: string;
    kind?: MemoryKind;
    importance?: number;
    scope?: MemoryScope;
  }): Promise<{ memory: Memory; deduped: boolean }> =>
    request<{ memory: Memory; deduped: boolean }>('/memories', {
      method: 'POST',
      body: JSON.stringify(input),
    }),

  updateMemory: (
    id: string,
    input: { content?: string; kind?: MemoryKind; importance?: number },
  ): Promise<Memory> =>
    request<Memory>(`/memories/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(input),
    }),

  deleteMemory: async (id: string): Promise<Memory> =>
    request<Memory>(`/memories/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  restoreMemory: (id: string): Promise<Memory> =>
    request<Memory>(`/memories/${encodeURIComponent(id)}/restore`, { method: 'POST' }),

  confirmMemory: (id: string): Promise<Memory> =>
    request<Memory>(`/memories/${encodeURIComponent(id)}/confirm`, { method: 'POST' }),

  rejectMemory: (id: string, reason?: string): Promise<Memory> =>
    request<Memory>(`/memories/${encodeURIComponent(id)}/reject`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    }),

  listMemoryTombstones: (limit = 50): Promise<MemoryTombstone[]> =>
    request<MemoryTombstone[]>(`/memories/tombstones?limit=${limit}`),

  // ---------------- 承诺 / 摘要 ----------------
  listCommitments: (status: CommitmentStatus | 'all' = 'all'): Promise<Commitment[]> =>
    request<Commitment[]>(`/commitments?status=${encodeURIComponent(status)}`),

  createCommitment: (input: {
    content: string;
    owner?: string;
    dueAt?: string | null;
  }): Promise<Commitment> =>
    request<Commitment>('/commitments', { method: 'POST', body: JSON.stringify(input) }),

  closeCommitment: (id: string, status: 'done' | 'cancelled' = 'done'): Promise<Commitment> =>
    request<Commitment>(`/commitments/${encodeURIComponent(id)}/close`, {
      method: 'POST',
      body: JSON.stringify({ status }),
    }),

  listRoomSummaries: (): Promise<RoomSummary[]> => request<RoomSummary[]>('/room-summaries'),

  // ---------------- 提案 / 信任 ----------------
  listProposals: (status = 'all'): Promise<{ pending: number; proposals: ActionProposal[] }> =>
    request<{ pending: number; proposals: ActionProposal[] }>(
      `/proposals?status=${encodeURIComponent(status)}`,
    ),

  decideProposal: (id: string, input: ProposalDecisionInput): Promise<ActionProposal> =>
    request<ActionProposal>(`/proposals/${encodeURIComponent(id)}/decide`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),

  listTrustGrants: (): Promise<TrustGrant[]> => request<TrustGrant[]>('/trust'),

  revokeTrustGrant: (id: string): Promise<TrustGrant> =>
    request<TrustGrant>(`/trust/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  /** 会话列表（--resume）；传 roomId 时只返回该房间的会话 */
  listAgentSessions: (roomId?: string): Promise<AgentSessionInfo[]> =>
    request<AgentSessionInfo[]>(
      `/agent-sessions${roomId ? `?roomId=${encodeURIComponent(roomId)}` : ''}`,
    ),

  /**
   * 手动压缩上下文（滚动摘要）。
   * 服务端返回 202 表示维护运行已入队；10 分钟防抖 / 每日上限 / 连续失败会返回 429。
   */
  compactSession: (
    agentId: string,
    roomId: string,
  ): Promise<{ ok: boolean; runId: string; status: string }> =>
    request<{ ok: boolean; runId: string; status: string }>(
      `/agent-sessions/${encodeURIComponent(agentId)}/${encodeURIComponent(roomId)}/compact`,
      { method: 'POST', body: JSON.stringify({}) },
    ),

  resetAgentSession: async (agentId: string, roomId: string): Promise<void> => {
    await request<{ ok: boolean }>(
      `/agent-sessions/${encodeURIComponent(agentId)}/${encodeURIComponent(roomId)}`,
      { method: 'DELETE' },
    );
  },

  createBridge: (name: string): Promise<BridgeWithToken> =>
    request<BridgeWithToken>('/bridges', { method: 'POST', body: JSON.stringify({ name }) }),

  rotateBridge: (id: string): Promise<BridgeWithToken> =>
    request<BridgeWithToken>(`/bridges/${encodeURIComponent(id)}/rotate`, { method: 'POST' }),

  getVapidPublicKey: (): Promise<{ publicKey: string }> =>
    request<{ publicKey: string }>('/push/vapid-public-key'),

  subscribePush: (subscription: PushSubscriptionJSON): Promise<{ ok: boolean }> =>
    request<{ ok: boolean }>('/push/subscribe', {
      method: 'POST',
      body: JSON.stringify(subscription),
    }),

  unsubscribePush: (endpoint: string): Promise<{ ok: boolean }> =>
    request<{ ok: boolean }>('/push/subscribe', {
      method: 'DELETE',
      body: JSON.stringify({ endpoint }),
    }),

  testPush: (): Promise<{ subscriptions: number; sent: number; failed: number; errors: string[] }> =>
    request('/push/test', { method: 'POST' }),

  getUnread: (clientId: string): Promise<{ total: number; rooms: Record<string, number> }> =>
    request<{ total: number; rooms: Record<string, number> }>(
      `/unread?clientId=${encodeURIComponent(clientId)}`,
    ),

  markRead: (clientId: string, roomId: string, messageId: string): Promise<{ ok: boolean }> =>
    request<{ ok: boolean }>('/read', {
      method: 'POST',
      body: JSON.stringify({ clientId, roomId, messageId }),
    }),

  deleteBridge: async (id: string): Promise<void> => {
    await request<{ ok: boolean }>(`/bridges/${encodeURIComponent(id)}`, { method: 'DELETE' });
  },

  stopRun: (runId: string): Promise<Run> =>
    request<Run>(`/runs/${encodeURIComponent(runId)}/stop`, { method: 'POST' }),

  /** 审批：approve 放行 / deny 拒绝 */
  approveRun: (runId: string, decision: 'approve' | 'deny', reason?: string): Promise<Run> =>
    request<Run>(`/runs/${encodeURIComponent(runId)}/approve`, {
      method: 'POST',
      body: JSON.stringify(reason === undefined ? { decision } : { decision, reason }),
    }),

  /** 工具级授权：用户在聊天中允许 / 拒绝一次工具调用 */
  decidePermission: (
    requestId: string,
    decision: 'allow' | 'deny',
    scope?: PermissionScope,
    reason?: string,
  ): Promise<PermissionRequest> =>
    request<PermissionRequest>(`/permissions/${encodeURIComponent(requestId)}/decide`, {
      method: 'POST',
      body: JSON.stringify({ decision, scope, reason }),
    }),

  /** 回答秘书的澄清提问（Run 会解除阻塞继续执行） */
  answerClarification: (roomId: string, clarificationId: string, answer: string): Promise<Clarification> =>
    request<Clarification>(
      `/rooms/${encodeURIComponent(roomId)}/clarifications/${encodeURIComponent(clarificationId)}/answer`,
      {
        method: 'POST',
        body: JSON.stringify({ answer } satisfies AnswerInput),
      },
    ),

  /** 全局多路复用事件流：一条连接订阅多个房间，关键事件可回放 */
  events: (roomIds: string[], handlers: RoomEventsHandlers): (() => void) => {
    const rooms = roomIds.filter(Boolean);
    const query = rooms.length ? `?rooms=${encodeURIComponent(rooms.join(','))}` : '';
    const source = new EventSource(`${apiBase()}/events${query}`);
    source.onopen = () => {
      handlers.onOpen?.();
    };
    source.onerror = () => {
      handlers.onError?.();
    };
    source.onmessage = (event: MessageEvent<string>) => {
      if (!event.data) return;
      try {
        const data = JSON.parse(event.data) as SequencedServerEvent;
        if (!data?.event) return;
        handlers.onEvent(data.event, data.roomId ?? null, data.seq ?? null);
      } catch {
        // 忽略无法解析的注释与心跳
      }
    };
    return () => {
      source.close();
    };
  },

  roomEvents: (roomId: string, handlers: RoomEventsHandlers): (() => void) => {
    const source = new EventSource(`${apiBase()}/rooms/${encodeURIComponent(roomId)}/events`);
    source.onopen = () => {
      handlers.onOpen?.();
    };
    source.onerror = () => {
      handlers.onError?.();
    };
    source.onmessage = (event: MessageEvent<string>) => {
      if (!event.data) return;
      try {
        handlers.onEvent(JSON.parse(event.data) as ServerEvent);
      } catch {
        // 忽略无法解析的注释与心跳
      }
    };
    return () => {
      source.close();
    };
  },
};
