import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import net from 'node:net';
import type { NextFunction, Request, Response } from 'express';
import cors from 'cors';

/**
 * Hub 鉴权边界（v1）：
 * - 默认只监听 127.0.0.1；
 * - 本机浏览器：loopback + 无转发头 + Host 合法；
 * - 远程：Tailscale Serve 注入的身份头，经 `tailscale whois` 校验；
 * - 非 loopback 直连：v1 一律 401（设备令牌在后续阶段实现）。
 *
 * 注意：Origin / Host 不是鉴权。Host 只用于拒绝（DNS rebinding），
 * 真正的远程身份来自 Serve 身份头 + whois。
 */

const PREAUTH_PATHS = new Set(['/health', '/version', '/pairing/claim']);
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);
export const PROTOCOL_VERSION = 1;
export const MIN_CLIENT_PROTOCOL = 1;

type ServeIdentity = { login: string; nodeId: string };
type Decision =
  | { kind: 'preauth' }
  | { kind: 'local' }
  | { kind: 'serve'; login: string; nodeId: string };

function normalizeIp(value: string | undefined): string {
  let ip = (value ?? '').trim();
  if (ip.startsWith('[') && ip.endsWith(']')) ip = ip.slice(1, -1);
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  return ip;
}

function isLoopbackIp(ip: string): boolean {
  return ip === '::1' || ip === '127.0.0.1' || ip.startsWith('127.');
}

function normalizeHost(value: string | undefined): string {
  let host = (value ?? '').trim().toLowerCase();
  if (!host) return '';
  if (host.startsWith('[')) {
    const end = host.indexOf(']');
    return end > 0 ? host.slice(1, end) : host;
  }
  if (net.isIP(host) === 6) return host;
  const colon = host.lastIndexOf(':');
  if (colon > 0 && /^\d+$/.test(host.slice(colon + 1))) host = host.slice(0, colon);
  return host;
}

function configuredHosts(): Set<string> {
  return new Set(
    (process.env.APP_ALLOWED_HOSTS ?? '')
      .split(',')
      .map((item) => normalizeHost(item))
      .filter(Boolean),
  );
}

export function isAllowedHost(value: string | undefined): boolean {
  const host = normalizeHost(value);
  if (!host) return false;
  if (LOOPBACK_HOSTS.has(host)) return true;
  if (host.endsWith('.ts.net')) return true;
  return configuredHosts().has(host);
}

export function isAllowedOrigin(value: string | undefined): boolean {
  if (!value) return false;
  try {
    const url = new URL(value);
    return isAllowedHost(url.host);
  } catch {
    return false;
  }
}

/** Capacitor / 原生壳的本地页面来源（不是浏览器可伪造的同站来源） */
export function isNativeOrigin(value: string | undefined): boolean {
  if (!value) return false;
  try {
    const url = new URL(value);
    if (url.hostname !== 'localhost' || url.port) return false;
    return (
      url.protocol === 'https:' ||
      url.protocol === 'http:' ||
      url.protocol === 'capacitor:' ||
      url.protocol === 'ionic:'
    );
  } catch {
    return false;
  }
}

function clientIp(req: Request): string {
  const forwarded = req.header('x-forwarded-for');
  const first = forwarded?.split(',')[0]?.trim() || req.socket.remoteAddress || '';
  return normalizeIp(first);
}

// ---------------- 预认证限速（只对远程） ----------------
type Bucket = { count: number; resetAt: number };
const rateBuckets = new Map<string, Bucket>();

export function rateLimit(req: Request, res: Response, next: NextFunction): void {
  if (req.method === 'OPTIONS' || !PREAUTH_PATHS.has(req.path)) {
    next();
    return;
  }
  const ip = clientIp(req);
  if (isLoopbackIp(ip)) {
    next();
    return;
  }
  const now = Date.now();
  const windowMs = 60_000;
  const limit = req.path === '/pairing/claim' ? 10 : 60;
  const current = rateBuckets.get(ip);
  const bucket = !current || current.resetAt <= now ? { count: 0, resetAt: now + windowMs } : current;
  bucket.count += 1;
  rateBuckets.set(ip, bucket);
  if (bucket.count > limit) {
    res.setHeader('Retry-After', String(Math.max(1, Math.ceil((bucket.resetAt - now) / 1000))));
    res.status(429).json({ error: '请求过于频繁，请稍后再试' });
    return;
  }
  next();
}

// ---------------- 本机 Host 校验（DNS rebinding） ----------------
export function protocolGuard(req: Request, res: Response, next: NextFunction): void {
  const raw = req.header('x-client-protocol');
  if (!raw) {
    next();
    return;
  }
  const version = Number(raw);
  if (!Number.isInteger(version) || version < MIN_CLIENT_PROTOCOL) {
    res.status(426).json({
      error: '客户端协议版本过低，请升级客户端',
      minClientProtocol: MIN_CLIENT_PROTOCOL,
    });
    return;
  }
  next();
}

export function hostGuard(req: Request, res: Response, next: NextFunction): void {
  if (!isAllowedHost(req.headers.host)) {
    res.status(403).json({ error: 'Host 不在允许列表' });
    return;
  }
  next();
}

// ---------------- Tailscale Serve 身份 ----------------
function tailscaleBin(): string {
  if (process.platform === 'win32') {
    const candidate = 'C:\\Program Files\\Tailscale\\tailscale.exe';
    if (existsSync(candidate)) return candidate;
  }
  return process.env.TAILSCALE_BIN || 'tailscale';
}

type WhoisInfo = ServeIdentity;
const whoisCache = new Map<string, { expiresAt: number; value: WhoisInfo | null }>();
const whoisInFlight = new Map<string, Promise<WhoisInfo | null>>();

function parseWhois(stdout: string): WhoisInfo | null {
  try {
    const data = JSON.parse(stdout) as {
      User?: { LoginName?: unknown };
      UserProfile?: { LoginName?: unknown };
      user?: { loginName?: unknown };
      Node?: { ID?: unknown; StableID?: unknown; NodeID?: unknown };
      node?: { id?: unknown };
    };
    const login = String(
      data.User?.LoginName ?? data.UserProfile?.LoginName ?? data.user?.loginName ?? '',
    ).trim();
    if (!login) return null;
    const nodeId = String(
      data.Node?.ID ?? data.Node?.StableID ?? data.Node?.NodeID ?? data.node?.id ?? '',
    ).trim();
    return { login, nodeId };
  } catch {
    return null;
  }
}

function whoisLookup(ip: string): Promise<WhoisInfo | null> {
  const cached = whoisCache.get(ip);
  if (cached && cached.expiresAt > Date.now()) return Promise.resolve(cached.value);
  const existing = whoisInFlight.get(ip);
  if (existing) return existing;

  const testScript = process.env.NODE_ENV === 'test' ? process.env.TAILSCALE_WHOIS_CMD : '';
  const bin = testScript ? process.execPath : tailscaleBin();
  const args = testScript ? [testScript, 'whois', '--json', ip] : ['whois', '--json', ip];

  const task = new Promise<WhoisInfo | null>((resolve) => {
    execFile(
      bin,
      args,
      { timeout: 2_000, windowsHide: true, maxBuffer: 256 * 1024 },
      (error, stdout) => {
        if (error) {
          resolve(null);
          return;
        }
        resolve(parseWhois(String(stdout)));
      },
    );
  }).then((value) => {
    whoisCache.set(ip, {
      value,
      expiresAt: Date.now() + (value ? 60_000 : 10_000),
    });
    whoisInFlight.delete(ip);
    return value;
  });

  whoisInFlight.set(ip, task);
  return task;
}

let localLoginCache: { expiresAt: number; value: string } | null = null;

function localTailscaleLogin(): Promise<string> {
  if (localLoginCache && localLoginCache.expiresAt > Date.now()) {
    return Promise.resolve(localLoginCache.value);
  }
  return new Promise((resolve) => {
    execFile(
      tailscaleBin(),
      ['status', '--json'],
      { timeout: 2_000, windowsHide: true, maxBuffer: 512 * 1024 },
      (error, stdout) => {
        if (error) {
          localLoginCache = { value: '', expiresAt: Date.now() + 10_000 };
          resolve('');
          return;
        }
        try {
          const data = JSON.parse(String(stdout)) as {
            Self?: { LoginName?: unknown; UserID?: unknown };
            User?: Record<string, { LoginName?: unknown }>;
          };
          const direct = String(data.Self?.LoginName ?? '').trim();
          const mapped =
            data.Self?.UserID != null
              ? String(data.User?.[String(data.Self.UserID)]?.LoginName ?? '').trim()
              : '';
          const value = direct || mapped;
          localLoginCache = { value, expiresAt: Date.now() + 5 * 60_000 };
          resolve(value);
        } catch {
          localLoginCache = { value: '', expiresAt: Date.now() + 10_000 };
          resolve('');
        }
      },
    );
  });
}

async function allowedLogins(): Promise<string[]> {
  const configured = (process.env.TAILSCALE_ALLOWED_LOGINS ?? '')
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
  if (configured.length) return configured;
  const owner = (await localTailscaleLogin()).toLowerCase();
  return owner ? [owner] : [];
}

async function verifyServeIdentity(req: Request): Promise<ServeIdentity | null> {
  const remote = normalizeIp(req.socket.remoteAddress);
  if (!isLoopbackIp(remote)) return null;

  const forwardedFor = req.header('x-forwarded-for')?.split(',').map((item) => item.trim()).filter(Boolean);
  const forwardedProto = req.header('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase();
  const forwardedHost = req.header('x-forwarded-host');
  const loginHeader = req.header('tailscale-user-login')?.trim();

  if (!forwardedFor || forwardedFor.length !== 1) return null;
  if (forwardedProto !== 'https') return null;
  if (!forwardedHost || !isAllowedHost(forwardedHost)) return null;
  if (!isAllowedHost(req.headers.host)) return null;
  if (!loginHeader) return null;

  const client = normalizeIp(forwardedFor[0]);
  if (net.isIP(client) === 0) return null;

  const info = await whoisLookup(client);
  if (!info) return null;
  if (info.login.toLowerCase() !== loginHeader.toLowerCase()) return null;

  const allow = await allowedLogins();
  if (!allow.includes(info.login.toLowerCase())) return null;
  return info;
}

// ---------------- 鉴权入口 ----------------
export async function authenticate(req: Request, res: Response, next: NextFunction): Promise<void> {
  if (req.method === 'OPTIONS' || PREAUTH_PATHS.has(req.path)) {
    next();
    return;
  }

  const remote = normalizeIp(req.socket.remoteAddress);
  const hasForwarded = Boolean(
    req.header('x-forwarded-for') ||
      req.header('x-forwarded-proto') ||
      req.header('x-forwarded-host'),
  );

  if (!isLoopbackIp(remote)) {
    res.status(401).json({ error: '远程访问需要通过 Tailscale Serve；v1 不支持局域网明文直连' });
    return;
  }

  if (!hasForwarded) {
    if (!isAllowedHost(req.headers.host)) {
      res.status(403).json({ error: 'Host 不在允许列表' });
      return;
    }
    res.locals.auth = { kind: 'local' } satisfies Decision;
    next();
    return;
  }

  const serve = await verifyServeIdentity(req).catch(() => null);
  if (serve) {
    res.locals.auth = { kind: 'serve', ...serve } satisfies Decision;
    next();
    return;
  }

  console.warn(
    '[auth] reject',
    JSON.stringify({
      path: req.path,
      remote: req.socket.remoteAddress ?? null,
      xff: req.header('x-forwarded-for') ?? null,
      login: req.header('tailscale-user-login') ?? null,
    }),
  );
  res.status(401).json({ error: 'Tailscale 身份校验失败' });
}

// ---------------- CORS（必须排在鉴权之前） ----------------
export const apiCors = cors({
  origin(origin, callback) {
    if (!origin) {
      callback(null, true);
      return;
    }
    callback(null, isAllowedOrigin(origin));
  },
  credentials: true,
  methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'x-bridge-token', 'x-run-token'],
  maxAge: 600,
});

/** 未授权 Origin 的预检直接 403，不要落到静态资源回退。 */
export function originGuard(req: Request, res: Response, next: NextFunction): void {
  if (req.method !== 'OPTIONS') {
    next();
    return;
  }
  const origin = req.header('origin');
  if (origin && !isAllowedOrigin(origin)) {
    res.status(403).json({ error: 'Origin 不在允许列表' });
    return;
  }
  if (!origin) {
    res.status(204).end();
    return;
  }
  next();
}
