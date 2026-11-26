#!/usr/bin/env node
/**
 * 运行统计与定期报告 E2E。
 * 使用临时数据目录与独立端口。运行：node scripts/stats-e2e.mjs
 */
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const ROOT = process.cwd();
const PORT = 8915;
const BASE = `http://127.0.0.1:${PORT}/api`;
const dataDir = mkdtempSync(path.join(tmpdir(), 'agent-group-stats-'));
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

function openDb() {
  const db = new DatabaseSync(path.join(dataDir, 'app.db'));
  db.exec('PRAGMA busy_timeout = 5000');
  return db;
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

async function waitFor(fn, timeoutMs = 25_000, interval = 250) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await sleep(interval);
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
      AGENT_MEMORY_EXTRACTION_DELAY_MS: '600000',
      AGENT_PROACTIVE_TICK_MS: '1000',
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
    ['run', 'bridge', '--', '--hub', `http://127.0.0.1:${PORT}`, '--token', token, '--name', '统计测试桥'],
    { cwd: ROOT, shell: true, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
  );
  let out = '';
  child.stdout.on('data', (chunk) => (out += chunk.toString()));
  child.stderr.on('data', (chunk) => (out += chunk.toString()));
  return { child, getOutput: () => out };
}

function killTree(child) {
  if (!child) return;
  try {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
  } catch {
    // 忽略
  }
}

async function getJson(pathname, init) {
  const res = await fetch(`${BASE}${pathname}`, init);
  const text = await res.text();
  let data;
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

async function patchJson(pathname, body) {
  return getJson(pathname, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
}

const server = startServer();
let bridge;
try {
  check('服务启动', await waitHealth(), server.getOutput().slice(-500));
  const bridges = (await getJson('/bridges')).data;
  const room = (await postJson('/rooms', { title: '统计房间' })).data;

  const echoPath = path.join(dataDir, 'echo.mjs').replace(/\\/g, '/');
  writeFileSync(echoPath, "console.log('统计测试：任务完成。');\n", 'utf8');
  const agent = (
    await postJson(`/rooms/${room.id}/agents`, {
      name: '统计员',
      command: `node "${echoPath}"`,
      bridgeId: bridges[0].id,
      cliPreset: 'custom',
      approvalMode: 'never',
      permissionRelay: false,
    })
  ).data;

  bridge = startBridge(TEST_BRIDGE_TOKEN);
  check(
    'Bridge 已连接',
    await waitFor(() => bridge.getOutput().includes('已连接'), 20_000),
    bridge.getOutput().slice(-400),
  );

  console.log('\n[1] 统计聚合');
  const sent = (
    await postJson(`/rooms/${room.id}/messages`, { content: '跑一个统计任务', agentId: agent.id })
  ).data;
  const done = await waitFor(async () => {
    const db = openDb();
    try {
      const row = db.prepare('SELECT status FROM runs WHERE id = ?').get(sent.run.id);
      return row?.status === 'done' ? row : false;
    } finally {
      db.close();
    }
  }, 30_000);
  check('任务已完成', done?.status === 'done', JSON.stringify(done));

  const overview = (await getJson('/stats/overview?range=all')).data;
  check(
    '概览统计正确',
    overview?.userMessages >= 1 &&
      overview?.agentMessages >= 1 &&
      overview?.runs >= 1 &&
      overview?.succeeded >= 1,
    JSON.stringify(overview),
  );
  check('成功率正确', overview?.successRate === 1, JSON.stringify(overview));
  check('平均耗时非负', overview?.avgDurationMs === null || overview.avgDurationMs >= 0, JSON.stringify(overview));

  const roomStats = (await getJson('/stats/rooms?range=all')).data;
  check(
    '房间统计包含当前房间',
    Array.isArray(roomStats) && roomStats.some((item) => item.roomId === room.id && item.runs >= 1),
    JSON.stringify(roomStats),
  );

  const agentStats = (await getJson('/stats/agents?range=all')).data;
  check(
    'Agent 统计包含当前 Agent',
    Array.isArray(agentStats) && agentStats.some((item) => item.agentId === agent.id),
    JSON.stringify(agentStats),
  );

  const timeseries = (await getJson('/stats/timeseries?range=7d')).data;
  check('趋势返回 7 天', Array.isArray(timeseries) && timeseries.length === 7, JSON.stringify(timeseries));
  const today = timeseries?.at?.(-1);
  check(
    '今日趋势有数据',
    Boolean(today) && today.userMessages + today.agentMessages + today.runs >= 1,
    JSON.stringify(today),
  );

  console.log('\n[2] 失败原因');
  const failDb = openDb();
  failDb
    .prepare(
      "INSERT INTO runs (id, room_id, agent_id, agent_name, prompt, status, error_code, kind, origin, created_at, started_at, ended_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
    )
    .run(
      'stats-failed-run',
      room.id,
      agent.id,
      '统计员',
      '失败任务',
      'failed',
      'timeout',
      'chat',
      'user',
      Date.now() - 1000,
      Date.now() - 500,
      Date.now(),
    );
  failDb.close();
  const failures = (await getJson('/stats/failures?range=all')).data;
  check(
    '失败原因聚合',
    Array.isArray(failures) && failures.some((item) => item.reason === 'timeout' && item.count >= 1),
    JSON.stringify(failures),
  );
  const overviewWithFail = (await getJson('/stats/overview?range=all')).data;
  check(
    '失败运行计入成功率',
    overviewWithFail?.failed >= 1 && overviewWithFail.successRate !== null && overviewWithFail.successRate < 1,
    JSON.stringify(overviewWithFail),
  );

  console.log('\n[3] 定期报告');
  const generated = (await postJson('/reports/generate', { kind: 'weekly' })).data;
  check('生成周报', Boolean(generated?.report?.id), JSON.stringify(generated));
  const again = (await postJson('/reports/generate', { kind: 'weekly' })).data;
  check(
    '同周期报告不重复生成',
    again?.report?.id === generated?.report?.id,
    JSON.stringify(again),
  );

  const reportList = (await getJson('/reports?kind=all')).data;
  check(
    '报告列表可读',
    Array.isArray(reportList?.reports) && reportList.reports.length >= 1,
    JSON.stringify(reportList),
  );

  const reportMessageDb = openDb();
  const reportMessage = reportMessageDb
    .prepare("SELECT id, content FROM messages WHERE meta LIKE '%\"report\":\"weekly\"%' LIMIT 1")
    .get();
  reportMessageDb.close();
  check(
    '报告投递到总部',
    Boolean(reportMessage) && String(reportMessage.content).includes('周报'),
    JSON.stringify(reportMessage),
  );

  console.log('\n[4] 关闭定期报告');
  const patched = await patchJson('/global/proactive/settings', { reportEnabled: false });
  check('报告开关可关闭', patched.data?.reportEnabled === false, JSON.stringify(patched.data));
  const blockedDb = openDb();
  const blockedNow = Date.now();
  blockedDb
    .prepare(
      `INSERT INTO schedules
        (id, kind, "key", run_at, time_of_day, timezone, status, payload_json, attempt, error, last_run_at, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      'report-blocked',
      'report',
      'weekly:blocked@09:00',
      blockedNow,
      '09:00',
      'local',
      'pending',
      JSON.stringify({ reportKind: 'weekly' }),
      0,
      null,
      null,
      blockedNow,
      blockedNow,
    );
  blockedDb.close();
  const blockedSchedule = await waitFor(async () => {
    const db = openDb();
    try {
      const row = db.prepare("SELECT status, error FROM schedules WHERE id = 'report-blocked'").get();
      return row?.status === 'skipped' ? row : false;
    } finally {
      db.close();
    }
  }, 20_000);
  check('关闭后不再生成报告', Boolean(blockedSchedule), JSON.stringify(blockedSchedule));
  await patchJson('/global/proactive/settings', { reportEnabled: true });
} catch (err) {
  failed += 1;
  console.error('  ✘ 测试异常', err instanceof Error ? err.stack : String(err));
  console.error(server.getOutput().slice(-2000));
} finally {
  killTree(bridge?.child);
  killTree(server.child);
  await sleep(500);
  rmSync(dataDir, { recursive: true, force: true });
  console.log(`\n结果：${passed} 通过，${failed} 失败`);
  process.exitCode = failed > 0 ? 1 : 0;
}
