import fs from 'node:fs/promises';
import path from 'node:path';
import type { AgentProfile, ModelOption, UnifiedAgentEvent } from '@agent-manager/shared';
import type {
  AcpLaunchSpec,
  AdapterBuildContext,
  AgentAdapter,
  InteractiveLaunchSpec,
  InvocationSpec,
} from './types.js';
import {
  killProcessTree,
  resolveExecutable,
  runVersionProbe,
  spawnCliProcess,
} from './windows-spawn.js';

export class OpenCodeAdapter implements AgentAdapter {
  readonly kind = 'opencode' as const;

  async healthCheck(executablePath: string): Promise<AgentProfile['health']> {
    const checkedAt = new Date().toISOString();
    const probe = await runVersionProbe(executablePath, ['--version']);
    if (!probe.resolvedPath) {
      return { status: 'missing', detail: probe.error ?? '未找到 opencode CLI', checkedAt };
    }
    return {
      status: 'ready',
      version: probe.version ?? 'installed',
      detail: probe.resolvedPath,
      checkedAt,
    };
  }

  async listModels(executablePath: string): Promise<ModelOption[]> {
    const resolved = await resolveExecutable(executablePath);
    if (!resolved) return [];

    try {
      const lines: string[] = [];
      const { promise } = spawnCliProcess(
        {
          command: resolved,
          args: ['models'],
          cwd: process.cwd(),
          env: {},
          tempFilesToCleanup: [],
        },
        (line) => lines.push(line),
        () => {},
        { timeoutMs: 12000 }
      );
      const { exitCode } = await promise;
      if (exitCode !== 0) return [];

      const models: ModelOption[] = [];
      const seen = new Set<string>();
      for (const raw of lines) {
        const clean = raw.replace(/\u001b\[[0-9;]*m/g, '').trim();
        if (!clean || !clean.includes('/') || /\s/.test(clean)) continue;
        if (seen.has(clean)) continue;
        seen.add(clean);
        models.push({ id: clean, label: clean });
      }
      return models;
    } catch {
      return [];
    }
  }

  async buildInvocation(ctx: AdapterBuildContext): Promise<InvocationSpec> {
    const resolved = (await resolveExecutable(ctx.profile.executablePath)) ?? ctx.profile.executablePath;
    const args: string[] = ['run', '--format', 'json', '--standalone'];

    const model = ctx.node.modelOverride?.trim() || ctx.profile.defaultModel?.trim();
    if (model) {
      args.push('-m', model);
    }

    if (ctx.briefPath) {
      args.push('--file', ctx.briefPath);
    }

    if (ctx.profile.defaultPermissionMode === 'auto-approve' || ctx.profile.defaultPermissionMode === 'accept-edits') {
      args.push('--auto');
    }

    if (ctx.profile.extraArgs?.length) {
      args.push(...ctx.profile.extraArgs);
    }

    const runtimeRoot = ctx.runtimeDir ?? ctx.execution.workspacePath;
    await fs.mkdir(runtimeRoot, { recursive: true });

    const promptFileName = `AGENT_TASK_${ctx.execution.id}.md`;
    const promptFile = path.join(runtimeRoot, promptFileName);
    await fs.writeFile(promptFile, ctx.prompt, 'utf8');
    args.push('--file', promptFile);
    args.push(`请严格按照附加的 ${promptFileName} 指令执行任务并直接输出完整结果。`);

    const localDataDir = path.join(runtimeRoot, '.opencode-data');
    await fs.mkdir(localDataDir, { recursive: true });

    return {
      command: resolved,
      args,
      cwd: ctx.execution.workspacePath,
      env: {
        PWD: ctx.execution.workspacePath,
        XDG_DATA_HOME: localDataDir,
        ...(ctx.profile.env ?? {}),
      },
      tempFilesToCleanup: [promptFile],
    };
  }

  async buildInteractiveInvocation(ctx: {
    profile: AgentProfile;
    cwd: string;
    modelOverride?: string;
  }): Promise<InteractiveLaunchSpec> {
    const resolved =
      (await resolveExecutable(ctx.profile.executablePath)) ?? ctx.profile.executablePath;
    const args: string[] = [];
    const model = ctx.modelOverride?.trim() || ctx.profile.defaultModel?.trim();
    if (model) {
      args.push('-m', model);
    }
    if (ctx.profile.extraArgs?.length) {
      args.push(...ctx.profile.extraArgs);
    }
    return {
      command: resolved,
      args,
      cwd: ctx.cwd,
      env: {
        PWD: ctx.cwd,
        ...(ctx.profile.env ?? {}),
      },
    };
  }

  async buildAcpInvocation(ctx: {
    profile: AgentProfile;
    cwd: string;
    modelOverride?: string;
  }): Promise<AcpLaunchSpec> {
    const resolved =
      (await resolveExecutable(ctx.profile.executablePath)) ?? ctx.profile.executablePath;
    return {
      command: resolved,
      args: ['acp', ...(ctx.profile.extraArgs ?? [])],
      cwd: ctx.cwd,
      env: {
        PWD: ctx.cwd,
        ...(ctx.profile.env ?? {}),
      },
    };
  }

  parseLine(line: string, meta: { runId: string; nodeId: string }): UnifiedAgentEvent | null {
    const trimmed = line.trim();
    if (!trimmed) return null;
    const timestamp = new Date().toISOString();

    if (!trimmed.startsWith('{')) {
      return { timestamp, ...meta, type: 'text_delta', payload: { text: trimmed + '\n' } };
    }

    try {
      const data = JSON.parse(trimmed) as Record<string, unknown>;
      const type = String(data.type ?? '');
      if (type === 'text' || type === 'message' || typeof data.text === 'string') {
        const text =
          typeof data.text === 'string'
            ? data.text
            : typeof (data.part as Record<string, unknown> | undefined)?.text === 'string'
              ? String((data.part as Record<string, unknown>).text)
              : '';
        if (text) {
          return { timestamp, ...meta, type: 'text_delta', payload: { text } };
        }
      }
      if (type === 'tool_use') {
        const part =
          typeof data.part === 'object' && data.part !== null
            ? (data.part as Record<string, unknown>)
            : {};
        const stateObj =
          typeof part.state === 'object' && part.state !== null
            ? (part.state as Record<string, unknown>)
            : {};
        return {
          timestamp,
          ...meta,
          type: 'tool_call',
          payload: {
            id: part.callID ?? part.id ?? data.id,
            name: part.tool ?? data.name ?? data.tool ?? 'tool',
            state: typeof stateObj.status === 'string' ? stateObj.status : typeof data.state === 'string' ? data.state : undefined,
            input: stateObj.input ?? data.input,
            output: stateObj.output ?? data.output,
            error: stateObj.error ?? data.error,
            raw: data,
          },
        };
      }
      const partObj =
        typeof data.part === 'object' && data.part !== null
          ? (data.part as Record<string, unknown>)
          : undefined;
      if (type === 'reasoning' || partObj?.type === 'reasoning') {
        return {
          timestamp,
          ...meta,
          type: 'status',
          payload: {
            step_type: 'thinking',
            thinking: typeof partObj?.text === 'string' ? partObj.text : typeof data.text === 'string' ? data.text : '',
          },
        };
      }
      if (type === 'step_start') {
        return {
          timestamp,
          ...meta,
          type: 'status',
          payload: { step_type: 'step_start', message: '开始新一轮推理步骤' },
        };
      }
      if (type === 'error' || typeof data.error === 'string') {
        return { timestamp, ...meta, type: 'error', payload: data };
      }
      if (type === 'step_finish') {
        const part =
          typeof data.part === 'object' && data.part !== null
            ? (data.part as Record<string, unknown>)
            : {};
        const tokens =
          typeof part.tokens === 'object' && part.tokens !== null
            ? (part.tokens as Record<string, unknown>)
            : {};
        return {
          timestamp,
          ...meta,
          type: 'usage',
          payload: {
            inputTokens: typeof tokens.input === 'number' ? tokens.input : undefined,
            outputTokens: typeof tokens.output === 'number' ? tokens.output : undefined,
            costUsd: typeof part.cost === 'number' ? part.cost : undefined,
            raw: data,
          },
        };
      }
      return { timestamp, ...meta, type: 'status', payload: data };
    } catch {
      return { timestamp, ...meta, type: 'text_delta', payload: { text: trimmed + '\n' } };
    }
  }

  async cancel(pid: number): Promise<void> {
    await killProcessTree(pid);
  }
}
