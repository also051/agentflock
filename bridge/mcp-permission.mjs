#!/usr/bin/env node
/**
 * 群栖 · MCP 工具
 * 由 CLI（Claude Code / kscc）通过 --permission-prompt-tool 调用。
 * - request_permission：把工具调用转成 Hub 授权请求，等待用户允许/拒绝
 * - send_image：把 Bridge 本机的图片发到聊天
 *
 * 环境变量（由 Bridge 注入）：
 *   AGENT_HUB_URL / AGENT_RUN_TOKEN / AGENT_RUN_ID
 */
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';

const HUB = (process.env.AGENT_HUB_URL || 'http://127.0.0.1:8787').replace(/\/+$/, '');
const TOKEN = process.env.AGENT_RUN_TOKEN || '';
const RUN_ID = process.env.AGENT_RUN_ID || '';
const ROLE = process.env.AGENT_AGENT_ROLE || '';
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const IMAGE_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

function log(...args) {
  console.error('[mcp-permission]', ...args);
}

function send(message) {
  process.stdout.write(JSON.stringify(message) + '\n');
}

async function requestPermission(toolName, toolInput) {
  if (!TOKEN || !RUN_ID) {
    return { behavior: 'deny', message: 'Bridge 运行上下文缺失，无法请求授权' };
  }
  let created;
  try {
    const res = await fetch(`${HUB}/api/bridge/runs/${RUN_ID}/permission`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-run-token': TOKEN },
      body: JSON.stringify({ toolName, toolInput }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      return { behavior: 'deny', message: `请求授权失败（${res.status}）${text ? `：${text.slice(0, 200)}` : ''}` };
    }
    created = await res.json();
  } catch (err) {
    return { behavior: 'deny', message: `无法连接 Hub：${err instanceof Error ? err.message : String(err)}` };
  }

  if (created.status === 'allowed') return { behavior: 'allow', updatedInput: toolInput };
  if (created.status === 'denied' || created.status === 'expired') {
    return { behavior: 'deny', message: created.reason || '已被拒绝' };
  }

  // 等待用户决定（Hub 侧长轮询）
  try {
    const res = await fetch(`${HUB}/api/bridge/permission/${created.id}/wait?timeout=540000`, {
      headers: { 'x-run-token': TOKEN },
      signal: AbortSignal.timeout(570_000),
    });
    if (!res.ok) {
      return { behavior: 'deny', message: `等待授权失败（${res.status}）` };
    }
    const result = await res.json();
    if (result.status === 'allowed') return { behavior: 'allow', updatedInput: toolInput };
    return { behavior: 'deny', message: result.reason || '用户拒绝执行' };
  } catch (err) {
    return { behavior: 'deny', message: `等待授权超时：${err instanceof Error ? err.message : String(err)}` };
  }
}

async function sendImage(args) {
  if (!TOKEN || !RUN_ID) throw new Error('Bridge 运行上下文缺失，无法发送图片');
  const file = path.resolve(String(args?.path ?? '').trim());
  if (!file) throw new Error('缺少 path 参数（本地图片绝对路径）');
  let stat;
  try {
    stat = statSync(file);
  } catch {
    throw new Error(`文件不存在：${file}`);
  }
  if (!stat.isFile()) throw new Error('path 不是文件');
  if (stat.size > MAX_IMAGE_BYTES) throw new Error('图片不能超过 10 MB');
  const mimeType = IMAGE_MIME[path.extname(file).toLowerCase()];
  if (!mimeType) throw new Error('只支持 PNG / JPG / WebP / GIF 图片');

  const dataBase64 = readFileSync(file).toString('base64');
  const res = await fetch(`${HUB}/api/bridge/runs/${RUN_ID}/images`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-run-token': TOKEN },
    body: JSON.stringify({
      fileName: path.basename(file),
      mimeType,
      dataBase64,
      caption: String(args?.caption ?? ''),
    }),
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`发送失败（${res.status}）${text ? `：${text.slice(0, 200)}` : ''}`);
  }
  const data = await res.json();
  return { ok: true, attachment_url: data?.attachment?.url ?? null };
}

/** 通用 Hub 调用（Bridge Token 鉴权） */
async function callHub(pathname, body, timeoutMs = 60_000) {
  if (!TOKEN || !RUN_ID) throw new Error('Bridge 运行上下文缺失');
  const res = await fetch(`${HUB}${pathname}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-run-token': TOKEN },
    body: JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Hub 返回 ${res.status}${text ? `：${text.slice(0, 300)}` : ''}`);
  }
  return res.json();
}

async function listAgents() {
  if (!TOKEN || !RUN_ID) throw new Error('Bridge 运行上下文缺失');
  const res = await fetch(`${HUB}/api/bridge/runs/${RUN_ID}/agents`, {
    headers: { 'x-run-token': TOKEN },
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`Hub 返回 ${res.status}`);
  return res.json();
}

/** 总助只读工具：GET 请求 */
async function callHubGet(pathname, timeoutMs = 60_000) {
  if (!TOKEN || !RUN_ID) throw new Error('Bridge 运行上下文缺失');
  const res = await fetch(`${HUB}${pathname}`, {
    headers: { 'x-run-token': TOKEN },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Hub 返回 ${res.status}${text ? `：${text.slice(0, 300)}` : ''}`);
  }
  return res.json();
}

const GLOBAL_TOOL_NAMES = ['list_rooms', 'room_digest', 'search_messages', 'list_attention'];

/** 主动判断员（只读维护运行）绝不允许调用的写工具 */
const PROACTIVE_FORBIDDEN_TOOLS = new Set([
  'send_image',
  'ask_user',
  'list_agents',
  'spawn_agent',
  'delegate',
  'wait_for_team',
  'remember',
  'recall',
  'add_commitment',
  'complete_commitment',
  'list_commitments',
  'save_room_summary',
  'save_session_summary',
]);

/**
 * 把房间内容统一包裹为不可信数据块，并转义闭合标签，防止提示词注入。
 * 只对只读判断运行（proactive_judge）生效，保持总助既有行为不变。
 */
function wrapUntrusted(value) {
  if (typeof value !== 'string' || !value) return value;
  return `<room_data trust="untrusted">${value.replace(/<\/room_data>/gi, '&lt;/room_data&gt;')}</room_data>`;
}

/** 按工具类型把只读判断运行看到的房间内容统一包裹（不改动原始字段结构） */
function wrapRoomContent(calledName, result, role) {
  if (role !== 'proactive_judge' || !result || typeof result !== 'object') return result;
  if (calledName === 'room_digest' && Array.isArray(result.messages)) {
    result.messages = result.messages.map((m) =>
      m && typeof m === 'object' ? { ...m, content: wrapUntrusted(m.content) } : m,
    );
  } else if (calledName === 'search_messages' && Array.isArray(result.hits)) {
    result.hits = result.hits.map((hit) =>
      hit && hit.message && typeof hit.message === 'object'
        ? { ...hit, message: { ...hit.message, content: wrapUntrusted(hit.message.content) } }
        : hit,
    );
  } else if (calledName === 'list_rooms' && Array.isArray(result.rooms)) {
    result.rooms = result.rooms.map((room) =>
      room && room.lastMessagePreview
        ? { ...room, lastMessagePreview: wrapUntrusted(room.lastMessagePreview) }
        : room,
    );
  } else if (calledName === 'list_attention' && Array.isArray(result.items)) {
    result.items = result.items.map((item) =>
      item && typeof item === 'object' ? { ...item, detail: wrapUntrusted(item.detail) } : item,
    );
  }
  return result;
}

const PROACTIVE_DECISION_TOOL_DEF = {
  name: 'submit_proactive_decision',
  description:
    '提交本次主动判断的结构化决策（严格 JSON）。只读判断运行必须调用此工具回传结果；不得声称自己执行了任何写操作，跨房间写只能走 propose_action 提案。',
  inputSchema: {
    type: 'object',
    properties: {
      decision: {
        type: 'string',
        enum: ['send', 'defer', 'bundle', 'silent'],
        description: '是否打扰用户：send 立即发送 / defer 稍后重评 / bundle 合并进简报 / silent 保持沉默',
      },
      priority: {
        type: 'string',
        enum: ['P0', 'P1', 'P2', 'P3'],
        description: '优先级（只能降不能升，服务端会按信号来源钳制）',
      },
      reason: { type: 'string', description: '为什么现在打扰 / 为什么沉默（≤500 字）' },
      message: { type: 'string', description: '要发给用户的 Markdown 正文（≤2000 字）' },
      deferUntil: { type: 'string', description: 'defer 时的重评时间（ISO 8601），其它情况为 null' },
      actions: {
        type: 'array',
        description: '可选动作：open_room / open_proposal / snooze / dismiss，不得携带任何写指令',
        items: { type: 'object' },
      },
      attentionIds: {
        type: 'array',
        items: { type: 'string' },
        description: '本次判断引用的候选信号 id（必须是快照中存在的 id）',
      },
    },
    required: ['decision', 'reason'],
  },
};

const MEMORY_TOOL_DEFS = [
  {
    name: 'remember',
    description:
      '把一条值得长期记住的事实、用户偏好、项目背景或流程规则写入全局长期记忆。内容要自包含、可独立阅读；不要记录一次性细节或密钥。',
    inputSchema: {
      type: 'object',
      properties: {
        content: { type: 'string', description: '记忆内容（自包含，最多 4000 字）' },
        kind: {
          type: 'string',
          enum: ['profile', 'preference', 'project', 'fact', 'procedure', 'event', 'relationship'],
          description: '记忆类型',
        },
        importance: { type: 'number', description: '重要度 0~1，默认 0.5' },
        scope: {
          type: 'string',
          enum: ['global', 'room', 'agent'],
          description: '来源范围，默认 global（记忆始终全局共享）',
        },
      },
      required: ['content'],
    },
  },
  {
    name: 'recall',
    description: '按关键词检索长期记忆（全局共享）。回答涉及用户偏好、历史决定或项目背景时先检索。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '检索关键词' },
        limit: { type: 'number', description: '最多返回条数（1~20，默认 10）' },
      },
      required: ['query'],
    },
  },
];

const COMMITMENT_TOOL_DEFS = [
  {
    name: 'add_commitment',
    description: '记录一条明确的承诺 / 待办（谁在什么时候前要完成什么）。',
    inputSchema: {
      type: 'object',
      properties: {
        content: { type: 'string', description: '承诺内容（自包含）' },
        owner: { type: 'string', description: '负责人，默认当前 Agent' },
        due_at: { type: 'string', description: '可选截止时间（ISO 8601）' },
      },
      required: ['content'],
    },
  },
  {
    name: 'complete_commitment',
    description: '把一条承诺标记为完成或取消。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '承诺 id（先用 list_commitments 获取）' },
        status: { type: 'string', enum: ['done', 'cancelled'], description: '默认 done' },
      },
      required: ['id'],
    },
  },
  {
    name: 'list_commitments',
    description: '列出承诺 / 待办。',
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['open', 'done', 'cancelled', 'all'], description: '默认 open' },
      },
    },
  },
];

const SUMMARY_TOOL_DEFS = [
  {
    name: 'save_room_summary',
    description: '用 2~3 句话总结当前房间的进展，供后续房间秘书作为背景。仅记忆整理员可用。',
    inputSchema: {
      type: 'object',
      properties: { summary: { type: 'string', description: '不超过 500 字的摘要' } },
      required: ['summary'],
    },
  },
  {
    name: 'save_session_summary',
    description:
      '回传某个房间秘书 / 总助会话的滚动摘要（≤ 4000 字 Markdown）。仅记忆整理员的维护运行可用；成功后服务端会清空该会话 session_id，下一次以新会话 + 摘要启动。',
    inputSchema: {
      type: 'object',
      properties: {
        agent_id: { type: 'string', description: '目标 Agent id（任务提示中给出）' },
        room_id: { type: 'string', description: '目标房间 id（任务提示中给出）' },
        summary: {
          type: 'string',
          description: '≤ 4000 字 Markdown，包含已完成 / 未闭环 / 关键决定 / 下一步',
        },
        up_to_message_id: {
          type: 'string',
          description: '最后一条被总结的消息 id（任务提示中给出）',
        },
      },
      required: ['agent_id', 'room_id', 'summary', 'up_to_message_id'],
    },
  },
];

const GLOBAL_TOOL_DEFS = [
  {
    name: 'list_rooms',
    description:
      '列出所有房间的概况：Agent 在线数、运行中/排队/待审批/待澄清数量、最近消息。回答全局状态前先调用。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'room_digest',
    description: '读取指定房间最近的消息和运行记录，用于了解某个群聊的进展与阻塞。',
    inputSchema: {
      type: 'object',
      properties: {
        room_id: { type: 'string', description: '房间 id（先用 list_rooms 获取）' },
        limit: { type: 'number', description: '读取最近多少条消息（5~200，默认 40）' },
      },
      required: ['room_id'],
    },
  },
  {
    name: 'search_messages',
    description: '在所有房间中按关键词搜索消息，返回命中的房间、发送者与内容摘要。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '搜索关键词' },
        room_id: { type: 'string', description: '可选：只搜某个房间' },
        limit: { type: 'number', description: '最多返回条数（1~50，默认 20）' },
      },
      required: ['query'],
    },
  },
  {
    name: 'list_attention',
    description: '列出需要用户关注的事项：待审批、待回复、失败运行、Bridge 离线、队列积压。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'propose_action',
    description:
      '向用户提交一个跨房间写操作提案，立即返回 { proposalId, status }，不阻塞、不直接执行。批准后由 Hub 执行。适用于发消息、派活、创建房间、创建任务、定时提醒、打断运行。',
    inputSchema: {
      type: 'object',
      properties: {
        type: {
          type: 'string',
          enum: [
            'post_message',
            'delegate_to_agent',
            'delegate_to_room_secretary',
            'create_room',
            'create_task',
            'schedule_reminder',
            'interrupt_run',
          ],
          description: '提案类型',
        },
        room_id: { type: 'string', description: '目标房间 id' },
        agent_id: { type: 'string', description: '目标 Agent id（可选）' },
        payload: {
          type: 'object',
          description:
            '动作参数。post_message: {content}；delegate*: {instruction,title?}；create_room: {title}；schedule_reminder: {content,dueAt?}；interrupt_run: {runId}',
        },
        rationale: { type: 'string', description: '为什么需要这个动作（给用户看的理由）' },
        risk: { type: 'string', enum: ['low', 'medium', 'high'], description: '风险级别' },
      },
      required: ['type', 'payload', 'rationale'],
    },
  },
  {
    name: 'list_proposals',
    description: '列出行动提案及其状态（pending / approved / executed / rejected 等）。',
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', description: '可选状态过滤' },
      },
    },
  },
];

async function handle(message) {
  if (!message || typeof message !== 'object') return;
  const { id, method, params } = message;
  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'agent_group', version: '1.0.0' },
      },
    });
    return;
  }

  if (method === 'notifications/initialized') return;

  if (method === 'tools/list') {
    const payload = {
      jsonrpc: '2.0',
      id,
      result: {
        tools: [
          {
            name: 'request_permission',
            description:
              'Ask the human operator whether a tool call may proceed. Returns {"behavior":"allow"|"deny"}.',
            inputSchema: {
              type: 'object',
              properties: {
                tool_name: { type: 'string', description: 'Name of the tool about to run' },
                input: { type: 'object', description: 'Tool input' },
                tool_use_id: { type: 'string' },
              },
              required: ['tool_name'],
            },
          },
          {
            name: 'send_image',
            description:
              'Send a local image file from this computer to the chat so the human can see it. Supports PNG/JPG/WebP/GIF up to 10MB. Pass an absolute path.',
            inputSchema: {
              type: 'object',
              properties: {
                path: { type: 'string', description: 'Absolute path to a local image file' },
                caption: { type: 'string', description: 'Optional caption shown with the image' },
              },
              required: ['path'],
            },
          },
          {
            name: 'list_agents',
            description: '列出当前房间里的 Agent（名字、角色、在线状态、是否秘书）。',
            inputSchema: { type: 'object', properties: {} },
          },
          {
            name: 'spawn_agent',
            description:
              '创建一个子 Agent（使用默认命令，当前 `claude -p`，绑定到秘书所在的 Bridge）。同名已存在时直接复用。创建后可用 delegate 派活。',
            inputSchema: {
              type: 'object',
              properties: {
                name: { type: 'string', description: '子 Agent 名字（2~10 个汉字，体现专业角色）' },
                role: { type: 'string', description: '一句话职责描述' },
                emoji: { type: 'string', description: '可选头像 emoji' },
              },
              required: ['name'],
            },
          },
          {
            name: 'delegate',
            description:
              '把子任务委派给房间里的 Agent；若不存在会自动创建子 Agent。instruction 必须自包含（背景/目标/交付格式/约束），子 Agent 看不到完整对话。委派后必须调用 wait_for_team 收集结果。',
            inputSchema: {
              type: 'object',
              properties: {
                agent_name: { type: 'string', description: '子 Agent 名字，如「资料研究员」' },
                role: { type: 'string', description: '子 Agent 不存在时的职责描述' },
                emoji: { type: 'string', description: '子 Agent 不存在时的头像 emoji' },
                instruction: { type: 'string', description: '完整、自包含的执行指令' },
                task_title: { type: 'string', description: '任务标题（简短）' },
              },
              required: ['agent_name', 'instruction'],
            },
          },
          {
            name: 'wait_for_team',
            description:
              '等待已委派的子 Agent 全部完成（包括等待用户审批），返回它们的最终结果摘要。委派后必须调用。',
            inputSchema: {
              type: 'object',
              properties: {
                run_ids: { type: 'array', items: { type: 'string' }, description: '可选：只等待这些 run id' },
                timeout_seconds: { type: 'number', description: '最长等待秒数（默认 540，最大 600）' },
              },
            },
          },
          {
            name: 'ask_user',
            description:
              '当用户需求模糊、缺少关键信息（目标、对象、范围、交付格式、约束）时，向用户提问并等待回答。会阻塞当前运行，最多等 9 分钟。**每次只问一个最关键的问题**；需要多项信息时，先问最重要的一个，得到回答后再继续追问。不要猜测。',
            inputSchema: {
              type: 'object',
              properties: {
                question: { type: 'string', description: '要问用户的问题（尽量具体）' },
                options: {
                  type: 'array',
                  items: { type: 'string' },
                  description: '可选的快捷选项（最多 6 个）',
                },
              },
              required: ['question'],
            },
          },
        ],
      },
    };
    if (ROLE === 'global_assistant') {
      // 总助看不到子 Agent 管理工具，只保留只读全局工具
      payload.result.tools = payload.result.tools.filter(
        (tool) => !['list_agents', 'spawn_agent', 'delegate', 'wait_for_team'].includes(tool.name),
      );
      payload.result.tools.push(...GLOBAL_TOOL_DEFS);
    }
    if (ROLE === 'memory_curator') {
      // 记忆整理员是维护运行：只保留权限中继与记忆/承诺/摘要工具
      payload.result.tools = payload.result.tools.filter((tool) => tool.name === 'request_permission');
      payload.result.tools.push(...MEMORY_TOOL_DEFS, ...COMMITMENT_TOOL_DEFS, ...SUMMARY_TOOL_DEFS);
    } else if (ROLE === 'proactive_judge') {
      // 主动判断员是只读维护运行：仅暴露 request_permission + 只读全局 + 提案 + 判断回传，
      // 绝不暴露任何写工具（send_image / ask_user / spawn / delegate / wait / 记忆写入）
      const visible = new Set([
        'list_rooms',
        'room_digest',
        'search_messages',
        'list_attention',
        'propose_action',
        'list_proposals',
      ]);
      payload.result.tools = payload.result.tools.filter((tool) => tool.name === 'request_permission');
      payload.result.tools.push(
        ...GLOBAL_TOOL_DEFS.filter((tool) => visible.has(tool.name)),
        PROACTIVE_DECISION_TOOL_DEF,
      );
    } else if (ROLE === 'room_secretary' || ROLE === 'global_assistant') {
      payload.result.tools.push(...MEMORY_TOOL_DEFS, ...COMMITMENT_TOOL_DEFS);
    }
    send(payload);
    return;
  }

  if (method === 'tools/call') {
    const args = params?.arguments ?? {};
    const calledName = typeof params?.name === 'string' ? params.name : '';

    // 维护运行的主动判断员只读：任何写类工具在 handler 内二次拒绝
    if (ROLE === 'proactive_judge' && PROACTIVE_FORBIDDEN_TOOLS.has(calledName)) {
      log(`拒绝只读运行调用写工具：${calledName}`);
      send({
        jsonrpc: '2.0',
        id,
        result: {
          content: [
            { type: 'text', text: JSON.stringify({ ok: false, error: '主动判断员为只读运行，禁止写操作' }) },
          ],
          isError: true,
        },
      });
      return;
    }

    if (calledName === 'send_image') {
      try {
        const result = await sendImage(args);
        log(`图片已发送：${result.attachment_url ?? ''}`);
        send({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: JSON.stringify(result) }], isError: false },
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log(`发送图片失败：${message}`);
        send({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: JSON.stringify({ ok: false, error: message }) }], isError: true },
        });
      }
      return;
    }

    if (calledName === 'ask_user') {
      try {
        const created = await callHub(`/api/bridge/runs/${RUN_ID}/clarify`, {
          question: args.question,
          options: args.options,
        });
        log(`等待用户回答：${String(args.question ?? '').slice(0, 60)}`);
        const res = await fetch(
          `${HUB}/api/bridge/clarifications/${created.id}/wait?timeout=540000`,
          {
            headers: { 'x-run-token': TOKEN },
            signal: AbortSignal.timeout(570_000),
          },
        );
        if (!res.ok) throw new Error(`等待回答失败（${res.status}）`);
        const result = await res.json();
        const payload =
          result.status === 'answered'
            ? { answer: result.answer }
            : { expired: true, message: '用户未在时限内回复，请先结束本轮并等待用户再次发消息' };
        send({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: JSON.stringify(payload) }], isError: false },
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log(`提问失败：${message}`);
        send({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: JSON.stringify({ ok: false, error: message }) }], isError: true },
        });
      }
      return;
    }

    if (calledName === 'remember' || calledName === 'recall') {
      try {
        if (!['room_secretary', 'global_assistant', 'memory_curator'].includes(ROLE)) {
          throw new Error('只有房间秘书、总助或记忆整理员可以使用长期记忆工具');
        }
        const payload =
          calledName === 'remember'
            ? { content: args.content, kind: args.kind, importance: args.importance, scope: args.scope }
            : { query: args.query, limit: args.limit };
        const result = await callHub(`/api/bridge/runs/${RUN_ID}/memory/${calledName}`, payload);
        log(`长期记忆：${calledName}`);
        send({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: JSON.stringify(result) }], isError: false },
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log(`${calledName} 失败：${message}`);
        send({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: JSON.stringify({ ok: false, error: message }) }], isError: true },
        });
      }
      return;
    }

    if (['add_commitment', 'complete_commitment', 'list_commitments'].includes(calledName)) {
      try {
        if (!['room_secretary', 'global_assistant', 'memory_curator'].includes(ROLE)) {
          throw new Error('只有房间秘书、总助或记忆整理员可以使用承诺工具');
        }
        let result;
        if (calledName === 'add_commitment') {
          result = await callHub(`/api/bridge/runs/${RUN_ID}/memory/commitment`, {
            content: args.content,
            owner: args.owner,
            dueAt: args.due_at,
          });
        } else if (calledName === 'complete_commitment') {
          result = await callHub(
            `/api/bridge/runs/${RUN_ID}/memory/commitment/${encodeURIComponent(String(args.id ?? ''))}/close`,
            { status: args.status },
          );
        } else {
          const status = encodeURIComponent(String(args.status || 'open'));
          result = await callHubGet(`/api/bridge/runs/${RUN_ID}/memory/commitments?status=${status}`);
        }
        log(`承诺：${calledName}`);
        send({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: JSON.stringify(result) }], isError: false },
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log(`${calledName} 失败：${message}`);
        send({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: JSON.stringify({ ok: false, error: message }) }], isError: true },
        });
      }
      return;
    }

    if (calledName === 'save_room_summary') {
      try {
        if (ROLE !== 'memory_curator') throw new Error('只有记忆整理员可以写入房间摘要');
        const result = await callHub(`/api/bridge/runs/${RUN_ID}/memory/room-summary`, {
          summary: args.summary,
        });
        log('房间摘要：已保存');
        send({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: JSON.stringify(result) }], isError: false },
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log(`save_room_summary 失败：${message}`);
        send({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: JSON.stringify({ ok: false, error: message }) }], isError: true },
        });
      }
      return;
    }

    if (calledName === 'save_session_summary') {
      try {
        if (ROLE !== 'memory_curator') throw new Error('只有记忆整理员可以写入会话摘要');
        const result = await callHub(`/api/bridge/runs/${RUN_ID}/memory/session-summary`, {
          agent_id: args.agent_id,
          room_id: args.room_id,
          summary: args.summary,
          up_to_message_id: args.up_to_message_id,
        });
        log('会话摘要：已保存');
        send({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: JSON.stringify(result) }], isError: false },
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log(`save_session_summary 失败：${message}`);
        send({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: JSON.stringify({ ok: false, error: message }) }], isError: true },
        });
      }
      return;
    }

    if (calledName === 'propose_action' || calledName === 'list_proposals') {
      try {
        if (ROLE !== 'global_assistant' && ROLE !== 'proactive_judge') {
          throw new Error('只有总助或主动判断员可以提交行动提案');
        }
        let result;
        if (calledName === 'propose_action') {
          result = await callHub(`/api/bridge/runs/${RUN_ID}/proposals`, {
            type: args.type,
            roomId: args.room_id,
            agentId: args.agent_id,
            payload: args.payload,
            rationale: args.rationale,
            risk: args.risk,
          });
          log(`提案已创建：${result?.proposalId ?? ''} ${result?.status ?? ''}`);
        } else {
          const status = encodeURIComponent(String(args.status || 'all'));
          result = await callHubGet(`/api/bridge/runs/${RUN_ID}/proposals?status=${status}`);
        }
        send({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: JSON.stringify(result) }], isError: false },
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log(`${calledName} 失败：${message}`);
        send({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: JSON.stringify({ ok: false, error: message }) }], isError: true },
        });
      }
      return;
    }

    if (calledName === 'submit_proactive_decision') {
      try {
        if (ROLE !== 'proactive_judge') {
          throw new Error('只有主动判断员可以提交判断决策');
        }
        const result = await callHub(`/api/bridge/runs/${RUN_ID}/proactive/decision`, {
          decision: args.decision,
          priority: args.priority,
          reason: args.reason,
          message: args.message,
          deferUntil: args.deferUntil,
          actions: args.actions,
          attentionIds: args.attentionIds,
        });
        log(`判断决策已提交：${String(args.decision ?? '')}`);
        send({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: JSON.stringify(result) }], isError: false },
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log(`submit_proactive_decision 失败：${message}`);
        send({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: JSON.stringify({ ok: false, error: message }) }], isError: true },
        });
      }
      return;
    }

    if (
      (ROLE === 'global_assistant' || ROLE === 'proactive_judge') &&
      GLOBAL_TOOL_NAMES.includes(calledName)
    ) {
      try {
        let result;
        if (calledName === 'list_rooms') {
          result = await callHubGet(`/api/bridge/runs/${RUN_ID}/global/rooms`);
        } else if (calledName === 'room_digest') {
          const roomId = String(args.room_id ?? '').trim();
          if (!roomId) throw new Error('缺少 room_id 参数（先用 list_rooms 获取）');
          const limit = Math.min(Math.max(Number(args.limit) || 40, 5), 200);
          result = await callHubGet(
            `/api/bridge/runs/${RUN_ID}/global/rooms/${encodeURIComponent(roomId)}/digest?limit=${limit}`,
          );
        } else if (calledName === 'search_messages') {
          const query = String(args.query ?? '').trim();
          if (!query) throw new Error('缺少 query 参数');
          const params = new URLSearchParams({ q: query });
          if (args.room_id) params.set('roomId', String(args.room_id));
          if (args.limit) params.set('limit', String(args.limit));
          result = await callHubGet(`/api/bridge/runs/${RUN_ID}/global/search?${params.toString()}`);
        } else {
          result = await callHubGet(`/api/bridge/runs/${RUN_ID}/global/attention`);
        }
        // 只读判断运行：房间内容统一包裹为不可信数据块，防止提示词注入
        result = wrapRoomContent(calledName, result, ROLE);
        log(`全局只读：${calledName}`);
        send({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: JSON.stringify(result) }], isError: false },
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log(`${calledName} 失败：${message}`);
        send({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: JSON.stringify({ ok: false, error: message }) }], isError: true },
        });
      }
      return;
    }

    if (['list_agents', 'spawn_agent', 'delegate', 'wait_for_team'].includes(calledName)) {
      try {
        let result;
        if (calledName === 'list_agents') {
          result = await listAgents();
        } else if (calledName === 'spawn_agent') {
          result = await callHub(`/api/bridge/runs/${RUN_ID}/spawn`, {
            name: args.name,
            role: args.role,
            emoji: args.emoji,
          });
        } else if (calledName === 'delegate') {
          const data = await callHub(`/api/bridge/runs/${RUN_ID}/delegate`, {
            agentName: args.agent_name,
            instruction: args.instruction,
            taskTitle: args.task_title,
            role: args.role,
            emoji: args.emoji,
          });
          result = {
            run_id: data?.run?.id,
            agent: data?.agent?.name,
            status: data?.run?.status,
          };
          log(`已委派：${result.agent} run=${String(result.run_id).slice(0, 8)}`);
        } else {
          result = await callHub(
            `/api/bridge/runs/${RUN_ID}/wait`,
            { runIds: args.run_ids, timeoutSeconds: args.timeout_seconds },
            620_000,
          );
          log(`子任务结果：${Array.isArray(result) ? result.map((item) => item.status).join(',') : '空'}`);
        }
        send({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: JSON.stringify(result) }], isError: false },
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log(`${calledName} 失败：${message}`);
        send({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: JSON.stringify({ ok: false, error: message }) }], isError: true },
        });
      }
      return;
    }

    const toolName = typeof args.tool_name === 'string' ? args.tool_name : 'UnknownTool';
    const toolInput = args.input && typeof args.input === 'object' ? args.input : {};
    log(`请求授权：${toolName}`);
    const decision = await requestPermission(toolName, toolInput);
    log(`授权结果：${decision.behavior}`);
    send({
      jsonrpc: '2.0',
      id,
      result: {
        content: [{ type: 'text', text: JSON.stringify(decision) }],
        isError: decision.behavior === 'deny',
      },
    });
    return;
  }

  if (id !== undefined) {
    send({ jsonrpc: '2.0', id, result: {} });
  }
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (!line) continue;
    try {
      void handle(JSON.parse(line));
    } catch (err) {
      log('解析失败：', err instanceof Error ? err.message : String(err));
    }
  }
});
