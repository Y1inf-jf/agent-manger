import fs from 'node:fs/promises';
import type { AgentProfile, ModelOption, UnifiedAgentEvent } from '@agent-manager/shared';
import type {
  AdapterBuildContext,
  AdapterRunResult,
  AgentAdapter,
  InteractiveLaunchSpec,
  InvocationSpec,
} from './types.js';

const MOCK_INTERACTIVE_SCRIPT = `
const readline = require('node:readline');
const model = process.env.MOCK_MODEL || 'mock-pro';
process.stdout.write('\\x1b]0;Mock CLI Ready\\x07');
process.stdout.write('\\x1b[36m[Mock CLI · ' + model + ']\\x1b[0m 交互终端已就绪，直接输入指令回车即可测试。\\r\\n> ');
const rl = readline.createInterface({ input: process.stdin, terminal: false });
rl.on('line', (line) => {
  const text = String(line || '').trim();
  if (!text) {
    process.stdout.write('> ');
    return;
  }
  process.stdout.write('\\x1b]0;⠋ Mock CLI working\\x07');
  process.stdout.write('\\r\\n\\x1b[90m[mock] 正在处理指令...\\x1b[0m\\r\\n');
  setTimeout(() => {
    process.stdout.write('\\x1b[32m[Mock 回复]\\x1b[0m 已收到: ' + text + '\\r\\n');
    process.stdout.write('\\x1b]0;Mock CLI Ready\\x07');
    process.stdout.write('> ');
  }, 60);
});
`;

const MOCK_MODELS: ModelOption[] = [
  { id: 'mock-pro', label: 'Mock Pro (模拟强模型)' },
  { id: 'mock-fast', label: 'Mock Fast (模拟快模型)' },
];

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Aborted'));
      return;
    }
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(t);
      reject(new Error('Aborted'));
    }, { once: true });
  });
}

export class MockAdapter implements AgentAdapter {
  readonly kind = 'mock' as const;

  async healthCheck(_executablePath: string): Promise<AgentProfile['health']> {
    return {
      status: 'ready',
      version: 'mock-sim-1.0 (零消耗调试)',
      detail: '内置确定性模拟器，适合验证隔离、路由与止损规则',
      checkedAt: new Date().toISOString(),
    };
  }

  async listModels(): Promise<ModelOption[]> {
    return MOCK_MODELS;
  }

  async buildInvocation(ctx: AdapterBuildContext): Promise<InvocationSpec> {
    return {
      command: 'mock',
      args: [],
      cwd: ctx.execution.workspacePath,
      env: {},
      tempFilesToCleanup: [],
    };
  }

  async buildInteractiveInvocation(ctx: {
    profile: AgentProfile;
    cwd: string;
    modelOverride?: string;
  }): Promise<InteractiveLaunchSpec> {
    const model = ctx.modelOverride?.trim() || ctx.profile.defaultModel?.trim() || 'mock-pro';
    return {
      command: process.execPath,
      args: ['-e', MOCK_INTERACTIVE_SCRIPT],
      cwd: ctx.cwd,
      env: {
        MOCK_MODEL: model,
        ...(ctx.profile.env ?? {}),
      },
    };
  }

  parseLine(): UnifiedAgentEvent | null {
    return null;
  }

  async runSimulated(
    ctx: AdapterBuildContext,
    emit: (event: UnifiedAgentEvent) => void,
    signal: AbortSignal
  ): Promise<AdapterRunResult> {
    const meta = { runId: ctx.execution.runId, nodeId: ctx.node.id };
    const now = () => new Date().toISOString();
    const activeModel = ctx.node.modelOverride?.trim() || ctx.profile.defaultModel?.trim() || 'mock-pro';

    emit({
      timestamp: now(),
      ...meta,
      type: 'status',
      payload: {
        message: `[${ctx.profile.name} / ${activeModel}] 已在隔离目录启动 (Round ${ctx.execution.round})`,
      },
    });

    await sleep(180, signal);

    let briefContent = '';
    if (ctx.briefPath) {
      try {
        briefContent = await fs.readFile(ctx.briefPath, 'utf8');
      } catch {
        briefContent = '';
      }
    }

    const injectedCount = ctx.execution.injectedSources.length;
    const blockedCount = ctx.execution.blockedSources.length;

    let body = '';
    if (ctx.node.kind === 'aggregator') {
      body = [
        `### 综合对比与最终决策（${ctx.node.title}）`,
        '',
        `- **上下文接收情况**：已接收 ${injectedCount} 份上游结论，已屏蔽 ${blockedCount} 项无关过程信息。`,
        '- **差异对比**：',
        '  - 方案 A（架构与模块边界优先）：核心模块解耦清晰，适合后续扩展多端同步与插件化能力。',
        '  - 方案 B（风险与边界鲁棒性优先）：在离线冲突解决、幂等重试与限流止损上更稳健。',
        '- **综合落地建议**：采用方案 A 的分层边界作为主骨架，并强制引入方案 B 的冲突检测与状态机校验门禁。',
        '',
        briefContent
          ? `> 已汇总的上游产物摘录长度：${briefContent.length} 字符`
          : '> 未检测到上游产物输入',
      ].join('\n');
    } else if (ctx.node.kind === 'gate') {
      const shouldFailFirstRound =
        ctx.execution.round === 1 && !ctx.prompt.includes('[PASS_DIRECTLY]');
      if (shouldFailFirstRound) {
        body = [
          `### 独立盲审报告（Round ${ctx.execution.round}）`,
          '',
          `- **隔离说明**：盲审模式已屏蔽上游中间推理，仅基于交付结论审查（接收 ${injectedCount} 份结论，屏蔽 ${blockedCount} 项过程）。`,
          '- **发现问题**：',
          '  1. `[critical]` 缺少并发冲突时的回滚与幂等处理说明；',
          '  2. `[medium]` 边界超时后的降级提示还不够明确。',
          '',
          'VERDICT: FAIL',
        ].join('\n');
      } else {
        body = [
          `### 独立盲审报告（Round ${ctx.execution.round}）`,
          '',
          '- **复审结论**：已补充并发幂等策略与降级提示，达到可上线标准。',
          '',
          'VERDICT: PASS',
        ].join('\n');
      }
    } else if (ctx.node.id.includes('b') || ctx.node.title.includes('B')) {
      body = [
        `### ${ctx.node.title}（${ctx.profile.name} 独立盲写）`,
        '',
        `- **隔离确认**：当前仅可见自身目标（注入 ${injectedCount} 项，屏蔽 ${blockedCount} 个并行节点）。`,
        '- **核心思路（视角 B - 稳定性与风险控制）**：',
        '  1. 先定义局部状态机与冲突合并规则，确保并发写操作可回滚；',
        '  2. 引入自动化验证门禁与预算熔断，避免边缘异常无限重试；',
        '  3. 优先通过结构化产物接口交付，不依赖隐式全局状态。',
      ].join('\n');
    } else {
      body = [
        `### ${ctx.node.title}（${ctx.profile.name}）`,
        '',
        `- **隔离确认**：当前上下文注入 ${injectedCount} 项，屏蔽 ${blockedCount} 项。`,
        '- **核心方案（视角 A - 架构清晰与快速迭代）**：',
        '  1. 将系统拆分为核心调度内核、统一适配层与轻量交互面板；',
        '  2. 明确每个子任务的输入边界、验收指标与独立工作目录；',
        '  3. 完成核心链路闭环后，再逐步打开高阶可观测与规则沉淀。',
      ].join('\n');
    }

    const chunks = body.match(/.{1,60}/gs) ?? [body];
    for (const chunk of chunks) {
      await sleep(50, signal);
      emit({
        timestamp: now(),
        ...meta,
        type: 'text_delta',
        payload: { text: chunk },
      });
    }

    const usage = {
      inputTokens: 420 + injectedCount * 180,
      outputTokens: 310,
      costUsd: 0,
    };

    emit({
      timestamp: now(),
      ...meta,
      type: 'completed',
      payload: { resultText: body, ...usage },
    });

    return {
      exitCode: 0,
      outputText: body,
      usage,
    };
  }

  async cancel(): Promise<void> {
    // AbortSignal handles cancellation
  }
}
