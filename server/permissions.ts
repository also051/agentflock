import type {
  Agent,
  ApprovalMode,
  CliPreset,
  PermissionLevel,
  RunPermission,
} from '../shared/types.js';

/**
 * 权限预设参数映射。
 * 注意：不同 CLI 版本参数可能不同，UI 中允许手动编辑。
 */
export const PRESET_ARGS: Record<CliPreset, Record<PermissionLevel, string>> = {
  claude: {
    read: '--permission-mode plan',
    workspace: '--permission-mode acceptEdits',
    full: '--dangerously-skip-permissions',
  },
  codex: {
    read: '--sandbox read-only',
    workspace: '--sandbox workspace-write',
    full: '--dangerously-bypass-approvals-and-sandbox',
  },
  kscc: {
    read: '--permission-mode plan',
    workspace: '--permission-mode acceptEdits',
    full: '--permission-mode bypassPermissions',
  },
  custom: {
    read: '',
    workspace: '',
    full: '',
  },
};

export const PRESET_LABEL: Record<CliPreset, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  kscc: 'kscc',
  custom: '自定义',
};

/**
 * 自动创建 Agent（房间秘书 / 子 Agent / 总助 / 记忆整理员 / 主动判断员）时使用的
 * 默认执行命令与 CLI 预设。换 CLI 只改这两行，不要在各处硬编码命令字串。
 */
export const DEFAULT_AGENT_COMMAND = 'claude -p';
export const DEFAULT_AGENT_PRESET: CliPreset = 'claude';

export const LEVEL_LABEL: Record<PermissionLevel, string> = {
  read: '只读',
  workspace: '可改工作区',
  full: '完全信任',
};

export const APPROVAL_LABEL: Record<ApprovalMode, string> = {
  never: '从不审批',
  risky: '高风险审批',
  always: '每次审批',
};

/** 高风险关键词：命中后按「高风险审批」策略拦截 */
const RISKY_PATTERNS: Array<{ label: string; pattern: RegExp }> = [
  { label: '删除/清空', pattern: /删除|清空|清掉|干掉了|格式化|rm\s+-rf|rmdir|rd\s+\/s|del\s+\/[sf]/i },
  { label: '数据库破坏', pattern: /drop\s+table|truncate\s+table|delete\s+from|清库|删库/i },
  { label: '发布/部署', pattern: /发布|部署|上线|deploy|release|npm\s+publish|生产环境|production|prod\b/i },
  { label: '强制推送', pattern: /git\s+push|force\s*push|push\s+--force|reset\s+--hard/i },
  { label: '系统级操作', pattern: /sudo|chmod|chown|shutdown|reboot|taskkill|kill\s+-9|reg\s+delete|注册表/i },
  { label: '凭证/密钥', pattern: /api[_-]?key|token|secret|密码|凭证|\.env\b/i },
  { label: '外发数据', pattern: /上传|发到|提交到|curl\s+.*-d|wget|scp\s|rsync/i },
  { label: '屏幕/剪贴板', pattern: /截屏|截图|录屏|屏幕|剪贴板|screenshot|CopyFromScreen|clipboard|摄像头|麦克风|录音|audiorecord/i },
  { label: '输入监控', pattern: /键盘记录|keylog|GetAsyncKeyState|hook\s+keyboard/i },
];

/** 只读工具：只读权限下允许自动通过 */
const READ_ONLY_TOOLS = new Set([
  'Read',
  'Grep',
  'Glob',
  'LS',
  'TodoWrite',
  'Task',
  'TaskCreate',
  'TaskGet',
  'TaskList',
  'TaskOutput',
  'TaskStop',
  'TaskUpdate',
  'WebFetch',
  'WebSearch',
  'Skill',
  'ReportFindings',
  'ReadMcpResourceTool',
  'ListMcpResourcesTool',
  'ReadMcpResourceDirTool',
  'NotebookRead',
  'WaitForMcpServers',
]);

export function isReadOnlyTool(toolName: string): boolean {
  return READ_ONLY_TOOLS.has(toolName) || /^mcp__.*(read|list|get|search|fetch|query)/i.test(toolName);
}

/** 支持 --permission-prompt-tool 的 CLI 预设 */
export function supportsPermissionRelay(preset: CliPreset): boolean {
  return preset === 'claude' || preset === 'kscc';
}

/** 支持 --resume <sessionId> 的 CLI 预设 */
export function supportsResume(preset: CliPreset): boolean {
  return preset === 'claude' || preset === 'kscc';
}

const SESSION_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** kscc / Claude Code 只接受合法 UUID，其他格式会直接报错 */
export function isSessionUuid(value: string | null | undefined): value is string {
  return Boolean(value && SESSION_UUID_RE.test(value));
}

/** 工具级中继时的 --permission-mode 映射 */
export function relayPermissionMode(level: PermissionLevel): string {
  switch (level) {
    case 'read':
      return 'plan';
    case 'full':
      return 'bypassPermissions';
    default:
      // Claude Code 2.1.x 的 --permission-mode 合法值里没有 default，
      // 最接近「逐次询问」语义的是 manual；实际是否弹卡片由 Hub 的
      // requestToolPermission 策略决定（approvalMode / 风险关键词）。
      return 'manual';
  }
}

/** 从工具输入中提取便于展示的摘要 */
export function summarizeToolInput(toolName: string, input: Record<string, unknown> | null | undefined): string {
  if (!input) return '';
  const record = input as Record<string, unknown>;
  if (/ask_user|AskUserQuestion/i.test(toolName) && typeof record.question === 'string') {
    return record.question.replace(/\\n/g, ' ').slice(0, 140);
  }
  if (/delegate/i.test(toolName) && typeof record.agent_name === 'string') {
    return `委派 ${record.agent_name}：${String(record.instruction ?? '').replace(/\\n/g, ' ').slice(0, 100)}`;
  }
  if (typeof record.command === 'string') return record.command.slice(0, 300);
  if (typeof record.file_path === 'string') return record.file_path;
  if (typeof record.path === 'string') return record.path;
  if (typeof record.url === 'string') return record.url;
  const json = JSON.stringify(record);
  return json.length > 300 ? `${json.slice(0, 300)}…` : json;
}


export function detectRiskyReasons(prompt: string): string[] {
  const reasons: string[] = [];
  for (const item of RISKY_PATTERNS) {
    if (item.pattern.test(prompt)) reasons.push(item.label);
  }
  return reasons;
}

export function needsApproval(agent: Pick<Agent, 'approvalMode'>, prompt: string): {
  required: boolean;
  reasons: string[];
} {
  const reasons = detectRiskyReasons(prompt);
  if (agent.approvalMode === 'always') {
    return { required: true, reasons: reasons.length ? reasons : ['每次执行均需审批'] };
  }
  if (agent.approvalMode === 'risky' && reasons.length) {
    return { required: true, reasons };
  }
  return { required: false, reasons: [] };
}

/** 把权限参数合并进命令模板（prompt 占位符之前插入，避免参数被当成 prompt） */
export function buildEffectiveCommand(template: string, permissionArgs: string): string {
  const base = template.trim();
  const args = permissionArgs.trim();
  if (!args) return base;
  if (base.includes('{{prompt}}')) {
    return base.replace('{{prompt}}', `${args} {{prompt}}`);
  }
  return `${base} ${args}`;
}

export function buildPermissionSnapshot(
  agent: Agent,
  prompt: string,
  riskyReasons: string[],
): RunPermission {
  const args = (agent.permissionArgs ?? '').trim() || PRESET_ARGS[agent.cliPreset]?.[agent.permissionLevel] || '';
  return {
    cliPreset: agent.cliPreset,
    level: agent.permissionLevel,
    approvalMode: agent.approvalMode,
    args,
    effectiveCommand: buildEffectiveCommand(agent.command, args),
    maxRuntimeMinutes: agent.maxRuntimeMinutes,
    maxOutputKb: agent.maxOutputKb,
    riskyReasons,
    approvedBy: null,
    approvedAt: null,
    deniedReason: null,
  };
}
