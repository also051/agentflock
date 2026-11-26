#!/usr/bin/env node
/**
 * Phase 1A 验证：记忆 CRUD/FTS5、MCP remember/recall、记忆上下文注入、
 * 会话捕获与 --resume、会话重置。
 * 使用临时数据目录与独立端口。运行：node scripts/memory-e2e.mjs
 */
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const ROOT = process.cwd();
const PORT = 8907;
const BASE = `http://127.0.0.1:${PORT}/api`;
const dataDir = mkdtempSync(path.join(tmpdir(), 'agentflock-memory-'));
const mcpDir = mkdtempSync(path.join(tmpdir(), 'agentflock-memory-mcp-'));
const SESSION_ID = '11111111-1111-4111-8111-111111111111';
const TEST_BRIDGE_TOKEN = '0123456789abcdef'.repeat(3);

let passed = 0;
let failed = 0;

function check(name, condition, detail = '') {
  if (condition) {
    passed += 1;
    console.log(`  ✔ ${name}`);
  } else {
    failed += 1;
    console.error(`  ✘ ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 用于验证「密钥脱敏」的假 Google API Key。
 * 分段拼接：源码里永远不出现完整的 AIza+长串，避免被仓库的秘钥扫描误报；
 * 拼出来的长度仍满足 server/memory.ts 的 /AIza[0-9A-Za-z_-]{30,}/ 规则，测试依然有效。
 */
const FAKE_GOOGLE_KEY = 'AIza' + 'TEST-ONLY-NOT-A-REAL-KEY-000000';

function openDb() {
  const db = new DatabaseSync(path.join(dataDir, 'app.db'));
  db.exec('PRAGMA busy_timeout = 5000');
  return db;
}

async function waitHealth(timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE}/health`);
      if (res.ok) return true;
    } catch {
      // 尚未启动
    }
    await sleep(300);
  }
  return false;
}

async function waitFor(fn, timeoutMs = 15_000, interval = 250) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await sleep(interval);
  }
  return false;
}

function startServer() {
  const child = spawn('npm', ['start'], {
    cwd: ROOT,
    shell: true,
    env: {
      ...process.env,
      PORT: String(PORT),
      AGENT_GROUP_DATA_DIR: dataDir,
      AGENT_SEED_BRIDGE_TOKEN: TEST_BRIDGE_TOKEN,
      AGENT_MEMORY_EXTRACTION_DELAY_MS: '1500',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let out = '';
  child.stdout.on('data', (chunk) => {
    out += chunk.toString();
  });
  child.stderr.on('data', (chunk) => {
    out += chunk.toString();
  });
  return { child, getOutput: () => out };
}

function startBridge(token) {
  const child = spawn('npm', ['run', 'bridge', '--', '--hub', `http://127.0.0.1:${PORT}`, '--token', token, '--name', '记忆测试桥'], {
    cwd: ROOT,
    shell: true,
    env: { ...process.env, AGENT_GROUP_MCP_DIR: mcpDir },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let out = '';
  child.stdout.on('data', (chunk) => {
    out += chunk.toString();
  });
  child.stderr.on('data', (chunk) => {
    out += chunk.toString();
  });
  return { child, getOutput: () => out };
}

function killTree(child) {
  if (!child || child.exitCode !== null) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
  } else {
    child.kill('SIGTERM');
  }
}

async function getJson(pathname, init) {
  const res = await fetch(`${BASE}${pathname}`, init);
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: res.status, data };
}

async function postJson(pathname, body) {
  return getJson(pathname, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
}

async function callMcp(env, calls, timeoutMs = 10_000) {
  const child = spawn(process.execPath, ['bridge/mcp-permission.mjs'], {
    cwd: ROOT,
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let out = '';
  child.stdout.on('data', (chunk) => {
    out += chunk.toString();
  });
  for (const call of calls) child.stdin.write(`${JSON.stringify(call)}\n`);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (out.split('\n').filter(Boolean).length >= calls.length) break;
    await sleep(120);
  }
  child.kill();
  return out
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

const server = startServer();
let bridge;
try {
  check('服务启动', await waitHealth(), server.getOutput().slice(-500));

  console.log('\n[0] 隐藏记忆整理员');
  const curatorScript = path.join(dataDir, 'fake-curator.mjs');
  writeFileSync(
    curatorScript,
    `const HUB = process.env.AGENT_HUB_URL;
const TOKEN = process.env.AGENT_RUN_TOKEN;
const RUN = process.env.AGENT_RUN_ID;
const post = async (pathname, body) => {
  const res = await fetch(\`\${HUB}/api/bridge/runs/\${RUN}\${pathname}\`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-run-token': TOKEN },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(await res.text());
};
await post('/memory/remember', { content: '自动抽取：用户偏好深色主题', kind: 'preference', importance: 0.6 });
await post('/memory/remember', { content: '自动抽取：部署前必须跑测试', kind: 'procedure', importance: 0.9 });
await post('/memory/commitment', { content: '自动抽取承诺：周五前给出部署方案', owner: '我', dueAt: '2026-11-20T10:00:00Z' });
await post('/memory/room-summary', { summary: '自动抽取摘要：房间正在准备部署方案。' });
console.log('curator-done');
process.exit(0);
`,
    'utf8',
  );
  const bridgeList = (await getJson('/bridges')).data;
  const rooms = (await getJson('/rooms')).data;
  const globalRoom = rooms.find((room) => room.kind === 'global');
  const setupDb = openDb();
  const curator = setupDb.prepare("SELECT id FROM agents WHERE agent_role = 'memory_curator'").get();
  check('启动时创建隐藏记忆整理员', Boolean(curator?.id));
  setupDb
    .prepare('UPDATE agents SET command = ?, bridge_id = ?, cwd = ? WHERE id = ?')
    .run(`node "${curatorScript.replace(/\\/g, '/')}"`, bridgeList[0].id, dataDir, curator.id);
  setupDb.close();
  const globalDetail = (await getJson(`/rooms/${globalRoom.id}`)).data;
  check('记忆整理员不出现在成员列表', !globalDetail.agents.some((agent) => agent.agentRole === 'memory_curator'));

  console.log('\n[1] 记忆 CRUD 与 FTS5');
  const created = (
    await postJson('/memories', {
      content: '用户偏好先看方案再开发，确认后再动手实现',
      kind: 'preference',
      importance: 0.9,
    })
  ).data;
  check('创建记忆', Boolean(created?.memory?.id));
  check('记忆状态为 active', created?.memory?.status === 'active');

  const duplicate = (
    await postJson('/memories', {
      content: '用户偏好先看方案再开发，确认后再动手实现',
      kind: 'preference',
      importance: 0.6,
    })
  ).data;
  check('相同内容去重', duplicate?.deduped === true && duplicate?.memory?.id === created.memory.id);

  const project = (
    await postJson('/memories', {
      content: '项目使用 Tailscale 局域网访问，不做公网暴露',
      kind: 'project',
      importance: 0.8,
    })
  ).data;
  check('创建项目记忆', Boolean(project?.memory?.id));

  const search = (await getJson(`/memories?q=${encodeURIComponent('先看方案')}`)).data;
  check('FTS5 中文检索命中', Array.isArray(search) && search.some((item) => item.id === created.memory.id));
  const shortSearch = (await getJson('/memories?q=方案')).data;
  check('2 字中文走 LIKE 回退', Array.isArray(shortSearch) && shortSearch.some((item) => item.id === created.memory.id));

  const byKind = (await getJson('/memories?kind=project')).data;
  check(
    '按类型过滤',
    Array.isArray(byKind) && byKind.length > 0 && byKind.every((item) => item.kind === 'project'),
  );

  const redacted = (
    await postJson('/memories', {
      content: `我的数据库密码是 hunter2，Google API key 是 ${FAKE_GOOGLE_KEY}`,
      kind: 'fact',
    })
  ).data;
  check(
    '常见密钥格式脱敏',
    Boolean(redacted?.memory?.content) &&
      !redacted.memory.content.includes('hunter2') &&
      !redacted.memory.content.includes(FAKE_GOOGLE_KEY.slice(0, 8)),
    redacted?.memory?.content,
  );

  const patched = (
    await getJson(`/memories/${created.memory.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ importance: 0.95 }),
    })
  ).data;
  check('更新重要度', patched?.importance === 0.95);

  const deleted = (await getJson(`/memories/${created.memory.id}`, { method: 'DELETE' })).data;
  check('删除记忆', deleted?.status === 'deleted');
  const tombstones = (await getJson('/memories/tombstones')).data;
  check('写入 tombstone', Array.isArray(tombstones) && tombstones.length === 1);
  const deletedList = (await getJson('/memories?status=deleted')).data;
  check('已删除列表可见', Array.isArray(deletedList) && deletedList.some((item) => item.id === created.memory.id));
  const allSearch = (await getJson(`/memories?q=${encodeURIComponent('先看方案')}&status=all`)).data;
  check(
    '「全部」+ 搜索包含已删除',
    Array.isArray(allSearch) && allSearch.some((item) => item.id === created.memory.id && item.status === 'deleted'),
  );

  const restored = (await postJson(`/memories/${created.memory.id}/restore`)).data;
  check('恢复记忆', restored?.status === 'active');
  const tombstonesAfter = (await getJson('/memories/tombstones')).data;
  check('恢复后清除 tombstone', Array.isArray(tombstonesAfter) && tombstonesAfter.length === 0);

  console.log('\n[2] 记忆上下文注入与会话恢复');
  const bridges = (await getJson('/bridges')).data;
  const token = TEST_BRIDGE_TOKEN;
  const room = (await postJson('/rooms', { title: '记忆测试' })).data;

  const fakeScript = path.join(dataDir, 'fake-session.mjs');
  writeFileSync(
    fakeScript,
    `const SESSION_ID = '${SESSION_ID}';
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { input += chunk; });
setTimeout(() => {
  let prompt = '';
  try {
    const first = input.trim().split('\\n')[0];
    const msg = JSON.parse(first);
    prompt = msg?.message?.content?.[0]?.text ?? '';
  } catch {}
  const args = process.argv.slice(2).join(' ');
  const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
  emit({ type: 'system', subtype: 'init', session_id: SESSION_ID });
  emit({ type: 'assistant', message: { content: [{ type: 'text', text: 'PROMPT:' + prompt + '|ARGS:' + args }] } });
  emit({ type: 'result', subtype: 'success', result: '', session_id: SESSION_ID });
  setTimeout(() => process.exit(0), 30);
}, 150);
`,
    'utf8',
  );

  const agent = (
    await postJson(`/rooms/${room.id}/agents`, {
      name: '记忆秘书',
      command: `node "${fakeScript.replace(/\\/g, '/')}"`,
      bridgeId: bridges[0].id,
      cliPreset: 'claude',
      permissionRelay: true,
    })
  ).data;
  const db = openDb();
  db.prepare("UPDATE agents SET agent_role = 'room_secretary' WHERE id = ?").run(agent.id);
  db.close();

  bridge = startBridge(token);
  check(
    'Bridge 已连接',
    await waitFor(() => bridge.getOutput().includes('已连接'), 20_000),
    bridge.getOutput().slice(-400),
  );

  const first = (await postJson(`/rooms/${room.id}/messages`, { content: '第一轮', agentId: agent.id })).data;
  const firstContent = await waitFor(async () => {
    const messages = (await getJson(`/rooms/${room.id}/messages`)).data;
    return messages?.find((item) => item.runId === first.run.id && item.content.includes('PROMPT:'))?.content ?? false;
  }, 20_000);
  check('首次运行拿到长期记忆上下文', Boolean(firstContent) && firstContent.includes('[长期记忆·用户偏好与事实]') && firstContent.includes('先看方案'));
  check('首次运行不带 --resume', Boolean(firstContent) && !firstContent.includes('--resume'));

  const sessionDb = openDb();
  const sessionRow = sessionDb.prepare('SELECT session_id FROM agent_sessions WHERE agent_id = ? AND room_id = ?').get(agent.id, room.id);
  const runToken = sessionDb.prepare('SELECT run_token FROM runs WHERE id = ?').get(first.run.id)?.run_token;
  sessionDb.close();
  check('捕获并持久化 session_id', sessionRow?.session_id === SESSION_ID);

  const second = (await postJson(`/rooms/${room.id}/messages`, { content: '第二轮', agentId: agent.id })).data;
  const secondContent = await waitFor(async () => {
    const messages = (await getJson(`/rooms/${room.id}/messages`)).data;
    return messages?.find((item) => item.runId === second.run.id && item.content.includes('PROMPT:'))?.content ?? false;
  }, 20_000);
  check('第二次运行自动 --resume', Boolean(secondContent) && secondContent.includes(`--resume ${SESSION_ID}`));

  console.log('\n[3] MCP remember / recall');
  const mcpDb = openDb();
  const secondToken = mcpDb.prepare('SELECT run_token FROM runs WHERE id = ?').get(second.run.id)?.run_token;
  mcpDb.prepare("UPDATE runs SET status = 'running', ended_at = NULL WHERE id = ?").run(second.run.id);
  mcpDb.close();

  const responses = await callMcp(
    {
      AGENT_HUB_URL: `http://127.0.0.1:${PORT}`,
      AGENT_RUN_TOKEN: secondToken,
      AGENT_RUN_ID: second.run.id,
      AGENT_AGENT_ROLE: 'room_secretary',
    },
    [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'remember', arguments: { content: 'MCP 记忆测试：用户喜欢深色主题', kind: 'preference' } },
      },
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'recall', arguments: { query: '深色主题' } },
      },
    ],
  );
  const byId = new Map(responses.map((item) => [item.id, item]));
  const toolNames = (byId.get(2)?.result?.tools ?? []).map((tool) => tool.name);
  check('秘书 MCP 提供 remember/recall', toolNames.includes('remember') && toolNames.includes('recall'));
  check('秘书 MCP 不提供全局只读工具', !toolNames.includes('list_rooms'));
  let rememberPayload = null;
  let recallPayload = null;
  try {
    rememberPayload = JSON.parse(byId.get(3)?.result?.content?.[0]?.text ?? 'null');
    recallPayload = JSON.parse(byId.get(4)?.result?.content?.[0]?.text ?? 'null');
  } catch {
    // 保持 null
  }
  check('MCP remember 写入成功', rememberPayload?.ok === true && Boolean(rememberPayload?.memory?.id));
  check('MCP recall 命中', Array.isArray(recallPayload?.memories) && recallPayload.memories.some((item) => item.content.includes('深色主题')));

  const expertResponses = await callMcp(
    {
      AGENT_HUB_URL: `http://127.0.0.1:${PORT}`,
      AGENT_RUN_TOKEN: secondToken,
      AGENT_RUN_ID: second.run.id,
      AGENT_AGENT_ROLE: 'expert',
    },
    [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'remember', arguments: { content: '专家不应能写入' } },
      },
    ],
  );
  const expertById = new Map(expertResponses.map((item) => [item.id, item]));
  const expertTools = (expertById.get(2)?.result?.tools ?? []).map((tool) => tool.name);
  check('专家看不到记忆工具', !expertTools.includes('remember') && !expertTools.includes('recall'));
  check('专家调用 remember 被拒绝', expertById.get(3)?.result?.isError === true);

  const globalResponses = await callMcp(
    {
      AGENT_HUB_URL: `http://127.0.0.1:${PORT}`,
      AGENT_RUN_TOKEN: secondToken,
      AGENT_RUN_ID: second.run.id,
      AGENT_AGENT_ROLE: 'global_assistant',
    },
    [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
    ],
  );
  const globalTools = (globalResponses.find((item) => item.id === 2)?.result?.tools ?? []).map(
    (tool) => tool.name,
  );
  check(
    '总助同时提供全局只读与记忆工具',
    globalTools.includes('list_rooms') && globalTools.includes('remember') && globalTools.includes('recall'),
  );

  console.log('\n[4] 会话重置');
  const doneDb = openDb();
  doneDb.prepare("UPDATE runs SET status = 'done', ended_at = ? WHERE id = ?").run(Date.now(), second.run.id);
  doneDb.close();

  const sessions = (await getJson('/agent-sessions')).data;
  check('会话列表可读', Array.isArray(sessions) && sessions.some((item) => item.agentId === agent.id));
  const reset = await getJson(`/agent-sessions/${agent.id}/${room.id}`, { method: 'DELETE' });
  check('重置会话', reset.status === 200);

  const third = (await postJson(`/rooms/${room.id}/messages`, { content: '第三轮', agentId: agent.id })).data;
  const thirdContent = await waitFor(async () => {
    const messages = (await getJson(`/rooms/${room.id}/messages`)).data;
    return messages?.find((item) => item.runId === third.run.id && item.content.includes('PROMPT:'))?.content ?? false;
  }, 20_000);
  check('重置后不再 --resume', Boolean(thirdContent) && !thirdContent.includes('--resume'));
  check('运行令牌存在', typeof runToken === 'string' && runToken.length >= 32);

  // 修改 cwd 后旧 session 必须失效
  const patchAgent = await getJson(`/agents/${agent.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ cwd: dataDir }),
  });
  const sessionsAfterPatch = (await getJson('/agent-sessions')).data;
  check(
    '修改 cwd 清空会话',
    patchAgent.status === 200 && Array.isArray(sessionsAfterPatch) && sessionsAfterPatch.length === 0,
  );

  // 删除 MCP 写入的来源记忆必须清空所有会话
  const sessionDb2 = openDb();
  sessionDb2
    .prepare(
      'INSERT INTO agent_sessions (agent_id, room_id, session_id, updated_at) VALUES (?,?,?,?) ON CONFLICT(agent_id, room_id) DO UPDATE SET session_id = excluded.session_id, updated_at = excluded.updated_at',
    )
    .run(agent.id, room.id, SESSION_ID, Date.now());
  sessionDb2.close();
  const delSource = await getJson(`/memories/${rememberPayload.memory.id}`, { method: 'DELETE' });
  const sessionsAfterDelete = (await getJson('/agent-sessions')).data;
  check(
    '删除来源记忆清空所有会话',
    delSource.data?.status === 'deleted' && Array.isArray(sessionsAfterDelete) && sessionsAfterDelete.length === 0,
  );

  console.log('\n[5] 自动记忆抽取');
  const triggerScript = path.join(dataDir, 'trigger-run.mjs');
  writeFileSync(triggerScript, "console.log('trigger-done');\n", 'utf8');
  const extractRoom = (await postJson('/rooms', { title: '自动抽取测试' })).data;
  const triggerAgent = (
    await postJson(`/rooms/${extractRoom.id}/agents`, {
      name: '抽取触发',
      command: `node "${triggerScript.replace(/\\/g, '/')}"`,
      bridgeId: bridges[0].id,
      cliPreset: 'custom',
      approvalMode: 'never',
      permissionRelay: false,
    })
  ).data;
  await postJson(`/rooms/${extractRoom.id}/messages`, { content: '请准备部署方案', agentId: triggerAgent.id });



  const extracted = await waitFor(async () => {
    const list = (await getJson(`/memories?q=${encodeURIComponent('自动抽取')}&status=all`)).data;
    return Array.isArray(list) && list.some((item) => item.content.includes('自动抽取')) ? list : false;
  }, 25_000);
  check('自动抽取写入记忆', Boolean(extracted));

  const memorySettings = await getJson('/memory/settings');
  check(
    '默认自动确认低风险记忆',
    memorySettings.data?.autoConfirmLowRisk === true,
    JSON.stringify(memorySettings),
  );

  const autoActive = (await getJson('/memories?status=active')).data;
  check(
    '低风险记忆自动生效',
    Array.isArray(autoActive) && autoActive.some((item) => item.content.includes('用户偏好深色主题')),
    JSON.stringify(autoActive?.map?.((item) => item.content)),
  );

  const pendingList = (await getJson('/memories?status=pending_confirmation')).data;
  const pendingMemory = Array.isArray(pendingList)
    ? pendingList.find((item) => item.content.includes('部署前必须跑测试'))
    : undefined;
  check('流程类记忆进入待确认', Boolean(pendingMemory));
  check(
    '低风险记忆不再进入待确认',
    !pendingList?.some?.((item) => item.content.includes('用户偏好深色主题')),
    JSON.stringify(pendingList?.map?.((item) => item.content)),
  );
  if (pendingMemory) {
    await postJson(`/memories/${pendingMemory.id}/confirm`, {});
    const activeList = (await getJson('/memories?status=active')).data;
    check(
      '确认后进入有效记忆',
      Array.isArray(activeList) && activeList.some((item) => item.id === pendingMemory.id),
    );
  }

  const commitments = await waitFor(async () => {
    const list = (await getJson('/commitments?status=open')).data;
    return Array.isArray(list) &&
      list.some((item) => item.roomId === extractRoom.id && item.content.includes('自动抽取承诺'))
      ? list
      : false;
  }, 15_000);
  const extractedCommitment = Array.isArray(commitments)
    ? commitments.find(
        (item) => item.roomId === extractRoom.id && item.content.includes('自动抽取承诺'),
      )
    : undefined;
  check('自动抽取写入承诺', Boolean(extractedCommitment));
  if (extractedCommitment) {
    await postJson(`/commitments/${extractedCommitment.id}/close`, { status: 'done' });
    const doneCommitments = (await getJson('/commitments?status=done')).data;
    check(
      '承诺可标记完成',
      Array.isArray(doneCommitments) && doneCommitments.some((item) => item.id === extractedCommitment.id),
    );
  }

  const summaryFound = await waitFor(async () => {
    const list = (await getJson('/room-summaries')).data;
    return Array.isArray(list) && list.some((item) => item.roomId === extractRoom.id);
  }, 20_000);
  check('自动抽取写入房间摘要', summaryFound);

  const extractDetail = (await getJson(`/rooms/${extractRoom.id}`)).data;
  check(
    '维护运行不出现在房间历史',
    Array.isArray(extractDetail.runs) && extractDetail.runs.every((run) => run.kind !== 'maintenance'),
  );

  const maintenanceDb = openDb();
  const maintenanceRun = maintenanceDb
    .prepare("SELECT id, result FROM runs WHERE room_id = ? AND kind = 'maintenance' ORDER BY created_at DESC LIMIT 1")
    .get(extractRoom.id);
  const maintenanceMessages = maintenanceDb
    .prepare("SELECT COUNT(*) AS count FROM messages WHERE run_id IN (SELECT id FROM runs WHERE kind = 'maintenance')")
    .get();
  maintenanceDb.close();
  check('维护运行输出写入 runs.result', Boolean(maintenanceRun?.result?.includes('curator-done')));
  check('维护运行不产生聊天消息', Number(maintenanceMessages?.count) === 0);
} finally {
  killTree(bridge?.child);
  killTree(server.child);
  await sleep(500);
  try {
    rmSync(dataDir, { recursive: true, force: true });
  } catch {
    // 忽略
  }
  try {
    rmSync(mcpDir, { recursive: true, force: true });
  } catch {
    // 忽略
  }
}

console.log(`\n结果：${passed} 通过，${failed} 失败`);
process.exit(failed ? 1 : 0);
