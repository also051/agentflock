#!/usr/bin/env node
/**
 * 启动本地嵌入服务（llama.cpp + Qwen3-Embedding），供记忆混合召回使用。
 *
 * 用法：
 *   node scripts/start-embedding.mjs
 *
 * 环境变量：
 *   LLAMA_SERVER_BIN              llama-server.exe 路径
 *   AGENT_EMBEDDING_MODEL_PATH    模型 .gguf 路径
 *   AGENT_EMBEDDING_PORT          监听端口（默认 8081）
 *   AGENT_EMBEDDING_HOST          监听地址（默认 127.0.0.1）
 *
 * Hub 侧通过 AGENT_EMBEDDING_URL 连接（默认 http://127.0.0.1:8081）。
 * 服务不可用时 Hub 自动降级为关键词检索，不影响记忆功能。
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';

const BIN =
  process.env.LLAMA_SERVER_BIN ??
  'D:\\mx\\llama-b12201-bin-win-cuda-13.5-x64\\llama-server.exe';
const MODEL =
  process.env.AGENT_EMBEDDING_MODEL_PATH ??
  'D:\\mx\\models\\Qwen3-Embedding-4B-Q8_0.gguf';
const PORT = process.env.AGENT_EMBEDDING_PORT ?? '8081';
const HOST = process.env.AGENT_EMBEDDING_HOST ?? '127.0.0.1';

if (!existsSync(BIN)) {
  console.error(`[embedding] 找不到 llama-server：${BIN}`);
  console.error('请设置 LLAMA_SERVER_BIN 指向 llama-server.exe');
  process.exit(1);
}
if (!existsSync(MODEL)) {
  console.error(`[embedding] 找不到模型：${MODEL}`);
  console.error('请设置 AGENT_EMBEDDING_MODEL_PATH 指向 .gguf 文件');
  process.exit(1);
}

console.log(`[embedding] 启动 ${MODEL}`);
console.log(`[embedding] 监听 http://${HOST}:${PORT}（--embedding --pooling last）`);

const child = spawn(
  BIN,
  ['-m', MODEL, '--embedding', '--pooling', 'last', '--port', PORT, '--host', HOST],
  { stdio: 'inherit', windowsHide: true },
);

child.on('exit', (code, signal) => {
  if (signal) console.error(`[embedding] 被信号 ${signal} 终止`);
  process.exit(code ?? 0);
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    child.kill();
  });
}
