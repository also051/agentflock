#!/usr/bin/env node
/**
 * 浏览器验证：全局总览弹窗、总部置顶、点击房间切换。
 * 使用临时数据目录与独立端口。运行：node scripts/overview-ui-e2e.mjs
 */
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import puppeteer from 'puppeteer-core';

const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const PORT = 8906;
const BASE = `http://127.0.0.1:${PORT}`;
const dataDir = mkdtempSync(path.join(tmpdir(), 'agent-group-overview-'));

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

  browser = await puppeteer.launch({
    executablePath: EDGE,
    headless: true,
    args: ['--no-sandbox', '--disable-gpu', '--font-render-hinting=none'],
  });
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (err) => errors.push(`${err}\n${err?.stack ?? ''}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(`${msg.text()} @ ${msg.location()?.url ?? ''}:${msg.location()?.lineNumber ?? ''}`);
  });
  await page.setViewport({ width: 1440, height: 960, deviceScaleFactor: 1 });
  await page.goto(BASE, { waitUntil: 'domcontentloaded', timeout: 30_000 });
  await sleep(2500);

  const sidebarText = await page.evaluate(() => document.querySelector('aside')?.innerText ?? '');
  check('侧栏显示总部', sidebarText.includes('总部'));
  check(
    '总部排在群聊之前',
    sidebarText.indexOf('全局调度与总览') >= 0 &&
      sidebarText.indexOf('全局调度与总览') < sidebarText.indexOf('Agent 协作'),
  );

  // 点击「全局总览」
  const clicked = await page.evaluate(() => {
    const button = [...document.querySelectorAll('button')].find((item) =>
      item.textContent?.includes('全局总览'),
    );
    if (!button) return false;
    button.click();
    return true;
  });
  check('点击全局总览', clicked);
  await sleep(1500);

  const overviewText = await page.evaluate(() => document.body.innerText);
  check('总览弹窗打开', overviewText.includes('所有群聊的运行、审批与异常'));
  check('显示统计卡片', overviewText.includes('执行中') && overviewText.includes('待审批'));
  check('显示房间列表', overviewText.includes('全部房间') && overviewText.includes('Agent 群'));

  await page.screenshot({ path: 'preview-overview.png' });
  check('页面无运行时错误', errors.length === 0, errors.slice(0, 3).join(' | '));

  // 点击总览里的「总部」房间卡片
  const openedGlobal = await page.evaluate(() => {
    const button = [...document.querySelectorAll('button')].find(
      (item) => item.textContent?.includes('总部') && item.textContent?.includes('在线'),
    );
    if (!button) return false;
    button.click();
    return true;
  });
  check('点击总部房间', openedGlobal);
  await sleep(1200);
  const afterText = await page.evaluate(() => document.body.innerText);
  check('弹窗关闭并进入总部', !afterText.includes('所有群聊的运行、审批与异常') && afterText.includes('总部'));
  check('切换后无运行时错误', errors.length === 0, errors.slice(0, 3).join(' | '));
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
