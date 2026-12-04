import { z } from 'zod';

export const AdapterKindSchema = z.enum([
  'claude-code',
  'antigravity-cli',
  'opencode',
  'zcode',
  'generic-cli',
  'mock',
]);
export type AdapterKind = z.infer<typeof AdapterKindSchema>;

export const CostTierSchema = z.enum(['low', 'medium', 'high']);
export type CostTier = z.infer<typeof CostTierSchema>;

export const PermissionModeSchema = z.enum(['plan', 'accept-edits', 'guarded', 'auto-approve']);
export type PermissionMode = z.infer<typeof PermissionModeSchema>;

export const AgentHealthSchema = z.object({
  status: z.enum(['ready', 'missing', 'error']),
  version: z.string().optional(),
  detail: z.string().optional(),
  checkedAt: z.string().optional(),
});
export type AgentHealth = z.infer<typeof AgentHealthSchema>;

export const ModelOptionSchema = z.object({
  id: z.string(),
  label: z.string(),
});
export type ModelOption = z.infer<typeof ModelOptionSchema>;

export const CustomCliConfigSchema = z.object({
  promptMode: z.enum(['stdin', 'arg', 'file']).default('stdin'),
  argsTemplate: z.string().default(''),
  modelArgsTemplate: z.string().default(''),
  outputMode: z.enum(['plain-text', 'jsonl-auto']).default('plain-text'),
  versionArgs: z.string().default('--version'),
});
export type CustomCliConfig = z.infer<typeof CustomCliConfigSchema>;

export const BUILT_IN_PROFILE_IDS = [
  'claude-default',
  'opencode-default',
  'zcode-default',
  'agy-default',
  'mock-default',
] as const;

export function isBuiltInProfileId(id: string): boolean {
  return (BUILT_IN_PROFILE_IDS as readonly string[]).includes(id);
}

export interface CustomCliTemplate {
  id: string;
  label: string;
  description: string;
  name: string;
  executablePath: string;
  defaultModel?: string;
  availableModels: ModelOption[];
  customCli: CustomCliConfig;
}

export const CUSTOM_CLI_TEMPLATES: CustomCliTemplate[] = [
  {
    id: 'codex-cli',
    label: 'Codex CLI',
    description: 'OpenAI Codex CLI 无头模式（stdin 传 Prompt，纯文本/JSON 输出）',
    name: 'Codex CLI',
    executablePath: 'codex',
    defaultModel: 'o3',
    availableModels: [
      { id: 'o3', label: 'o3' },
      { id: 'o4-mini', label: 'o4-mini' },
      { id: 'gpt-5', label: 'gpt-5' },
    ],
    customCli: {
      promptMode: 'stdin',
      argsTemplate: 'exec -',
      modelArgsTemplate: '--model {{model}}',
      outputMode: 'plain-text',
      versionArgs: '--version',
    },
  },
  {
    id: 'gemini-cli',
    label: 'Gemini CLI',
    description: 'Google Gemini CLI（通过参数/stdin 执行并流式输出）',
    name: 'Gemini CLI',
    executablePath: 'gemini',
    defaultModel: 'gemini-2.5-pro',
    availableModels: [
      { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro' },
      { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash' },
    ],
    customCli: {
      promptMode: 'stdin',
      argsTemplate: '-p ""',
      modelArgsTemplate: '-m {{model}}',
      outputMode: 'plain-text',
      versionArgs: '--version',
    },
  },
  {
    id: 'aider-cli',
    label: 'Aider',
    description: 'Aider CLI（通过临时文件传入指令）',
    name: 'Aider CLI',
    executablePath: 'aider',
    defaultModel: 'sonnet',
    availableModels: [
      { id: 'sonnet', label: 'Claude Sonnet' },
      { id: 'deepseek', label: 'DeepSeek' },
    ],
    customCli: {
      promptMode: 'file',
      argsTemplate: '--yes --no-auto-commits --message-file {{promptFile}}',
      modelArgsTemplate: '--model {{model}}',
      outputMode: 'plain-text',
      versionArgs: '--version',
    },
  },
  {
    id: 'blank-custom',
    label: '空白自定义',
    description: '从零填写任意命令行工具的可执行路径、参数与输出模式',
    name: '自定义 CLI',
    executablePath: '',
    availableModels: [],
    customCli: {
      promptMode: 'stdin',
      argsTemplate: '',
      modelArgsTemplate: '--model {{model}}',
      outputMode: 'plain-text',
      versionArgs: '--version',
    },
  },
];

export const AgentProfileSchema = z.object({
  id: z.string(),
  name: z.string(),
  adapter: AdapterKindSchema,
  executablePath: z.string(),
  defaultModel: z.string().optional(),
  availableModels: z.array(ModelOptionSchema).default([]),
  supportsModelSelection: z.boolean().default(true),
  costTier: CostTierSchema,
  capabilities: z.array(z.string()),
  defaultPermissionMode: PermissionModeSchema,
  maxConcurrency: z.number().int().min(1).default(2),
  extraArgs: z.array(z.string()).optional(),
  env: z.record(z.string()).optional(),
  customCli: CustomCliConfigSchema.optional(),
  enabled: z.boolean().default(true),
  health: AgentHealthSchema,
});
export type AgentProfile = z.infer<typeof AgentProfileSchema>;

export const NodeKindSchema = z.enum(['planner', 'agent', 'router', 'gate', 'aggregator']);
export type NodeKind = z.infer<typeof NodeKindSchema>;

export const WorkspaceModeSchema = z.enum([
  'project-dir',
  'git-worktree',
  'isolated-dir',
  'shared-readonly',
]);
export type WorkspaceMode = z.infer<typeof WorkspaceModeSchema>;

export const PtyStateSchema = z.enum(['stopped', 'idle', 'working', 'permission']);
export type PtyState = z.infer<typeof PtyStateSchema>;

export const EdgeKindSchema = z.enum(['dependency_only', 'context_flow', 'review_loop']);
export type EdgeKind = z.infer<typeof EdgeKindSchema>;

export const ContextShareModeSchema = z.enum([
  'isolated',
  'artifact_only',
  'summary',
  'diff_only',
  'structured_fields',
  'full_trace',
]);
export type ContextShareMode = z.infer<typeof ContextShareModeSchema>;

export const ContextShareTimingSchema = z.enum([
  'on_start',
  'on_all_upstream_done',
  'on_verify_fail',
  'on_human_approve',
  'on_demand_mcp',
]);
export type ContextShareTiming = z.infer<typeof ContextShareTimingSchema>;

export const ContextFilterSchema = z.object({
  artifactNames: z.array(z.string()).optional(),
  includeGlobs: z.array(z.string()).optional(),
  stripToolOutputs: z.boolean().optional(),
  maxTokens: z.number().int().positive().optional(),
  fields: z.array(z.string()).optional(),
});
export type ContextFilter = z.infer<typeof ContextFilterSchema>;

export const LoopGuardSchema = z.object({
  maxRounds: z.number().int().min(1).max(10),
  blockOnlySeverity: z.enum(['critical', 'high', 'any']).default('critical'),
});
export type LoopGuard = z.infer<typeof LoopGuardSchema>;

export const ContextSharePolicySchema = z.object({
  shareMode: ContextShareModeSchema,
  timing: ContextShareTimingSchema,
  filter: ContextFilterSchema.optional(),
  loopGuard: LoopGuardSchema.optional(),
});
export type ContextSharePolicy = z.infer<typeof ContextSharePolicySchema>;

export const ContextEdgeSchema = z.object({
  id: z.string(),
  sourceNodeId: z.string(),
  targetNodeId: z.string(),
  edgeKind: EdgeKindSchema,
  policy: ContextSharePolicySchema,
});
export type ContextEdge = z.infer<typeof ContextEdgeSchema>;

export const RoutingRuleSchema = z.object({
  id: z.string(),
  when: z.object({
    taskTypes: z.array(z.string()).optional(),
    riskLevel: z.enum(['low', 'medium', 'high']).optional(),
    costTier: CostTierSchema.optional(),
    keywords: z.array(z.string()).optional(),
  }),
  targetProfileId: z.string(),
  modelOverride: z.string().optional(),
});
export type RoutingRule = z.infer<typeof RoutingRuleSchema>;

export const RoutingPolicySchema = z.object({
  rules: z.array(RoutingRuleSchema),
  fallbackClassifierProfileId: z.string().optional(),
  defaultProfileId: z.string(),
});
export type RoutingPolicy = z.infer<typeof RoutingPolicySchema>;

export const StopLossPolicySchema = z.object({
  maxRounds: z.number().int().min(1).max(10).optional(),
  maxBudgetUsd: z.number().positive().optional(),
  maxDurationMs: z.number().int().positive().optional(),
  onExceed: z.enum(['pause_for_human', 'fallback_profile', 'stop_with_best']),
  fallbackProfileId: z.string().optional(),
});
export type StopLossPolicy = z.infer<typeof StopLossPolicySchema>;

export const VerificationGateConfigSchema = z.object({
  type: z.enum(['command', 'blind_review', 'human_approval']),
  command: z.string().optional(),
  reviewerProfileId: z.string().optional(),
  isolateUpstreamReasoning: z.boolean().default(true),
  passCriteria: z.string(),
});
export type VerificationGateConfig = z.infer<typeof VerificationGateConfigSchema>;

export const McpContextAccessSchema = z.object({
  enabled: z.boolean(),
  allowPeerArtifacts: z.boolean(),
  readableNodeIds: z.array(z.string()),
  unlockCondition: z.enum(['always', 'after_peers_done', 'after_human_approve']),
});
export type McpContextAccess = z.infer<typeof McpContextAccessSchema>;

export const TaskNodeSchema = z.object({
  id: z.string(),
  kind: NodeKindSchema,
  title: z.string(),
  taskType: z.string().optional(),
  promptTemplate: z.string(),
  assignedProfileId: z.string().optional(),
  modelOverride: z.string().optional(),
  assignedBySkill: z.string().optional(),
  routingPolicy: RoutingPolicySchema.optional(),
  workspaceMode: WorkspaceModeSchema.default('isolated-dir'),
  stopLoss: StopLossPolicySchema.optional(),
  gateConfig: VerificationGateConfigSchema.optional(),
  mcpAccess: McpContextAccessSchema.optional(),
  position: z.object({ x: z.number(), y: z.number() }),
});
export type TaskNode = z.infer<typeof TaskNodeSchema>;

export const WorkflowGraphSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().optional(),
  repoRoot: z.string(),
  baseBranch: z.string().optional(),
  playbookId: z.string().optional(),
  skillId: z.string().optional(),
  nodes: z.array(TaskNodeSchema),
  edges: z.array(ContextEdgeSchema),
  globalStopLoss: StopLossPolicySchema.optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type WorkflowGraph = z.infer<typeof WorkflowGraphSchema>;

export const DispatchSkillSchema = z.object({
  id: z.string(),
  name: z.string(),
  slug: z.string(),
  description: z.string(),
  triggerKeywords: z.array(z.string()),
  autoRunMode: z.enum(['assisted', 'auto']).default('assisted'),
  decompositionGuide: z.string(),
  subtaskTemplates: z.array(
    z.object({
      roleKey: z.string(),
      titlePattern: z.string(),
      taskType: z.string(),
      workspaceMode: WorkspaceModeSchema,
      promptHint: z.string(),
    })
  ),
  routingRules: z.array(
    z.object({
      taskType: z.string(),
      keywords: z.array(z.string()).optional(),
      targetProfileId: z.string(),
      modelOverride: z.string().optional(),
      reason: z.string().optional(),
    })
  ),
  contextRules: z.array(
    z.object({
      fromTaskType: z.string(),
      toTaskType: z.string(),
      policy: ContextSharePolicySchema,
    })
  ),
  defaultStopLoss: StopLossPolicySchema.optional(),
  markdownPath: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type DispatchSkill = z.infer<typeof DispatchSkillSchema>;

export const RunStatusSchema = z.enum([
  'draft',
  'running',
  'paused_for_approval',
  'completed',
  'stopped_by_guard',
  'failed',
  'cancelled',
]);
export type RunStatus = z.infer<typeof RunStatusSchema>;

export const RunRecordSchema = z.object({
  id: z.string(),
  graphId: z.string(),
  projectId: z.string().optional(),
  goal: z.string(),
  status: RunStatusSchema,
  graph: WorkflowGraphSchema,
  nodeSessionIds: z.record(z.string()).optional(),
  totalBudgetUsd: z.number().optional(),
  spentUsd: z.number().default(0),
  startedAt: z.string(),
  finishedAt: z.string().optional(),
});
export type RunRecord = z.infer<typeof RunRecordSchema>;

export const NodeExecutionStatusSchema = z.enum([
  'pending',
  'waiting_barrier',
  'running',
  'waiting_approval',
  'passed',
  'failed',
  'stopped',
]);
export type NodeExecutionStatus = z.infer<typeof NodeExecutionStatusSchema>;

export const ContextAuditSourceSchema = z.object({
  nodeId: z.string(),
  nodeTitle: z.string(),
  reason: z.string(),
  shareMode: ContextShareModeSchema.optional(),
});
export type ContextAuditSource = z.infer<typeof ContextAuditSourceSchema>;

export const NodeExecutionSchema = z.object({
  id: z.string(),
  runId: z.string(),
  nodeId: z.string(),
  round: z.number().int().min(1),
  sessionId: z.string().optional(),
  assistantMessageId: z.string().optional(),
  profileId: z.string(),
  modelUsed: z.string().optional(),
  status: NodeExecutionStatusSchema,
  workspacePath: z.string(),
  branchName: z.string().optional(),
  briefPath: z.string().optional(),
  briefPreview: z.string().optional(),
  injectedSources: z.array(ContextAuditSourceSchema),
  blockedSources: z.array(ContextAuditSourceSchema),
  outputText: z.string().optional(),
  errorMessage: z.string().optional(),
  usage: z.object({
    inputTokens: z.number().optional(),
    outputTokens: z.number().optional(),
    costUsd: z.number().optional(),
    durationMs: z.number().optional(),
  }),
  logPath: z.string(),
  startedAt: z.string().optional(),
  finishedAt: z.string().optional(),
});
export type NodeExecution = z.infer<typeof NodeExecutionSchema>;

export const ContextArtifactSchema = z.object({
  id: z.string(),
  runId: z.string(),
  nodeId: z.string(),
  round: z.number().int().min(1),
  name: z.string(),
  kind: z.enum(['markdown', 'json', 'diff', 'file_ref']),
  filePath: z.string(),
  contentPreview: z.string().optional(),
  summary: z.string().optional(),
  sha256: z.string(),
  createdAt: z.string(),
});
export type ContextArtifact = z.infer<typeof ContextArtifactSchema>;

export const ApprovalItemSchema = z.object({
  id: z.string(),
  runId: z.string(),
  nodeId: z.string(),
  reason: z.enum([
    'draft_review',
    'permission_request',
    'stop_loss_triggered',
    'gate_escalation',
    'human_gate',
  ]),
  riskLevel: z.enum(['low', 'medium', 'high']),
  title: z.string(),
  summary: z.string(),
  payload: z.record(z.unknown()),
  status: z.enum(['pending', 'approved', 'rejected', 'modified']),
  resolutionNote: z.string().optional(),
  compileAsRule: z.boolean().optional(),
  createdAt: z.string(),
  resolvedAt: z.string().optional(),
});
export type ApprovalItem = z.infer<typeof ApprovalItemSchema>;

export const UnifiedAgentEventSchema = z.object({
  timestamp: z.string(),
  runId: z.string(),
  nodeId: z.string(),
  type: z.enum([
    'status',
    'text_delta',
    'tool_call',
    'tool_result',
    'artifact',
    'usage',
    'permission_request',
    'completed',
    'error',
  ]),
  payload: z.record(z.unknown()),
});
export type UnifiedAgentEvent = z.infer<typeof UnifiedAgentEventSchema>;

export const AuditEventRecordSchema = z.object({
  id: z.number(),
  runId: z.string(),
  nodeId: z.string(),
  type: z.string(),
  payload: z.record(z.unknown()),
  createdAt: z.string(),
});
export type AuditEventRecord = z.infer<typeof AuditEventRecordSchema>;

// ─── Project & Multi-CLI Live Session Workspace ─────────────────────────────

export const WorkspaceProjectSchema = z.object({
  id: z.string(),
  name: z.string(),
  repoRoot: z.string(),
  expanded: z.boolean().default(true),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type WorkspaceProject = z.infer<typeof WorkspaceProjectSchema>;

export const MountedContextSchema = z.object({
  id: z.string(),
  kind: z.enum(['cli', 'text', 'file']),
  sourceSessionId: z.string().optional(),
  filePath: z.string().optional(),
  title: z.string(),
  syncMode: z.enum(['latest', 'snapshot']).default('latest'),
  content: z.string().optional(),
  enabled: z.boolean().default(true),
  estimatedTokens: z.number().int().nonnegative().default(0),
  createdAt: z.string(),
});
export type MountedContext = z.infer<typeof MountedContextSchema>;

export const ChatReceiptSchema = z.object({
  injected: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      tokens: z.number(),
    })
  ),
  isolated: z.array(z.string()),
  blackboard: z
    .object({
      mode: z.enum(['off', 'pull-only', 'index-push']),
      indexInjectedTokens: z.number().int().nonnegative().default(0),
      pinnedTokens: z.number().int().nonnegative().default(0),
      pulledKeys: z.array(z.object({ key: z.string(), tokens: z.number() })).default([]),
      writtenKeys: z.array(z.string()).default([]),
      proposedKeys: z.array(z.string()).default([]),
    })
    .optional(),
});
export type ChatReceipt = z.infer<typeof ChatReceiptSchema>;

export const BlackboardModeSchema = z.enum(['off', 'pull-only', 'index-push']);
export type BlackboardMode = z.infer<typeof BlackboardModeSchema>;

export const BlackboardAccessSchema = z.enum(['none', 'read-only', 'propose', 'read-write']);
export type BlackboardAccess = z.infer<typeof BlackboardAccessSchema>;

export const BlackboardReducerSchema = z.enum(['replace', 'append', 'json_merge']);
export type BlackboardReducer = z.infer<typeof BlackboardReducerSchema>;

export const BlackboardEntrySchema = z.object({
  id: z.string(),
  projectId: z.string(),
  key: z.string().min(1),
  title: z.string(),
  summary: z.string(),
  content: z.string(),
  tags: z.array(z.string()).default([]),
  reducer: BlackboardReducerSchema.default('replace'),
  version: z.number().int().min(1).default(1),
  pinned: z.boolean().default(false),
  locked: z.boolean().default(false),
  estimatedTokens: z.number().int().nonnegative().default(0),
  updatedBy: z.string().default('人工'),
  updatedBySessionId: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type BlackboardEntry = z.infer<typeof BlackboardEntrySchema>;

export const BlackboardProposalSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  sessionId: z.string(),
  sessionTitle: z.string(),
  messageId: z.string().optional(),
  key: z.string().min(1),
  title: z.string(),
  summary: z.string(),
  content: z.string(),
  tags: z.array(z.string()).default([]),
  reducer: BlackboardReducerSchema.default('replace'),
  expectedVersion: z.number().int().min(1).optional(),
  status: z.enum(['pending', 'accepted', 'rejected']).default('pending'),
  resolutionNote: z.string().optional(),
  createdAt: z.string(),
  resolvedAt: z.string().optional(),
});
export type BlackboardProposal = z.infer<typeof BlackboardProposalSchema>;

export const BlackboardRevisionSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  entryKey: z.string(),
  version: z.number().int().min(1),
  title: z.string(),
  summary: z.string(),
  content: z.string(),
  updatedBy: z.string(),
  createdAt: z.string(),
});
export type BlackboardRevision = z.infer<typeof BlackboardRevisionSchema>;

export const BlackboardEventSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  sessionId: z.string(),
  sessionTitle: z.string(),
  messageId: z.string().optional(),
  action: z.enum(['list', 'read', 'write', 'propose', 'search', 'denied']),
  keys: z.array(z.string()).default([]),
  tokens: z.number().int().nonnegative().default(0),
  detail: z.string().optional(),
  createdAt: z.string(),
});
export type BlackboardEvent = z.infer<typeof BlackboardEventSchema>;

export const SessionToolEventKindSchema = z.enum([
  'lifecycle',
  'thinking',
  'tool',
  'result',
  'status',
  'stderr',
  'error',
]);
export type SessionToolEventKind = z.infer<typeof SessionToolEventKindSchema>;

export const SessionToolEventStatusSchema = z.enum(['running', 'done', 'error', 'info']);
export type SessionToolEventStatus = z.infer<typeof SessionToolEventStatusSchema>;

export const SessionToolEventSchema = z.object({
  id: z.string().optional(),
  kind: SessionToolEventKindSchema.optional(),
  status: SessionToolEventStatusSchema.optional(),
  title: z.string(),
  detail: z.string().optional(),
  output: z.string().optional(),
  rawState: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string().optional(),
});
export type SessionToolEvent = z.infer<typeof SessionToolEventSchema>;

export const SessionMessageSchema = z.object({
  id: z.string(),
  sessionId: z.string(),
  role: z.enum(['user', 'assistant']),
  content: z.string(),
  status: z.enum(['streaming', 'completed', 'failed', 'stopped']).default('completed'),
  modelUsed: z.string().optional(),
  inputTokens: z.number().optional(),
  outputTokens: z.number().optional(),
  contextUsedTokens: z.number().optional(),
  cachedReadTokens: z.number().optional(),
  costUsd: z.number().optional(),
  durationMs: z.number().optional(),
  exitCode: z.number().nullable().optional(),
  rawLogPath: z.string().optional(),
  errorMessage: z.string().optional(),
  receipt: ChatReceiptSchema.optional(),
  toolEvents: z.array(SessionToolEventSchema).default([]),
  createdAt: z.string(),
  finishedAt: z.string().optional(),
});
export type SessionMessage = z.infer<typeof SessionMessageSchema>;

export const SessionPermissionOptionSchema = z.object({
  optionId: z.string(),
  name: z.string(),
  kind: z.string().optional(),
});
export type SessionPermissionOption = z.infer<typeof SessionPermissionOptionSchema>;

export const SessionPermissionRequestSchema = z.object({
  id: z.string(),
  sessionId: z.string(),
  messageId: z.string().optional(),
  toolCallId: z.string().optional(),
  title: z.string(),
  detail: z.string().optional(),
  options: z.array(SessionPermissionOptionSchema),
  status: z.enum(['pending', 'resolved', 'cancelled']).default('pending'),
  selectedOptionId: z.string().optional(),
  createdAt: z.string(),
});
export type SessionPermissionRequest = z.infer<typeof SessionPermissionRequestSchema>;

export const WorkflowBindingSchema = z.enum(['owned', 'borrowed']);
export type WorkflowBinding = z.infer<typeof WorkflowBindingSchema>;

export const SlashCommandOptionSchema = z.object({
  name: z.string().min(1),
  description: z.string().default(''),
  inputHint: z.string().optional(),
  source: z.enum(['cli', 'builtin']).default('cli'),
});
export type SlashCommandOption = z.infer<typeof SlashCommandOptionSchema>;

export const CliSessionSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  title: z.string(),
  profileId: z.string(),
  modelOverride: z.string().optional(),
  workspaceMode: WorkspaceModeSchema.default('isolated-dir'),
  permissionMode: PermissionModeSchema.optional(),
  blackboardMode: BlackboardModeSchema.default('off'),
  blackboardAccess: BlackboardAccessSchema.default('propose'),
  status: z.enum(['idle', 'running', 'error']).default('idle'),
  activeStep: z.string().optional(),
  runningSince: z.string().optional(),
  ptyState: PtyStateSchema.optional(),
  ptyPid: z.number().int().positive().optional(),
  ptyCwd: z.string().optional(),
  ptyTitle: z.string().optional(),
  nativeConversationId: z.string().optional(),
  pendingPermission: SessionPermissionRequestSchema.optional(),
  protocolMode: z.enum(['acp', 'stream']).optional(),
  maxContextTokens: z.number().int().positive().default(200000),
  selfTokens: z.number().int().nonnegative().default(0),
  lastReportedInputTokens: z.number().int().nonnegative().optional(),
  lastReportedOutputTokens: z.number().int().nonnegative().optional(),
  lastReportedContextSize: z.number().int().positive().optional(),
  lastTurnMountedTokens: z.number().int().nonnegative().optional(),
  lastCompactedAt: z.string().optional(),
  contextCompactedPendingRefresh: z.boolean().optional(),
  availableCommands: z.array(SlashCommandOptionSchema).optional(),
  position: z.object({ x: z.number(), y: z.number() }).default({ x: 64, y: 64 }),
  mountedContexts: z.array(MountedContextSchema).default([]),
  workflowRunId: z.string().optional(),
  workflowNodeId: z.string().optional(),
  workflowRole: NodeKindSchema.optional(),
  workflowNodeStatus: NodeExecutionStatusSchema.optional(),
  workflowBinding: WorkflowBindingSchema.optional(),
  customWorkspacePath: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type CliSession = z.infer<typeof CliSessionSchema>;

export type ProjectWithSessions = WorkspaceProject & {
  sessions: Array<CliSession & { lastAssistantPreview?: string }>;
};

export const CONTEXT_LIMIT_PRESETS = [128_000, 200_000, 400_000, 1_000_000] as const;

/** Scale history, mounted context, and file read limits proportionally to `maxContextTokens`. */
export function computeContextBudgets(maxContextTokens: number, mountedCount = 1) {
  const safeMax = Math.max(8_000, Math.min(4_000_000, Math.floor(maxContextTokens || 200_000)));
  const CHARS_PER_TOKEN = 2.5;
  const historyMaxChars = Math.min(
    600_000,
    Math.max(12_000, Math.floor(safeMax * 0.3 * CHARS_PER_TOKEN))
  );
  const historyMaxMessages = Math.min(40, Math.max(10, Math.floor(safeMax / 10_000)));
  const mountedTotalChars = Math.min(
    900_000,
    Math.max(16_000, Math.floor(safeMax * 0.45 * CHARS_PER_TOKEN))
  );
  const perMountedChars = Math.max(
    8_000,
    Math.floor(mountedTotalChars / Math.max(1, mountedCount))
  );
  const fileReadChars = Math.min(
    750_000,
    Math.max(24_000, Math.floor(safeMax * 0.3 * CHARS_PER_TOKEN))
  );
  return {
    historyMaxChars,
    historyMaxMessages,
    mountedTotalChars,
    perMountedChars,
    fileReadChars,
    historyTokenBudget: Math.round(historyMaxChars / CHARS_PER_TOKEN),
    mountedTokenBudget: Math.round(mountedTotalChars / CHARS_PER_TOKEN),
  };
}

/** Prefer CLI-reported `inputTokens` (minus previous turn mounts to avoid double counting). */
export function computeSessionContextUsage(
  session: Pick<
    CliSession,
    | 'selfTokens'
    | 'maxContextTokens'
    | 'mountedContexts'
    | 'lastReportedInputTokens'
    | 'lastTurnMountedTokens'
    | 'contextCompactedPendingRefresh'
  >
) {
  const maxTokens = Math.max(8_000, session.maxContextTokens || 200_000);
  const extTokens = session.mountedContexts
    .filter((c) => c.enabled)
    .reduce((sum, c) => sum + c.estimatedTokens, 0);
  const hasReported =
    typeof session.lastReportedInputTokens === 'number' && session.lastReportedInputTokens > 0;
  const selfTokens = hasReported
    ? Math.max(0, session.lastReportedInputTokens! - (session.lastTurnMountedTokens ?? 0))
    : Math.max(0, session.selfTokens || 0);
  const totalTokens = selfTokens + extTokens;
  const pct = Math.min(100, Math.round((totalTokens / maxTokens) * 100));
  const selfPct = Math.min(100, (selfTokens / maxTokens) * 100);
  const extPct = Math.min(100 - selfPct, (extTokens / maxTokens) * 100);
  return {
    selfTokens,
    extTokens,
    totalTokens,
    maxTokens,
    pct,
    selfPct,
    extPct,
    source: (hasReported ? 'reported' : 'estimated') as 'reported' | 'estimated',
    compactedPendingRefresh: Boolean(session.contextCompactedPendingRefresh),
  };
}

export function isCompactSlashCommand(text: string): boolean {
  return /^\/compact(?:\s|$)/i.test(text.trim());
}

export const DEFAULT_SLASH_COMMANDS_BY_ADAPTER: Record<AdapterKind, SlashCommandOption[]> = {
  'antigravity-cli': [
    { name: 'compact', description: '压缩当前对话上下文，释放窗口空间', source: 'builtin' },
    { name: 'plan', description: '先制定详细步骤计划再执行', source: 'builtin' },
    { name: 'goal', description: '持续执行直到目标彻底完成', source: 'builtin' },
    { name: 'grill-me', description: '通过交互式提问梳理设计决策', source: 'builtin' },
    { name: 'browser', description: '调用浏览器子代理处理网页任务', source: 'builtin' },
    { name: 'schedule', description: '设置定时任务或单次提醒', source: 'builtin' },
    { name: 'teamwork', description: '组织多代理协作处理大型任务', source: 'builtin' },
    { name: 'learn', description: '总结经验并沉淀为可复用技能或规则', source: 'builtin' },
    { name: 'boost', description: '启用深度思考与多视角复杂任务编排', source: 'builtin' },
    { name: 'swarm', description: '启动并行多代理协作群组', source: 'builtin' },
  ],
  'claude-code': [
    { name: 'compact', description: '压缩当前对话上下文，释放窗口空间', source: 'builtin' },
    { name: 'clear', description: '清空当前 CLI 对话历史', source: 'builtin' },
    { name: 'cost', description: '查看当前会话 token 与费用统计', source: 'builtin' },
    { name: 'review', description: '审查当前代码变更', source: 'builtin' },
    { name: 'plan', description: '进入规划模式，先出方案再修改', source: 'builtin' },
    { name: 'init', description: '初始化项目 CLAUDE.md 说明', source: 'builtin' },
    { name: 'memory', description: '查看或管理会话记忆', source: 'builtin' },
  ],
  opencode: [
    { name: 'compact', description: '压缩当前对话上下文', source: 'builtin' },
    { name: 'clear', description: '清空当前 CLI 对话历史', source: 'builtin' },
    { name: 'help', description: '查看 CLI 支持的命令帮助', source: 'builtin' },
  ],
  zcode: [
    { name: 'compact', description: '压缩当前对话上下文', source: 'builtin' },
    { name: 'clear', description: '清空当前 CLI 对话历史', source: 'builtin' },
    { name: 'help', description: '查看 CLI 支持的命令帮助', source: 'builtin' },
  ],
  'generic-cli': [
    { name: 'compact', description: '压缩当前对话上下文', source: 'builtin' },
    { name: 'clear', description: '清空当前 CLI 对话历史', source: 'builtin' },
    { name: 'help', description: '查看 CLI 支持的命令帮助', source: 'builtin' },
  ],
  mock: [
    { name: 'compact', description: '压缩当前对话上下文', source: 'builtin' },
    { name: 'plan', description: '制定执行计划', source: 'builtin' },
    { name: 'help', description: '查看命令帮助', source: 'builtin' },
  ],
};

export function getSessionSlashCommands(
  session?: Pick<CliSession, 'availableCommands'> | null,
  adapterKind?: AdapterKind
): SlashCommandOption[] {
  if (session?.availableCommands && session.availableCommands.length > 0) {
    return session.availableCommands;
  }
  return (
    DEFAULT_SLASH_COMMANDS_BY_ADAPTER[adapterKind ?? 'generic-cli'] ??
    DEFAULT_SLASH_COMMANDS_BY_ADAPTER['generic-cli']
  );
}

export function formatTokensCompact(n: number): string {
  if (n >= 1_000_000) {
    return `${(n / 1_000_000).toFixed(n % 1_000_000 === 0 ? 0 : 1)}M`;
  }
  if (n >= 1_000) {
    return `${n >= 100_000 && n % 1_000 === 0 ? Math.round(n / 1_000) : (n / 1_000).toFixed(1)}k`;
  }
  return String(Math.round(n));
}

export function resolveEffectivePermissionMode(
  session?: Pick<CliSession, 'permissionMode'> | null,
  profile?: Pick<AgentProfile, 'defaultPermissionMode'> | null
): PermissionMode {
  return session?.permissionMode ?? profile?.defaultPermissionMode ?? 'accept-edits';
}
