import puppeteer from 'puppeteer-core';
import { existsSync } from 'node:fs';

const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const URL = 'http://localhost:8787';
const FILE = 'C:/ai聊天软件/scripts/tool-auth-demo.txt';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await puppeteer.launch({
  executablePath: EDGE,
  headless: true,
  args: ['--no-sandbox', '--disable-gpu', '--font-render-hinting=none'],
});

async function clickText(page, text) {
  return page.evaluate((t) => {
    const el = [...document.querySelectorAll('button')].find((b) => (b.textContent ?? '').includes(t));
    if (!el) return false;
    el.click();
    return true;
  }, text);
}

// 桌面
let page = await browser.newPage();
await page.setViewport({ width: 1600, height: 1000, deviceScaleFactor: 1 });
await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
await sleep(3000);
await page.screenshot({ path: 'preview-desktop.png' });
console.log('desktop ok');

// 设置 → 关于
await page.evaluate(() => document.querySelector('button[title="连接与设置"]')?.click());
await sleep(800);
await clickText(page, '关于');
await sleep(600);
await page.screenshot({ path: 'preview-settings.png' });
console.log('settings ok');
await page.keyboard.press('Escape');
await sleep(400);

// 编辑第一个 Agent（Claude Code 预设）
await page.evaluate(() => {
  const buttons = [...document.querySelectorAll('button[title="编辑 Agent"]')];
  buttons[buttons.length - 1]?.click();
});
await sleep(900);
await page.evaluate(() => {
  const scrollers = [...document.querySelectorAll('div')].filter((el) => {
    const style = getComputedStyle(el);
    return (style.overflowY === 'auto' || style.overflowY === 'scroll') && el.scrollHeight > el.clientHeight;
  });
  const target = scrollers[scrollers.length - 1];
  if (target) target.scrollTop = target.scrollHeight;
});
await sleep(600);
await page.screenshot({ path: 'preview-agent-editor.png' });
console.log('agent editor ok');
await page.keyboard.press('Escape');
await sleep(500);

// 允许本次
const clicked = await clickText(page, '允许本次');
await sleep(6000);
console.log('点击允许本次:', clicked, '| 文件已创建:', existsSync(FILE));
await page.screenshot({ path: 'preview-approved.png' });
await page.close();

// 移动端
page = await browser.newPage();
await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
await sleep(3000);
await page.screenshot({ path: 'preview-mobile.png' });
console.log('mobile ok');
await page.close();

await browser.close();
console.log('done');
