#!/usr/bin/env node
/**
 * Phase 0 验证：角色迁移 / 启动恢复 / 唯一索引 / 总部与只读工具 / 角色守卫。
 * 使用临时数据目录与独立端口，不触碰 data/app.db。
 * 运行：node scripts/phase0-e2e.mjs
 */
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const ROOT = process.cwd();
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

async function waitHealth(base, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${base}/health`);
      if (res.ok) return true;
    } catch {
      // 尚未启动
    }
    await sleep(300);
  }
  return false;
}

function startServer(dataDir, port) {
  const child = spawn('npm', ['start'], {
    cwd: ROOT,
    shell: true,
    env: {
      ...process.env,
      PORT: String(port),
      AGENT_GROUP_DATA_DIR: dataDir,
      AGENT_SEED_BRIDGE_TOKEN: TEST_BRIDGE_TOKEN,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let output = '';
  child.stdout.on('data', (chunk) => {
    output += chunk.toString();
  });
  child.stderr.on('data', (chunk) => {
    output += chunk.toString();
  });
  return { child, getOutput: () => output };
}

function stopServer(child) {
  if (!child || child.exitCode !== null) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
  } else {
    child.kill('SIGTERM');
  }
}

/** 直接驱动 MCP 进程，验证按角色注入的工具 */
async function callMcp(env, calls, timeoutMs = 8000) {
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
    const lines = out.split('\n').filter(Boolean).length;
    if (lines >= calls.length) break;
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

async function getJson(url, init) {
  const res = await fetch(url, init);
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: res.status, data };
}

// ============================================================
// 第一段：新库 → 总部 / 角色 / 只读工具 / 守卫 / 重启恢复
// ============================================================
async function testFreshDatabase() {
  console.log('\n[1] 新库启动与总部');
  const dataDir = mkdtempSync(path.join(tmpdir(), 'agentflock-phase0-'));
  const PORT = 8899;
  const BASE = `http://127.0.0.1:${PORT}/api`;
  let server = startServer(dataDir, PORT);

  try {
    check('服务启动', await waitHealth(BASE), server.getOutput().slice(-400));

    const rooms = (await getJson(`${BASE}/rooms`)).data;
    const globalRoom = rooms.find((room) => room.kind === 'global');
    check('自动创建总部房间', Boolean(globalRoom) && globalRoom.title === '总部');
    check('总部置顶（列表首位）', rooms[0]?.kind === 'global');

    const globalDetail = (await getJson(`${BASE}/rooms/${globalRoom.id}`)).data;
    const assistant = globalDetail.agents.find((agent) => agent.agentRole === 'global_assistant');
    check('总部包含总助', Boolean(assistant) && assistant.name === '总助');
    check('总助 scope = global', assistant?.scope === 'global');
    check('总助为默认收件人', globalDetail.room.defaultAgentId === assistant.id);
    check('总助不是房间秘书', assistant?.isSecretary === false);
    check('总部没有房间秘书', !globalDetail.agents.some((a) => a.agentRole === 'room_secretary'));

    const overview = (await getJson(`${BASE}/global/overview`)).data;
    check('总览接口可用', overview?.totals?.rooms >= 2);
    check('总览总部排首位', overview.rooms[0]?.room?.kind === 'global');
    check('总览包含在线成员字段', typeof overview.totals.agentsOnline === 'number');
    check('启动时 Bridge 被置为离线', overview.totals.agentsOnline === 0, `online=${overview.totals.agentsOnline}`);

    const attentionRest = (await getJson(`${BASE}/global/attention`)).data;
    check('attention 接口返回 { items } 契约', Array.isArray(attentionRest?.items));

    console.log('\n[2] 新房间秘书与守卫');
    const created = (await getJson(`${BASE}/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '阶段零测试' }),
    })).data;
    const chatDetail = (await getJson(`${BASE}/rooms/${created.id}`)).data;
    const secretary = chatDetail.agents.find((agent) => agent.agentRole === 'room_secretary');
    check('新房间自动创建秘书', Boolean(secretary) && secretary.isSecretary === true);

    const bridge = (await getJson(`${BASE}/bridges`)).data[0];
    check('存在 Bridge', Boolean(bridge?.id));
    check('Bridge 列表不返回明文 Token', Boolean(bridge) && !('token' in bridge) && Boolean(bridge.last4));

    const rotatable = (
      await getJson(`${BASE}/bridges`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: '轮换测试桥' }),
      })
    ).data;
    check(
      '创建 Bridge 时一次性返回完整 Token',
      typeof rotatable?.token === 'string' && rotatable.token.length === 48,
      JSON.stringify(rotatable),
    );

    const rotated = await getJson(`${BASE}/bridges/${rotatable.id}/rotate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    const rotatedToken = rotated.data?.token;
    check(
      '轮换返回一次性新 Token',
      rotated.status === 200 && typeof rotatedToken === 'string' && rotatedToken.length === 48,
      JSON.stringify(rotated),
    );
    const oldHeartbeat = await getJson(`${BASE}/bridge/heartbeat`, {
      method: 'POST',
      headers: { 'x-bridge-token': String(rotatable?.token ?? '') },
    });
    const newHeartbeat = await getJson(`${BASE}/bridge/heartbeat`, {
      method: 'POST',
      headers: { 'x-bridge-token': String(rotatedToken ?? '') },
    });
    check('轮换后旧 Token 仍在宽限期内可用', oldHeartbeat.status === 200, JSON.stringify(oldHeartbeat));
    check('轮换后新 Token 可用', newHeartbeat.status === 200, JSON.stringify(newHeartbeat));

    const sent = (await getJson(`${BASE}/rooms/${created.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: '你好，做个自我介绍' }),
    })).data;
    check(
      '用户消息创建运行',
      Boolean(sent?.run?.id) && ['queued', 'running'].includes(sent.run.status),
      JSON.stringify(sent?.run),
    );
    check('运行来源为 user', sent?.run?.origin === 'user');

    const spawnDenied = await getJson(`${BASE}/bridge/runs/${sent.run.id}/spawn`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-run-token': 'wrong-token' },
      body: JSON.stringify({ name: '越权子代理' }),
    });
    check('错误运行令牌被拒绝（401）', spawnDenied.status === 401, `status=${spawnDenied.status}`);

    // 读取 Run 专属令牌（该令牌只下发给对应子进程，不通过 REST 暴露）
    const tokenDb = new DatabaseSync(path.join(dataDir, 'app.db'));
    const secretaryRunToken = tokenDb.prepare('SELECT run_token FROM runs WHERE id = ?').get(sent.run.id).run_token;
    tokenDb.prepare("UPDATE runs SET status = 'running', started_at = ? WHERE id = ?").run(Date.now(), sent.run.id);
    tokenDb.close();
    check('Run 已生成专属令牌', typeof secretaryRunToken === 'string' && secretaryRunToken.length >= 32);

    const forbidden = await getJson(`${BASE}/bridge/runs/${sent.run.id}/global/rooms`, {
      headers: { 'x-run-token': secretaryRunToken },
    });
    check('房间秘书不能调用全局只读工具（403）', forbidden.status === 403, `status=${forbidden.status}`);

    const spawnAllowed = await getJson(`${BASE}/bridge/runs/${sent.run.id}/spawn`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-run-token': secretaryRunToken },
      body: JSON.stringify({ name: '越权子代理' }),
    });
    check(
      '运行中的秘书仍可创建子 Agent（无回归）',
      spawnAllowed.status === 200 && spawnAllowed.data?.agentRole === 'sub_agent',
      `status=${spawnAllowed.status}`,
    );

    console.log('\n[3] 总助全局只读工具');
    const globalSent = (await getJson(`${BASE}/rooms/${globalRoom.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: '看看大家现在都在做什么' }),
    })).data;
    check('总部消息路由到总助', globalSent?.agent?.agentRole === 'global_assistant');
    check('总助运行来源为 user', globalSent?.run?.origin === 'user');

    // 直接置为 running，模拟 Bridge 正在执行（不真正启动 CLI）
    const db = new DatabaseSync(path.join(dataDir, 'app.db'));
    const globalRunToken = db.prepare('SELECT run_token FROM runs WHERE id = ?').get(globalSent.run.id).run_token;
    db.prepare("UPDATE runs SET status = 'running', started_at = ? WHERE id = ?").run(Date.now(), globalSent.run.id);
    db.close();

    const bridgeTokenDenied = await getJson(`${BASE}/bridge/runs/${globalSent.run.id}/global/rooms`, {
      headers: { 'x-bridge-token': TEST_BRIDGE_TOKEN },
    });
    check('Bridge Token 不能代替 Run 令牌（401）', bridgeTokenDenied.status === 401, `status=${bridgeTokenDenied.status}`);

    const roomsTool = await getJson(`${BASE}/bridge/runs/${globalSent.run.id}/global/rooms`, {
      headers: { 'x-run-token': globalRunToken },
    });
    check('list_rooms 返回全部房间', roomsTool.status === 200 && roomsTool.data.rooms.length >= 2);

    const digestTool = await getJson(
      `${BASE}/bridge/runs/${globalSent.run.id}/global/rooms/${created.id}/digest?limit=10`,
      { headers: { 'x-run-token': globalRunToken } },
    );
    check(
      'room_digest 返回消息摘要',
      digestTool.status === 200 &&
        digestTool.data.messages.some((m) => m.content.includes('做个自我介绍')),
    );

    const searchTool = await getJson(
      `${BASE}/bridge/runs/${globalSent.run.id}/global/search?q=${encodeURIComponent('自我介绍')}`,
      { headers: { 'x-run-token': globalRunToken } },
    );
    check('search_messages 命中跨房间消息', searchTool.status === 200 && searchTool.data.hits.length >= 1);

    const attentionTool = await getJson(`${BASE}/bridge/runs/${globalSent.run.id}/global/attention`, {
      headers: { 'x-run-token': globalRunToken },
    });
    check('list_attention 可用', attentionTool.status === 200 && Array.isArray(attentionTool.data.items));

    const audition = new DatabaseSync(path.join(dataDir, 'app.db'));
    const auditCount = audition.prepare("SELECT COUNT(*) AS c FROM audit_log WHERE action = 'global_read'").get().c;
    audition.close();
    check('全局只读调用写入审计', Number(auditCount) >= 3, `count=${auditCount}`);

    const crossGuard = await getJson(`${BASE}/bridge/runs/${sent.run.id}/global/rooms`, {
      headers: { 'x-run-token': secretaryRunToken },
    });
    check('跨房间工具按角色拒绝', crossGuard.status === 403);

    console.log('\n[4] 重启恢复与唯一索引');
    stopServer(server.child);
    await sleep(1200);

    // 再制造一次「运行中」状态，模拟进程被杀；同时留下未决授权与提问
    const dirty = new DatabaseSync(path.join(dataDir, 'app.db'));
    dirty.prepare("UPDATE runs SET status = 'running', ended_at = NULL WHERE id = ?").run(globalSent.run.id);
    dirty
      .prepare(
        `INSERT INTO clarifications (id, run_id, room_id, agent_id, agent_name, message_id, question, options, status, answer, created_at, answered_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run('clar-legacy', globalSent.run.id, globalRoom.id, assistant.id, assistant.name, null, '重启前的问题', '[]', 'pending', null, Date.now(), null);
    dirty
      .prepare(
        `INSERT INTO permission_requests (id, run_id, room_id, agent_id, agent_name, tool_name, tool_input, status, reason, risky_reasons, scope, created_at, decided_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run('perm-legacy', globalSent.run.id, globalRoom.id, assistant.id, assistant.name, 'Bash', '{}', 'pending', null, '[]', null, Date.now(), null);
    dirty.close();

    server = startServer(dataDir, PORT);
    check('脏 running 下仍能启动', await waitHealth(BASE), server.getOutput().slice(-400));

    const afterRestart = (await getJson(`${BASE}/rooms/${globalRoom.id}`)).data;
    const recovered = afterRestart.runs.find((run) => run.id === globalSent.run.id);
    check('重启后遗留运行被标记失败', recovered?.status === 'failed', `status=${recovered?.status}`);
    check('失败原因可读', String(recovered?.error ?? '').includes('Hub 重启'));

    const indexDb = new DatabaseSync(path.join(dataDir, 'app.db'));
    const indexRow = indexDb
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_one_running_per_agent'")
      .get();
    indexDb.close();
    check('已建立每 Agent 唯一运行索引', Boolean(indexRow) && String(indexRow.sql).includes('UNIQUE'));

    const staleDb = new DatabaseSync(path.join(dataDir, 'app.db'));
    const staleClar = staleDb.prepare("SELECT status FROM clarifications WHERE id = 'clar-legacy'").get();
    const stalePerm = staleDb.prepare("SELECT status FROM permission_requests WHERE id = 'perm-legacy'").get();
    staleDb.close();
    check('重启后遗留提问自动过期', staleClar?.status === 'expired', `status=${staleClar?.status}`);
    check('重启后遗留授权自动过期', stalePerm?.status === 'expired', `status=${stalePerm?.status}`);

    console.log('\n[5] MCP 工具按角色注入');
    const mcpSent = (await getJson(`${BASE}/rooms/${globalRoom.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: '再汇总一次' }),
    })).data;
    const mcpDb = new DatabaseSync(path.join(dataDir, 'app.db'));
    const mcpRunToken = mcpDb.prepare('SELECT run_token FROM runs WHERE id = ?').get(mcpSent.run.id).run_token;
    mcpDb.prepare("UPDATE runs SET status = 'running', started_at = ? WHERE id = ?").run(Date.now(), mcpSent.run.id);
    mcpDb.close();

    const responses = await callMcp(
      {
        AGENT_HUB_URL: `http://127.0.0.1:${PORT}`,
        AGENT_RUN_TOKEN: mcpRunToken,
        AGENT_RUN_ID: mcpSent.run.id,
        AGENT_AGENT_ROLE: 'global_assistant',
      },
      [
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
        { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
        { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_rooms', arguments: {} } },
        {
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: { name: 'room_digest', arguments: { room_id: created.id } },
        },
      ],
    );
    const byId = new Map(responses.map((item) => [item.id, item]));
    const toolNames = (byId.get(2)?.result?.tools ?? []).map((tool) => tool.name);
    check('总助 MCP 提供全局只读工具', toolNames.includes('list_rooms') && toolNames.includes('list_attention'));
    check('总助 MCP 不提供 spawn_agent/delegate', !toolNames.includes('spawn_agent') && !toolNames.includes('delegate'));
    check('总助 MCP 保留 request_permission', toolNames.includes('request_permission'));
    let roomsPayload = null;
    let digestPayload = null;
    try {
      roomsPayload = JSON.parse(byId.get(3)?.result?.content?.[0]?.text ?? 'null');
      digestPayload = JSON.parse(byId.get(4)?.result?.content?.[0]?.text ?? 'null');
    } catch {
      // 解析失败保持 null
    }
    check('MCP list_rooms 调用成功', Array.isArray(roomsPayload?.rooms) && roomsPayload.rooms.length >= 2);
    check(
      'MCP room_digest 调用成功',
      Array.isArray(digestPayload?.messages) &&
        digestPayload.messages.some((message) => message.content.includes('做个自我介绍')),
    );

    const globalDelete = await getJson(`${BASE}/rooms/${globalRoom.id}`, { method: 'DELETE' });
    check('总部房间不可删除', globalDelete.status === 400);

    console.log('\n[6] 删除守卫与待审批清理');
    const assistantDelete = await getJson(`${BASE}/agents/${assistant.id}`, { method: 'DELETE' });
    check('总助不可删除（服务端）', assistantDelete.status === 400, `status=${assistantDelete.status}`);

    const approvalAgent = (await getJson(`${BASE}/rooms/${created.id}/agents`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: '审批员',
        command: 'node -e ""',
        bridgeId: bridge.id,
        cliPreset: 'custom',
        approvalMode: 'always',
        permissionRelay: false,
      }),
    })).data;
    check('创建审批策略 Agent', Boolean(approvalAgent?.id));

    const pendingSent = (await getJson(`${BASE}/rooms/${created.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: '需要审批的任务', agentId: approvalAgent.id }),
    })).data;
    check('always 策略进入待审批', pendingSent?.run?.status === 'pending_approval');

    const deleteApprovalAgent = await getJson(`${BASE}/agents/${approvalAgent.id}`, { method: 'DELETE' });
    check('删除 Agent 成功', deleteApprovalAgent.status === 200);

    const afterDelete = (await getJson(`${BASE}/rooms/${created.id}`)).data;
    const pendingRun = afterDelete.runs.find((run) => run.id === pendingSent.run.id);
    check('待审批运行被一并停止', pendingRun?.status === 'stopped', `status=${pendingRun?.status}`);
  } finally {
    stopServer(server.child);
    await sleep(500);
    try {
      rmSync(dataDir, { recursive: true, force: true });
    } catch {
      // Windows 文件占用时忽略
    }
  }
}

// ============================================================
// 第二段：旧库升级（无 kind / agent_role / scope / origin / audit）
// ============================================================
async function testLegacyMigration() {
  console.log('\n[7] 旧库升级');
  const dataDir = mkdtempSync(path.join(tmpdir(), 'agentflock-legacy-'));
  const dbPath = path.join(dataDir, 'app.db');
  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`
    CREATE TABLE rooms (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, default_agent_id TEXT,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE bridges (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, token TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL, last_seen_at INTEGER
    );
    CREATE TABLE agents (
      id TEXT PRIMARY KEY, room_id TEXT NOT NULL, name TEXT NOT NULL,
      emoji TEXT NOT NULL DEFAULT '🤖', color TEXT NOT NULL DEFAULT '#5B8DEF',
      role TEXT NOT NULL DEFAULT '', command TEXT NOT NULL DEFAULT '',
      cwd TEXT NOT NULL DEFAULT '', bridge_id TEXT, status TEXT NOT NULL DEFAULT 'idle',
      cli_preset TEXT NOT NULL DEFAULT 'custom', permission_level TEXT NOT NULL DEFAULT 'workspace',
      approval_mode TEXT NOT NULL DEFAULT 'risky', permission_args TEXT NOT NULL DEFAULT '',
      max_runtime_minutes INTEGER NOT NULL DEFAULT 30, max_output_kb INTEGER NOT NULL DEFAULT 512,
      permission_relay INTEGER NOT NULL DEFAULT 0, is_secretary INTEGER NOT NULL DEFAULT 0,
      depth INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL
    );
    CREATE TABLE runs (
      id TEXT PRIMARY KEY, room_id TEXT NOT NULL, agent_id TEXT NOT NULL,
      agent_name TEXT NOT NULL, prompt TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'queued',
      exit_code INTEGER, error TEXT, message_id TEXT,
      approval_status TEXT NOT NULL DEFAULT 'auto', approved_at INTEGER, permission_json TEXT,
      attachments TEXT NOT NULL DEFAULT '[]', parent_run_id TEXT,
      depth INTEGER NOT NULL DEFAULT 0, kind TEXT NOT NULL DEFAULT 'chat',
      created_at INTEGER NOT NULL, started_at INTEGER, ended_at INTEGER
    );
    CREATE TABLE messages (
      id TEXT PRIMARY KEY, room_id TEXT NOT NULL, sender_type TEXT NOT NULL, sender_id TEXT,
      sender_name TEXT NOT NULL, content TEXT NOT NULL DEFAULT '', kind TEXT NOT NULL DEFAULT 'chat',
      run_id TEXT, quote TEXT, attachments TEXT NOT NULL DEFAULT '[]', meta TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `);
  const t = Date.now();
  legacy
    .prepare('INSERT INTO bridges (id, name, token, created_at) VALUES (?,?,?,?)')
    .run('b1', '旧电脑', 'legacy-token', t);
  legacy
    .prepare('INSERT INTO rooms (id, title, default_agent_id, created_at, updated_at) VALUES (?,?,?,?,?)')
    .run('r1', '旧群聊', 'a-secretary', t, t);
  legacy
    .prepare(
      `INSERT INTO agents (id, room_id, name, role, command, bridge_id, is_secretary, depth, created_at)
       VALUES (?,?,?,?,?,?,?,?,?)`,
    )
    .run('a-secretary', 'r1', '秘书', '首席秘书', 'claude -p', 'b1', 1, 0, t);
  legacy
    .prepare(
      `INSERT INTO agents (id, room_id, name, role, command, bridge_id, is_secretary, depth, created_at)
       VALUES (?,?,?,?,?,?,?,?,?)`,
    )
    .run('a-expert', 'r1', '老专家', '专家', 'claude -p', 'b1', 0, 1, t);
  legacy
    .prepare(
      `INSERT INTO runs (id, room_id, agent_id, agent_name, prompt, status, created_at, started_at)
       VALUES (?,?,?,?,?,?,?,?)`,
    )
    .run('run-legacy', 'r1', 'a-expert', '老专家', '旧任务', 'running', t, t);
  legacy.close();

  const PORT = 8900;
  const BASE = `http://127.0.0.1:${PORT}/api`;
  const server = startServer(dataDir, PORT);
  try {
    check('旧库升级后服务启动', await waitHealth(BASE), server.getOutput().slice(-500));

    const rooms = (await getJson(`${BASE}/rooms`)).data;
    const oldRoom = rooms.find((room) => room.id === 'r1');
    check('旧房间补上 kind = chat', oldRoom?.kind === 'chat');
    check('自动补建总部', rooms.some((room) => room.kind === 'global'));

    const detail = (await getJson(`${BASE}/rooms/r1`)).data;
    const secretary = detail.agents.find((agent) => agent.id === 'a-secretary');
    const expert = detail.agents.find((agent) => agent.id === 'a-expert');
    check('旧秘书迁移为 room_secretary', secretary?.agentRole === 'room_secretary');
    check('普通成员迁移为 expert', expert?.agentRole === 'expert');
    check('scope 字段已填充', secretary?.scope === 'room' && expert?.scope === 'room');

    const legacyRun = detail.runs.find((run) => run.id === 'run-legacy');
    check('旧运行补上 origin = user', legacyRun?.origin === 'user');
    check('旧 running 在启动时被恢复为 failed', legacyRun?.status === 'failed');

    const upgraded = new DatabaseSync(dbPath);
    const runTokenRow = upgraded.prepare("SELECT run_token FROM runs WHERE id = 'run-legacy'").get();
    const bridgeRow = upgraded
      .prepare("SELECT token, token_hash, token_last4 FROM bridges WHERE id = 'b1'")
      .get();
    const cols = upgraded.prepare('PRAGMA table_info(agents)').all().map((row) => row.name);
    const auditTable = upgraded
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'audit_log'")
      .get();
    const migrationTable = upgraded
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'")
      .get();
    const migrationVersion = upgraded
      .prepare('SELECT MAX(version) AS version FROM schema_migrations')
      .get();
    upgraded.close();
    check('旧运行补发 Run 令牌', typeof runTokenRow?.run_token === 'string' && runTokenRow.run_token.length >= 32);
    check(
      '旧 Bridge Token 已哈希迁移',
      typeof bridgeRow?.token_hash === 'string' &&
        bridgeRow.token_hash.length === 64 &&
        String(bridgeRow.token).startsWith('retired:') &&
        bridgeRow.token_last4 === 'oken',
    );
    check('agents 已补充 agent_role/scope', cols.includes('agent_role') && cols.includes('scope'));
    check('已创建 audit_log 表', Boolean(auditTable));
    check(
      '已创建 schema_migrations 并记录版本',
      Boolean(migrationTable) && Number(migrationVersion?.version) >= 1,
    );
  } finally {
    stopServer(server.child);
    await sleep(500);
    try {
      rmSync(dataDir, { recursive: true, force: true });
    } catch {
      // 忽略
    }
  }
}

await testFreshDatabase();
await testLegacyMigration();

console.log(`\n结果：${passed} 通过，${failed} 失败`);
process.exit(failed ? 1 : 0);
