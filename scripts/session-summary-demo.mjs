#!/usr/bin/env node
/**
 * 会话摘要演示整理员。
 * Bridge 以 maintenance 运行启动记忆整理员，并注入 AGENT_HUB_URL / AGENT_RUN_TOKEN / AGENT_RUN_ID。
 * 从 stream-json 输入中读取 agent_id / room_id / up_to_message_id，回传滚动摘要。
 */
const HUB = (process.env.AGENT_HUB_URL || 'http://127.0.0.1:8787').replace(/\/+$/, '');
const TOKEN = process.env.AGENT_RUN_TOKEN || '';
const RUN_ID = process.env.AGENT_RUN_ID || '';

let input = '';
let handled = false;

function extractPrompt() {
  let prompt = '';
  for (const line of input.split('\n')) {
    if (!line.trim()) continue;
    try {
      const event = JSON.parse(line);
      const text = event?.message?.content?.[0]?.text;
      if (typeof text === 'string') prompt = text;
    } catch {
      // 忽略非 JSON 行
    }
  }
  return prompt;
}

function tryRun() {
  if (handled) return;
  const prompt = extractPrompt();
  if (!prompt || !prompt.includes('agent_id:')) return;
  handled = true;
  void main(prompt);
}

process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  input += chunk;
  tryRun();
});
process.stdin.on('end', tryRun);
process.stdin.on('error', tryRun);
// 兜底：Bridge 保持 stdin 打开时也能在 1 秒后开始
setTimeout(tryRun, 1000);

async function main(prompt) {
  try {
    const agentId = /agent_id:\s*(\S+)/.exec(prompt)?.[1] ?? '';
    const roomId = /room_id:\s*(\S+)/.exec(prompt)?.[1] ?? '';
    const upToMessageId = /up_to_message_id:\s*(\S+)/.exec(prompt)?.[1] ?? '';
    const summary = [
      '## 会话摘要',
      '',
      '- 已完成：整理历史消息',
      '- 未闭环：待审批与待回答事项已记录',
      '- 关键决定：接口密钥 sk-test-secret-1234567890 需要脱敏',
      '- 下一步：继续推进部署',
    ].join('\n');
    const res = await fetch(`${HUB}/api/bridge/runs/${RUN_ID}/memory/session-summary`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-run-token': TOKEN },
      body: JSON.stringify({
        agent_id: agentId,
        room_id: roomId,
        summary,
        up_to_message_id: upToMessageId,
      }),
    });
    const text = await res.text();
    console.log(JSON.stringify({ status: res.status, text }));
    process.exit(res.ok ? 0 : 1);
  } catch (err) {
    console.log('DEMO_ERROR', err?.stack || String(err));
    process.exit(1);
  }
}
