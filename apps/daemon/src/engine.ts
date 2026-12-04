import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import { getAdapter, spawnCliProcess } from '@agent-manager/adapters';
import type {
  AgentProfile,
  ApprovalItem,
  ChatReceipt,
  CliSession,
  MountedContext,
  NodeExecution,
  NodeExecutionStatus,
  RunRecord,
  TaskNode,
  UnifiedAgentEvent,
  WorkflowGraph,
} from '@agent-manager/shared';
import { ContextHub } from './context-hub.js';
import type { AppDatabase } from './db.js';
import type { SessionEngine } from './session-engine.js';
import { WorkspaceManager } from './workspace.js';

interface ActiveExecutionHandle {
  cancel: () => Promise<void>;
}

export class WorkflowEngine extends EventEmitter {
  readonly db: AppDatabase;
  readonly sessionEngine?: SessionEngine;
  readonly contextHub: ContextHub;
  readonly workspaceMgr: WorkspaceManager;
  private activeHandles = new Map<string, Map<string, ActiveExecutionHandle>>();
  private schedulingRuns = new Set<string>();
  private rescheduleRequested = new Set<string>();
  private cancelledNodes = new Set<string>();

  constructor(db: AppDatabase, sessionEngine?: SessionEngine) {
    super();
    this.db = db;
    this.sessionEngine = sessionEngine;
    this.contextHub = new ContextHub(db.dataDir, db);
    this.workspaceMgr = new WorkspaceManager(db.dataDir);
  }

  private syncSessionWorkflowStatus(
    sessionId: string | undefined,
    status: NodeExecutionStatus
  ): void {
    if (!sessionId || !this.sessionEngine) return;
    const sess = this.db.getSession(sessionId);
    if (!sess) return;
    if (sess.workflowNodeStatus === status) return;
    sess.workflowNodeStatus = status;
    sess.updatedAt = new Date().toISOString();
    this.db.upsertSession(sess);
    this.sessionEngine.emit('session:update', sess);
  }

  private provisionNodeSessions(run: RunRecord): Record<string, string> {
    const projectId = run.projectId;
    if (!projectId || !this.sessionEngine) {
      return run.nodeSessionIds ?? {};
    }

    const profiles = this.db.listAgentProfiles();
    const mapping: Record<string, string> = { ...(run.nodeSessionIds ?? {}) };
    const newlyCreatedIds = new Set<string>();
    const now = new Date().toISOString();

    for (let i = 0; i < run.graph.nodes.length; i++) {
      const node = run.graph.nodes[i];
      const existingId = mapping[node.id];
      const existingSess = existingId ? this.db.getSession(existingId) : undefined;
      if (existingSess) {
        const workflowBinding: CliSession['workflowBinding'] =
          existingSess.workflowRunId && existingSess.workflowBinding !== 'borrowed'
            ? 'owned'
            : 'borrowed';
        const updatedExisting: CliSession = {
          ...existingSess,
          workflowRunId: run.id,
          workflowNodeId: node.id,
          workflowRole: node.kind,
          workflowNodeStatus: 'pending',
          workflowBinding,
          updatedAt: now,
        };
        this.db.upsertSession(updatedExisting);
        this.sessionEngine.emit('session:update', updatedExisting);
        continue;
      }

      const profile =
        profiles.find((p) => p.id === node.assignedProfileId) ??
        profiles.find((p) => p.adapter === 'mock') ??
        profiles[0];
      const safeNodeSlug = node.id.replace(/[^a-zA-Z0-9]/g, '').slice(0, 10) || `n${i}`;
      const sessionId = `cli_wf_${Date.now().toString(36)}_${safeNodeSlug}_${Math.random()
        .toString(36)
        .slice(2, 5)}`;

      const created: CliSession = {
        id: sessionId,
        projectId,
        title: node.title,
        profileId: profile.id,
        modelOverride: node.modelOverride?.trim() || profile.defaultModel,
        workspaceMode: node.workspaceMode,
        blackboardMode: 'off',
        blackboardAccess: 'propose',
        status: 'idle',
        maxContextTokens: 200000,
        selfTokens: 0,
        position: node.position,
        mountedContexts: [],
        workflowRunId: run.id,
        workflowNodeId: node.id,
        workflowRole: node.kind,
        workflowNodeStatus: 'pending',
        workflowBinding: 'owned',
        createdAt: now,
        updatedAt: now,
      };
      this.db.upsertSession(created);
      mapping[node.id] = sessionId;
      newlyCreatedIds.add(sessionId);
    }

    // Wire mountedContexts for newly created workflow sessions so the canvas displays DAG edges immediately
    const nodeMap = new Map(run.graph.nodes.map((n) => [n.id, n]));
    for (const node of run.graph.nodes) {
      const targetSid = mapping[node.id];
      if (!targetSid || !newlyCreatedIds.has(targetSid)) continue;
      const targetSess = this.db.getSession(targetSid);
      if (!targetSess) continue;

      const incomingEdges = run.graph.edges.filter((e) => e.targetNodeId === node.id);
      const mounts: MountedContext[] = [];
      for (const edge of incomingEdges) {
        const srcSid = mapping[edge.sourceNodeId];
        if (!srcSid || srcSid === targetSid) continue;
        const srcNode = nodeMap.get(edge.sourceNodeId);
        mounts.push({
          id: `ctx_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
          kind: 'cli',
          sourceSessionId: srcSid,
          title: srcNode?.title ?? edge.sourceNodeId,
          syncMode: 'latest',
          enabled: edge.policy.shareMode !== 'isolated',
          estimatedTokens: 0,
          createdAt: now,
        });
      }
      targetSess.mountedContexts = mounts;
      this.db.upsertSession(targetSess);
    }

    for (const sid of newlyCreatedIds) {
      const s = this.db.getSession(sid);
      if (s) this.sessionEngine.emit('session:update', s);
    }

    return mapping;
  }

  async startRun(
    graph: WorkflowGraph,
    goal: string,
    options?: {
      projectId?: string;
      existingNodeSessionIds?: Record<string, string>;
    }
  ): Promise<RunRecord> {
    const runId = `run_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const now = new Date().toISOString();

    const run: RunRecord = {
      id: runId,
      graphId: graph.id,
      ...(options?.projectId ? { projectId: options.projectId } : {}),
      goal,
      status: 'running',
      graph,
      ...(options?.existingNodeSessionIds
        ? { nodeSessionIds: { ...options.existingNodeSessionIds } }
        : {}),
      totalBudgetUsd: graph.globalStopLoss?.maxBudgetUsd,
      spentUsd: 0,
      startedAt: now,
    };

    if (this.sessionEngine && run.projectId) {
      run.nodeSessionIds = this.provisionNodeSessions(run);
    }

    this.db.upsertRun(run);
    this.emit('run:update', run);

    void this.scheduleNext(runId);
    return run;
  }

  private async scheduleNext(runId: string): Promise<void> {
    if (this.schedulingRuns.has(runId)) {
      this.rescheduleRequested.add(runId);
      return;
    }
    this.schedulingRuns.add(runId);

    try {
      const run = this.db.getRun(runId);
      if (!run || run.status !== 'running') return;

      const graph = run.graph;
      const executions = this.db.listNodeExecutions(runId);
      const latestByNode = new Map<string, NodeExecution>();
      for (const ex of executions) {
        const prev = latestByNode.get(ex.nodeId);
        if (!prev || ex.round >= prev.round) {
          latestByNode.set(ex.nodeId, ex);
        }
      }

      // Wait for any currently running sibling nodes to finish before marking run failed/cancelled
      const hasRunning = Array.from(latestByNode.values()).some((e) => e.status === 'running');
      const failedNode = Array.from(latestByNode.values()).find((e) => e.status === 'failed');
      const stoppedNode = Array.from(latestByNode.values()).find((e) => e.status === 'stopped');
      if ((failedNode || stoppedNode) && !hasRunning) {
        run.status = failedNode ? 'failed' : 'cancelled';
        run.finishedAt = new Date().toISOString();
        this.db.upsertRun(run);
        this.emit('run:update', run);
        return;
      }
      if ((failedNode || stoppedNode) && hasRunning) {
        return;
      }

      // Check if all nodes have passed
      const allPassed =
        graph.nodes.length > 0 &&
        graph.nodes.every((n) => latestByNode.get(n.id)?.status === 'passed');
      if (allPassed) {
        run.status = 'completed';
        run.finishedAt = new Date().toISOString();
        this.db.upsertRun(run);
        this.emit('run:update', run);
        return;
      }

      // Find ready nodes: no execution yet (or explicitly re-queued as pending), and all incoming upstream nodes are passed
      const readyNodes: Array<{ node: TaskNode; round: number }> = [];
      for (const node of graph.nodes) {
        const latest = latestByNode.get(node.id);
        if (latest && latest.status !== 'pending') continue;

        const incomingEdges = graph.edges.filter((e) => e.targetNodeId === node.id);
        const upstreamReady = incomingEdges.every(
          (e) => latestByNode.get(e.sourceNodeId)?.status === 'passed'
        );

        if (upstreamReady) {
          readyNodes.push({ node, round: latest?.round ?? 1 });
        }
      }

      for (const { node, round } of readyNodes) {
        void this.executeNode(run, node, round);
      }
    } finally {
      this.schedulingRuns.delete(runId);
      if (this.rescheduleRequested.delete(runId)) {
        void this.scheduleNext(runId);
      }
    }
  }

  private async executeNode(run: RunRecord, node: TaskNode, round: number): Promise<void> {
    const runId = run.id;
    const profiles = this.db.listAgentProfiles();
    const profile: AgentProfile =
      profiles.find((p) => p.id === node.assignedProfileId) ??
      profiles.find((p) => p.adapter === 'mock') ??
      profiles[0];

    const execId = `exec_${runId}_${node.id}_r${round}`;
    const logDir = path.join(this.db.dataDir, 'runs', runId, 'logs');
    await fs.mkdir(logDir, { recursive: true });
    const logPath = path.join(logDir, `${node.id}_r${round}.ndjson`);

    const ws = await this.workspaceMgr.prepareWorkspace({
      runId,
      nodeId: node.id,
      repoRoot: run.graph.repoRoot,
      workspaceMode: node.workspaceMode,
    });

    const allExecutions = this.db.listNodeExecutions(runId);
    const allArtifacts = this.db.listArtifacts(runId);

    const ctxResult = await this.contextHub.prepareNodeContext({
      runId,
      graph: run.graph,
      node,
      round,
      executions: allExecutions,
      artifacts: allArtifacts,
    });

    const modelUsed = node.modelOverride?.trim() || profile.defaultModel?.trim();
    const mappedSessionId = run.nodeSessionIds?.[node.id];
    const backingSession =
      this.sessionEngine && run.projectId && mappedSessionId
        ? this.db.getSession(mappedSessionId)
        : undefined;

    const exec: NodeExecution = {
      id: execId,
      runId,
      nodeId: node.id,
      round,
      ...(backingSession ? { sessionId: backingSession.id } : {}),
      profileId: backingSession?.profileId ?? profile.id,
      modelUsed: backingSession?.modelOverride?.trim() || modelUsed,
      status: 'running',
      workspacePath: ws.workspacePath,
      branchName: ws.branchName,
      briefPath: ctxResult.briefPath,
      briefPreview: ctxResult.briefPreview,
      injectedSources: ctxResult.injectedSources,
      blockedSources: ctxResult.blockedSources,
      usage: {},
      logPath,
      startedAt: new Date().toISOString(),
    };

    this.db.upsertNodeExecution(exec);
    this.emit('node:update', exec);

    const adapter = getAdapter(profile.adapter);
    const prompt = node.promptTemplate.replace(/\{\{goal\}\}/g, run.goal);

    let outputText = '';
    let sawStreamTextDelta = false;
    let errorMessage: string | undefined;
    let costUsd = 0;
    let inputTokens: number | undefined;
    let outputTokens: number | undefined;
    const stderrLines: string[] = [];
    const startMs = Date.now();
    let lastFlushAt = 0;

    const emitEvent = (ev: UnifiedAgentEvent) => {
      if (ev.type === 'text_delta' && typeof ev.payload.text === 'string') {
        if (ev.payload.isSnapshot === true) {
          if (!sawStreamTextDelta) {
            outputText += ev.payload.text;
          }
        } else {
          sawStreamTextDelta = true;
          outputText += ev.payload.text;
        }
      } else if (ev.type === 'usage') {
        if (typeof ev.payload.costUsd === 'number') costUsd += ev.payload.costUsd;
        if (typeof ev.payload.inputTokens === 'number') {
          inputTokens = (inputTokens ?? 0) + ev.payload.inputTokens;
        }
        if (typeof ev.payload.outputTokens === 'number') {
          outputTokens = (outputTokens ?? 0) + ev.payload.outputTokens;
        }
      } else if (ev.type === 'completed') {
        if (typeof ev.payload.resultText === 'string' && ev.payload.resultText.length > outputText.length) {
          outputText = ev.payload.resultText;
        }
        if (typeof ev.payload.costUsd === 'number') costUsd = ev.payload.costUsd;
        if (typeof ev.payload.inputTokens === 'number') inputTokens = ev.payload.inputTokens;
        if (typeof ev.payload.outputTokens === 'number') outputTokens = ev.payload.outputTokens;
      }
      this.db.appendAuditEvent(runId, node.id, ev.type, ev.payload);
      void fs.appendFile(logPath, JSON.stringify(ev) + '\n', 'utf8');
      this.emit('node:event', ev);

      if (
        (ev.type === 'text_delta' || ev.type === 'usage' || ev.type === 'completed') &&
        Date.now() - lastFlushAt >= 800
      ) {
        exec.outputText = outputText;
        exec.usage = {
          inputTokens,
          outputTokens,
          costUsd,
          durationMs: Date.now() - startMs,
        };
        this.db.upsertNodeExecution(exec);
        this.emit('node:update', exec);
        lastFlushAt = Date.now();
      }
    };

    const abortController = new AbortController();
    let runMap = this.activeHandles.get(runId);
    if (!runMap) {
      runMap = new Map();
      this.activeHandles.set(runId, runMap);
    }

    try {
      if (backingSession && this.sessionEngine) {
        const latestSess = this.db.getSession(backingSession.id) ?? backingSession;
        const shouldIsolateWs =
          node.workspaceMode === 'git-worktree' || node.workspaceMode === 'isolated-dir';
        latestSess.customWorkspacePath = shouldIsolateWs ? ws.workspacePath : undefined;
        latestSess.workflowNodeStatus = 'running';
        latestSess.updatedAt = new Date().toISOString();
        this.db.upsertSession(latestSess);
        this.sessionEngine.emit('session:update', latestSess);

        const managedReceipt: ChatReceipt = {
          injected: ctxResult.injectedSources.map((src) => ({
            id: src.nodeId,
            title: src.nodeTitle,
            tokens: 0,
          })),
          isolated: ctxResult.blockedSources.map((src) => src.nodeTitle),
        };

        const { assistantMessage } = await this.sessionEngine.sendMessage(
          backingSession.id,
          prompt,
          {
            briefPath: ctxResult.briefPath,
            skipMountedContexts: true,
            managedReceipt,
            timeoutMs: node.stopLoss?.maxDurationMs ?? 600_000,
          }
        );

        exec.assistantMessageId = assistantMessage.id;
        if (assistantMessage.rawLogPath) {
          exec.logPath = assistantMessage.rawLogPath;
        }
        this.db.upsertNodeExecution(exec);
        this.emit('node:update', exec);

        runMap.set(node.id, {
          cancel: async () => {
            await this.sessionEngine!.stopSession(backingSession.id);
          },
        });

        const finalMsg = await this.sessionEngine.waitForMessageCompletion(assistantMessage.id);
        outputText = finalMsg.content ?? '';
        inputTokens = finalMsg.inputTokens;
        outputTokens = finalMsg.outputTokens;
        costUsd = finalMsg.costUsd ?? 0;
        if (finalMsg.rawLogPath) {
          exec.logPath = finalMsg.rawLogPath;
        }
        if (finalMsg.status === 'failed') {
          errorMessage = finalMsg.errorMessage || 'CLI 会话执行失败';
        } else if (finalMsg.status === 'stopped') {
          this.cancelledNodes.add(`${runId}:${node.id}`);
        }
      } else if (adapter.runSimulated) {
        runMap.set(node.id, {
          cancel: async () => abortController.abort(),
        });
        const res = await adapter.runSimulated(
          { profile, node, execution: exec, prompt, briefPath: ctxResult.briefPath },
          emitEvent,
          abortController.signal
        );
        if (res.outputText && res.outputText.length >= outputText.length) {
          outputText = res.outputText;
        }
        costUsd = res.usage?.costUsd ?? costUsd;
        inputTokens = res.usage?.inputTokens ?? inputTokens;
        outputTokens = res.usage?.outputTokens ?? outputTokens;
      } else {
        const runtimeDir = path.join(
          this.db.dataDir,
          'runs',
          runId,
          'runtime',
          `${node.id}_r${round}`
        );
        const spec = await adapter.buildInvocation({
          profile,
          node,
          execution: exec,
          prompt,
          runtimeDir,
          briefPath: ctxResult.briefPath,
        });

        emitEvent({
          timestamp: new Date().toISOString(),
          runId,
          nodeId: node.id,
          type: 'status',
          payload: {
            stage: 'process_started',
            adapter: profile.adapter,
            command: path.basename(spec.command),
            model: exec.modelUsed ?? 'CLI 默认',
          },
        });

        const timeoutMs = node.stopLoss?.maxDurationMs ?? 600_000;
        const proc = spawnCliProcess(
          spec,
          (line) => {
            const ev = adapter.parseLine(line, { runId, nodeId: node.id }, profile);
            if (ev) emitEvent(ev);
          },
          (errLine) => {
            const trimmedErr = errLine.trim();
            if (trimmedErr) {
              stderrLines.push(trimmedErr);
              if (stderrLines.length > 20) stderrLines.shift();
              emitEvent({
                timestamp: new Date().toISOString(),
                runId,
                nodeId: node.id,
                type: 'status',
                payload: { stderr: trimmedErr },
              });
            }
          },
          { timeoutMs }
        );

        runMap.set(node.id, { cancel: proc.cancel });
        const { exitCode, timedOut } = await proc.promise;

        for (const tmp of spec.tempFilesToCleanup) {
          void fs.rm(tmp, { force: true });
        }

        if (timedOut) {
          errorMessage = `CLI 执行超时（已达 ${Math.round(timeoutMs / 1000)} 秒上限，进程已自动止损终止）`;
        } else if (exitCode !== 0) {
          const stderrTail = stderrLines.slice(-4).join(' | ');
          const zcodeHint = /Select a model before sending a message/i.test(stderrTail)
            ? '（ZCode 独立 CLI 需独立凭据授权，请在项目根目录 PowerShell 运行：powershell -ExecutionPolicy Bypass -File .\\scripts\\zcode-login.ps1）'
            : '';
          errorMessage = stderrTail
            ? `CLI 进程非零退出 (exitCode=${exitCode}): ${stderrTail}${zcodeHint}`
            : `CLI 进程非零退出 (exitCode=${exitCode})`;
        }
      }
    } catch (err) {
      errorMessage = err instanceof Error ? err.message : String(err);
    } finally {
      runMap.delete(node.id);
    }

    if (this.cancelledNodes.delete(`${runId}:${node.id}`)) {
      exec.status = 'stopped';
      exec.outputText = outputText;
      exec.errorMessage = '已由用户手动中止该节点';
      exec.usage = { inputTokens, outputTokens, costUsd, durationMs: Date.now() - startMs };
      exec.finishedAt = new Date().toISOString();
      this.db.upsertNodeExecution(exec);
      this.emit('node:update', exec);
      this.syncSessionWorkflowStatus(exec.sessionId, 'stopped');
      void this.scheduleNext(runId);
      return;
    }

    const currentRun = this.db.getRun(runId);
    if (!currentRun || currentRun.status === 'cancelled') {
      exec.status = 'stopped';
      exec.finishedAt = new Date().toISOString();
      this.db.upsertNodeExecution(exec);
      this.emit('node:update', exec);
      this.syncSessionWorkflowStatus(exec.sessionId, 'stopped');
      return;
    }

    const durationMs = Date.now() - startMs;
    exec.outputText = outputText;
    exec.errorMessage = errorMessage;
    exec.usage = { inputTokens, outputTokens, costUsd, durationMs };
    exec.finishedAt = new Date().toISOString();

    if (errorMessage) {
      exec.status = 'failed';
      this.db.upsertNodeExecution(exec);
      this.emit('node:update', exec);
      this.syncSessionWorkflowStatus(exec.sessionId, 'failed');
      void this.scheduleNext(runId);
      return;
    }

    await this.contextHub.saveArtifact({
      runId,
      nodeId: node.id,
      round,
      name: 'output.md',
      kind: 'markdown',
      content: outputText || '（空输出）',
    });

    currentRun.spentUsd = Number((currentRun.spentUsd + costUsd).toFixed(4));
    this.db.upsertRun(currentRun);
    this.emit('run:update', currentRun);

    // Handle blind_review / review_loop gate and stop-loss
    if (node.kind === 'gate' && /VERDICT:\s*FAIL/i.test(outputText)) {
      const incomingReviewEdge = currentRun.graph.edges.find(
        (e) => e.targetNodeId === node.id && e.edgeKind === 'review_loop'
      );
      const maxRounds =
        incomingReviewEdge?.policy.loopGuard?.maxRounds ??
        node.stopLoss?.maxRounds ??
        currentRun.graph.globalStopLoss?.maxRounds ??
        2;

      if (incomingReviewEdge && round < maxRounds) {
        exec.status = 'passed';
        this.db.upsertNodeExecution(exec);
        this.emit('node:update', exec);
        this.syncSessionWorkflowStatus(exec.sessionId, 'passed');

        // Re-queue both worker and gate for next round
        const nextRound = round + 1;
        const workerId = incomingReviewEdge.sourceNodeId;
        const workerNode = currentRun.graph.nodes.find((n) => n.id === workerId);
        if (workerNode) {
          const workerSessId = currentRun.nodeSessionIds?.[workerId];
          const gateSessId = currentRun.nodeSessionIds?.[node.id];
          const nextWorkerExec: NodeExecution = {
            id: `exec_${runId}_${workerId}_r${nextRound}`,
            runId,
            nodeId: workerId,
            round: nextRound,
            ...(workerSessId ? { sessionId: workerSessId } : {}),
            profileId: workerNode.assignedProfileId ?? profile.id,
            status: 'pending',
            workspacePath: '',
            injectedSources: [],
            blockedSources: [],
            usage: {},
            logPath: '',
          };
          const nextGateExec: NodeExecution = {
            id: `exec_${runId}_${node.id}_r${nextRound}`,
            runId,
            nodeId: node.id,
            round: nextRound,
            ...(gateSessId ? { sessionId: gateSessId } : {}),
            profileId: profile.id,
            status: 'pending',
            workspacePath: '',
            injectedSources: [],
            blockedSources: [],
            usage: {},
            logPath: '',
          };
          this.db.upsertNodeExecution(nextWorkerExec);
          this.db.upsertNodeExecution(nextGateExec);
          this.emit('node:update', nextWorkerExec);
          this.emit('node:update', nextGateExec);
          this.syncSessionWorkflowStatus(workerSessId, 'pending');
          this.syncSessionWorkflowStatus(gateSessId, 'pending');
          void this.scheduleNext(runId);
          return;
        }
      } else {
        // Trigger Stop-Loss and escalate to Attention Inbox
        exec.status = 'waiting_approval';
        this.db.upsertNodeExecution(exec);
        this.emit('node:update', exec);
        this.syncSessionWorkflowStatus(exec.sessionId, 'waiting_approval');

        currentRun.status = 'paused_for_approval';
        this.db.upsertRun(currentRun);
        this.emit('run:update', currentRun);

        const approval: ApprovalItem = {
          id: `appr_${Date.now().toString(36)}`,
          runId,
          nodeId: node.id,
          reason: 'stop_loss_triggered',
          riskLevel: 'high',
          title: `止损熔断：${node.title} 已达最大返修轮次 (${round}/${maxRounds})`,
          summary: `盲审在第 ${round} 轮仍给出 FAIL 结论，为避免继续空烧 Token，系统已暂停并等待你拍板放行或终止。`,
          payload: { round, maxRounds, latestReview: outputText.slice(0, 1500) },
          status: 'pending',
          createdAt: new Date().toISOString(),
        };
        this.db.upsertApproval(approval);
        this.emit('approval:created', approval);
        return;
      }
    }

    exec.status = 'passed';
    this.db.upsertNodeExecution(exec);
    this.emit('node:update', exec);
    this.syncSessionWorkflowStatus(exec.sessionId, 'passed');
    void this.scheduleNext(runId);
  }

  async markNodePassed(
    runId: string,
    nodeId: string
  ): Promise<{ run: RunRecord; execution: NodeExecution } | null> {
    const run = this.db.getRun(runId);
    if (!run) return null;

    const executions = this.db.listNodeExecutions(runId).filter((e) => e.nodeId === nodeId);
    const latest = executions.at(-1);
    if (!latest) return null;

    const now = new Date().toISOString();
    const sessionId = latest.sessionId ?? run.nodeSessionIds?.[nodeId];
    if (sessionId && this.sessionEngine) {
      const latestText = this.sessionEngine.getLatestAssistantText(sessionId);
      if (latestText) {
        latest.outputText = latestText;
        await this.contextHub.saveArtifact({
          runId,
          nodeId,
          round: latest.round,
          name: 'output.md',
          kind: 'markdown',
          content: latestText,
        });
      }
    }

    latest.status = 'passed';
    latest.errorMessage = undefined;
    latest.finishedAt = now;
    this.db.upsertNodeExecution(latest);
    this.emit('node:update', latest);
    this.syncSessionWorkflowStatus(sessionId, 'passed');

    run.status = 'running';
    run.finishedAt = undefined;
    this.db.upsertRun(run);
    this.emit('run:update', run);
    void this.scheduleNext(runId);
    return { run, execution: latest };
  }

  private syncRemainingRunSessionsStopped(run: RunRecord): void {
    for (const node of run.graph.nodes) {
      const sid = run.nodeSessionIds?.[node.id];
      if (!sid) continue;
      const sess = this.db.getSession(sid);
      if (
        sess &&
        sess.workflowRunId === run.id &&
        sess.workflowNodeStatus !== 'passed' &&
        sess.workflowNodeStatus !== 'failed' &&
        sess.workflowNodeStatus !== 'stopped'
      ) {
        this.syncSessionWorkflowStatus(sid, 'stopped');
      }
    }
  }

  async resolveApproval(
    approvalId: string,
    decision: { status: 'approved' | 'rejected'; resolutionNote?: string }
  ): Promise<ApprovalItem | null> {
    const item = this.db.getApproval(approvalId);
    if (!item) return null;

    item.status = decision.status;
    item.resolutionNote = decision.resolutionNote;
    item.resolvedAt = new Date().toISOString();
    this.db.upsertApproval(item);

    const run = this.db.getRun(item.runId);
    if (run) {
      const execs = this.db.listNodeExecutions(run.id);
      const waiting = execs.find((e) => e.nodeId === item.nodeId && e.status === 'waiting_approval');

      if (decision.status === 'approved') {
        if (waiting) {
          waiting.status = 'passed';
          this.db.upsertNodeExecution(waiting);
          this.emit('node:update', waiting);
          this.syncSessionWorkflowStatus(
            waiting.sessionId ?? run.nodeSessionIds?.[item.nodeId],
            'passed'
          );
        }
        run.status = 'running';
        this.db.upsertRun(run);
        this.emit('run:update', run);
        void this.scheduleNext(run.id);
      } else {
        if (waiting) {
          waiting.status = 'stopped';
          this.db.upsertNodeExecution(waiting);
          this.emit('node:update', waiting);
          this.syncSessionWorkflowStatus(
            waiting.sessionId ?? run.nodeSessionIds?.[item.nodeId],
            'stopped'
          );
        }
        run.status = 'stopped_by_guard';
        run.finishedAt = new Date().toISOString();
        this.db.upsertRun(run);
        this.emit('run:update', run);
        this.syncRemainingRunSessionsStopped(run);
      }
    }

    return item;
  }

  async cancelRun(runId: string): Promise<RunRecord | null> {
    const run = this.db.getRun(runId);
    if (!run) return null;

    const now = new Date().toISOString();
    run.status = 'cancelled';
    run.finishedAt = now;
    this.db.upsertRun(run);
    this.emit('run:update', run);

    const handles = this.activeHandles.get(runId);
    if (handles) {
      for (const nodeId of handles.keys()) {
        this.cancelledNodes.add(`${runId}:${nodeId}`);
      }
      await Promise.all(Array.from(handles.values()).map((h) => h.cancel()));
      this.activeHandles.delete(runId);
    }

    for (const ex of this.db.listNodeExecutions(runId)) {
      if (
        ex.status === 'running' ||
        ex.status === 'pending' ||
        ex.status === 'waiting_barrier' ||
        ex.status === 'waiting_approval'
      ) {
        ex.status = 'stopped';
        ex.errorMessage = ex.errorMessage ?? '所属工作流已由用户中止';
        ex.finishedAt = ex.finishedAt ?? now;
        this.db.upsertNodeExecution(ex);
        this.emit('node:update', ex);
      }
    }

    for (const appr of this.db.listApprovals(runId)) {
      if (appr.status === 'pending') {
        appr.status = 'rejected';
        appr.resolutionNote = '所属工作流已中止';
        appr.resolvedAt = now;
        this.db.upsertApproval(appr);
      }
    }

    this.syncRemainingRunSessionsStopped(run);

    return run;
  }

  async cancelNode(runId: string, nodeId: string): Promise<NodeExecution | null> {
    const run = this.db.getRun(runId);
    this.cancelledNodes.add(`${runId}:${nodeId}`);
    const runMap = this.activeHandles.get(runId);
    const handle = runMap?.get(nodeId);
    if (handle) {
      runMap?.delete(nodeId);
      await handle.cancel();
    }

    const executions = this.db.listNodeExecutions(runId).filter((e) => e.nodeId === nodeId);
    const latest = executions.at(-1);
    if (!latest) return null;

    if (latest.status === 'running' || latest.status === 'pending') {
      latest.status = 'stopped';
      latest.errorMessage = '已由用户手动中止该节点';
      latest.finishedAt = new Date().toISOString();
      this.db.upsertNodeExecution(latest);
      this.emit('node:update', latest);
      this.syncSessionWorkflowStatus(latest.sessionId ?? run?.nodeSessionIds?.[nodeId], 'stopped');
      void this.scheduleNext(runId);
    }

    return latest;
  }
}
