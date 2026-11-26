import puppeteer from 'puppeteer-core';

const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const URL = 'http://localhost:8787';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await puppeteer.launch({
  executablePath: EDGE,
  headless: true,
  args: ['--no-sandbox', '--disable-gpu'],
});

const page = await browser.newPage();
await page.setViewport({ width: 1600, height: 1000 });
await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
await sleep(3000);

const before = await page.evaluate(() => document.body.innerText.length);
await page.click('textarea');
await page.type('textarea', '@Claude Code 用 TypeScript 写一个二分查找，并说明复杂度', { delay: 10 });
await page.keyboard.press('Enter');
await sleep(8000);

const text = await page.evaluate(() => document.body.innerText);
const checks = {
  用户消息已上屏: text.includes('用 TypeScript 写一个二分查找'),
  收到Agent回复: text.includes('收到远程指令'),
  状态已完成: text.includes('已完成'),
  输入框已清空: await page.$eval('textarea', (el) => el.value === ''),
  SSE连接正常: text.includes('已连接'),
};
console.log(JSON.stringify(checks, null, 2));
console.log('页面文本增长:', (await page.evaluate(() => document.body.innerText.length)) - before);

await page.screenshot({ path: 'preview-desktop.png' });

// 移动端侧栏
await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
await sleep(800);
await page.evaluate(() => document.querySelector('button[title="打开群聊列表"]')?.click());
await sleep(600);
const drawer = await page.evaluate(() => document.body.innerText.includes('新建群聊'));
console.log('移动端侧栏抽屉:', drawer);
await page.screenshot({ path: 'preview-mobile.png' });

await browser.close();
