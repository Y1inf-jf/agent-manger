import type {
  AgentProfile,
  ApprovalItem,
  BlackboardAccess,
  BlackboardMode,
  CliSession,
  NodeExecution,
  PermissionMode,
  ProjectWithSessions,
  RunRecord,
  SessionMessage,
  WorkspaceMode,
} from '@agent-manager/shared';
import {
  BookOpen,
  GitBranch,
  LayoutGrid,
  Loader2,
  MessageSquare,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
  Plus,
  Terminal,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './api';
import { AgentsView } from './components/AgentsView';
import { BlackboardStage } from './components/BlackboardStage';
import { ChatPanel } from './components/ChatPanel';
import { ConfirmDialog, type ConfirmRequest } from './components/ConfirmDialog';
import { ContextInspector } from './components/ContextInspector';
import { ModelPicker } from './components/ModelPicker';
import { NewProjectModal } from './components/NewProjectModal';
import { ProjectCanvasStage } from './components/ProjectCanvasStage';
import { ProjectCardsStage } from './components/ProjectCardsStage';
import { ProjectTreeSidebar } from './components/ProjectTreeSidebar';
import { TerminalPanel } from './components/TerminalPanel';

const THEME_STORAGE_KEY = 'am_graphite_theme';
const SIDEBAR_LEFT_KEY = 'am_left_collapsed';
const SIDEBAR_RIGHT_KEY = 'am_right_collapsed';

export default function App() {
  const [profiles, setProfiles] = useState<AgentProfile[]>([]);
  const [projects, setProjects] = useState<ProjectWithSessions[]>([]);
  const [activeProjectId, setActiveProjectId] = useState<string | null>(null);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [messages, setMessages] = useState<SessionMessage[]>([]);
  const [centerMode, setCenterMode] = useState<'terminal' | 'chat' | 'blackboard' | 'cards' | 'canvas'>('chat');
  const [bbPendingCount, setBbPendingCount] = useState(0);
  const [bbWsVersion, setBbWsVersion] = useState(0);
  const [runsWsVersion, setRunsWsVersion] = useState(0);
  const [projectRuns, setProjectRuns] = useState<RunRecord[]>([]);
  const [projectExecutionsByRun, setProjectExecutionsByRun] = useState<
    Record<string, NodeExecution[]>
  >({});
  const [projectApprovals, setProjectApprovals] = useState<ApprovalItem[]>([]);
  const [sending, setSending] = useState(false);
  const [defaultRepoRoot, setDefaultRepoRoot] = useState('.');
  const [leftCollapsed, setLeftCollapsed] = useState<boolean>(() => {
    try {
      return localStorage.getItem(SIDEBAR_LEFT_KEY) === '1';
    } catch {
      return false;
    }
  });
  const [rightCollapsed, setRightCollapsed] = useState<boolean>(() => {
    try {
      return localStorage.getItem(SIDEBAR_RIGHT_KEY) === '1';
    } catch {
      return false;
    }
  });
  const [theme, setTheme] = useState<'dark' | 'light'>(() => {
    try {
      return localStorage.getItem(THEME_STORAGE_KEY) === 'light' ? 'light' : 'dark';
    } catch {
      return 'dark';
    }
  });

  // Modals
  const [newProjOpen, setNewProjOpen] = useState(false);

  const [addCliProjectId, setAddCliProjectId] = useState<string | null>(null);
  const [addCliProfileId, setAddCliProfileId] = useState('');
  const [addCliModel, setAddCliModel] = useState<string | undefined>(undefined);
  const [addCliTitle, setAddCliTitle] = useState('');

  const [importOpen, setImportOpen] = useState(false);
  const [importKind, setImportKind] = useState<'text' | 'file'>('text');
  const [importTitle, setImportTitle] = useState('');
  const [importFilePath, setImportFilePath] = useState('');
  const [importContent, setImportContent] = useState('');
  const [importError, setImportError] = useState<string | null>(null);

  const [agentsModalOpen, setAgentsModalOpen] = useState(false);
  const [confirmReq, setConfirmReq] = useState<ConfirmRequest | null>(null);
  const [topbarEdit, setTopbarEdit] = useState<{
    kind: 'project' | 'session';
    id: string;
    original: string;
    value: string;
  } | null>(null);
  const topbarCommitLockRef = useRef(false);

  useEffect(() => {
    document.documentElement.classList.toggle('light', theme === 'light');
    try {
      localStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch {
      // ignore storage error
    }
  }, [theme]);

  const refreshWorkspace = useCallback(async () => {
    const [a, p] = await Promise.all([api.getAgents(), api.getProjects()]);
    setProfiles(a.profiles);
    setProjects(p.projects);

    setActiveProjectId((prevProj) => {
      if (prevProj && p.projects.some((x) => x.id === prevProj)) return prevProj;
      return p.projects[0]?.id ?? null;
    });
  }, []);

  useEffect(() => {
    void (async () => {
      try {
        const [h] = await Promise.all([api.getHealth(), api.probeAgents()]);
        if (h.repoRoot) setDefaultRepoRoot(h.repoRoot);
      } catch {
        // ignore startup probe failure
      }
      await refreshWorkspace();
    })();
  }, [refreshWorkspace]);

  const activeProject =
    projects.find((p) => p.id === activeProjectId) ?? projects[0] ?? null;

  useEffect(() => {
    if (!activeProject) {
      setActiveSessionId(null);
      return;
    }
    setActiveSessionId((prevSess) => {
      if (prevSess && activeProject.sessions.some((s) => s.id === prevSess)) return prevSess;
      return activeProject.sessions[0]?.id ?? null;
    });
  }, [activeProject]);

  const activeSession =
    activeProject?.sessions.find((s) => s.id === activeSessionId) ??
    activeProject?.sessions[0] ??
    null;

  const activeSessionIdRef = useRef<string | null>(null);
  useEffect(() => {
    activeSessionIdRef.current = activeSession?.id ?? null;
  }, [activeSession?.id]);

  const refreshMessages = useCallback(async (sessionId: string) => {
    try {
      const res = await api.getSession(sessionId);
      setMessages(res.messages);
    } catch {
      // ignore transient error
    }
  }, []);

  useEffect(() => {
    if (!activeSession?.id) {
      setMessages([]);
      return;
    }
    void refreshMessages(activeSession.id);
  }, [activeSession?.id, refreshMessages]);

  // Persistent WebSocket with auto-reconnect, exponential backoff, and state resync
  useEffect(() => {
    let disposed = false;
    let ws: WebSocket | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let reconnectDelayMs = 1500;
    let hasConnectedOnce = false;

    const connect = () => {
      if (disposed) return;
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      ws = new WebSocket(`${proto}//${window.location.host}/ws`);
      ws.onopen = () => {
        reconnectDelayMs = 1500;
        if (hasConnectedOnce) {
          void refreshWorkspace();
          if (activeSessionIdRef.current) {
            void refreshMessages(activeSessionIdRef.current);
          }
        }
        hasConnectedOnce = true;
      };
      ws.onmessage = (ev) => {
        try {
          const parsed = JSON.parse(String(ev.data)) as {
            event?: string;
            payload?: unknown;
          };
          if (parsed.event === 'session:message' && parsed.payload && typeof parsed.payload === 'object') {
            const incoming = parsed.payload as SessionMessage;
            if (incoming.sessionId === activeSessionIdRef.current) {
              setMessages((prev) => {
                const idx = prev.findIndex((m) => m.id === incoming.id);
                if (idx >= 0) {
                  const next = [...prev];
                  next[idx] = incoming;
                  return next;
                }
                return [...prev, incoming].sort((a, b) =>
                  a.createdAt.localeCompare(b.createdAt)
                );
              });
            }
            return;
          }
          if (parsed.event === 'session:update' && parsed.payload && typeof parsed.payload === 'object') {
            const updated = parsed.payload as CliSession;
            setProjects((prev) => {
              let found = false;
              const next = prev.map((proj) => {
                if (!proj.sessions.some((s) => s.id === updated.id)) return proj;
                found = true;
                return {
                  ...proj,
                  sessions: proj.sessions.map((s) =>
                    s.id === updated.id ? { ...s, ...updated } : s
                  ),
                };
              });
              if (!found) void refreshWorkspace();
              return next;
            });
            return;
          }
          if (parsed.event === 'blackboard:update' || parsed.event === 'blackboard:event') {
            setBbWsVersion((v) => v + 1);
            return;
          }
          if (
            parsed.event === 'run:update' ||
            parsed.event === 'node:update' ||
            parsed.event === 'approval:created'
          ) {
            setRunsWsVersion((v) => v + 1);
            return;
          }
        } catch {
          // ignore malformed ws frame
        }
        void refreshWorkspace();
        if (activeSessionIdRef.current) {
          void refreshMessages(activeSessionIdRef.current);
        }
      };
      ws.onclose = () => {
        if (!disposed) {
          const waitMs = reconnectDelayMs;
          reconnectDelayMs = Math.min(10_000, reconnectDelayMs * 2);
          reconnectTimer = setTimeout(connect, waitMs);
        }
      };
    };

    connect();
    return () => {
      disposed = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (ws) ws.close();
    };
  }, [refreshMessages, refreshWorkspace]);

  useEffect(() => {
    if (!activeProject?.id) {
      setBbPendingCount(0);
      return;
    }
    let cancelled = false;
    void api
      .getProjectBlackboard(activeProject.id)
      .then((res) => {
        if (!cancelled) {
          setBbPendingCount(res.proposals.filter((p) => p.status === 'pending').length);
        }
      })
      .catch(() => {
        // ignore badge sync error
      });
    return () => {
      cancelled = true;
    };
  }, [activeProject?.id, bbWsVersion]);

  const refreshProjectRuns = useCallback(async (projectId: string) => {
    try {
      const res = await api.getProjectRuns(projectId);
      setProjectRuns(res.runs);
      setProjectExecutionsByRun(res.executionsByRun ?? {});
      setProjectApprovals(res.approvals);
    } catch {
      // ignore transient runs fetch error
    }
  }, []);

  useEffect(() => {
    if (!activeProject?.id) {
      setProjectRuns([]);
      setProjectExecutionsByRun({});
      setProjectApprovals([]);
      return;
    }
    void refreshProjectRuns(activeProject.id);
  }, [activeProject?.id, runsWsVersion, refreshProjectRuns]);

  // Lightweight fallback polling while active session is streaming
  const isStreaming =
    activeSession?.status === 'running' ||
    activeSession?.ptyState === 'working' ||
    messages.some((m) => m.status === 'streaming');

  const [topbarNowMs, setTopbarNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (!isStreaming) return;
    setTopbarNowMs(Date.now());
    const t = setInterval(() => setTopbarNowMs(Date.now()), 1000);
    return () => clearInterval(t);
  }, [isStreaming]);

  useEffect(() => {
    if (!isStreaming || !activeSession?.id) return;
    const timer = setInterval(() => {
      void refreshMessages(activeSession.id);
      void refreshWorkspace();
    }, 1500);
    return () => clearInterval(timer);
  }, [isStreaming, activeSession?.id, refreshMessages, refreshWorkspace]);

  const activeProfile = activeSession
    ? profiles.find((p) => p.id === activeSession.profileId)
    : undefined;

  async function handleSelectProject(projectId: string, expanded: boolean) {
    setActiveProjectId(projectId);
    const proj = projects.find((p) => p.id === projectId);
    if (proj && !proj.sessions.some((s) => s.id === activeSessionId)) {
      setActiveSessionId(proj.sessions[0]?.id ?? null);
    }
    await api.updateProject(projectId, { expanded });
    await refreshWorkspace();
  }

  async function handleCreateProject(payload: { name: string; repoRoot: string }) {
    const res = await api.createProject(payload);
    setNewProjOpen(false);
    await refreshWorkspace();
    setActiveProjectId(res.project.id);
    setActiveSessionId(res.project.sessions[0]?.id ?? null);
    setCenterMode('chat');
  }

  async function handleRenameProject(projectId: string, name: string) {
    await api.updateProject(projectId, { name });
    await refreshWorkspace();
  }

  async function handleRenameSession(sessionId: string, title: string) {
    await api.updateSession(sessionId, { title });
    await refreshWorkspace();
  }

  function startTopbarEdit(kind: 'project' | 'session', id: string, currentName: string) {
    topbarCommitLockRef.current = false;
    setTopbarEdit({ kind, id, original: currentName, value: currentName });
  }

  function cancelTopbarEdit() {
    topbarCommitLockRef.current = true;
    setTopbarEdit(null);
  }

  function commitTopbarEdit() {
    if (!topbarEdit || topbarCommitLockRef.current) return;
    topbarCommitLockRef.current = true;
    const target = topbarEdit;
    const trimmed = target.value.trim();
    setTopbarEdit(null);
    if (!trimmed || trimmed === target.original) return;
    if (target.kind === 'project') {
      void handleRenameProject(target.id, trimmed);
    } else {
      void handleRenameSession(target.id, trimmed);
    }
  }

  function handleDeleteProject(projectId: string) {
    const proj = projects.find((p) => p.id === projectId);
    const sessionCount = proj?.sessions.length ?? 0;
    setConfirmReq({
      title: '删除项目',
      description: `确定永久删除项目「${proj?.name ?? projectId}」及其包含的 ${sessionCount} 个 CLI 会话和全部历史消息吗？此操作不可恢复。`,
      confirmLabel: '确认删除',
      onConfirm: async () => {
        await api.deleteProject(projectId);
        await refreshWorkspace();
      },
    });
  }

  function openAddCli(projectId: string) {
    const defaultProf =
      profiles.find((p) => p.health.status === 'ready' && p.adapter !== 'mock') ??
      profiles.find((p) => p.health.status === 'ready') ??
      profiles[0];
    setAddCliProjectId(projectId);
    setAddCliProfileId(defaultProf?.id ?? '');
    setAddCliModel(defaultProf?.defaultModel);
    setAddCliTitle('');
  }

  async function handleCreateSession() {
    if (!addCliProjectId || !addCliProfileId) return;
    const res = await api.createSession(addCliProjectId, {
      profileId: addCliProfileId,
      modelOverride: addCliModel,
      title: addCliTitle.trim() || undefined,
    });
    setAddCliProjectId(null);
    await refreshWorkspace();
    setActiveProjectId(addCliProjectId);
    setActiveSessionId(res.session.id);
    setCenterMode('chat');
  }

  function handleDeleteSession(sessionId: string) {
    const targetSession = projects.flatMap((p) => p.sessions).find((s) => s.id === sessionId);
    setConfirmReq({
      title: '移除 CLI 会话',
      description: `确定移除会话「${targetSession?.title ?? sessionId}」吗？它的全部对话记录将被清空，同项目内引用该会话的外部挂载也会自动解除。`,
      confirmLabel: '确认移除',
      onConfirm: async () => {
        await api.deleteSession(sessionId);
        await refreshWorkspace();
      },
    });
  }

  async function handleSendMessage(content: string) {
    if (!activeSession) return;
    setSending(true);
    try {
      await api.sendSessionMessage(activeSession.id, content);
      await Promise.all([refreshMessages(activeSession.id), refreshWorkspace()]);
    } finally {
      setSending(false);
    }
  }

  async function handleStopSession() {
    if (!activeSession) return;
    await api.stopSession(activeSession.id);
    await Promise.all([refreshMessages(activeSession.id), refreshWorkspace()]);
  }

  function handleClearMessages() {
    if (!activeSession) return;
    const target = activeSession;
    setConfirmReq({
      title: '清空对话记录',
      description: `确定清空「${target.title}」的全部历史消息与实测 Token 统计吗？已挂载的外部上下文将会保留。`,
      confirmLabel: '确认清空',
      onConfirm: async () => {
        await api.clearSessionMessages(target.id);
        await Promise.all([refreshMessages(target.id), refreshWorkspace()]);
      },
    });
  }

  async function handleMountExternalSubmit() {
    if (!activeSession) return;
    setImportError(null);
    try {
      if (importKind === 'file') {
        await api.mountSessionContext(activeSession.id, {
          kind: 'file',
          filePath: importFilePath.trim(),
          title: importTitle.trim() || undefined,
        });
      } else {
        await api.mountSessionContext(activeSession.id, {
          kind: 'text',
          title: importTitle.trim() || '外部参考文本',
          content: importContent.trim(),
        });
      }
      setImportOpen(false);
      setImportTitle('');
      setImportFilePath('');
      setImportContent('');
      await refreshWorkspace();
    } catch (err) {
      setImportError(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <div className="flex min-h-screen flex-col bg-[var(--bg)] text-[var(--fg)] lg:h-screen lg:flex-row lg:overflow-hidden">
      {/* #1 Left 2-Level Tree (collapsible) */}
      {!leftCollapsed && (
        <ProjectTreeSidebar
          projects={projects}
          profiles={profiles}
          runs={projectRuns}
          activeProjectId={activeProject?.id ?? null}
          activeSessionId={activeSession?.id ?? null}
          theme={theme}
          onToggleTheme={() => setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'))}
          onSelectProject={(pid, exp) => void handleSelectProject(pid, exp)}
          onSelectSession={(pid, sid) => {
            setActiveProjectId(pid);
            setActiveSessionId(sid);
            if (centerMode === 'cards' || centerMode === 'canvas') setCenterMode('chat');
          }}
          onOpenNewProject={() => setNewProjOpen(true)}
          onRenameProject={handleRenameProject}
          onDeleteProject={(pid) => handleDeleteProject(pid)}
          onOpenAddSession={openAddCli}
          onRenameSession={handleRenameSession}
          onDeleteSession={(sid) => handleDeleteSession(sid)}
          onOpenAgentsModal={() => setAgentsModalOpen(true)}
        />
      )}

      {/* Center Column: #5 Topbar (56px) + #2 Main Stage */}
      <section className="flex min-h-0 min-w-0 flex-1 flex-col bg-[var(--bg)]">
        <header className="flex min-h-14 shrink-0 flex-wrap items-center justify-between gap-3 border-b border-[var(--hairline)] px-4 py-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => {
                setLeftCollapsed((prev) => {
                  const next = !prev;
                  try {
                    localStorage.setItem(SIDEBAR_LEFT_KEY, next ? '1' : '0');
                  } catch {
                    // ignore
                  }
                  return next;
                });
              }}
              title={leftCollapsed ? '展开左侧项目栏' : '收起左侧项目栏'}
              className="press-btn motion-ui flex h-7 w-7 shrink-0 items-center justify-center rounded-[6px] border border-[var(--hairline)] bg-[var(--card)] text-[var(--fg-muted)] hover:border-[var(--hairline-strong)] hover:text-[var(--fg)]"
            >
              {leftCollapsed ? (
                <PanelLeftOpen className="h-4 w-4" strokeWidth={1.5} />
              ) : (
                <PanelLeftClose className="h-4 w-4" strokeWidth={1.5} />
              )}
            </button>
            {activeProject && topbarEdit?.kind === 'project' && topbarEdit.id === activeProject.id ? (
              <input
                autoFocus
                value={topbarEdit.value}
                onChange={(e) =>
                  setTopbarEdit((prev) => (prev ? { ...prev, value: e.target.value } : null))
                }
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    commitTopbarEdit();
                  } else if (e.key === 'Escape') {
                    e.preventDefault();
                    cancelTopbarEdit();
                  }
                }}
                onBlur={commitTopbarEdit}
                className="h-7 w-40 rounded-[6px] border border-[var(--hairline-strong)] bg-[var(--card)] px-2 text-[13px] text-[var(--fg)] focus:outline-none"
              />
            ) : (
              <span
                onDoubleClick={() => {
                  if (activeProject) startTopbarEdit('project', activeProject.id, activeProject.name);
                }}
                title={activeProject ? '双击重命名工作区' : undefined}
                className={`truncate text-[13px] text-[var(--fg-muted)] ${
                  activeProject ? 'cursor-text hover:text-[var(--fg)]' : ''
                }`}
              >
                {activeProject?.name ?? '未选择项目'}
              </span>
            )}
            <span className="text-[13px] text-[var(--fg-muted)]">/</span>
            {activeSession && topbarEdit?.kind === 'session' && topbarEdit.id === activeSession.id ? (
              <input
                autoFocus
                value={topbarEdit.value}
                onChange={(e) =>
                  setTopbarEdit((prev) => (prev ? { ...prev, value: e.target.value } : null))
                }
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    commitTopbarEdit();
                  } else if (e.key === 'Escape') {
                    e.preventDefault();
                    cancelTopbarEdit();
                  }
                }}
                onBlur={commitTopbarEdit}
                className="h-7 w-44 rounded-[6px] border border-[var(--hairline-strong)] bg-[var(--card)] px-2 text-[14px] font-medium text-[var(--fg)] focus:outline-none"
              />
            ) : (
              <span
                onDoubleClick={() => {
                  if (activeSession) startTopbarEdit('session', activeSession.id, activeSession.title);
                }}
                title={activeSession ? '双击重命名会话' : undefined}
                className={`truncate text-[14px] font-medium text-[var(--fg)] ${
                  activeSession ? 'cursor-text' : ''
                }`}
              >
                {activeSession?.title ?? '无会话'}
              </span>
            )}
            {activeSession && (
              <>
                <ModelPicker
                  compact
                  profile={activeProfile}
                  value={activeSession.modelOverride}
                  allowInheritDefault
                  onChange={(model) => {
                    void api
                      .updateSession(activeSession.id, { modelOverride: model ?? null })
                      .then(() => refreshWorkspace());
                  }}
                />
                {(() => {
                  const isPermission =
                    activeSession.pendingPermission?.status === 'pending' ||
                    activeSession.ptyState === 'permission';
                  const isWorking =
                    !isPermission &&
                    (activeSession.status === 'running' || activeSession.ptyState === 'working');
                  const isPtyOnline = !isWorking && !isPermission && activeSession.ptyState === 'idle';
                  const isError = !isWorking && !isPermission && activeSession.status === 'error';
                  return (
                    <span
                      title={
                        isPermission
                          ? activeSession.pendingPermission?.title || '等待确认权限'
                          : isWorking
                            ? activeSession.activeStep || activeSession.ptyTitle || '本机 CLI 正在运行'
                            : activeSession.ptyCwd
                              ? `工作目录: ${activeSession.ptyCwd}`
                              : undefined
                      }
                      className={`mono inline-flex items-center gap-1.5 rounded-[6px] px-2 py-0.5 text-[12px] ${
                        isPermission
                          ? 'border border-[var(--hairline)] bg-[var(--card)] text-[var(--warning)]'
                          : isWorking
                            ? 'border border-[var(--hairline)] bg-[var(--card)] text-[var(--signal)]'
                            : isError
                              ? 'text-[var(--negative)]'
                              : isPtyOnline
                                ? 'text-[var(--positive)]'
                                : 'text-[var(--fg-muted)]'
                      }`}
                    >
                      {isPermission ? (
                        <>
                          <span
                            className="h-1.5 w-1.5 rounded-full"
                            style={{ backgroundColor: 'var(--warning)' }}
                          />
                          <span>等待审批</span>
                        </>
                      ) : isWorking ? (
                        <>
                          <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={1.75} />
                          <span>
                            运行中
                            {activeSession.runningSince
                              ? ` ${Math.max(
                                  0,
                                  Math.floor(
                                    (topbarNowMs - Date.parse(activeSession.runningSince)) / 1000
                                  )
                                )}s`
                              : ''}
                          </span>
                        </>
                      ) : isError ? (
                        <>
                          <span
                            className="h-1.5 w-1.5 rounded-full"
                            style={{ backgroundColor: 'var(--negative)' }}
                          />
                          <span>上次异常</span>
                        </>
                      ) : isPtyOnline ? (
                        <>
                          <span
                            className="h-1.5 w-1.5 rounded-full"
                            style={{ backgroundColor: 'var(--positive)' }}
                          />
                          <span>终端在线</span>
                        </>
                      ) : (
                        <>
                          <span
                            className="h-1.5 w-1.5 rounded-full"
                            style={{ backgroundColor: 'var(--positive)' }}
                          />
                          <span>就绪</span>
                        </>
                      )}
                    </span>
                  );
                })()}
              </>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex gap-1 rounded-[8px] border border-[var(--hairline)] bg-[var(--card)] p-1 text-[13px]">
              <button
                type="button"
                onClick={() => setCenterMode('chat')}
                className={`press-btn motion-ui inline-flex h-7 items-center gap-1.5 rounded-[6px] px-2.5 font-medium ${
                  centerMode === 'chat'
                    ? 'bg-[var(--fg)] text-[var(--bg)]'
                    : 'text-[var(--fg-muted)] hover:text-[var(--fg)]'
                }`}
              >
                <MessageSquare className="h-4 w-4" strokeWidth={1.5} />
                <span>对话</span>
              </button>
              <button
                type="button"
                onClick={() => setCenterMode('terminal')}
                className={`press-btn motion-ui inline-flex h-7 items-center gap-1.5 rounded-[6px] px-2.5 font-medium ${
                  centerMode === 'terminal'
                    ? 'bg-[var(--fg)] text-[var(--bg)]'
                    : 'text-[var(--fg-muted)] hover:text-[var(--fg)]'
                }`}
              >
                <Terminal className="h-4 w-4" strokeWidth={1.5} />
                <span>终端</span>
              </button>
              <button
                type="button"
                onClick={() => setCenterMode('blackboard')}
                className={`press-btn motion-ui inline-flex h-7 items-center gap-1.5 rounded-[6px] px-2.5 font-medium ${
                  centerMode === 'blackboard'
                    ? 'bg-[var(--fg)] text-[var(--bg)]'
                    : 'text-[var(--fg-muted)] hover:text-[var(--fg)]'
                }`}
              >
                <BookOpen className="h-4 w-4" strokeWidth={1.5} />
                <span>黑板</span>
                {bbPendingCount > 0 && (
                  <span
                    className={`mono rounded-[4px] px-1.5 py-0 text-[10px] ${
                      centerMode === 'blackboard'
                        ? 'bg-[var(--bg)]/20 text-[var(--bg)]'
                        : 'bg-[var(--warning)]/15 text-[var(--warning)]'
                    }`}
                  >
                    {bbPendingCount}
                  </span>
                )}
              </button>
              <button
                type="button"
                onClick={() => setCenterMode('cards')}
                className={`press-btn motion-ui inline-flex h-7 items-center gap-1.5 rounded-[6px] px-2.5 font-medium ${
                  centerMode === 'cards'
                    ? 'bg-[var(--fg)] text-[var(--bg)]'
                    : 'text-[var(--fg-muted)] hover:text-[var(--fg)]'
                }`}
              >
                <LayoutGrid className="h-4 w-4" strokeWidth={1.5} />
                <span>卡片</span>
              </button>
              <button
                type="button"
                onClick={() => setCenterMode('canvas')}
                className={`press-btn motion-ui inline-flex h-7 items-center gap-1.5 rounded-[6px] px-2.5 font-medium ${
                  centerMode === 'canvas'
                    ? 'bg-[var(--fg)] text-[var(--bg)]'
                    : 'text-[var(--fg-muted)] hover:text-[var(--fg)]'
                }`}
              >
                <GitBranch className="h-4 w-4" strokeWidth={1.5} />
                <span>画布</span>
              </button>
            </div>

            {activeProject && (
              <button
                type="button"
                onClick={() => openAddCli(activeProject.id)}
                className="press-btn motion-ui inline-flex h-8 items-center gap-1.5 rounded-[8px] bg-[var(--fg)] px-3 text-[13px] font-medium text-[var(--bg)] hover:opacity-90"
              >
                <Plus className="h-4 w-4" strokeWidth={1.5} />
                <span>添加 CLI</span>
              </button>
            )}

            {activeSession && centerMode === 'chat' && (
              <button
                type="button"
                onClick={handleClearMessages}
                className="press-btn motion-ui h-8 rounded-[8px] border border-[var(--hairline)] bg-[var(--card)] px-3 text-[13px] font-medium text-[var(--fg-muted)] hover:border-[var(--hairline-strong)] hover:text-[var(--fg)]"
              >
                清空对话
              </button>
            )}

            <button
              type="button"
              onClick={() => {
                setRightCollapsed((prev) => {
                  const next = !prev;
                  try {
                    localStorage.setItem(SIDEBAR_RIGHT_KEY, next ? '1' : '0');
                  } catch {
                    // ignore
                  }
                  return next;
                });
              }}
              title={rightCollapsed ? '展开右侧上下文栏' : '收起右侧上下文栏'}
              className="press-btn motion-ui flex h-7 w-7 shrink-0 items-center justify-center rounded-[6px] border border-[var(--hairline)] bg-[var(--card)] text-[var(--fg-muted)] hover:border-[var(--hairline-strong)] hover:text-[var(--fg)]"
            >
              {rightCollapsed ? (
                <PanelRightOpen className="h-4 w-4" strokeWidth={1.5} />
              ) : (
                <PanelRightClose className="h-4 w-4" strokeWidth={1.5} />
              )}
            </button>
          </div>
        </header>

        <main className="flex min-h-0 flex-1 flex-col overflow-hidden">
          {centerMode === 'chat' || !activeProject ? (
            <ChatPanel
              session={activeSession}
              profile={activeProfile}
              messages={messages}
              sending={sending}
              onSendMessage={handleSendMessage}
              onStopSession={handleStopSession}
              onChangeWorkspaceMode={async (workspaceMode: WorkspaceMode) => {
                if (!activeSession) return;
                await api.updateSession(activeSession.id, { workspaceMode });
                await refreshWorkspace();
              }}
              onChangePermissionMode={async (permissionMode: PermissionMode) => {
                if (!activeSession) return;
                await api.updateSession(activeSession.id, { permissionMode });
                await Promise.all([refreshMessages(activeSession.id), refreshWorkspace()]);
              }}
              onChangeBlackboard={async (patch: {
                blackboardMode?: BlackboardMode;
                blackboardAccess?: BlackboardAccess;
              }) => {
                if (!activeSession) return;
                await api.updateSession(activeSession.id, patch);
                await refreshWorkspace();
              }}
              onOpenBlackboard={() => setCenterMode('blackboard')}
              onResolvePermission={async (reqId, optionId, approveAllForSession) => {
                if (!activeSession) return;
                await api.resolveSessionPermission(
                  activeSession.id,
                  reqId,
                  optionId,
                  approveAllForSession
                );
                await Promise.all([refreshMessages(activeSession.id), refreshWorkspace()]);
              }}
            />
          ) : centerMode === 'terminal' ? (
            <TerminalPanel
              session={activeSession}
              profile={activeProfile}
              theme={theme}
              onChangeWorkspaceMode={async (workspaceMode: WorkspaceMode) => {
                if (!activeSession) return;
                await api.updateSession(activeSession.id, { workspaceMode });
                await refreshWorkspace();
              }}
            />
          ) : centerMode === 'blackboard' ? (
            <BlackboardStage
              project={activeProject}
              wsVersion={bbWsVersion}
              onRequestConfirm={(req) => setConfirmReq(req)}
              onBackToChat={() => setCenterMode('chat')}
              onPendingCountChange={setBbPendingCount}
            />
          ) : centerMode === 'cards' ? (
            <ProjectCardsStage
              project={activeProject}
              profiles={profiles}
              activeSessionId={activeSession?.id ?? null}
              onEnterChat={(sid) => {
                setActiveSessionId(sid);
                setCenterMode('chat');
              }}
              onBackToChat={() => setCenterMode('chat')}
            />
          ) : (
            <ProjectCanvasStage
              project={activeProject}
              profiles={profiles}
              runs={projectRuns}
              executionsByRun={projectExecutionsByRun}
              approvals={projectApprovals}
              activeSessionId={activeSession?.id ?? null}
              onSelectSession={(sid) => setActiveSessionId(sid)}
              onEnterChat={(sid) => {
                setActiveSessionId(sid);
                setCenterMode('chat');
              }}
              onBackToChat={() => setCenterMode('chat')}
              onMoveSession={async (sid, position) => {
                await api.updateSession(sid, { position });
                await refreshWorkspace();
              }}
              onLinkSessions={async (sourceSessionId, targetSessionId) => {
                await api.mountSessionContext(targetSessionId, {
                  kind: 'cli',
                  sourceSessionId,
                  syncMode: 'latest',
                });
                await refreshWorkspace();
              }}
              onToggleEdge={async (targetSessionId, ctxId, enabled) => {
                await api.updateSessionContext(targetSessionId, ctxId, { enabled });
                await refreshWorkspace();
              }}
              onStartPlaybook={async (payload) => {
                await api.startProjectWorkflow(activeProject.id, payload);
                await Promise.all([refreshWorkspace(), refreshProjectRuns(activeProject.id)]);
              }}
              onRunCanvasDag={async (goal, sessionIds) => {
                await api.runProjectCanvasDag(activeProject.id, { goal, sessionIds });
                await Promise.all([refreshWorkspace(), refreshProjectRuns(activeProject.id)]);
              }}
              onCancelRun={async (runId) => {
                await api.cancelRun(runId);
                await Promise.all([refreshWorkspace(), refreshProjectRuns(activeProject.id)]);
              }}
              onResolveApproval={async (approvalId, status) => {
                await api.resolveApproval(approvalId, status);
                await Promise.all([refreshWorkspace(), refreshProjectRuns(activeProject.id)]);
              }}
              onMarkNodePassed={async (runId, nodeId) => {
                await api.markWorkflowNodePassed(runId, nodeId);
                await Promise.all([refreshWorkspace(), refreshProjectRuns(activeProject.id)]);
              }}
              onDetachWorkflow={async (sid) => {
                await api.updateSession(sid, { detachWorkflow: true });
                await refreshWorkspace();
              }}
            />
          )}
        </main>
      </section>

      {/* #4 + #3 Right Panel (collapsible) */}
      {!rightCollapsed && (
        <ContextInspector
          project={activeProject}
          session={activeSession}
          profile={activeProfile}
          messages={messages}
          centerMode={centerMode}
          onSetCenterMode={setCenterMode}
          onChangeWorkspaceMode={async (workspaceMode: WorkspaceMode) => {
            if (!activeSession) return;
            await api.updateSession(activeSession.id, { workspaceMode });
            await refreshWorkspace();
          }}
          onUpdateMaxTokens={async (maxContextTokens) => {
            if (!activeSession) return;
            await api.updateSession(activeSession.id, { maxContextTokens });
            await refreshWorkspace();
          }}
          onMountSibling={async (sourceSessionId) => {
            if (!activeSession) return;
            await api.mountSessionContext(activeSession.id, {
              kind: 'cli',
              sourceSessionId,
              syncMode: 'latest',
            });
            await refreshWorkspace();
          }}
          onToggleContext={async (ctxId, enabled) => {
            if (!activeSession) return;
            await api.updateSessionContext(activeSession.id, ctxId, { enabled });
            await refreshWorkspace();
          }}
          onRemoveContext={async (ctxId) => {
            if (!activeSession) return;
            const targetSession = activeSession;
            const ctx = targetSession.mountedContexts.find((c) => c.id === ctxId);
            setConfirmReq({
              title: '移除外部上下文',
              description: `确定从「${targetSession.title}」移除外部上下文「${ctx?.title ?? '该项'}」吗？移除后不再注入后续对话。`,
              confirmLabel: '确认移除',
              onConfirm: async () => {
                await api.deleteSessionContext(targetSession.id, ctxId);
                await refreshWorkspace();
              },
            });
          }}
          onOpenImportExternal={() => {
            setImportError(null);
            setImportKind('text');
            setImportTitle('');
            setImportFilePath('');
            setImportContent('');
            setImportOpen(true);
          }}
        />
      )}

      {/* Modal: New Project */}
      <NewProjectModal
        open={newProjOpen}
        defaultPath={defaultRepoRoot}
        onClose={() => setNewProjOpen(false)}
        onCreate={handleCreateProject}
      />

      {/* Modal: Add CLI to Project */}
      {addCliProjectId && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4">
          <div className="w-full max-w-md space-y-4 rounded-[16px] border border-[var(--hairline)] bg-[var(--card)] p-5 text-[13px]">
            <div className="text-[15px] font-medium text-[var(--fg)]">添加 CLI 到项目</div>
            <div className="space-y-1.5">
              <label className="block text-[12px] text-[var(--fg-muted)]">CLI 引擎</label>
              <select
                value={addCliProfileId}
                onChange={(e) => {
                  const nextId = e.target.value;
                  const nextProf = profiles.find((p) => p.id === nextId);
                  setAddCliProfileId(nextId);
                  setAddCliModel(nextProf?.defaultModel);
                }}
                className="h-9 w-full rounded-[8px] border border-[var(--hairline)] bg-[var(--bg)] px-3 text-[var(--fg)] focus:outline-none"
              >
                {profiles.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} (
                    {p.health.status === 'ready'
                      ? '就绪'
                      : p.health.status === 'error'
                        ? '需登录'
                        : '未检出'}
                    )
                  </option>
                ))}
              </select>
            </div>
            <div className="space-y-1.5">
              <label className="block text-[12px] text-[var(--fg-muted)]">模型</label>
              <ModelPicker
                profile={profiles.find((p) => p.id === addCliProfileId)}
                value={addCliModel}
                allowInheritDefault
                onChange={setAddCliModel}
              />
            </div>
            <div className="space-y-1.5">
              <label className="block text-[12px] text-[var(--fg-muted)]">会话名称（可选）</label>
              <input
                value={addCliTitle}
                onChange={(e) => setAddCliTitle(e.target.value)}
                placeholder="例如：架构设计 / 安全审查"
                className="h-9 w-full rounded-[8px] border border-[var(--hairline)] bg-[var(--bg)] px-3 text-[var(--fg)] focus:border-[var(--hairline-strong)] focus:outline-none"
              />
            </div>
            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setAddCliProjectId(null)}
                className="press-btn motion-ui h-8 rounded-[8px] border border-[var(--hairline)] px-3 font-medium text-[var(--fg-sec)]"
              >
                取消
              </button>
              <button
                type="button"
                onClick={() => void handleCreateSession()}
                className="press-btn motion-ui h-8 rounded-[8px] bg-[var(--fg)] px-3.5 font-medium text-[var(--bg)]"
              >
                添加
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal: Import External Text or Local File */}
      {importOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4">
          <div className="w-full max-w-md space-y-4 rounded-[16px] border border-[var(--hairline)] bg-[var(--card)] p-5 text-[13px]">
            <div className="text-[15px] font-medium text-[var(--fg)]">导入外部上下文</div>

            <div className="inline-flex gap-1 rounded-[8px] border border-[var(--hairline)] bg-[var(--bg)] p-1 text-[12px]">
              <button
                type="button"
                onClick={() => setImportKind('text')}
                className={`h-7 rounded-[6px] px-3 font-medium ${
                  importKind === 'text' ? 'bg-[var(--fg)] text-[var(--bg)]' : 'text-[var(--fg-muted)]'
                }`}
              >
                粘贴文本片段
              </button>
              <button
                type="button"
                onClick={() => setImportKind('file')}
                className={`h-7 rounded-[6px] px-3 font-medium ${
                  importKind === 'file' ? 'bg-[var(--fg)] text-[var(--bg)]' : 'text-[var(--fg-muted)]'
                }`}
              >
                挂载本地文件
              </button>
            </div>

            {importKind === 'file' ? (
              <div className="space-y-1.5">
                <label className="block text-[12px] text-[var(--fg-muted)]">
                  文件路径（相对项目目录或绝对路径）
                </label>
                <input
                  value={importFilePath}
                  onChange={(e) => setImportFilePath(e.target.value)}
                  placeholder="docs/ARCHITECTURE.md"
                  className="mono h-9 w-full rounded-[8px] border border-[var(--hairline)] bg-[var(--bg)] px-3 text-[12px] text-[var(--fg)] focus:outline-none"
                />
              </div>
            ) : (
              <div className="space-y-1.5">
                <label className="block text-[12px] text-[var(--fg-muted)]">上下文内容</label>
                <textarea
                  rows={4}
                  value={importContent}
                  onChange={(e) => setImportContent(e.target.value)}
                  placeholder="粘贴需要注入当前 CLI 的文本内容"
                  className="w-full rounded-[8px] border border-[var(--hairline)] bg-[var(--bg)] p-3 text-[13px] text-[var(--fg)] focus:outline-none"
                />
              </div>
            )}

            <div className="space-y-1.5">
              <label className="block text-[12px] text-[var(--fg-muted)]">显示标题（可选）</label>
              <input
                value={importTitle}
                onChange={(e) => setImportTitle(e.target.value)}
                placeholder="例如：接口规范"
                className="h-9 w-full rounded-[8px] border border-[var(--hairline)] bg-[var(--bg)] px-3 text-[var(--fg)] focus:outline-none"
              />
            </div>

            {importError && (
              <div className="rounded-[8px] border border-[var(--hairline)] bg-[var(--bg)] px-3 py-2 text-[12px] text-[var(--negative)]">
                {importError}
              </div>
            )}

            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setImportOpen(false)}
                className="press-btn motion-ui h-8 rounded-[8px] border border-[var(--hairline)] px-3 font-medium text-[var(--fg-sec)]"
              >
                取消
              </button>
              <button
                type="button"
                disabled={importKind === 'file' ? !importFilePath.trim() : !importContent.trim()}
                onClick={() => void handleMountExternalSubmit()}
                className="press-btn motion-ui h-8 rounded-[8px] bg-[var(--fg)] px-3.5 font-medium text-[var(--bg)] disabled:opacity-40"
              >
                挂载
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal: Local CLI Agents Registry */}
      {agentsModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
          <div className="max-h-[86vh] w-full max-w-4xl overflow-y-auto rounded-[16px] border border-[var(--hairline)] bg-[var(--bg)] p-6">
            <AgentsView
              profiles={profiles}
              onRefresh={() => void refreshWorkspace()}
              onRequestConfirm={(req) => setConfirmReq(req)}
              onClose={() => setAgentsModalOpen(false)}
            />
          </div>
        </div>
      )}

      <ConfirmDialog request={confirmReq} onClose={() => setConfirmReq(null)} />
    </div>
  );
}
