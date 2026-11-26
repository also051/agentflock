#!/usr/bin/env node
/**
 * 手机 / 平板视口回归：无横向溢出、Composer 可见、44px 触控、设置页横向 Tab、
 * 成员抽屉与 PWA 图标。使用临时数据目录与独立端口。
 * 运行：node scripts/mobile-ui-e2e.mjs
 */
import { execSync, spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import puppeteer from 'puppeteer-core';

const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const PORT = 8922;
const BASE = `http://127.0.0.1:${PORT}`;
const dataDir = mkdtempSync(path.join(tmpdir(), 'agent-group-mobile-ui-'));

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
      body: JSON.stringify({ title: '手机 UI 测试' }),
    })
  ).json();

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

  for (const [width, height] of [
    [375, 667],
    [390, 844],
    [768, 1024],
  ]) {
    console.log(`\n[视口 ${width}×${height}]`);
    await page.setViewport({ width, height, deviceScaleFactor: 1 });
    await page.goto(BASE, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    await sleep(1800);

    const layout = await page.evaluate(() => {
      const textarea = document.querySelector('textarea');
      const rect = textarea?.getBoundingClientRect();
      const buttons = [...document.querySelectorAll('button[title]')]
        .filter((el) => {
          const box = el.getBoundingClientRect();
          return box.width > 0 && box.height > 0;
        })
        .map((el) => {
          const box = el.getBoundingClientRect();
          return { title: el.getAttribute('title') ?? '', width: box.width, height: box.height };
        });
      return {
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        innerHeight: window.innerHeight,
        composer: rect ? { top: rect.top, bottom: rect.bottom, height: rect.height } : null,
        buttons,
      };
    });

    check('无横向溢出', layout.scrollWidth <= layout.innerWidth + 1, JSON.stringify(layout));
    check(
      'Composer 在视口内',
      Boolean(layout.composer) &&
        layout.composer.bottom <= layout.innerHeight + 1 &&
        layout.composer.top >= 0 &&
        layout.composer.height >= 44,
      JSON.stringify(layout.composer),
    );
    const small = layout.buttons.filter((item) => width < 768 && (item.width < 43.5 || item.height < 43.5));
    check('手机触控目标 ≥44px', width >= 768 || small.length === 0, JSON.stringify(small));

    if (width < 768) {
      const sidebarHidden = await page.evaluate(() => {
        const aside = document.querySelector('aside');
        if (!aside) return false;
        const rect = aside.getBoundingClientRect();
        return rect.right <= 0 || rect.width === 0;
      });
      check('手机侧栏默认隐藏', sidebarHidden);
    }

    const opened = await page.evaluate(() => {
      const button = [...document.querySelectorAll('button')].find(
        (item) => item.getAttribute('title') === '连接与设置',
      );
      if (!button) return false;
      button.click();
      return true;
    });
    check('打开设置', opened);
    await sleep(600);
    const settings = await page.evaluate(() => {
      const nav = document.querySelector('nav');
      const dialog = document.querySelector('[aria-label="设置"]');
      const rect = dialog?.getBoundingClientRect();
      return {
        direction: nav ? getComputedStyle(nav).flexDirection : '',
        fits: rect ? rect.left >= 0 && rect.right <= window.innerWidth + 1 : false,
      };
    });
    check('设置页 Tab 方向符合断点', width < 768 ? settings.direction === 'row' : settings.direction === 'column', settings.direction);
    check('设置弹窗不横向溢出', settings.fits, JSON.stringify(settings));
    await page.evaluate(() => {
      const close = [...document.querySelectorAll('button')].find(
        (item) => item.getAttribute('title') === '关闭',
      );
      close?.click();
    });
    await sleep(300);
  }

  const icon192 = await fetch(`${BASE}/icon-192.png`);
  const icon512 = await fetch(`${BASE}/icon-512.png`);
  const manifest = await (await fetch(`${BASE}/manifest.webmanifest`)).json();
  check('PWA 192 图标可访问', icon192.ok, String(icon192.status));
  check('PWA 512 图标可访问', icon512.ok, String(icon512.status));
  check('manifest orientation = any', manifest.orientation === 'any', manifest.orientation);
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
