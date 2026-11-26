#!/usr/bin/env node
/**
 * 验证：Hub 断线时 Bridge 必须终止仍在运行的子进程，并清理临时 MCP 配置（含运行令牌）。
 * 使用临时数据目录与独立端口。
 * 运行：node scripts/bridge-reconnect-e2e.mjs
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const ROOT = process.cwd();
const PORT = 8904;
const BASE = `http://127.0.0.1:${PORT}`;
const dataDir = mkdtempSync(path.join(tmpdir(), 'agent-group-bridge-'));
const mcpDir = mkdtempSync(path.join(tmpdir(), 'agent-group-bridge-mcp-'));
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

async function waitHealth(timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE}/api/health`);
      if (res.ok) return true;
    } catch {
      // 尚未启动
    }
    await sleep(300);
  }
  return false;
}

async function waitFor(fn, timeoutMs = 15_000, interval = 300) {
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
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let out = '';
  child.stdout.on('data', (chunk) => {
    out += chunk.toString();
  });
  child.stderr.on('data', (chunk) => {
    out += chunk.toString();
  });
  return { child, getOutput: () => out };
}

function startBridge(token) {
  const child = spawn('npm', ['run', 'bridge', '--', '--hub', BASE, '--token', token, '--name', '重连测试桥'], {
    cwd: ROOT,
    shell: true,
    env: { ...process.env, AGENT_GROUP_MCP_DIR: mcpDir },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let out = '';
  child.stdout.on('data', (chunk) => {
    out += chunk.toString();
  });
  child.stderr.on('data', (chunk) => {
    out += chunk.toString();
  });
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
  const res = await fetch(`${BASE}/api${pathname}`, init);
  const text = await res.text();
  return { status: res.status, data: text ? JSON.parse(text) : null };
}

let server = startServer();
let bridge;
try {
  check('服务启动', await waitHealth(), server.getOutput().slice(-400));

  const bridges = (await getJson('/bridges')).data;
  const token = TEST_BRIDGE_TOKEN;
  check('Bridge 列表存在且不返回明文 Token', Boolean(bridges[0]?.id) && !('token' in bridges[0]));

  const room = (
    await getJson('/rooms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '重连测试' }),
    })
  ).data;

  const longTask = path.join(dataDir, 'long-task.mjs');
  writeFileSync(longTask, "console.log('child-started');\nsetInterval(() => {}, 1000);\n", 'utf8');

  const agent = (
    await getJson(`/rooms/${room.id}/agents`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: '长任务',
        command: `node "${longTask.replace(/\\/g, '/')}"`,
        bridgeId: bridges[0].id,
        cliPreset: 'kscc',
        permissionRelay: true,
        permissionLevel: 'workspace',
      }),
    })
  ).data;
  check('创建长任务 Agent', Boolean(agent?.id), JSON.stringify(agent));

  bridge = startBridge(token);
  check(
    'Bridge 已连接',
    await waitFor(() => bridge.getOutput().includes('已连接'), 20_000),
    bridge.getOutput().slice(-400),
  );

  const sent = (
    await getJson(`/rooms/${room.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: '@长任务 开始执行', agentId: agent.id }),
    })
  ).data;
  const runId = sent?.run?.id;
  check('运行已创建', Boolean(runId));

  const started = await waitFor(async () => {
    const messages = (await getJson(`/rooms/${room.id}/messages`)).data;
    const message = messages?.find((item) => item.runId === runId);
    return Boolean(message?.content.includes('child-started'));
  }, 20_000);
  check('子进程已启动并回传输出', started, bridge.getOutput().slice(-500));

  const configFile = path.join(mcpDir, `run-${runId}.json`);
  check('生成临时 MCP 配置', existsSync(configFile));

  console.log('\n[提示词]');
  const echoAgent = (
    await getJson(`/rooms/${room.id}/agents`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: '回显',
        command: 'node -e "process.stdin.pipe(process.stdout)"',
        bridgeId: bridges[0].id,
        cliPreset: 'custom',
        permissionRelay: false,
      }),
    })
  ).data;
  const echoSent = (
    await getJson(`/rooms/${room.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: '@回显 测试提示词', agentId: echoAgent.id }),
    })
  ).data;
  const echoRunId = echoSent?.run?.id;
  const echoContent = await waitFor(async () => {
    const messages = (await getJson(`/rooms/${room.id}/messages`)).data;
    const message = messages?.find((item) => item.runId === echoRunId);
    return message?.content?.includes('测试提示词') ? message.content : false;
  }, 20_000);
  check('非总助运行不注入总助协议', Boolean(echoContent) && !echoContent.includes('[总助工作协议]'));
  check(
    '工具提示明确与用户消息无关（不诱导“用户发图”）',
    Boolean(echoContent) &&
      echoContent.includes('[工具能力·与用户消息无关]') &&
      !echoContent.includes('[发送图片]'),
    String(echoContent).slice(0, 300),
  );

  console.log('\n[断线]');
  killTree(server.child);
  const killedLog = await waitFor(() => bridge.getOutput().includes('Hub 连接中断'), 15_000);
  check('Bridge 检测到断线', killedLog, bridge.getOutput().slice(-600));
  check('Bridge 终止仍在运行的子进程', bridge.getOutput().includes('终止 长任务'), bridge.getOutput().slice(-600));
  check(
    '清理临时 MCP 配置（含运行令牌）',
    await waitFor(() => !existsSync(configFile), 5_000),
    configFile,
  );
  const leftovers = existsSync(mcpDir)
    ? readdirSync(mcpDir).filter((name) => name.startsWith('run-'))
    : [];
  check('没有遗留运行令牌文件', leftovers.length === 0, leftovers.join(', '));
} finally {
  killTree(bridge?.child);
  killTree(server.child);
  await sleep(500);
  try {
    rmSync(dataDir, { recursive: true, force: true });
  } catch {
    // 忽略
  }
}

console.log(`\n结果：${passed} 通过，${failed} 失败`);
process.exit(failed ? 1 : 0);
