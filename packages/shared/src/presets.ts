import type {
  AgentProfile,
  ContextEdge,
  ContextSharePolicy,
  TaskNode,
  WorkflowGraph,
} from './schema.js';

export type HumanContextPresetKey =
  | 'blind'
  | 'conclusion_on_done'
  | 'summary_on_done'
  | 'full_process';

export interface HumanContextPreset {
  key: HumanContextPresetKey;
  badge: string;
  label: string;
  description: string;
  policy: ContextSharePolicy;
}

export const HUMAN_CONTEXT_PRESETS: Record<HumanContextPresetKey, HumanContextPreset> = {
  blind: {
    key: 'blind',
    badge: '🔒 互相隔离',
    label: '互相隔离（不传递上下文）',
    description: '各干各的，互不可见，防止先入为主带偏思考',
    policy: {
      shareMode: 'isolated',
      timing: 'on_start',
      filter: { stripToolOutputs: true },
    },
  },
  conclusion_on_done: {
    key: 'conclusion_on_done',
    badge: '📄 完成后仅交接结论',
    label: '完成后仅交接结论',
    description: '上游全部完成后，只递交最终产物，隐藏中间废话',
    policy: {
      shareMode: 'artifact_only',
      timing: 'on_all_upstream_done',
      filter: { stripToolOutputs: true, maxTokens: 4000 },
    },
  },
  summary_on_done: {
    key: 'summary_on_done',
    badge: '📝 完成后交接摘要',
    label: '完成后交接摘要',
    description: '上游全部完成后，只传递精炼摘要以节省 Token',
    policy: {
      shareMode: 'summary',
      timing: 'on_all_upstream_done',
      filter: { stripToolOutputs: true, maxTokens: 1500 },
    },
  },
  full_process: {
    key: 'full_process',
    badge: '📂 共享全过程',
    label: '共享全过程输出',
    description: '把上游完整记录与输出一并交给下游参考',
    policy: {
      shareMode: 'full_trace',
      timing: 'on_start',
      filter: { stripToolOutputs: false },
    },
  },
};

export function humanPresetKeyToPolicy(key: HumanContextPresetKey): ContextSharePolicy {
  return structuredClone(HUMAN_CONTEXT_PRESETS[key].policy);
}

export function policyToHumanPresetKey(policy: ContextSharePolicy): HumanContextPresetKey {
  if (policy.shareMode === 'isolated') return 'blind';
  if (policy.shareMode === 'summary') return 'summary_on_done';
  if (policy.shareMode === 'full_trace') return 'full_process';
  return 'conclusion_on_done';
}

export interface PlaybookMeta {
  id: 'dual-blind' | 'build-blind-review' | 'decompose-dispatch';
  icon: string;
  name: string;
  tagline: string;
  description: string;
}

export const PLAYBOOK_TEMPLATES: PlaybookMeta[] = [
  {
    id: 'dual-blind',
    icon: '🎭',
    name: '双盲竞赛',
    tagline: '独立出方案 → 汇聚对比',
    description: '两个 Agent 在隔离上下文下各自独立产出方案，完成后只把最终结论汇聚给第 3 个 Agent 做对比综合。',
  },
  {
    id: 'decompose-dispatch',
    icon: '🔀',
    name: '智能拆解 + 指派',
    tagline: 'Agent 拆解 → 你指派 → 沉淀为 Skill',
    description: '先由 Planner 把模糊目标拆成子任务，你来指定指派给谁、是否隔离，下次可一键自动拆解指派。',
  },
  {
    id: 'build-blind-review',
    icon: '🛠️',
    name: '执行 + 独立盲审',
    tagline: '干活 → 盲审 → 超轮次自动止损',
    description: '由一个 Agent 完成核心工作，另一个 Agent 在屏蔽过程日志的情况下独立盲审，最多返修 2 轮。',
  },
];

function pickDefaultProfile(profiles: AgentProfile[], preferAdapters: string[]): string {
  const readyProfiles = profiles.filter((p) => p.enabled && p.health.status === 'ready');
  const pool = readyProfiles.length > 0 ? readyProfiles : profiles.filter((p) => p.enabled);
  for (const adapter of preferAdapters) {
    const match = pool.find((p) => p.adapter === adapter);
    if (match) return match.id;
  }
  return pool[0]?.id ?? 'mock-default';
}

export function buildPlaybookGraph(params: {
  playbookId: PlaybookMeta['id'];
  goal: string;
  repoRoot: string;
  profiles: AgentProfile[];
  overrides?: {
    agentA?: string;
    agentB?: string;
    aggregator?: string;
    reviewer?: string;
    maxRounds?: number;
  };
}): WorkflowGraph {
  const now = new Date().toISOString();
  const { playbookId, goal, repoRoot, profiles, overrides } = params;
  const graphId = `graph_${Date.now().toString(36)}`;

  const profileA =
    overrides?.agentA ?? pickDefaultProfile(profiles, ['mock', 'claude-code', 'opencode', 'zcode']);
  const profileB =
    overrides?.agentB ?? pickDefaultProfile(profiles, ['mock', 'opencode', 'zcode', 'claude-code']);
  const profileAgg =
    overrides?.aggregator ?? pickDefaultProfile(profiles, ['mock', 'antigravity-cli', 'claude-code']);
  const profileRev =
    overrides?.reviewer ?? pickDefaultProfile(profiles, ['mock', 'zcode', 'claude-code']);

  if (playbookId === 'dual-blind') {
    const nodes: TaskNode[] = [
      {
        id: 'blind_a',
        kind: 'agent',
        title: '独立方案 A',
        taskType: 'architecture',
        promptTemplate: `针对以下目标独立提出一套完整实施方案，列出核心架构、权衡点与落地步骤：\n\n${goal}`,
        assignedProfileId: profileA,
        workspaceMode: 'isolated-dir',
        position: { x: 80, y: 70 },
      },
      {
        id: 'blind_b',
        kind: 'agent',
        title: '独立方案 B',
        taskType: 'architecture',
        promptTemplate: `针对以下目标独立提出一套不同视角的实施方案，重点考虑边界风险与可扩展性：\n\n${goal}`,
        assignedProfileId: profileB,
        workspaceMode: 'isolated-dir',
        position: { x: 80, y: 270 },
      },
      {
        id: 'aggregator',
        kind: 'aggregator',
        title: '汇聚对比与综合决策',
        taskType: 'synthesis',
        promptTemplate: `你已收到多份在隔离上下文下独立产出的方案。\n请对比各自优缺点、冲突假设与风险，并给出一份融合双方长处的最终可执行方案：\n\n原始目标：${goal}`,
        assignedProfileId: profileAgg,
        workspaceMode: 'isolated-dir',
        position: { x: 460, y: 170 },
      },
    ];

    const edges: ContextEdge[] = [
      {
        id: 'e_a_agg',
        sourceNodeId: 'blind_a',
        targetNodeId: 'aggregator',
        edgeKind: 'context_flow',
        policy: humanPresetKeyToPolicy('conclusion_on_done'),
      },
      {
        id: 'e_b_agg',
        sourceNodeId: 'blind_b',
        targetNodeId: 'aggregator',
        edgeKind: 'context_flow',
        policy: humanPresetKeyToPolicy('conclusion_on_done'),
      },
    ];

    return {
      id: graphId,
      name: '双盲竞赛：独立方案 → 汇聚对比',
      description: goal,
      repoRoot,
      playbookId,
      nodes,
      edges,
      globalStopLoss: {
        maxRounds: overrides?.maxRounds ?? 2,
        maxBudgetUsd: 5,
        onExceed: 'pause_for_human',
      },
      createdAt: now,
      updatedAt: now,
    };
  }

  if (playbookId === 'build-blind-review') {
    const maxRounds = overrides?.maxRounds ?? 2;
    const nodes: TaskNode[] = [
      {
        id: 'worker',
        kind: 'agent',
        title: '核心执行节点',
        taskType: 'implementation',
        promptTemplate: `请完成以下目标的实现/输出，并给出清晰的交付说明与自检结论：\n\n${goal}`,
        assignedProfileId: profileA,
        workspaceMode: 'git-worktree',
        stopLoss: { maxRounds, onExceed: 'pause_for_human' },
        position: { x: 100, y: 160 },
      },
      {
        id: 'blind_reviewer',
        kind: 'gate',
        title: '独立盲审门禁',
        taskType: 'review',
        promptTemplate: `请以独立盲审者身份严格审查上游最终产出。你看不到上游中间思考过程，请基于客观标准检查缺陷。\n在输出末尾必须明确给出：VERDICT: PASS 或 VERDICT: FAIL。\n\n原始目标：${goal}`,
        assignedProfileId: profileRev,
        workspaceMode: 'isolated-dir',
        gateConfig: {
          type: 'blind_review',
          reviewerProfileId: profileRev,
          isolateUpstreamReasoning: true,
          passCriteria: '无严重逻辑漏洞、边界缺失或实现错误',
        },
        stopLoss: { maxRounds, onExceed: 'pause_for_human' },
        position: { x: 460, y: 160 },
      },
    ];

    const edges: ContextEdge[] = [
      {
        id: 'e_worker_review',
        sourceNodeId: 'worker',
        targetNodeId: 'blind_reviewer',
        edgeKind: 'review_loop',
        policy: {
          shareMode: 'artifact_only',
          timing: 'on_all_upstream_done',
          filter: { stripToolOutputs: true, maxTokens: 4000 },
          loopGuard: { maxRounds, blockOnlySeverity: 'critical' },
        },
      },
    ];

    return {
      id: graphId,
      name: '执行 + 独立盲审（带止损）',
      description: goal,
      repoRoot,
      playbookId,
      nodes,
      edges,
      globalStopLoss: {
        maxRounds,
        maxBudgetUsd: 5,
        onExceed: 'pause_for_human',
      },
      createdAt: now,
      updatedAt: now,
    };
  }

  return {
    id: graphId,
    name: '智能拆解 + 指派工作流',
    description: goal,
    repoRoot,
    playbookId: 'decompose-dispatch',
    nodes: [],
    edges: [],
    globalStopLoss: {
      maxRounds: overrides?.maxRounds ?? 2,
      maxBudgetUsd: 5,
      onExceed: 'pause_for_human',
    },
    createdAt: now,
    updatedAt: now,
  };
}
