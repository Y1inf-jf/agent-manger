import fs from 'node:fs/promises';
import path from 'node:path';
import { getAdapter, spawnCliProcess } from '@agent-manager/adapters';
import {
  humanPresetKeyToPolicy,
  type AgentProfile,
  type ContextEdge,
  type DispatchSkill,
  type TaskNode,
  type WorkflowGraph,
} from '@agent-manager/shared';
import { z } from 'zod';
import { renderSkillMarkdown } from './db.js';

export function matchSkillByGoal(goal: string, skills: DispatchSkill[]): DispatchSkill | null {
  const lower = goal.toLowerCase();
  let best: { skill: DispatchSkill; score: number } | null = null;
  for (const skill of skills) {
    let score = 0;
    for (const kw of skill.triggerKeywords) {
      if (kw && lower.includes(kw.toLowerCase())) {
        score += 1;
      }
    }
    if (score > 0 && (!best || score > best.score)) {
      best = { skill, score };
    }
  }
  return best?.skill ?? null;
}

function pickProfileForTaskType(
  taskType: string,
  profiles: AgentProfile[],
  skill?: DispatchSkill | null
): { profileId: string; modelOverride?: string; assignedBySkill?: string } {
  const availableIds = new Set(profiles.map((p) => p.id));

  if (skill) {
    const rule = skill.routingRules.find((r) => r.taskType === taskType);
    if (rule && availableIds.has(rule.targetProfileId)) {
      return {
        profileId: rule.targetProfileId,
        modelOverride: rule.modelOverride,
        assignedBySkill: skill.name,
      };
    }
  }

  const ready = profiles.filter((p) => p.enabled && p.health.status === 'ready');
  const pool = ready.length > 0 ? ready : profiles.filter((p) => p.enabled);

  const byCapability = pool.find(
    (p) => p.adapter !== 'mock' && p.capabilities.includes(taskType)
  );
  if (byCapability) return { profileId: byCapability.id };

  const nonMock = pool.find((p) => p.adapter !== 'mock');
  return { profileId: nonMock?.id ?? pool[0]?.id ?? 'mock-default' };
}

export async function decomposeGoal(params: {
  goal: string;
  repoRoot: string;
  plannerProfile: AgentProfile;
  availableProfiles: AgentProfile[];
  skill?: DispatchSkill | null;
  allSkills?: DispatchSkill[];
}): Promise<{
  graph: WorkflowGraph;
  matchedSkill: DispatchSkill | null;
  plannerUsed: string;
}> {
  const { goal, repoRoot, plannerProfile, availableProfiles, allSkills = [] } = params;
  const activeSkill = params.skill ?? matchSkillByGoal(goal, allSkills);
  const now = new Date().toISOString();
  const graphId = `graph_${Date.now().toString(36)}`;

  let rawSubtasks: Array<{
    id: string;
    kind: TaskNode['kind'];
    title: string;
    taskType: string;
    promptTemplate: string;
    workspaceMode: TaskNode['workspaceMode'];
    dependsOn: string[];
  }> | null = null;

  if (plannerProfile.adapter !== 'mock' && plannerProfile.health.status === 'ready') {
    rawSubtasks = await tryRealPlannerCli(goal, plannerProfile, activeSkill);
  }

  if (!rawSubtasks || rawSubtasks.length === 0) {
    rawSubtasks = buildStructuredSubtasks(goal, activeSkill);
  }

  const nodes: TaskNode[] = [];
  const edges: ContextEdge[] = [];

  rawSubtasks.forEach((item, idx) => {
    const isParallelTrack = item.dependsOn.length === 0;
    const row = isParallelTrack ? idx : Math.max(0, idx - 1);
    const col = item.dependsOn.length === 0 ? 0 : 1;
    const assignment = pickProfileForTaskType(item.taskType, availableProfiles, activeSkill);

    nodes.push({
      id: item.id,
      kind: item.kind,
      title: item.title,
      taskType: item.taskType,
      promptTemplate: item.promptTemplate,
      assignedProfileId: assignment.profileId,
      modelOverride: assignment.modelOverride,
      assignedBySkill: assignment.assignedBySkill,
      workspaceMode: item.workspaceMode,
      position: { x: 90 + col * 380, y: 70 + row * 175 },
    });
  });

  const nodeMap = new Map(nodes.map((n) => [n.id, n]));
  for (const item of rawSubtasks) {
    for (const srcId of item.dependsOn) {
      const srcNode = nodeMap.get(srcId);
      const tgtNode = nodeMap.get(item.id);
      if (!srcNode || !tgtNode) continue;

      const skillContextRule = activeSkill?.contextRules.find(
        (c) => c.fromTaskType === srcNode.taskType && c.toTaskType === tgtNode.taskType
      );

      edges.push({
        id: `e_${srcId}_${item.id}`,
        sourceNodeId: srcId,
        targetNodeId: item.id,
        edgeKind: 'context_flow',
        policy: skillContextRule
          ? structuredClone(skillContextRule.policy)
          : humanPresetKeyToPolicy('conclusion_on_done'),
      });
    }
  }

  const graph: WorkflowGraph = {
    id: graphId,
    name: activeSkill ? `拆解工作流 · ${activeSkill.name}` : '智能拆解 + 指派工作流',
    description: goal,
    repoRoot,
    playbookId: 'decompose-dispatch',
    skillId: activeSkill?.id,
    nodes,
    edges,
    globalStopLoss: activeSkill?.defaultStopLoss ?? {
      maxRounds: 2,
      maxBudgetUsd: 5,
      onExceed: 'pause_for_human',
    },
    createdAt: now,
    updatedAt: now,
  };

  return {
    graph,
    matchedSkill: activeSkill,
    plannerUsed: plannerProfile.name,
  };
}

function buildStructuredSubtasks(
  goal: string,
  skill?: DispatchSkill | null
): Array<{
  id: string;
  kind: TaskNode['kind'];
  title: string;
  taskType: string;
  promptTemplate: string;
  workspaceMode: TaskNode['workspaceMode'];
  dependsOn: string[];
}> {
  if (skill && skill.subtaskTemplates.length > 0) {
    const parallelIds: string[] = [];
    const results: Array<{
      id: string;
      kind: TaskNode['kind'];
      title: string;
      taskType: string;
      promptTemplate: string;
      workspaceMode: TaskNode['workspaceMode'];
      dependsOn: string[];
    }> = [];

    skill.subtaskTemplates.forEach((tpl, index) => {
      const isAggregator = tpl.taskType === 'synthesis' || tpl.taskType === 'review';
      const id = `task_${tpl.roleKey || index + 1}`;
      if (!isAggregator) {
        parallelIds.push(id);
      }
      results.push({
        id,
        kind: tpl.taskType === 'synthesis' ? 'aggregator' : tpl.taskType === 'review' ? 'gate' : 'agent',
        title: tpl.titlePattern,
        taskType: tpl.taskType,
        promptTemplate: `${tpl.promptHint}\n\n目标：${goal}`,
        workspaceMode: tpl.workspaceMode,
        dependsOn: isAggregator ? [...parallelIds] : [],
      });
    });
    return results;
  }

  const isCodeGoal = /代码|实现|开发|接口|api|frontend|backend|重构|bug|项目/i.test(goal);
  if (isCodeGoal) {
    return [
      {
        id: 'task_arch',
        kind: 'agent',
        title: '核心架构与接口定义',
        taskType: 'architecture',
        promptTemplate: `请为以下目标设计模块边界、数据模型与关键接口契约：\n\n${goal}`,
        workspaceMode: 'isolated-dir',
        dependsOn: [],
      },
      {
        id: 'task_impl',
        kind: 'agent',
        title: '核心功能实现（隔离分支）',
        taskType: 'coding',
        promptTemplate: `请结合上游契约或独立完成核心模块代码实现与自测说明：\n\n${goal}`,
        workspaceMode: 'git-worktree',
        dependsOn: ['task_arch'],
      },
      {
        id: 'task_review',
        kind: 'gate',
        title: '独立盲审与边界检查',
        taskType: 'review',
        promptTemplate: `请以独立审查视角检查实现结果（隐藏中间思考过程），输出缺陷清单并在末尾给出 VERDICT: PASS 或 VERDICT: FAIL。\n\n目标：${goal}`,
        workspaceMode: 'isolated-dir',
        dependsOn: ['task_impl'],
      },
    ];
  }

  return [
    {
      id: 'task_part_a',
      kind: 'agent',
      title: '视角 A：主方案与架构拆分',
      taskType: 'architecture',
      promptTemplate: `请独立围绕以下目标给出核心架构与执行步骤（不参考其他并行 Agent）：\n\n${goal}`,
      workspaceMode: 'isolated-dir',
      dependsOn: [],
    },
    {
      id: 'task_part_b',
      kind: 'agent',
      title: '视角 B：风险边界与替代方案',
      taskType: 'risk_analysis',
      promptTemplate: `请独立分析以下目标的潜在风险、成本陷阱与替代方案：\n\n${goal}`,
      workspaceMode: 'isolated-dir',
      dependsOn: [],
    },
    {
      id: 'task_synth',
      kind: 'aggregator',
      title: '汇聚对比与最终决策',
      taskType: 'synthesis',
      promptTemplate: `请综合两份独立输出的结论，对比差异并给出最终可执行建议：\n\n${goal}`,
      workspaceMode: 'isolated-dir',
      dependsOn: ['task_part_a', 'task_part_b'],
    },
  ];
}

const PlannerSubtaskSchema = z.object({
  id: z.string().min(1),
  kind: z.enum(['agent', 'gate', 'aggregator']),
  title: z.string().min(1),
  taskType: z.string().min(1),
  promptTemplate: z.string().min(1),
  workspaceMode: z.enum(['project-dir', 'git-worktree', 'isolated-dir', 'shared-readonly']),
  dependsOn: z.array(z.string()).default([]),
});

const PlannerOutputSchema = z.object({
  subtasks: z.array(PlannerSubtaskSchema).min(1),
});

function breakSubtaskCycles<
  T extends {
    id: string;
    dependsOn: string[];
  },
>(subtasks: T[]): T[] {
  const validIds = new Set(subtasks.map((s) => s.id));
  const sanitized = subtasks.map((s) => ({
    ...s,
    dependsOn: s.dependsOn.filter((dep) => dep !== s.id && validIds.has(dep)),
  }));
  const byId = new Map(sanitized.map((s) => [s.id, s]));
  const state = new Map<string, 'visiting' | 'visited'>();

  const dfs = (id: string) => {
    state.set(id, 'visiting');
    const node = byId.get(id);
    if (node) {
      const acyclicDeps: string[] = [];
      for (const dep of node.dependsOn) {
        const depState = state.get(dep);
        if (depState === 'visiting') {
          continue;
        }
        acyclicDeps.push(dep);
        if (!depState) {
          dfs(dep);
        }
      }
      node.dependsOn = acyclicDeps;
    }
    state.set(id, 'visited');
  };

  for (const s of sanitized) {
    if (!state.has(s.id)) {
      dfs(s.id);
    }
  }
  return sanitized;
}

async function tryRealPlannerCli(
  goal: string,
  plannerProfile: AgentProfile,
  skill?: DispatchSkill | null
): Promise<
  Array<{
    id: string;
    kind: TaskNode['kind'];
    title: string;
    taskType: string;
    promptTemplate: string;
    workspaceMode: TaskNode['workspaceMode'];
    dependsOn: string[];
  }> | null
> {
  try {
    const adapter = getAdapter(plannerProfile.adapter);
    const schema = {
      type: 'object',
      properties: {
        subtasks: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              kind: { type: 'string', enum: ['agent', 'gate', 'aggregator'] },
              title: { type: 'string' },
              taskType: { type: 'string' },
              promptTemplate: { type: 'string' },
              workspaceMode: {
                type: 'string',
                enum: ['git-worktree', 'isolated-dir', 'shared-readonly'],
              },
              dependsOn: { type: 'array', items: { type: 'string' } },
            },
            required: ['id', 'kind', 'title', 'taskType', 'promptTemplate', 'workspaceMode', 'dependsOn'],
          },
        },
      },
      required: ['subtasks'],
    };

    const prompt = [
      '你是多 Agent 组织的任务拆解 Planner。',
      '请把用户目标拆解成 3~5 个结构清晰、可并行或有明确依赖的子任务。',
      skill ? `优先参考技能模板：${skill.decompositionGuide}` : '',
      `用户目标：${goal}`,
      '仅输出 JSON 对象：{"subtasks":[...]}',
    ]
      .filter(Boolean)
      .join('\n\n');

    const spec = await adapter.buildInvocation({
      profile: plannerProfile,
      node: {
        id: 'planner_tmp',
        kind: 'planner',
        title: 'Planner',
        promptTemplate: prompt,
        workspaceMode: 'isolated-dir',
        position: { x: 0, y: 0 },
      },
      execution: {
        id: 'exec_planner_tmp',
        runId: 'planner',
        nodeId: 'planner_tmp',
        round: 1,
        profileId: plannerProfile.id,
        status: 'running',
        workspacePath: process.cwd(),
        injectedSources: [],
        blockedSources: [],
        usage: {},
        logPath: '',
      },
      prompt,
      jsonSchema:
        plannerProfile.adapter === 'claude-code' || plannerProfile.adapter === 'antigravity-cli'
          ? schema
          : undefined,
    });

    try {
      const outputChunks: string[] = [];
      const { promise } = spawnCliProcess(
        spec,
        (line) => {
          const ev = adapter.parseLine(
            line,
            { runId: 'planner', nodeId: 'planner_tmp' },
            plannerProfile
          );
          if (ev?.type === 'text_delta' && typeof ev.payload.text === 'string') {
            if (ev.payload.isSnapshot === true && outputChunks.length > 0) return;
            outputChunks.push(ev.payload.text);
          } else if (ev?.type === 'completed' && typeof ev.payload.resultText === 'string') {
            outputChunks.push(ev.payload.resultText);
          }
        },
        () => {},
        { timeoutMs: 25000 }
      );

      await promise;
      const raw = outputChunks.join('');
      const jsonMatch = raw.match(/\{[\s\S]*"subtasks"[\s\S]*\}/);
      if (!jsonMatch) return null;
      const parsed = PlannerOutputSchema.safeParse(JSON.parse(jsonMatch[0]));
      if (!parsed.success) return null;
      return breakSubtaskCycles(parsed.data.subtasks);
    } finally {
      for (const tmp of spec.tempFilesToCleanup) {
        void fs.rm(tmp, { force: true });
      }
    }
  } catch {
    return null;
  }
}

export async function compileSkillFromGraph(params: {
  dataDir: string;
  name: string;
  description?: string;
  triggerKeywords: string[];
  autoRunMode: 'assisted' | 'auto';
  graph: WorkflowGraph;
}): Promise<DispatchSkill> {
  const now = new Date().toISOString();
  const slugBase =
    params.name
      .toLowerCase()
      .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-')
      .replace(/^-+|-+$/g, '') || `skill-${Date.now().toString(36)}`;
  const slug = `${slugBase}-${Date.now().toString(36).slice(-4)}`;

  const nodeMap = new Map(params.graph.nodes.map((n) => [n.id, n]));

  const subtaskTemplates = params.graph.nodes.map((node, index) => ({
    roleKey: node.id,
    titlePattern: node.title,
    taskType: node.taskType || `step_${index + 1}`,
    workspaceMode: node.workspaceMode,
    promptHint: node.promptTemplate.split('\n')[0] || node.title,
  }));

  const routingRulesMap = new Map<string, DispatchSkill['routingRules'][number]>();
  for (const node of params.graph.nodes) {
    const tType = node.taskType || node.id;
    if (node.assignedProfileId && !routingRulesMap.has(tType)) {
      routingRulesMap.set(tType, {
        taskType: tType,
        targetProfileId: node.assignedProfileId,
        modelOverride: node.modelOverride || undefined,
        reason: `学习自「${node.title}」的人工指派`,
      });
    }
  }

  const contextRules: DispatchSkill['contextRules'] = [];
  for (const edge of params.graph.edges) {
    const src = nodeMap.get(edge.sourceNodeId);
    const tgt = nodeMap.get(edge.targetNodeId);
    if (!src || !tgt) continue;
    contextRules.push({
      fromTaskType: src.taskType || src.id,
      toTaskType: tgt.taskType || tgt.id,
      policy: structuredClone(edge.policy),
    });
  }

  const skillsDir = path.join(params.dataDir, 'skills');
  await fs.mkdir(skillsDir, { recursive: true });
  const markdownPath = path.join(skillsDir, `${slug}.skill.md`);

  const skill: DispatchSkill = {
    id: `skill_${Date.now().toString(36)}`,
    name: params.name,
    slug,
    description: params.description || `由人工指派编排沉淀：${params.graph.name}`,
    triggerKeywords: params.triggerKeywords,
    autoRunMode: params.autoRunMode,
    decompositionGuide: `按 ${params.graph.nodes.map((n) => n.title).join(' → ')} 结构拆解任务，并沿用已固化的上下文共享边界。`,
    subtaskTemplates,
    routingRules: Array.from(routingRulesMap.values()),
    contextRules,
    defaultStopLoss: params.graph.globalStopLoss,
    markdownPath,
    createdAt: now,
    updatedAt: now,
  };

  await fs.writeFile(markdownPath, renderSkillMarkdown(skill), 'utf8');
  await fs.writeFile(path.join(skillsDir, `${slug}.skill.json`), JSON.stringify(skill, null, 2), 'utf8');
  return skill;
}
