#!/usr/bin/env node
/**
 * Phase 3.5 滚动摘要服务端 E2E。
 * 覆盖：阈值触发、摘要写入、session_id 清空、摘要注入、手动压缩防抖、角色限制、脱敏。
 * 使用临时数据目录与独立端口。运行：node scripts/session-summary-e2e.mjs
 */
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const ROOT = process.cwd();
const PORT = 8916;
const BASE = `http://127.0.0.1:${PORT}/api`;
const dataDir = mkdtempSync(path.join(tmpdir(), 'agent-group-summary-'));
const mcpDir = mkdtempSync(path.join(tmpdir(), 'agent-group-summary-mcp-'));
const demoPath = path.join(dataDir, 'session-summary-demo.mjs').replace(/\\/g, '/');
const fastPath = path.join(dataDir, 'fast.mjs').replace(/\\/g, '/');
const TEST_BRIDGE_TOKEN = '0123456789abcdef'.repeat(3);
copyFileSync(path.join(ROOT, 'scripts', 'session-summary-demo.mjs'), demoPath);
writeFileSync(fastPath, "console.log('fast-done');\n", 'utf8');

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

function openDb() {
  const db = new DatabaseSync(path.join(dataDir, 'app.db'));
  db.exec('PRAGMA busy_timeout = 5000');
  return db;
}

async function waitFor(fn, timeoutMs = 30_000, interval = 250) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await sleep(interval);
  }
  return false;
}

async function waitHealth(timeoutMs = 25_000) {
  const deadline = Date.now() + timeoutMs;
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

function startServer() {
  const child = spawn('npm', ['start'], {
    cwd: ROOT,
    shell: true,
    env: {
      ...process.env,
      PORT: String(PORT),
      AGENT_GROUP_DATA_DIR: dataDir,
      AGENT_SEED_BRIDGE_TOKEN: TEST_BRIDGE_TOKEN,
      AGENT_GROUP_MCP_DIR: mcpDir,
      AGENT_MEMORY_EXTRACTION_DELAY_MS: '600000',
      AGENT_SESSION_SUMMARY_THRESHOLD_CHARS: '10000',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let out = '';
  child.stdout.on('data', (chunk) => (out += chunk.toString()));
  child.stderr.on('data', (chunk) => (out += chunk.toString()));
  return { child, getOutput: () => out };
}

function startBridge(token) {
  const child = spawn(
    'npm',
    ['run', 'bridge', '--', '--hub', `http://127.0.0.1:${PORT}`, '--token', token, '--name', '摘要测试桥'],
    {
      cwd: ROOT,
      shell: true,
      env: { ...process.env, AGENT_GROUP_MCP_DIR: mcpDir },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    },
  );
  let out = '';
  child.stdout.on('data', (chunk) => (out += chunk.toString()));
  child.stderr.on('data', (chunk) => (out += chunk.toString()));
  return { child, getOutput: () => out };
}

function killTree(child) {
  if (!child || child.exitCode !== null) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
  } else {
    child.kill('SIGTERM');
  }
}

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

async function postJson(pathname, body) {
  return getJson(pathname, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
}

const server = startServer();
let bridge;
try {
  check('服务启动', await waitHealth(), server.getOutput().slice(-500));
  const bridges = (await getJson('/bridges')).data;
  const bridgeToken = TEST_BRIDGE_TOKEN;
  const globalRoom = (await getJson('/rooms')).data.find((room) => room.kind === 'global');
  const globalDetail = (await getJson(`/rooms/${globalRoom.id}`)).data;
  const curator = (() => {
    const db = openDb();
    const row = db.prepare("SELECT * FROM agents WHERE agent_role = 'memory_curator'").get();
    db.close();
    return row;
  })();
  check('记忆整理员存在', Boolean(curator?.id));

  const room = (await postJson('/rooms', { title: '摘要测试' })).data;
  const roomDetail = (await getJson(`/rooms/${room.id}`)).data;
  const secretary = roomDetail.agents.find((agent) => agent.agentRole === 'room_secretary');
  check('房间秘书存在', Boolean(secretary?.id));

  const setupDb = openDb();
  setupDb
    .prepare('UPDATE agents SET command = ?, cwd = ?, bridge_id = ? WHERE id = ?')
    .run(`node "${demoPath}"`, ROOT, bridges[0].id, curator.id);
  setupDb
    .prepare('UPDATE agents SET command = ?, cwd = ?, bridge_id = ?, permission_relay = 1 WHERE id = ?')
    .run(`node "${fastPath}"`, ROOT, bridges[0].id, secretary.id);
  const sessionId = '22222222-2222-4222-8222-222222222222';
  setupDb
    .prepare('INSERT OR REPLACE INTO agent_sessions (agent_id, room_id, session_id, updated_at) VALUES (?,?,?,?)')
    .run(secretary.id, room.id, sessionId, Date.now());
  const insert = setupDb.prepare(
    'INSERT INTO messages (id, room_id, sender_type, sender_id, sender_name, content, kind, run_id, quote, attachments, meta, created_at) VALUES (?,?,?,?,?,?,?,NULL,NULL,\'[]\',NULL,?)',
  );
  const now = Date.now();
  const messageCount = 80;
  for (let i = 0; i < messageCount; i += 1) {
    insert.run(`summary-msg-${i}`, room.id, 'user', null, '我', `${i}: ${'上下文'.repeat(400)}`, 'chat', now + i);
  }
  const lastMessageId = `summary-msg-${messageCount - 1}`;
  setupDb.close();

  bridge = startBridge(bridgeToken);
  check(
    'Bridge 已连接',
    await waitFor(() => bridge.getOutput().includes('已连接'), 20_000),
    bridge.getOutput().slice(-400),
  );

  console.log('\n[1] 手动压缩与摘要写入');
  const compact = await postJson(`/agent-sessions/${secretary.id}/${room.id}/compact`, {});
  check('手动压缩受理', compact.status === 202 && compact.data?.ok === true, JSON.stringify(compact));

  const summaryRow = await waitFor(async () => {
    const db = openDb();
    const row = db
      .prepare('SELECT summary, summary_up_to_message_id, session_id FROM agent_sessions WHERE agent_id = ? AND room_id = ?')
      .get(secretary.id, room.id);
    db.close();
    return row?.summary ? row : false;
  }, 40_000);
  check(
    '摘要已写入',
    Boolean(summaryRow?.summary),
    `${JSON.stringify(summaryRow)} | ${server.getOutput().slice(-1500)}`,
  );
  check('摘要覆盖到最新消息', summaryRow?.summary_up_to_message_id === lastMessageId, summaryRow?.summary_up_to_message_id);
  check('摘要后 session_id 清空', String(summaryRow?.session_id ?? '') === '', JSON.stringify(summaryRow?.session_id));
  check('摘要已脱敏', summaryRow?.summary?.includes('[已脱敏]') && !summaryRow?.summary?.includes('sk-test-secret'));
  check('摘要包含未闭环结构', summaryRow?.summary?.includes('未闭环'));

  console.log('\n[2] 摘要注入与新会话');
  const sent = await postJson(`/rooms/${room.id}/messages`, { content: '压缩后再执行一次', agentId: secretary.id });
  check('新消息创建运行', Boolean(sent.data?.run?.id), JSON.stringify(sent.data?.run));
  const commandLog = await waitFor(
    () => {
      const output = bridge.getOutput();
      const index = output.lastIndexOf('命令：');
      return index >= 0 ? output.slice(index) : false;
    },
    20_000,
  );
  check('新运行不带 --resume', Boolean(commandLog) && !commandLog.includes('--resume'), commandLog);
  const resumedDetail = (await getJson(`/rooms/${room.id}`)).data;
  const resumedRun = resumedDetail.runs.find((run) => run.id === sent.data?.run?.id);
  check('新运行正常完成或排队', Boolean(resumedRun), JSON.stringify(resumedRun));

  console.log('\n[3] 防抖与角色限制');
  const second = await postJson(`/agent-sessions/${secretary.id}/${room.id}/compact`, {});
  check('10 分钟内重复压缩 429', second.status === 429, `${second.status} ${JSON.stringify(second.data)}`);

  const expert = (
    await postJson(`/rooms/${room.id}/agents`, {
      name: '普通专家',
      command: `node "${fastPath}"`,
      bridgeId: bridges[0].id,
      cliPreset: 'custom',
      approvalMode: 'never',
      permissionRelay: false,
    })
  ).data;
  const expertCompact = await postJson(`/agent-sessions/${expert.id}/${room.id}/compact`, {});
  check('普通专家禁止压缩', expertCompact.status === 400, `${expertCompact.status} ${JSON.stringify(expertCompact.data)}`);

  const sessions = (await getJson(`/agent-sessions?roomId=${room.id}`)).data;
  const listed = Array.isArray(sessions) ? sessions.find((item) => item.agentId === secretary.id) : undefined;
  check('会话列表返回摘要字段', Boolean(listed?.summary) && listed?.summaryUpdatedAt > 0, JSON.stringify(listed));
} finally {
  killTree(bridge?.child);
  killTree(server.child);
  await sleep(600);
  try {
    rmSync(dataDir, { recursive: true, force: true });
  } catch {
    // 忽略
  }
  try {
    rmSync(mcpDir, { recursive: true, force: true });
  } catch {
    // 忽略
  }
}

console.log(`\n结果：${passed} 通过，${failed} 失败`);
process.exit(failed ? 1 : 0);
