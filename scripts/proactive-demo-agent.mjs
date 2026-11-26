#!/usr/bin/env node
/**
 * 主动判断员的本地演示脚本。
 * Bridge 会以 maintenance 运行启动它，并注入 AGENT_HUB_URL / AGENT_RUN_TOKEN / AGENT_RUN_ID。
 * 用法：node proactive-demo-agent.mjs [send|silent|defer|invalid|propose]
 */
const HUB = process.env.AGENT_HUB_URL || 'http://127.0.0.1:8787';
const TOKEN = process.env.AGENT_RUN_TOKEN || '';
const RUN_ID = process.env.AGENT_RUN_ID || '';
const [MODE = 'send', PRIORITY = 'P2'] = (process.argv[2] || 'send').split(':');

async function post(pathname, body, headers = {}) {
  const res = await fetch(`${HUB}${pathname}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-run-token': TOKEN, ...headers },
    body: JSON.stringify(body ?? {}),
  });
  const text = await res.text();
  let data;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  return { status: res.status, data };
}

async function get(pathname) {
  const res = await fetch(`${HUB}${pathname}`, {
    headers: { 'x-run-token': TOKEN },
  });
  const text = await res.text();
  let data;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  return { status: res.status, data };
}

async function main() {
  if (!TOKEN || !RUN_ID) {
    console.error('缺少 AGENT_RUN_TOKEN / AGENT_RUN_ID');
    process.exit(2);
  }

  if (MODE === 'invalid') {
    console.log('not-json');
    return;
  }

  if (MODE === 'propose') {
    const rooms = await get(`/api/bridge/runs/${RUN_ID}/global/rooms`);
    const room = Array.isArray(rooms.data?.rooms)
      ? rooms.data.rooms.find((item) => item.kind !== 'global')
      : undefined;
    if (room) {
      await post(`/api/bridge/runs/${RUN_ID}/proposals`, {
        type: 'post_message',
        roomId: room.id,
        payload: { content: '主动判断员提案：请确认' },
        rationale: '演示提案',
        risk: 'low',
      });
    }
  }

  const attention = await get(`/api/bridge/runs/${RUN_ID}/global/attention`);
  const attentionIds = Array.isArray(attention.data?.items)
    ? attention.data.items
        .filter((item) => item.roomId && item.status === 'open')
        .map((item) => item.id)
    : [];

  const decision = MODE === 'silent'
    ? {
        decision: 'silent',
        priority: 'P3',
        reason: '演示沉默：当前没有值得打扰的事项',
        message: '',
        actions: [],
        attentionIds,
      }
    : MODE === 'defer'
      ? {
          decision: 'defer',
          priority: 'P2',
          reason: '演示延后：稍后再判断',
          message: '',
          deferUntil: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
          actions: [],
          attentionIds,
        }
      : {
          decision: 'send',
          priority: PRIORITY,
          reason: '演示主动提醒：有一条需要关注的事项',
          message: '**演示主动提醒**\n\n这是一条来自主动判断员的测试消息。',
          actions: [{ label: '查看', kind: 'dismiss' }],
          attentionIds,
        };

  const result = await post(`/api/bridge/runs/${RUN_ID}/proactive/decision`, decision);
  console.log(JSON.stringify({ mode: MODE, status: result.status, data: result.data }));
  if (result.status >= 400) process.exitCode = 1;
}

main().catch((err) => {
  console.log('DEMO_ERROR', err?.stack || String(err));
  process.exitCode = 1;
});
