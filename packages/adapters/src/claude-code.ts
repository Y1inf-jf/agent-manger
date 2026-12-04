import type { AgentProfile, ModelOption, UnifiedAgentEvent } from '@agent-manager/shared';
import type {
  AdapterBuildContext,
  AgentAdapter,
  InteractiveLaunchSpec,
  InvocationSpec,
} from './types.js';
import { killProcessTree, resolveExecutable, runVersionProbe } from './windows-spawn.js';

const CLAUDE_DEFAULT_MODELS: ModelOption[] = [
  { id: 'opus', label: 'Claude Opus (alias)' },
  { id: 'sonnet', label: 'Claude Sonnet (alias)' },
  { id: 'haiku', label: 'Claude Haiku (alias)' },
];

export class ClaudeCodeAdapter implements AgentAdapter {
  readonly kind = 'claude-code' as const;

  async healthCheck(executablePath: string): Promise<AgentProfile['health']> {
    const checkedAt = new Date().toISOString();
    const probe = await runVersionProbe(executablePath, ['--version']);
    if (!probe.resolvedPath) {
      return {
        status: 'missing',
        detail: probe.error ?? '未找到 claude CLI',
        checkedAt,
      };
    }
    if (probe.error && !probe.version) {
      return {
        status: 'error',
        detail: probe.error,
        checkedAt,
      };
    }
    return {
      status: 'ready',
      version: probe.version,
      detail: probe.resolvedPath,
      checkedAt,
    };
  }

  async listModels(): Promise<ModelOption[]> {
    return CLAUDE_DEFAULT_MODELS;
  }

  async buildInvocation(ctx: AdapterBuildContext): Promise<InvocationSpec> {
    const resolved = (await resolveExecutable(ctx.profile.executablePath)) ?? ctx.profile.executablePath;
    const args: string[] = [
      '-p',
      '--output-format',
      'stream-json',
      '--verbose',
      '--include-partial-messages',
      '--no-session-persistence',
    ];

    const model = ctx.node.modelOverride?.trim() || ctx.profile.defaultModel?.trim();
    if (model) {
      args.push('--model', model);
    }

    const permMap: Record<AgentProfile['defaultPermissionMode'], string> = {
      plan: 'plan',
      'accept-edits': 'acceptEdits',
      guarded: 'dontAsk',
      'auto-approve': 'bypassPermissions',
    };
    args.push('--permission-mode', permMap[ctx.profile.defaultPermissionMode]);

    if (ctx.node.stopLoss?.maxBudgetUsd) {
      args.push('--max-budget-usd', String(ctx.node.stopLoss.maxBudgetUsd));
    }

    if (ctx.mcpConfigPath) {
      args.push('--strict-mcp-config', '--mcp-config', ctx.mcpConfigPath);
    }

    if (ctx.jsonSchema) {
      args.push('--json-schema', JSON.stringify(ctx.jsonSchema));
    }

    if (ctx.profile.extraArgs?.length) {
      args.push(...ctx.profile.extraArgs);
    }

    const fullPrompt = ctx.briefPath
      ? `请先阅读上下文简报文件（仅允许查阅此文件，不要尝试读取其他隔离节点目录）：${ctx.briefPath}\n\n${ctx.prompt}`
      : ctx.prompt;

    return {
      command: resolved,
      args,
      cwd: ctx.execution.workspacePath,
      env: ctx.profile.env ?? {},
      stdinPrompt: fullPrompt,
      tempFilesToCleanup: [],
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
    if (ctx.profile.defaultPermissionMode === 'auto-approve') {
      args.push('--permission-mode', 'bypassPermissions');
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
      env: ctx.profile.env ?? {},
    };
  }

  parseLine(line: string, meta: { runId: string; nodeId: string }): UnifiedAgentEvent | null {
    const trimmed = line.trim();
    if (!trimmed) return null;
    const timestamp = new Date().toISOString();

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

      if (type === 'stream_event' && typeof data.event === 'object' && data.event !== null) {
        const inner = data.event as Record<string, unknown>;
        if (inner.type === 'content_block_delta' && typeof inner.delta === 'object' && inner.delta !== null) {
          const delta = inner.delta as Record<string, unknown>;
          if (typeof delta.text === 'string') {
            return { timestamp, ...meta, type: 'text_delta', payload: { text: delta.text } };
          }
          if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') {
            return {
              timestamp,
              ...meta,
              type: 'status',
              payload: { step_type: 'thinking', thinking: delta.thinking },
            };
          }
        }
        if (inner.type === 'content_block_start' && typeof inner.content_block === 'object' && inner.content_block !== null) {
          const block = inner.content_block as Record<string, unknown>;
          if (block.type === 'tool_use') {
            return {
              timestamp,
              ...meta,
              type: 'tool_call',
              payload: {
                id: block.id,
                name: block.name,
                state: 'RUNNING',
              },
            };
          }
          if (block.type === 'thinking') {
            return {
              timestamp,
              ...meta,
              type: 'status',
              payload: { step_type: 'thinking', thinking: typeof block.thinking === 'string' ? block.thinking : '' },
            };
          }
        }
      }

      if (type === 'assistant' && typeof data.message === 'object' && data.message !== null) {
        const msg = data.message as Record<string, unknown>;
        if (Array.isArray(msg.content)) {
          const textParts = msg.content
            .filter((b): b is Record<string, unknown> => typeof b === 'object' && b !== null && b.type === 'text')
            .map((b) => String(b.text ?? ''));
          const toolUses = msg.content
            .filter((b): b is Record<string, unknown> => typeof b === 'object' && b !== null && b.type === 'tool_use')
            .map((b) => ({ id: b.id, name: b.name, input: b.input }));
          const thinkingParts = msg.content
            .filter((b): b is Record<string, unknown> => typeof b === 'object' && b !== null && b.type === 'thinking')
            .map((b) => String(b.thinking ?? ''))
            .filter(Boolean);

          if (textParts.length > 0) {
            return {
              timestamp,
              ...meta,
              type: 'text_delta',
              payload: {
                text: textParts.join('\n'),
                isSnapshot: true,
                ...(toolUses.length > 0 ? { toolUses } : {}),
              },
            };
          }
          if (toolUses.length > 0) {
            return {
              timestamp,
              ...meta,
              type: 'tool_call',
              payload: {
                ...toolUses[0],
                state: 'RUNNING',
                toolUses,
              },
            };
          }
          if (thinkingParts.length > 0) {
            return {
              timestamp,
              ...meta,
              type: 'status',
              payload: { step_type: 'thinking', thinking: thinkingParts.join('\n') },
            };
          }
        }
      }

      if (type === 'user' && typeof data.message === 'object' && data.message !== null) {
        const msg = data.message as Record<string, unknown>;
        if (Array.isArray(msg.content)) {
          const toolResults = msg.content.filter(
            (b): b is Record<string, unknown> => typeof b === 'object' && b !== null && b.type === 'tool_result'
          );
          if (toolResults.length > 0) {
            const first = toolResults[0];
            let outputText = '';
            if (typeof first.content === 'string') {
              outputText = first.content;
            } else if (Array.isArray(first.content)) {
              outputText = first.content
                .map((item) => {
                  if (typeof item === 'string') return item;
                  if (typeof item === 'object' && item !== null && typeof (item as Record<string, unknown>).text === 'string') {
                    return String((item as Record<string, unknown>).text);
                  }
                  return JSON.stringify(item);
                })
                .join('\n');
            } else if (first.content !== undefined) {
              outputText = JSON.stringify(first.content);
            }
            return {
              timestamp,
              ...meta,
              type: 'tool_result',
              payload: {
                tool_use_id: first.tool_use_id,
                is_error: Boolean(first.is_error),
                output: outputText.slice(0, 1600),
              },
            };
          }
        }
      }

      if (type === 'result') {
        const usageObj = typeof data.usage === 'object' && data.usage !== null ? (data.usage as Record<string, unknown>) : {};
        return {
          timestamp,
          ...meta,
          type: 'completed',
          payload: {
            resultText: typeof data.result === 'string' ? data.result : '',
            costUsd: typeof data.total_cost_usd === 'number' ? data.total_cost_usd : undefined,
            inputTokens: typeof usageObj.input_tokens === 'number' ? usageObj.input_tokens : undefined,
            cachedReadTokens:
              typeof usageObj.cache_read_input_tokens === 'number'
                ? usageObj.cache_read_input_tokens
                : undefined,
            outputTokens: typeof usageObj.output_tokens === 'number' ? usageObj.output_tokens : undefined,
            isError: Boolean(data.is_error),
            error: typeof data.error === 'string' ? data.error : undefined,
            stopReason: typeof data.subtype === 'string' ? data.subtype : undefined,
          },
        };
      }

      if (type === 'error' || typeof data.error === 'string') {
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
