import {
  getSessionSlashCommands,
  resolveEffectivePermissionMode,
  type AgentProfile,
  type BlackboardAccess,
  type BlackboardMode,
  type CliSession,
  type PermissionMode,
  type SessionMessage,
  type SessionPermissionRequest,
  type SessionToolEvent,
  type SlashCommandOption,
  type WorkspaceMode,
} from '@agent-manager/shared';
import {
  AlertCircle,
  ArrowRight,
  BookOpen,
  Brain,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  CircleDot,
  Copy,
  FileText,
  Folder,
  Link2,
  Loader2,
  Lock,
  RefreshCw,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Square,
  Terminal,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api';
import { MarkdownContent } from './MarkdownContent';

interface ChatPanelProps {
  session: CliSession | null;
  profile?: AgentProfile;
  messages: SessionMessage[];
  sending: boolean;
  onSendMessage: (content: string) => Promise<void>;
  onStopSession: () => Promise<void>;
  onChangeWorkspaceMode: (mode: WorkspaceMode) => Promise<void>;
  onChangePermissionMode: (mode: PermissionMode) => Promise<void>;
  onChangeBlackboard: (patch: {
    blackboardMode?: BlackboardMode;
    blackboardAccess?: BlackboardAccess;
  }) => Promise<void>;
  onOpenBlackboard: () => void;
  onResolvePermission: (
    reqId: string,
    optionId: string | null,
    approveAllForSession?: boolean
  ) => Promise<void>;
}

const ADAPTER_DOT_COLOR: Record<string, string> = {
  'claude-code': 'var(--positive)',
  zcode: 'var(--signal)',
  'antigravity-cli': 'var(--fg-sec)',
  opencode: 'var(--warning)',
  'generic-cli': 'var(--signal)',
  mock: 'var(--fg-muted)',
};

function fmtTokens(n: number): string {
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

function fmtDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '0s';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const m = Math.floor(ms / 60_000);
  const s = Math.floor((ms % 60_000) / 1000);
  return `${m}m ${s}s`;
}

function fmtClock(iso?: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
}

function fmtOffset(baseIso: string, targetIso?: string): string {
  if (!targetIso) return '';
  const base = Date.parse(baseIso);
  const target = Date.parse(targetIso);
  if (Number.isNaN(base) || Number.isNaN(target)) return '';
  const diffSec = Math.max(0, (target - base) / 1000);
  return `+${diffSec < 10 ? diffSec.toFixed(1) : Math.round(diffSec)}s`;
}

function renderStepIcon(ev: SessionToolEvent) {
  if (ev.status === 'running') {
    return <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--signal)]" strokeWidth={1.75} />;
  }
  if (ev.status === 'error' || ev.kind === 'error') {
    return <AlertCircle className="h-3.5 w-3.5 shrink-0 text-[var(--negative)]" strokeWidth={1.5} />;
  }
  if (ev.status === 'done') {
    return <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-[var(--positive)]" strokeWidth={1.5} />;
  }
  if (ev.kind === 'thinking') {
    return <Brain className="h-3.5 w-3.5 shrink-0 text-[var(--fg-sec)]" strokeWidth={1.5} />;
  }
  if (ev.kind === 'tool' || ev.kind === 'result') {
    return <Terminal className="h-3.5 w-3.5 shrink-0 text-[var(--fg-sec)]" strokeWidth={1.5} />;
  }
  return <CircleDot className="h-3.5 w-3.5 shrink-0 text-[var(--fg-muted)]" strokeWidth={1.5} />;
}

export function ChatPanel({
  session,
  profile,
  messages,
  sending,
  onSendMessage,
  onStopSession,
  onChangeWorkspaceMode,
  onChangePermissionMode,
  onChangeBlackboard,
  onOpenBlackboard,
  onResolvePermission,
}: ChatPanelProps) {
  const [input, setInput] = useState('');
  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [expandedMap, setExpandedMap] = useState<Record<string, boolean>>({});
  const [rawLogs, setRawLogs] = useState<
    Record<string, { open: boolean; loading: boolean; content: string; truncated: boolean; error?: string }>
  >({});
  const [copiedLogId, setCopiedLogId] = useState<string | null>(null);
  const [resolvingPermId, setResolvingPermId] = useState<string | null>(null);
  const [bbPopoverOpen, setBbPopoverOpen] = useState(false);
  const [slashActiveIndex, setSlashActiveIndex] = useState(0);
  const [slashDismissedFor, setSlashDismissedFor] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const bbMenuRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const slashListRef = useRef<HTMLDivElement | null>(null);

  const isRunning =
    session?.status === 'running' || messages.some((m) => m.status === 'streaming');

  const slashMatch = /^\/([^\s]*)$/.exec(input);
  const slashQuery = slashMatch ? slashMatch[1].toLowerCase() : null;
  const allSlashCommands = useMemo(
    () => getSessionSlashCommands(session, profile?.adapter),
    [session?.availableCommands, profile?.adapter]
  );
  const hasCliSyncedCommands = Boolean(
    session?.availableCommands && session.availableCommands.length > 0
  );
  const filteredSlashCommands = useMemo(() => {
    if (slashQuery === null) return [];
    if (!slashQuery) return allSlashCommands;
    const prefix: SlashCommandOption[] = [];
    const nameMatch: SlashCommandOption[] = [];
    const descMatch: SlashCommandOption[] = [];
    for (const cmd of allSlashCommands) {
      const lowerName = cmd.name.toLowerCase();
      if (lowerName.startsWith(slashQuery)) {
        prefix.push(cmd);
      } else if (lowerName.includes(slashQuery)) {
        nameMatch.push(cmd);
      } else if (cmd.description.toLowerCase().includes(slashQuery)) {
        descMatch.push(cmd);
      }
    }
    return [...prefix, ...nameMatch, ...descMatch];
  }, [allSlashCommands, slashQuery]);

  const slashMenuOpen = Boolean(
    slashMatch &&
      !isRunning &&
      slashDismissedFor !== input &&
      filteredSlashCommands.length > 0
  );

  useEffect(() => {
    setSlashActiveIndex(0);
    if (slashDismissedFor !== null && slashDismissedFor !== input) {
      setSlashDismissedFor(null);
    }
  }, [input, session?.id, slashDismissedFor]);

  useEffect(() => {
    if (!slashMenuOpen || !slashListRef.current) return;
    const el = slashListRef.current.querySelector<HTMLElement>(
      `[data-slash-idx="${slashActiveIndex}"]`
    );
    el?.scrollIntoView({ block: 'nearest' });
  }, [slashActiveIndex, slashMenuOpen]);

  function applySlashCommand(cmd: SlashCommandOption) {
    const nextText = `/${cmd.name} `;
    setInput(nextText);
    setSlashDismissedFor(null);
    setSlashActiveIndex(0);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(nextText.length, nextText.length);
    });
  }

  useEffect(() => {
    if (!bbPopoverOpen) return;
    const handleOutside = (ev: MouseEvent) => {
      if (bbMenuRef.current && !bbMenuRef.current.contains(ev.target as Node)) {
        setBbPopoverOpen(false);
      }
    };
    window.addEventListener('mousedown', handleOutside);
    return () => window.removeEventListener('mousedown', handleOutside);
  }, [bbPopoverOpen]);

  const lastMsg = messages[messages.length - 1];

  useEffect(() => {
    if (!isRunning) return;
    setNowMs(Date.now());
    const t = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(t);
  }, [isRunning]);

  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [
    session?.id,
    messages.length,
    lastMsg?.content,
    lastMsg?.toolEvents.length,
    lastMsg?.status,
  ]);

  if (!session) {
    return (
      <div className="flex flex-1 items-center justify-center p-6 text-[13px] text-[var(--fg-muted)]">
        在左侧选择一个 CLI 会话，或点右上角添加一个 CLI
      </div>
    );
  }

  const dotColor = ADAPTER_DOT_COLOR[profile?.adapter ?? ''] ?? 'var(--fg-sec)';
  const enabledContexts = session.mountedContexts.filter((c) => c.enabled);
  const isProjectDir =
    session.workspaceMode === 'project-dir' || session.workspaceMode === 'shared-readonly';
  const effectivePermissionMode = resolveEffectivePermissionMode(session, profile);
  const isAutoApprove = effectivePermissionMode === 'auto-approve';
  const pendingPerm: SessionPermissionRequest | undefined =
    session.pendingPermission?.status === 'pending' ? session.pendingPermission : undefined;

  async function handlePermissionDecision(
    reqId: string,
    optionId: string | null,
    approveAllForSession = false
  ) {
    setResolvingPermId(reqId);
    try {
      await onResolvePermission(reqId, optionId, approveAllForSession);
    } finally {
      setResolvingPermId(null);
    }
  }

  async function handleSubmit() {
    const trimmed = input.trim();
    if (!trimmed || isRunning || sending) return;
    setInput('');
    await onSendMessage(trimmed);
  }

  async function handleCopy(msgId: string, text: string) {
    await navigator.clipboard.writeText(text);
    setCopiedMsgId(msgId);
    setTimeout(() => setCopiedMsgId((prev) => (prev === msgId ? null : prev)), 1800);
  }

  async function loadRawLog(msgId: string, forceOpen = true) {
    if (!session) return;
    setRawLogs((prev) => ({
      ...prev,
      [msgId]: {
        open: forceOpen ? true : (prev[msgId]?.open ?? true),
        loading: true,
        content: prev[msgId]?.content ?? '',
        truncated: prev[msgId]?.truncated ?? false,
      },
    }));
    try {
      const res = await api.getSessionMessageLog(session.id, msgId);
      setRawLogs((prev) => ({
        ...prev,
        [msgId]: {
          open: prev[msgId]?.open ?? true,
          loading: false,
          content: res.exists ? res.content : '(尚无原始输出日志文件)',
          truncated: res.truncated,
        },
      }));
    } catch (err) {
      setRawLogs((prev) => ({
        ...prev,
        [msgId]: {
          open: prev[msgId]?.open ?? true,
          loading: false,
          content: '',
          truncated: false,
          error: err instanceof Error ? err.message : String(err),
        },
      }));
    }
  }

  function toggleRawLog(msgId: string) {
    const curr = rawLogs[msgId];
    if (curr?.open) {
      setRawLogs((prev) => ({ ...prev, [msgId]: { ...curr, open: false } }));
      return;
    }
    void loadRawLog(msgId, true);
  }

  async function handleCopyLog(msgId: string, content: string) {
    await navigator.clipboard.writeText(content);
    setCopiedLogId(msgId);
    setTimeout(() => setCopiedLogId((prev) => (prev === msgId ? null : prev)), 1800);
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Editorial Reading Stream */}
      <div ref={scrollRef} className="flex-1 overflow-y-auto px-6 py-6">
        <div className="mx-auto max-w-[840px] space-y-6">
          {messages.length === 0 ? (
            <div className="flex min-h-[340px] flex-col items-center justify-center space-y-2 text-center">
              <div className="text-[15px] font-medium text-[var(--fg)]">{session.title}</div>
              <div className="max-w-sm text-[13px] leading-6 text-[var(--fg-muted)]">
                在下方直接输入任务开始独立对话，右侧可随时挂载同项目其他 CLI 输出或文件片段
              </div>
            </div>
          ) : (
            messages.map((m, idx) => {
              if (m.role === 'user') {
                return (
                  <div key={m.id} className="group flex justify-end">
                    <div className="flex max-w-[82%] flex-col items-end gap-1">
                      <div className="mono flex items-center gap-2 px-1 text-[11px] text-[var(--fg-muted)]">
                        {m.content && (
                          <button
                            type="button"
                            onClick={() => void handleCopy(m.id, m.content)}
                            className="motion-ui opacity-0 group-hover:opacity-100 hover:text-[var(--fg)]"
                            title="复制消息"
                          >
                            {copiedMsgId === m.id ? (
                              <Check className="h-3.5 w-3.5 text-[var(--positive)]" strokeWidth={1.5} />
                            ) : (
                              <Copy className="h-3.5 w-3.5" strokeWidth={1.5} />
                            )}
                          </button>
                        )}
                        <span>{fmtClock(m.createdAt)}</span>
                        <span className="font-sans font-medium text-[var(--fg-sec)]">你</span>
                      </div>
                      <div className="active-surface w-fit max-w-full rounded-[16px] rounded-tr-[4px] border border-[var(--hairline-strong)] bg-[var(--raised)] px-4 py-2.5 text-left">
                        <div className="whitespace-pre-wrap break-words text-[14px] leading-[22px] text-[var(--fg)]">
                          {m.content}
                        </div>
                      </div>
                    </div>
                  </div>
                );
              }

              const injCount = m.receipt?.injected.length ?? 0;
              const isStreaming = m.status === 'streaming';
              const elapsedMs = isStreaming
                ? Math.max(0, nowMs - Date.parse(m.createdAt))
                : m.durationMs;
              const totalTokens = m.outputTokens ?? m.inputTokens;
              const isLast = idx === messages.length - 1;

              const hasStepsSection =
                isStreaming ||
                m.toolEvents.length > 0 ||
                Boolean(m.rawLogPath) ||
                Boolean(
                  m.receipt && (m.receipt.injected.length > 0 || m.receipt.isolated.length > 0)
                );

              const defaultExpanded =
                isStreaming || isLast || m.status === 'failed' || m.status === 'stopped';
              const stepsOpen = expandedMap[m.id] ?? defaultExpanded;
              const logState = rawLogs[m.id];

              const currentActiveLabel =
                session.activeStep ||
                [...m.toolEvents].reverse().find((e) => e.status === 'running')?.title ||
                m.toolEvents[m.toolEvents.length - 1]?.title ||
                '正在执行本机 CLI...';

              return (
                <div
                  key={m.id}
                  className={`group space-y-3 ${
                    isLast ? '' : 'border-b border-[var(--hairline)] pb-5'
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2 text-[12px] text-[var(--fg-muted)]">
                    <div className="flex flex-wrap items-center gap-2">
                      {isStreaming ? (
                        <Loader2
                          className="h-3.5 w-3.5 animate-spin text-[var(--signal)]"
                          strokeWidth={1.75}
                        />
                      ) : (
                        <span
                          className="h-1.5 w-1.5 rounded-full"
                          style={{
                            backgroundColor:
                              m.status === 'failed'
                                ? 'var(--negative)'
                                : m.status === 'stopped'
                                  ? 'var(--warning)'
                                  : dotColor,
                          }}
                        />
                      )}
                      <span className="font-medium text-[var(--fg)]">
                        {profile?.name ?? session.title}
                      </span>
                      {(m.modelUsed || session.modelOverride) && (
                        <span className="mono">{m.modelUsed || session.modelOverride}</span>
                      )}
                      <span>·</span>
                      <span className="mono">
                        {injCount > 0 ? `注入 ${injCount} 项` : '独立上下文'}
                      </span>
                      {m.receipt?.blackboard &&
                        (m.receipt.blackboard.pulledKeys.length > 0 ||
                          m.receipt.blackboard.writtenKeys.length > 0 ||
                          m.receipt.blackboard.proposedKeys.length > 0) && (
                          <span className="mono text-[var(--signal)]">
                            · 黑板
                            {m.receipt.blackboard.pulledKeys.length > 0
                              ? ` 读${m.receipt.blackboard.pulledKeys.length}`
                              : ''}
                            {m.receipt.blackboard.writtenKeys.length > 0
                              ? ` 写${m.receipt.blackboard.writtenKeys.length}`
                              : ''}
                            {m.receipt.blackboard.proposedKeys.length > 0
                              ? ` 提议${m.receipt.blackboard.proposedKeys.length}`
                              : ''}
                          </span>
                        )}

                      {isStreaming && (
                        <span className="mono rounded-[4px] border border-[var(--hairline)] bg-[var(--card)] px-1.5 py-0.5 text-[11px] text-[var(--signal)]">
                          运行中
                        </span>
                      )}
                      {m.status === 'completed' && (
                        <span className="mono text-[var(--positive)]">
                          · 已完成
                          {typeof m.exitCode === 'number' ? ` (exit ${m.exitCode})` : ''}
                        </span>
                      )}
                      {m.status === 'stopped' && (
                        <span className="mono text-[var(--warning)]">· 已中止</span>
                      )}
                      {m.status === 'failed' && (
                        <span className="mono text-[var(--negative)]">
                          · 执行失败
                          {typeof m.exitCode === 'number' ? ` (exit ${m.exitCode})` : ''}
                        </span>
                      )}
                    </div>

                    <div className="mono flex items-center gap-3">
                      {elapsedMs !== undefined && <span>{fmtDuration(elapsedMs)}</span>}
                      {totalTokens !== undefined && <span>{fmtTokens(totalTokens)} tok</span>}
                      <span>{fmtClock(m.createdAt)}</span>
                      {m.content && (
                        <button
                          type="button"
                          onClick={() => void handleCopy(m.id, m.content)}
                          className="motion-ui opacity-0 group-hover:opacity-100 hover:text-[var(--fg)]"
                          title="复制回复"
                        >
                          {copiedMsgId === m.id ? (
                            <Check className="h-4 w-4 text-[var(--positive)]" strokeWidth={1.5} />
                          ) : (
                            <Copy className="h-4 w-4" strokeWidth={1.5} />
                          )}
                        </button>
                      )}
                    </div>
                  </div>

                  {m.content ? (
                    <MarkdownContent content={m.content} messageId={m.id} />
                  ) : isStreaming ? (
                    <div className="mono text-[13px] text-[var(--fg-muted)]">
                      正在执行本机 CLI，等待响应输出...
                    </div>
                  ) : null}

                  {m.errorMessage && (
                    <div className="rounded-[8px] border border-[var(--hairline)] bg-[var(--card)] px-3 py-2 text-[12px] text-[var(--negative)]">
                      {m.errorMessage}
                    </div>
                  )}

                  {isStreaming && (
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-[8px] border border-[var(--hairline)] bg-[var(--card)] px-3 py-2 text-[12px]">
                      <div className="flex min-w-0 items-center gap-2">
                        <Loader2
                          className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--signal)]"
                          strokeWidth={1.75}
                        />
                        <span className="font-medium text-[var(--fg)]">任务正在运行</span>
                        <span className="mono truncate text-[var(--fg-muted)]">
                          {currentActiveLabel}
                        </span>
                      </div>
                      <div className="mono flex shrink-0 items-center gap-3 text-[var(--fg-muted)]">
                        {elapsedMs !== undefined && <span>{fmtDuration(elapsedMs)}</span>}
                        <button
                          type="button"
                          onClick={() => void onStopSession()}
                          className="motion-ui rounded-[6px] border border-[var(--hairline)] bg-[var(--bg)] px-2 py-0.5 text-[11px] text-[var(--negative)] hover:border-[var(--hairline-strong)]"
                        >
                          中止
                        </button>
                      </div>
                    </div>
                  )}

                  {hasStepsSection && (
                    <div
                      id={`steps-${m.id}`}
                      className="overflow-hidden rounded-[8px] border border-[var(--hairline)] bg-[var(--card)] text-[12px]"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
                        <button
                          type="button"
                          onClick={() =>
                            setExpandedMap((prev) => ({
                              ...prev,
                              [m.id]: !stepsOpen,
                            }))
                          }
                          className="flex min-w-0 items-center gap-1.5 text-left font-medium text-[var(--fg-sec)] hover:text-[var(--fg)]"
                        >
                          {stepsOpen ? (
                            <ChevronDown className="h-3.5 w-3.5 shrink-0" strokeWidth={1.5} />
                          ) : (
                            <ChevronRight className="h-3.5 w-3.5 shrink-0" strokeWidth={1.5} />
                          )}
                          <span>执行步骤 ({m.toolEvents.length})</span>
                          {!stepsOpen && m.toolEvents.length > 0 && (
                            <span className="mono truncate font-normal text-[var(--fg-muted)]">
                              · {m.toolEvents[m.toolEvents.length - 1].title}
                            </span>
                          )}
                        </button>

                        {m.rawLogPath && (
                          <button
                            type="button"
                            onClick={() => toggleRawLog(m.id)}
                            className={`mono motion-ui inline-flex items-center gap-1 rounded-[6px] border px-2 py-0.5 text-[11px] ${
                              logState?.open
                                ? 'border-[var(--hairline-strong)] bg-[var(--bg)] text-[var(--fg)]'
                                : 'border-[var(--hairline)] bg-[var(--bg)] text-[var(--fg-muted)] hover:text-[var(--fg)]'
                            }`}
                          >
                            <FileText className="h-3 w-3" strokeWidth={1.5} />
                            <span>{logState?.open ? '收起原始日志' : '原始日志'}</span>
                          </button>
                        )}
                      </div>

                      {stepsOpen && (
                        <div className="space-y-2 border-t border-[var(--hairline)] px-3 py-2.5">
                          {m.receipt &&
                            (m.receipt.injected.length > 0 || m.receipt.isolated.length > 0) && (
                              <div className="mono space-y-0.5 border-b border-[var(--hairline)] pb-2 text-[11px] text-[var(--fg-muted)]">
                                {m.receipt.injected.length > 0 && (
                                  <div>
                                    已注入:{' '}
                                    {m.receipt.injected
                                      .map((x) => `${x.title} (${fmtTokens(x.tokens)})`)
                                      .join('、')}
                                  </div>
                                )}
                                {m.receipt.isolated.length > 0 && (
                                  <div>已隔离: {m.receipt.isolated.join('、')}</div>
                                )}
                              </div>
                            )}

                          {m.toolEvents.length === 0 ? (
                            <div className="mono text-[11px] text-[var(--fg-muted)]">
                              等待 CLI 上报步骤事件...
                            </div>
                          ) : (
                            <div className="space-y-2">
                              {m.toolEvents.map((ev, i) => {
                                const offset = fmtOffset(m.createdAt, ev.updatedAt ?? ev.createdAt);
                                return (
                                  <div
                                    key={ev.id ? `${ev.id}-${i}` : i}
                                    className="flex items-start gap-2"
                                  >
                                    <div className="mt-0.5">{renderStepIcon(ev)}</div>
                                    <div className="min-w-0 flex-1 space-y-1">
                                      <div className="flex flex-wrap items-center justify-between gap-2">
                                        <div className="flex flex-wrap items-center gap-1.5">
                                          <span
                                            className={`font-medium ${
                                              ev.status === 'error' || ev.kind === 'error'
                                                ? 'text-[var(--negative)]'
                                                : ev.status === 'running'
                                                  ? 'text-[var(--fg)]'
                                                  : 'text-[var(--fg-sec)]'
                                            }`}
                                          >
                                            {ev.title}
                                          </span>
                                          {ev.rawState && (
                                            <span className="mono rounded-[4px] border border-[var(--hairline)] bg-[var(--bg)] px-1.5 py-0 text-[10px] text-[var(--fg-muted)]">
                                              {ev.rawState}
                                            </span>
                                          )}
                                        </div>
                                        {offset && (
                                          <span className="mono text-[11px] text-[var(--fg-muted)]">
                                            {offset}
                                          </span>
                                        )}
                                      </div>

                                      {ev.detail && (
                                        <div className="mono whitespace-pre-wrap break-all text-[11px] leading-4 text-[var(--fg-muted)]">
                                          {ev.detail}
                                        </div>
                                      )}

                                      {ev.output && (
                                        <pre className="mono max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-[6px] border border-[var(--hairline)] bg-[var(--bg)] p-2 text-[11px] leading-4 text-[var(--fg-sec)]">
                                          {ev.output}
                                        </pre>
                                      )}
                                    </div>
                                  </div>
                                );
                              })}
                            </div>
                          )}

                          <div className="border-t border-[var(--hairline)] pt-2">
                            <button
                              type="button"
                              onClick={() => {
                                setExpandedMap((prev) => ({
                                  ...prev,
                                  [m.id]: false,
                                }));
                                document
                                  .getElementById(`steps-${m.id}`)
                                  ?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
                              }}
                              className="motion-ui flex w-full items-center justify-center gap-1 rounded-[6px] border border-transparent py-1 text-[11px] font-medium text-[var(--fg-muted)] hover:border-[var(--hairline)] hover:bg-[var(--bg)] hover:text-[var(--fg)]"
                            >
                              <ChevronUp className="h-3.5 w-3.5" strokeWidth={1.5} />
                              <span>收起执行步骤 ({m.toolEvents.length})</span>
                            </button>
                          </div>
                        </div>
                      )}

                      {logState?.open && (
                        <div className="space-y-2 border-t border-[var(--hairline)] bg-[var(--bg)] px-3 py-2.5">
                          <div className="flex items-center justify-between gap-2 text-[11px] text-[var(--fg-muted)]">
                            <span className="mono">
                              原始 CLI 输出{logState.truncated ? '（仅显示末尾 32KB）' : ''}
                            </span>
                            <div className="flex items-center gap-2">
                              <button
                                type="button"
                                onClick={() => void loadRawLog(m.id, true)}
                                className="motion-ui inline-flex items-center gap-1 hover:text-[var(--fg)]"
                              >
                                <RefreshCw
                                  className={`h-3 w-3 ${logState.loading ? 'animate-spin' : ''}`}
                                  strokeWidth={1.5}
                                />
                                <span>刷新</span>
                              </button>
                              {logState.content && (
                                <button
                                  type="button"
                                  onClick={() => void handleCopyLog(m.id, logState.content)}
                                  className="motion-ui inline-flex items-center gap-1 hover:text-[var(--fg)]"
                                >
                                  {copiedLogId === m.id ? (
                                    <Check className="h-3 w-3 text-[var(--positive)]" strokeWidth={1.5} />
                                  ) : (
                                    <Copy className="h-3 w-3" strokeWidth={1.5} />
                                  )}
                                  <span>{copiedLogId === m.id ? '已复制' : '复制'}</span>
                                </button>
                              )}
                            </div>
                          </div>
                          {logState.error ? (
                            <div className="text-[11px] text-[var(--negative)]">{logState.error}</div>
                          ) : (
                            <pre className="mono max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-[6px] border border-[var(--hairline)] bg-[var(--card)] p-2.5 text-[11px] leading-4 text-[var(--fg-sec)]">
                              {logState.loading && !logState.content
                                ? '正在读取日志...'
                                : logState.content}
                            </pre>
                          )}

                          <div className="border-t border-[var(--hairline)] pt-1.5">
                            <button
                              type="button"
                              onClick={() => toggleRawLog(m.id)}
                              className="motion-ui flex w-full items-center justify-center gap-1 rounded-[6px] border border-transparent py-1 text-[11px] font-medium text-[var(--fg-muted)] hover:border-[var(--hairline)] hover:bg-[var(--card)] hover:text-[var(--fg)]"
                            >
                              <ChevronUp className="h-3.5 w-3.5" strokeWidth={1.5} />
                              <span>收起原始日志</span>
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      </div>

      {/* Interactive Permission Approval Card (when CLI asks for tool permission) */}
      {pendingPerm && (
        <div className="px-6 pt-1">
          <div className="mx-auto max-w-[840px] space-y-3 rounded-[12px] border border-[var(--warning)]/40 bg-[var(--card)] p-4 text-[13px]">
            <div className="flex items-start justify-between gap-3">
              <div className="flex min-w-0 items-start gap-2.5">
                <ShieldAlert
                  className="mt-0.5 h-4 w-4 shrink-0 text-[var(--warning)]"
                  strokeWidth={1.6}
                />
                <div className="min-w-0 space-y-1">
                  <div className="font-medium text-[var(--fg)]">
                    需要权限确认 · {pendingPerm.title}
                  </div>
                  {pendingPerm.detail && (
                    <div className="mono break-all rounded-[6px] border border-[var(--hairline)] bg-[var(--bg)] px-2.5 py-1.5 text-[12px] text-[var(--fg-sec)]">
                      {pendingPerm.detail}
                    </div>
                  )}
                </div>
              </div>
              <span className="mono shrink-0 text-[11px] text-[var(--warning)]">等待审批</span>
            </div>
            <div className="flex flex-wrap items-center justify-end gap-2">
              <button
                type="button"
                disabled={resolvingPermId === pendingPerm.id}
                onClick={() => void handlePermissionDecision(pendingPerm.id, null, true)}
                className="press-btn motion-ui inline-flex h-8 items-center gap-1.5 rounded-[8px] border border-[var(--warning)]/40 bg-[var(--bg)] px-3 text-[12px] font-medium text-[var(--warning)] hover:border-[var(--warning)] disabled:opacity-40"
              >
                <ShieldCheck className="h-3.5 w-3.5" strokeWidth={1.6} />
                <span>本会话全部放行</span>
              </button>
              <button
                type="button"
                disabled={resolvingPermId === pendingPerm.id}
                onClick={() => void handlePermissionDecision(pendingPerm.id, null)}
                className="press-btn motion-ui h-8 rounded-[8px] border border-[var(--hairline)] bg-[var(--bg)] px-3 text-[12px] text-[var(--fg-muted)] hover:border-[var(--hairline-strong)] hover:text-[var(--fg)] disabled:opacity-40"
              >
                取消
              </button>
              {pendingPerm.options.map((opt) => {
                const isReject = /reject|deny/i.test(opt.kind ?? opt.optionId);
                const isAllowOnce = opt.kind === 'allow_once' || opt.optionId === 'allow_once';
                return (
                  <button
                    key={opt.optionId}
                    type="button"
                    disabled={resolvingPermId === pendingPerm.id}
                    onClick={() => void handlePermissionDecision(pendingPerm.id, opt.optionId)}
                    className={`press-btn motion-ui h-8 rounded-[8px] px-3 text-[12px] font-medium disabled:opacity-40 ${
                      isReject
                        ? 'border border-[var(--hairline)] bg-[var(--bg)] text-[var(--negative)] hover:border-[var(--hairline-strong)]'
                        : isAllowOnce
                          ? 'bg-[var(--fg)] text-[var(--bg)] hover:opacity-90'
                          : 'border border-[var(--hairline)] bg-[var(--raised)] text-[var(--fg)] hover:border-[var(--hairline-strong)]'
                    }`}
                  >
                    {opt.name}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {/* Keycap Composer */}
      <div className="px-6 pt-2 pb-5">
        <div className="relative mx-auto max-w-[840px] rounded-[12px] border border-[var(--hairline)] bg-[var(--card)] focus-within:border-[var(--hairline-strong)]">
          {slashMenuOpen && (
            <div className="absolute right-0 bottom-full left-0 z-30 mb-2 overflow-hidden rounded-[10px] border border-[var(--hairline-strong)] bg-[var(--card)] shadow-xl">
              <div className="flex items-center justify-between gap-2 border-b border-[var(--hairline)] bg-[var(--bg)] px-3 py-1.5 text-[11px]">
                <div className="flex items-center gap-2">
                  <span className="font-medium text-[var(--fg-sec)]">斜杠命令</span>
                  <span
                    className={`mono rounded-[4px] border border-[var(--hairline)] px-1.5 py-0.5 text-[10px] ${
                      hasCliSyncedCommands ? 'text-[var(--positive)]' : 'text-[var(--fg-muted)]'
                    }`}
                  >
                    {hasCliSyncedCommands ? `CLI 同步 · ${allSlashCommands.length}` : '内置常用'}
                  </span>
                </div>
                <span className="mono text-[10px] text-[var(--fg-muted)]">
                  ↑↓ 选择 · Tab/Enter 补全 · Esc 关闭
                </span>
              </div>
              <div ref={slashListRef} className="max-h-[260px] overflow-y-auto p-1">
                {filteredSlashCommands.map((cmd, idx) => {
                  const active = idx === slashActiveIndex;
                  return (
                    <button
                      key={cmd.name}
                      type="button"
                      data-slash-idx={idx}
                      onMouseEnter={() => setSlashActiveIndex(idx)}
                      onMouseDown={(e) => {
                        e.preventDefault();
                        applySlashCommand(cmd);
                      }}
                      title={cmd.description || `/${cmd.name}`}
                      className={`motion-ui flex w-full items-center justify-between gap-3 rounded-[7px] px-2.5 py-1.5 text-left text-[12px] ${
                        active
                          ? 'bg-[var(--raised)] text-[var(--fg)]'
                          : 'text-[var(--fg-sec)] hover:bg-[var(--raised)]/60 hover:text-[var(--fg)]'
                      }`}
                    >
                      <span className="mono shrink-0 font-medium text-[var(--fg)]">
                        /{cmd.name}
                        {cmd.inputHint ? (
                          <span className="ml-1.5 font-normal text-[var(--fg-muted)]">
                            {cmd.inputHint}
                          </span>
                        ) : null}
                      </span>
                      <span className="min-w-0 truncate text-[11px] text-[var(--fg-muted)]">
                        {cmd.description || '斜杠命令'}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--hairline)] px-4 py-2 text-[12px] leading-4">
            <div className="flex flex-wrap items-center gap-2">
              {enabledContexts.length === 0 ? (
                <span className="inline-flex items-center gap-2 text-[var(--fg-muted)]">
                  <Lock className="h-3.5 w-3.5" strokeWidth={1.5} />
                  <span>独立上下文</span>
                </span>
              ) : (
                <>
                  <span className="inline-flex items-center gap-1.5 font-medium text-[var(--fg)]">
                    <Link2 className="h-3.5 w-3.5" strokeWidth={1.5} />
                    <span>本次携带</span>
                  </span>
                  {enabledContexts.map((c) => (
                    <span
                      key={c.id}
                      className="mono rounded-[6px] border border-[var(--hairline)] bg-[var(--bg)] px-2 py-0.5 text-[var(--fg-muted)]"
                    >
                      {c.title}
                    </span>
                  ))}
                </>
              )}
            </div>

            <div className="flex items-center gap-2">
              {session.protocolMode === 'acp' && (
                <span className="mono rounded-[4px] border border-[var(--hairline)] bg-[var(--bg)] px-1.5 py-0.5 text-[11px] text-[var(--signal)]">
                  ACP 常驻
                </span>
              )}
              <div ref={bbMenuRef} className="relative">
                {(() => {
                  const bbMode = session.blackboardMode ?? 'off';
                  const bbAccess = session.blackboardAccess ?? 'propose';
                  const bbActive = bbMode !== 'off' && bbAccess !== 'none';
                  const modeLabel =
                    bbMode === 'index-push'
                      ? '目录推送'
                      : bbMode === 'pull-only'
                        ? '按需拉取'
                        : '关闭';
                  const accessLabel =
                    bbAccess === 'read-write'
                      ? '读写'
                      : bbAccess === 'propose'
                        ? '提议'
                        : bbAccess === 'read-only'
                          ? '只读'
                          : '关';
                  return (
                    <>
                      <button
                        type="button"
                        onClick={() => setBbPopoverOpen((v) => !v)}
                        title="配置本会话访问项目全局黑板（BLACKBOARD.md）的模式与权限"
                        className={`mono motion-ui inline-flex items-center gap-1 rounded-[6px] border px-2 py-0.5 text-[11px] ${
                          bbActive
                            ? 'border-[var(--signal)]/40 bg-[var(--bg)] text-[var(--signal)] hover:border-[var(--signal)]'
                            : 'border-[var(--hairline)] bg-[var(--bg)] text-[var(--fg-muted)] hover:border-[var(--hairline-strong)] hover:text-[var(--fg)]'
                        }`}
                      >
                        <BookOpen className="h-3 w-3" strokeWidth={1.5} />
                        <span>
                          {bbActive ? `黑板:${modeLabel}·${accessLabel}` : '黑板:关'}
                        </span>
                      </button>

                      {bbPopoverOpen && (
                        <div className="absolute right-0 bottom-8 z-30 w-64 space-y-3 rounded-[10px] border border-[var(--hairline-strong)] bg-[var(--card)] p-3 text-[12px] shadow-lg">
                          <div className="space-y-1.5">
                            <div className="text-[11px] font-medium text-[var(--fg-muted)]">
                              上下文接入方式
                            </div>
                            <div className="grid grid-cols-3 gap-1">
                              {(
                                [
                                  { id: 'off', label: '关闭' },
                                  { id: 'pull-only', label: '纯按需' },
                                  { id: 'index-push', label: '推目录' },
                                ] as const
                              ).map((opt) => (
                                <button
                                  key={opt.id}
                                  type="button"
                                  onClick={() => void onChangeBlackboard({ blackboardMode: opt.id })}
                                  className={`motion-ui h-7 rounded-[6px] border text-[11px] font-medium ${
                                    bbMode === opt.id
                                      ? 'border-[var(--fg)] bg-[var(--fg)] text-[var(--bg)]'
                                      : 'border-[var(--hairline)] bg-[var(--bg)] text-[var(--fg-sec)] hover:text-[var(--fg)]'
                                  }`}
                                >
                                  {opt.label}
                                </button>
                              ))}
                            </div>
                          </div>

                          <div className="space-y-1.5">
                            <div className="text-[11px] font-medium text-[var(--fg-muted)]">
                              黑板写入权限
                            </div>
                            <div className="grid grid-cols-3 gap-1">
                              {(
                                [
                                  { id: 'read-only', label: '只读' },
                                  { id: 'propose', label: '提议' },
                                  { id: 'read-write', label: '直写' },
                                ] as const
                              ).map((opt) => (
                                <button
                                  key={opt.id}
                                  type="button"
                                  onClick={() =>
                                    void onChangeBlackboard({ blackboardAccess: opt.id })
                                  }
                                  className={`motion-ui h-7 rounded-[6px] border text-[11px] font-medium ${
                                    bbAccess === opt.id
                                      ? 'border-[var(--fg)] bg-[var(--fg)] text-[var(--bg)]'
                                      : 'border-[var(--hairline)] bg-[var(--bg)] text-[var(--fg-sec)] hover:text-[var(--fg)]'
                                  }`}
                                >
                                  {opt.label}
                                </button>
                              ))}
                            </div>
                          </div>

                          <div className="flex items-center justify-between border-t border-[var(--hairline)] pt-2">
                            <span className="text-[11px] text-[var(--fg-muted)]">BLACKBOARD.md</span>
                            <button
                              type="button"
                              onClick={() => {
                                setBbPopoverOpen(false);
                                onOpenBlackboard();
                              }}
                              className="motion-ui text-[11px] font-medium text-[var(--signal)] hover:underline"
                            >
                              打开黑板视图
                            </button>
                          </div>
                        </div>
                      )}
                    </>
                  );
                })()}
              </div>
              <button
                type="button"
                onClick={() =>
                  void onChangePermissionMode(isAutoApprove ? 'accept-edits' : 'auto-approve')
                }
                title={
                  isAutoApprove
                    ? '当前为全自动最高权限（跳过全部审批），点击切回逐次审批'
                    : '点击开启本会话全自动最高权限（跳过命令/文件确认弹窗）'
                }
                className={`mono motion-ui inline-flex items-center gap-1 rounded-[6px] border px-2 py-0.5 text-[11px] ${
                  isAutoApprove
                    ? 'border-[var(--warning)]/40 bg-[var(--bg)] text-[var(--warning)] hover:border-[var(--warning)]'
                    : 'border-[var(--hairline)] bg-[var(--bg)] text-[var(--fg-sec)] hover:border-[var(--hairline-strong)] hover:text-[var(--fg)]'
                }`}
              >
                {isAutoApprove ? (
                  <>
                    <ShieldCheck className="h-3 w-3" strokeWidth={1.6} />
                    <span>全自动权限</span>
                  </>
                ) : (
                  <>
                    <Shield className="h-3 w-3" strokeWidth={1.5} />
                    <span>逐次审批</span>
                  </>
                )}
              </button>
              <button
                type="button"
                disabled={isRunning}
                onClick={() =>
                  void onChangeWorkspaceMode(isProjectDir ? 'isolated-dir' : 'project-dir')
                }
                title="切换 CLI 运行目录：项目真实目录 / 独立隔离目录"
                className="mono motion-ui inline-flex items-center gap-1 rounded-[6px] border border-[var(--hairline)] bg-[var(--bg)] px-2 py-0.5 text-[11px] text-[var(--fg-sec)] hover:border-[var(--hairline-strong)] hover:text-[var(--fg)] disabled:opacity-40"
              >
                {isProjectDir ? (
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
            </div>
          </div>

          <div className="flex flex-col gap-2 p-3">
            <textarea
              ref={textareaRef}
              rows={2}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return;
                if (slashMenuOpen) {
                  if (e.key === 'ArrowDown') {
                    e.preventDefault();
                    setSlashActiveIndex((prev) => (prev + 1) % filteredSlashCommands.length);
                    return;
                  }
                  if (e.key === 'ArrowUp') {
                    e.preventDefault();
                    setSlashActiveIndex(
                      (prev) =>
                        (prev - 1 + filteredSlashCommands.length) % filteredSlashCommands.length
                    );
                    return;
                  }
                  if (e.key === 'Escape') {
                    e.preventDefault();
                    setSlashDismissedFor(input);
                    return;
                  }
                  if (e.key === 'Tab') {
                    e.preventDefault();
                    const chosen = filteredSlashCommands[slashActiveIndex];
                    if (chosen) applySlashCommand(chosen);
                    return;
                  }
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    const chosen = filteredSlashCommands[slashActiveIndex];
                    if (
                      chosen &&
                      input.trim().toLowerCase() === `/${chosen.name.toLowerCase()}`
                    ) {
                      void handleSubmit();
                    } else if (chosen) {
                      applySlashCommand(chosen);
                    }
                    return;
                  }
                }
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  void handleSubmit();
                }
              }}
              placeholder="输入任务指令，或输入 / 唤起命令列表"
              className="w-full resize-none bg-transparent px-1 py-1 text-[14px] leading-[22px] text-[var(--fg)] placeholder-[var(--fg-muted)] focus:outline-none"
            />
            <div className="flex items-center justify-between gap-2 pt-1">
              <div className="flex items-center gap-3 text-[12px] text-[var(--fg-muted)]">
                <span className="inline-flex items-center gap-1">
                  <kbd className="mono rounded-[4px] border border-[var(--hairline)] bg-[var(--bg)] px-1.5 py-0.5 text-[12px] leading-4">
                    Enter
                  </kbd>
                  发送
                </span>
                <span className="inline-flex items-center gap-1">
                  <kbd className="mono rounded-[4px] border border-[var(--hairline)] bg-[var(--bg)] px-1.5 py-0.5 text-[12px] leading-4">
                    ⇧Enter
                  </kbd>
                  换行
                </span>
                <button
                  type="button"
                  disabled={isRunning}
                  onClick={() => {
                    setSlashDismissedFor(null);
                    setInput((prev) => (prev.startsWith('/') ? prev : '/'));
                    requestAnimationFrame(() => {
                      const el = textareaRef.current;
                      if (!el) return;
                      el.focus();
                      const len = el.value.length;
                      el.setSelectionRange(len, len);
                    });
                  }}
                  title="打开斜杠命令列表"
                  className="motion-ui inline-flex items-center gap-1 rounded-[4px] hover:text-[var(--fg)] disabled:opacity-40"
                >
                  <kbd className="mono rounded-[4px] border border-[var(--hairline)] bg-[var(--bg)] px-1.5 py-0.5 text-[12px] leading-4">
                    /
                  </kbd>
                  <span>命令</span>
                </button>
              </div>

              {isRunning ? (
                <button
                  type="button"
                  onClick={() => void onStopSession()}
                  className="press-btn motion-ui inline-flex h-8 shrink-0 items-center gap-1.5 rounded-[8px] border border-[var(--hairline)] bg-[var(--raised)] px-3.5 text-[13px] font-medium text-[var(--negative)] hover:border-[var(--hairline-strong)]"
                >
                  <Square className="h-3.5 w-3.5 fill-current" />
                  <span>中止执行</span>
                </button>
              ) : (
                <button
                  type="button"
                  disabled={!input.trim() || sending}
                  onClick={() => void handleSubmit()}
                  className="press-btn motion-ui inline-flex h-8 shrink-0 items-center gap-1.5 rounded-[8px] bg-[var(--fg)] px-3.5 text-[13px] font-medium text-[var(--bg)] hover:opacity-90 disabled:opacity-40"
                >
                  <span>发送</span>
                  <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.6} />
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
