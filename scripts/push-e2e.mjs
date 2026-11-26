#!/usr/bin/env node
/**
 * Web Push 订阅 / 已读游标 / Service Worker 资源 E2E。
 * 使用临时数据目录与独立端口；AGENT_PUSH_DISABLED=1 避免真实推送网络请求。
 * 运行：node scripts/push-e2e.mjs
 */
import { spawn, spawnSync, execSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const ROOT = process.cwd();
const PORT = 8923;
const BASE = `http://127.0.0.1:${PORT}/api`;
const dataDir = mkdtempSync(path.join(tmpdir(), 'agent-group-push-'));
const TEST_BRIDGE_TOKEN = '0123456789abcdef'.repeat(3);

execSync('npm run build', { cwd: ROOT, stdio: 'ignore' });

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

async function getJson(pathname, init) {
  const res = await fetch(`${BASE}${pathname}`, init);
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: res.status, data };
}

function openDb() {
  const db = new DatabaseSync(path.join(dataDir, 'app.db'));
  db.exec('PRAGMA busy_timeout = 5000');
  return db;
}

const server = spawn('npm', ['start'], {
  cwd: ROOT,
  shell: true,
  env: {
    ...process.env,
    PORT: String(PORT),
    AGENT_GROUP_DATA_DIR: dataDir,
    AGENT_SEED_BRIDGE_TOKEN: TEST_BRIDGE_TOKEN,
    AGENT_PUSH_DISABLED: '1',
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
      const res = await fetch(`${BASE}/health`);
      if (res.ok) {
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

  console.log('\n[1] VAPID 与订阅');
  const vapid1 = await getJson('/push/vapid-public-key');
  const vapid2 = await getJson('/push/vapid-public-key');
  check(
    'VAPID 公钥可用且稳定',
    vapid1.status === 200 &&
      typeof vapid1.data?.publicKey === 'string' &&
      vapid1.data.publicKey.length > 80 &&
      vapid1.data.publicKey === vapid2.data?.publicKey,
    JSON.stringify(vapid1.data),
  );

  const subscribe = await getJson('/push/subscribe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      endpoint: 'https://push.example.test/sub/1',
      keys: { p256dh: 'p256dh-test', auth: 'auth-test' },
    }),
  });
  check('订阅写入成功', subscribe.status === 200 && subscribe.data?.ok === true, JSON.stringify(subscribe));
  const db1 = openDb();
  const subCount = db1.prepare('SELECT COUNT(*) AS count FROM push_subscriptions').get();
  db1.close();
  check('数据库存在订阅', Number(subCount?.count) === 1, JSON.stringify(subCount));

  const unsubscribe = await getJson('/push/subscribe', {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ endpoint: 'https://push.example.test/sub/1' }),
  });
  check('取消订阅成功', unsubscribe.status === 200, JSON.stringify(unsubscribe));

  console.log('\n[2] 已读游标');
  const room = (
    await getJson('/rooms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '未读测试' }),
    })
  ).data;
  const db = openDb();
  const insert = db.prepare(
    "INSERT INTO messages (id, room_id, sender_type, sender_id, sender_name, content, kind, run_id, quote, attachments, meta, created_at) VALUES (?,?,?,?,?,?,?,NULL,NULL,'[]',NULL,?)",
  );
  const now = Date.now();
  insert.run('unread-1', room.id, 'user', null, '我', '一', 'chat', now + 1);
  insert.run('unread-2', room.id, 'agent', 'a1', '秘书', '二', 'chat', now + 2);
  db.close();

  const before = await getJson(`/unread?clientId=test-client`);
  check(
    '未读数大于 0',
    before.status === 200 && before.data?.total > 0 && before.data?.rooms?.[room.id] > 0,
    JSON.stringify(before),
  );

  const mark = await getJson('/read', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ clientId: 'test-client', roomId: room.id, messageId: 'unread-2' }),
  });
  check('标记已读成功', mark.status === 200, JSON.stringify(mark));
  const after = await getJson(`/unread?clientId=test-client`);
  check(
    '标记后未读归零',
    after.status === 200 && (after.data?.rooms?.[room.id] ?? 0) === 0,
    JSON.stringify(after),
  );
  const invalid = await getJson('/read', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ clientId: 'test-client', roomId: room.id, messageId: 'missing' }),
  });
  check('不存在消息返回 404', invalid.status === 404, JSON.stringify(invalid));

  console.log('\n[3] Service Worker 与协议');
  const sw = await fetch(`http://127.0.0.1:${PORT}/sw.js`);
  const swText = await sw.text();
  check('sw.js 可访问', sw.ok && swText.includes('notificationclick'), String(sw.status));
  const version = await getJson('/version');
  check('version 声明 push 能力', version.data?.features?.includes('push'), JSON.stringify(version.data));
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
