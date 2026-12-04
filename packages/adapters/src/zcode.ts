import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AgentProfile, ModelOption, UnifiedAgentEvent } from '@agent-manager/shared';
import type {
  AdapterBuildContext,
  AgentAdapter,
  InteractiveLaunchSpec,
  InvocationSpec,
} from './types.js';
import { killProcessTree, resolveExecutable, runVersionProbe } from './windows-spawn.js';

const ZCODE_FALLBACK_MODELS: ModelOption[] = [
  {
    id: 'account:bigmodel-individual-coding-plan/GLM-5.4',
    label: 'GLM-5.4 (BigModel Coding Plan)',
  },
  {
    id: 'account:bigmodel-individual-coding-plan/GLM-5.3',
    label: 'GLM-5.3 (BigModel Coding Plan)',
  },
  {
    id: 'account:bigmodel-individual-coding-plan/GLM-5.3-Flash',
    label: 'GLM-5.3-Flash (BigModel Coding Plan)',
  },
];

async function detectZCodeUserDomain(): Promise<{ family: 'bigmodel' | 'zai'; mode: string }> {
  try {
    const settingPath = path.join(os.homedir(), '.zcode', 'v2', 'setting.json');
    const raw = JSON.parse(await fs.readFile(settingPath, 'utf8')) as Record<string, unknown>;
    const family = raw.providerFamilyDomain === 'zai' ? 'zai' : 'bigmodel';
    const selections = raw.providerFamilyConnectionSelections as
      | Record<string, { kind?: string }>
      | undefined;
    const mode = selections?.[family]?.kind?.trim() || 'individual-coding-plan';
    return { family, mode };
  } catch {
    return { family: 'bigmodel', mode: 'individual-coding-plan' };
  }
}

async function detectZCodeBuiltinConfig(resolvedCmd: string): Promise<string | undefined> {
  const entryPaths: string[] = [resolvedCmd];

  if (/\.(cmd|bat|ps1)$/i.test(resolvedCmd)) {
    try {
      const shimText = await fs.readFile(resolvedCmd, 'utf8');
      const match = shimText.match(/["']?([A-Za-z]:\\[^"'\r\n]+zcode\.cjs)["']?/i);
      if (match?.[1]) {
        entryPaths.unshift(match[1]);
      }
    } catch {
      // ignore shim read errors
    }
  }

  for (const entry of entryPaths) {
    const dir = path.dirname(entry);
    const candidates = [
      path.resolve(dir, 'provider', 'zcode-builtin.json'),
      path.resolve(dir, '..', 'config', 'provider', 'zcode-builtin.json'),
      path.resolve(dir, '..', '..', 'resources', 'config', 'provider', 'zcode-builtin.json'),
    ];
    for (const cand of candidates) {
      try {
        await fs.access(cand);
        return cand;
      } catch {
        // try next candidate
      }
    }
  }

  return undefined;
}

async function findLatestZCodeBuiltinConfig(resolvedCmd: string): Promise<string | undefined> {
  try {
    const runtimeProviderDir = path.join(os.homedir(), '.zcode', 'v2', 'runtime', 'provider');
    const archDirs = await fs.readdir(runtimeProviderDir);
    let newest: { filePath: string; mtimeMs: number } | null = null;
    for (const arch of archDirs) {
      const archPath = path.join(runtimeProviderDir, arch);
      const versions = await fs.readdir(archPath).catch(() => []);
      for (const ver of versions) {
        const verPath = path.join(archPath, ver);
        const endpoints = await fs.readdir(verPath).catch(() => []);
        for (const ep of endpoints) {
          const cand = path.join(verPath, ep, 'zcode-builtin.json');
          try {
            const st = await fs.stat(cand);
            if (!newest || st.mtimeMs > newest.mtimeMs) {
              newest = { filePath: cand, mtimeMs: st.mtimeMs };
            }
          } catch {
            // ignore
          }
        }
      }
    }
    if (newest) return newest.filePath;
  } catch {
    // fallback below
  }
  return detectZCodeBuiltinConfig(resolvedCmd);
}

function getZCodeIsolatedHome(): string {
  return path.join(os.homedir(), '.zcode-cli-home');
}

function getZCodeIsolatedSecretFile(): string {
  return path.join(getZCodeIsolatedHome(), 'credential-secret');
}

async function checkZCodeAuthAtBaseDir(
  baseDir: string,
  family: 'bigmodel' | 'zai'
): Promise<{ authorized: boolean; accessDenied?: boolean }> {
  const v2Dir = path.join(baseDir, '.zcode', 'v2');
  try {
    const personalPath = path.join(v2Dir, 'provider_config.json');
    const personalJson = JSON.parse(await fs.readFile(personalPath, 'utf8')) as {
      config?: {
        providerConfigRules?: {
          providerRules?: unknown[];
        };
      };
    };
    const customRules = personalJson.config?.providerConfigRules?.providerRules;
    if (Array.isArray(customRules) && customRules.length > 0) {
      return { authorized: true };
    }
  } catch {
    // ignore missing/unreadable personal provider_config.json
  }

  try {
    const credPath = path.join(v2Dir, 'credentials.json');
    const credJson = JSON.parse(await fs.readFile(credPath, 'utf8')) as Record<string, unknown>;
    const candidateKeys = [
      `account-provider:account:${family}-individual-coding-plan:identity`,
      'account-provider:account:bigmodel-individual-coding-plan:identity',
      'account-provider:account:zai-individual-coding-plan:identity',
    ];
    for (const key of candidateKeys) {
      const val = credJson[key];
      if (typeof val === 'string' && val.trim().length > 0) {
        return { authorized: true };
      }
    }
    return { authorized: false };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'EACCES' || code === 'EPERM') {
      return { authorized: true, accessDenied: true };
    }
    return { authorized: false };
  }
}

async function checkZCodeCliAuth(
  family: 'bigmodel' | 'zai'
): Promise<{ authorized: boolean; mode: 'isolated' | 'default' | 'none' }> {
  const isolatedHome = getZCodeIsolatedHome();
  try {
    await fs.access(getZCodeIsolatedSecretFile());
    const isolatedRes = await checkZCodeAuthAtBaseDir(isolatedHome, family);
    if (isolatedRes.authorized) {
      return { authorized: true, mode: 'isolated' };
    }
  } catch {
    // isolated secret file not initialized yet
  }

  const defaultRes = await checkZCodeAuthAtBaseDir(os.homedir(), family);
  if (defaultRes.authorized) {
    return { authorized: true, mode: 'default' };
  }

  return { authorized: false, mode: 'none' };
}

async function resolveZCodeCjsPath(resolvedCmd: string): Promise<string | null> {
  if (/\.(cjs|js)$/i.test(resolvedCmd)) {
    try {
      await fs.access(resolvedCmd);
      return resolvedCmd;
    } catch {
      return null;
    }
  }

  if (/\.(cmd|bat|ps1)$/i.test(resolvedCmd)) {
    try {
      const shimText = await fs.readFile(resolvedCmd, 'utf8');
      const match = shimText.match(/["']?([A-Za-z]:\\[^"'\r\n]+zcode\.cjs)["']?/i);
      if (match?.[1]) {
        await fs.access(match[1]);
        return match[1];
      }
    } catch {
      return null;
    }
  }

  return null;
}

async function resolveReasoningLevel(
  builtinPath: string | undefined,
  providerId: string,
  modelId: string
): Promise<string> {
  const fallback = /glm/i.test(modelId) ? 'low' : 'enabled';
  if (!builtinPath) return fallback;

  try {
    const builtinJson = JSON.parse(await fs.readFile(builtinPath, 'utf8')) as {
      config?: {
        modelConfigRules?: {
          providerModelRules?: Array<{
            providerId?: string;
            modelId?: string;
            config?: {
              optionSpecs?: {
                reasoningLevel?: { values?: string[] };
              };
            };
          }>;
        };
      };
    };
    const rules = builtinJson.config?.modelConfigRules?.providerModelRules ?? [];
    const matched =
      rules.find((r) => r.providerId === providerId && r.modelId === modelId) ??
      rules.find((r) => r.modelId === modelId);
    const values = matched?.config?.optionSpecs?.reasoningLevel?.values;
    if (Array.isArray(values) && values.length > 0) {
      for (const preferred of ['medium', 'low', 'enabled', 'high', 'max']) {
        if (values.includes(preferred)) return preferred;
      }
      const nonDisabled = values.find((v) => v !== 'disabled');
      return nonDisabled ?? values[0];
    }
  } catch {
    // fallback below
  }
  return fallback;
}

export class ZCodeAdapter implements AgentAdapter {
  readonly kind = 'zcode' as const;
  private readonly jsonBuffers = new Map<string, string>();

  async healthCheck(executablePath: string): Promise<AgentProfile['health']> {
    const checkedAt = new Date().toISOString();
    const probe = await runVersionProbe(executablePath, ['--version']);
    if (!probe.resolvedPath) {
      return { status: 'missing', detail: probe.error ?? '未找到 zcode CLI', checkedAt };
    }
    const { family } = await detectZCodeUserDomain();
    const auth = await checkZCodeCliAuth(family);
    if (!auth.authorized) {
      return {
        status: 'error',
        version: probe.version ?? 'installed',
        detail:
          '未完成 ZCode CLI 独立登录。请在项目根目录 PowerShell 运行：powershell -ExecutionPolicy Bypass -File .\\scripts\\zcode-login.ps1',
        checkedAt,
      };
    }
    return {
      status: 'ready',
      version: probe.version ?? 'installed',
      detail: auth.mode === 'isolated' ? `${probe.resolvedPath} (独立 CLI 凭据)` : probe.resolvedPath,
      checkedAt,
    };
  }

  async listModels(executablePath: string): Promise<ModelOption[]> {
    const resolved = (await resolveExecutable(executablePath)) ?? executablePath;
    const builtinPath = await findLatestZCodeBuiltinConfig(resolved);
    const { family, mode } = await detectZCodeUserDomain();
    const preferredProvider = `account:${family}-${mode}`;

    const collected: ModelOption[] = [];
    const seen = new Set<string>();
    const addOption = (providerId: string, providerName: string | undefined, modelId: string) => {
      const id = `${providerId}/${modelId}`;
      if (seen.has(id)) return;
      seen.add(id);
      collected.push({
        id,
        label: providerName ? `${modelId} (${providerName})` : `${modelId} (${providerId})`,
      });
    };

    if (builtinPath) {
      try {
        const builtinJson = JSON.parse(await fs.readFile(builtinPath, 'utf8')) as {
          config?: {
            providerConfigRules?: {
              providerRules?: Array<{
                providerId?: string;
                providerName?: string;
                config?: { builtinModelIds?: string[] };
              }>;
            };
          };
        };
        const rules = builtinJson.config?.providerConfigRules?.providerRules ?? [];
        const sortedRules = [...rules].sort((a, b) => {
          if (a.providerId === preferredProvider) return -1;
          if (b.providerId === preferredProvider) return 1;
          return 0;
        });

        for (const rule of sortedRules) {
          const pid = rule.providerId?.trim();
          if (!pid) continue;
          if (pid !== preferredProvider && pid !== `account:${family}-individual-coding-plan`) continue;
          for (const modelId of rule.config?.builtinModelIds ?? []) {
            if (modelId.trim()) {
              addOption(pid, rule.providerName, modelId.trim());
            }
          }
        }
      } catch {
        // fallback below
      }
    }

    for (const baseDir of [getZCodeIsolatedHome(), os.homedir()]) {
      try {
        const personalPath = path.join(baseDir, '.zcode', 'v2', 'provider_config.json');
        const personalJson = JSON.parse(await fs.readFile(personalPath, 'utf8')) as {
          config?: {
            providerConfigRules?: {
              providerRules?: Array<{
                providerId?: string;
                providerName?: string;
                config?: { builtinModelIds?: string[] };
              }>;
            };
          };
        };
        for (const rule of personalJson.config?.providerConfigRules?.providerRules ?? []) {
          const pid = rule.providerId?.trim();
          if (!pid) continue;
          for (const modelId of rule.config?.builtinModelIds ?? []) {
            if (modelId.trim()) {
              addOption(pid, rule.providerName, modelId.trim());
            }
          }
        }
      } catch {
        // optional personal rules
      }
    }

    return collected.length > 0 ? collected : ZCODE_FALLBACK_MODELS;
  }

  async buildInvocation(ctx: AdapterBuildContext): Promise<InvocationSpec> {
    const resolved = (await resolveExecutable(ctx.profile.executablePath)) ?? ctx.profile.executablePath;
    const cjsPath = await resolveZCodeCjsPath(resolved);

    const modeMap: Record<AgentProfile['defaultPermissionMode'], string> = {
      plan: 'plan',
      'accept-edits': 'edit',
      guarded: 'guarded',
      'auto-approve': 'yolo',
    };

    const tempFilesToCleanup: string[] = [];
    const useDirectPromptArg = Boolean(cjsPath && ctx.prompt.length <= 12000);

    const args: string[] = [
      '--json',
      '--no-color',
      '--cwd',
      ctx.execution.workspacePath,
      '--workflow-mode',
      'disabled',
      '--mode',
      modeMap[ctx.profile.defaultPermissionMode],
    ];

    const runtimeRoot = ctx.runtimeDir ?? ctx.execution.workspacePath;
    await fs.mkdir(runtimeRoot, { recursive: true });

    const promptFileName = `AGENT_TASK_${ctx.execution.id}.md`;
    if (!useDirectPromptArg) {
      const promptFile = path.join(runtimeRoot, promptFileName);
      await fs.writeFile(promptFile, ctx.prompt, 'utf8');
      tempFilesToCleanup.push(promptFile);
      args.push('--attach', promptFile);
    }

    if (ctx.briefPath) {
      args.push('--attach', ctx.briefPath);
    }

    if (ctx.profile.extraArgs?.length) {
      args.push(...ctx.profile.extraArgs);
    }

    args.push(
      '-p',
      useDirectPromptArg ? ctx.prompt : `请阅读附加的任务文件 ${promptFileName} 并完成任务输出。`
    );

    const { family, mode } = await detectZCodeUserDomain();
    const auth = await checkZCodeCliAuth(family);
    const detectedConfig = await findLatestZCodeBuiltinConfig(resolved);

    const env: Record<string, string> = { ...(ctx.profile.env ?? {}) };
    if (auth.mode === 'isolated') {
      if (!process.env.ZCODE_DATA_BASE_DIR && !env.ZCODE_DATA_BASE_DIR) {
        env.ZCODE_DATA_BASE_DIR = getZCodeIsolatedHome();
      }
      if (!process.env.ZCODE_CREDENTIAL_SECRET_FILE && !env.ZCODE_CREDENTIAL_SECRET_FILE) {
        env.ZCODE_CREDENTIAL_SECRET_FILE = getZCodeIsolatedSecretFile();
      }
    }

    if (
      !process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE &&
      !env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE &&
      detectedConfig
    ) {
      env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = detectedConfig;
    }

    const effectiveModel = ctx.node.modelOverride?.trim() || ctx.profile.defaultModel?.trim();
    if (
      effectiveModel &&
      !process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE &&
      !env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE
    ) {
      const slashIdx = effectiveModel.indexOf('/');
      const providerId =
        slashIdx > 0
          ? effectiveModel.slice(0, slashIdx)
          : `account:${family}-${mode}`;
      const modelId =
        slashIdx > 0 ? effectiveModel.slice(slashIdx + 1) : effectiveModel;
      const reasoningLevel = await resolveReasoningLevel(detectedConfig, providerId, modelId);

      let baseCfg: Record<string, unknown> = {
        schemaVersion: 1,
        config: {
          providerConfigRules: { providerRules: [] },
          modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] },
        },
      };
      try {
        const cfgBaseDir = auth.mode === 'isolated' ? getZCodeIsolatedHome() : os.homedir();
        const personalPath = path.join(cfgBaseDir, '.zcode', 'v2', 'provider_config.json');
        baseCfg = JSON.parse(await fs.readFile(personalPath, 'utf8')) as Record<string, unknown>;
      } catch {
        // use clean skeleton
      }

      const cfgObj =
        typeof baseCfg.config === 'object' && baseCfg.config !== null
          ? (baseCfg.config as Record<string, unknown>)
          : {};
      cfgObj.defaultModelSelection = {
        providerId,
        modelId,
        options: { reasoningLevel },
      };
      baseCfg.config = cfgObj;

      const overridePath = path.join(
        runtimeRoot,
        `.zcode-provider-override-${ctx.execution.id}.json`
      );
      await fs.writeFile(overridePath, JSON.stringify(baseCfg, null, 2), 'utf8');
      tempFilesToCleanup.push(overridePath);
      env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE = overridePath;
    }

    return {
      command: cjsPath ? process.execPath : resolved,
      args: cjsPath ? [cjsPath, ...args] : args,
      cwd: ctx.execution.workspacePath,
      env,
      tempFilesToCleanup,
    };
  }

  async buildInteractiveInvocation(ctx: {
    profile: AgentProfile;
    cwd: string;
    modelOverride?: string;
  }): Promise<InteractiveLaunchSpec> {
    const resolved =
      (await resolveExecutable(ctx.profile.executablePath)) ?? ctx.profile.executablePath;
    const cjsPath = await resolveZCodeCjsPath(resolved);
    const { family } = await detectZCodeUserDomain();
    const auth = await checkZCodeCliAuth(family);
    const detectedConfig = await findLatestZCodeBuiltinConfig(resolved);

    const env: Record<string, string> = { ...(ctx.profile.env ?? {}) };
    if (auth.mode === 'isolated') {
      if (!process.env.ZCODE_DATA_BASE_DIR && !env.ZCODE_DATA_BASE_DIR) {
        env.ZCODE_DATA_BASE_DIR = getZCodeIsolatedHome();
      }
      if (!process.env.ZCODE_CREDENTIAL_SECRET_FILE && !env.ZCODE_CREDENTIAL_SECRET_FILE) {
        env.ZCODE_CREDENTIAL_SECRET_FILE = getZCodeIsolatedSecretFile();
      }
    }
    if (
      !process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE &&
      !env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE &&
      detectedConfig
    ) {
      env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = detectedConfig;
    }

    const args = ['--cwd', ctx.cwd, ...(ctx.profile.extraArgs ?? [])];
    return {
      command: cjsPath ? process.execPath : resolved,
      args: cjsPath ? [cjsPath, ...args] : args,
      cwd: ctx.cwd,
      env,
    };
  }

  parseLine(line: string, meta: { runId: string; nodeId: string }): UnifiedAgentEvent | null {
    const trimmed = line.trim();
    const bufferKey = `${meta.runId}:${meta.nodeId}`;
    const existing = this.jsonBuffers.get(bufferKey);

    if (!existing && !trimmed) return null;
    const timestamp = new Date().toISOString();

    if (existing !== undefined || trimmed.startsWith('{')) {
      const candidate = existing !== undefined ? `${existing}\n${line}` : line;
      try {
        const data = JSON.parse(candidate) as Record<string, unknown>;
        this.jsonBuffers.delete(bufferKey);

        const usage =
          typeof data.usage === 'object' && data.usage !== null
            ? (data.usage as Record<string, unknown>)
            : undefined;
        const inputTokens =
          typeof usage?.inputTokens === 'number' ? usage.inputTokens : undefined;
        const outputTokens =
          typeof usage?.outputTokens === 'number' ? usage.outputTokens : undefined;

        if (
          typeof data.response === 'string' ||
          typeof data.result === 'string' ||
          typeof data.text === 'string'
        ) {
          const resultText = String(data.response ?? data.result ?? data.text);
          return {
            timestamp,
            ...meta,
            type: 'completed',
            payload: {
              resultText,
              inputTokens,
              outputTokens,
              sessionId: data.sessionId,
              traceId: data.traceId,
            },
          };
        }

        if (typeof data.delta === 'string') {
          return { timestamp, ...meta, type: 'text_delta', payload: { text: data.delta } };
        }
        return { timestamp, ...meta, type: 'status', payload: data };
      } catch {
        if (candidate.length > 5 * 1024 * 1024) {
          this.jsonBuffers.delete(bufferKey);
        } else {
          if (!this.jsonBuffers.has(bufferKey) && this.jsonBuffers.size >= 64) {
            const oldestKey = this.jsonBuffers.keys().next().value;
            if (oldestKey !== undefined) this.jsonBuffers.delete(oldestKey);
          }
          this.jsonBuffers.set(bufferKey, candidate);
        }
        return null;
      }
    }

    return { timestamp, ...meta, type: 'text_delta', payload: { text: trimmed + '\n' } };
  }

  clearBuffer(meta: { runId: string; nodeId: string }): void {
    this.jsonBuffers.delete(`${meta.runId}:${meta.nodeId}`);
  }

  async cancel(pid: number): Promise<void> {
    await killProcessTree(pid);
  }
}
