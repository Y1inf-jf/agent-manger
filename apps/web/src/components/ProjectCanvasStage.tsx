import {
  computeSessionContextUsage,
  formatTokensCompact,
  PLAYBOOK_TEMPLATES,
  type AgentProfile,
  type ApprovalItem,
  type NodeExecution,
  type ProjectWithSessions,
  type RunRecord,
} from '@agent-manager/shared';
import { Check, GitBranch, Link2, Loader2, Play, Square, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';

interface ProjectCanvasStageProps {
  project: ProjectWithSessions;
  profiles: AgentProfile[];
  runs: RunRecord[];
  executionsByRun?: Record<string, NodeExecution[]>;
  approvals: ApprovalItem[];
  activeSessionId: string | null;
  onSelectSession: (sessionId: string) => void;
  onEnterChat: (sessionId: string) => void;
  onBackToChat: () => void;
  onMoveSession: (sessionId: string, position: { x: number; y: number }) => Promise<void>;
  onLinkSessions: (sourceSessionId: string, targetSessionId: string) => Promise<void>;
  onToggleEdge: (targetSessionId: string, ctxId: string, enabled: boolean) => Promise<void>;
  onStartPlaybook: (payload: {
    mode: 'playbook' | 'decompose';
    playbookId?: 'dual-blind' | 'build-blind-review' | 'decompose-dispatch';
    goal: string;
    overrides?: Record<string, unknown>;
  }) => Promise<void>;
  onRunCanvasDag: (goal: string, sessionIds: string[]) => Promise<void>;
  onCancelRun: (runId: string) => Promise<void>;
  onResolveApproval: (approvalId: string, status: 'approved' | 'rejected') => Promise<void>;
  onMarkNodePassed: (runId: string, nodeId: string) => Promise<void>;
  onDetachWorkflow: (sessionId: string) => Promise<void>;
}

const ADAPTER_DOT_COLOR: Record<string, string> = {
  'claude-code': 'var(--positive)',
  zcode: 'var(--signal)',
  'antigravity-cli': 'var(--fg-sec)',
  opencode: 'var(--warning)',
  'generic-cli': 'var(--signal)',
  mock: 'var(--fg-muted)',
};

const WORKFLOW_STATUS_LABEL: Record<string, { label: string; cls: string }> = {
  pending: { label: '排队中', cls: 'text-[var(--fg-muted)]' },
  waiting_barrier: { label: '等待上游', cls: 'text-[var(--fg-muted)]' },
  running: { label: '执行中', cls: 'text-[var(--signal)]' },
  waiting_approval: { label: '待拍板', cls: 'text-[var(--warning)]' },
  passed: { label: '已通过', cls: 'text-[var(--positive)]' },
  failed: { label: '失败', cls: 'text-[var(--negative)]' },
  stopped: { label: '已中止', cls: 'text-[var(--fg-muted)]' },
};

export function ProjectCanvasStage({
  project,
  profiles,
  runs,
  executionsByRun,
  approvals,
  activeSessionId,
  onSelectSession,
  onEnterChat,
  onBackToChat,
  onMoveSession,
  onLinkSessions,
  onToggleEdge,
  onStartPlaybook,
  onRunCanvasDag,
  onCancelRun,
  onResolveApproval,
  onMarkNodePassed,
  onDetachWorkflow,
}: ProjectCanvasStageProps) {
  const [linkSourceId, setLinkSourceId] = useState<string | null>(null);
  const [localPositions, setLocalPositions] = useState<Record<string, { x: number; y: number }>>({});
  const [scopeFilter, setScopeFilter] = useState<'all' | 'free' | string>('all');

  // Modals: Start Playbook Workflow & Run Current Canvas as DAG
  const [wfModalOpen, setWfModalOpen] = useState(false);
  const [wfPlaybookId, setWfPlaybookId] = useState<
    'dual-blind' | 'build-blind-review' | 'decompose-dispatch'
  >('dual-blind');
  const [wfGoal, setWfGoal] = useState('');
  const [wfAgentA, setWfAgentA] = useState('');
  const [wfAgentB, setWfAgentB] = useState('');
  const [wfAggregator, setWfAggregator] = useState('');
  const [wfReviewer, setWfReviewer] = useState('');
  const [wfBusy, setWfBusy] = useState(false);
  const [wfError, setWfError] = useState<string | null>(null);

  const [canvasRunOpen, setCanvasRunOpen] = useState(false);
  const [canvasGoal, setCanvasGoal] = useState('');
  const [canvasError, setCanvasError] = useState<string | null>(null);

  const surfaceRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<{
    sessionId: string;
    startX: number;
    startY: number;
    origX: number;
    origY: number;
    moved: boolean;
  } | null>(null);

  useEffect(() => {
    const next: Record<string, { x: number; y: number }> = {};
    for (const s of project.sessions) {
      next[s.id] = s.position;
    }
    setLocalPositions(next);
  }, [project.id, project.sessions]);

  useEffect(() => {
    setScopeFilter('all');
  }, [project.id]);

  useEffect(() => {
    function handleMove(ev: PointerEvent) {
      const d = dragRef.current;
      if (!d) return;
      const surface = surfaceRef.current;
      const maxX = Math.max(40, (surface?.clientWidth ?? 900) - 260);
      const maxY = Math.max(40, (surface?.clientHeight ?? 520) - 130);
      const x = Math.round(Math.max(12, Math.min(maxX, d.origX + (ev.clientX - d.startX))));
      const y = Math.round(Math.max(12, Math.min(maxY, d.origY + (ev.clientY - d.startY))));
      if (Math.abs(ev.clientX - d.startX) > 2 || Math.abs(ev.clientY - d.startY) > 2) {
        d.moved = true;
      }
      setLocalPositions((prev) => ({ ...prev, [d.sessionId]: { x, y } }));
    }

    function handleUp() {
      const d = dragRef.current;
      if (!d) return;
      dragRef.current = null;
      if (d.moved) {
        setLocalPositions((curr) => {
          const pos = curr[d.sessionId];
          if (pos) void onMoveSession(d.sessionId, pos);
          return curr;
        });
      }
    }

    window.addEventListener('pointermove', handleMove);
    window.addEventListener('pointerup', handleUp);
    return () => {
      window.removeEventListener('pointermove', handleMove);
      window.removeEventListener('pointerup', handleUp);
    };
  }, [onMoveSession]);

  const profileMap = new Map(profiles.map((p) => [p.id, p]));
  const runMap = useMemo(() => new Map(runs.map((r) => [r.id, r])), [runs]);
  const latestRun = runs[0] ?? null;

  const visibleSessions = useMemo(() => {
    if (scopeFilter === 'free') {
      return project.sessions.filter(
        (s) => !s.workflowRunId || s.workflowBinding === 'borrowed'
      );
    }
    if (scopeFilter !== 'all') {
      const targetRun = runMap.get(scopeFilter);
      const runMemberIds = new Set(Object.values(targetRun?.nodeSessionIds ?? {}));
      return project.sessions.filter(
        (s) => s.workflowRunId === scopeFilter || runMemberIds.has(s.id)
      );
    }
    return project.sessions;
  }, [project.sessions, scopeFilter, runMap]);

  const activeRunForBar = useMemo(() => {
    if (scopeFilter !== 'all' && scopeFilter !== 'free') {
      return runs.find((r) => r.id === scopeFilter) ?? latestRun;
    }
    const activeSession = project.sessions.find((s) => s.id === activeSessionId);
    if (activeSession?.workflowRunId) {
      return runs.find((r) => r.id === activeSession.workflowRunId) ?? latestRun;
    }
    return latestRun;
  }, [scopeFilter, runs, latestRun, project.sessions, activeSessionId]);

  const sessionMap = new Map(visibleSessions.map((s) => [s.id, s]));

  const edges: Array<{
    srcId: string;
    targetId: string;
    ctxId: string;
    enabled: boolean;
  }> = [];

  for (const target of visibleSessions) {
    for (const ctx of target.mountedContexts) {
      if (ctx.kind !== 'cli' || !ctx.sourceSessionId) continue;
      if (!sessionMap.has(ctx.sourceSessionId)) continue;
      edges.push({
        srcId: ctx.sourceSessionId,
        targetId: target.id,
        ctxId: ctx.id,
        enabled: ctx.enabled,
      });
    }
  }

  const linkSourceTitle =
    linkSourceId && linkSourceId !== '__pick__'
      ? (sessionMap.get(linkSourceId)?.title ?? '起点')
      : '';

  const pendingApprovalsForBar = activeRunForBar
    ? approvals.filter((a) => a.runId === activeRunForBar.id && a.status === 'pending')
    : [];

  const barSessions = activeRunForBar
    ? project.sessions.filter((s) => s.workflowRunId === activeRunForBar.id)
    : [];
  const barPassedCount = barSessions.filter((s) => s.workflowNodeStatus === 'passed').length;

  function openWorkflowModal() {
    const ready = profiles.filter((p) => p.enabled && p.health.status === 'ready');
    const pool = ready.length > 0 ? ready : profiles.filter((p) => p.enabled);
    const defaultId = pool[0]?.id ?? profiles[0]?.id ?? 'mock-default';
    setWfAgentA(defaultId);
    setWfAgentB(pool[1]?.id ?? defaultId);
    setWfAggregator(pool[2]?.id ?? defaultId);
    setWfReviewer(pool[1]?.id ?? defaultId);
    setWfGoal('');
    setWfError(null);
    setWfModalOpen(true);
  }

  async function handleSubmitWorkflow() {
    if (!wfGoal.trim() || wfBusy) return;
    setWfBusy(true);
    setWfError(null);
    try {
      await onStartPlaybook({
        mode: wfPlaybookId === 'decompose-dispatch' ? 'decompose' : 'playbook',
        playbookId: wfPlaybookId,
        goal: wfGoal.trim(),
        overrides: {
          ...(wfAgentA ? { agentA: wfAgentA } : {}),
          ...(wfAgentB ? { agentB: wfAgentB } : {}),
          ...(wfAggregator ? { aggregator: wfAggregator } : {}),
          ...(wfReviewer ? { reviewer: wfReviewer } : {}),
        },
      });
      setWfModalOpen(false);
    } catch (err) {
      setWfError(err instanceof Error ? err.message : String(err));
    } finally {
      setWfBusy(false);
    }
  }

  async function handleSubmitCanvasDag() {
    if (!canvasGoal.trim() || wfBusy) return;
    setWfBusy(true);
    setCanvasError(null);
    try {
      await onRunCanvasDag(
        canvasGoal.trim(),
        visibleSessions.map((s) => s.id)
      );
      setCanvasRunOpen(false);
      setCanvasGoal('');
    } catch (err) {
      setCanvasError(err instanceof Error ? err.message : String(err));
    } finally {
      setWfBusy(false);
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 p-6">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--hairline)] pb-3">
        <div className="flex flex-wrap items-baseline gap-3">
          <h2 className="text-[15px] font-medium text-[var(--fg)]">项目连线与 DAG 画布</h2>
          <span className="text-[13px] text-[var(--fg-muted)]">
            拖拽位置、连线共享，或一键按拓扑自动执行
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {runs.length > 0 && (
            <div className="inline-flex items-center gap-1 rounded-[8px] border border-[var(--hairline)] bg-[var(--card)] p-0.5 text-[12px]">
              <button
                type="button"
                onClick={() => setScopeFilter('all')}
                className={`h-7 rounded-[6px] px-2.5 font-medium ${
                  scopeFilter === 'all'
                    ? 'bg-[var(--fg)] text-[var(--bg)]'
                    : 'text-[var(--fg-muted)] hover:text-[var(--fg)]'
                }`}
              >
                全部
              </button>
              <button
                type="button"
                onClick={() => setScopeFilter('free')}
                className={`h-7 rounded-[6px] px-2.5 font-medium ${
                  scopeFilter === 'free'
                    ? 'bg-[var(--fg)] text-[var(--bg)]'
                    : 'text-[var(--fg-muted)] hover:text-[var(--fg)]'
                }`}
              >
                自由会话
              </button>
              {latestRun && (
                <button
                  type="button"
                  onClick={() => setScopeFilter(latestRun.id)}
                  className={`h-7 rounded-[6px] px-2.5 font-medium ${
                    scopeFilter === latestRun.id
                      ? 'bg-[var(--fg)] text-[var(--bg)]'
                      : 'text-[var(--fg-muted)] hover:text-[var(--fg)]'
                  }`}
                >
                  最新工作流
                </button>
              )}
            </div>
          )}

          <button
            type="button"
            onClick={() => setLinkSourceId((prev) => (prev === null ? '__pick__' : null))}
            className={`press-btn motion-ui inline-flex h-8 items-center gap-1.5 rounded-[8px] border px-3 text-[13px] font-medium ${
              linkSourceId !== null
                ? 'border-[var(--fg)] bg-[var(--fg)] text-[var(--bg)]'
                : 'border-[var(--hairline)] bg-[var(--card)] text-[var(--fg-sec)] hover:border-[var(--hairline-strong)] hover:text-[var(--fg)]'
            }`}
          >
            <Link2 className="h-4 w-4" strokeWidth={1.5} />
            <span>{linkSourceId !== null ? '取消连线' : '连线共享'}</span>
          </button>

          <button
            type="button"
            disabled={visibleSessions.length === 0}
            onClick={() => {
              setCanvasError(null);
              setCanvasRunOpen(true);
            }}
            className="press-btn motion-ui inline-flex h-8 items-center gap-1.5 rounded-[8px] border border-[var(--hairline)] bg-[var(--card)] px-3 text-[13px] font-medium text-[var(--fg)] hover:border-[var(--hairline-strong)] disabled:opacity-40"
          >
            <Play className="h-3.5 w-3.5" strokeWidth={1.6} />
            <span>按连线运行</span>
          </button>

          <button
            type="button"
            onClick={openWorkflowModal}
            className="press-btn motion-ui inline-flex h-8 items-center gap-1.5 rounded-[8px] bg-[var(--fg)] px-3 text-[13px] font-medium text-[var(--bg)] hover:opacity-90"
          >
            <GitBranch className="h-3.5 w-3.5" strokeWidth={1.6} />
            <span>新建工作流</span>
          </button>

          <button
            type="button"
            onClick={onBackToChat}
            className="press-btn motion-ui h-8 rounded-[8px] border border-[var(--hairline)] bg-[var(--card)] px-3 text-[13px] font-medium text-[var(--fg-sec)] hover:border-[var(--hairline-strong)] hover:text-[var(--fg)]"
          >
            返回对话
          </button>
        </div>
      </div>

      {activeRunForBar && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-[10px] border border-[var(--hairline)] bg-[var(--card)] px-3.5 py-2.5 text-[13px]">
          <div className="flex min-w-0 flex-wrap items-center gap-2.5">
            <GitBranch className="h-4 w-4 shrink-0 text-[var(--fg-muted)]" strokeWidth={1.5} />
            <span className="truncate font-medium text-[var(--fg)]">
              {activeRunForBar.graph.name}
            </span>
            <span
              className={`mono rounded-[5px] border border-[var(--hairline)] px-2 py-0.5 text-[11px] ${
                activeRunForBar.status === 'running'
                  ? 'text-[var(--signal)]'
                  : activeRunForBar.status === 'paused_for_approval'
                    ? 'text-[var(--warning)]'
                    : activeRunForBar.status === 'completed'
                      ? 'text-[var(--positive)]'
                      : activeRunForBar.status === 'failed'
                        ? 'text-[var(--negative)]'
                        : 'text-[var(--fg-muted)]'
              }`}
            >
              {activeRunForBar.status === 'running'
                ? 'DAG 运行中'
                : activeRunForBar.status === 'paused_for_approval'
                  ? '止损待拍板'
                  : activeRunForBar.status === 'completed'
                    ? '已完成'
                    : activeRunForBar.status === 'failed'
                      ? '存在失败节点'
                      : '已中止'}
            </span>
            {barSessions.length > 0 && (
              <span className="mono text-[12px] text-[var(--fg-muted)]">
                节点进度 {barPassedCount}/{barSessions.length}
              </span>
            )}
            <span className="truncate text-[12px] text-[var(--fg-muted)]">
              目标：{activeRunForBar.goal}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {pendingApprovalsForBar.map((appr) => (
              <div key={appr.id} className="flex items-center gap-1.5">
                <span className="text-[12px] text-[var(--warning)]">{appr.title}</span>
                <button
                  type="button"
                  onClick={() => void onResolveApproval(appr.id, 'approved')}
                  className="press-btn motion-ui inline-flex h-7 items-center gap-1 rounded-[6px] bg-[var(--fg)] px-2.5 text-[12px] font-medium text-[var(--bg)]"
                >
                  <Check className="h-3.5 w-3.5" strokeWidth={1.6} />
                  <span>放行继续</span>
                </button>
                <button
                  type="button"
                  onClick={() => void onResolveApproval(appr.id, 'rejected')}
                  className="press-btn motion-ui inline-flex h-7 items-center gap-1 rounded-[6px] border border-[var(--hairline)] px-2.5 text-[12px] text-[var(--fg-sec)] hover:text-[var(--negative)]"
                >
                  <X className="h-3.5 w-3.5" strokeWidth={1.6} />
                  <span>止损终止</span>
                </button>
              </div>
            ))}
            {activeRunForBar.status === 'running' && (
              <button
                type="button"
                onClick={() => void onCancelRun(activeRunForBar.id)}
                className="press-btn motion-ui inline-flex h-7 items-center gap-1 rounded-[6px] border border-[var(--hairline)] px-2.5 text-[12px] text-[var(--fg-sec)] hover:border-[var(--hairline-strong)] hover:text-[var(--negative)]"
              >
                <Square className="h-3 w-3" strokeWidth={1.6} />
                <span>中止工作流</span>
              </button>
            )}
          </div>
        </div>
      )}

      {linkSourceId !== null && (
        <div className="rounded-[8px] border border-[var(--hairline)] bg-[var(--card)] px-3 py-2 text-[13px] font-medium text-[var(--fg)]">
          {linkSourceId === '__pick__'
            ? '步骤 1/2：点击输出上下文的源 CLI 卡片'
            : `步骤 2/2：已选「${linkSourceTitle}」，点击接收上下文的目标 CLI 卡片`}
        </div>
      )}

      <div
        ref={surfaceRef}
        className="patch-grid relative min-h-[480px] flex-1 overflow-hidden rounded-[12px] border border-[var(--hairline)] select-none"
      >
        <svg className="pointer-events-auto absolute inset-0 h-full w-full">
          <defs>
            <marker
              id="amArrowOn"
              markerWidth="10"
              markerHeight="10"
              refX="8"
              refY="3"
              orient="auto"
            >
              <path d="M0,0 L0,6 L9,3 z" fill="var(--signal)" />
            </marker>
            <marker
              id="amArrowOff"
              markerWidth="10"
              markerHeight="10"
              refX="8"
              refY="3"
              orient="auto"
            >
              <path d="M0,0 L0,6 L9,3 z" fill="var(--fg-muted)" />
            </marker>
          </defs>

          {edges.map((edge) => {
            const srcPos = localPositions[edge.srcId] ?? { x: 48, y: 64 };
            const dstPos = localPositions[edge.targetId] ?? { x: 400, y: 64 };
            const x1 = srcPos.x + 244;
            const y1 = srcPos.y + 52;
            const x2 = dstPos.x;
            const y2 = dstPos.y + 52;
            const mx = (x1 + x2) / 2;
            const my = (y1 + y2) / 2;

            return (
              <g
                key={`${edge.srcId}_${edge.ctxId}`}
                style={{ cursor: 'pointer' }}
                onClick={() => void onToggleEdge(edge.targetId, edge.ctxId, !edge.enabled)}
              >
                <path
                  d={`M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}`}
                  fill="none"
                  stroke={edge.enabled ? 'var(--signal)' : 'var(--fg-muted)'}
                  strokeWidth={2}
                  strokeDasharray={edge.enabled ? undefined : '5 5'}
                  markerEnd={edge.enabled ? 'url(#amArrowOn)' : 'url(#amArrowOff)'}
                />
                <rect
                  x={mx - 36}
                  y={my - 11}
                  width={72}
                  height={22}
                  rx={6}
                  fill="var(--card)"
                  stroke="var(--hairline)"
                />
                <text
                  x={mx}
                  y={my + 4}
                  textAnchor="middle"
                  fontSize="12"
                  fill="var(--fg)"
                >
                  {edge.enabled ? '共享最新' : '已隔离'}
                </text>
              </g>
            );
          })}
        </svg>

        <div className="pointer-events-none absolute inset-0">
          {visibleSessions.map((sess) => {
            const pos = localPositions[sess.id] ?? sess.position;
            const prof = profileMap.get(sess.profileId);
            const isPermission =
              sess.pendingPermission?.status === 'pending' ||
              sess.ptyState === 'permission' ||
              sess.workflowNodeStatus === 'waiting_approval';
            const isWorking =
              !isPermission && (sess.status === 'running' || sess.ptyState === 'working');
            const isPtyOnline = !isWorking && !isPermission && sess.ptyState === 'idle';
            const dotColor = isWorking
              ? 'var(--signal)'
              : isPermission
                ? 'var(--warning)'
                : isPtyOnline
                  ? 'var(--positive)'
                  : (ADAPTER_DOT_COLOR[prof?.adapter ?? ''] ?? 'var(--fg-sec)');
            const extCount = sess.mountedContexts.filter((c) => c.enabled).length;
            const usage = computeSessionContextUsage(sess);
            const active = sess.id === activeSessionId;
            const wfMeta = sess.workflowNodeStatus
              ? WORKFLOW_STATUS_LABEL[sess.workflowNodeStatus]
              : undefined;
            const runExecs = sess.workflowRunId ? executionsByRun?.[sess.workflowRunId] : undefined;
            const latestNodeExec =
              runExecs && sess.workflowNodeId
                ? runExecs
                    .filter((ex) => ex.nodeId === sess.workflowNodeId)
                    .sort((a, b) => a.round - b.round)
                    .at(-1)
                : undefined;
            const hasStoppedOrFailedExec = runExecs
              ? latestNodeExec?.status === 'failed' || latestNodeExec?.status === 'stopped'
              : sess.workflowNodeStatus === 'failed' || sess.workflowNodeStatus === 'stopped';
            const canMarkPassed =
              Boolean(sess.workflowRunId && sess.workflowNodeId) &&
              (sess.workflowNodeStatus === 'failed' || sess.workflowNodeStatus === 'stopped') &&
              hasStoppedOrFailedExec;
            const canDetachWorkflow =
              Boolean(sess.workflowRunId) &&
              !canMarkPassed &&
              sess.status !== 'running' &&
              runMap.get(sess.workflowRunId!)?.status !== 'running';

            return (
              <div
                key={sess.id}
                onPointerDown={(e) => {
                  if (linkSourceId !== null) {
                    e.stopPropagation();
                    if (linkSourceId === '__pick__') {
                      setLinkSourceId(sess.id);
                    } else if (linkSourceId !== sess.id) {
                      const src = linkSourceId;
                      setLinkSourceId(null);
                      void onLinkSessions(src, sess.id);
                    }
                    return;
                  }
                  onSelectSession(sess.id);
                  dragRef.current = {
                    sessionId: sess.id,
                    startX: e.clientX,
                    startY: e.clientY,
                    origX: pos.x,
                    origY: pos.y,
                    moved: false,
                  };
                }}
                onDoubleClick={() => onEnterChat(sess.id)}
                style={{ left: pos.x, top: pos.y }}
                className={`pointer-events-auto absolute w-[244px] cursor-grab rounded-[12px] border bg-[var(--card)] p-4 text-[13px] active:cursor-grabbing ${
                  active
                    ? 'active-surface border-[var(--hairline-strong)]'
                    : 'border-[var(--hairline)]'
                }`}
              >
                <span className="absolute top-[47px] -left-1.5 h-2.5 w-2.5 rounded-full border border-[var(--hairline-strong)] bg-[var(--bg)]" />
                <span className="absolute top-[47px] -right-1.5 h-2.5 w-2.5 rounded-full border border-[var(--hairline-strong)] bg-[var(--bg)]" />

                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2 font-medium text-[var(--fg)]">
                    {isWorking ? (
                      <Loader2
                        className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--signal)]"
                        strokeWidth={1.75}
                      />
                    ) : (
                      <span
                        className="h-1.5 w-1.5 shrink-0 rounded-full"
                        style={{
                          backgroundColor:
                            sess.status === 'error' || sess.workflowNodeStatus === 'failed'
                              ? 'var(--negative)'
                              : sess.workflowNodeStatus === 'passed'
                                ? 'var(--positive)'
                                : dotColor,
                        }}
                      />
                    )}
                    <span className="truncate">{sess.title}</span>
                  </div>
                  <span
                    className={`mono shrink-0 text-[12px] ${
                      isWorking
                        ? 'text-[var(--signal)]'
                        : isPermission
                          ? 'text-[var(--warning)]'
                          : wfMeta
                            ? wfMeta.cls
                            : isPtyOnline
                              ? 'text-[var(--positive)]'
                              : 'text-[var(--fg-muted)]'
                    }`}
                  >
                    {isWorking
                      ? '运行中'
                      : isPermission
                        ? '待确认'
                        : wfMeta
                          ? wfMeta.label
                          : isPtyOnline
                            ? '在线'
                            : extCount > 0
                              ? `${extCount} 共享`
                              : '隔离'}
                  </span>
                </div>

                <div className="mono mt-1 truncate text-[12px] text-[var(--fg-muted)]">
                  {isWorking && (sess.activeStep || sess.ptyTitle)
                    ? sess.activeStep || sess.ptyTitle
                    : sess.modelOverride || prof?.defaultModel || prof?.name}
                </div>

                {canMarkPassed && (
                  <button
                    type="button"
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation();
                      void onMarkNodePassed(sess.workflowRunId!, sess.workflowNodeId!);
                    }}
                    className="press-btn motion-ui mt-2.5 inline-flex h-7 w-full items-center justify-center gap-1 rounded-[6px] border border-[var(--hairline-strong)] bg-[var(--bg)] px-2 text-[12px] font-medium text-[var(--fg)] hover:border-[var(--signal)] hover:text-[var(--signal)]"
                  >
                    <Check className="h-3.5 w-3.5" strokeWidth={1.6} />
                    <span>已接管 · 标记通过并继续</span>
                  </button>
                )}

                {canDetachWorkflow && (
                  <button
                    type="button"
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation();
                      void onDetachWorkflow(sess.id);
                    }}
                    className="press-btn motion-ui mt-2 inline-flex h-6 w-full items-center justify-center gap-1 rounded-[6px] border border-[var(--hairline)] bg-[var(--bg)] px-2 text-[11px] text-[var(--fg-muted)] hover:border-[var(--hairline-strong)] hover:text-[var(--fg)]"
                  >
                    <X className="h-3 w-3" strokeWidth={1.5} />
                    <span>
                      {sess.workflowBinding === 'borrowed' ? '清除工作流标记' : '解绑为自由会话'}
                    </span>
                  </button>
                )}

                <div className="mono mt-3 flex items-center justify-between border-t border-[var(--hairline)] pt-2.5 text-[12px] text-[var(--fg-muted)]">
                  <span>
                    {formatTokensCompact(usage.totalTokens)} /{' '}
                    {formatTokensCompact(usage.maxTokens)}
                  </span>
                  <span>双击进入对话</span>
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* Modal: New DAG Workflow */}
      {wfModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4">
          <div className="w-full max-w-lg space-y-4 rounded-[16px] border border-[var(--hairline)] bg-[var(--card)] p-5 text-[13px]">
            <div className="flex items-center justify-between">
              <div className="text-[15px] font-medium text-[var(--fg)]">新建 DAG 协作工作流</div>
              <button
                type="button"
                onClick={() => setWfModalOpen(false)}
                className="rounded p-1 text-[var(--fg-muted)] hover:text-[var(--fg)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="grid grid-cols-3 gap-2">
              {PLAYBOOK_TEMPLATES.map((tpl) => (
                <button
                  key={tpl.id}
                  type="button"
                  onClick={() => setWfPlaybookId(tpl.id)}
                  className={`rounded-[10px] border p-2.5 text-left transition-colors ${
                    wfPlaybookId === tpl.id
                      ? 'border-[var(--fg)] bg-[var(--bg)]'
                      : 'border-[var(--hairline)] hover:border-[var(--hairline-strong)]'
                  }`}
                >
                  <div className="font-medium text-[var(--fg)]">
                    {tpl.icon} {tpl.name}
                  </div>
                  <div className="mt-1 text-[11px] leading-4 text-[var(--fg-muted)]">
                    {tpl.tagline}
                  </div>
                </button>
              ))}
            </div>

            <div className="space-y-1.5">
              <label className="block text-[12px] text-[var(--fg-muted)]">任务目标</label>
              <textarea
                rows={3}
                value={wfGoal}
                onChange={(e) => setWfGoal(e.target.value)}
                placeholder="例如：对比本项目的两套异步调度方案并给出改造计划"
                className="w-full rounded-[8px] border border-[var(--hairline)] bg-[var(--bg)] p-3 text-[13px] text-[var(--fg)] focus:border-[var(--hairline-strong)] focus:outline-none"
              />
            </div>

            {wfPlaybookId === 'dual-blind' && (
              <div className="grid grid-cols-3 gap-2">
                <div className="space-y-1">
                  <label className="block text-[11px] text-[var(--fg-muted)]">独立方案 A</label>
                  <select
                    value={wfAgentA}
                    onChange={(e) => setWfAgentA(e.target.value)}
                    className="h-8 w-full rounded-[6px] border border-[var(--hairline)] bg-[var(--bg)] px-2 text-[12px] text-[var(--fg)]"
                  >
                    {profiles.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="space-y-1">
                  <label className="block text-[11px] text-[var(--fg-muted)]">独立方案 B</label>
                  <select
                    value={wfAgentB}
                    onChange={(e) => setWfAgentB(e.target.value)}
                    className="h-8 w-full rounded-[6px] border border-[var(--hairline)] bg-[var(--bg)] px-2 text-[12px] text-[var(--fg)]"
                  >
                    {profiles.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="space-y-1">
                  <label className="block text-[11px] text-[var(--fg-muted)]">汇聚对比</label>
                  <select
                    value={wfAggregator}
                    onChange={(e) => setWfAggregator(e.target.value)}
                    className="h-8 w-full rounded-[6px] border border-[var(--hairline)] bg-[var(--bg)] px-2 text-[12px] text-[var(--fg)]"
                  >
                    {profiles.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            )}

            {wfPlaybookId === 'build-blind-review' && (
              <div className="grid grid-cols-2 gap-2">
                <div className="space-y-1">
                  <label className="block text-[11px] text-[var(--fg-muted)]">执行节点</label>
                  <select
                    value={wfAgentA}
                    onChange={(e) => setWfAgentA(e.target.value)}
                    className="h-8 w-full rounded-[6px] border border-[var(--hairline)] bg-[var(--bg)] px-2 text-[12px] text-[var(--fg)]"
                  >
                    {profiles.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="space-y-1">
                  <label className="block text-[11px] text-[var(--fg-muted)]">独立盲审</label>
                  <select
                    value={wfReviewer}
                    onChange={(e) => setWfReviewer(e.target.value)}
                    className="h-8 w-full rounded-[6px] border border-[var(--hairline)] bg-[var(--bg)] px-2 text-[12px] text-[var(--fg)]"
                  >
                    {profiles.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            )}

            {wfError && (
              <div className="rounded-[8px] border border-[var(--hairline)] bg-[var(--bg)] px-3 py-2 text-[12px] text-[var(--negative)]">
                {wfError}
              </div>
            )}

            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setWfModalOpen(false)}
                className="press-btn motion-ui h-8 rounded-[8px] border border-[var(--hairline)] px-3 font-medium text-[var(--fg-sec)]"
              >
                取消
              </button>
              <button
                type="button"
                disabled={!wfGoal.trim() || wfBusy}
                onClick={() => void handleSubmitWorkflow()}
                className="press-btn motion-ui h-8 rounded-[8px] bg-[var(--fg)] px-3.5 font-medium text-[var(--bg)] disabled:opacity-40"
              >
                {wfBusy ? '创建中...' : '创建并自动执行'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal: Run Current Canvas Links as DAG */}
      {canvasRunOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4">
          <div className="w-full max-w-md space-y-4 rounded-[16px] border border-[var(--hairline)] bg-[var(--card)] p-5 text-[13px]">
            <div className="text-[15px] font-medium text-[var(--fg)]">
              按当前画布连线执行 DAG（{visibleSessions.length} 个会话）
            </div>
            <div className="text-[12px] text-[var(--fg-muted)]">
              无上游连线的会话将作为起点并发启动；有「共享最新」箭头的下游会话会等待上游完成后自动接收结论并接力。
            </div>
            <div className="space-y-1.5">
              <label className="block text-[12px] text-[var(--fg-muted)]">本轮协同目标</label>
              <textarea
                rows={3}
                value={canvasGoal}
                onChange={(e) => setCanvasGoal(e.target.value)}
                placeholder="输入希望画布中各 CLI 协同完成的目标"
                className="w-full rounded-[8px] border border-[var(--hairline)] bg-[var(--bg)] p-3 text-[13px] text-[var(--fg)] focus:border-[var(--hairline-strong)] focus:outline-none"
              />
            </div>

            {canvasError && (
              <div className="rounded-[8px] border border-[var(--hairline)] bg-[var(--bg)] px-3 py-2 text-[12px] text-[var(--negative)]">
                {canvasError}
              </div>
            )}

            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setCanvasRunOpen(false)}
                className="press-btn motion-ui h-8 rounded-[8px] border border-[var(--hairline)] px-3 font-medium text-[var(--fg-sec)]"
              >
                取消
              </button>
              <button
                type="button"
                disabled={!canvasGoal.trim() || wfBusy}
                onClick={() => void handleSubmitCanvasDag()}
                className="press-btn motion-ui h-8 rounded-[8px] bg-[var(--fg)] px-3.5 font-medium text-[var(--bg)] disabled:opacity-40"
              >
                {wfBusy ? '启动中...' : '开始 DAG 执行'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
