import {
  BUILT_IN_PROFILE_IDS,
  CUSTOM_CLI_TEMPLATES,
  isBuiltInProfileId,
  type AdapterKind,
  type AgentProfile,
  type CustomCliConfig,
  type ModelOption,
  type PermissionMode,
} from '@agent-manager/shared';
import {
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  SlidersHorizontal,
  Trash2,
  X,
} from 'lucide-react';
import { useState } from 'react';
import { api, type AgentTestResult } from '../api';
import type { ConfirmRequest } from './ConfirmDialog';
import { ModelPicker } from './ModelPicker';

interface AgentsViewProps {
  profiles: AgentProfile[];
  onRefresh: () => void;
  onRequestConfirm?: (req: ConfirmRequest) => void;
  onClose?: () => void;
}

const CLONEABLE_ENGINES: Array<{ adapter: AdapterKind; label: string; defaultPath: string }> = [
  { adapter: 'claude-code', label: 'Claude Code', defaultPath: 'claude' },
  { adapter: 'opencode', label: 'OpenCode', defaultPath: 'opencode' },
  { adapter: 'zcode', label: 'ZCode', defaultPath: 'zcode' },
  { adapter: 'antigravity-cli', label: 'Antigravity CLI', defaultPath: 'agy' },
];

const PERMISSION_MODE_OPTIONS: Array<{ value: PermissionMode; label: string }> = [
  { value: 'accept-edits', label: '允许改文件，执行命令询问' },
  { value: 'auto-approve', label: '全自动最高权限（跳过全部确认）' },
  { value: 'plan', label: '仅规划（只读）' },
  { value: 'guarded', label: '严格只读（禁止未授权动作）' },
];

const DEFAULT_CUSTOM_CFG: CustomCliConfig = {
  promptMode: 'stdin',
  argsTemplate: '',
  modelArgsTemplate: '--model {{model}}',
  outputMode: 'plain-text',
  versionArgs: '--version',
};

interface EditorFormState {
  editingId: string | null;
  mode: 'generic' | 'clone';
  name: string;
  adapter: AdapterKind;
  executablePath: string;
  defaultModel: string;
  defaultPermissionMode: PermissionMode;
  modelsCsv: string;
  envText: string;
  customCli: CustomCliConfig;
}

function formatEnvText(env?: Record<string, string>): string {
  if (!env) return '';
  return Object.entries(env)
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');
}

function parseEnvText(text: string): Record<string, string> | undefined {
  const result: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    const val = line.slice(eqIdx + 1).trim();
    if (key) result[key] = val;
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

function parseModelsCsv(csv: string): ModelOption[] {
  const seen = new Set<string>();
  const out: ModelOption[] = [];
  for (const part of csv.split(',')) {
    const id = part.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, label: id });
  }
  return out;
}

function makeCreateForm(): EditorFormState {
  const tpl = CUSTOM_CLI_TEMPLATES[0];
  return {
    editingId: null,
    mode: 'generic',
    name: tpl.name,
    adapter: 'generic-cli',
    executablePath: tpl.executablePath,
    defaultModel: tpl.defaultModel ?? '',
    defaultPermissionMode: 'accept-edits',
    modelsCsv: tpl.availableModels.map((m) => m.id).join(', '),
    envText: '',
    customCli: { ...tpl.customCli },
  };
}

function makeEditForm(profile: AgentProfile): EditorFormState {
  return {
    editingId: profile.id,
    mode: profile.adapter === 'generic-cli' ? 'generic' : 'clone',
    name: profile.name,
    adapter: profile.adapter,
    executablePath: profile.executablePath,
    defaultModel: profile.defaultModel ?? '',
    defaultPermissionMode: profile.defaultPermissionMode,
    modelsCsv: (profile.availableModels ?? []).map((m) => m.id).join(', '),
    envText: formatEnvText(profile.env),
    customCli: { ...DEFAULT_CUSTOM_CFG, ...(profile.customCli ?? {}) },
  };
}

export function AgentsView({ profiles, onRefresh, onRequestConfirm, onClose }: AgentsViewProps) {
  const [probing, setProbing] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [edits, setEdits] = useState<
    Record<string, { path: string; model: string; permissionMode: PermissionMode }>
  >({});
  const [savedId, setSavedId] = useState<string | null>(null);

  const [form, setForm] = useState<EditorFormState | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [savingForm, setSavingForm] = useState(false);
  const [testingForm, setTestingForm] = useState(false);
  const [testResult, setTestResult] = useState<AgentTestResult | null>(null);

  const missingBuiltInsCount = BUILT_IN_PROFILE_IDS.filter(
    (id) => !profiles.some((p) => p.id === id)
  ).length;

  async function handleProbeAll() {
    setProbing(true);
    try {
      await api.probeAgents();
      onRefresh();
    } finally {
      setProbing(false);
    }
  }

  async function handleRestoreDefaults() {
    setRestoring(true);
    try {
      await api.restoreDefaultAgents();
      onRefresh();
    } finally {
      setRestoring(false);
    }
  }

  async function handleSaveCard(profile: AgentProfile) {
    const patch = edits[profile.id] ?? {
      path: profile.executablePath,
      model: profile.defaultModel ?? '',
      permissionMode: profile.defaultPermissionMode,
    };
    await api.updateAgent(profile.id, {
      executablePath: patch.path,
      defaultModel: patch.model || null,
      defaultPermissionMode: patch.permissionMode,
    });
    await api.probeAgents();
    setEdits((prev) => {
      const next = { ...prev };
      delete next[profile.id];
      return next;
    });
    setSavedId(profile.id);
    setTimeout(() => setSavedId(null), 2000);
    onRefresh();
  }

  function applyTemplate(tplId: string) {
    const tpl = CUSTOM_CLI_TEMPLATES.find((t) => t.id === tplId);
    if (!tpl || !form) return;
    setForm({
      ...form,
      name: tpl.name,
      adapter: 'generic-cli',
      executablePath: tpl.executablePath,
      defaultModel: tpl.defaultModel ?? '',
      modelsCsv: tpl.availableModels.map((m) => m.id).join(', '),
      customCli: { ...tpl.customCli },
    });
    setTestResult(null);
    setFormError(null);
  }

  async function handleTestForm() {
    if (!form) return;
    if (!form.executablePath.trim()) {
      setFormError('请先填写命令名或可执行文件路径');
      return;
    }
    setTestingForm(true);
    setFormError(null);
    setTestResult(null);
    try {
      const res = await api.testAgent({
        profileId: form.editingId ?? undefined,
        draft: {
          name: form.name.trim() || 'CLI Test',
          adapter: form.adapter,
          executablePath: form.executablePath.trim(),
          defaultModel: form.defaultModel.trim() || undefined,
          defaultPermissionMode: form.defaultPermissionMode,
          env: parseEnvText(form.envText),
          customCli: form.adapter === 'generic-cli' ? form.customCli : undefined,
        },
      });
      setTestResult(res);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setTestingForm(false);
    }
  }

  async function handleSaveForm() {
    if (!form) return;
    if (!form.name.trim()) {
      setFormError('显示名称不能为空');
      return;
    }
    if (!form.executablePath.trim()) {
      setFormError('命令名或绝对路径不能为空');
      return;
    }
    setSavingForm(true);
    setFormError(null);
    try {
      const parsedModels = parseModelsCsv(form.modelsCsv);
      const parsedEnv = parseEnvText(form.envText);
      const customCliPayload = form.adapter === 'generic-cli' ? form.customCli : undefined;

      if (form.editingId) {
        await api.updateAgent(form.editingId, {
          name: form.name.trim(),
          adapter: form.adapter,
          executablePath: form.executablePath.trim(),
          defaultModel: form.defaultModel.trim() || null,
          defaultPermissionMode: form.defaultPermissionMode,
          ...(form.adapter === 'generic-cli' ? { availableModels: parsedModels } : {}),
          env: parsedEnv ?? null,
          customCli: customCliPayload ?? null,
        });
        await api.probeAgents();
      } else {
        await api.createAgent({
          name: form.name.trim(),
          adapter: form.adapter,
          executablePath: form.executablePath.trim(),
          defaultModel: form.defaultModel.trim() || undefined,
          defaultPermissionMode: form.defaultPermissionMode,
          availableModels: parsedModels,
          env: parsedEnv,
          customCli: customCliPayload,
        });
      }
      setForm(null);
      setTestResult(null);
      onRefresh();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingForm(false);
    }
  }

  function handleDeleteProfile(profile: AgentProfile) {
    const runDelete = async () => {
      await api.deleteAgent(profile.id);
      if (form?.editingId === profile.id) {
        setForm(null);
      }
      onRefresh();
    };

    if (!onRequestConfirm) {
      void runDelete();
      return;
    }

    const builtIn = isBuiltInProfileId(profile.id);
    onRequestConfirm({
      title: '删除本机 CLI 配置',
      description: builtIn
        ? `确定删除内置配置「${profile.name}」吗？删除后仍可通过右上角「恢复默认」找回。`
        : `确定永久删除自定义配置「${profile.name}」吗？其参数模板与环境变量将被一并移除。`,
      confirmLabel: '确认删除',
      onConfirm: runDelete,
    });
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--hairline)] pb-4">
        <div>
          <h2 className="text-[15px] font-medium text-[var(--fg)]">本机 CLI 注册表</h2>
          <p className="mt-1 text-[13px] text-[var(--fg-muted)]">
            内置 Claude Code、OpenCode、ZCode、Antigravity CLI 与通用自定义 CLI（支持任意新命令行工具与环境变量分身）
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => {
              setForm(makeCreateForm());
              setFormError(null);
              setTestResult(null);
            }}
            className="press-btn motion-ui inline-flex h-8 items-center gap-1.5 rounded-[8px] bg-[var(--fg)] px-3 text-[13px] font-medium text-[var(--bg)] hover:opacity-90"
          >
            <Plus className="h-4 w-4" strokeWidth={1.5} />
            <span>新增 CLI</span>
          </button>
          {missingBuiltInsCount > 0 && (
            <button
              type="button"
              disabled={restoring}
              onClick={() => void handleRestoreDefaults()}
              className="press-btn motion-ui inline-flex h-8 items-center gap-1.5 rounded-[8px] border border-[var(--hairline)] bg-[var(--card)] px-3 text-[13px] font-medium text-[var(--fg-sec)] hover:border-[var(--hairline-strong)] hover:text-[var(--fg)] disabled:opacity-40"
            >
              <RotateCcw className="h-4 w-4" strokeWidth={1.5} />
              <span>{restoring ? '恢复中' : `恢复默认 (${missingBuiltInsCount})`}</span>
            </button>
          )}
          <button
            type="button"
            disabled={probing}
            onClick={handleProbeAll}
            className="press-btn motion-ui inline-flex h-8 items-center gap-1.5 rounded-[8px] border border-[var(--hairline)] bg-[var(--card)] px-3 text-[13px] font-medium text-[var(--fg-sec)] hover:border-[var(--hairline-strong)] hover:text-[var(--fg)] disabled:opacity-40"
          >
            <RefreshCw className={`h-4 w-4 ${probing ? 'animate-spin' : ''}`} strokeWidth={1.5} />
            <span>{probing ? '检测中' : '重新检测'}</span>
          </button>
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              className="press-btn motion-ui inline-flex h-8 w-8 items-center justify-center rounded-[8px] border border-[var(--hairline)] bg-[var(--card)] text-[var(--fg-muted)] hover:text-[var(--fg)]"
              title="关闭"
            >
              <X className="h-4 w-4" strokeWidth={1.5} />
            </button>
          )}
        </div>
      </div>

      {/* Add / Advanced Edit Panel */}
      {form && (
        <div className="space-y-4 rounded-[12px] border border-[var(--hairline-strong)] bg-[var(--card)] p-5 text-[13px]">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--hairline)] pb-3">
            <div>
              <div className="text-[14px] font-medium text-[var(--fg)]">
                {form.editingId ? `高级编辑：${form.name}` : '添加新的 CLI 配置'}
              </div>
              <div className="mt-0.5 text-[12px] text-[var(--fg-muted)]">
                {form.adapter === 'generic-cli'
                  ? '通用适配器：支持 {{model}}、{{prompt}}、{{promptFile}}、{{cwd}} 占位符或 stdin 管道输入'
                  : `内置引擎（${form.adapter}）：完整保留官方工具调用与 Token 统计解析，支持独立路径与环境变量`}
              </div>
            </div>
            <button
              type="button"
              onClick={() => {
                setForm(null);
                setTestResult(null);
                setFormError(null);
              }}
              className="motion-ui rounded-[6px] p-1 text-[var(--fg-muted)] hover:text-[var(--fg)]"
            >
              <X className="h-4 w-4" strokeWidth={1.5} />
            </button>
          </div>

          {!form.editingId && (
            <div className="space-y-3">
              <div className="inline-flex gap-1 rounded-[8px] border border-[var(--hairline)] bg-[var(--bg)] p-1 text-[12px]">
                <button
                  type="button"
                  onClick={() =>
                    setForm({
                      ...makeCreateForm(),
                      mode: 'generic',
                      adapter: 'generic-cli',
                    })
                  }
                  className={`motion-ui h-7 rounded-[6px] px-2.5 font-medium ${
                    form.mode === 'generic'
                      ? 'bg-[var(--fg)] text-[var(--bg)]'
                      : 'text-[var(--fg-muted)] hover:text-[var(--fg)]'
                  }`}
                >
                  通用自定义 CLI
                </button>
                <button
                  type="button"
                  onClick={() =>
                    setForm({
                      ...form,
                      mode: 'clone',
                      adapter: 'claude-code',
                      name: 'Claude Code（自定义配置）',
                      executablePath: 'claude',
                      defaultModel: 'sonnet',
                    })
                  }
                  className={`motion-ui h-7 rounded-[6px] px-2.5 font-medium ${
                    form.mode === 'clone'
                      ? 'bg-[var(--fg)] text-[var(--bg)]'
                      : 'text-[var(--fg-muted)] hover:text-[var(--fg)]'
                  }`}
                >
                  复用内置引擎建分身
                </button>
              </div>

              {form.mode === 'generic' ? (
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="mr-1 text-[12px] text-[var(--fg-muted)]">快速模板</span>
                  {CUSTOM_CLI_TEMPLATES.map((tpl) => (
                    <button
                      key={tpl.id}
                      type="button"
                      onClick={() => applyTemplate(tpl.id)}
                      title={tpl.description}
                      className="motion-ui h-7 rounded-[6px] border border-[var(--hairline)] bg-[var(--bg)] px-2.5 text-[12px] text-[var(--fg-sec)] hover:border-[var(--hairline-strong)] hover:text-[var(--fg)]"
                    >
                      {tpl.label}
                    </button>
                  ))}
                </div>
              ) : (
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                  {CLONEABLE_ENGINES.map((eng) => (
                    <button
                      key={eng.adapter}
                      type="button"
                      onClick={() =>
                        setForm({
                          ...form,
                          adapter: eng.adapter,
                          executablePath: eng.defaultPath,
                          name: `${eng.label}（分身）`,
                        })
                      }
                      className={`motion-ui h-8 rounded-[8px] border px-2.5 text-[12px] font-medium ${
                        form.adapter === eng.adapter
                          ? 'border-[var(--fg)] bg-[var(--fg)] text-[var(--bg)]'
                          : 'border-[var(--hairline)] bg-[var(--bg)] text-[var(--fg-sec)] hover:text-[var(--fg)]'
                      }`}
                    >
                      {eng.label}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label className="text-[12px] text-[var(--fg-muted)]">显示名称</label>
              <input
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
                placeholder="例如：Codex CLI / Claude 备用代理"
                className="mt-1 h-8 w-full rounded-[8px] border border-[var(--hairline)] bg-[var(--bg)] px-2.5 text-[12px] text-[var(--fg)] focus:border-[var(--hairline-strong)] focus:outline-none"
              />
            </div>
            <div>
              <label className="text-[12px] text-[var(--fg-muted)]">命令名 / 绝对路径</label>
              <input
                value={form.executablePath}
                onChange={(e) => setForm({ ...form, executablePath: e.target.value })}
                placeholder="例如：codex 或 D:\tools\cli.exe"
                className="mono mt-1 h-8 w-full rounded-[8px] border border-[var(--hairline)] bg-[var(--bg)] px-2.5 text-[12px] text-[var(--fg)] focus:border-[var(--hairline-strong)] focus:outline-none"
              />
            </div>
            <div>
              <label className="text-[12px] text-[var(--fg-muted)]">默认模型（可选）</label>
              <input
                value={form.defaultModel}
                onChange={(e) => setForm({ ...form, defaultModel: e.target.value })}
                placeholder="留空则使用 CLI 本地默认"
                className="mono mt-1 h-8 w-full rounded-[8px] border border-[var(--hairline)] bg-[var(--bg)] px-2.5 text-[12px] text-[var(--fg)] focus:border-[var(--hairline-strong)] focus:outline-none"
              />
            </div>
            <div>
              <label className="text-[12px] text-[var(--fg-muted)]">默认权限模式</label>
              <select
                value={form.defaultPermissionMode}
                onChange={(e) =>
                  setForm({
                    ...form,
                    defaultPermissionMode: e.target.value as PermissionMode,
                  })
                }
                className="mt-1 h-8 w-full rounded-[8px] border border-[var(--hairline)] bg-[var(--bg)] px-2.5 text-[12px] text-[var(--fg)] focus:outline-none"
              >
                {PERMISSION_MODE_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>
            {form.adapter === 'generic-cli' && (
              <div>
                <label className="text-[12px] text-[var(--fg-muted)]">
                  可选模型列表（逗号分隔，可选）
                </label>
                <input
                  value={form.modelsCsv}
                  onChange={(e) => setForm({ ...form, modelsCsv: e.target.value })}
                  placeholder="例如：o3, o4-mini, gpt-5"
                  className="mono mt-1 h-8 w-full rounded-[8px] border border-[var(--hairline)] bg-[var(--bg)] px-2.5 text-[12px] text-[var(--fg)] focus:border-[var(--hairline-strong)] focus:outline-none"
                />
              </div>
            )}
          </div>

          {form.adapter === 'generic-cli' && (
            <div className="grid grid-cols-1 gap-3 border-t border-[var(--hairline)] pt-3 sm:grid-cols-2">
              <div>
                <label className="text-[12px] text-[var(--fg-muted)]">Prompt 传入方式</label>
                <select
                  value={form.customCli.promptMode}
                  onChange={(e) =>
                    setForm({
                      ...form,
                      customCli: {
                        ...form.customCli,
                        promptMode: e.target.value as CustomCliConfig['promptMode'],
                      },
                    })
                  }
                  className="mt-1 h-8 w-full rounded-[8px] border border-[var(--hairline)] bg-[var(--bg)] px-2.5 text-[12px] text-[var(--fg)] focus:outline-none"
                >
                  <option value="stdin">stdin 管道输入（推荐，无长度限制）</option>
                  <option value="arg">命令行参数 {'{{prompt}}'}</option>
                  <option value="file">临时文件 {'{{promptFile}}'}</option>
                </select>
              </div>
              <div>
                <label className="text-[12px] text-[var(--fg-muted)]">输出解析模式</label>
                <select
                  value={form.customCli.outputMode}
                  onChange={(e) =>
                    setForm({
                      ...form,
                      customCli: {
                        ...form.customCli,
                        outputMode: e.target.value as CustomCliConfig['outputMode'],
                      },
                    })
                  }
                  className="mt-1 h-8 w-full rounded-[8px] border border-[var(--hairline)] bg-[var(--bg)] px-2.5 text-[12px] text-[var(--fg)] focus:outline-none"
                >
                  <option value="plain-text">纯文本流（通用，兼容性最好）</option>
                  <option value="jsonl-auto">JSONL 自动提取（流式事件与 Token）</option>
                </select>
              </div>
              <div>
                <label className="text-[12px] text-[var(--fg-muted)]">参数模板</label>
                <input
                  value={form.customCli.argsTemplate}
                  onChange={(e) =>
                    setForm({
                      ...form,
                      customCli: { ...form.customCli, argsTemplate: e.target.value },
                    })
                  }
                  placeholder="例如：exec - 或 --message-file {{promptFile}}"
                  className="mono mt-1 h-8 w-full rounded-[8px] border border-[var(--hairline)] bg-[var(--bg)] px-2.5 text-[12px] text-[var(--fg)] focus:border-[var(--hairline-strong)] focus:outline-none"
                />
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="text-[12px] text-[var(--fg-muted)]">模型参数模板</label>
                  <input
                    value={form.customCli.modelArgsTemplate}
                    onChange={(e) =>
                      setForm({
                        ...form,
                        customCli: { ...form.customCli, modelArgsTemplate: e.target.value },
                      })
                    }
                    placeholder="--model {{model}}"
                    className="mono mt-1 h-8 w-full rounded-[8px] border border-[var(--hairline)] bg-[var(--bg)] px-2.5 text-[12px] text-[var(--fg)] focus:border-[var(--hairline-strong)] focus:outline-none"
                  />
                </div>
                <div>
                  <label className="text-[12px] text-[var(--fg-muted)]">版本检测参数</label>
                  <input
                    value={form.customCli.versionArgs}
                    onChange={(e) =>
                      setForm({
                        ...form,
                        customCli: { ...form.customCli, versionArgs: e.target.value },
                      })
                    }
                    placeholder="--version"
                    className="mono mt-1 h-8 w-full rounded-[8px] border border-[var(--hairline)] bg-[var(--bg)] px-2.5 text-[12px] text-[var(--fg)] focus:border-[var(--hairline-strong)] focus:outline-none"
                  />
                </div>
              </div>
            </div>
          )}

          <div>
            <label className="text-[12px] text-[var(--fg-muted)]">
              自定义环境变量（每行 KEY=VALUE，可选，仅作用于此 CLI）
            </label>
            <textarea
              rows={2}
              value={form.envText}
              onChange={(e) => setForm({ ...form, envText: e.target.value })}
              placeholder={'OPENAI_BASE_URL=https://...\nHTTP_PROXY=http://127.0.0.1:7890'}
              className="mono mt-1 w-full rounded-[8px] border border-[var(--hairline)] bg-[var(--bg)] p-2.5 text-[12px] text-[var(--fg)] focus:border-[var(--hairline-strong)] focus:outline-none"
            />
          </div>

          {testResult && (
            <div className="mono space-y-1.5 rounded-[8px] border border-[var(--hairline)] bg-[var(--bg)] p-3 text-[12px]">
              <div className="flex items-center justify-between gap-2">
                <span
                  style={{ color: testResult.ok ? 'var(--positive)' : 'var(--negative)' }}
                  className="font-medium"
                >
                  {testResult.ok ? '连通测试通过' : '连通测试失败'} · exitCode=
                  {String(testResult.exitCode)} · {testResult.durationMs} ms
                </span>
                <span className="truncate text-[var(--fg-muted)]">
                  {testResult.command} {testResult.args.join(' ')}
                </span>
              </div>
              {(testResult.outputText || testResult.stdoutTail) && (
                <div className="max-h-28 overflow-y-auto whitespace-pre-wrap text-[var(--fg-sec)]">
                  {testResult.outputText || testResult.stdoutTail}
                </div>
              )}
              {testResult.stderrTail && (
                <div className="max-h-24 overflow-y-auto whitespace-pre-wrap text-[var(--negative)]">
                  {testResult.stderrTail}
                </div>
              )}
            </div>
          )}

          {formError && (
            <div className="rounded-[8px] border border-[var(--hairline)] bg-[var(--bg)] px-3 py-2 text-[12px] text-[var(--negative)]">
              {formError}
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <button
              type="button"
              disabled={testingForm}
              onClick={() => void handleTestForm()}
              className="press-btn motion-ui inline-flex h-8 items-center gap-1.5 rounded-[8px] border border-[var(--hairline)] bg-[var(--bg)] px-3 text-[12px] font-medium text-[var(--fg-sec)] hover:border-[var(--hairline-strong)] hover:text-[var(--fg)] disabled:opacity-40"
            >
              <Play className="h-3.5 w-3.5" strokeWidth={1.5} />
              <span>{testingForm ? '测试中...' : '发送测试 (Reply OK)'}</span>
            </button>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  setForm(null);
                  setTestResult(null);
                  setFormError(null);
                }}
                className="press-btn motion-ui h-8 rounded-[8px] border border-[var(--hairline)] px-3 text-[12px] font-medium text-[var(--fg-sec)] hover:text-[var(--fg)]"
              >
                取消
              </button>
              <button
                type="button"
                disabled={savingForm}
                onClick={() => void handleSaveForm()}
                className="press-btn motion-ui inline-flex h-8 items-center gap-1.5 rounded-[8px] bg-[var(--fg)] px-3.5 text-[12px] font-medium text-[var(--bg)] hover:opacity-90 disabled:opacity-40"
              >
                <Save className="h-3.5 w-3.5" strokeWidth={1.5} />
                <span>{savingForm ? '保存中...' : '保存并检测'}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Existing Profiles Grid */}
      {profiles.length === 0 ? (
        <div className="flex flex-col items-center justify-center gap-3 rounded-[12px] border border-dashed border-[var(--hairline)] bg-[var(--card)] p-8 text-center">
          <p className="text-[13px] text-[var(--fg-muted)]">当前没有已配置的本机 CLI</p>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={restoring}
              onClick={() => void handleRestoreDefaults()}
              className="press-btn motion-ui inline-flex h-8 items-center gap-1.5 rounded-[8px] border border-[var(--hairline)] bg-[var(--bg)] px-3 text-[12px] font-medium text-[var(--fg-sec)] hover:border-[var(--hairline-strong)] hover:text-[var(--fg)] disabled:opacity-40"
            >
              <RotateCcw className="h-3.5 w-3.5" strokeWidth={1.5} />
              <span>恢复默认 CLI</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setForm(makeCreateForm());
                setFormError(null);
                setTestResult(null);
              }}
              className="press-btn motion-ui inline-flex h-8 items-center gap-1.5 rounded-[8px] bg-[var(--fg)] px-3 text-[12px] font-medium text-[var(--bg)] hover:opacity-90"
            >
              <Plus className="h-3.5 w-3.5" strokeWidth={1.5} />
              <span>新增 CLI</span>
            </button>
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        {profiles.map((p) => {
          const edit = edits[p.id] ?? {
            path: p.executablePath,
            model: p.defaultModel ?? '',
            permissionMode: p.defaultPermissionMode,
          };
          const builtIn = isBuiltInProfileId(p.id);
          const statusColor =
            p.health.status === 'ready'
              ? 'var(--positive)'
              : p.health.status === 'error'
                ? 'var(--negative)'
                : 'var(--warning)';
          const statusLabel =
            p.health.status === 'ready'
              ? `已就绪${p.health.version ? ` (${p.health.version})` : ''}`
              : p.health.status === 'error'
                ? `需登录/配置${p.health.version ? ` (${p.health.version})` : ''}`
                : '未检测到';

          return (
            <div
              key={p.id}
              className="space-y-3 rounded-[12px] border border-[var(--hairline)] bg-[var(--card)] p-5"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="truncate text-[14px] font-medium text-[var(--fg)]">
                      {p.name}
                    </span>
                    {!builtIn && (
                      <span className="mono rounded-[6px] border border-[var(--hairline)] px-1.5 py-0.5 text-[11px] text-[var(--fg-muted)]">
                        自定义
                      </span>
                    )}
                  </div>
                  <div className="mono mt-0.5 flex flex-wrap items-center gap-2 text-[12px] text-[var(--fg-muted)]">
                    <span>{p.adapter}</span>
                    {p.supportsModelSelection && (
                      <span>· {p.availableModels?.length ?? 0} 个可用模型</span>
                    )}
                    {p.env && Object.keys(p.env).length > 0 && (
                      <span>· {Object.keys(p.env).length} 环境变量</span>
                    )}
                  </div>
                </div>
                <span
                  className="mono inline-flex shrink-0 items-center gap-1.5 text-[12px]"
                  style={{ color: statusColor }}
                >
                  <span
                    className="h-1.5 w-1.5 rounded-full"
                    style={{ backgroundColor: statusColor }}
                  />
                  <span>{statusLabel}</span>
                </span>
              </div>

              {p.health.detail &&
                (p.health.status === 'error' ? (
                  <div className="rounded-[8px] border border-[var(--hairline)] bg-[var(--bg)] px-3 py-2 text-[12px] leading-5 text-[var(--fg-sec)] break-all select-text">
                    {p.health.detail}
                  </div>
                ) : (
                  <div
                    className="mono truncate text-[12px] text-[var(--fg-muted)]"
                    title={p.health.detail}
                  >
                    {p.health.detail}
                  </div>
                ))}

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label className="text-[12px] text-[var(--fg-muted)]">命令名 / 绝对路径</label>
                  <input
                    value={edit.path}
                    onChange={(e) =>
                      setEdits({
                        ...edits,
                        [p.id]: { ...edit, path: e.target.value },
                      })
                    }
                    className="mono mt-1 h-8 w-full rounded-[8px] border border-[var(--hairline)] bg-[var(--bg)] px-2.5 text-[12px] text-[var(--fg)] focus:border-[var(--hairline-strong)] focus:outline-none"
                  />
                </div>
                <div>
                  <label className="text-[12px] text-[var(--fg-muted)]">默认模型</label>
                  <div className="mt-1">
                    <ModelPicker
                      profile={p}
                      value={edit.model || undefined}
                      allowInheritDefault={false}
                      onChange={(model) =>
                        setEdits({
                          ...edits,
                          [p.id]: { ...edit, model: model ?? '' },
                        })
                      }
                    />
                  </div>
                </div>
                <div className="sm:col-span-2">
                  <label className="text-[12px] text-[var(--fg-muted)]">默认权限模式</label>
                  <select
                    value={edit.permissionMode}
                    onChange={(e) =>
                      setEdits({
                        ...edits,
                        [p.id]: {
                          ...edit,
                          permissionMode: e.target.value as PermissionMode,
                        },
                      })
                    }
                    className="mt-1 h-8 w-full rounded-[8px] border border-[var(--hairline)] bg-[var(--bg)] px-2.5 text-[12px] text-[var(--fg)] focus:outline-none"
                  >
                    {PERMISSION_MODE_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="flex items-center justify-between gap-2 pt-1">
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      setForm(makeEditForm(p));
                      setFormError(null);
                      setTestResult(null);
                    }}
                    className="press-btn motion-ui inline-flex h-8 items-center gap-1.5 rounded-[8px] border border-[var(--hairline)] bg-[var(--bg)] px-2.5 text-[12px] text-[var(--fg-sec)] hover:border-[var(--hairline-strong)] hover:text-[var(--fg)]"
                  >
                    <SlidersHorizontal className="h-3.5 w-3.5" strokeWidth={1.5} />
                    <span>高级</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => handleDeleteProfile(p)}
                    className="press-btn motion-ui inline-flex h-8 items-center gap-1.5 rounded-[8px] border border-[var(--hairline)] bg-[var(--bg)] px-2.5 text-[12px] text-[var(--fg-muted)] hover:text-[var(--negative)]"
                  >
                    <Trash2 className="h-3.5 w-3.5" strokeWidth={1.5} />
                    <span>删除</span>
                  </button>
                </div>

                <div className="flex items-center gap-2">
                  {savedId === p.id && (
                    <span className="text-[12px] text-[var(--positive)]">已保存</span>
                  )}
                  <button
                    type="button"
                    onClick={() => void handleSaveCard(p)}
                    className="press-btn motion-ui inline-flex h-8 items-center gap-1.5 rounded-[8px] border border-[var(--hairline)] bg-[var(--raised)] px-3 text-[12px] font-medium text-[var(--fg)] hover:border-[var(--hairline-strong)]"
                  >
                    <Save className="h-3.5 w-3.5" strokeWidth={1.5} />
                    <span>保存并检测</span>
                  </button>
                </div>
              </div>
            </div>
          );
        })}
        </div>
      )}
    </div>
  );
}
