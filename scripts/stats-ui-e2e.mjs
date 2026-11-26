#!/usr/bin/env node
/**
 * 运行统计面板 UI 回归：侧栏入口、指标卡、范围切换、历史报告与移动端布局。
 * 运行：node scripts/stats-ui-e2e.mjs
 */
import { execSync, spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import puppeteer from 'puppeteer-core';

const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const PORT = 8923;
const BASE = `http://127.0.0.1:${PORT}`;
const dataDir = mkdtempSync(path.join(tmpdir(), 'agent-group-stats-ui-'));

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
  await (
    await fetch(`${BASE}/api/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '统计 UI 测试' }),
    })
  ).json();

  browser = await puppeteer.launch({
    executablePath: EDGE,
    headless: true,
    args: ['--no-sandbox', '--disable-gpu', '--font-render-hinting=none'],
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 800 });
  await page.goto(BASE, { waitUntil: 'networkidle2' });
  await sleep(1200);

  const entry = await page.evaluate(() =>
    Array.from(document.querySelectorAll('button')).some((button) =>
      button.textContent?.includes('运行统计'),
    ),
  );
  check('侧栏有运行统计入口', entry);

  await page.evaluate(() => {
    const target = Array.from(document.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('运行统计'),
    );
    target?.click();
  });
  await sleep(900);
  const panelOpen = await page.evaluate(() => Boolean(document.querySelector('[aria-label="运行统计"]')));
  check('点击打开统计面板', panelOpen);

  const metrics = await page.$$eval('[aria-label="运行统计"] p', (nodes) =>
    nodes.map((node) => node.textContent?.trim() ?? ''),
  );
  check(
    '指标卡渲染',
    ['消息', '运行', '成功率', '平均耗时'].every((label) => metrics.includes(label)),
    JSON.stringify(metrics.slice(0, 24)),
  );

  const rangeSwitched = await page.evaluate(() => {
    const target = Array.from(document.querySelectorAll('[aria-label="运行统计"] button')).find(
      (button) => button.textContent?.trim() === '30 天',
    );
    target?.click();
    return Boolean(target);
  });
  check('范围切换可用', rangeSwitched);
  await sleep(600);

  const reportSection = await page.evaluate(
    () => document.querySelector('[aria-label="运行统计"]')?.textContent?.includes('历史报告') ?? false,
  );
  check('历史报告区域', reportSection);

  const generateButtons = await page.evaluate(() =>
    Array.from(document.querySelectorAll('[aria-label="运行统计"] button')).filter(
      (button) => button.textContent?.includes('生成周报') || button.textContent?.includes('生成月报'),
    ).length,
  );
  check('手动生成按钮存在', generateButtons === 2, String(generateButtons));

  await page.setViewport({ width: 375, height: 667 });
  await sleep(500);
  const mobile = await page.evaluate(() => {
    const panel = document.querySelector('[aria-label="运行统计"]');
    return {
      exists: Boolean(panel),
      overflow: document.documentElement.scrollWidth - window.innerWidth,
    };
  });
  check('移动端无横向溢出', mobile.exists && mobile.overflow <= 1, JSON.stringify(mobile));

  const closed = await page.evaluate(() => {
    const panel = document.querySelector('[aria-label="运行统计"]');
    const button = panel?.querySelector('button[title="关闭"]');
    button?.click();
    return true;
  });
  await sleep(400);
  const panelClosed = await page.evaluate(
    () => !document.querySelector('[aria-label="运行统计"]'),
  );
  check('关闭按钮可用', closed && panelClosed);
} catch (err) {
  failed += 1;
  console.error('  ✘ 测试异常', err instanceof Error ? err.stack : String(err));
  console.error(serverOut.slice(-1500));
} finally {
  await browser?.close();
  try {
    spawnSync('taskkill', ['/pid', String(server.pid), '/T', '/F'], { windowsHide: true });
  } catch {
    // 忽略
  }
  await sleep(400);
  rmSync(dataDir, { recursive: true, force: true });
  console.log(`\n结果：${passed} 通过，${failed} 失败`);
  process.exitCode = failed > 0 ? 1 : 0;
}
