import fs from 'node:fs/promises';
import path from 'node:path';
import type { AgentProfile, CustomCliConfig, UnifiedAgentEvent } from '@agent-manager/shared';
import type {
  AdapterBuildContext,
  AgentAdapter,
  InteractiveLaunchSpec,
  InvocationSpec,
} from './types.js';
import { killProcessTree, resolveExecutable, runVersionProbe } from './windows-spawn.js';

const DEFAULT_CUSTOM_CLI: CustomCliConfig = {
  promptMode: 'stdin',
  argsTemplate: '',
  modelArgsTemplate: '',
  outputMode: 'plain-text',
  versionArgs: '--version',
};

/**
 * Shell-like argument splitter preserving quoted segments (including empty `""`)
 * and Windows backslashes verbatim (only `\"` inside double quotes escapes a quote).
 */
export function splitArgsTemplate(template: string): string[] {
  const args: string[] = [];
  let current = '';
  let hasToken = false;
  let quote: '"' | "'" | null = null;

  for (let i = 0; i < template.length; i++) {
    const ch = template[i];
    if (quote !== null) {
      if (ch === '\\' && quote === '"' && template[i + 1] === '"') {
        current += '"';
        i++;
      } else if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
    } else if (/\s/.test(ch)) {
      if (hasToken) {
        args.push(current);
        current = '';
        hasToken = false;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
    } else {
      current += ch;
      hasToken = true;
    }
  }

  if (hasToken) {
    args.push(current);
  }
  return args;
}

function replacePlaceholders(
  token: string,
  vars: { prompt: string; promptFile: string; cwd: string; model: string }
): string {
  return token
    .replaceAll('{{prompt}}', vars.prompt)
    .replaceAll('{{promptFile}}', vars.promptFile)
    .replaceAll('{{cwd}}', vars.cwd)
    .replaceAll('{{model}}', vars.model);
}

function extractTextFromJsonRecord(data: Record<string, unknown>): string {
  const delta = data.delta as Record<string, unknown> | undefined;
  if (typeof delta?.text === 'string') return delta.text;

  const event = data.event as Record<string, unknown> | undefined;
  const eventDelta = event?.delta as Record<string, unknown> | undefined;
  if (typeof eventDelta?.text === 'string') return eventDelta.text;

  if (typeof data.text === 'string') return data.text;
  if (typeof data.content === 'string') return data.content;

  const part = data.part as Record<string, unknown> | undefined;
  if (typeof part?.text === 'string') return part.text;

  const msg = data.message as Record<string, unknown> | undefined;
  if (typeof msg?.content === 'string') return msg.content;
  if (Array.isArray(msg?.content)) {
    const joined = msg.content
      .filter(
        (b): b is Record<string, unknown> =>
          typeof b === 'object' && b !== null && (b.type === 'text' || typeof b.text === 'string')
      )
      .map((b) => String(b.text ?? ''))
      .join('');
    if (joined) return joined;
  }

  if (typeof data.result === 'string') return data.result;
  if (typeof data.output === 'string') return data.output;
  return '';
}

function extractUsageFromJsonRecord(data: Record<string, unknown>): {
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
} {
  const usage = (data.usage as Record<string, unknown> | undefined) ?? data;
  const inputTokens =
    typeof usage.input_tokens === 'number'
      ? usage.input_tokens
      : typeof usage.inputTokens === 'number'
        ? usage.inputTokens
        : undefined;
  const outputTokens =
    typeof usage.output_tokens === 'number'
      ? usage.output_tokens
      : typeof usage.outputTokens === 'number'
        ? usage.outputTokens
        : undefined;
  const costUsd =
    typeof data.total_cost_usd === 'number'
      ? data.total_cost_usd
      : typeof data.costUsd === 'number'
        ? data.costUsd
        : undefined;
  return { inputTokens, outputTokens, costUsd };
}

export class GenericCliAdapter implements AgentAdapter {
  readonly kind = 'generic-cli' as const;

  async healthCheck(
    executablePath: string,
    profile?: AgentProfile
  ): Promise<AgentProfile['health']> {
    const checkedAt = new Date().toISOString();
    const resolved = await resolveExecutable(executablePath);
    if (!resolved) {
      return {
        status: 'missing',
        detail: `未找到可执行文件: ${executablePath}`,
        checkedAt,
      };
    }

    const versionArgs = splitArgsTemplate(profile?.customCli?.versionArgs || '--version');
    const probe = await runVersionProbe(resolved, versionArgs.length > 0 ? versionArgs : ['--version']);
    return {
      status: 'ready',
      version: probe.version || path.basename(resolved),
      detail: resolved,
      checkedAt,
    };
  }

  async buildInvocation(ctx: AdapterBuildContext): Promise<InvocationSpec> {
    const resolved =
      (await resolveExecutable(ctx.profile.executablePath)) ?? ctx.profile.executablePath;
    const cfg: CustomCliConfig = {
      ...DEFAULT_CUSTOM_CLI,
      ...(ctx.profile.customCli ?? {}),
    };

    const fullPrompt = ctx.briefPath
      ? `请先阅读上下文简报文件（仅允许查阅此文件，不要尝试读取其他隔离节点目录）：${ctx.briefPath}\n\n${ctx.prompt}`
      : ctx.prompt;

    const activeModel = ctx.node.modelOverride?.trim() || ctx.profile.defaultModel?.trim() || '';
    const tempFilesToCleanup: string[] = [];
    let promptFilePath = '';

    if (cfg.promptMode === 'file' || cfg.argsTemplate.includes('{{promptFile}}')) {
      const runtimeRoot = ctx.runtimeDir ?? ctx.execution.workspacePath;
      await fs.mkdir(runtimeRoot, { recursive: true });
      promptFilePath = path.join(runtimeRoot, `.am_prompt_${ctx.execution.id}.md`);
      await fs.writeFile(promptFilePath, fullPrompt, 'utf8');
      tempFilesToCleanup.push(promptFilePath);
    }

    const vars = {
      prompt: fullPrompt,
      promptFile: promptFilePath,
      cwd: ctx.execution.workspacePath,
      model: activeModel,
    };

    const args = splitArgsTemplate(cfg.argsTemplate).map((tok) => replacePlaceholders(tok, vars));

    if (
      activeModel &&
      cfg.modelArgsTemplate.trim() &&
      !cfg.argsTemplate.includes('{{model}}')
    ) {
      const modelArgs = splitArgsTemplate(cfg.modelArgsTemplate).map((tok) =>
        replacePlaceholders(tok, vars)
      );
      args.push(...modelArgs);
    }

    if (cfg.promptMode === 'arg' && !cfg.argsTemplate.includes('{{prompt}}')) {
      args.push(fullPrompt);
    } else if (cfg.promptMode === 'file' && !cfg.argsTemplate.includes('{{promptFile}}')) {
      args.push(promptFilePath);
    }

    if (ctx.profile.extraArgs?.length) {
      args.push(...ctx.profile.extraArgs);
    }

    return {
      command: resolved,
      args,
      cwd: ctx.execution.workspacePath,
      env: ctx.profile.env ?? {},
      stdinPrompt: cfg.promptMode === 'stdin' ? fullPrompt : undefined,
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
    return {
      command: resolved,
      args: [...(ctx.profile.extraArgs ?? [])],
      cwd: ctx.cwd,
      env: ctx.profile.env ?? {},
    };
  }

  parseLine(
    line: string,
    meta: { runId: string; nodeId: string },
    profile?: AgentProfile
  ): UnifiedAgentEvent | null {
    const outputMode = profile?.customCli?.outputMode ?? 'plain-text';
    const timestamp = new Date().toISOString();

    if (outputMode === 'plain-text') {
      return {
        timestamp,
        ...meta,
        type: 'text_delta',
        payload: { text: line + '\n' },
      };
    }

    const trimmed = line.trim();
    if (!trimmed) return null;
    if (!trimmed.startsWith('{')) {
      return {
        timestamp,
        ...meta,
        type: 'text_delta',
        payload: { text: trimmed + '\n' },
      };
    }

    try {
      const data = JSON.parse(trimmed) as Record<string, unknown>;
      const type = String(data.type ?? '');
      const text = extractTextFromJsonRecord(data);
      const usage = extractUsageFromJsonRecord(data);
      const hasUsage =
        usage.inputTokens !== undefined ||
        usage.outputTokens !== undefined ||
        usage.costUsd !== undefined;

      if (type === 'tool_use' || type === 'tool_call') {
        return { timestamp, ...meta, type: 'tool_call', payload: data };
      }

      if (type === 'tool_result') {
        return { timestamp, ...meta, type: 'tool_result', payload: data };
      }

      if (type === 'error' || typeof data.error === 'string') {
        return { timestamp, ...meta, type: 'error', payload: data };
      }

      if ((type === 'result' || type === 'completed' || type === 'done') && (text || hasUsage)) {
        return {
          timestamp,
          ...meta,
          type: 'completed',
          payload: {
            ...(text ? { resultText: text } : {}),
            ...usage,
          },
        };
      }

      if (text) {
        return {
          timestamp,
          ...meta,
          type: 'text_delta',
          payload: { text },
        };
      }

      if (hasUsage) {
        return {
          timestamp,
          ...meta,
          type: 'usage',
          payload: usage,
        };
      }

      if (type || data.event || data.status || data.message) {
        return {
          timestamp,
          ...meta,
          type: 'status',
          payload: data,
        };
      }

      return null;
    } catch {
      return {
        timestamp,
        ...meta,
        type: 'text_delta',
        payload: { text: trimmed + '\n' },
      };
    }
  }

  async cancel(pid: number): Promise<void> {
    await killProcessTree(pid);
  }
}
