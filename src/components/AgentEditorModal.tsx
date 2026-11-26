import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { AlertCircle, AlertTriangle, Loader2, ShieldCheck, Sparkles, X } from 'lucide-react';
import type {
  Agent,
  AgentInput,
  ApprovalMode,
  CliPreset,
  PermissionLevel,
} from '@shared/types';
import { api } from '../api';
import { useStore } from '../store';

interface AgentEditorModalProps {
  open: boolean;
  onClose: () => void;
  roomId: string;
  agent?: Agent;
}

interface CommandPreset {
  label: string;
  command: string;
  /** 点击快捷按钮时同步切换到的 CLI 预设 */
  preset: CliPreset;
}

const PRESETS: CommandPreset[] = [
  { label: 'Claude Code', command: 'claude -p', preset: 'claude' },
  { label: 'Codex', command: 'codex exec -', preset: 'codex' },
  { label: 'DeepSeek Harness', command: 'dsh headless {{prompt}}', preset: 'dsh' },
];

/** 与 server/permissions.ts 的 PRESET_ARGS 保持一致（前端不能直接引用服务端模块） */
const PRESET_ARGS: Record<CliPreset, Record<PermissionLevel, string>> = {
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
  dsh: {
    read: '',
    workspace: '',
    full: '',
  },
  custom: {
    read: '',
    workspace: '',
    full: '',
  },
};

const CLI_PRESET_OPTIONS: Array<{ value: CliPreset; label: string }> = [
  { value: 'claude', label: 'Claude Code' },
  { value: 'codex', label: 'Codex' },
  { value: 'dsh', label: 'DeepSeek Harness' },
  { value: 'custom', label: '自定义' },
];

interface LevelOption {
  value: PermissionLevel;
  label: string;
  desc: string;
  /** full 使用 rose 强调 */
  accent: 'indigo' | 'rose';
}

const LEVEL_OPTIONS: LevelOption[] = [
  { value: 'read', label: '只读', desc: '只能读取与规划，不修改文件', accent: 'indigo' },
  { value: 'workspace', label: '可改工作区', desc: '允许编辑当前工作目录的文件', accent: 'indigo' },
  { value: 'full', label: '完全信任', desc: '不限制，自动注入跳过确认参数（高风险）', accent: 'rose' },
];

const APPROVAL_OPTIONS: Array<{ value: ApprovalMode; label: string }> = [
  { value: 'never', label: '从不审批' },
  { value: 'risky', label: '高风险审批' },
  { value: 'always', label: '每次审批' },
];

/** 中继模式下 --permission-mode 的取值（只读 / 可改工作区 / 完全信任） */
const RELAY_PERMISSION_MODE: Record<PermissionLevel, string> = {
  read: 'plan',
  workspace: 'manual',
  full: 'bypassPermissions',
};

/** 中继模式实际注入的前置参数（--permission-mode 由权限等级决定） */
const RELAY_ARGS =
  '--input-format stream-json --output-format stream-json --verbose --mcp-config <临时文件> --permission-prompt-tool mcp__agent_group__request_permission';

/** 仅 Claude Code 支持 --permission-prompt-tool 中继 */
function presetSupportsRelay(preset: CliPreset): boolean {
  return preset === 'claude';
}

const DEFAULT_EMOJI = '🤖';
const DEFAULT_RUNTIME_MINUTES = 30;
const DEFAULT_OUTPUT_KB = 512;

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : '保存失败，请稍后重试';
}

function clampInt(value: string, min: number, max: number, fallback: number): number {
  if (!value.trim()) return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.round(parsed)));
}

function levelCardClass(option: LevelOption, selected: boolean): string {
  if (selected) {
    return option.accent === 'rose'
      ? 'border-rose-400 bg-rose-50 text-rose-700 ring-1 ring-rose-200'
      : 'border-indigo-400 bg-indigo-50 text-indigo-700 ring-1 ring-indigo-200';
  }
  return 'border-slate-200 bg-white text-slate-600 hover:border-slate-300 hover:bg-slate-50';
}

function levelDotClass(option: LevelOption, selected: boolean): string {
  if (!selected) return 'bg-slate-200';
  return option.accent === 'rose' ? 'bg-rose-500' : 'bg-indigo-500';
}

function levelDescClass(option: LevelOption, selected: boolean): string {
  if (!selected) return 'text-slate-400';
  return option.accent === 'rose' ? 'text-rose-600/80' : 'text-indigo-600/80';
}

export function AgentEditorModal({ open, onClose, roomId, agent }: AgentEditorModalProps) {
  const bridges = useStore((s) => s.bridges);
  const refreshRoom = useStore((s) => s.refreshRoom);
  const showToast = useStore((s) => s.showToast);

  const [name, setName] = useState('');
  const [emoji, setEmoji] = useState(DEFAULT_EMOJI);
  const [role, setRole] = useState('');
  const [command, setCommand] = useState('');
  const [cwd, setCwd] = useState('');
  const [bridgeId, setBridgeId] = useState('');

  // ---- 权限与审批 ----
  const [cliPreset, setCliPreset] = useState<CliPreset>('custom');
  const [permissionLevel, setPermissionLevel] = useState<PermissionLevel>('workspace');
  const [approvalMode, setApprovalMode] = useState<ApprovalMode>('risky');
  const [permissionArgs, setPermissionArgs] = useState('');
  const [permissionRelay, setPermissionRelay] = useState(false);
  /** 用户是否手动改过中继开关：未改过时预设切换自动跟随 */
  const [relayTouched, setRelayTouched] = useState(false);
  const [maxRuntimeMinutes, setMaxRuntimeMinutes] = useState(String(DEFAULT_RUNTIME_MINUTES));
  const [maxOutputKb, setMaxOutputKb] = useState(String(DEFAULT_OUTPUT_KB));

  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const agentId = agent?.id ?? null;
  const editing = Boolean(agent);

  // 打开时同步表单（只依赖 id，避免状态推送重置正在编辑的内容）
  useEffect(() => {
    if (!open) return;
    setName(agent?.name ?? '');
    setEmoji(agent?.emoji ?? DEFAULT_EMOJI);
    setRole(agent?.role ?? '');
    setCommand(agent?.command ?? PRESETS[0].command);
    setCwd(agent?.cwd ?? '');
    setBridgeId(agent?.bridgeId ?? bridges[0]?.id ?? '');
    // 新建 Agent 默认 Claude Code（本项目的默认命令）；编辑时沿用已有值
    setCliPreset(agent?.cliPreset ?? 'claude');
    setPermissionLevel(agent?.permissionLevel ?? 'workspace');
    setApprovalMode(agent?.approvalMode ?? 'risky');
    setPermissionArgs(agent?.permissionArgs ?? PRESET_ARGS.claude.workspace);
    // 新建默认开启中继（Claude Code 支持）；编辑时沿用已有值
    setPermissionRelay(agent?.permissionRelay ?? true);
    setRelayTouched(false);
    setMaxRuntimeMinutes(String(agent?.maxRuntimeMinutes ?? DEFAULT_RUNTIME_MINUTES));
    setMaxOutputKb(String(agent?.maxOutputKb ?? DEFAULT_OUTPUT_KB));
    setSaving(false);
    setError(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, agentId]);

  // Esc 关闭
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  /** 切换预设：总是按 preset + 当前等级重算权限参数（允许随后手动编辑） */
  const handlePresetChange = (preset: CliPreset): void => {
    setCliPreset(preset);
    setPermissionArgs(PRESET_ARGS[preset][permissionLevel]);
    // 用户未手动改过中继开关时，跟随预设默认值
    if (!relayTouched) setPermissionRelay(presetSupportsRelay(preset));
  };

  /** 切换权限等级：总是按当前预设 + 等级重算权限参数 */
  const handleLevelChange = (level: PermissionLevel): void => {
    setPermissionLevel(level);
    setPermissionArgs(PRESET_ARGS[cliPreset][level]);
  };

  /** 手动切换中继：之后不再跟随预设 */
  const handleRelayToggle = (checked: boolean): void => {
    setRelayTouched(true);
    setPermissionRelay(checked);
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (saving) return;

    const trimmedName = name.trim();
    const trimmedCommand = command.trim();
    if (!trimmedName) {
      setError('请填写 Agent 名字');
      return;
    }
    if (!trimmedCommand) {
      setError('请填写执行命令');
      return;
    }
    if (!roomId) {
      setError('当前没有选中的群聊');
      return;
    }

    const input: AgentInput = {
      name: trimmedName,
      emoji: emoji.trim() || DEFAULT_EMOJI,
      role: role.trim(),
      command: trimmedCommand,
      cwd: cwd.trim(),
      bridgeId: bridgeId || null,
      cliPreset,
      permissionLevel,
      approvalMode,
      permissionArgs: permissionArgs.trim(),
      permissionRelay,
      maxRuntimeMinutes: clampInt(maxRuntimeMinutes, 1, 120, DEFAULT_RUNTIME_MINUTES),
      maxOutputKb: clampInt(maxOutputKb, 1, 10240, DEFAULT_OUTPUT_KB),
    };

    setSaving(true);
    setError(null);
    try {
      if (agent) {
        await api.updateAgent(agent.id, input);
      } else {
        await api.createAgent(roomId, input);
      }
      await refreshRoom();
      showToast(agent ? `已保存「${trimmedName}」` : `已添加「${trimmedName}」`);
      onClose();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSaving(false);
    }
  };

  return createPortal(
    <div
      className="animate-fade-in fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4 backdrop-blur-sm"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <form
        onSubmit={(event) => void handleSubmit(event)}
        className="animate-slide-up flex max-h-[calc(100dvh-2rem)] w-full max-w-lg flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white pb-[env(safe-area-inset-bottom)] shadow-2xl sm:max-h-[86vh]"
      >
        {/* 头部 */}
        <div className="flex shrink-0 items-start gap-3 border-b border-slate-100 px-5 py-4">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-gradient-to-br from-indigo-500 to-violet-500 text-white shadow-sm">
            <Sparkles className="h-5 w-5" />
          </div>
          <div className="min-w-0 flex-1">
            <h3 className="text-[15px] font-semibold text-slate-800">
              {editing ? '编辑 Agent' : '添加 Agent'}
            </h3>
            <p className="mt-0.5 text-[11px] text-slate-400">
              命令会在 Bridge 所在的电脑上执行
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            title="关闭"
            className="rounded-lg p-1.5 text-slate-400 transition hover:bg-slate-100 hover:text-slate-600"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* 表单 */}
        <div className="scrollbar-thin min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
          {agent?.isSecretary && (
            <div className="flex items-start gap-2 rounded-xl border border-indigo-200 bg-indigo-50 px-3 py-2 text-[11px] leading-relaxed text-indigo-700">
              <Sparkles className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>
                这是本房间的 AI 秘书（自动创建）。可修改命令/人设/权限；删除后重启 Hub 会自动重建。
              </span>
            </div>
          )}
          <div className="grid grid-cols-[1fr_88px] gap-3">
            <label className="block">
              <span className="mb-1 block text-xs font-medium text-slate-600">
                名字<span className="ml-0.5 text-rose-500">*</span>
              </span>
              <input
                value={name}
                onChange={(event) => setName(event.target.value)}
                maxLength={20}
                placeholder="例如：Claude"
                className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-sm text-slate-800 outline-none transition placeholder:text-slate-400 focus:border-indigo-300 focus:bg-white focus:ring-2 focus:ring-indigo-100"
              />
            </label>
            <label className="block">
              <span className="mb-1 block text-xs font-medium text-slate-600">头像</span>
              <input
                value={emoji}
                onChange={(event) => setEmoji(event.target.value)}
                maxLength={8}
                placeholder={DEFAULT_EMOJI}
                className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-center text-lg outline-none transition focus:border-indigo-300 focus:bg-white focus:ring-2 focus:ring-indigo-100"
              />
            </label>
          </div>

          <label className="block">
            <span className="mb-1 block text-xs font-medium text-slate-600">角色</span>
            <input
              value={role}
              onChange={(event) => setRole(event.target.value)}
              maxLength={60}
              placeholder="例如：代码 / 调研 / 写作"
              className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-sm text-slate-800 outline-none transition placeholder:text-slate-400 focus:border-indigo-300 focus:bg-white focus:ring-2 focus:ring-indigo-100"
            />
          </label>

          <div>
            <span className="mb-1 block text-xs font-medium text-slate-600">
              执行命令<span className="ml-0.5 text-rose-500">*</span>
            </span>
            <textarea
              value={command}
              onChange={(event) => setCommand(event.target.value)}
              maxLength={500}
              rows={3}
              spellCheck={false}
              placeholder="例如：claude -p"
              className="scrollbar-thin w-full resize-none rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 font-mono text-[13px] leading-relaxed text-slate-800 outline-none transition placeholder:font-sans placeholder:text-slate-400 focus:border-indigo-300 focus:bg-white focus:ring-2 focus:ring-indigo-100"
            />
            <div className="mt-1.5 flex flex-wrap gap-1.5">
              {PRESETS.map((preset) => (
                <button
                  key={preset.label}
                  type="button"
                  onClick={() => {
                    setCommand(preset.command);
                    handlePresetChange(preset.preset);
                  }}
                  title={preset.command}
                  className="rounded-lg border border-slate-200 bg-white px-2 py-1 text-[11px] text-slate-500 transition hover:border-indigo-300 hover:bg-indigo-50 hover:text-indigo-600"
                >
                  {preset.label}
                </button>
              ))}
            </div>
            <p className="mt-2 text-[11px] leading-relaxed text-slate-400">
              命令不含 <code className="rounded bg-slate-100 px-1 font-mono text-[10px]">{'{{prompt}}'}</code>{' '}
              时，指令通过 stdin 传入（推荐）；包含时作为参数替换。命令在 Bridge
              所在电脑执行。
            </p>
          </div>

          <label className="block">
            <span className="mb-1 block text-xs font-medium text-slate-600">执行目录（可选）</span>
            <input
              value={cwd}
              onChange={(event) => setCwd(event.target.value)}
              maxLength={300}
              spellCheck={false}
              placeholder="留空为 Bridge 当前目录"
              className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 font-mono text-[12px] text-slate-800 outline-none transition placeholder:font-sans placeholder:text-slate-400 focus:border-indigo-300 focus:bg-white focus:ring-2 focus:ring-indigo-100"
            />
          </label>

          <label className="block">
            <span className="mb-1 block text-xs font-medium text-slate-600">Bridge</span>
            <select
              value={bridgeId}
              onChange={(event) => setBridgeId(event.target.value)}
              className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-sm text-slate-800 outline-none transition focus:border-indigo-300 focus:bg-white focus:ring-2 focus:ring-indigo-100"
            >
              <option value="">未绑定（自动使用默认 Bridge）</option>
              {bridges.map((bridge) => (
                <option key={bridge.id} value={bridge.id}>
                  {bridge.name}
                  {bridge.online ? ' · 在线' : ' · 离线'}
                </option>
              ))}
            </select>
          </label>

          {/* ---------- 权限与审批 ---------- */}
          <section className="space-y-3 rounded-2xl border border-slate-200 bg-slate-50/70 p-3.5">
            <div className="flex items-center gap-1.5">
              <ShieldCheck className="h-3.5 w-3.5 text-indigo-500" />
              <h4 className="text-xs font-semibold text-slate-700">权限与审批</h4>
              <span className="ml-auto text-[10px] text-slate-400">随命令一起注入 CLI</span>
            </div>

            {/* CLI 预设 */}
            <label className="block">
              <span className="mb-1 block text-xs font-medium text-slate-600">CLI 预设</span>
              <select
                value={cliPreset}
                onChange={(event) => handlePresetChange(event.target.value as CliPreset)}
                className="w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm text-slate-800 outline-none transition focus:border-indigo-300 focus:bg-white focus:ring-2 focus:ring-indigo-100"
              >
                {CLI_PRESET_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </label>

            {/* 权限等级 */}
            <div>
              <span className="mb-1 block text-xs font-medium text-slate-600">权限等级</span>
              <div role="radiogroup" aria-label="权限等级" className="grid grid-cols-1 gap-1.5 sm:grid-cols-3">
                {LEVEL_OPTIONS.map((option) => {
                  const selected = permissionLevel === option.value;
                  return (
                    <button
                      key={option.value}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      onClick={() => handleLevelChange(option.value)}
                      className={`flex items-start gap-1.5 rounded-xl border p-2 text-left transition ${levelCardClass(
                        option,
                        selected,
                      )}`}
                    >
                      <span
                        className={`mt-1 h-2 w-2 shrink-0 rounded-full transition ${levelDotClass(option, selected)}`}
                      />
                      <span className="min-w-0">
                        <span className="block text-[12px] font-semibold leading-tight">{option.label}</span>
                        <span className={`mt-1 block text-[10px] leading-snug ${levelDescClass(option, selected)}`}>
                          {option.desc}
                        </span>
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* 审批策略 */}
            <div>
              <label className="block">
                <span className="mb-1 block text-xs font-medium text-slate-600">审批策略</span>
                <select
                  value={approvalMode}
                  onChange={(event) => setApprovalMode(event.target.value as ApprovalMode)}
                  className="w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm text-slate-800 outline-none transition focus:border-indigo-300 focus:bg-white focus:ring-2 focus:ring-indigo-100"
                >
                  {APPROVAL_OPTIONS.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </label>
              <p className="mt-1 text-[11px] leading-relaxed text-slate-400">
                命中风险关键词时先暂停，等待你在房间内批准。
              </p>
            </div>

            {/* 工具级权限中继 */}
            <div>
              <label
                className={`flex cursor-pointer items-start gap-2 rounded-xl border p-2.5 transition ${
                  permissionRelay
                    ? 'border-indigo-400 bg-indigo-50 ring-1 ring-indigo-200'
                    : 'border-slate-200 bg-white hover:border-slate-300 hover:bg-slate-50'
                }`}
              >
                <input
                  type="checkbox"
                  checked={permissionRelay}
                  onChange={(event) => handleRelayToggle(event.target.checked)}
                  className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-indigo-500"
                />
                <span className="min-w-0">
                  <span
                    className={`block text-[12px] font-semibold leading-tight ${
                      permissionRelay ? 'text-indigo-700' : 'text-slate-700'
                    }`}
                  >
                    工具级权限中继
                  </span>
                  <span className="mt-1 block text-[10px] leading-snug text-slate-400">
                    开启后，CLI 的每次危险工具调用（Write / Bash
                    等）都会先推送到聊天，由你允许或拒绝；需要 CLI 支持
                    --permission-prompt-tool（目前仅 Claude Code）。
                  </span>
                </span>
              </label>

              {permissionRelay ? (
                <div className="mt-1.5 space-y-1 rounded-xl border border-indigo-100 bg-white px-2.5 py-2">
                  <p className="break-all font-mono text-[10px] leading-relaxed text-slate-500">
                    {RELAY_ARGS} --permission-mode{' '}
                    {'<plan|manual|bypassPermissions>'}
                  </p>
                  <p className="text-[10px] leading-relaxed text-indigo-500/80">
                    权限等级映射：只读→plan、可改工作区→manual、完全信任→bypassPermissions（当前{' '}
                    {RELAY_PERMISSION_MODE[permissionLevel]}）
                  </p>
                </div>
              ) : (
                <p className="mt-1 text-[11px] leading-relaxed text-slate-400">
                  仅按提示词做执行前审批，无法拦截 CLI 内部的工具调用。
                </p>
              )}

              {permissionRelay && !presetSupportsRelay(cliPreset) && (
                <div className="mt-1.5 flex items-start gap-1.5 rounded-xl border border-amber-200 bg-amber-50 px-2.5 py-2 text-[10px] leading-relaxed text-amber-700">
                  <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
                  <span>该预设暂不支持中继，将使用预运行审批；仍可强制开启（后果自负）。</span>
                </div>
              )}
            </div>

            {/* 权限参数 */}
            <div>
              <span className="mb-1 block text-xs font-medium text-slate-600">权限参数</span>
              <textarea
                value={permissionArgs}
                onChange={(event) => setPermissionArgs(event.target.value)}
                maxLength={300}
                rows={2}
                spellCheck={false}
                placeholder="留空表示不注入权限参数"
                className="scrollbar-thin w-full resize-none rounded-xl border border-slate-200 bg-white px-3 py-2 font-mono text-[12px] leading-relaxed text-slate-800 outline-none transition placeholder:font-sans placeholder:text-slate-400 focus:border-indigo-300 focus:ring-2 focus:ring-indigo-100"
              />
              <p className="mt-1 text-[11px] leading-relaxed text-slate-400">
                不同 CLI 版本参数可能不同，请按 --help 调整；留空表示不注入。
              </p>
            </div>

            {/* 高级限制 */}
            <div className="grid grid-cols-2 gap-3">
              <label className="block">
                <span className="mb-1 block text-xs font-medium text-slate-600">单次超时（分钟）</span>
                <input
                  type="number"
                  min={1}
                  max={120}
                  step={1}
                  value={maxRuntimeMinutes}
                  onChange={(event) => setMaxRuntimeMinutes(event.target.value)}
                  className="w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm text-slate-800 outline-none transition focus:border-indigo-300 focus:ring-2 focus:ring-indigo-100"
                />
              </label>
              <label className="block">
                <span className="mb-1 block text-xs font-medium text-slate-600">输出上限（KB）</span>
                <input
                  type="number"
                  min={1}
                  max={10240}
                  step={1}
                  value={maxOutputKb}
                  onChange={(event) => setMaxOutputKb(event.target.value)}
                  className="w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm text-slate-800 outline-none transition focus:border-indigo-300 focus:ring-2 focus:ring-indigo-100"
                />
              </label>
            </div>

            {/* 完全信任警告 */}
            {permissionLevel === 'full' && (
              <div className="flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-[11px] leading-relaxed text-rose-700">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span>
                  完全信任会跳过 CLI 自身确认，仅在隔离目录使用；Hub 仍会执行风险审批、超时与输出上限。
                </span>
              </div>
            )}
          </section>

          {error && (
            <div className="flex items-start gap-2 rounded-xl border border-rose-100 bg-rose-50 px-3 py-2 text-xs leading-relaxed text-rose-600">
              <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>{error}</span>
            </div>
          )}
        </div>

        {/* 底部 */}
        <div className="flex shrink-0 items-center justify-end gap-2 border-t border-slate-100 bg-slate-50/60 px-5 py-3">
          <button
            type="button"
            onClick={onClose}
            disabled={saving}
            className="rounded-xl px-4 py-2 text-sm font-medium text-slate-500 transition hover:bg-slate-100 hover:text-slate-700 disabled:cursor-not-allowed disabled:opacity-50"
          >
            取消
          </button>
          <button
            type="submit"
            disabled={saving}
            className="flex items-center gap-1.5 rounded-xl bg-gradient-to-r from-indigo-500 to-violet-500 px-4 py-2 text-sm font-medium text-white shadow-sm transition hover:brightness-110 active:scale-95 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {saving && <Loader2 className="h-4 w-4 animate-spin" />}
            {editing ? '保存' : '添加'}
          </button>
        </div>
      </form>
    </div>,
    document.body,
  );
}
