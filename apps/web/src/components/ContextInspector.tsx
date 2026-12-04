import {
  CONTEXT_LIMIT_PRESETS,
  computeContextBudgets,
  computeSessionContextUsage,
  formatTokensCompact,
  resolveEffectivePermissionMode,
  type AgentProfile,
  type CliSession,
  type ProjectWithSessions,
  type SessionMessage,
  type WorkspaceMode,
} from '@agent-manager/shared';
import {
  ChevronDown,
  Cpu,
  FileText,
  Folder,
  GitBranch,
  LayoutGrid,
  Link2,
  Lock,
  Pencil,
  Plus,
  X,
} from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';

interface ContextInspectorProps {
  project: ProjectWithSessions | null;
  session: CliSession | null;
  profile?: AgentProfile;
  messages: SessionMessage[];
  centerMode: 'terminal' | 'chat' | 'blackboard' | 'cards' | 'canvas';
  onSetCenterMode: (mode: 'terminal' | 'chat' | 'blackboard' | 'cards' | 'canvas') => void;
  onChangeWorkspaceMode: (mode: WorkspaceMode) => Promise<void>;
  onUpdateMaxTokens: (maxContextTokens: number) => Promise<void>;
  onMountSibling: (sourceSessionId: string) => Promise<void>;
  onToggleContext: (ctxId: string, enabled: boolean) => Promise<void>;
  onRemoveContext: (ctxId: string) => Promise<void>;
  onOpenImportExternal: () => void;
}

function estimateCharsTokens(text: string): number {
  if (!text) return 0;
  return Math.max(1, Math.ceil(text.length / 2.5));
}

function fmtExact(n: number): string {
  return Math.round(n).toLocaleString('en-US');
}

function fmtDurationShort(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0s';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const m = Math.floor(ms / 60_000);
  const s = Math.floor((ms % 60_000) / 1000);
  return `${m}m${s}s`;
}

function fmtClockShort(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
}

const PERM_BADGE_LABEL: Record<string, string> = {
  'auto-approve': '全自动',
  'accept-edits': '逐次审批',
  plan: '仅规划',
  guarded: '只读',
};

function parseTokenLimitInput(raw: string): number | null {
  const cleaned = raw.trim().toLowerCase().replace(/,/g, '');
  if (!cleaned) return null;
  const mMatch = /^(\d+(?:\.\d+)?)\s*m$/.exec(cleaned);
  if (mMatch) return Math.round(Number(mMatch[1]) * 1_000_000);
  const kMatch = /^(\d+(?:\.\d+)?)\s*k$/.exec(cleaned);
  if (kMatch) return Math.round(Number(kMatch[1]) * 1_000);
  if (/^\d+$/.test(cleaned)) return Number(cleaned);
  return null;
}

export function ContextInspector({
  project,
  session,
  profile,
  messages,
  centerMode,
  onSetCenterMode,
  onChangeWorkspaceMode,
  onUpdateMaxTokens,
  onMountSibling,
  onToggleContext,
  onRemoveContext,
  onOpenImportExternal,
}: ContextInspectorProps) {
  const [editingLimit, setEditingLimit] = useState(false);
  const [customLimitInput, setCustomLimitInput] = useState('');
  const [limitError, setLimitError] = useState<string | null>(null);
  const [savingLimit, setSavingLimit] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(true);
  const [turnsOpen, setTurnsOpen] = useState(false);

  useEffect(() => {
    setEditingLimit(false);
    setCustomLimitInput('');
    setLimitError(null);
    setTurnsOpen(false);
  }, [session?.id]);

  const totalLinks =
    project?.sessions.reduce(
      (sum, s) => sum + s.mountedContexts.filter((c) => c.kind === 'cli' && c.enabled).length,
      0
    ) ?? 0;

  const enabledExt = session?.mountedContexts.filter((c) => c.enabled) ?? [];
  const usage = session ? computeSessionContextUsage(session) : null;
  const budgets = computeContextBudgets(usage?.maxTokens ?? 200_000, enabledExt.length || 1);

  const detailedStats = useMemo(() => {
    if (!session || !usage) return null;

    const usedTokens = usage.totalTokens;
    const maxTokens = usage.maxTokens;
    const remainingTokens = Math.max(0, maxTokens - usedTokens);
    const remainingPct = Math.max(0, 100 - usage.pct);

    const userMsgs = messages.filter((m) => m.role === 'user');
    const assistantMsgs = messages.filter((m) => m.role === 'assistant');

    const windowMessages = session.lastCompactedAt
      ? messages.filter((m) => m.createdAt > session.lastCompactedAt!)
      : messages;
    const windowUserMsgs = windowMessages.filter((m) => m.role === 'user');
    const windowAssistantMsgs = windowMessages.filter((m) => m.role === 'assistant');

    const userMsgEstTokens = windowUserMsgs.reduce(
      (sum, m) => sum + estimateCharsTokens(m.content),
      0
    );
    const assistantMsgEstTokens = windowAssistantMsgs.reduce(
      (sum, m) =>
        sum +
        (typeof m.outputTokens === 'number' && m.outputTokens > 0
          ? m.outputTokens
          : estimateCharsTokens(m.content)),
      0
    );

    const systemAndToolOverhead =
      usage.source === 'reported' && !usage.compactedPendingRefresh
        ? Math.max(0, usage.selfTokens - (userMsgEstTokens + assistantMsgEstTokens))
        : 0;

    const cliMounts = enabledExt.filter((c) => c.kind === 'cli');
    const fileMounts = enabledExt.filter((c) => c.kind === 'file');
    const textMounts = enabledExt.filter((c) => c.kind === 'text');
    const sumMounted = (items: typeof enabledExt) =>
      items.reduce((acc, item) => acc + item.estimatedTokens, 0);

    const overMountedBudget = usage.extTokens > budgets.mountedTokenBudget;

    const cumulativeInputTokens = assistantMsgs.reduce(
      (sum, m) => sum + (m.inputTokens ?? 0),
      0
    );
    const cumulativeOutputTokens = assistantMsgs.reduce(
      (sum, m) => sum + (m.outputTokens ?? 0),
      0
    );
    const cumulativeCachedReadTokens = assistantMsgs.reduce(
      (sum, m) => sum + (m.cachedReadTokens ?? 0),
      0
    );
    const cumulativeCostUsd = assistantMsgs.reduce((sum, m) => sum + (m.costUsd ?? 0), 0);
    const cumulativeDurationMs = assistantMsgs.reduce((sum, m) => sum + (m.durationMs ?? 0), 0);
    const totalToolSteps = assistantMsgs.reduce((sum, m) => sum + m.toolEvents.length, 0);

    const latestAssistant = [...assistantMsgs].reverse()[0] ?? null;
    const effectiveModel = session.modelOverride?.trim() || profile?.defaultModel?.trim() || 'CLI 默认';
    const effectivePerm = resolveEffectivePermissionMode(session, profile);

    const turnItems = assistantMsgs.map((m, idx) => ({
      turnNumber: idx + 1,
      id: m.id,
      createdAt: m.createdAt,
      status: m.status,
      modelUsed: m.modelUsed || effectiveModel,
      inputTokens: m.inputTokens,
      outputTokens: m.outputTokens,
      contextUsedTokens: m.contextUsedTokens,
      cachedReadTokens: m.cachedReadTokens,
      injectedTokens: (m.receipt?.injected ?? []).reduce((s, x) => s + x.tokens, 0),
      durationMs: m.durationMs,
      costUsd: m.costUsd,
    }));

    return {
      usedTokens,
      maxTokens,
      remainingTokens,
      remainingPct,
      hasCompacted: Boolean(session.lastCompactedAt),
      userCount: windowUserMsgs.length,
      userMsgEstTokens,
      assistantCount: windowAssistantMsgs.length,
      assistantMsgEstTokens,
      systemAndToolOverhead,
      cliMountsCount: cliMounts.length,
      cliMountsTokens: sumMounted(cliMounts),
      fileMountsCount: fileMounts.length,
      fileMountsTokens: sumMounted(fileMounts),
      textMountsCount: textMounts.length,
      textMountsTokens: sumMounted(textMounts),
      overMountedBudget,
      turnCount: assistantMsgs.length,
      cumulativeInputTokens,
      cumulativeOutputTokens,
      cumulativeCachedReadTokens,
      cumulativeCostUsd,
      cumulativeDurationMs,
      totalToolSteps,
      latestAssistant,
      effectiveModel,
      effectivePerm,
      turnsNewestFirst: [...turnItems].reverse(),
    };
  }, [session, usage, messages, enabledExt, budgets.mountedTokenBudget, profile]);
  const pctColor = !usage
    ? 'var(--fg)'
    : usage.pct >= 95
      ? 'var(--negative)'
      : usage.pct >= 80
        ? 'var(--warning)'
        : 'var(--fg)';

  async function applyLimit(nextTokens: number) {
    if (nextTokens < 8_000 || nextTokens > 4_000_000) {
      setLimitError('支持范围 8k - 4M');
      return;
    }
    setSavingLimit(true);
    setLimitError(null);
    try {
      await onUpdateMaxTokens(nextTokens);
      setEditingLimit(false);
      setCustomLimitInput('');
    } catch (err) {
      setLimitError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingLimit(false);
    }
  }

  function handleCustomSubmit() {
    const parsed = parseTokenLimitInput(customLimitInput);
    if (parsed === null) {
      setLimitError('请输入数字或 256k / 1m');
      return;
    }
    void applyLimit(parsed);
  }

  const siblings = project && session ? project.sessions.filter((s) => s.id !== session.id) : [];

  return (
    <aside className="flex w-full shrink-0 flex-col border-t border-[var(--hairline)] bg-[var(--sidebar)] lg:w-[320px] lg:border-t-0 lg:border-l">
      {/* #4 Aligned 56px Top Row */}
      <div className="flex h-14 shrink-0 items-center justify-between gap-2 border-b border-[var(--hairline)] px-4">
        <span className="text-[14px] font-medium text-[var(--fg)]">项目排布</span>
        <span className="mono text-[12px] text-[var(--fg-muted)]">
          {project ? `${project.sessions.length} CLI · ${totalLinks} 共享` : '0 CLI'}
        </span>
      </div>

      {/* View Switcher */}
      <div className="border-b border-[var(--hairline)] p-4">
        <div className="grid grid-cols-2 gap-2 text-[13px]">
          <button
            type="button"
            onClick={() => onSetCenterMode(centerMode === 'cards' ? 'chat' : 'cards')}
            className={`press-btn motion-ui inline-flex h-9 items-center justify-center gap-2 rounded-[8px] border px-3 font-medium ${
              centerMode === 'cards'
                ? 'border-[var(--fg)] bg-[var(--fg)] text-[var(--bg)]'
                : 'border-[var(--hairline)] bg-[var(--card)] text-[var(--fg-sec)] hover:border-[var(--hairline-strong)] hover:text-[var(--fg)]'
            }`}
          >
            <LayoutGrid className="h-4 w-4" strokeWidth={1.5} />
            <span>卡片视图</span>
          </button>

          <button
            type="button"
            onClick={() => onSetCenterMode(centerMode === 'canvas' ? 'chat' : 'canvas')}
            className={`press-btn motion-ui inline-flex h-9 items-center justify-center gap-2 rounded-[8px] border px-3 font-medium ${
              centerMode === 'canvas'
                ? 'border-[var(--fg)] bg-[var(--fg)] text-[var(--bg)]'
                : 'border-[var(--hairline)] bg-[var(--card)] text-[var(--fg-sec)] hover:border-[var(--hairline-strong)] hover:text-[var(--fg)]'
            }`}
          >
            <GitBranch className="h-4 w-4" strokeWidth={1.5} />
            <span>连线画布</span>
          </button>
        </div>
      </div>

      {/* #3 Context Telemetry & Mounts */}
      {!session ? (
        <div className="p-4 text-[13px] text-[var(--fg-muted)]">暂无选中的 CLI 会话</div>
      ) : (
        <div className="flex flex-1 flex-col gap-5 overflow-y-auto p-4">
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="text-[12px] text-[var(--fg-muted)]">当前 CLI 上下文</div>
              <div className="mt-0.5 truncate text-[14px] font-medium text-[var(--fg)]">
                {session.title}
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <button
                type="button"
                onClick={() =>
                  void onChangeWorkspaceMode(
                    session.workspaceMode === 'project-dir' ||
                      session.workspaceMode === 'shared-readonly'
                      ? 'isolated-dir'
                      : 'project-dir'
                  )
                }
                title="点击切换运行目录：项目目录 / 独立隔离目录"
                className="mono motion-ui inline-flex items-center gap-1 rounded-[6px] border border-[var(--hairline)] bg-[var(--card)] px-2 py-0.5 text-[11px] text-[var(--fg-sec)] hover:border-[var(--hairline-strong)] hover:text-[var(--fg)]"
              >
                {session.workspaceMode === 'project-dir' ||
                session.workspaceMode === 'shared-readonly' ? (
                  <>
                    <Folder className="h-3 w-3" strokeWidth={1.5} />
                    <span>项目目录</span>
                  </>
                ) : (
                  <>
                    <Lock className="h-3 w-3" strokeWidth={1.5} />
                    <span>独立目录</span>
                  </>
                )}
              </button>
              <span
                className="mono inline-flex shrink-0 items-center gap-1 text-[12px]"
                style={{
                  color: enabledExt.length === 0 ? 'var(--fg-muted)' : 'var(--positive)',
                }}
              >
                {enabledExt.length === 0 ? (
                  <span>无外挂</span>
                ) : (
                  <>
                    <Link2 className="h-3.5 w-3.5" strokeWidth={1.5} />
                    <span>挂载 {enabledExt.length}</span>
                  </>
                )}
              </span>
            </div>
          </div>

          {/* Moment #1: Precision Context Telemetry Card */}
          {usage && (
            <div className="space-y-3 rounded-[12px] border border-[var(--hairline)] bg-[var(--card)] p-4">
              <div className="flex items-baseline justify-between gap-2">
                <span
                  className="mono text-[28px] leading-none font-medium"
                  style={{ color: pctColor }}
                >
                  {usage.pct}%
                </span>
                <div className="mono flex items-center gap-1 text-[12px] text-[var(--fg-muted)]">
                  <span>{formatTokensCompact(usage.totalTokens)} /</span>
                  <button
                    type="button"
                    onClick={() => {
                      setEditingLimit((prev) => !prev);
                      setLimitError(null);
                    }}
                    title="点击调整上下文上限"
                    className="motion-ui inline-flex items-center gap-1 rounded-[6px] border border-transparent px-1.5 py-0.5 text-[var(--fg-sec)] hover:border-[var(--hairline)] hover:bg-[var(--bg)] hover:text-[var(--fg)]"
                  >
                    <span>{formatTokensCompact(usage.maxTokens)}</span>
                    <Pencil className="h-3 w-3 opacity-70" strokeWidth={1.5} />
                  </button>
                </div>
              </div>

              {editingLimit && (
                <div className="space-y-2 rounded-[8px] border border-[var(--hairline)] bg-[var(--bg)] p-2.5">
                  <div className="flex flex-wrap gap-1.5">
                    {CONTEXT_LIMIT_PRESETS.map((preset) => {
                      const active = usage.maxTokens === preset;
                      return (
                        <button
                          key={preset}
                          type="button"
                          disabled={savingLimit}
                          onClick={() => void applyLimit(preset)}
                          className={`mono motion-ui h-6 rounded-[6px] border px-2 text-[11px] font-medium disabled:opacity-40 ${
                            active
                              ? 'border-[var(--fg)] bg-[var(--fg)] text-[var(--bg)]'
                              : 'border-[var(--hairline)] bg-[var(--card)] text-[var(--fg-sec)] hover:border-[var(--hairline-strong)] hover:text-[var(--fg)]'
                          }`}
                        >
                          {formatTokensCompact(preset)}
                        </button>
                      );
                    })}
                  </div>
                  <div className="flex items-center gap-1.5">
                    <input
                      value={customLimitInput}
                      onChange={(e) => {
                        setCustomLimitInput(e.target.value);
                        if (limitError) setLimitError(null);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          handleCustomSubmit();
                        }
                      }}
                      placeholder="如 256k / 1m"
                      className="mono h-7 min-w-0 flex-1 rounded-[6px] border border-[var(--hairline)] bg-[var(--card)] px-2 text-[12px] text-[var(--fg)] focus:border-[var(--hairline-strong)] focus:outline-none"
                    />
                    <button
                      type="button"
                      disabled={savingLimit}
                      onClick={handleCustomSubmit}
                      className="motion-ui h-7 shrink-0 rounded-[6px] bg-[var(--fg)] px-2.5 text-[11px] font-medium text-[var(--bg)] hover:opacity-90 disabled:opacity-40"
                    >
                      应用
                    </button>
                  </div>
                  {limitError && (
                    <div className="text-[11px] text-[var(--negative)]">{limitError}</div>
                  )}
                </div>
              )}

              <div className="relative flex h-2 w-full overflow-hidden rounded-[4px] border border-[var(--hairline)] bg-[var(--bg)]">
                <div
                  className="motion-ui h-full bg-[var(--fg-sec)]"
                  style={{ width: `${usage.selfPct}%` }}
                />
                <div
                  className="motion-ui h-full bg-[var(--signal)]"
                  style={{ width: `${usage.extPct}%` }}
                />
                <span className="pointer-events-none absolute top-0 bottom-0 left-1/4 w-px bg-[var(--hairline)]" />
                <span className="pointer-events-none absolute top-0 bottom-0 left-1/2 w-px bg-[var(--hairline)]" />
                <span className="pointer-events-none absolute top-0 bottom-0 left-3/4 w-px bg-[var(--hairline)]" />
              </div>

              <div className="mono flex items-center justify-between text-[12px] text-[var(--fg-muted)]">
                <div className="flex items-center gap-3">
                  <span className="inline-flex items-center gap-1.5">
                    <span className="h-2 w-2 rounded-[2px] bg-[var(--fg-sec)]" />
                    <span>自身 {formatTokensCompact(usage.selfTokens)}</span>
                  </span>
                  <span className="inline-flex items-center gap-1.5">
                    <span className="h-2 w-2 rounded-[2px] bg-[var(--signal)]" />
                    <span>外部 {formatTokensCompact(usage.extTokens)}</span>
                  </span>
                </div>
                {detailedStats && (
                  <span>剩余 {formatTokensCompact(detailedStats.remainingTokens)}</span>
                )}
              </div>

              <div className="mono flex items-center justify-between border-t border-[var(--hairline)] pt-2.5 text-[11px] text-[var(--fg-muted)]">
                {usage.compactedPendingRefresh ? (
                  <span
                    className="text-[var(--positive)]"
                    title="已执行 /compact 压缩，当前暂按摘要体积估算，发送下一条消息后将自动校准为 CLI 实测窗口占用"
                  >
                    已压缩 · 待下轮校准
                  </span>
                ) : (
                  <span
                    title={
                      usage.source === 'reported'
                        ? '基于 CLI 实时上报的当前上下文窗口占用（usage_update.used，已扣除当轮外挂挂载部分）'
                        : '当前会话尚未收到 CLI 真实 Token 回执，暂按字符长度估算'
                    }
                  >
                    {usage.source === 'reported' ? 'CLI 实测' : '字符估算'}
                  </span>
                )}
                <button
                  type="button"
                  onClick={() => setDetailsOpen((v) => !v)}
                  className="motion-ui inline-flex items-center gap-1 rounded-[5px] border border-[var(--hairline)] bg-[var(--bg)] px-2 py-0.5 text-[11px] text-[var(--fg-sec)] hover:border-[var(--hairline-strong)] hover:text-[var(--fg)]"
                >
                  <span>{detailsOpen ? '收起详细统计' : '详细统计'}</span>
                  <ChevronDown
                    className={`h-3 w-3 motion-ui ${detailsOpen ? 'rotate-180' : ''}`}
                    strokeWidth={1.5}
                  />
                </button>
              </div>

              {detailsOpen && detailedStats && (
                <div className="space-y-3 border-t border-[var(--hairline)] pt-3 text-[11px]">
                  {/* 1. Context Composition Breakdown */}
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between text-[var(--fg-muted)]">
                      <span className="font-medium text-[var(--fg-sec)]">上下文构成明细</span>
                      <span className="mono">
                        {detailedStats.effectiveModel} ·{' '}
                        {session.protocolMode === 'acp' ? 'ACP' : '流式'} ·{' '}
                        {PERM_BADGE_LABEL[detailedStats.effectivePerm] ?? detailedStats.effectivePerm}
                      </span>
                    </div>

                    <div className="mono space-y-1 rounded-[8px] border border-[var(--hairline)] bg-[var(--bg)] p-2.5 text-[var(--fg-sec)]">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[var(--fg-muted)]">窗口已用 / 剩余</span>
                        <span>
                          {fmtExact(detailedStats.usedTokens)} / 剩{' '}
                          {fmtExact(detailedStats.remainingTokens)} ({detailedStats.remainingPct}%)
                        </span>
                      </div>
                      {usage.compactedPendingRefresh && usage.selfTokens > 0 && (
                        <div className="flex items-center justify-between gap-2">
                          <span
                            className="text-[var(--positive)]"
                            title="本轮压缩生成的上下文摘要估算体积，下一条正常消息后会自动切换为 CLI 实测值"
                          >
                            压缩摘要估算
                          </span>
                          <span>约 {formatTokensCompact(usage.selfTokens)} (下轮校准)</span>
                        </div>
                      )}
                      <div className="flex items-center justify-between gap-2">
                        <span
                          className="text-[var(--fg-muted)]"
                          title={
                            detailedStats.hasCompacted
                              ? '仅统计最近一次 /compact 之后的当前窗口消息'
                              : undefined
                          }
                        >
                          {detailedStats.hasCompacted ? '压缩后用户消息' : '用户消息'} (
                          {detailedStats.userCount} 条)
                        </span>
                        <span>约 {formatTokensCompact(detailedStats.userMsgEstTokens)}</span>
                      </div>
                      <div className="flex items-center justify-between gap-2">
                        <span
                          className="text-[var(--fg-muted)]"
                          title={
                            detailedStats.hasCompacted
                              ? '仅统计最近一次 /compact 之后的当前窗口消息'
                              : undefined
                          }
                        >
                          {detailedStats.hasCompacted ? '压缩后助手输出' : '助手输出'} (
                          {detailedStats.assistantCount} 条)
                        </span>
                        <span>{formatTokensCompact(detailedStats.assistantMsgEstTokens)}</span>
                      </div>
                      {detailedStats.systemAndToolOverhead > 0 && (
                        <div className="flex items-center justify-between gap-2">
                          <span
                            className="text-[var(--fg-muted)]"
                            title="CLI 实际发送时附带的系统提示词、压缩摘要、项目索引与工具调用上下文"
                          >
                            系统与工具开销
                          </span>
                          <span>+{formatTokensCompact(detailedStats.systemAndToolOverhead)}</span>
                        </div>
                      )}
                      {detailedStats.cliMountsCount > 0 && (
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[var(--fg-muted)]">
                            跨 CLI 引用 ({detailedStats.cliMountsCount})
                          </span>
                          <span>{formatTokensCompact(detailedStats.cliMountsTokens)}</span>
                        </div>
                      )}
                      {detailedStats.fileMountsCount > 0 && (
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[var(--fg-muted)]">
                            挂载本地文件 ({detailedStats.fileMountsCount})
                          </span>
                          <span>{formatTokensCompact(detailedStats.fileMountsTokens)}</span>
                        </div>
                      )}
                      {detailedStats.textMountsCount > 0 && (
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[var(--fg-muted)]">
                            参考文本片段 ({detailedStats.textMountsCount})
                          </span>
                          <span>{formatTokensCompact(detailedStats.textMountsTokens)}</span>
                        </div>
                      )}
                      <div className="flex items-center justify-between gap-2 border-t border-[var(--hairline)] pt-1 text-[var(--fg-muted)]">
                        <span>注入预算配额</span>
                        <span>
                          历史 {formatTokensCompact(budgets.historyTokenBudget)} ({budgets.historyMaxMessages}条) · 外挂{' '}
                          {formatTokensCompact(budgets.mountedTokenBudget)}
                        </span>
                      </div>
                    </div>

                    {detailedStats.overMountedBudget && (
                      <div className="rounded-[6px] border border-[var(--warning)]/40 bg-[var(--bg)] px-2.5 py-1.5 text-[11px] text-[var(--warning)]">
                        外部挂载总量 ({formatTokensCompact(usage.extTokens)}) 超出单轮注入上限 (
                        {formatTokensCompact(budgets.mountedTokenBudget)})，超额部分将在下轮注入时自动截断或跳过
                      </div>
                    )}
                  </div>

                  {/* 2. Cumulative Session Telemetry */}
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between text-[var(--fg-muted)]">
                      <span className="font-medium text-[var(--fg-sec)]">本会话累计统计</span>
                      <span className="mono">
                        {detailedStats.turnCount} 轮 · {detailedStats.totalToolSteps} 步骤
                      </span>
                    </div>

                    <div className="mono grid grid-cols-2 gap-1.5">
                      <div className="rounded-[8px] border border-[var(--hairline)] bg-[var(--bg)] px-2.5 py-2">
                        <div className="text-[10px] text-[var(--fg-muted)]">累计输入</div>
                        <div className="mt-0.5 text-[12px] font-medium text-[var(--fg)]">
                          {detailedStats.cumulativeInputTokens > 0
                            ? fmtExact(detailedStats.cumulativeInputTokens)
                            : '—'}
                        </div>
                      </div>
                      <div className="rounded-[8px] border border-[var(--hairline)] bg-[var(--bg)] px-2.5 py-2">
                        <div className="text-[10px] text-[var(--fg-muted)]">累计输出</div>
                        <div className="mt-0.5 text-[12px] font-medium text-[var(--fg)]">
                          {detailedStats.cumulativeOutputTokens > 0
                            ? fmtExact(detailedStats.cumulativeOutputTokens)
                            : '—'}
                        </div>
                      </div>
                      <div className="rounded-[8px] border border-[var(--hairline)] bg-[var(--bg)] px-2.5 py-2">
                        <div className="text-[10px] text-[var(--fg-muted)]">累计费用</div>
                        <div className="mt-0.5 text-[12px] font-medium text-[var(--fg)]">
                          {detailedStats.cumulativeCostUsd > 0
                            ? `$${detailedStats.cumulativeCostUsd.toFixed(4)}`
                            : '$0.0000'}
                        </div>
                      </div>
                      <div className="rounded-[8px] border border-[var(--hairline)] bg-[var(--bg)] px-2.5 py-2">
                        <div className="text-[10px] text-[var(--fg-muted)]">累计耗时</div>
                        <div className="mt-0.5 text-[12px] font-medium text-[var(--fg)]">
                          {fmtDurationShort(detailedStats.cumulativeDurationMs)}
                        </div>
                      </div>
                    </div>

                    {detailedStats.cumulativeCachedReadTokens > 0 && (
                      <div className="mono flex items-center justify-between gap-2 rounded-[8px] border border-[var(--hairline)] bg-[var(--bg)] px-2.5 py-1.5 text-[var(--fg-muted)]">
                        <span>缓存命中读取</span>
                        <span className="text-[var(--fg)]">
                          {fmtExact(detailedStats.cumulativeCachedReadTokens)} tok
                        </span>
                      </div>
                    )}

                    {session.lastReportedContextSize && (
                      <div className="mono flex items-center justify-between gap-2 rounded-[8px] border border-[var(--hairline)] bg-[var(--bg)] px-2.5 py-1.5 text-[var(--fg-muted)]">
                        <span>
                          CLI 上报窗口：{formatTokensCompact(session.lastReportedContextSize)} (
                          {fmtExact(session.lastReportedContextSize)})
                        </span>
                        {session.lastReportedContextSize !== usage.maxTokens && (
                          <button
                            type="button"
                            disabled={savingLimit}
                            onClick={() => void applyLimit(session.lastReportedContextSize!)}
                            className="motion-ui rounded-[5px] border border-[var(--hairline)] bg-[var(--card)] px-1.5 py-0.5 text-[10px] text-[var(--fg)] hover:border-[var(--hairline-strong)] disabled:opacity-40"
                          >
                            同步上限
                          </button>
                        )}
                      </div>
                    )}

                    {detailedStats.latestAssistant && (
                      <div className="mono flex flex-wrap items-center justify-between gap-1 text-[11px] text-[var(--fg-muted)]">
                        <span>最近一轮</span>
                        <span>
                          {detailedStats.latestAssistant.contextUsedTokens !== undefined
                            ? `窗口 ${formatTokensCompact(detailedStats.latestAssistant.contextUsedTokens)} · `
                            : ''}
                          {detailedStats.latestAssistant.inputTokens !== undefined
                            ? `入 ${formatTokensCompact(detailedStats.latestAssistant.inputTokens)}`
                            : ''}
                          {detailedStats.latestAssistant.cachedReadTokens
                            ? ` · 缓 ${formatTokensCompact(detailedStats.latestAssistant.cachedReadTokens)}`
                            : ''}
                          {detailedStats.latestAssistant.outputTokens !== undefined
                            ? ` · 出 ${formatTokensCompact(detailedStats.latestAssistant.outputTokens)}`
                            : ''}
                          {detailedStats.latestAssistant.durationMs
                            ? ` · ${fmtDurationShort(detailedStats.latestAssistant.durationMs)}`
                            : ''}
                        </span>
                      </div>
                    )}
                  </div>

                  {/* 3. Per-Turn Breakdown */}
                  {detailedStats.turnCount > 0 && (
                    <div className="space-y-1.5">
                      <button
                        type="button"
                        onClick={() => setTurnsOpen((v) => !v)}
                        className="motion-ui flex w-full items-center justify-between rounded-[6px] border border-[var(--hairline)] bg-[var(--bg)] px-2.5 py-1.5 text-[11px] text-[var(--fg-sec)] hover:border-[var(--hairline-strong)] hover:text-[var(--fg)]"
                      >
                        <span>轮次消耗明细 ({detailedStats.turnCount} 轮)</span>
                        <ChevronDown
                          className={`h-3 w-3 motion-ui ${turnsOpen ? 'rotate-180' : ''}`}
                          strokeWidth={1.5}
                        />
                      </button>

                      {turnsOpen && (
                        <div className="mono max-h-44 space-y-1 overflow-y-auto pr-0.5">
                          {detailedStats.turnsNewestFirst.map((t) => (
                            <div
                              key={t.id}
                              className="space-y-0.5 rounded-[6px] border border-[var(--hairline)] bg-[var(--bg)] px-2.5 py-1.5 text-[11px]"
                            >
                              <div className="flex items-center justify-between gap-2 text-[var(--fg)]">
                                <span>
                                  #{t.turnNumber} · {fmtClockShort(t.createdAt)}
                                </span>
                                <span className="truncate text-[var(--fg-muted)]">{t.modelUsed}</span>
                              </div>
                              <div className="flex flex-wrap items-center justify-between gap-1 text-[10px] text-[var(--fg-muted)]">
                                <span>
                                  {t.contextUsedTokens !== undefined
                                    ? `窗口 ${formatTokensCompact(t.contextUsedTokens)} · `
                                    : ''}
                                  入 {t.inputTokens !== undefined ? formatTokensCompact(t.inputTokens) : '—'}
                                  {t.cachedReadTokens
                                    ? ` · 缓 ${formatTokensCompact(t.cachedReadTokens)}`
                                    : ''}{' '}
                                  · 出{' '}
                                  {t.outputTokens !== undefined ? formatTokensCompact(t.outputTokens) : '—'}
                                  {t.injectedTokens > 0
                                    ? ` · 挂载 ${formatTokensCompact(t.injectedTokens)}`
                                    : ''}
                                </span>
                                <span>
                                  {t.durationMs ? fmtDurationShort(t.durationMs) : '—'}
                                  {t.costUsd && t.costUsd > 0 ? ` · $${t.costUsd.toFixed(4)}` : ''}
                                </span>
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Mounted External Contexts */}
          <div className="flex min-h-0 flex-1 flex-col space-y-2">
            <div className="flex items-center justify-between text-[12px]">
              <span className="font-medium text-[var(--fg-muted)]">外部挂载上下文</span>
              <span className="mono text-[var(--fg-muted)]">
                {enabledExt.length}/{session.mountedContexts.length}
              </span>
            </div>

            <div className="max-h-[240px] space-y-2 overflow-y-auto pr-0.5">
              {session.mountedContexts.length === 0 ? (
                <div className="rounded-[10px] border border-dashed border-[var(--hairline)] p-4 text-center text-[12px] text-[var(--fg-muted)]">
                  未挂载外部上下文
                </div>
              ) : (
                session.mountedContexts.map((ctx) => (
                  <div
                    key={ctx.id}
                    className={`group motion-ui space-y-1.5 rounded-[10px] border border-[var(--hairline)] bg-[var(--card)] p-3 text-[12px] ${
                      ctx.enabled ? '' : 'opacity-55'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex min-w-0 items-start gap-2">
                        <span className="mt-0.5 shrink-0 text-[var(--fg-muted)]">
                          {ctx.kind === 'cli' ? (
                            <Cpu className="h-4 w-4" strokeWidth={1.5} />
                          ) : (
                            <FileText className="h-4 w-4" strokeWidth={1.5} />
                          )}
                        </span>
                        <div className="min-w-0">
                          <div className="truncate text-[13px] font-medium text-[var(--fg)]">
                            {ctx.title}
                          </div>
                          <div className="mono text-[12px] text-[var(--fg-muted)]">
                            {formatTokensCompact(ctx.estimatedTokens)}
                            {usage && ctx.estimatedTokens > 0
                              ? ` (${Math.round((ctx.estimatedTokens / usage.maxTokens) * 1000) / 10}%)`
                              : ''}{' '}
                            ·{' '}
                            {ctx.kind === 'cli'
                              ? ctx.syncMode === 'latest'
                                ? '同步最新'
                                : '固定快照'
                              : ctx.kind === 'file'
                                ? '本地文件'
                                : '外部文本'}
                          </div>
                        </div>
                      </div>

                      <div className="flex shrink-0 items-center gap-1.5">
                        <button
                          type="button"
                          role="switch"
                          aria-checked={ctx.enabled}
                          onClick={() => void onToggleContext(ctx.id, !ctx.enabled)}
                          className="motion-ui relative inline-flex h-5 w-8 items-center rounded-[10px] border border-[var(--hairline)]"
                          style={{
                            backgroundColor: ctx.enabled ? 'var(--fg)' : 'var(--bg)',
                          }}
                        >
                          <span
                            className="motion-ui inline-block h-3.5 w-3.5 rounded-[7px]"
                            style={{
                              backgroundColor: ctx.enabled ? 'var(--bg)' : 'var(--fg-muted)',
                              transform: ctx.enabled ? 'translateX(14px)' : 'translateX(2px)',
                            }}
                          />
                        </button>
                        <button
                          type="button"
                          onClick={() => void onRemoveContext(ctx.id)}
                          className="motion-ui rounded p-0.5 text-[var(--fg-muted)] opacity-60 group-hover:opacity-100 hover:text-[var(--negative)]"
                          title="移除"
                        >
                          <X className="h-3.5 w-3.5" strokeWidth={1.5} />
                        </button>
                      </div>
                    </div>

                    {ctx.content && (
                      <div className="line-clamp-2 pl-6 text-[12px] leading-4 text-[var(--fg-muted)]">
                        {ctx.content}
                      </div>
                    )}
                  </div>
                ))
              )}
            </div>
          </div>

          {/* Import Controls */}
          <div className="space-y-2 border-t border-[var(--hairline)] pt-4">
            <div className="text-[12px] font-medium text-[var(--fg-muted)]">导入同项目 CLI 输出</div>
            {siblings.length === 0 ? (
              <div className="text-[12px] text-[var(--fg-muted)]">同项目下暂无其他 CLI</div>
            ) : (
              <div className="flex flex-wrap gap-1.5">
                {siblings.map((sib) => {
                  const already = session.mountedContexts.some(
                    (c) => c.kind === 'cli' && c.sourceSessionId === sib.id
                  );
                  return (
                    <button
                      key={sib.id}
                      type="button"
                      disabled={already}
                      onClick={() => void onMountSibling(sib.id)}
                      className="press-btn motion-ui inline-flex h-8 items-center gap-1.5 rounded-[8px] border border-[var(--hairline)] bg-[var(--card)] px-2.5 text-[12px] font-medium text-[var(--fg-sec)] hover:border-[var(--hairline-strong)] hover:text-[var(--fg)] disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      {!already && <Plus className="h-3.5 w-3.5" strokeWidth={1.5} />}
                      <span>{already ? `已导入 ${sib.title}` : sib.title}</span>
                    </button>
                  );
                })}
              </div>
            )}

            <button
              type="button"
              onClick={onOpenImportExternal}
              className="press-btn motion-ui inline-flex h-8 w-full items-center justify-center gap-2 rounded-[8px] border border-[var(--hairline)] bg-[var(--card)] px-3 text-[13px] font-medium text-[var(--fg-sec)] hover:border-[var(--hairline-strong)] hover:text-[var(--fg)]"
            >
              <FileText className="h-4 w-4" strokeWidth={1.5} />
              <span>导入外部文件或文本</span>
            </button>
          </div>
        </div>
      )}
    </aside>
  );
}
