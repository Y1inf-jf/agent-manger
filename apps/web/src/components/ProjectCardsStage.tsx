import {
  computeSessionContextUsage,
  formatTokensCompact,
  type AgentProfile,
  type ProjectWithSessions,
} from '@agent-manager/shared';
import { Loader2, Lock } from 'lucide-react';

interface ProjectCardsStageProps {
  project: ProjectWithSessions;
  profiles: AgentProfile[];
  activeSessionId: string | null;
  onEnterChat: (sessionId: string) => void;
  onBackToChat: () => void;
}

const ADAPTER_DOT_COLOR: Record<string, string> = {
  'claude-code': 'var(--positive)',
  zcode: 'var(--signal)',
  'antigravity-cli': 'var(--fg-sec)',
  opencode: 'var(--warning)',
  'generic-cli': 'var(--signal)',
  mock: 'var(--fg-muted)',
};

export function ProjectCardsStage({
  project,
  profiles,
  activeSessionId,
  onEnterChat,
  onBackToChat,
}: ProjectCardsStageProps) {
  const profileMap = new Map(profiles.map((p) => [p.id, p]));

  return (
    <div className="flex-1 space-y-4 overflow-y-auto p-6">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--hairline)] pb-3">
        <div>
          <h2 className="text-[15px] font-medium text-[var(--fg)]">项目 CLI 概览</h2>
          <p className="mt-1 text-[13px] text-[var(--fg-muted)]">
            同一项目下的 CLI 会话与上下文挂载状态
          </p>
        </div>
        <button
          type="button"
          onClick={onBackToChat}
          className="press-btn motion-ui h-8 rounded-[8px] border border-[var(--hairline)] bg-[var(--card)] px-3 text-[13px] font-medium text-[var(--fg-sec)] hover:border-[var(--hairline-strong)] hover:text-[var(--fg)]"
        >
          返回对话
        </button>
      </div>

      <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
        {project.sessions.map((sess) => {
          const prof = profileMap.get(sess.profileId);
          const isPermission =
            sess.pendingPermission?.status === 'pending' || sess.ptyState === 'permission';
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
          const enabledExt = sess.mountedContexts.filter((c) => c.enabled);
          const usage = computeSessionContextUsage(sess);
          const active = sess.id === activeSessionId;

          return (
            <div
              key={sess.id}
              className={`motion-ui flex flex-col gap-4 rounded-[12px] border bg-[var(--card)] p-5 text-[13px] ${
                active
                  ? 'active-surface border-[var(--hairline-strong)]'
                  : 'border-[var(--hairline)]'
              }`}
            >
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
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
                            sess.status === 'error' ? 'var(--negative)' : dotColor,
                        }}
                      />
                    )}
                    <span className="truncate text-[14px] font-medium text-[var(--fg)]">
                      {sess.title}
                    </span>
                    {isWorking && (
                      <span className="mono shrink-0 rounded-[4px] border border-[var(--hairline)] bg-[var(--bg)] px-1.5 py-0.5 text-[11px] text-[var(--signal)]">
                        运行中
                      </span>
                    )}
                    {isPermission && (
                      <span className="mono shrink-0 rounded-[4px] border border-[var(--hairline)] bg-[var(--bg)] px-1.5 py-0.5 text-[11px] text-[var(--warning)]">
                        待确认
                      </span>
                    )}
                    {isPtyOnline && (
                      <span className="mono shrink-0 rounded-[4px] border border-[var(--hairline)] bg-[var(--bg)] px-1.5 py-0.5 text-[11px] text-[var(--positive)]">
                        在线
                      </span>
                    )}
                    {!isWorking && !isPermission && sess.status === 'error' && (
                      <span className="mono shrink-0 rounded-[4px] border border-[var(--hairline)] bg-[var(--bg)] px-1.5 py-0.5 text-[11px] text-[var(--negative)]">
                        异常
                      </span>
                    )}
                  </div>
                  <div className="mono mt-1 text-[12px] text-[var(--fg-muted)]">
                    {prof?.name ?? sess.profileId} ·{' '}
                    {sess.modelOverride || prof?.defaultModel || 'CLI 默认'}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => onEnterChat(sess.id)}
                  className="press-btn motion-ui h-8 shrink-0 rounded-[8px] border border-[var(--hairline)] bg-[var(--bg)] px-3 text-[12px] font-medium text-[var(--fg-sec)] hover:border-[var(--hairline-strong)] hover:text-[var(--fg)]"
                >
                  打开
                </button>
              </div>

              <div className="space-y-1.5">
                <div className="mono flex justify-between text-[12px] text-[var(--fg-muted)]">
                  <span>上下文占用</span>
                  <span>
                    {formatTokensCompact(usage.totalTokens)} / {formatTokensCompact(usage.maxTokens)} (
                    {usage.pct}%)
                  </span>
                </div>
                <div className="h-1.5 overflow-hidden rounded-[4px] border border-[var(--hairline)] bg-[var(--bg)]">
                  <div
                    className="h-full bg-[var(--fg-sec)]"
                    style={{ width: `${usage.pct}%` }}
                  />
                </div>
              </div>

              <div className="flex flex-wrap gap-1.5 text-[12px]">
                {enabledExt.length === 0 ? (
                  <span className="mono inline-flex items-center gap-1.5 text-[var(--fg-muted)]">
                    <Lock className="h-3.5 w-3.5" strokeWidth={1.5} />
                    <span>独立隔离</span>
                  </span>
                ) : (
                  enabledExt.map((c) => (
                    <span
                      key={c.id}
                      className="mono rounded-[6px] border border-[var(--hairline)] bg-[var(--bg)] px-2 py-0.5 text-[var(--fg-muted)]"
                    >
                      {c.title}
                    </span>
                  ))
                )}
              </div>

              <div className="line-clamp-3 border-t border-[var(--hairline)] pt-2.5 text-[13px] leading-5 text-[var(--fg-muted)]">
                {sess.status === 'running'
                  ? sess.activeStep || '正在执行本机 CLI...'
                  : sess.lastAssistantPreview || '暂无对话输出'}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
