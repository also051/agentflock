import puppeteer from 'puppeteer-core';

const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const URL = 'http://localhost:8787';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await puppeteer.launch({
  executablePath: EDGE,
  headless: true,
  args: ['--no-sandbox', '--disable-gpu', '--font-render-hinting=none'],
});

async function newPage(viewport) {
  const page = await browser.newPage();
  await page.setViewport(viewport);
  await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await sleep(3000);
  return page;
}

async function clickText(page, text) {
  return page.evaluate((t) => {
    const el = [...document.querySelectorAll('button')].find((b) => (b.textContent ?? '').includes(t));
    if (!el) return false;
    el.click();
    return true;
  }, text);
}

// 1. 桌面（待审批卡片）
let page = await newPage({ width: 1600, height: 1000, deviceScaleFactor: 1 });
await page.screenshot({ path: 'preview-desktop.png' });
console.log('desktop ok');

// 2. 设置 → 关于
await page.evaluate(() => document.querySelector('button[title="连接与设置"]')?.click());
await sleep(800);
await clickText(page, '关于');
await sleep(600);
await page.screenshot({ path: 'preview-settings.png' });
console.log('settings ok');
await page.keyboard.press('Escape');
await sleep(400);

// 3. 成员编辑 → 权限区
await page.evaluate(() => document.querySelector('button[title="编辑 Agent"]')?.click());
await sleep(800);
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

// 4. 点击允许执行
const approved = await clickText(page, '允许执行');
await sleep(6000);
const text = await page.evaluate(() => document.body.innerText);
console.log('点击允许:', approved, '| 待审批卡片已消失:', !text.includes('待审批'), '| 已完成出现:', text.includes('已完成'));
await page.screenshot({ path: 'preview-approved.png' });
await page.close();

// 5. 移动端（重新制造一个待审批）
await fetch('http://localhost:8787/api/rooms/' + process.env.ROOM_ID + '/messages', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ content: '@Claude Code 清空测试数据库并发布到生产' }),
}).catch(() => null);

page = await newPage({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
await page.screenshot({ path: 'preview-mobile.png' });
console.log('mobile ok');
await page.close();

await browser.close();
console.log('done');
