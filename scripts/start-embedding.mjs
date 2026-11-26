#!/usr/bin/env node
/**
 * 启动本地嵌入服务（llama.cpp + Qwen3-Embedding），供记忆混合召回使用。
 *
 * 用法：
 *   npm run embedding
 *
 * 环境变量：
 *   LLAMA_SERVER_BIN            llama-server 可执行文件路径（默认在 PATH 里查找）
 *   AGENT_EMBEDDING_MODEL_PATH  模型 .gguf 路径（默认取 models/ 下唯一的 .gguf）
 *   AGENT_EMBEDDING_PORT        监听端口（默认 8081）
 *   AGENT_EMBEDDING_HOST        监听地址（默认 127.0.0.1）
 *
 * 模型不随仓库分发（4B Q8_0 约 4 GB）。下载后放到 models/ 或显式指定路径：
 *   https://huggingface.co/Qwen/Qwen3-Embedding-4B-GGUF
 *   https://modelscope.cn/models/Qwen/Qwen3-Embedding-4B-GGUF
 * 更轻量的选择是 Qwen3-Embedding-0.6B（约 640 MB），效果略降但门槛低很多。
 *
 * Hub 侧通过 AGENT_EMBEDDING_URL 连接（默认 http://127.0.0.1:8081）。
 * 服务不可用时 Hub 自动降级为关键词检索，不影响记忆功能。
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';

function findBinary() {
  if (process.env.LLAMA_SERVER_BIN) return process.env.LLAMA_SERVER_BIN;
  const exe = process.platform === 'win32' ? 'llama-server.exe' : 'llama-server';
  const probe = spawnSync(process.platform === 'win32' ? 'where' : 'which', [exe], {
    encoding: 'utf8',
  });
  const hit = (probe.stdout ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)[0];
  return hit ?? '';
}

function findModel() {
  if (process.env.AGENT_EMBEDDING_MODEL_PATH) return process.env.AGENT_EMBEDDING_MODEL_PATH;
  const dir = path.resolve(process.cwd(), 'models');
  if (!existsSync(dir)) return '';
  const ggufs = readdirSync(dir).filter((name) => name.toLowerCase().endsWith('.gguf'));
  return ggufs.length === 1 ? path.join(dir, ggufs[0]) : '';
}

const BIN = findBinary();
const MODEL = findModel();
const PORT = process.env.AGENT_EMBEDDING_PORT ?? '8081';
const HOST = process.env.AGENT_EMBEDDING_HOST ?? '127.0.0.1';

if (!BIN) {
  console.error('[embedding] 找不到 llama-server。请安装 llama.cpp，或设置 LLAMA_SERVER_BIN 指向它：');
  console.error('  https://github.com/ggml-org/llama.cpp/releases');
  process.exit(1);
}
if (!MODEL) {
  console.error('[embedding] 找不到嵌入模型。请下载一个 .gguf 放进 models/，或设置 AGENT_EMBEDDING_MODEL_PATH：');
  console.error('  https://huggingface.co/Qwen/Qwen3-Embedding-4B-GGUF');
  console.error('  https://modelscope.cn/models/Qwen/Qwen3-Embedding-4B-GGUF');
  console.error('  提示：Qwen3-Embedding-0.6B 约 640 MB，比 4B（约 4 GB）更容易上手。');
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
