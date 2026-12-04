import type { AgentProfile, CliSession, ProjectWithSessions, RunRecord } from '@agent-manager/shared';
import {
  ChevronRight,
  Folder,
  GitBranch,
  Loader2,
  Moon,
  Pencil,
  Plus,
  Server,
  Sun,
  Trash2,
  X,
} from 'lucide-react';
import { useRef, useState } from 'react';

interface ProjectTreeSidebarProps {
  projects: ProjectWithSessions[];
  profiles: AgentProfile[];
  runs?: RunRecord[];
  activeProjectId: string | null;
  activeSessionId: string | null;
  theme: 'dark' | 'light';
  onToggleTheme: () => void;
  onSelectProject: (projectId: string, expanded: boolean) => void;
  onSelectSession: (projectId: string, sessionId: string) => void;
  onOpenNewProject: () => void;
  onRenameProject: (projectId: string, name: string) => Promise<void>;
  onDeleteProject: (projectId: string) => void;
  onOpenAddSession: (projectId: string) => void;
  onRenameSession: (sessionId: string, title: string) => Promise<void>;
  onDeleteSession: (sessionId: string) => void;
  onOpenAgentsModal: () => void;
}

const ADAPTER_DOT_COLOR: Record<string, string> = {
  'claude-code': 'var(--positive)',
  zcode: 'var(--signal)',
  'antigravity-cli': 'var(--fg-sec)',
  opencode: 'var(--warning)',
  'generic-cli': 'var(--signal)',
  mock: 'var(--fg-muted)',
};

export function ProjectTreeSidebar({
  projects,
  profiles,
  runs = [],
  activeProjectId,
  activeSessionId,
  theme,
  onToggleTheme,
  onSelectProject,
  onSelectSession,
  onOpenNewProject,
  onRenameProject,
  onDeleteProject,
  onOpenAddSession,
  onRenameSession,
  onDeleteSession,
  onOpenAgentsModal,
}: ProjectTreeSidebarProps) {
  const profileMap = new Map(profiles.map((p) => [p.id, p]));
  const runMap = new Map(runs.map((r) => [r.id, r]));
  const readyCount = profiles.filter((p) => p.health.status === 'ready').length;
  const [collapsedRuns, setCollapsedRuns] = useState<Record<string, boolean>>({});
  const [editing, setEditing] = useState<{
    kind: 'project' | 'session';
    id: string;
    original: string;
    value: string;
  } | null>(null);
  const commitLockRef = useRef(false);

  function startEdit(kind: 'project' | 'session', id: string, currentName: string) {
    commitLockRef.current = false;
    setEditing({ kind, id, original: currentName, value: currentName });
  }

  function cancelEdit() {
    commitLockRef.current = true;
    setEditing(null);
  }

  function commitEdit() {
    if (!editing || commitLockRef.current) return;
    commitLockRef.current = true;
    const target = editing;
    const trimmed = target.value.trim();
    setEditing(null);
    if (!trimmed || trimmed === target.original) return;
    if (target.kind === 'project') {
      void onRenameProject(target.id, trimmed);
    } else {
      void onRenameSession(target.id, trimmed);
    }
  }

  return (
    <aside className="flex w-full shrink-0 flex-col border-b border-[var(--hairline)] bg-[var(--sidebar)] lg:w-[256px] lg:border-r lg:border-b-0">
      {/* 56px Aligned Header */}
      <div className="flex h-14 shrink-0 items-center justify-between gap-2 border-b border-[var(--hairline)] px-4">
        <div className="flex min-w-0 items-center gap-2">
          <svg
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
            className="shrink-0 text-[var(--fg)]"
          >
            <rect x="3" y="4" width="7" height="6" rx="1.5" />
            <rect x="14" y="14" width="7" height="6" rx="1.5" />
            <path d="M10 7h3a2 2 0 0 1 2 2v5" />
            <circle cx="17" cy="7" r="1.5" />
          </svg>
          <span className="truncate text-[15px] leading-none font-medium text-[var(--fg)]">
            Agent Manager
          </span>
        </div>

        <button
          type="button"
          onClick={onOpenNewProject}
          className="press-btn motion-ui inline-flex h-8 shrink-0 items-center gap-1.5 rounded-[8px] border border-transparent px-2 text-[13px] font-medium text-[var(--fg-muted)] hover:border-[var(--hairline)] hover:bg-[var(--card)] hover:text-[var(--fg)]"
        >
          <Plus className="h-4 w-4" strokeWidth={1.5} />
          <span>新建项目</span>
        </button>
      </div>

      <div className="px-4 pt-4 pb-2 text-[12px] leading-4 font-medium text-[var(--fg-muted)]">
        工作区与会话
      </div>

      <div className="flex-1 space-y-4 overflow-y-auto px-2 pb-4">
        {projects.map((proj) => {
          const isCurrProj = proj.id === activeProjectId;
          const isEditingProj = editing?.kind === 'project' && editing.id === proj.id;
          return (
            <div key={proj.id} className="space-y-1">
              <div
                role="button"
                tabIndex={0}
                onClick={() => {
                  if (!isEditingProj) onSelectProject(proj.id, !proj.expanded);
                }}
                onKeyDown={(e) => {
                  if (isEditingProj) return;
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onSelectProject(proj.id, !proj.expanded);
                  }
                }}
                title={proj.repoRoot}
                className={`group motion-ui flex h-8 cursor-pointer items-center justify-between gap-2 rounded-[8px] px-2 text-[13px] ${
                  isCurrProj
                    ? 'font-medium text-[var(--fg)]'
                    : 'text-[var(--fg-muted)] hover:bg-[var(--card)] hover:text-[var(--fg)]'
                }`}
              >
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  <span
                    className={`motion-ui flex h-4 w-4 shrink-0 items-center justify-center ${
                      proj.expanded ? 'rotate-90' : ''
                    }`}
                  >
                    <ChevronRight className="h-4 w-4" strokeWidth={1.5} />
                  </span>
                  <span className="flex h-4 w-4 shrink-0 items-center justify-center text-[var(--fg-muted)]">
                    <Folder className="h-4 w-4" strokeWidth={1.5} />
                  </span>
                  {isEditingProj ? (
                    <input
                      autoFocus
                      value={editing.value}
                      onChange={(e) =>
                        setEditing((prev) => (prev ? { ...prev, value: e.target.value } : null))
                      }
                      onClick={(e) => e.stopPropagation()}
                      onDoubleClick={(e) => e.stopPropagation()}
                      onKeyDown={(e) => {
                        e.stopPropagation();
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          commitEdit();
                        } else if (e.key === 'Escape') {
                          e.preventDefault();
                          cancelEdit();
                        }
                      }}
                      onBlur={commitEdit}
                      className="h-6 min-w-0 flex-1 rounded-[6px] border border-[var(--hairline-strong)] bg-[var(--bg)] px-1.5 text-[13px] font-medium text-[var(--fg)] focus:outline-none"
                    />
                  ) : (
                    <span
                      onDoubleClick={(e) => {
                        e.stopPropagation();
                        startEdit('project', proj.id, proj.name);
                      }}
                      title={`${proj.repoRoot}（双击重命名）`}
                      className="truncate"
                    >
                      {proj.name}
                    </span>
                  )}
                </div>

                {!isEditingProj && (
                  <div className="flex shrink-0 items-center gap-0.5">
                    <button
                      type="button"
                      title="重命名工作区"
                      onClick={(e) => {
                        e.stopPropagation();
                        startEdit('project', proj.id, proj.name);
                      }}
                      className="motion-ui rounded-[6px] p-1 text-[var(--fg-muted)] opacity-0 group-hover:opacity-100 hover:text-[var(--fg)]"
                    >
                      <Pencil className="h-3 w-3" strokeWidth={1.5} />
                    </button>
                    <button
                      type="button"
                      title="在该项目下添加 CLI"
                      onClick={(e) => {
                        e.stopPropagation();
                        onOpenAddSession(proj.id);
                      }}
                      className="motion-ui rounded-[6px] p-1 text-[var(--fg-muted)] opacity-0 group-hover:opacity-100 hover:text-[var(--fg)]"
                    >
                      <Plus className="h-3.5 w-3.5" strokeWidth={1.5} />
                    </button>
                    {projects.length > 1 && (
                      <button
                        type="button"
                        title="删除该项目"
                        onClick={(e) => {
                          e.stopPropagation();
                          onDeleteProject(proj.id);
                        }}
                        className="motion-ui rounded-[6px] p-1 text-[var(--fg-muted)] opacity-0 group-hover:opacity-100 hover:text-[var(--negative)]"
                      >
                        <Trash2 className="h-3.5 w-3.5" strokeWidth={1.5} />
                      </button>
                    )}
                  </div>
                )}
              </div>

              {proj.expanded && (() => {
                const freeSessions = proj.sessions.filter(
                  (s) => !s.workflowRunId || s.workflowBinding === 'borrowed'
                );
                const workflowGroups = new Map<string, typeof proj.sessions>();
                for (const s of proj.sessions) {
                  if (!s.workflowRunId || s.workflowBinding === 'borrowed') continue;
                  const arr = workflowGroups.get(s.workflowRunId) ?? [];
                  arr.push(s);
                  workflowGroups.set(s.workflowRunId, arr);
                }

                const renderSessionRow = (sess: CliSession) => {
                  const active = sess.id === activeSessionId && isCurrProj;
                  const isEditingSess = editing?.kind === 'session' && editing.id === sess.id;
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
                  const mountedCount = sess.mountedContexts.filter((c) => c.enabled).length;
                  const modelLabel = sess.modelOverride || prof?.defaultModel || prof?.name || '';

                  return (
                    <div
                      key={sess.id}
                      role="button"
                      tabIndex={0}
                      onClick={() => {
                        if (!isEditingSess) onSelectSession(proj.id, sess.id);
                      }}
                      onKeyDown={(e) => {
                        if (isEditingSess) return;
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          onSelectSession(proj.id, sess.id);
                        }
                      }}
                      className={`group motion-ui flex min-h-8 cursor-pointer items-center justify-between gap-2 rounded-[8px] border px-2.5 py-1.5 text-[13px] ${
                        active
                          ? 'active-surface border-[var(--hairline)] bg-[var(--raised)] text-[var(--fg)]'
                          : 'border-transparent text-[var(--fg-muted)] hover:bg-[var(--card)] hover:text-[var(--fg)]'
                      }`}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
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
                          {isEditingSess ? (
                            <input
                              autoFocus
                              value={editing.value}
                              onChange={(e) =>
                                setEditing((prev) =>
                                  prev ? { ...prev, value: e.target.value } : null
                                )
                              }
                              onClick={(e) => e.stopPropagation()}
                              onDoubleClick={(e) => e.stopPropagation()}
                              onKeyDown={(e) => {
                                e.stopPropagation();
                                if (e.key === 'Enter') {
                                  e.preventDefault();
                                  commitEdit();
                                } else if (e.key === 'Escape') {
                                  e.preventDefault();
                                  cancelEdit();
                                }
                              }}
                              onBlur={commitEdit}
                              className="h-6 min-w-0 flex-1 rounded-[6px] border border-[var(--hairline-strong)] bg-[var(--bg)] px-1.5 text-[13px] font-medium text-[var(--fg)] focus:outline-none"
                            />
                          ) : (
                            <span
                              onDoubleClick={(e) => {
                                e.stopPropagation();
                                startEdit('session', sess.id, sess.title);
                              }}
                              title="双击重命名"
                              className="truncate font-medium"
                            >
                              {sess.title}
                            </span>
                          )}
                        </div>
                        <div className="mono mt-0.5 flex items-center justify-between gap-2 pl-3.5 text-[12px] leading-4 text-[var(--fg-muted)]">
                          {isWorking ? (
                            <span className="truncate text-[var(--signal)]">
                              {sess.activeStep || sess.ptyTitle || '运行中...'}
                            </span>
                          ) : isPermission ? (
                            <span className="truncate text-[var(--warning)]">等待确认...</span>
                          ) : (
                            <span className="truncate">{modelLabel}</span>
                          )}
                          {isWorking ? (
                            <span className="shrink-0 text-[var(--signal)]">运行中</span>
                          ) : isPermission ? (
                            <span className="shrink-0 text-[var(--warning)]">待确认</span>
                          ) : sess.workflowNodeStatus === 'passed' ? (
                            <span className="shrink-0 text-[var(--positive)]">已通过</span>
                          ) : sess.workflowNodeStatus === 'failed' ? (
                            <span className="shrink-0 text-[var(--negative)]">失败</span>
                          ) : mountedCount > 0 ? (
                            <span className="shrink-0">{mountedCount} 共享</span>
                          ) : isPtyOnline ? (
                            <span className="shrink-0 text-[var(--positive)]">在线</span>
                          ) : null}
                        </div>
                      </div>

                      {!isEditingSess && (
                        <div className="flex shrink-0 items-center gap-0.5">
                          <button
                            type="button"
                            title="重命名会话"
                            onClick={(e) => {
                              e.stopPropagation();
                              startEdit('session', sess.id, sess.title);
                            }}
                            className="motion-ui rounded p-0.5 text-[var(--fg-muted)] opacity-0 group-hover:opacity-100 hover:text-[var(--fg)]"
                          >
                            <Pencil className="h-3 w-3" strokeWidth={1.5} />
                          </button>
                          {proj.sessions.length > 1 && (
                            <button
                              type="button"
                              title="移除该 CLI"
                              onClick={(e) => {
                                e.stopPropagation();
                                onDeleteSession(sess.id);
                              }}
                              className="motion-ui rounded p-0.5 text-[var(--fg-muted)] opacity-0 group-hover:opacity-100 hover:text-[var(--negative)]"
                            >
                              <X className="h-3.5 w-3.5" strokeWidth={1.5} />
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  );
                };

                return (
                  <div className="ml-2.5 space-y-1 border-l border-[var(--hairline)] pl-3">
                    {freeSessions.map((sess) => renderSessionRow(sess))}

                    {Array.from(workflowGroups.entries()).map(([runId, groupSessions]) => {
                      const run = runMap.get(runId);
                      const isCollapsed = Boolean(collapsedRuns[runId]);
                      const runTitle = run?.graph.name || 'DAG 工作流';
                      const runBadge =
                        run?.status === 'running'
                          ? '运行中'
                          : run?.status === 'paused_for_approval'
                            ? '待拍板'
                            : run?.status === 'completed'
                              ? '已完成'
                              : run?.status === 'failed'
                                ? '失败'
                                : run?.status === 'cancelled' || run?.status === 'stopped_by_guard'
                                  ? '已中止'
                                  : '工作流';
                      const badgeCls =
                        run?.status === 'running'
                          ? 'text-[var(--signal)]'
                          : run?.status === 'paused_for_approval'
                            ? 'text-[var(--warning)]'
                            : run?.status === 'completed'
                              ? 'text-[var(--positive)]'
                              : run?.status === 'failed'
                                ? 'text-[var(--negative)]'
                                : 'text-[var(--fg-muted)]';

                      return (
                        <div key={runId} className="pt-1.5">
                          <button
                            type="button"
                            onClick={() =>
                              setCollapsedRuns((prev) => ({ ...prev, [runId]: !prev[runId] }))
                            }
                            title={run?.goal || runTitle}
                            className="motion-ui flex w-full items-center justify-between gap-1.5 rounded-[6px] px-1.5 py-1 text-[11px] font-medium text-[var(--fg-muted)] hover:bg-[var(--card)] hover:text-[var(--fg)]"
                          >
                            <span className="flex min-w-0 items-center gap-1.5">
                              <ChevronRight
                                className={`h-3 w-3 shrink-0 transition-transform ${
                                  isCollapsed ? '' : 'rotate-90'
                                }`}
                                strokeWidth={1.6}
                              />
                              <GitBranch className="h-3 w-3 shrink-0" strokeWidth={1.6} />
                              <span className="truncate">{runTitle}</span>
                            </span>
                            <span className={`mono shrink-0 text-[10px] ${badgeCls}`}>
                              {runBadge}
                            </span>
                          </button>
                          {!isCollapsed && (
                            <div className="mt-0.5 space-y-1 pl-1">
                              {groupSessions.map((sess) => renderSessionRow(sess))}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                );
              })()}
            </div>
          );
        })}
      </div>

      {/* Footer: Theme Toggle + Local Agents Config */}
      <div className="flex items-center justify-between gap-2 border-t border-[var(--hairline)] px-3 py-2.5 text-[12px] text-[var(--fg-muted)]">
        <button
          type="button"
          onClick={onToggleTheme}
          className="motion-ui inline-flex h-7 items-center gap-1.5 rounded-[6px] px-2 hover:bg-[var(--card)] hover:text-[var(--fg)]"
        >
          {theme === 'light' ? (
            <Moon className="h-3.5 w-3.5" strokeWidth={1.5} />
          ) : (
            <Sun className="h-3.5 w-3.5" strokeWidth={1.5} />
          )}
          <span>{theme === 'light' ? '深色' : '浅色'}</span>
        </button>

        <button
          type="button"
          onClick={onOpenAgentsModal}
          className="mono motion-ui inline-flex h-7 items-center gap-1.5 rounded-[6px] px-2 hover:bg-[var(--card)] hover:text-[var(--fg)]"
        >
          <Server className="h-3.5 w-3.5" strokeWidth={1.5} />
          <span>
            本机 CLI ({readyCount}/{profiles.length})
          </span>
        </button>
      </div>
    </aside>
  );
}
