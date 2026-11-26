import puppeteer from 'puppeteer-core';

const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const URL = 'http://localhost:8787';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await puppeteer.launch({
  executablePath: EDGE,
  headless: true,
  args: ['--no-sandbox', '--disable-gpu', '--font-render-hinting=none'],
});

async function shot(viewport, path, action) {
  const page = await browser.newPage();
  await page.setViewport(viewport);
  await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await sleep(3000);
  if (action) await action(page);
  await page.screenshot({ path });
  await page.close();
  console.log('saved', path);
}

await shot({ width: 1600, height: 1000, deviceScaleFactor: 1 }, 'preview-desktop.png');

await shot({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true }, 'preview-mobile.png');

await shot({ width: 1600, height: 1000 }, 'preview-settings.png', async (page) => {
  await page.evaluate(() => document.querySelector('button[title="连接与设置"]')?.click());
  await sleep(1500);
});

await shot({ width: 1600, height: 1000 }, 'preview-agent-editor.png', async (page) => {
  await page.evaluate(() => {
    const button = [...document.querySelectorAll('button')].find((b) => b.textContent?.includes('添加 Agent'));
    button?.click();
  });
  await sleep(1200);
});

await browser.close();
console.log('done');
