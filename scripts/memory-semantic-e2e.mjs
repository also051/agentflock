#!/usr/bin/env node
/**
 * 记忆混合召回 E2E：向量生成、同义词召回、关键词兜底。
 *
 * 需要本地嵌入服务（llama-server --embedding，默认 127.0.0.1:8081）。
 * 服务不可用时只验证降级路径，不失败。
 * 运行：node scripts/memory-semantic-e2e.mjs
 */
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const ROOT = process.cwd();
const PORT = 8916;
const BASE = `http://127.0.0.1:${PORT}/api`;
const EMBEDDING_URL = (process.env.AGENT_EMBEDDING_URL ?? 'http://127.0.0.1:8081').replace(/\/+$/, '');
const dataDir = mkdtempSync(path.join(tmpdir(), 'agent-group-semantic-'));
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
      AGENT_PROACTIVE_TICK_MS: '600000',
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
    ['run', 'bridge', '--', '--hub', `http://127.0.0.1:${PORT}`, '--token', token, '--name', '语义测试桥'],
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

async function embeddingAvailable() {
  try {
    const res = await fetch(`${EMBEDDING_URL}/health`);
    return res.ok;
  } catch {
    return false;
  }
}

const server = startServer();
let bridge;
try {
  check('服务启动', await waitHealth(), server.getOutput().slice(-500));
  const available = await embeddingAvailable();
  check('嵌入服务可用', available, EMBEDDING_URL);
  if (!available) {
    console.log('  ⚠ 嵌入服务未启动：只验证降级路径');
  }

  const bridges = (await getJson('/bridges')).data;
  const room = (await postJson('/rooms', { title: '语义房间' })).data;
  const echoPath = path.join(dataDir, 'echo.mjs').replace(/\\/g, '/');
  writeFileSync(echoPath, "console.log('semantic test');\n", 'utf8');
  const agent = (
    await postJson(`/rooms/${room.id}/agents`, {
      name: '语义员',
      command: `node "${echoPath}"`,
      bridgeId: bridges[0].id,
      cliPreset: 'custom',
      approvalMode: 'never',
      permissionRelay: false,
      agentRole: 'room_secretary',
    })
  ).data;
  // 记忆工具只对房间秘书 / 总助开放；创建接口不暴露 agentRole，直接改库
  const roleDb = openDb();
  roleDb.prepare("UPDATE agents SET agent_role = 'room_secretary' WHERE id = ?").run(agent.id);
  roleDb.close();

  console.log('\n[1] 向量生成');
  const m1 = await postJson('/memories', {
    content: '周五需要部署到生产环境',
    kind: 'project',
    importance: 0.7,
  });
  const m2 = await postJson('/memories', {
    content: '用户喜欢美式咖啡，不加糖',
    kind: 'preference',
    importance: 0.6,
  });
  check('创建记忆', m1.status === 200 && m2.status === 200, JSON.stringify([m1.status, m2.status]));

  if (available) {
    const embedded = await waitFor(async () => {
      const db = openDb();
      try {
        return Number(db.prepare('SELECT COUNT(*) AS count FROM memory_embeddings').get()?.count ?? 0);
      } finally {
        db.close();
      }
    }, 20_000);
    check('记忆向量已生成', Number(embedded) >= 2, String(embedded));

    const dimDb = openDb();
    const dim = dimDb.prepare('SELECT dim FROM memory_embeddings LIMIT 1').get()?.dim;
    dimDb.close();
    check('向量维度正确', Number(dim) > 0, String(dim));
  }

  console.log('\n[2] 混合召回');
  const sent = (
    await postJson(`/rooms/${room.id}/messages`, { content: '语义测试', agentId: agent.id })
  ).data;
  const tokenDb = openDb();
  const token = tokenDb.prepare('SELECT run_token FROM runs WHERE id = ?').get(sent.run.id)?.run_token;
  tokenDb.prepare("UPDATE runs SET status = 'running', ended_at = NULL WHERE id = ?").run(sent.run.id);
  tokenDb.close();

  const recall = async (query) => {
    // 记忆工具要求运行处于 running；每次调用前重置，避免被其他路径完成
    const db = openDb();
    db.prepare("UPDATE runs SET status = 'running', ended_at = NULL WHERE id = ?").run(sent.run.id);
    db.close();
    const res = await fetch(`${BASE}/bridge/runs/${sent.run.id}/memory/recall`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-run-token': token },
      body: JSON.stringify({ query, limit: 5 }),
    });
    return res.json();
  };

  const exact = await recall('生产环境');
  check(
    '关键词召回仍可用',
    exact.memories?.some((item) => item.content.includes('生产环境')) ?? false,
    JSON.stringify(exact),
  );

  if (available) {
    const deploy = await recall('上线');
    check(
      '语义召回：上线 → 部署',
      deploy.memories?.some((item) => item.content.includes('部署')) ?? false,
      JSON.stringify(deploy),
    );
    const coffee = await recall('咖啡');
    check(
      '语义召回：咖啡 → 美式',
      coffee.memories?.some((item) => item.content.includes('美式')) ?? false,
      JSON.stringify(coffee),
    );
  }

  console.log('\n[3] 删除同步清理向量');
  const memoryId = m2.data?.memory?.id;
  if (memoryId) {
    await getJson(`/memories/${memoryId}`, { method: 'DELETE' });
    const removed = await waitFor(async () => {
      const db = openDb();
      try {
        return !db.prepare('SELECT 1 AS hit FROM memory_embeddings WHERE memory_id = ?').get(memoryId);
      } finally {
        db.close();
      }
    }, 10_000);
    check('删除记忆后清理向量', Boolean(removed), String(memoryId));
  }
} catch (err) {
  failed += 1;
  console.error('  ✘ 测试异常', err instanceof Error ? err.stack : String(err));
  console.error(server.getOutput().slice(-1500));
} finally {
  killTree(bridge?.child);
  killTree(server.child);
  await sleep(500);
  rmSync(dataDir, { recursive: true, force: true });
  console.log(`\n结果：${passed} 通过，${failed} 失败`);
  process.exitCode = failed > 0 ? 1 : 0;
}
