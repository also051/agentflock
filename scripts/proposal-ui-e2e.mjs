#!/usr/bin/env node
/**
 * 浏览器验证：行动提案面板（待处理 / 批准 / 信任中心）。
 * 使用临时数据目录与独立端口。运行：node scripts/proposal-ui-e2e.mjs
 */
import { execSync, spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import puppeteer from 'puppeteer-core';

const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const PORT = 8913;
const BASE = `http://127.0.0.1:${PORT}`;
const dataDir = mkdtempSync(path.join(tmpdir(), 'agent-group-proposal-ui-'));

execSync('npm run build', { cwd: process.cwd(), stdio: 'ignore' });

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

const server = spawn('npm', ['start'], {
  cwd: process.cwd(),
  shell: true,
  env: { ...process.env, PORT: String(PORT), AGENT_GROUP_DATA_DIR: dataDir },
  stdio: ['ignore', 'pipe', 'pipe'],
  windowsHide: true,
});
let serverOut = '';
server.stdout.on('data', (chunk) => {
  serverOut += chunk.toString();
});
server.stderr.on('data', (chunk) => {
  serverOut += chunk.toString();
});

let browser;
try {
  check('服务启动', await waitHealth(), serverOut.slice(-400));

  const rooms = await (await fetch(`${BASE}/api/rooms`)).json();
  const globalRoom = rooms.find((room) => room.kind === 'global');
  const globalDetail = await (await fetch(`${BASE}/api/rooms/${globalRoom.id}`)).json();
  const assistant = globalDetail.agents.find((agent) => agent.agentRole === 'global_assistant');
  const targetRoom = await (
    await fetch(`${BASE}/api/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '提案 UI 测试' }),
    })
  ).json();

  const db = new DatabaseSync(path.join(dataDir, 'app.db'));
  db.exec('PRAGMA busy_timeout = 5000');
  db.prepare('UPDATE agents SET bridge_id = NULL WHERE id = ?').run(assistant.id);
  const sent = await (
    await fetch(`${BASE}/api/rooms/${globalRoom.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: '准备提案 UI', agentId: assistant.id }),
    })
  ).json();
  const runToken = db.prepare('SELECT run_token FROM runs WHERE id = ?').get(sent.run.id)?.run_token;
  db.prepare("UPDATE runs SET status = 'running', started_at = ? WHERE id = ?").run(Date.now(), sent.run.id);
  db.close();

  const proposal = await (
    await fetch(`${BASE}/api/bridge/runs/${sent.run.id}/proposals`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-run-token': runToken },
      body: JSON.stringify({
        type: 'post_message',
        roomId: targetRoom.id,
        payload: { content: 'UI 提案批准后的消息' },
        rationale: '验证提案面板批准流程',
        risk: 'low',
      }),
    })
  ).json();
  check('预置提案', proposal?.status === 'pending');

  browser = await puppeteer.launch({
    executablePath: EDGE,
    headless: true,
    args: ['--no-sandbox', '--disable-gpu', '--font-render-hinting=none'],
  });
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (err) => errors.push(String(err)));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(msg.text());
  });
  page.on('dialog', (dialog) => void dialog.accept());

  await page.setViewport({ width: 1440, height: 960, deviceScaleFactor: 1 });
  await page.goto(BASE, { waitUntil: 'domcontentloaded', timeout: 30_000 });
  await sleep(2500);

  const opened = await page.evaluate(() => {
    const button = [...document.querySelectorAll('button')].find((item) => item.textContent?.includes('行动提案'));
    if (!button) return false;
    button.click();
    return true;
  });
  check('侧栏打开行动提案', opened);
  await sleep(1200);

  let text = await page.evaluate(() => document.body.innerText);
  check('提案面板打开', text.includes('总助的跨房间写操作都需要您批准'));
  check('显示提案理由', text.includes('验证提案面板批准流程'));
  check('显示目标房间', text.includes('提案 UI 测试'));

  await page.screenshot({ path: 'preview-proposal.png' });

  const approved = await page.evaluate(() => {
    const button = [...document.querySelectorAll('button')].find((item) => item.textContent?.trim() === '批准');
    if (!button) return false;
    button.click();
    return true;
  });
  check('点击批准', approved);

  const messageSent = await (async () => {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const messages = await (await fetch(`${BASE}/api/rooms/${targetRoom.id}/messages`)).json();
      if (messages.some((message) => message.content.includes('UI 提案批准后的消息'))) return true;
      await sleep(300);
    }
    return false;
  })();
  check('批准后消息发送到目标房间', messageSent);

  await page.evaluate(() => {
    const button = [...document.querySelectorAll('button')].find((item) => item.textContent?.includes('信任中心'));
    if (button) button.click();
  });
  await sleep(600);
  text = await page.evaluate(() => document.body.innerText);
  check('信任中心 Tab 可用', text.includes('信任按「房间 + 动作」授权'));
  check('页面无运行时错误', errors.length === 0, errors.slice(0, 3).join(' | '));
} finally {
  await browser?.close();
  if (server.exitCode === null) {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/pid', String(server.pid), '/T', '/F'], { windowsHide: true });
    } else {
      server.kill('SIGTERM');
    }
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
