import puppeteer from 'puppeteer-core';
import { existsSync, readFileSync } from 'node:fs';

const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const URL = 'http://localhost:8787';
const B = 'http://localhost:8787/api';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tag = Date.now().toString().slice(-6);
const file = `C:/ai聊天软件/scripts/clarify-e2e-${tag}.txt`;

async function send(content) {
  const rooms = await (await fetch(`${B}/rooms`)).json();
  const room = rooms.find((r) => r.title === 'Agent 群') ?? rooms[0];
  const res = await fetch(`${B}/rooms/${room.id}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content }),
  });
  const body = await res.json();
  return { room, run: body.run };
}

async function waitClarification(roomId, timeoutSec = 150) {
  for (let i = 0; i < timeoutSec; i += 1) {
    await sleep(1000);
    const detail = await (await fetch(`${B}/rooms/${roomId}`)).json();
    for (const permission of (detail.permissions ?? []).filter((p) => p.status === 'pending')) {
      if (/AskUserQuestion/i.test(permission.toolName)) {
        await fetch(`${B}/permissions/${permission.id}/decide`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ decision: 'deny', reason: '请使用 agent_group 的 ask_user 工具' }),
        });
      } else {
        await fetch(`${B}/permissions/${permission.id}/decide`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ decision: 'allow', scope: 'once' }),
        });
      }
    }
    const pending = (detail.clarifications ?? []).find((c) => c.status === 'pending');
    if (pending) return pending;
  }
  const detail = await (await fetch(`${B}/rooms/${roomId}`)).json();
  console.log(
    '诊断 | runs:',
    detail.runs.slice(0, 3).map((r) => r.status).join(','),
    '| permissions:',
    (detail.permissions ?? []).map((p) => p.toolName).join(','),
  );
  return null;
}

const { room, run } = await send(
  '需求很模糊，请必须先调用 ask_user 向我确认后再执行：帮我处理一下那个事情，尽快。',
);
console.log('parent run:', run?.status, run?.id?.slice(0, 8));

const clarification = await waitClarification(room.id);
if (!clarification) throw new Error('未收到澄清提问');
console.log('提问:', clarification.question.slice(0, 100));
console.log('选项数:', clarification.options.length);

// 截图：桌面 + 移动端（澄清卡片）
const browser = await puppeteer.launch({
  executablePath: EDGE,
  headless: true,
  args: ['--no-sandbox', '--disable-gpu', '--font-render-hinting=none'],
});
const page = await browser.newPage();
await page.setViewport({ width: 1600, height: 1000, deviceScaleFactor: 1 });
await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
await sleep(3000);
await page.screenshot({ path: 'preview-desktop.png' });
const mobile = await browser.newPage();
await mobile.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
await mobile.goto(URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
await sleep(3000);
await mobile.screenshot({ path: 'preview-mobile.png' });
await browser.close();
console.log('screenshots ok');

// 回答
await fetch(`${B}/rooms/${room.id}/clarifications/${clarification.id}/answer`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    answer: `请创建一个文件 scripts/clarify-e2e-${tag}.txt，内容 hello-clarify，然后告诉我结果。`,
  }),
});
console.log('已回答，等待执行…');

let done = false;
for (let i = 0; i < 150; i += 1) {
  await sleep(1500);
  const detail = await (await fetch(`${B}/rooms/${room.id}`)).json();
  for (const permission of (detail.permissions ?? []).filter((p) => p.status === 'pending')) {
    await fetch(`${B}/permissions/${permission.id}/decide`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'allow', scope: 'once' }),
    });
  }
  const current = detail.runs.find((r) => r.id === run.id);
  if (current && !['running', 'queued', 'pending_approval'].includes(current.status)) {
    console.log('parent done:', current.status);
    done = true;
    break;
  }
}
if (!done) console.log('⚠️ 超时未完成');

const detail = await (await fetch(`${B}/rooms/${room.id}`)).json();
const messages = await (await fetch(`${B}/rooms/${room.id}/messages`)).json();
const questionIndex = messages.findIndex((m) => m.meta?.clarification === true);
const answerIndex = messages.findIndex((m) => m.meta?.clarificationAnswer === true);
const continuation = messages.find((m) => m.meta?.clarificationContinuation === true);
const continuationIndex = continuation ? messages.indexOf(continuation) : -1;
console.log('消息顺序 提问<回答<汇报:', questionIndex >= 0 && answerIndex > questionIndex && continuationIndex > answerIndex);
console.log('文件:', existsSync(file), existsSync(file) ? readFileSync(file, 'utf8') : '');
console.log('pending clarifications:', (detail.clarifications ?? []).length);
