#!/usr/bin/env node
/**
 * 浏览器验证：会话摘要状态、摘要预览、压缩按钮与成员上下文徽章。
 * 使用临时数据目录与独立端口。运行：node scripts/session-summary-ui-e2e.mjs
 */
import { execSync, spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import puppeteer from 'puppeteer-core';

const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const PORT = 8917;
const BASE = `http://127.0.0.1:${PORT}`;
const dataDir = mkdtempSync(path.join(tmpdir(), 'agent-group-summary-ui-'));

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
server.stdout.on('data', (chunk) => (serverOut += chunk.toString()));
server.stderr.on('data', (chunk) => (serverOut += chunk.toString()));

let browser;
try {
  check('服务启动', await waitHealth(), serverOut.slice(-400));

  const room = await (
    await fetch(`${BASE}/api/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '摘要 UI 测试' }),
    })
  ).json();
  const detail = await (await fetch(`${BASE}/api/rooms/${room.id}`)).json();
  const secretary = detail.agents.find((agent) => agent.agentRole === 'room_secretary');
  check('房间秘书存在', Boolean(secretary?.id));

  const db = new DatabaseSync(path.join(dataDir, 'app.db'));
  db.exec('PRAGMA busy_timeout = 5000');
  const now = Date.now();
  db.prepare(
    `INSERT OR REPLACE INTO agent_sessions
      (agent_id, room_id, session_id, updated_at, summary, summary_up_to_message_id, summary_updated_at, summary_attempts)
     VALUES (?,?,?,?,?,?,?,0)`,
  ).run(
    secretary.id,
    room.id,
    '',
    now,
    '## 会话摘要\n\n- 已完成：整理历史消息\n- 未闭环：待审批事项\n- 下一步：继续推进部署',
    null,
    now,
  );
  db.close();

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
    const button = [...document.querySelectorAll('button')].find((item) => item.textContent?.includes('长期记忆'));
    if (!button) return false;
    button.click();
    return true;
  });
  check('打开长期记忆面板', opened);
  await sleep(1200);

  const sessionsTab = await page.evaluate(() => {
    const button = [...document.querySelectorAll('button')].find((item) => item.textContent?.trim() === '会话');
    if (!button) return false;
    button.click();
    return true;
  });
  check('切换到会话 Tab', sessionsTab);
  await sleep(1200);

  let text = await page.evaluate(() => document.body.innerText);
  check('显示已压缩状态', text.includes('已压缩'));
  check('显示摘要预览', text.includes('整理历史消息'));
  check('显示压缩按钮', text.includes('压缩上下文'));

  const expanded = await page.evaluate(() => {
    const button = [...document.querySelectorAll('button')].find((item) => item.textContent?.includes('整理历史消息'));
    if (!button) return false;
    button.click();
    return true;
  });
  check('展开完整摘要', expanded);
  await sleep(400);
  text = await page.evaluate(() => document.body.innerText);
  check('完整摘要包含下一步', text.includes('继续推进部署'));

  await page.screenshot({ path: 'preview-session-summary.png' });

  const badge = await page.evaluate(() => document.body.innerText);
  check('成员面板显示上下文徽章', badge.includes('上下文：已压缩') || badge.includes('已压缩'));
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
