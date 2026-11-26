#!/usr/bin/env node
/**
 * Phase 2 验证：异步提案、信任中心、跨房间发消息/建房间/提醒/打断、
 * 调度器容量与任务级去重。
 * 使用临时数据目录与独立端口。运行：node scripts/proposal-e2e.mjs
 */
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const ROOT = process.cwd();
const PORT = 8912;
const BASE = `http://127.0.0.1:${PORT}/api`;
const dataDir = mkdtempSync(path.join(tmpdir(), 'agent-group-proposal-'));
const mcpDir = mkdtempSync(path.join(tmpdir(), 'agent-group-proposal-mcp-'));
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
      AGENT_MEMORY_EXTRACTION_DELAY_MS: '600000',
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
  const child = spawn('npm', ['run', 'bridge', '--', '--hub', `http://127.0.0.1:${PORT}`, '--token', token, '--name', '提案测试桥'], {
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

let server = startServer();
let bridge;
try {
  check('服务启动', await waitHealth(), server.getOutput().slice(-500));

  const bridges = (await getJson('/bridges')).data;
  const bridgeToken = TEST_BRIDGE_TOKEN;
  const rooms = (await getJson('/rooms')).data;
  const globalRoom = rooms.find((room) => room.kind === 'global');
  const globalDetail = (await getJson(`/rooms/${globalRoom.id}`)).data;
  const assistant = globalDetail.agents.find((agent) => agent.agentRole === 'global_assistant');
  check('总助存在', Boolean(assistant?.id));

  // 让总助离线，避免测试启动真实 kscc；手动把运行置为 running
  const setupDb = openDb();
  setupDb.prepare('UPDATE agents SET bridge_id = NULL WHERE id = ?').run(assistant.id);
  setupDb.close();
  const assistantSent = (
    await postJson(`/rooms/${globalRoom.id}/messages`, { content: '准备提案', agentId: assistant.id })
  ).data;
  const assistantRunId = assistantSent.run.id;
  const tokenDb = openDb();
  const assistantRunToken = tokenDb.prepare('SELECT run_token FROM runs WHERE id = ?').get(assistantRunId)?.run_token;
  tokenDb.prepare("UPDATE runs SET status = 'running', started_at = ? WHERE id = ?").run(Date.now(), assistantRunId);
  tokenDb.close();
  check('总助运行已就绪', Boolean(assistantRunToken));

  // 测试房间 + 快速执行 Agent + 房间秘书
  const room = (await postJson('/rooms', { title: '提案测试' })).data;
  const otherRoom = (await postJson('/rooms', { title: '另一房间' })).data;
  const fastScript = path.join(dataDir, 'fast.mjs');
  writeFileSync(fastScript, "console.log('fast-done');\n", 'utf8');
  const fastAgent = (
    await postJson(`/rooms/${room.id}/agents`, {
      name: '快速执行',
      command: `node "${fastScript.replace(/\\/g, '/')}"`,
      bridgeId: bridges[0].id,
      cliPreset: 'custom',
      approvalMode: 'never',
      permissionRelay: false,
    })
  ).data;
  const roomDetail = (await getJson(`/rooms/${room.id}`)).data;
  const secretary = roomDetail.agents.find((agent) => agent.agentRole === 'room_secretary');
  const setupDb2 = openDb();
  setupDb2
    .prepare('UPDATE agents SET command = ?, bridge_id = ? WHERE id = ?')
    .run(`node "${fastScript.replace(/\\/g, '/')}"`, bridges[0].id, secretary.id);
  setupDb2.close();

  bridge = startBridge(bridgeToken);
  check(
    'Bridge 已连接',
    await waitFor(() => bridge.getOutput().includes('已连接'), 20_000),
    bridge.getOutput().slice(-400),
  );

  console.log('\n[1] 提案创建与批准');
  const propose = async (body) =>
    (
      await getJson(`/bridge/runs/${assistantRunId}/proposals`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-run-token': assistantRunToken },
        body: JSON.stringify(body ?? {}),
      })
    ).data;

  const created = await propose({
    type: 'post_message',
    roomId: room.id,
    payload: { content: '来自总助的提案消息' },
    rationale: '测试跨房间发消息',
    risk: 'low',
  });
  check('创建提案立即返回', created?.ok === true && created?.status === 'pending' && Boolean(created?.proposalId));
  const pendingList = (await getJson('/proposals?status=pending')).data;
  check('提案出现在待处理列表', Array.isArray(pendingList.proposals) && pendingList.proposals.some((item) => item.id === created.proposalId));

  const approved = (await postJson(`/proposals/${created.proposalId}/decide`, { decision: 'approve' })).data;
  check('批准后执行', approved?.status === 'executed', approved?.status);
  const roomMessages = (await getJson(`/rooms/${room.id}/messages`)).data;
  check('跨房间消息已发送', roomMessages.some((message) => message.content.includes('来自总助的提案消息')));

  console.log('\n[2] 信任中心');
  const trustProposal = await propose({
    type: 'post_message',
    roomId: room.id,
    payload: { content: '信任测试 1' },
    rationale: '建立信任',
    risk: 'low',
  });
  const trustApproved = (
    await postJson(`/proposals/${trustProposal.proposalId}/decide`, { decision: 'approve', trust: true })
  ).data;
  check('批准时授予信任', trustApproved?.status === 'executed');
  const grants = (await getJson('/trust')).data;
  check('信任列表包含授权', Array.isArray(grants) && grants.some((grant) => grant.roomId === room.id));

  const autoProposal = await propose({
    type: 'post_message',
    roomId: room.id,
    payload: { content: '信任测试 2（自动批准）' },
    rationale: '信任自动批准',
    risk: 'low',
  });
  check('信任范围内自动执行', autoProposal?.status === 'executed');

  console.log('\n[2.1] 提案目标一致性');
  const conflict = await getJson(`/bridge/runs/${assistantRunId}/proposals`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-run-token': assistantRunToken },
    body: JSON.stringify({
      type: 'post_message',
      roomId: room.id,
      payload: { content: '越权目标', roomId: otherRoom.id },
      rationale: '目标冲突',
      risk: 'low',
    }),
  });
  check('payload 与顶层目标不一致时拒绝', conflict.status === 400, `status=${conflict.status}`);

  const promoted = await propose({
    type: 'post_message',
    payload: { content: 'payload 内指定目标', roomId: otherRoom.id },
    rationale: '目标提升',
    risk: 'low',
  });
  check('payload 目标提升为顶层目标', promoted?.proposal?.roomId === otherRoom.id, promoted?.proposal?.roomId);

  const grant = grants.find((item) => item.roomId === room.id);
  if (grant) {
    await getJson(`/trust/${grant.id}`, { method: 'DELETE' });
    const afterRevoke = await propose({
      type: 'post_message',
      roomId: room.id,
      payload: { content: '撤销信任后应待处理' },
      rationale: '撤销信任',
      risk: 'low',
    });
    check('撤销信任后不再自动执行', afterRevoke?.status === 'pending');
  }

  console.log('\n[3] 创建房间 / 提醒 / 委派');
  const roomProposal = await propose({
    type: 'create_room',
    payload: { title: '提案创建的房间' },
    rationale: '新项目',
    risk: 'low',
  });
  const roomExecuted = (await postJson(`/proposals/${roomProposal.proposalId}/decide`, { decision: 'approve' })).data;
  const allRooms = (await getJson('/rooms')).data;
  check(
    '提案创建房间',
    roomExecuted?.status === 'executed' && allRooms.some((item) => item.title === '提案创建的房间'),
  );

  const reminderProposal = await propose({
    type: 'schedule_reminder',
    roomId: room.id,
    payload: { content: '周五前给出方案', dueAt: '2026-11-20T10:00:00Z' },
    rationale: '提醒',
    risk: 'low',
  });
  await postJson(`/proposals/${reminderProposal.proposalId}/decide`, { decision: 'approve' });
  const commitments = (await getJson('/commitments?status=open')).data;
  check('提案创建提醒', commitments.some((item) => item.content.includes('周五前给出方案')));

  const delegateProposal = await propose({
    type: 'delegate_to_room_secretary',
    roomId: room.id,
    payload: { instruction: '请执行一个自包含任务' },
    rationale: '交给房间秘书',
    risk: 'low',
  });
  const delegateExecuted = (
    await postJson(`/proposals/${delegateProposal.proposalId}/decide`, { decision: 'approve' })
  ).data;
  const delegatedRuns = await waitFor(async () => {
    const detail = (await getJson(`/rooms/${room.id}`)).data;
    return detail.runs?.some((run) => run.origin === 'global_assistant') ? detail.runs : false;
  }, 15_000);
  check('提案创建跨房间运行', delegateExecuted?.status === 'executed' && Boolean(delegatedRuns));

  console.log('\n[3b] 批准后自动续跑总助');
  // 让总助在线并能被 CLI 执行（文本流），验证批准后不需要用户再发消息
  const echoPath = path.join(dataDir, 'echo.mjs').replace(/\\/g, '/');
  writeFileSync(echoPath, "console.log('收到，已交给房间秘书处理。');\n", 'utf8');
  const continueDb = openDb();
  continueDb
    .prepare(
      "UPDATE agents SET command = ?, cwd = ?, bridge_id = ?, cli_preset = 'custom', permission_level = 'read', approval_mode = 'never' WHERE id = ?",
    )
    .run(`node "${echoPath}"`, ROOT, bridges[0].id, assistant.id);
  // 跨进程写入 WAL 后强制 checkpoint，确保 Hub 连接能看到新值
  try {
    continueDb.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  } catch {
    // 忽略
  }
  continueDb.close();
  await sleep(500);
  const continueProposal = await propose({
    type: 'create_room',
    payload: { title: '自动续跑房间' },
    rationale: '验证批准后自动续跑',
    risk: 'low',
  });
  // 真实场景：提案提交后总助运行就结束了；这里结束原运行，避免 agentBlocked 拦住回执运行
  const finishDb = openDb();
  finishDb.prepare("UPDATE runs SET status = 'done', ended_at = ? WHERE id = ?").run(Date.now(), assistantRunId);
  finishDb.prepare("UPDATE agents SET status = 'idle' WHERE id = ?").run(assistant.id);
  finishDb.close();
  await postJson(`/proposals/${continueProposal.proposalId}/decide`, { decision: 'approve' });
  const continuedMessage = await waitFor(async () => {
    const db = openDb();
    try {
      return (
        db
          .prepare(
            "SELECT id, content, run_id FROM messages WHERE room_id = ? AND sender_type = 'agent' AND content LIKE '%交给房间秘书%' ORDER BY created_at DESC LIMIT 1",
          )
          .get(globalRoom.id) || false
      );
    } finally {
      db.close();
    }
  }, 30_000);
  check('批准后自动续跑总助', Boolean(continuedMessage), JSON.stringify(continuedMessage));

  const continueRunDb = openDb();
  const continueRun = continuedMessage?.run_id
    ? continueRunDb.prepare('SELECT kind, origin, dedupe_key FROM runs WHERE id = ?').get(continuedMessage.run_id)
    : null;
  continueRunDb.close();
  check(
    '续跑运行标记为 system 且只跑一次',
    continueRun?.origin === 'system' && String(continueRun?.dedupe_key ?? '').startsWith('proposal-continue:'),
    JSON.stringify(continueRun),
  );
  // 恢复原总助运行，供后续用例继续用同一个 run token
  const restoreDb = openDb();
  restoreDb.prepare("UPDATE runs SET status = 'running', ended_at = NULL WHERE id = ?").run(assistantRunId);
  restoreDb.close();

  console.log('\n[3c] 跨房间任务完成后回传总助');
  const workerPath = path.join(dataDir, 'worker.mjs').replace(/\\/g, '/');
  writeFileSync(workerPath, "console.log('回执测试任务已完成：3 项检查全部通过。');\n", 'utf8');
  const workerAgent = (
    await postJson(`/rooms/${room.id}/agents`, {
      name: '回执测试员',
      command: `node "${workerPath}"`,
      bridgeId: bridges[0].id,
      cliPreset: 'custom',
      approvalMode: 'never',
      permissionRelay: false,
    })
  ).data;
  const returnProposal = await propose({
    type: 'delegate_to_agent',
    roomId: room.id,
    agentId: workerAgent.id,
    payload: { instruction: '执行回执测试任务' },
    rationale: '验证跨房间回执',
    risk: 'low',
  });
  // 同样：提交后结束总助运行，避免 agentBlocked 拦住回执运行
  const finishDb2 = openDb();
  finishDb2.prepare("UPDATE runs SET status = 'done', ended_at = ? WHERE id = ?").run(Date.now(), assistantRunId);
  finishDb2.prepare("UPDATE agents SET status = 'idle' WHERE id = ?").run(assistant.id);
  finishDb2.close();
  await postJson(`/proposals/${returnProposal.proposalId}/decide`, { decision: 'approve' });
  const returnRun = await waitFor(async () => {
    const db = openDb();
    try {
      return (
        db
          .prepare(
            "SELECT id, status, message_id FROM runs WHERE agent_id = ? AND kind = 'delegated' AND status IN ('done','failed') LIMIT 1",
          )
          .get(workerAgent.id) || false
      );
    } finally {
      db.close();
    }
  }, 40_000);
  check('跨房间任务已完成', returnRun?.status === 'done', JSON.stringify(returnRun));

  const returnRunsDb = openDb();
  const returnRuns = returnRunsDb
    .prepare(
      "SELECT id, status, prompt FROM runs WHERE dedupe_key LIKE 'delegated-return:%' ORDER BY created_at DESC LIMIT 3",
    )
    .all();
  returnRunsDb.close();
  check(
    '跨房间任务完成后回传总助',
    returnRuns.some(
      (item) => item.status === 'done' && String(item.prompt ?? '').includes('3 项检查全部通过'),
    ),
    JSON.stringify(returnRuns.map((item) => ({ id: item.id, status: item.status }))),
  );
  // 恢复原总助运行，供后续用例继续用同一个 run token
  const restoreAgainDb = openDb();
  restoreAgainDb.prepare("UPDATE runs SET status = 'running', ended_at = NULL WHERE id = ?").run(assistantRunId);
  restoreAgainDb.close();

  console.log('\n[4] 打断运行');
  const longScript = path.join(dataDir, 'long.mjs');
  writeFileSync(longScript, "console.log('long-started');\nsetInterval(() => {}, 1000);\n", 'utf8');
  const longAgent = (
    await postJson(`/rooms/${room.id}/agents`, {
      name: '长任务',
      command: `node "${longScript.replace(/\\/g, '/')}"`,
      bridgeId: bridges[0].id,
      cliPreset: 'custom',
      approvalMode: 'never',
      permissionRelay: false,
    })
  ).data;
  const longSent = (await postJson(`/rooms/${room.id}/messages`, { content: '运行一个长任务', agentId: longAgent.id })).data;
  const longRunning = await waitFor(async () => {
    const detail = (await getJson(`/rooms/${room.id}`)).data;
    return detail.runs?.find((run) => run.id === longSent.run.id)?.status === 'running';
  }, 15_000);
  check('长任务运行中', Boolean(longRunning));
  const crossRoomInterrupt = await getJson(`/bridge/runs/${assistantRunId}/proposals`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-run-token': assistantRunToken },
    body: JSON.stringify({
      type: 'interrupt_run',
      roomId: otherRoom.id,
      payload: { runId: longSent.run.id },
      rationale: '跨房间打断',
      risk: 'high',
    }),
  });
  check('打断目标房间不一致时拒绝', crossRoomInterrupt.status === 400, `status=${crossRoomInterrupt.status}`);
  const interruptProposal = await propose({
    type: 'interrupt_run',
    roomId: room.id,
    payload: { runId: longSent.run.id },
    rationale: '打断长任务',
    risk: 'high',
  });
  check('打断提案为高风险', interruptProposal?.proposal?.risk === 'high');
  const interrupted = (
    await postJson(`/proposals/${interruptProposal.proposalId}/decide`, { decision: 'approve' })
  ).data;
  const longDetail = (await getJson(`/rooms/${room.id}`)).data;
  const longRun = longDetail.runs.find((run) => run.id === longSent.run.id);
  check('打断后运行状态为 interrupted', interrupted?.status === 'executed' && longRun?.status === 'interrupted');

  console.log('\n[5] 调度器容量与去重');
  const queueRoom = (await postJson('/rooms', { title: '队列测试' })).data;
  const queueAgent = (
    await postJson(`/rooms/${queueRoom.id}/agents`, {
      name: '排队员',
      command: `node "${fastScript.replace(/\\/g, '/')}"`,
      bridgeId: bridges[0].id,
      cliPreset: 'custom',
      approvalMode: 'never',
      permissionRelay: false,
    })
  ).data;
  const queueDb = openDb();
  queueDb.prepare('UPDATE agents SET bridge_id = NULL WHERE id = ?').run(queueAgent.id);
  queueDb.close();

  const firstSend = (await postJson(`/rooms/${queueRoom.id}/messages`, { content: '去重任务', agentId: queueAgent.id })).data;
  const secondSend = (await postJson(`/rooms/${queueRoom.id}/messages`, { content: '去重任务', agentId: queueAgent.id })).data;
  check('任务级去重复用运行', firstSend?.run?.id === secondSend?.run?.id);
  const queueDetail = (await getJson(`/rooms/${queueRoom.id}`)).data;
  check('去重只创建一条运行', queueDetail.runs.filter((run) => run.prompt === '去重任务').length === 1);

  await postJson(`/rooms/${queueRoom.id}/messages`, { content: '容量任务 2', agentId: queueAgent.id });
  await postJson(`/rooms/${queueRoom.id}/messages`, { content: '容量任务 3', agentId: queueAgent.id });
  const fourth = await postJson(`/rooms/${queueRoom.id}/messages`, { content: '容量任务 4', agentId: queueAgent.id });
  check('每 Agent 排队上限 3', fourth.status === 429, `status=${fourth.status}`);

  console.log('\n[6] 提案列表与审计');
  const all = (await getJson('/proposals?status=all')).data;
  check('提案列表可读', Array.isArray(all.proposals) && all.proposals.length >= 7);
  const auditDb = openDb();
  const auditCount = auditDb
    .prepare("SELECT COUNT(*) AS count FROM audit_log WHERE action IN ('proposal_create','proposal_execute','trust_grant','run_interrupt')")
    .get();
  auditDb.close();
  check('提案/信任/打断写入审计', Number(auditCount?.count) >= 5);

  console.log('\n[7] 纯图片去重 / 委派去重 / 停止级联');
  const imageRoom = (await postJson('/rooms', { title: '图片去重' })).data;
  const imageAgent = (
    await postJson(`/rooms/${imageRoom.id}/agents`, {
      name: '图片处理',
      command: `node "${fastScript.replace(/\\/g, '/')}"`,
      bridgeId: bridges[0].id,
      cliPreset: 'custom',
      approvalMode: 'never',
      permissionRelay: false,
    })
  ).data;
  const imageDb = openDb();
  imageDb.prepare('UPDATE agents SET bridge_id = NULL WHERE id = ?').run(imageAgent.id);
  const insertUpload = imageDb.prepare(
    'INSERT INTO uploads (id, room_id, name, mime_type, size, path, created_at) VALUES (?,?,?,?,?,?,?)',
  );
  insertUpload.run('img-dedupe-1', imageRoom.id, '1.png', 'image/png', 10, 'C:/tmp/1.png', Date.now());
  insertUpload.run('img-dedupe-2', imageRoom.id, '2.png', 'image/png', 10, 'C:/tmp/2.png', Date.now());
  imageDb.close();
  const imageSend1 = (
    await postJson(`/rooms/${imageRoom.id}/messages`, {
      content: '',
      attachmentIds: ['img-dedupe-1'],
      agentId: imageAgent.id,
    })
  ).data;
  const imageSend2 = (
    await postJson(`/rooms/${imageRoom.id}/messages`, {
      content: '',
      attachmentIds: ['img-dedupe-2'],
      agentId: imageAgent.id,
    })
  ).data;
  check(
    '纯图片消息按附件去重',
    Boolean(imageSend1?.run?.id && imageSend2?.run?.id) && imageSend1.run.id !== imageSend2.run.id,
    `${imageSend1?.run?.id} / ${imageSend2?.run?.id}`,
  );

  const delegateRoom = (await postJson('/rooms', { title: '委派去重' })).data;
  const delegateDetail = (await getJson(`/rooms/${delegateRoom.id}`)).data;
  const delegateSecretary = delegateDetail.agents.find((agent) => agent.agentRole === 'room_secretary');
  const childAgent = (
    await postJson(`/rooms/${delegateRoom.id}/agents`, {
      name: '去重子任务',
      command: `node "${longScript.replace(/\\/g, '/')}"`,
      bridgeId: bridges[0].id,
      cliPreset: 'custom',
      approvalMode: 'never',
      permissionRelay: false,
    })
  ).data;
  const delegateDb = openDb();
  delegateDb
    .prepare('UPDATE agents SET command = ?, bridge_id = ? WHERE id = ?')
    .run(`node "${longScript.replace(/\\/g, '/')}"`, bridges[0].id, delegateSecretary.id);
  delegateDb.close();
  const parentSend = (
    await postJson(`/rooms/${delegateRoom.id}/messages`, { content: '重复委派任务', agentId: delegateSecretary.id })
  ).data;
  const parentRunning = await waitFor(async () => {
    const detail = (await getJson(`/rooms/${delegateRoom.id}`)).data;
    return detail.runs?.find((run) => run.id === parentSend.run.id)?.status === 'running';
  }, 15_000);
  check('父运行进入运行中', Boolean(parentRunning));
  const parentTokenDb = openDb();
  const parentRunToken = parentTokenDb.prepare('SELECT run_token FROM runs WHERE id = ?').get(parentSend.run.id)?.run_token;
  parentTokenDb.close();
  const delegated = (
    await getJson(`/bridge/runs/${parentSend.run.id}/delegate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-run-token': parentRunToken },
      body: JSON.stringify({ agentName: childAgent.name, instruction: '重复委派任务' }),
    })
  ).data;
  check(
    '委派去重不复用父运行自身',
    Boolean(delegated?.run?.id) && delegated.run.id !== parentSend.run.id && delegated.run.parentRunId === parentSend.run.id,
    JSON.stringify(delegated?.run ?? delegated)?.slice(0, 200),
  );

  await postJson(`/runs/${parentSend.run.id}/stop`, {});
  const cascaded = await waitFor(async () => {
    const detail = (await getJson(`/rooms/${delegateRoom.id}`)).data;
    const parent = detail.runs?.find((run) => run.id === parentSend.run.id);
    const child = detail.runs?.find((run) => run.id === delegated?.run?.id);
    return parent?.status === 'stopped' && child?.status === 'stopped' ? { parent, child } : false;
  }, 15_000);
  check(
    '停止父运行级联子运行',
    Boolean(cascaded),
    cascaded ? '' : JSON.stringify((await getJson(`/rooms/${delegateRoom.id}`)).data.runs?.map((run) => run.status)),
  );
} finally {
  killTree(bridge?.child);
  killTree(server.child);
  await sleep(600);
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
