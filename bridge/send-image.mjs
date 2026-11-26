#!/usr/bin/env node
/**
 * Agent 群 · 发送图片（CLI 兜底）
 * 任意能执行 shell 的 Agent 都可以用它在聊天里发图。
 *
 * 用法（Bridge 会注入 AGENT_HUB_URL / AGENT_RUN_TOKEN / AGENT_RUN_ID）：
 *   node bridge/send-image.mjs --file "C:\path\shot.png" [--caption "说明"]
 */
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';

const HUB = (process.env.AGENT_HUB_URL || 'http://127.0.0.1:8787').replace(/\/+$/, '');
const TOKEN = process.env.AGENT_RUN_TOKEN || '';
const RUN_ID = process.env.AGENT_RUN_ID || '';
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const IMAGE_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

const args = process.argv.slice(2);
let file = '';
let caption = '';

for (let i = 0; i < args.length; i += 1) {
  const arg = args[i];
  if (arg === '--file' || arg === '-f') file = args[++i] ?? '';
  else if (arg === '--caption' || arg === '-c') caption = args[++i] ?? '';
  else if (arg === '--help' || arg === '-h') {
    console.log('用法：node bridge/send-image.mjs --file <图片绝对路径> [--caption "说明"]');
    process.exit(0);
  }
}

if (!file) {
  console.error('缺少 --file 参数');
  process.exit(1);
}
if (!TOKEN || !RUN_ID) {
  console.error('缺少 Agent 运行上下文（AGENT_RUN_TOKEN / AGENT_RUN_ID），请确认由 Bridge 启动');
  process.exit(1);
}

const absolute = path.resolve(file);
let stat;
try {
  stat = statSync(absolute);
} catch {
  console.error(`文件不存在：${absolute}`);
  process.exit(1);
}
if (!stat.isFile()) {
  console.error('不是文件');
  process.exit(1);
}
if (stat.size > MAX_IMAGE_BYTES) {
  console.error('图片不能超过 10 MB');
  process.exit(1);
}
const mimeType = IMAGE_MIME[path.extname(absolute).toLowerCase()];
if (!mimeType) {
  console.error('只支持 PNG / JPG / WebP / GIF 图片');
  process.exit(1);
}

const dataBase64 = readFileSync(absolute).toString('base64');

try {
  const res = await fetch(`${HUB}/api/bridge/runs/${RUN_ID}/images`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-run-token': TOKEN },
    body: JSON.stringify({
      fileName: path.basename(absolute),
      mimeType,
      dataBase64,
      caption,
    }),
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) {
    console.error(`发送失败（${res.status}）：${await res.text().catch(() => '')}`);
    process.exit(1);
  }
  const data = await res.json();
  console.log(`已发送：${data?.attachment?.url ?? ''}`);
} catch (err) {
  console.error(`发送失败：${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
