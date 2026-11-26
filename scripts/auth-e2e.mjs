#!/usr/bin/env node
/**
 * 鉴权边界 E2E：本机 Host 校验、Tailscale 身份、预认证白名单、CORS 预检、
 * Sec-Fetch-Site 收紧、预认证限速。
 * 使用临时数据目录与独立端口；不触碰 data/app.db。
 * 运行：node scripts/auth-e2e.mjs
 */
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';

const ROOT = process.cwd();
const PORT = 8920;
const dataDir = mkdtempSync(path.join(tmpdir(), 'agent-group-auth-'));
const fakeWhois = path.join(ROOT, 'scripts', 'fake-whois.mjs');
const TEST_BRIDGE_TOKEN = '0123456789abcdef'.repeat(3);

let passed = 0;
let failed = 0;
function check(name, condition, detail = '') {
  if (condition) {
    passed += 1;
    console.log(`  ✔ ${name}`);
  } else {
    failed += 1;
    console.error(`  ✘ ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function request(pathname, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request(
      {
        host: '127.0.0.1',
        port: PORT,
        path: `/api${pathname}`,
        method,
        headers: {
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
          ...headers,
        },
      },
      (res) => {
        let text = '';
        res.on('data', (chunk) => (text += chunk.toString()));
        res.on('end', () => {
          let data = null;
          try {
            data = text ? JSON.parse(text) : null;
          } catch {
            data = text;
          }
          resolve({ status: res.statusCode, headers: res.headers, data, text });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function serveHeaders(login = 'me@example.com', overrides = {}) {
  return {
    host: 'machine.tailnet.ts.net',
    'x-forwarded-for': '100.64.0.5',
    'x-forwarded-proto': 'https',
    'x-forwarded-host': 'machine.tailnet.ts.net',
    'tailscale-user-login': login,
    ...overrides,
  };
}

const server = spawn('npm', ['start'], {
  cwd: ROOT,
  shell: true,
  env: {
    ...process.env,
    PORT: String(PORT),
    AGENT_GROUP_DATA_DIR: dataDir,
    AGENT_SEED_BRIDGE_TOKEN: TEST_BRIDGE_TOKEN,
    NODE_ENV: 'test',
    TAILSCALE_WHOIS_CMD: fakeWhois,
    TAILSCALE_ALLOWED_LOGINS: 'me@example.com',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
  windowsHide: true,
});
let output = '';
server.stdout.on('data', (chunk) => (output += chunk.toString()));
server.stderr.on('data', (chunk) => (output += chunk.toString()));

try {
  let ready = false;
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    try {
      const res = await request('/health');
      if (res.status === 200) {
        ready = true;
        break;
      }
    } catch {
      // 尚未启动
    }
    await sleep(300);
  }
  check('服务启动', ready, output.slice(-500));
  if (!ready) throw new Error('服务未启动');

  console.log('\n[1] 本机与 Host 校验');
  check('本机 health 免认证', (await request('/health')).status === 200);
  const version = await request('/version');
  check(
    '协议版本端点可用',
    version.status === 200 &&
      Number(version.data?.protocolVersion) >= 1 &&
      Number(version.data?.minClientProtocol) >= 1 &&
      Number(version.data?.schemaVersion) >= 1,
    JSON.stringify(version.data),
  );
  const oldClient = await request('/rooms', { headers: { 'x-client-protocol': '0' } });
  check('过低协议版本返回 426', oldClient.status === 426, JSON.stringify(oldClient));
  const newClient = await request('/rooms', { headers: { 'x-client-protocol': '1' } });
  check('兼容协议版本放行', newClient.status === 200, JSON.stringify(newClient));
  check('本机 rooms 免认证', (await request('/rooms')).status === 200);
  const rebinding = await request('/rooms', { headers: { host: 'evil.example.com' } });
  check('DNS rebinding：Host 外部域名被拒', rebinding.status === 403, JSON.stringify(rebinding));
  const localHost = await request('/rooms', { headers: { host: `127.0.0.1:${PORT}` } });
  check('loopback Host 放行', localHost.status === 200, JSON.stringify(localHost));

  console.log('\n[2] Tailscale Serve 身份');
  const serveOk = await request('/rooms', { headers: serveHeaders() });
  check('合法 Serve 身份放行', serveOk.status === 200, JSON.stringify(serveOk));
  const mismatch = await request('/rooms', {
    headers: serveHeaders('other@example.com'),
  });
  check('身份头与 whois 不一致拒绝', mismatch.status === 401, JSON.stringify(mismatch));
  const notAllowed = await request('/rooms', {
    headers: serveHeaders('other@example.com', {
      'x-forwarded-for': '100.64.0.6',
    }),
  });
  check('不在白名单拒绝', notAllowed.status === 401, JSON.stringify(notAllowed));
  const noProto = await request('/rooms', {
    headers: serveHeaders('me@example.com', { 'x-forwarded-proto': 'http' }),
  });
  check('非 HTTPS 转发拒绝', noProto.status === 401, JSON.stringify(noProto));
  const multiXff = await request('/rooms', {
    headers: serveHeaders('me@example.com', {
      'x-forwarded-for': '100.64.0.5, 100.64.0.6',
    }),
  });
  check('多级 X-Forwarded-For 拒绝', multiXff.status === 401, JSON.stringify(multiXff));

  console.log('\n[3] CORS 与 CSRF');
  const preflight = await request('/rooms', {
    method: 'OPTIONS',
    headers: {
      origin: 'capacitor://localhost',
      'access-control-request-method': 'POST',
      'access-control-request-headers': 'authorization,content-type',
    },
  });
  check(
    'Capacitor 预检 204 且带 CORS 头',
    preflight.status === 204 &&
      preflight.headers['access-control-allow-origin'] === 'capacitor://localhost',
    JSON.stringify(preflight.headers),
  );
  const evilPreflight = await request('/rooms', {
    method: 'OPTIONS',
    headers: { origin: 'https://evil.example.com', 'access-control-request-method': 'POST' },
  });
  check(
    '未授权 Origin 预检直接 403',
    evilPreflight.status === 403 && !evilPreflight.headers['access-control-allow-origin'],
    JSON.stringify(evilPreflight),
  );
  const sameSite = await request('/rooms', {
    method: 'POST',
    headers: { 'sec-fetch-site': 'same-site' },
    body: { title: '同站写入' },
  });
  check('same-site 写入拒绝', sameSite.status === 403, JSON.stringify(sameSite));
  const sameOrigin = await request('/rooms', {
    method: 'POST',
    headers: { 'sec-fetch-site': 'same-origin' },
    body: { title: '同源写入' },
  });
  check('same-origin 写入放行', sameOrigin.status === 200, JSON.stringify(sameOrigin));
  const nativeOrigin = await request('/rooms', {
    method: 'POST',
    headers: { origin: 'https://localhost', 'sec-fetch-site': 'cross-site' },
    body: { title: '原生壳写入' },
  });
  check('Capacitor 原生来源跨站写入放行', nativeOrigin.status === 200, JSON.stringify(nativeOrigin));
  const fakeNative = await request('/rooms', {
    method: 'POST',
    headers: { origin: 'https://localhost.evil.com', 'sec-fetch-site': 'cross-site' },
    body: { title: '伪造原生来源' },
  });
  check('伪造原生来源仍拒绝', fakeNative.status === 403, JSON.stringify(fakeNative));

  console.log('\n[4] 预认证限速');
  let lastStatus = 0;
  for (let i = 0; i < 61; i += 1) {
    const res = await request('/health', {
      headers: { 'x-forwarded-for': '100.64.0.9', 'x-forwarded-proto': 'https' },
    });
    lastStatus = res.status;
  }
  check('预认证端点远程限速 429', lastStatus === 429, `last=${lastStatus}`);
} finally {
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(server.pid), '/T', '/F'], { windowsHide: true });
  } else {
    server.kill('SIGTERM');
  }
  await sleep(500);
  try {
    rmSync(dataDir, { recursive: true, force: true });
  } catch {
    // 忽略
  }
}

console.log(`\n结果：${passed} 通过，${failed} 失败`);
process.exit(failed ? 1 : 0);
