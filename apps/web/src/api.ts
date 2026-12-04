import type {
  AdapterKind,
  AgentProfile,
  ApprovalItem,
  AuditEventRecord,
  BlackboardAccess,
  BlackboardEntry,
  BlackboardEvent,
  BlackboardMode,
  BlackboardProposal,
  BlackboardReducer,
  BlackboardRevision,
  CliSession,
  ContextArtifact,
  CustomCliConfig,
  DispatchSkill,
  ModelOption,
  NodeExecution,
  PermissionMode,
  ProjectWithSessions,
  RunRecord,
  SessionMessage,
  WorkflowGraph,
  WorkspaceMode,
  WorkspaceProject,
} from '@agent-manager/shared';

export interface DirectoryEntry {
  name: string;
  path: string;
  isGitRepo: boolean;
}

export interface DirectoryListing {
  currentPath: string;
  parentPath: string | null;
  roots: string[];
  quickPaths: Array<{ label: string; path: string }>;
  entries: DirectoryEntry[];
  requestedExists: boolean;
  truncated: boolean;
}

export interface PickDirectoryResult {
  cancelled: boolean;
  path: string | null;
}

export interface ProjectBlackboardSnapshot {
  filePath: string;
  exists: boolean;
  rawMarkdown: string;
  entries: BlackboardEntry[];
  proposals: BlackboardProposal[];
  events: BlackboardEvent[];
}

export interface AgentTestResult {
  ok: boolean;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  command: string;
  args: string[];
  outputText: string;
  stdoutTail: string;
  stderrTail: string;
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const headers: HeadersInit = {
    ...(init?.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    ...(init?.headers ?? {}),
  };
  const res = await fetch(url, {
    ...init,
    headers,
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(text || `HTTP ${res.status}`);
  }
  return (await res.json()) as T;
}

export const api = {
  getHealth: () =>
    request<{ ok: boolean; dataDir: string; repoRoot: string; time: string }>('/api/health'),
  listDirectories: (targetPath?: string, includeHidden?: boolean) => {
    const params = new URLSearchParams();
    if (targetPath !== undefined && targetPath.trim()) params.set('path', targetPath.trim());
    if (includeHidden) params.set('includeHidden', '1');
    const qs = params.toString();
    return request<DirectoryListing>(`/api/fs/list-directories${qs ? `?${qs}` : ''}`);
  },
  pickDirectory: (initialPath?: string, title?: string) =>
    request<PickDirectoryResult>('/api/fs/pick-directory', {
      method: 'POST',
      body: JSON.stringify({ initialPath, title }),
    }),
  getAgents: () => request<{ profiles: AgentProfile[] }>('/api/agents'),
  createAgent: (payload: {
    name: string;
    adapter: AdapterKind;
    executablePath: string;
    defaultModel?: string;
    availableModels?: ModelOption[];
    env?: Record<string, string>;
    extraArgs?: string[];
    customCli?: CustomCliConfig;
    defaultPermissionMode?: PermissionMode;
  }) =>
    request<{ profile: AgentProfile }>('/api/agents', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  probeAgents: () =>
    request<{ profiles: AgentProfile[] }>('/api/agents/probe', { method: 'POST', body: '{}' }),
  updateAgent: (
    id: string,
    patch: Partial<Omit<AgentProfile, 'defaultModel' | 'env' | 'extraArgs' | 'customCli'>> & {
      defaultModel?: string | null;
      env?: Record<string, string> | null;
      extraArgs?: string[] | null;
      customCli?: CustomCliConfig | null;
    }
  ) =>
    request<{ profile: AgentProfile }>(`/api/agents/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  deleteAgent: (id: string) =>
    request<{ ok: boolean; id: string }>(`/api/agents/${id}`, { method: 'DELETE' }),
  restoreDefaultAgents: () =>
    request<{ restoredIds: string[]; profiles: AgentProfile[] }>('/api/agents/restore-defaults', {
      method: 'POST',
      body: '{}',
    }),
  testAgent: (payload: {
    profileId?: string;
    draft?: {
      name?: string;
      adapter: AdapterKind;
      executablePath: string;
      defaultModel?: string;
      customCli?: CustomCliConfig;
      env?: Record<string, string>;
      extraArgs?: string[];
      defaultPermissionMode?: PermissionMode;
    };
    prompt?: string;
  }) =>
    request<AgentTestResult>('/api/agents/test', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  // ─── Projects & Multi-CLI Live Sessions ───────────────────────────────────

  getProjects: () => request<{ projects: ProjectWithSessions[] }>('/api/projects'),

  createProject: (payload: { name: string; repoRoot?: string; initialProfileId?: string }) =>
    request<{ project: ProjectWithSessions }>('/api/projects', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  updateProject: (
    id: string,
    patch: { name?: string; repoRoot?: string; expanded?: boolean }
  ) =>
    request<{ project: WorkspaceProject }>(`/api/projects/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),

  deleteProject: (id: string) =>
    request<{ ok: boolean; id: string }>(`/api/projects/${id}`, { method: 'DELETE' }),

  createSession: (
    projectId: string,
    payload: {
      profileId: string;
      title?: string;
      modelOverride?: string;
      workspaceMode?: WorkspaceMode;
      permissionMode?: PermissionMode | null;
      blackboardMode?: BlackboardMode;
      blackboardAccess?: BlackboardAccess;
      position?: { x: number; y: number };
    }
  ) =>
    request<{ session: CliSession }>(`/api/projects/${projectId}/sessions`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  getSession: (id: string) =>
    request<{ session: CliSession; messages: SessionMessage[] }>(`/api/sessions/${id}`),

  updateSession: (
    id: string,
    patch: {
      title?: string;
      profileId?: string;
      modelOverride?: string | null;
      workspaceMode?: WorkspaceMode;
      permissionMode?: PermissionMode | null;
      blackboardMode?: BlackboardMode;
      blackboardAccess?: BlackboardAccess;
      position?: { x: number; y: number };
      maxContextTokens?: number;
      detachWorkflow?: boolean;
    }
  ) =>
    request<{ session: CliSession }>(`/api/sessions/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),

  deleteSession: (id: string) =>
    request<{ ok: boolean; id: string }>(`/api/sessions/${id}`, { method: 'DELETE' }),

  sendSessionMessage: (id: string, content: string) =>
    request<{
      userMessage: SessionMessage;
      assistantMessage: SessionMessage;
      session: CliSession;
    }>(`/api/sessions/${id}/messages`, {
      method: 'POST',
      body: JSON.stringify({ content }),
    }),

  stopSession: (id: string) =>
    request<{ session: CliSession }>(`/api/sessions/${id}/stop`, {
      method: 'POST',
      body: '{}',
    }),

  resolveSessionPermission: (
    id: string,
    reqId: string,
    optionId: string | null,
    approveAllForSession?: boolean
  ) =>
    request<{ session: CliSession }>(`/api/sessions/${id}/permissions/${reqId}`, {
      method: 'POST',
      body: JSON.stringify({ optionId, approveAllForSession }),
    }),

  clearSessionMessages: (id: string) =>
    request<{ session: CliSession }>(`/api/sessions/${id}/messages`, {
      method: 'DELETE',
    }),

  getSessionMessageLog: (sessionId: string, msgId: string) =>
    request<{ exists: boolean; content: string; truncated: boolean }>(
      `/api/sessions/${sessionId}/messages/${msgId}/log`
    ),

  startSessionPty: (id: string, dims?: { cols?: number; rows?: number }) =>
    request<{ alive: boolean; state: string; pid?: number; cwd: string; title: string }>(
      `/api/sessions/${id}/pty/start`,
      {
        method: 'POST',
        body: JSON.stringify(dims ?? {}),
      }
    ),

  stopSessionPty: (id: string) =>
    request<{ ok: boolean; id: string }>(`/api/sessions/${id}/pty/stop`, {
      method: 'POST',
      body: '{}',
    }),

  restartSessionPty: (id: string, dims?: { cols?: number; rows?: number }) =>
    request<{ alive: boolean; state: string; pid?: number; cwd: string; title: string }>(
      `/api/sessions/${id}/pty/restart`,
      {
        method: 'POST',
        body: JSON.stringify(dims ?? {}),
      }
    ),

  injectSessionPty: (id: string, prompt?: string) =>
    request<{ alive: boolean; briefPath?: string; injectedCount: number; writtenLine: string }>(
      `/api/sessions/${id}/pty/inject`,
      {
        method: 'POST',
        body: JSON.stringify(prompt ? { prompt } : {}),
      }
    ),

  getSessionPtyTranscript: (id: string) =>
    request<{ sessionId: string; state: string; transcript: string }>(
      `/api/sessions/${id}/pty/transcript`
    ),

  mountSessionContext: (
    id: string,
    payload: {
      kind: 'cli' | 'text' | 'file';
      sourceSessionId?: string;
      filePath?: string;
      title?: string;
      syncMode?: 'latest' | 'snapshot';
      content?: string;
    }
  ) =>
    request<{ session: CliSession }>(`/api/sessions/${id}/contexts`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  updateSessionContext: (
    sessionId: string,
    ctxId: string,
    patch: {
      enabled?: boolean;
      syncMode?: 'latest' | 'snapshot';
      title?: string;
      content?: string;
    }
  ) =>
    request<{ session: CliSession }>(`/api/sessions/${sessionId}/contexts/${ctxId}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),

  deleteSessionContext: (sessionId: string, ctxId: string) =>
    request<{ session: CliSession }>(`/api/sessions/${sessionId}/contexts/${ctxId}`, {
      method: 'DELETE',
    }),

  // ─── Project Blackboard (BLACKBOARD.md) ───────────────────────────────────

  getProjectBlackboard: (projectId: string) =>
    request<ProjectBlackboardSnapshot>(`/api/projects/${projectId}/blackboard`),

  upsertBlackboardEntry: (
    projectId: string,
    payload: {
      key: string;
      title?: string;
      summary: string;
      content: string;
      tags?: string[];
      reducer?: BlackboardReducer;
      pinned?: boolean;
      locked?: boolean;
    }
  ) =>
    request<{ entry: BlackboardEntry }>(`/api/projects/${projectId}/blackboard/entries`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),

  deleteBlackboardEntry: (projectId: string, key: string) =>
    request<{ ok: boolean; key: string }>(
      `/api/projects/${projectId}/blackboard/entry?key=${encodeURIComponent(key)}`,
      { method: 'DELETE' }
    ),

  getBlackboardRevisions: (projectId: string, key?: string) =>
    request<{ revisions: BlackboardRevision[] }>(
      `/api/projects/${projectId}/blackboard/revisions${key ? `?key=${encodeURIComponent(key)}` : ''}`
    ),

  rollbackBlackboardEntry: (projectId: string, key: string, version: number) =>
    request<{ entry: BlackboardEntry }>(`/api/projects/${projectId}/blackboard/rollback`, {
      method: 'POST',
      body: JSON.stringify({ key, version }),
    }),

  saveBlackboardRaw: (projectId: string, markdown: string) =>
    request<{ filePath: string; entries: BlackboardEntry[]; markdown: string }>(
      `/api/projects/${projectId}/blackboard/raw`,
      {
        method: 'PUT',
        body: JSON.stringify({ markdown }),
      }
    ),

  reloadBlackboardFromDisk: (projectId: string) =>
    request<{ filePath: string; exists: boolean; entries: BlackboardEntry[]; markdown: string }>(
      `/api/projects/${projectId}/blackboard/reload`,
      { method: 'POST', body: '{}' }
    ),

  resolveBlackboardProposal: (
    projectId: string,
    proposalId: string,
    decision: 'accept' | 'reject',
    note?: string
  ) =>
    request<{ proposal: BlackboardProposal; entry?: BlackboardEntry }>(
      `/api/projects/${projectId}/blackboard/proposals/${proposalId}/resolve`,
      {
        method: 'POST',
        body: JSON.stringify({ decision, note }),
      }
    ),

  // ─── Project-Scoped Workflows (DAG driving Live Sessions) ─────────────────

  getProjectRuns: (projectId: string) =>
    request<{
      runs: RunRecord[];
      executionsByRun: Record<string, NodeExecution[]>;
      approvals: ApprovalItem[];
    }>(`/api/projects/${projectId}/runs`),

  startProjectWorkflow: (
    projectId: string,
    payload: {
      mode: 'playbook' | 'decompose' | 'custom';
      playbookId?: 'dual-blind' | 'build-blind-review' | 'decompose-dispatch';
      goal: string;
      plannerProfileId?: string;
      skillId?: string;
      overrides?: Record<string, unknown>;
      graph?: WorkflowGraph;
    }
  ) =>
    request<{ run: RunRecord; sessions: CliSession[] }>(
      `/api/projects/${projectId}/workflows/start`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    ),

  runProjectCanvasDag: (
    projectId: string,
    payload: {
      goal: string;
      sessionIds?: string[];
      nodePrompts?: Record<string, string>;
    }
  ) =>
    request<{ run: RunRecord }>(`/api/projects/${projectId}/workflows/run-canvas`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  markWorkflowNodePassed: (runId: string, nodeId: string) =>
    request<{ run: RunRecord; execution: NodeExecution }>(
      `/api/runs/${runId}/nodes/${nodeId}/mark-passed`,
      {
        method: 'POST',
        body: '{}',
      }
    ),

  // ─── Legacy Workflow / Run APIs (preserved for tests & compatibility) ─────

  buildPlaybook: (payload: {
    playbookId: 'dual-blind' | 'build-blind-review' | 'decompose-dispatch';
    goal: string;
    overrides?: Record<string, unknown>;
  }) =>
    request<{ graph: WorkflowGraph }>('/api/playbooks/build', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  decompose: (payload: { goal: string; plannerProfileId?: string; skillId?: string }) =>
    request<{ graph: WorkflowGraph; matchedSkill: DispatchSkill | null; plannerUsed: string }>(
      '/api/decompose',
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    ),

  getSkills: () => request<{ skills: DispatchSkill[] }>('/api/skills'),
  compileSkill: (payload: {
    name: string;
    description?: string;
    triggerKeywords: string[];
    autoRunMode: 'assisted' | 'auto';
    graph: WorkflowGraph;
  }) =>
    request<{ skill: DispatchSkill }>('/api/skills/compile', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  updateSkill: (id: string, patch: Partial<DispatchSkill>) =>
    request<{ skill: DispatchSkill }>(`/api/skills/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  deleteSkill: (id: string) =>
    request<{ ok: boolean }>(`/api/skills/${id}`, { method: 'DELETE' }),

  getRuns: () => request<{ runs: RunRecord[] }>('/api/runs'),
  getRunDetail: (id: string) =>
    request<{
      run: RunRecord;
      executions: NodeExecution[];
      artifacts: ContextArtifact[];
      approvals: ApprovalItem[];
    }>(`/api/runs/${id}`),
  startRun: (payload: { goal: string; graph: WorkflowGraph }) =>
    request<{ run: RunRecord }>('/api/runs', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  cancelRun: (id: string) =>
    request<{ run: RunRecord }>(`/api/runs/${id}/cancel`, { method: 'POST', body: '{}' }),
  getRunEvents: (id: string, nodeId?: string) =>
    request<{ events: AuditEventRecord[] }>(
      `/api/runs/${id}/events${nodeId ? `?nodeId=${encodeURIComponent(nodeId)}` : ''}`
    ),
  cancelNode: (runId: string, nodeId: string) =>
    request<{ execution: NodeExecution }>(`/api/runs/${runId}/nodes/${nodeId}/cancel`, {
      method: 'POST',
      body: '{}',
    }),
  deleteRun: (id: string) =>
    request<{ ok: boolean; id: string }>(`/api/runs/${id}`, { method: 'DELETE' }),

  getApprovals: () => request<{ approvals: ApprovalItem[] }>('/api/approvals'),
  resolveApproval: (id: string, status: 'approved' | 'rejected', resolutionNote?: string) =>
    request<{ approval: ApprovalItem }>(`/api/approvals/${id}/resolve`, {
      method: 'POST',
      body: JSON.stringify({ status, resolutionNote }),
    }),
};
