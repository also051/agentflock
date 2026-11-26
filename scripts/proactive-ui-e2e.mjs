#!/usr/bin/env node
/**
 * 浏览器验证：主动提醒面板、未读徽章、卡片动作与设置 Tab。
 * 使用临时数据目录与独立端口。运行：node scripts/proactive-ui-e2e.mjs
 */
import { execSync, spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import puppeteer from 'puppeteer-core';

const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const PORT = 8915;
const BASE = `http://127.0.0.1:${PORT}`;
const dataDir = mkdtempSync(path.join(tmpdir(), 'agent-group-proactive-ui-'));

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
  env: {
    ...process.env,
    PORT: String(PORT),
    AGENT_GROUP_DATA_DIR: dataDir,
    AGENT_PROACTIVE_TICK_MS: '600000',
    AGENT_MEMORY_EXTRACTION_DELAY_MS: '600000',
  },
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
      body: JSON.stringify({ title: '主动 UI 测试' }),
    })
  ).json();

  const db = new DatabaseSync(path.join(dataDir, 'app.db'));
  db.exec('PRAGMA busy_timeout = 5000');
  const now = Date.now();
  const attentionId = 'ui-attention-1';
  const decisionId = 'ui-decision-1';
  db.prepare(
    `INSERT INTO attention_items (id, dedupe_key, kind, priority, status, room_id, room_title, ref_id,
      title, detail, reason, actions_json, occurrence_count, first_seen_at, last_seen_at,
      cooldown_until, snoozed_until, decision_id, delivered_at, resolved_at, resolve_reason,
      created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,NULL,NULL,NULL,NULL,?,?)`,
  ).run(
    attentionId,
    'pending_approval|ui|run-1',
    'pending_approval',
    'P1',
    'open',
    room.id,
    room.title,
    'run-1',
    '等待审批：UI 测试',
    '审批已等待 11 分钟',
    '审批已等待 11 分钟，请尽快处理',
    JSON.stringify([{ label: '查看', kind: 'open_room', roomId: room.id }]),
    1,
    now,
    now,
    null,
    now,
    now,
  );
  db.prepare(
    `INSERT INTO proactive_decisions (id, trigger, checkpoint_key, room_id, decision, priority, reason,
      message, defer_until, actions_json, attention_ids, candidate_ids, run_id, attempt, token_estimate,
      status, error_code, error, delivered_message_id, created_at, evaluated_at, sent_at)
     VALUES (?,?,?,?,?,?,?,?,NULL,?,?,?,NULL,1,1000,?,NULL,NULL,NULL,?,?,?)`,
  ).run(
    decisionId,
    'checkpoint',
    'ui-checkpoint',
    room.id,
    'send',
    'P1',
    '演示理由：审批等待过久',
    '**主动提醒**\n\n审批等待过久，请处理。',
    JSON.stringify([{ label: '查看', kind: 'open_room', roomId: room.id }]),
    JSON.stringify([attentionId]),
    JSON.stringify([attentionId]),
    'sent',
    now,
    now,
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
  await sleep(3000);

  const badge = await page.evaluate(() => {
    const button = [...document.querySelectorAll('button')].find((item) => item.textContent?.includes('主动提醒'));
    return button?.textContent?.replace(/\s+/g, ' ').trim() ?? '';
  });
  check('侧栏显示主动提醒徽章', badge.includes('主动提醒') && badge.includes('1'), badge);

  const opened = await page.evaluate(() => {
    const button = [...document.querySelectorAll('button')].find((item) => item.textContent?.includes('主动提醒'));
    if (!button) return false;
    button.click();
    return true;
  });
  check('打开主动提醒面板', opened);
  await sleep(1500);

  let text = await page.evaluate(() => document.body.innerText);
  check('面板标题与说明', text.includes('总助在检查点判断是否打扰你'));
  check('简报 Tab 显示判断理由', text.includes('演示理由：审批等待过久'));

  await page.screenshot({ path: 'preview-proactive.png' });

  const attentionTab = await page.evaluate(() => {
    const button = [...document.querySelectorAll('button')].find((item) => item.textContent?.includes('关注'));
    if (!button) return false;
    button.click();
    return true;
  });
  check('切换到关注 Tab', attentionTab);
  await sleep(800);
  text = await page.evaluate(() => document.body.innerText);
  check('关注卡片显示标题', text.includes('等待审批：UI 测试'));
  check('关注卡片显示优先级', text.includes('P1 重要'));
  check('非提案项不显示去批准', !text.includes('去批准'));

  const expand = await page.evaluate(() => {
    const button = [...document.querySelectorAll('button')].find((item) => item.textContent?.includes('为什么提醒我'));
    if (!button) return false;
    button.click();
    return true;
  });
  check('展开为什么提醒我', expand);
  await sleep(400);
  text = await page.evaluate(() => document.body.innerText);
  check('显示判断理由', text.includes('审批已等待 11 分钟，请尽快处理'));

  const dismissed = await page.evaluate(() => {
    const button = [...document.querySelectorAll('button')].find((item) => item.textContent?.includes('忽略'));
    if (!button) return false;
    button.click();
    return true;
  });
  check('点击忽略', dismissed);
  await sleep(1500);
  const afterDismiss = await page.evaluate(() => document.body.innerText);
  check('忽略后从关注列表移除', !afterDismiss.includes('等待审批：UI 测试'));

  await page.evaluate(() => {
    const button = [...document.querySelectorAll('button')].find((item) => item.textContent?.includes('连接与设置'));
    if (button) button.click();
  });
  await sleep(800);
  const settingsTab = await page.evaluate(() => {
    const buttons = [...document.querySelectorAll('button')].filter(
      (item) => item.textContent?.trim() === '主动提醒',
    );
    const button = buttons[buttons.length - 1];
    if (!button) return false;
    button.click();
    return true;
  });
  check('设置中打开主动提醒 Tab', settingsTab);
  await sleep(1000);
  text = await page.evaluate(() => document.body.innerText);
  check('设置显示主动级别', text.includes('平衡') || text.includes('主动级别'), text.slice(0, 300));
  check('设置显示静默时段', text.includes('静默'));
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
