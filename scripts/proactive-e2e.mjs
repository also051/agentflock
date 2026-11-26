#!/usr/bin/env node
/**
 * Phase 3 主动性引擎服务端 E2E。
 * 覆盖：判断运行、投递、沉默、非法 JSON 兜底、暂停/静默护栏、
 * 维护运行只读边界、提案强制 pending、检查点调度、房间可读性、审计。
 * 使用临时数据目录与独立端口。运行：node scripts/proactive-e2e.mjs
 */
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const ROOT = process.cwd();
const PORT = 8914;
const BASE = `http://127.0.0.1:${PORT}/api`;
const dataDir = mkdtempSync(path.join(tmpdir(), 'agent-group-proactive-'));
const mcpDir = mkdtempSync(path.join(tmpdir(), 'agent-group-proactive-mcp-'));
const demoPath = path.join(dataDir, 'proactive-demo-agent.mjs').replace(/\\/g, '/');
const TEST_BRIDGE_TOKEN = '0123456789abcdef'.repeat(3);
copyFileSync(path.join(ROOT, 'scripts', 'proactive-demo-agent.mjs'), demoPath);
const companionPath = path.join(dataDir, 'companion-demo-agent.mjs').replace(/\\/g, '/');
copyFileSync(path.join(ROOT, 'scripts', 'companion-demo-agent.mjs'), companionPath);
const fastPath = path.join(dataDir, 'fast.mjs').replace(/\\/g, '/');
const longPath = path.join(dataDir, 'long.mjs').replace(/\\/g, '/');
writeFileSync(fastPath, "console.log('fast');\n", 'utf8');
writeFileSync(longPath, "console.log('judge-long');\nsetInterval(() => {}, 1000);\n", 'utf8');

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

async function waitFor(fn, timeoutMs = 25_000, interval = 250) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await sleep(interval);
  }
  return false;
}

async function waitHealth(timeoutMs = 25_000) {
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

function startServer() {
  const child = spawn('npm', ['start'], {
    cwd: ROOT,
    shell: true,
    env: {
      ...process.env,
      PORT: String(PORT),
      AGENT_GROUP_DATA_DIR: dataDir,
      AGENT_SEED_BRIDGE_TOKEN: TEST_BRIDGE_TOKEN,
      AGENT_GROUP_MCP_DIR: mcpDir,
      AGENT_MEMORY_EXTRACTION_DELAY_MS: '600000',
      AGENT_PROACTIVE_TICK_MS: '1000',
      AGENT_PROACTIVE_MANUAL_WINDOW_MS: '0',
      AGENT_PROACTIVE_MANUAL_DAILY_LIMIT: '1000',
      // 测试里只投递手动插入的闲聊调度，避免被真实时间点自动物化干扰
      AGENT_COMPANION_WINDOW_MS: '0',
      AGENT_COMPANION_CATCHUP_MS: '0',
      // 房间任务回执：测试里的 demo agent 是秒级完成，关闭时长门槛
      AGENT_ROOM_TASK_MIN_DURATION_MS: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let out = '';
  child.stdout.on('data', (chunk) => (out += chunk.toString()));
  child.stderr.on('data', (chunk) => (out += chunk.toString()));
  return { child, getOutput: () => out };
}

function startBridge(token) {
  const child = spawn('npm', ['run', 'bridge', '--', '--hub', `http://127.0.0.1:${PORT}`, '--token', token, '--name', '主动测试桥'], {
    cwd: ROOT,
    shell: true,
    env: { ...process.env, AGENT_GROUP_MCP_DIR: mcpDir },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let out = '';
  child.stdout.on('data', (chunk) => (out += chunk.toString()));
  child.stderr.on('data', (chunk) => (out += chunk.toString()));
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

async function postJson(pathname, body, headers = {}) {
  return getJson(pathname, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body ?? {}),
  });
}

async function patchJson(pathname, body) {
  return getJson(pathname, {
    method: 'PATCH',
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
  const room = (await postJson('/rooms', { title: '主动测试' })).data;

  const seedDb = openDb();
  const judge = seedDb.prepare("SELECT * FROM agents WHERE agent_role = 'proactive_judge'").get();
  check('隐藏判断员已创建', Boolean(judge?.id) && Number(judge.hidden) === 1);
  seedDb
    .prepare('UPDATE agents SET command = ?, cwd = ?, bridge_id = ? WHERE id = ?')
    .run(`node "${demoPath}" send`, ROOT, bridges[0].id, judge.id);
  // 总助：闲聊走真实 run，用 demo agent 模拟模型输出（文本流）
  seedDb
    .prepare(
      "UPDATE agents SET command = ?, cwd = ?, bridge_id = ?, cli_preset = 'custom', permission_level = 'read', approval_mode = 'never' WHERE id = ?",
    )
    .run(`node "${companionPath}"`, ROOT, bridges[0].id, assistant.id);
  seedDb.close();

  const approvalAgent = (
    await postJson(`/rooms/${room.id}/agents`, {
      name: '审批测试',
      command: `node "${fastPath}"`,
      bridgeId: bridges[0].id,
      cliPreset: 'custom',
      approvalMode: 'always',
      permissionRelay: false,
    })
  ).data;

  bridge = startBridge(bridgeToken);
  check(
    'Bridge 已连接',
    await waitFor(() => bridge.getOutput().includes('已连接'), 20_000),
    bridge.getOutput().slice(-400),
  );

  await patchJson('/global/proactive/settings', {
    level: 'active',
    quietEnabled: false,
    paused: false,
    maxPerHour: 10,
    checkpoints: ['23:59'],
    timezone: 'local',
    // 避免真实时间点触发定期报告，干扰「沉默不产生新消息」等断言
    reportEnabled: false,
  });

  let seq = 0;
  async function createPendingSignal(label) {
    seq += 1;
    const sent = (
      await postJson(`/rooms/${room.id}/messages`, { content: `${label}-${seq}`, agentId: approvalAgent.id })
    ).data;
    const db = openDb();
    db.prepare('UPDATE runs SET created_at = ? WHERE id = ?').run(Date.now() - 11 * 60 * 1000, sent.run.id);
    db.close();
    return sent.run.id;
  }

  async function setJudgeMode(mode, priority = '') {
    const db = openDb();
    db.prepare('UPDATE agents SET command = ? WHERE id = ?').run(
      `node "${demoPath}" ${mode}${priority ? `:${priority}` : ''}`,
      judge.id,
    );
    db.close();
  }

  async function waitDecision(predicate, timeoutMs = 30_000) {
    return waitFor(async () => {
      const result = (await getJson('/global/proactive/decisions?limit=50')).data;
      return Array.isArray(result) ? result.find(predicate) : false;
    }, timeoutMs);
  }

  console.log('\n[1] 判断运行与投递');
  await createPendingSignal('待审批');
  const firstEval = (await postJson('/global/proactive/evaluate', {})).data;
  check('手动检查开始判断', firstEval?.queued === true, JSON.stringify(firstEval));
  const sent = await waitDecision((decision) => decision.status === 'sent' && decision.trigger === 'manual');
  check('判断结果已投递', Boolean(sent), JSON.stringify(sent));
  const globalMessages = (await getJson(`/rooms/${globalRoom.id}/messages`)).data;
  check(
    '总部收到主动消息',
    Array.isArray(globalMessages) && globalMessages.some((message) => message.content.includes('演示主动提醒')),
  );
  const deliveredAttention = (await getJson('/global/attention')).data.items.find(
    (item) => item.status === 'delivered' && item.decisionId === sent?.id,
  );
  check('关注项标记为已投递', Boolean(deliveredAttention));

  console.log('\n[2] 沉默与非法 JSON 兜底');
  await setJudgeMode('silent');
  await createPendingSignal('待审批');
  await postJson('/global/proactive/evaluate', {});
  const silent = await waitDecision((decision) => decision.status === 'silent');
  check('沉默决策落库', Boolean(silent), JSON.stringify(silent));
  const messagesAfterSilent = (await getJson(`/rooms/${globalRoom.id}/messages`)).data;
  check(
    '沉默不产生新消息',
    messagesAfterSilent.filter((message) => message.content.includes('演示主动提醒')).length === 1,
  );

  await setJudgeMode('invalid');
  await createPendingSignal('待审批');
  await postJson('/global/proactive/evaluate', {});
  const fallback = await waitDecision((decision) => decision.status === 'failed' && decision.errorCode === 'invalid_json');
  check('非法 JSON 走规则兜底', Boolean(fallback), JSON.stringify(fallback));
  const messagesAfterFallback = (await getJson(`/rooms/${globalRoom.id}/messages`)).data;
  check(
    '兜底消息仍投递',
    messagesAfterFallback.some((message) => message.content.includes('规则兜底提醒')),
  );

  console.log('\n[3] 护栏：暂停 / 静默');
  await setJudgeMode('send');
  await createPendingSignal('待审批');
  await patchJson('/global/proactive/settings', { paused: true });
  const pausedEval = (await postJson('/global/proactive/evaluate', {})).data;
  check('暂停时拒绝判断', pausedEval?.queued === false && String(pausedEval.message).includes('暂停'), JSON.stringify(pausedEval));
  await patchJson('/global/proactive/settings', { paused: false, quietEnabled: true, quietStart: '00:00', quietEnd: '23:59' });
  await createPendingSignal('待审批');
  const quietEval = (await postJson('/global/proactive/evaluate', {})).data;
  check('静默时拒绝判断', quietEval?.queued === false && String(quietEval.message).includes('静默'), JSON.stringify(quietEval));
  await patchJson('/global/proactive/settings', { quietEnabled: false });

  console.log('\n[4] 维护运行只读边界');
  const boundaryDb = openDb();
  boundaryDb
    .prepare('UPDATE agents SET command = ? WHERE id = ?')
    .run(`node "${longPath}"`, judge.id);
  boundaryDb.close();
  // 使用一个不提交判断的长运行，拿到运行令牌后测试写端点
  await createPendingSignal('待审批');
  await postJson('/global/proactive/evaluate', {});
  const judgeRun = await waitFor(async () => {
    const db = openDb();
    const row = db
      .prepare(
        "SELECT r.id, r.run_token FROM runs r JOIN agents a ON a.id = r.agent_id WHERE a.agent_role = 'proactive_judge' AND r.status = 'running' LIMIT 1",
      )
      .get();
    db.close();
    return row;
  }, 25_000);
  check('判断运行进入 running', Boolean(judgeRun?.id), JSON.stringify(judgeRun));
  const imageAttempt = await postJson(
    `/bridge/runs/${judgeRun.id}/images`,
    { fileName: 'x.png', mimeType: 'image/png', dataBase64: 'AAAA' },
    { 'x-run-token': judgeRun.run_token },
  );
  check('判断运行不能发图', imageAttempt.status === 403, String(imageAttempt.status));
  const clarifyAttempt = await postJson(
    `/bridge/runs/${judgeRun.id}/clarify`,
    { question: '可以吗？' },
    { 'x-run-token': judgeRun.run_token },
  );
  check('判断运行不能提问', clarifyAttempt.status === 403, String(clarifyAttempt.status));
  await postJson(`/runs/${judgeRun.id}/stop`, {});
  const stoppedDecision = await waitDecision((decision) => decision.runId === judgeRun.id && decision.status === 'failed');
  check('停止判断运行后决策失败', Boolean(stoppedDecision), JSON.stringify(stoppedDecision));

  console.log('\n[5] 提案强制 pending（维护来源不受信任）');
  const trustDb = openDb();
  trustDb
    .prepare(
      'INSERT INTO trust_grants (id, room_id, action_type, agent_id, expires_at, created_at, revoked_at) VALUES (?,?,?,NULL,?,?,NULL)',
    )
    .run(`trust-${Date.now()}`, room.id, 'post_message', Date.now() + 24 * 60 * 60 * 1000, Date.now());
  trustDb.close();
  await setJudgeMode('propose');
  const beforeProposals = (await getJson('/proposals?status=all')).data.proposals.filter((item) => item.roomId === room.id);
  await createPendingSignal('待审批');
  await postJson('/global/proactive/evaluate', {});
  const proactiveProposal = await waitFor(async () => {
    const result = (await getJson('/proposals?status=all')).data.proposals;
    return result.find((item) => item.roomId === room.id && !beforeProposals.some((before) => before.id === item.id));
  }, 30_000);
  check('主动判断员可提交提案', Boolean(proactiveProposal), JSON.stringify(proactiveProposal));
  check('维护来源提案保持 pending', proactiveProposal?.status === 'pending', proactiveProposal?.status);
  if (proactiveProposal) {
    const approved = (
      await postJson(`/proposals/${proactiveProposal.id}/decide`, { decision: 'approve' })
    ).data;
    check('judge 提案批准后执行', approved?.status === 'executed', JSON.stringify(approved));
    const roomMessages = (await getJson(`/rooms/${room.id}/messages`)).data;
    check(
      'judge 提案以总助身份发消息',
      Array.isArray(roomMessages) && roomMessages.some((message) => message.content.includes('主动判断员提案：请确认')),
    );
  }

  console.log('\n[6] 检查点调度与房间可读性');
  const scheduleDb = openDb();
  const now = Date.now();
  scheduleDb
    .prepare(
      'INSERT OR IGNORE INTO schedules (id, kind, "key", run_at, time_of_day, timezone, status, payload_json, attempt, error, last_run_at, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,NULL,NULL,?,?)',
    )
    .run(`schedule-${now}`, 'checkpoint', `test-checkpoint-${now}`, now, '23:59', 'local', 'pending', null, 0, now, now);
  scheduleDb.close();
  const checkpointDecision = await waitFor(async () => {
    const result = (await getJson('/global/proactive/decisions?limit=100')).data;
    return Array.isArray(result) ? result.find((decision) => decision.checkpointKey === `test-checkpoint-${now}`) : false;
  }, 20_000);
  check('到期检查点被领取', Boolean(checkpointDecision), JSON.stringify(checkpointDecision));

  const allAttentionBefore = (await getJson('/global/attention')).data.items;
  await patchJson(`/rooms/${room.id}`, { readable: false });
  const allAttentionAfter = (await getJson('/global/attention')).data.items;
  check(
    '不可读房间的关注项被过滤',
    allAttentionBefore.some((item) => item.roomId === room.id) &&
      !allAttentionAfter.some((item) => item.roomId === room.id),
  );
  await patchJson(`/rooms/${room.id}`, { readable: true });

  console.log('\n[8] 优先级钳制与补跑');
  const resetDb = openDb();
  resetDb
    .prepare(
      "UPDATE runs SET status = 'stopped', ended_at = ? WHERE room_id = ? AND status IN ('pending_approval','queued','running')",
    )
    .run(Date.now(), room.id);
  resetDb
    .prepare(
      "UPDATE attention_items SET status = 'resolved', resolved_at = ?, resolve_reason = 'test_reset' WHERE status IN ('open','delivered','snoozed')",
    )
    .run(Date.now());
  const p3RunId = `p3-run-${Date.now()}`;
  resetDb
    .prepare(
      `INSERT INTO runs (id, room_id, agent_id, agent_name, prompt, status, approval_status, attachments, depth, kind, origin, run_token, priority, created_at, ended_at)
       VALUES (?,?,?,?,?, 'done','auto','[]',1,'delegated','room_secretary','p3-token',80,?,?)`,
    )
    .run(p3RunId, room.id, approvalAgent.id, approvalAgent.name, 'P3 任务完成', Date.now(), Date.now());
  resetDb.close();

  await setJudgeMode('send', 'P0');
  const p3Start = Date.now();
  const p3Eval = (await postJson('/global/proactive/evaluate', {})).data;
  check('P3 信号可开始判断', p3Eval?.queued === true, JSON.stringify(p3Eval));
  const p3Decision = await waitDecision(
    (decision) =>
      decision.createdAt >= p3Start && decision.status === 'sent' && decision.decision === 'send',
    30_000,
  );
  check('LLM 不能把 P3 升级为 P0', p3Decision?.priority === 'P3', JSON.stringify(p3Decision));

  const catchupDb = openDb();
  catchupDb
    .prepare(
      "UPDATE attention_items SET status = 'resolved', resolved_at = ?, resolve_reason = 'test_reset' WHERE status IN ('open','delivered','snoozed')",
    )
    .run(Date.now());
  const catchupKey = `catchup-test-${Date.now()}`;
  catchupDb
    .prepare(
      'INSERT INTO schedules (id, kind, "key", run_at, time_of_day, timezone, status, payload_json, attempt, error, last_run_at, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,NULL,NULL,?,?)',
    )
    .run(
      `catchup-${catchupKey}`,
      'checkpoint',
      catchupKey,
      Date.now(),
      '09:00',
      'local',
      'pending',
      JSON.stringify({ catchup: true }),
      0,
      Date.now(),
      Date.now(),
    );
  catchupDb.close();
  const catchupDecision = await waitFor(async () => {
    const result = (await getJson('/global/proactive/decisions?limit=100')).data;
    return Array.isArray(result)
      ? result.find((decision) => decision.checkpointKey === catchupKey && decision.status === 'sent')
      : false;
  }, 30_000);
  check('8 小时补跑生成简报', Boolean(catchupDecision), JSON.stringify(catchupDecision));
  check('补跑触发来源为 catchup', catchupDecision?.trigger === 'catchup', catchupDecision?.trigger);

  console.log('\n[7] 确认收到关闭承诺提醒');
  const ackDb = openDb();
  const ackNow = Date.now();
  ackDb
    .prepare(
      "INSERT INTO commitments (id, owner, content, due_at, status, room_id, source_memory_id, created_at, closed_at) VALUES (?,?,?,?, 'open', ?, NULL, ?, NULL)",
    )
    .run('ack-commit', '我', '8 点提醒测试', ackNow - 60_000, room.id, ackNow);
  ackDb
    .prepare(
      `INSERT INTO attention_items
        (id, dedupe_key, kind, priority, status, room_id, room_title, ref_id, title, detail, reason,
         actions_json, occurrence_count, first_seen_at, last_seen_at, cooldown_until, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?, '[]', 1, ?, ?, NULL, ?, ?)`,
    )
    .run(
      'ack-attention',
      'ack-attention-test',
      'commitment_due',
      'P1',
      'delivered',
      room.id,
      '主动测试',
      'ack-commit',
      '承诺已到期：我',
      '8 点提醒测试',
      '测试确认收到',
      ackNow,
      ackNow,
      ackNow,
      ackNow,
    );
  ackDb.close();
  const ack = await postJson('/global/attention/ack-attention/feedback', { action: 'acknowledge' });
  check('确认收到接口返回 resolved', ack.status === 200 && ack.data?.status === 'resolved', JSON.stringify(ack));
  const ackCheckDb = openDb();
  const commitmentRow = ackCheckDb.prepare("SELECT status FROM commitments WHERE id = 'ack-commit'").get();
  ackCheckDb.close();
  check('承诺被标记完成，避免重复提醒', commitmentRow?.status === 'done', JSON.stringify(commitmentRow));

  console.log('\n[8] 每日主动问候');
  const greetDb = openDb();
  const greetNow = Date.now();
  greetDb.prepare('UPDATE proactive_settings SET greeting_enabled = 1 WHERE id = 1').run();
  greetDb.close();
  const greetSettings = await getJson('/global/proactive/settings', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ greetingTimes: ['08:30', '20:30'], userActivityGraceSeconds: 0 }),
  });
  check(
    '问候时间可配置',
    greetSettings.status === 200 &&
      JSON.stringify(greetSettings.data?.greetingTimes) === JSON.stringify(['08:30', '20:30']),
    JSON.stringify(greetSettings),
  );
  const badGreeting = await getJson('/global/proactive/settings', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ greetingTimes: ['bad-time'] }),
  });
  check('非法问候时间被拒绝', badGreeting.status === 400, JSON.stringify(badGreeting));
  const greetScheduleDb = openDb();
  greetScheduleDb
    .prepare(
      `INSERT INTO schedules
        (id, kind, "key", run_at, time_of_day, timezone, status, payload_json, attempt, error, last_run_at, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      'greet-test',
      'greeting',
      'greeting:test',
      greetNow,
      '09:00',
      'local',
      'pending',
      JSON.stringify({ greeting: true }),
      0,
      null,
      null,
      greetNow,
      greetNow,
    );
  greetScheduleDb.close();
  const greetingMessage = await waitFor(async () => {
    const row = (() => {
      const db = openDb();
      const hit = db
        .prepare(
          "SELECT id, content, meta FROM messages WHERE sender_type = 'agent' AND meta LIKE '%\"greeting\":true%' ORDER BY created_at DESC LIMIT 1",
        )
        .get();
      db.close();
      return hit;
    })();
    return row || false;
  }, 20_000);
  check('每日问候消息已投递', Boolean(greetingMessage), JSON.stringify(greetingMessage));
  const greetCheckDb = openDb();
  const greetStatus = greetCheckDb.prepare("SELECT status FROM schedules WHERE id = 'greet-test'").get();
  greetCheckDb.close();
  check('问候调度标记完成', greetStatus?.status === 'done', JSON.stringify(greetStatus));

  console.log('\n[9] 闲聊模式');
  const companionSettings = await getJson('/global/proactive/settings', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ companionEnabled: true, companionPerDay: 2, userActivityGraceSeconds: 0 }),
  });
  check(
    '闲聊设置已保存',
    companionSettings.status === 200 &&
      companionSettings.data?.companionEnabled === true &&
      companionSettings.data?.companionPerDay === 2,
    JSON.stringify(companionSettings),
  );
  const badCompanion = await getJson('/global/proactive/settings', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ companionPerDay: 4 }),
  });
  check('闲聊频率上限被拒绝', badCompanion.status === 400, JSON.stringify(badCompanion));

  const companionDb = openDb();
  const companionNow = Date.now();
  companionDb
    .prepare(
      `INSERT INTO schedules
        (id, kind, "key", run_at, time_of_day, timezone, status, payload_json, attempt, error, last_run_at, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      'companion-test',
      'companion',
      'companion:test',
      companionNow,
      '15:30',
      'local',
      'pending',
      JSON.stringify({ companion: true }),
      0,
      null,
      null,
      companionNow,
      companionNow,
    );
  companionDb.close();

  // 闲聊必须由总助经 Bridge 真实生成一句话，而不是服务端模板：
  // 等待 run 真正执行完成（消息在 dispatch 时就已创建，content 为空）
  const companionRun = await waitFor(async () => {
    const db = openDb();
    try {
      const row = db
        .prepare(
          "SELECT id, kind, status, origin, message_id FROM runs WHERE kind = 'companion' ORDER BY created_at DESC LIMIT 1",
        )
        .get();
      return row && (row.status === 'done' || row.status === 'failed') ? row : false;
    } finally {
      db.close();
    }
  }, 60_000);
  check(
    '闲聊走真实运行',
    companionRun?.kind === 'companion' && companionRun?.status === 'done',
    JSON.stringify(companionRun),
  );

  const companionMessage = companionRun?.message_id
    ? (() => {
        const db = openDb();
        try {
          return db
            .prepare('SELECT id, content, meta, run_id FROM messages WHERE id = ?')
            .get(companionRun.message_id);
        } finally {
          db.close();
        }
      })()
    : null;
  check('闲聊消息已投递', Boolean(companionMessage), JSON.stringify(companionMessage));

  const companionText = String(companionMessage?.content ?? '');
  check(
    '闲聊内容来自真实模型输出',
    companionText.includes('咖啡店'),
    companionText,
  );
  check(
    '闲聊不是任务汇报',
    companionText.length > 0 && !/承诺|审批|提案|待办|运行失败/.test(companionText),
    companionText,
  );

  const companionScheduleDb = openDb();
  const companionSchedule = companionScheduleDb
    .prepare("SELECT status, payload_json FROM schedules WHERE id = 'companion-test'")
    .get();
  companionScheduleDb.close();
  check('闲聊调度已收尾', companionSchedule?.status === 'done', JSON.stringify(companionSchedule));
  check(
    '闲聊调度记录了运行 id',
    Boolean(companionRun?.id) && String(companionSchedule?.payload_json ?? '').includes(String(companionRun?.id)),
    String(companionSchedule?.payload_json ?? ''),
  );

  // 关闭开关后，已物化的调度不能再投递
  await getJson('/global/proactive/settings', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ companionEnabled: false }),
  });
  const blockedDb = openDb();
  const blockedNow = Date.now();
  blockedDb
    .prepare(
      `INSERT INTO schedules
        (id, kind, "key", run_at, time_of_day, timezone, status, payload_json, attempt, error, last_run_at, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      'companion-blocked',
      'companion',
      'companion:blocked',
      blockedNow,
      '20:30',
      'local',
      'pending',
      JSON.stringify({ companion: true }),
      0,
      null,
      null,
      blockedNow,
      blockedNow,
    );
  blockedDb.close();
  const blockedSchedule = await waitFor(async () => {
    const db = openDb();
    try {
      const row = db.prepare("SELECT status, error FROM schedules WHERE id = 'companion-blocked'").get();
      return row?.status === 'skipped' ? row : false;
    } finally {
      db.close();
    }
  }, 20_000);
  check('关闭闲聊后不再投递', Boolean(blockedSchedule), JSON.stringify(blockedSchedule));
  await getJson('/global/proactive/settings', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ companionEnabled: true }),
  });

  // 「现在试一条」：手动跳过时间窗，立即生成
  const manualCompanion = await postJson('/global/proactive/companion/test', {});
  check(
    '手动试一条已排队',
    manualCompanion.status === 200 && manualCompanion.data?.queued === true,
    JSON.stringify(manualCompanion),
  );
  const manualRun = await waitFor(async () => {
    const db = openDb();
    try {
      const row = db
        .prepare(
          "SELECT id, status FROM runs WHERE kind = 'companion' AND dedupe_key LIKE 'companion:companion:manual:%' ORDER BY created_at DESC LIMIT 1",
        )
        .get();
      return row && (row.status === 'done' || row.status === 'failed') ? row : false;
    } finally {
      db.close();
    }
  }, 60_000);
  check('手动试一条走真实运行', manualRun?.status === 'done', JSON.stringify(manualRun));

  console.log('\n[9b] 房间任务完成回执');
  const taskRoom = (await postJson('/rooms', { title: '回执房间' })).data;
  const taskAgent = (
    await postJson(`/rooms/${taskRoom.id}/agents`, {
      name: '回执员',
      command: `node "${fastPath}"`,
      bridgeId: bridges[0].id,
      cliPreset: 'custom',
      approvalMode: 'never',
      permissionRelay: false,
    })
  ).data;
  const taskSent = (
    await postJson(`/rooms/${taskRoom.id}/messages`, {
      content: '把周报生成一下',
      agentId: taskAgent.id,
    })
  ).data;
  const taskRun = await waitFor(async () => {
    const db = openDb();
    try {
      const row = db.prepare('SELECT id, status FROM runs WHERE id = ?').get(taskSent.run.id);
      return row?.status === 'done' ? row : false;
    } finally {
      db.close();
    }
  }, 30_000);
  check('房间任务已完成', taskRun?.status === 'done', JSON.stringify(taskRun));

  const roomTaskRuns = await waitFor(async () => {
    const db = openDb();
    try {
      const rows = db
        .prepare(
          "SELECT id, status, prompt FROM runs WHERE dedupe_key LIKE 'room-task-complete:%' ORDER BY created_at DESC LIMIT 3",
        )
        .all();
      return rows.some((item) => item.status === 'done') ? rows : false;
    } finally {
      db.close();
    }
  }, 30_000);
  check(
    '房间任务完成后总助自动接话',
    Boolean(roomTaskRuns) &&
      roomTaskRuns.some(
        (item) => item.status === 'done' && String(item.prompt ?? '').includes('回执房间'),
      ),
    JSON.stringify(roomTaskRuns),
  );

  console.log('\n[10] 审计与恢复');
  const auditDb = openDb();
  const auditCount = auditDb
    .prepare(
      "SELECT COUNT(*) AS count FROM audit_log WHERE action IN ('proactive_judgment_schedule','proactive_judgment_done','proactive_decision_sent','proactive_feedback','proactive_settings_update')",
    )
    .get();
  auditDb.close();
  check('主动性动作写入审计', Number(auditCount?.count) >= 4, String(auditCount?.count));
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
