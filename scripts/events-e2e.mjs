#!/usr/bin/env node
/**
 * 全局事件流 E2E：单条多路复用、全局 seq、Last-Event-ID 回放、resync、
 * message_end 完整内容。使用临时数据目录与独立端口。
 * 运行：node scripts/events-e2e.mjs
 */
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const ROOT = process.cwd();
const PORT = 8921;
const BASE = `http://127.0.0.1:${PORT}/api`;
const dataDir = mkdtempSync(path.join(tmpdir(), 'agent-group-events-'));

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

const server = spawn('npm', ['start'], {
  cwd: ROOT,
  shell: true,
  env: {
    ...process.env,
    PORT: String(PORT),
    AGENT_GROUP_DATA_DIR: dataDir,
    AGENT_MEMORY_EXTRACTION_DELAY_MS: '600000',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
  windowsHide: true,
});
let output = '';
server.stdout.on('data', (chunk) => (output += chunk.toString()));
server.stderr.on('data', (chunk) => (output += chunk.toString()));

async function api(pathname, init) {
  const res = await fetch(`${BASE}${pathname}`, init);
  const text = await res.text();
  return { status: res.status, data: text ? JSON.parse(text) : null };
}

async function waitHealth() {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE}/health`);
      if (res.ok) return true;
    } catch {
      // 尚未启动
    }
    await sleep(300);
  }
  return false;
}

/** 打开 SSE 并返回下一个事件（可带 Last-Event-ID） */
function openEvents(query, lastEventId) {
  return new Promise((resolve, reject) => {
    const events = [];
    const waiters = [];
    let buffer = '';
    let markOpen;
    const opened = new Promise((done) => {
      markOpen = done;
    });
    const req = http.request(
      {
        host: '127.0.0.1',
        port: PORT,
        path: `/api/events${query}`,
        headers: {
          Accept: 'text/event-stream',
          ...(lastEventId != null ? { 'Last-Event-ID': String(lastEventId) } : {}),
        },
      },
      (res) => {
        markOpen();
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          buffer += chunk;
          let index;
          while ((index = buffer.indexOf('\n\n')) >= 0) {
            const block = buffer.slice(0, index);
            buffer = buffer.slice(index + 2);
            let id = null;
            let data = null;
            for (const line of block.split('\n')) {
              if (line.startsWith('id: ')) id = Number(line.slice(4));
              else if (line.startsWith('data: ')) data = JSON.parse(line.slice(6));
            }
            if (data) {
              const entry = { id, ...data };
              const waiter = waiters.shift();
              if (waiter) waiter(entry);
              else events.push(entry);
            }
          }
        });
      },
    );
    req.on('error', reject);
    req.end();
    void opened.then(() =>
      resolve({
        next: (timeoutMs = 5_000) =>
          new Promise((done, fail) => {
            if (events.length) {
              done(events.shift());
              return;
            }
            const timer = setTimeout(() => fail(new Error('等待事件超时')), timeoutMs);
            waiters.push((entry) => {
              clearTimeout(timer);
              done(entry);
            });
          }),
        close: () => req.destroy(),
      }),
    );
  });
}

try {
  check('服务启动', await waitHealth(), output.slice(-500));
  const room = (await api('/rooms', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: '事件流测试' }),
  })).data;

  console.log('\n[1] 全局 seq 与 message_end');
  const stream = await openEvents(`?rooms=${encodeURIComponent(room.id)}`);
  const sent = await api(`/rooms/${room.id}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: '事件流完整内容' }),
  });
  let first = null;
  for (let i = 0; i < 10; i += 1) {
    const entry = await stream.next();
    if (entry.event?.type === 'message_end') {
      first = entry;
      break;
    }
  }
  check('收到带 seq 的事件', Boolean(first) && Number.isInteger(first.seq) && first.seq > 0, JSON.stringify(first));
  check('事件带 roomId', first?.roomId === room.id, JSON.stringify(first));
  check(
    'message_end 内容完整',
    first?.event?.type === 'message_end' && first.event.message?.content === '事件流完整内容',
    JSON.stringify(first),
  );
  const firstSeq = first?.seq;
  stream.close();

  console.log('\n[2] Last-Event-ID 回放');
  const replay = await openEvents(`?rooms=${encodeURIComponent(room.id)}`, firstSeq - 1);
  let replayed = null;
  for (let i = 0; i < 10; i += 1) {
    const entry = await replay.next();
    if (entry.event?.type === 'message_end') {
      replayed = entry;
      break;
    }
  }
  check(
    '回放同一 message_end',
    replayed?.seq === firstSeq &&
      replayed.event?.type === 'message_end' &&
      replayed.event.message?.content === '事件流完整内容',
    JSON.stringify(replayed),
  );
  replay.close();

  console.log('\n[3] 游标过旧 resync');
  const stale = await openEvents(`?rooms=${encodeURIComponent(room.id)}`, 999_999);
  const resync = await stale.next();
  check('下发 resync', resync.event?.type === 'resync', JSON.stringify(resync));
  stale.close();

  console.log('\n[4] 房间过滤');
  const other = (await api('/rooms', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: '另一个房间' }),
  })).data;
  const filtered = await openEvents(`?rooms=${encodeURIComponent(other.id)}`);
  await api(`/rooms/${room.id}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: '不应出现在另一个房间' }),
  });
  let leaked = null;
  try {
    leaked = await filtered.next(800);
  } catch {
    // 超时即未泄漏
  }
  check('不匹配房间的事件不下发', leaked === null, JSON.stringify(leaked));
  filtered.close();

  console.log('\n[5] 消息游标分页');
  const base = Date.now();
  const db = new DatabaseSync(path.join(dataDir, 'app.db'));
  db.exec('PRAGMA busy_timeout = 5000');
  const insert = db.prepare(
    "INSERT INTO messages (id, room_id, sender_type, sender_id, sender_name, content, kind, run_id, quote, attachments, meta, created_at) VALUES (?,?,?,?,?,?,?,NULL,NULL,'[]',NULL,?)",
  );
  for (let i = 0; i < 60; i += 1) {
    insert.run(`page-${i}`, room.id, 'user', null, '我', `msg-${i}`, 'chat', base + i);
  }
  db.close();

  const page1 = (await api(`/rooms/${room.id}/messages/page?limit=20`)).data;
  check('第一页 20 条', page1.messages.length === 20, JSON.stringify(page1));
  check(
    '第一页为最新 20 条且升序',
    page1.messages[0]?.content === 'msg-40' && page1.messages[19]?.content === 'msg-59',
    page1.messages.map((item) => item.content).join(','),
  );
  check('第一页 hasMore', page1.hasMore === true && Boolean(page1.nextCursor), JSON.stringify(page1));
  const page2 = (
    await api(`/rooms/${room.id}/messages/page?limit=20&before=${encodeURIComponent(page1.nextCursor)}`)
  ).data;
  check(
    '第二页衔接且不重复',
    page2.messages[0]?.content === 'msg-20' && page2.messages[19]?.content === 'msg-39',
    page2.messages.map((item) => item.content).join(','),
  );
  const page3 = (
    await api(`/rooms/${room.id}/messages/page?limit=20&before=${encodeURIComponent(page2.nextCursor)}`)
  ).data;
  check(
    '第三页到达最早消息',
    page3.messages[0]?.content === 'msg-0' && page3.messages[19]?.content === 'msg-19',
    page3.messages.map((item) => item.content).join(','),
  );
  const invalid = await api(`/rooms/${room.id}/messages/page?before=bad-cursor`);
  check('非法游标 400', invalid.status === 400, JSON.stringify(invalid));

  check('运行未因事件流报错', sent.status === 200, JSON.stringify(sent));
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
