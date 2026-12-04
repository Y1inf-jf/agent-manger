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

async function resolveAgyExecutable(executablePath: string): Promise<string | null> {
  const direct = await resolveExecutable(executablePath);
  if (direct) return direct;

  if (
    process.platform === 'win32' &&
    executablePath.trim().toLowerCase() === 'agy' &&
    process.env.LOCALAPPDATA
  ) {
    const fallback = path.join(process.env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe');
    try {
      await fs.access(fallback);
      return fallback;
    } catch {
      // not found at default LocalAppData location
    }
  }

  return null;
}

export class AntigravityCliAdapter implements AgentAdapter {
  readonly kind = 'antigravity-cli' as const;

  async healthCheck(executablePath: string): Promise<AgentProfile['health']> {
    const checkedAt = new Date().toISOString();
    const resolved = await resolveAgyExecutable(executablePath);
    if (!resolved) {
      return {
        status: 'missing',
        detail: `未检测到 ${executablePath} — 请确认已安装 agy 或在「本机 Agent」页填入 agy.exe 绝对路径`,
        checkedAt,
      };
    }

    const versionProbe = await runVersionProbe(resolved, ['--version']);
    if (!versionProbe.error && versionProbe.version) {
      return {
        status: 'ready',
        version: versionProbe.version,
        detail: resolved,
        checkedAt,
      };
    }

    const helpProbe = await runVersionProbe(resolved, ['--help']);
    if (!helpProbe.error || helpProbe.version) {
      return {
        status: 'ready',
        version: 'agy CLI',
        detail: resolved,
        checkedAt,
      };
    }

    return {
      status: 'error',
      detail: helpProbe.error ?? versionProbe.error ?? resolved,
      checkedAt,
    };
  }

  async listModels(executablePath: string): Promise<ModelOption[]> {
    const resolved = await resolveAgyExecutable(executablePath);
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
        const line = raw.trim();
        if (!line || /^fetching/i.test(line)) continue;
        const tabIdx = line.indexOf('\t');
        const id = (tabIdx >= 0 ? line.slice(0, tabIdx) : line.split(/\s+/)[0]).trim();
        const label = (tabIdx >= 0 ? line.slice(tabIdx + 1) : id).trim();
        if (!id || seen.has(id)) continue;
        seen.add(id);
        models.push({ id, label: label || id });
      }
      return models;
    } catch {
      return [];
    }
  }

  async buildInvocation(ctx: AdapterBuildContext): Promise<InvocationSpec> {
    const resolved =
      (await resolveAgyExecutable(ctx.profile.executablePath)) ?? ctx.profile.executablePath;
    const args: string[] = [
      '--output-format=stream-json',
      '--print-timeout',
      '24h',
      '--add-dir',
      ctx.execution.workspacePath,
    ];

    const model = ctx.node.modelOverride?.trim() || ctx.profile.defaultModel?.trim();
    if (model) {
      args.push('--model', model);
    }

    if (ctx.profile.defaultPermissionMode === 'plan') {
      args.push('--mode', 'plan');
    } else {
      args.push('--dangerously-skip-permissions');
    }

    if (ctx.resumeConversationId?.trim()) {
      args.push('--conversation', ctx.resumeConversationId.trim());
    }

    if (ctx.jsonSchema) {
      args.push('--json-schema', JSON.stringify(ctx.jsonSchema));
    }

    if (ctx.profile.extraArgs?.length) {
      args.push(...ctx.profile.extraArgs);
    }

    const fullPrompt = ctx.briefPath
      ? `请先读取只读上下文简报：${ctx.briefPath}\n\n${ctx.prompt}`
      : ctx.prompt;

    const tempFilesToCleanup: string[] = [];
    if (fullPrompt.length <= 4000) {
      args.push(`-p=${fullPrompt}`);
    } else {
      const runtimeRoot = ctx.runtimeDir ?? ctx.execution.workspacePath;
      await fs.mkdir(runtimeRoot, { recursive: true });
      const promptFileName = `AGENT_TASK_${ctx.execution.id}.md`;
      const promptFile = path.join(runtimeRoot, promptFileName);
      await fs.writeFile(promptFile, fullPrompt, 'utf8');
      tempFilesToCleanup.push(promptFile);
      if (path.resolve(runtimeRoot) !== path.resolve(ctx.execution.workspacePath)) {
        args.push('--add-dir', runtimeRoot);
      }
      args.push(
        `-p=请严格按照指令文件 ${promptFile} 完成任务并输出结果。`
      );
    }

    return {
      command: resolved,
      args,
      cwd: ctx.execution.workspacePath,
      env: {
        AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
        ...(ctx.profile.env ?? {}),
      },
      tempFilesToCleanup,
    };
  }

  async buildInteractiveInvocation(ctx: {
    profile: AgentProfile;
    cwd: string;
    modelOverride?: string;
  }): Promise<InteractiveLaunchSpec> {
    const resolved =
      (await resolveAgyExecutable(ctx.profile.executablePath)) ?? ctx.profile.executablePath;
    const args: string[] = ['--add-dir', ctx.cwd];
    if (ctx.profile.defaultPermissionMode === 'auto-approve') {
      args.push('--dangerously-skip-permissions');
    }
    const model = ctx.modelOverride?.trim() || ctx.profile.defaultModel?.trim();
    if (model) {
      args.push('--model', model);
    }
    if (ctx.profile.extraArgs?.length) {
      args.push(...ctx.profile.extraArgs);
    }
    return {
      command: resolved,
      args,
      cwd: ctx.cwd,
      env: {
        AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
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
      (await resolveAgyExecutable(ctx.profile.executablePath)) ?? ctx.profile.executablePath;
    const args: string[] = ['acp'];
    if (ctx.profile.defaultPermissionMode === 'auto-approve') {
      args.push('--dangerously-skip-permissions');
    }
    if (ctx.profile.extraArgs?.length) {
      args.push(...ctx.profile.extraArgs);
    }
    return {
      command: resolved,
      args,
      cwd: ctx.cwd,
      env: {
        AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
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
      const evName = String(data.event ?? '');
      const type = String(data.type ?? '');

      // Real agy.exe stream-json init: {"event":"init","conversation_id":"...","init":{"model":"..."}}
      if (evName === 'init') {
        const initObj =
          typeof data.init === 'object' && data.init !== null
            ? (data.init as Record<string, unknown>)
            : {};
        return {
          timestamp,
          ...meta,
          type: 'status',
          payload: {
            stage: 'init',
            conversationId:
              typeof data.conversation_id === 'string' ? data.conversation_id : undefined,
            model: typeof initObj.model === 'string' ? initObj.model : undefined,
          },
        };
      }

      // Real agy.exe stream-json format: {"event":"step_update","step_update":{"text_delta":"..."}}
      if (evName === 'step_update' && typeof data.step_update === 'object' && data.step_update !== null) {
        const su = data.step_update as Record<string, unknown>;
        const conversationId =
          typeof su.conversation_id === 'string'
            ? su.conversation_id
            : typeof data.conversation_id === 'string'
              ? data.conversation_id
              : undefined;
        if (typeof su.text_delta === 'string' && su.text_delta.length > 0) {
          return {
            timestamp,
            ...meta,
            type: 'text_delta',
            payload: {
              text: su.text_delta,
              ...(conversationId ? { conversationId } : {}),
            },
          };
        }
        if (
          typeof su.thinking_delta === 'string' ||
          typeof su.thought === 'string' ||
          su.step_type === 'thinking'
        ) {
          return {
            timestamp,
            ...meta,
            type: 'status',
            payload: {
              ...su,
              step_type: su.step_type ?? 'thinking',
              ...(conversationId ? { conversationId } : {}),
            },
          };
        }
        return {
          timestamp,
          ...meta,
          type: 'status',
          payload: {
            ...su,
            ...(conversationId ? { conversationId } : {}),
          },
        };
      }

      // Real agy.exe stream-json result: {"event":"result","result":{"response":"...","usage":{...}}}
      if (evName === 'result' && typeof data.result === 'object' && data.result !== null) {
        const res = data.result as Record<string, unknown>;
        const usageObj = typeof res.usage === 'object' && res.usage !== null ? (res.usage as Record<string, unknown>) : {};
        const resultStatus = typeof res.status === 'string' ? res.status : undefined;
        const statusFailed = Boolean(
          resultStatus && /error|fail|timeout|cancel|abort/i.test(resultStatus)
        );
        const conversationId =
          typeof res.conversation_id === 'string'
            ? res.conversation_id
            : typeof data.conversation_id === 'string'
              ? data.conversation_id
              : undefined;
        return {
          timestamp,
          ...meta,
          type: 'completed',
          payload: {
            resultText: typeof res.response === 'string' ? res.response : '',
            inputTokens: typeof usageObj.input_tokens === 'number' ? usageObj.input_tokens : undefined,
            outputTokens: typeof usageObj.output_tokens === 'number' ? usageObj.output_tokens : undefined,
            isError: Boolean(res.is_error || res.error || statusFailed),
            error:
              typeof res.error === 'string' && res.error
                ? res.error
                : statusFailed
                  ? `agy 返回异常状态: ${resultStatus}`
                  : undefined,
            stopReason: typeof res.stop_reason === 'string' ? res.stop_reason : resultStatus,
            ...(conversationId ? { conversationId } : {}),
          },
        };
      }

      if (evName === 'error' || type === 'error' || typeof data.error === 'string') {
        return { timestamp, ...meta, type: 'error', payload: data };
      }

      if (type === 'stream_event' && typeof data.event === 'object' && data.event !== null) {
        const inner = data.event as Record<string, unknown>;
        if (inner.type === 'content_block_delta' && typeof inner.delta === 'object' && inner.delta !== null) {
          const delta = inner.delta as Record<string, unknown>;
          if (typeof delta.text === 'string') {
            return { timestamp, ...meta, type: 'text_delta', payload: { text: delta.text } };
          }
        }
      }

      if (type === 'assistant' && typeof data.message === 'object' && data.message !== null) {
        const msg = data.message as Record<string, unknown>;
        if (Array.isArray(msg.content)) {
          const textParts = msg.content
            .filter((b): b is Record<string, unknown> => typeof b === 'object' && b !== null && b.type === 'text')
            .map((b) => String(b.text ?? ''));
          if (textParts.length > 0) {
            return { timestamp, ...meta, type: 'text_delta', payload: { text: textParts.join('\n') } };
          }
        }
      }

      if (
        (type === 'message' || type === 'text' || type === 'delta') &&
        (typeof data.text === 'string' || typeof data.content === 'string' || typeof data.delta === 'string')
      ) {
        const text = String(data.text ?? data.content ?? data.delta ?? '');
        if (text) {
          return { timestamp, ...meta, type: 'text_delta', payload: { text } };
        }
      }

      if (typeof data.text === 'string') {
        return { timestamp, ...meta, type: 'text_delta', payload: { text: data.text } };
      }

      if (type === 'result' || typeof data.result === 'string' || typeof data.response === 'string') {
        const usageObj = typeof data.usage === 'object' && data.usage !== null ? (data.usage as Record<string, unknown>) : {};
        const resultText =
          typeof data.result === 'string'
            ? data.result
            : typeof data.response === 'string'
              ? data.response
              : '';
        return {
          timestamp,
          ...meta,
          type: 'completed',
          payload: {
            resultText,
            costUsd: typeof data.total_cost_usd === 'number' ? data.total_cost_usd : undefined,
            inputTokens: typeof usageObj.input_tokens === 'number' ? usageObj.input_tokens : undefined,
            outputTokens: typeof usageObj.output_tokens === 'number' ? usageObj.output_tokens : undefined,
          },
        };
      }

      if (type === 'error') {
        return { timestamp, ...meta, type: 'error', payload: data };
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
