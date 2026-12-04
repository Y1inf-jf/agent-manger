import type {
  AdapterKind,
  AgentProfile,
  ModelOption,
  NodeExecution,
  TaskNode,
  UnifiedAgentEvent,
} from '@agent-manager/shared';

export interface InvocationSpec {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  stdinPrompt?: string;
  tempFilesToCleanup: string[];
}

export interface InteractiveLaunchSpec {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
}

export interface AcpLaunchSpec {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
}

export interface AdapterBuildContext {
  profile: AgentProfile;
  node: TaskNode;
  execution: NodeExecution;
  prompt: string;
  runtimeDir?: string;
  briefPath?: string;
  mcpConfigPath?: string;
  jsonSchema?: Record<string, unknown>;
  resumeConversationId?: string;
}

export interface AdapterRunResult {
  exitCode: number | null;
  outputText: string;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    costUsd?: number;
  };
  errorMessage?: string;
}

export interface AgentAdapter {
  readonly kind: AdapterKind;
  healthCheck(executablePath: string, profile?: AgentProfile): Promise<AgentProfile['health']>;
  listModels?(executablePath: string): Promise<ModelOption[]>;
  buildInvocation(ctx: AdapterBuildContext): Promise<InvocationSpec>;
  buildInteractiveInvocation?(ctx: {
    profile: AgentProfile;
    cwd: string;
    modelOverride?: string;
  }): Promise<InteractiveLaunchSpec>;
  buildAcpInvocation?(ctx: {
    profile: AgentProfile;
    cwd: string;
    modelOverride?: string;
  }): Promise<AcpLaunchSpec>;
  parseLine(
    line: string,
    meta: { runId: string; nodeId: string },
    profile?: AgentProfile
  ): UnifiedAgentEvent | null;
  runSimulated?(
    ctx: AdapterBuildContext,
    emit: (event: UnifiedAgentEvent) => void,
    signal: AbortSignal
  ): Promise<AdapterRunResult>;
  cancel(pid: number): Promise<void>;
}
