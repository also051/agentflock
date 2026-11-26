import { createRequire } from 'node:module';
import type { ServerEvent } from '../shared/types.js';
import { appMeta, pushSubscriptions } from './db.js';

// web-push 是 CommonJS；ESM 运行时用 createRequire 读取。
const require = createRequire(import.meta.url);
const webpush = require('web-push') as typeof import('web-push');

/**
 * Web Push 投递。VAPID 密钥首次启动时生成并写入 meta 表；
 * 生产需要 HTTPS（tailscale serve）。测试可设 AGENT_PUSH_DISABLED=1 关闭网络投递。
 */

export interface PushPayload {
  title: string;
  body: string;
  url: string;
  tag: string;
}

let vapidPublic = '';
let vapidPrivate = '';
let vapidReady = false;

function ensureVapid(): void {
  if (vapidReady) return;
  vapidPublic = appMeta.get('push_vapid_public') ?? '';
  vapidPrivate = appMeta.get('push_vapid_private') ?? '';
  if (!vapidPublic || !vapidPrivate) {
    const keys = webpush.generateVAPIDKeys();
    vapidPublic = keys.publicKey;
    vapidPrivate = keys.privateKey;
    appMeta.set('push_vapid_public', vapidPublic);
    appMeta.set('push_vapid_private', vapidPrivate);
  }
  webpush.setVapidDetails(
    process.env.VAPID_SUBJECT || 'mailto:admin@localhost',
    vapidPublic,
    vapidPrivate,
  );
  vapidReady = true;
}

export function getVapidPublicKey(): string {
  ensureVapid();
  return vapidPublic;
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** 把房间事件映射成系统通知；返回 null 表示不推送 */
export function buildPushPayload(roomId: string, event: ServerEvent): PushPayload | null {
  switch (event.type) {
    case 'message_end': {
      const message = event.message;
      if (message.senderType !== 'agent') return null;
      const body = message.content.trim() || (message.attachments.length ? '[图片]' : '（空消息）');
      return {
        title: message.senderName || 'Agent',
        body: truncate(body, 120),
        url: `/?room=${encodeURIComponent(roomId)}&message=${encodeURIComponent(message.id)}`,
        tag: `message:${message.id}`,
      };
    }
    case 'run_update': {
      if (event.run.status !== 'pending_approval') return null;
      return {
        title: '需要审批',
        body: truncate(event.run.prompt || event.run.agentName, 120),
        url: `/?room=${encodeURIComponent(roomId)}`,
        tag: `run:${event.run.id}`,
      };
    }
    case 'permission_request': {
      const input =
        typeof event.request.toolInput === 'string'
          ? event.request.toolInput
          : JSON.stringify(event.request.toolInput ?? {});
      return {
        title: `需要授权：${event.request.toolName}`,
        body: truncate(event.request.reason || input || 'CLI 正在等待你的允许', 120),
        url: `/?room=${encodeURIComponent(roomId)}`,
        tag: `permission:${event.request.id}`,
      };
    }
    case 'clarification_request':
      return {
        title: '需要确认',
        body: truncate(event.clarification.question, 120),
        url: `/?room=${encodeURIComponent(roomId)}`,
        tag: `clarification:${event.clarification.id}`,
      };
    case 'proposal_request':
      return {
        title: '新的行动提案',
        body: truncate(event.proposal.rationale || '等待你批准', 120),
        url: `/?proposal=${encodeURIComponent(event.proposal.id)}`,
        tag: `proposal:${event.proposal.id}`,
      };
    case 'attention_update':
    case 'proactive_message': {
      const item = event.type === 'attention_update' ? event.item : event.item;
      if (item.priority !== 'P0' && item.priority !== 'P1') return null;
      return {
        title: `${item.priority} · ${item.title}`,
        body: truncate(item.detail || item.reason || '', 120),
        url: `/?room=${encodeURIComponent(roomId)}`,
        tag: `attention:${item.id}`,
      };
    }
    default:
      return null;
  }
}

export interface PushSendResult {
  subscriptions: number;
  sent: number;
  failed: number;
  errors: string[];
}

async function sendPayload(payload: PushPayload): Promise<PushSendResult> {
  ensureVapid();
  const subscriptions = pushSubscriptions.list();
  if (!subscriptions.length) {
    return { subscriptions: 0, sent: 0, failed: 0, errors: ['没有推送订阅'] };
  }
  const body = JSON.stringify(payload);
  let sent = 0;
  let failed = 0;
  const errors: string[] = [];
  await Promise.allSettled(
    subscriptions.map(async (subscription) => {
      try {
        await webpush.sendNotification(
          {
            endpoint: subscription.endpoint,
            keys: { p256dh: subscription.p256dh, auth: subscription.auth },
          },
          body,
          { TTL: 3_600, urgency: 'high' },
        );
        sent += 1;
      } catch (err) {
        failed += 1;
        const status = (err as { statusCode?: number }).statusCode;
        const message = err instanceof Error ? err.message : String(err);
        errors.push(status ? `${status}: ${message}` : message);
        console.warn('[push] 发送失败', status ?? '', message);
        if (status === 404 || status === 410) {
          pushSubscriptions.remove(subscription.endpoint);
        }
      }
    }),
  );
  return { subscriptions: subscriptions.length, sent, failed, errors };
}

export async function notifyPush(roomId: string, event: ServerEvent): Promise<void> {
  if (process.env.AGENT_PUSH_DISABLED === '1') return;
  const payload = buildPushPayload(roomId, event);
  if (!payload) return;
  await sendPayload(payload);
}

/** 设置页「发送测试通知」：直接向所有订阅投递一条测试消息 */
export async function sendTestPush(): Promise<PushSendResult> {
  return sendPayload({
    title: 'Agent 群测试通知',
    body: '如果你看到这条通知，Web Push 工作正常。',
    url: '/',
    tag: 'agent-group:test',
  });
}
