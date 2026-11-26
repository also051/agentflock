import puppeteer from 'puppeteer-core';

const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const URL = 'http://localhost:8787';
const IMAGE = 'C:/ai聊天软件/preview-mobile.png';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await puppeteer.launch({
  executablePath: EDGE,
  headless: true,
  args: ['--no-sandbox', '--disable-gpu', '--font-render-hinting=none'],
});

const page = await browser.newPage();
await page.setViewport({ width: 1600, height: 1000, deviceScaleFactor: 1 });
await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
await sleep(3000);

const input = await page.$('input[type="file"]');
if (!input) throw new Error('未找到图片上传 input');
await input.uploadFile(IMAGE);
await sleep(3000);
console.log('上传预览:', await page.evaluate(() => document.body.innerText.includes('preview-mobile')));

await page.click('textarea');
await page.type('textarea', '@Claude Code 看一下这张图，描述一下内容');
await page.keyboard.press('Enter');
await sleep(7000);

const images = await page.$$eval('img[src^="/api/uploads/"]', (els) => els.map((el) => el.getAttribute('src')));
console.log('聊天图片数量:', images.length, images[0]);
await page.screenshot({ path: 'preview-desktop.png' });

// 灯箱
await page.click('img[src^="/api/uploads/"]');
await sleep(900);
const lightbox = await page.evaluate(() => document.body.innerText.includes('在新标签页打开'));
console.log('灯箱打开:', lightbox);
await page.screenshot({ path: 'preview-lightbox.png' });
await page.keyboard.press('Escape');
await sleep(400);

await browser.close();
console.log('done');
