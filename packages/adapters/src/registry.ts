import type { AdapterKind, AgentProfile } from '@agent-manager/shared';
import { AntigravityCliAdapter } from './antigravity-cli.js';
import { ClaudeCodeAdapter } from './claude-code.js';
import { GenericCliAdapter } from './generic-cli.js';
import { MockAdapter } from './mock.js';
import { OpenCodeAdapter } from './opencode.js';
import type { AgentAdapter } from './types.js';
import { ZCodeAdapter } from './zcode.js';

const adapters = new Map<AdapterKind, AgentAdapter>([
  ['claude-code', new ClaudeCodeAdapter()],
  ['antigravity-cli', new AntigravityCliAdapter()],
  ['opencode', new OpenCodeAdapter()],
  ['zcode', new ZCodeAdapter()],
  ['generic-cli', new GenericCliAdapter()],
  ['mock', new MockAdapter()],
]);

export function getAdapter(kind: AdapterKind): AgentAdapter {
  return adapters.get(kind) ?? adapters.get('mock')!;
}

export function getDefaultAgentProfiles(): AgentProfile[] {
  return [
    {
      id: 'claude-default',
      name: 'Claude Code',
      adapter: 'claude-code',
      executablePath: 'claude',
      defaultModel: 'sonnet',
      availableModels: [
        { id: 'opus', label: 'Claude Opus (alias)' },
        { id: 'sonnet', label: 'Claude Sonnet (alias)' },
        { id: 'haiku', label: 'Claude Haiku (alias)' },
      ],
      supportsModelSelection: true,
      costTier: 'high',
      capabilities: ['planning', 'architecture', 'coding', 'review', 'synthesis'],
      defaultPermissionMode: 'accept-edits',
      maxConcurrency: 3,
      enabled: true,
      health: { status: 'missing' },
    },
    {
      id: 'opencode-default',
      name: 'OpenCode',
      adapter: 'opencode',
      executablePath: 'opencode',
      availableModels: [],
      supportsModelSelection: true,
      costTier: 'medium',
      capabilities: ['coding', 'architecture', 'research'],
      defaultPermissionMode: 'auto-approve',
      maxConcurrency: 3,
      enabled: true,
      health: { status: 'missing' },
    },
    {
      id: 'zcode-default',
      name: 'ZCode',
      adapter: 'zcode',
      executablePath: 'zcode',
      availableModels: [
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
      ],
      supportsModelSelection: true,
      costTier: 'low',
      capabilities: ['coding', 'review', 'research'],
      defaultPermissionMode: 'auto-approve',
      maxConcurrency: 3,
      enabled: true,
      health: { status: 'missing' },
    },
    {
      id: 'agy-default',
      name: 'Antigravity CLI',
      adapter: 'antigravity-cli',
      executablePath: 'agy',
      availableModels: [],
      supportsModelSelection: true,
      costTier: 'high',
      capabilities: ['planning', 'coding', 'synthesis', 'review'],
      defaultPermissionMode: 'accept-edits',
      maxConcurrency: 2,
      enabled: true,
      health: { status: 'missing' },
    },
    {
      id: 'mock-default',
      name: 'Mock 模拟器（零成本调试）',
      adapter: 'mock',
      executablePath: 'mock',
      defaultModel: 'mock-pro',
      availableModels: [
        { id: 'mock-pro', label: 'Mock Pro (模拟强模型)' },
        { id: 'mock-fast', label: 'Mock Fast (模拟快模型)' },
      ],
      supportsModelSelection: true,
      costTier: 'low',
      capabilities: ['planning', 'architecture', 'coding', 'review', 'synthesis', 'research'],
      defaultPermissionMode: 'auto-approve',
      maxConcurrency: 10,
      enabled: true,
      health: {
        status: 'ready',
        version: 'mock-sim-1.0',
        detail: '内置零消耗模拟器，随时可用于测试隔离与编排链路',
      },
    },
  ];
}

export async function probeProfile(profile: AgentProfile): Promise<AgentProfile> {
  const adapter = getAdapter(profile.adapter);
  const health = await adapter.healthCheck(profile.executablePath, profile);
  let availableModels = profile.availableModels ?? [];
  if (health.status === 'ready' && adapter.listModels) {
    const discovered = await adapter.listModels(profile.executablePath);
    if (discovered.length > 0) {
      availableModels = discovered;
    }
  }
  return {
    ...profile,
    availableModels,
    supportsModelSelection: true,
    health,
  };
}

export async function probeAllProfiles(profiles: AgentProfile[]): Promise<AgentProfile[]> {
  return Promise.all(profiles.map((profile) => probeProfile(profile)));
}
