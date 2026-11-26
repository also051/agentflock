import express from 'express';
import os from 'node:os';
import path from 'node:path';
import { existsSync, unlinkSync } from 'node:fs';
import { createApiRouter } from './routes.js';
import { apiCors, authenticate, hostGuard, originGuard, protocolGuard, rateLimit } from './auth.js';
import { store } from './db.js';
import { ensureAllSecretaries } from './secretary.js';
import { ensureGlobalAssistant } from './global.js';
import { ensureMemoryCurator, backfillEmbeddings } from './memory.js';
import {
  ensureProactiveJudge,
  ensureProactiveScheduler,
  ensureProactiveSettings,
  recoverProactiveState,
  runProactiveTick,
} from './proactive.js';
import { expireProposals, recoverProposalState } from './proposals.js';

const UPLOAD_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** 清理 7 天前的聊天图片（数据库记录 + 磁盘文件） */
function purgeOldUploads(): void {
  const cutoff = Date.now() - UPLOAD_MAX_AGE_MS;
  for (const record of store.uploads.listOlderThan(cutoff)) {
    try {
      unlinkSync(record.path);
    } catch {
      // 文件可能已删除
    }
  }
  const removed = store.uploads.cleanupOlderThan(cutoff);
  if (removed) console.log(`已清理 ${removed} 个过期图片`);
}

purgeOldUploads();
setInterval(purgeOldUploads, 6 * 60 * 60 * 1000).unref?.();

const app = express();
// 默认只服务同源页面（开发时 Vite 代理 /api）；不开放跨域读取，避免任意网页读取记忆与会话
// 图片通过 base64 JSON 回传，10 MB 原图约 13.3 MB；普通接口仍由路由自行限长
app.use(express.json({ limit: '16mb' }));

app.use('/api', apiCors, originGuard, hostGuard, rateLimit, protocolGuard, authenticate, createApiRouter());

// ---------------- 种子数据 ----------------
function seed(): void {
  const bridges = store.bridges.list();
  if (!bridges.length) {
    // 测试可用 AGENT_SEED_BRIDGE_TOKEN 指定已知 Token；生产不设置时随机生成。
    store.bridges.create('我的电脑', process.env.AGENT_SEED_BRIDGE_TOKEN);
  }

  if (!store.rooms.list().length) {
    const room = store.rooms.create('Agent 群');
    store.messages.create({
      roomId: room.id,
      senderType: 'system',
      senderId: null,
      senderName: '系统',
      content: [
        '👋 欢迎来到 Agent 群。',
        '',
        '1. 在右侧「成员」里添加你的 CLI Agent（Claude Code / Codex / kscc / DeepSeek Harness）。',
        '2. 打开「设置 → 连接」，复制 Bridge 启动命令，在跑 Agent 的电脑上执行。',
        '3. 在群里 @ 它下达指令，它会在电脑上执行，过程与结果实时回到这里。',
        '',
        '手机请通过 Tailscale 地址访问本页；详细说明见「设置 → 连接」。',
      ].join('\n'),
      kind: 'system',
    });
  }
}

seed();
ensureAllSecretaries();
ensureGlobalAssistant();
ensureMemoryCurator();
// 混合召回：后台补齐缺失的记忆向量（嵌入服务不可用时自动跳过）
backfillEmbeddings();
// Phase 3：主动性配置单行 + 隐藏的判断 Agent + 启动恢复 + 检查点 tick
ensureProactiveSettings();
ensureProactiveJudge();
recoverProactiveState();
ensureProactiveScheduler();
recoverProposalState();
const PROACTIVE_TICK_MS = Math.max(1000, Number(process.env.AGENT_PROACTIVE_TICK_MS) || 60_000);
setInterval(() => {
  expireProposals();
  runProactiveTick();
}, PROACTIVE_TICK_MS).unref?.();

// ---------------- 静态资源 ----------------
const distDir = path.resolve(process.cwd(), 'dist');
if (existsSync(path.join(distDir, 'index.html'))) {
  app.use(express.static(distDir));
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api')) {
      next();
      return;
    }
    res.sendFile(path.join(distDir, 'index.html'));
  });
} else {
  app.get('/', (_req, res) => {
    res.type('html').send(
      '<pre style="font-family:ui-monospace,monospace;padding:24px;line-height:1.7">前端尚未构建。\n\n开发模式：npm run dev（打开 http://localhost:5173）\n生产模式：npm run build && npm start</pre>',
    );
  });
}

app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  const status = typeof (err as { status?: unknown })?.status === 'number' ? (err as { status: number }).status : 500;
  const message = err instanceof Error ? err.message : '服务器内部错误';
  res.status(status).json({ error: status === 413 ? '请求体过大（图片最大 10 MB）' : message });
});

// ---------------- 启动 ----------------
const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.AGENT_HUB_BIND?.trim() || '127.0.0.1';

function lanAddresses(): string[] {
  const out: string[] = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const item of list ?? []) {
      if (item.family === 'IPv4' && !item.internal) out.push(item.address);
    }
  }
  return out;
}

app.listen(PORT, HOST, () => {
  const loopback = HOST === '127.0.0.1' || HOST === '::1' || HOST === 'localhost';
  const lines = [
    '',
    '====================================',
    '  Agent 群服务已启动',
    `  本机访问:      http://localhost:${PORT}`,
    ...(loopback
      ? [
          '  远程访问:      tailscale serve --bg ' + PORT,
          '                 https://<机器名>.<tailnet>.ts.net',
          '',
          '  v1 只支持 Tailscale HTTPS；不要直接映射端口。',
        ]
      : [
          `  监听地址:      http://${HOST}:${PORT}`,
          ...lanAddresses().map((ip) => `                 http://${ip}:${PORT}`),
          '',
          '  警告：非 loopback 绑定需要设备令牌；v1 默认不支持局域网明文。',
        ]),
    '',
    '  第一次使用：打开「设置 → 连接」，创建/轮换 Bridge 后复制启动命令，',
    '  在运行 Codex / Claude Code / kscc / dsh 的电脑上执行。',
    '====================================',
    '',
  ];
  console.log(lines.join('\n'));
});
