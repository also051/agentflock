#!/usr/bin/env node
/**
 * 浏览器验证：长期记忆面板（添加 / 搜索 / 删除 / 恢复 / 会话 Tab）。
 * 使用临时数据目录与独立端口。运行：node scripts/memory-ui-e2e.mjs
 */
import { execSync, spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import puppeteer from 'puppeteer-core';

const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const PORT = 8908;
const BASE = `http://127.0.0.1:${PORT}`;
const dataDir = mkdtempSync(path.join(tmpdir(), 'agent-group-memory-ui-'));

// 确保测试的是当前源码构建产物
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
    const button = [...document.querySelectorAll('button')].find((item) =>
      item.textContent?.includes('长期记忆'),
    );
    if (!button) return false;
    button.click();
    return true;
  });
  check('侧栏打开长期记忆', opened);
  await sleep(1200);

  let text = await page.evaluate(() => document.body.innerText);
  check('记忆面板打开', text.includes('全局共享') && text.includes('添加记忆'));
  check('空状态提示', text.includes('还没有记忆'));

  // 预置一条不相关记忆，用于验证搜索确实在过滤
  await fetch(`${BASE}/api/memories`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: '另一条不相关的内容：周末安排', kind: 'event' }),
  });

  // 添加记忆
  await page.evaluate(() => {
    const textarea = document.querySelector('textarea[placeholder^="例如"]');
    if (!textarea) return;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
    setter.call(textarea, 'UI 记忆测试：用户喜欢深色主题');
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await sleep(300);
  const saved = await page.evaluate(() => {
    const button = [...document.querySelectorAll('button')].find(
      (item) => item.textContent?.trim() === '保存',
    );
    if (!button) return false;
    button.click();
    return true;
  });
  check('点击保存', saved);

  const added = await page.evaluate(async () => {
    for (let i = 0; i < 30; i += 1) {
      if (document.body.innerText.includes('UI 记忆测试：用户喜欢深色主题')) return true;
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    return false;
  });
  check('记忆出现在列表', added);

  // 搜索
  await page.evaluate(() => {
    const input = document.querySelector('input[placeholder="搜索记忆内容…"]');
    if (!input) return;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(input, '深色主题');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await page.evaluate(() => {
    const button = [...document.querySelectorAll('button')].find((item) => item.textContent?.trim() === '搜索');
    if (button) button.click();
  });
  await sleep(1200);
  text = await page.evaluate(() => document.body.innerText);
  check('搜索命中', text.includes('UI 记忆测试：用户喜欢深色主题'));
  check('搜索会过滤掉不相关记忆', !text.includes('周末安排'));

  // 删除 -> 查看已删除 -> 恢复
  await page.evaluate(() => {
    const button = [...document.querySelectorAll('button')].find((item) => item.textContent?.includes('遗忘'));
    if (button) button.click();
  });
  await sleep(1200);
  text = await page.evaluate(() => document.body.innerText);
  check('删除后从有效列表移除', !text.includes('UI 记忆测试：用户喜欢深色主题'));

  await page.evaluate(() => {
    const selects = [...document.querySelectorAll('select')];
    const select = selects.find((item) => [...item.options].some((option) => option.value === 'deleted'));
    if (!select) return;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set;
    setter.call(select, 'deleted');
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await sleep(1200);
  text = await page.evaluate(() => document.body.innerText);
  check('已删除列表可见', text.includes('已删除') && text.includes('UI 记忆测试：用户喜欢深色主题'));

  await page.evaluate(() => {
    const button = [...document.querySelectorAll('button')].find((item) => item.textContent?.includes('恢复'));
    if (button) button.click();
  });
  await sleep(1200);

  await page.evaluate(() => {
    const selects = [...document.querySelectorAll('select')];
    const select = selects.find((item) => [...item.options].some((option) => option.value === 'active'));
    if (!select) return;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set;
    setter.call(select, 'active');
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await sleep(1200);
  text = await page.evaluate(() => document.body.innerText);
  check('恢复后回到有效列表', text.includes('UI 记忆测试：用户喜欢深色主题'));

  // 承诺 Tab
  await page.evaluate(() => {
    const button = [...document.querySelectorAll('button')].find((item) => item.textContent?.includes('承诺'));
    if (button) button.click();
  });
  await sleep(800);
  text = await page.evaluate(() => document.body.innerText);
  check('承诺 Tab 可用', text.includes('添加承诺 / 待办'));

  await page.evaluate(() => {
    const textarea = document.querySelector('textarea[placeholder^="例如：本周五"]');
    if (!textarea) return;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
    setter.call(textarea, 'UI 承诺测试：周五前给出部署方案');
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await page.evaluate(() => {
    const button = [...document.querySelectorAll('button')].find((item) => item.textContent?.trim() === '保存');
    if (button) button.click();
  });
  const commitmentAdded = await page.evaluate(async () => {
    for (let i = 0; i < 30; i += 1) {
      if (document.body.innerText.includes('UI 承诺测试：周五前给出部署方案')) return true;
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    return false;
  });
  check('添加承诺', commitmentAdded);

  await page.evaluate(() => {
    const button = [...document.querySelectorAll('button')].find((item) => item.textContent?.includes('标记完成'));
    if (button) button.click();
  });
  await sleep(1000);
  await page.evaluate(() => {
    const selects = [...document.querySelectorAll('select')];
    const select = selects.find((item) => [...item.options].some((option) => option.value === 'done'));
    if (!select) return;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set;
    setter.call(select, 'done');
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await sleep(1000);
  text = await page.evaluate(() => document.body.innerText);
  check('承诺可标记完成', text.includes('UI 承诺测试：周五前给出部署方案'));

  // 会话 Tab
  await page.evaluate(() => {
    const button = [...document.querySelectorAll('button')].find((item) => item.textContent?.trim() === '会话');
    if (button) button.click();
  });
  await sleep(800);
  text = await page.evaluate(() => document.body.innerText);
  check('会话 Tab 可用', text.includes('还没有可恢复的会话'));

  await page.screenshot({ path: 'preview-memory.png' });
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
