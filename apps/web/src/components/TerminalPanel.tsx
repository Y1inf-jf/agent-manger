import type {
  AgentProfile,
  CliSession,
  PtyState,
  WorkspaceMode,
} from '@agent-manager/shared';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import {
  Folder,
  Link2,
  Loader2,
  Lock,
  Play,
  RotateCw,
  Send,
  Square,
  Trash2,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { api } from '../api';

interface TerminalPanelProps {
  session: CliSession | null;
  profile?: AgentProfile;
  theme: 'dark' | 'light';
  onChangeWorkspaceMode: (mode: WorkspaceMode) => Promise<void>;
}

const DARK_XTERM_THEME = {
  background: '#141415',
  foreground: '#ededed',
  cursor: '#2dd4bf',
  cursorAccent: '#141415',
  selectionBackground: 'rgba(237, 237, 237, 0.2)',
  black: '#19191b',
  red: '#e5484d',
  green: '#4cc38a',
  yellow: '#e5a93c',
  blue: '#60a5fa',
  magenta: '#a1a1a6',
  cyan: '#2dd4bf',
  white: '#ededed',
  brightBlack: '#85858b',
  brightRed: '#f26d72',
  brightGreen: '#6dd9a4',
  brightYellow: '#f0be5e',
  brightBlue: '#93c5fd',
  brightMagenta: '#d4d4d8',
  brightCyan: '#5eead4',
  brightWhite: '#ffffff',
};

const LIGHT_XTERM_THEME = {
  background: '#fafafa',
  foreground: '#171717',
  cursor: '#0d9488',
  cursorAccent: '#fafafa',
  selectionBackground: 'rgba(23, 23, 23, 0.16)',
  black: '#171717',
  red: '#dc2626',
  green: '#16a34a',
  yellow: '#d97706',
  blue: '#2563eb',
  magenta: '#525252',
  cyan: '#0d9488',
  white: '#e4e4e7',
  brightBlack: '#737373',
  brightRed: '#ef4444',
  brightGreen: '#22c55e',
  brightYellow: '#f59e0b',
  brightBlue: '#3b82f6',
  brightMagenta: '#737373',
  brightCyan: '#14b8a6',
  brightWhite: '#ffffff',
};

export function TerminalPanel({
  session,
  profile,
  theme,
  onChangeWorkspaceMode,
}: TerminalPanelProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const manualStopSetRef = useRef<Set<string>>(new Set());

  const [ptyState, setPtyState] = useState<PtyState>(session?.ptyState ?? 'stopped');
  const [alive, setAlive] = useState(session?.ptyState !== undefined && session.ptyState !== 'stopped');
  const [ptyCwd, setPtyCwd] = useState(session?.ptyCwd ?? '');
  const [busyAction, setBusyAction] = useState(false);
  const [injectInput, setInjectInput] = useState('');
  const [injectHint, setInjectHint] = useState<string | null>(null);
  const [ptyError, setPtyError] = useState<string | null>(null);

  useEffect(() => {
    setPtyState(session?.ptyState ?? 'stopped');
    setAlive(Boolean(session?.ptyState && session.ptyState !== 'stopped'));
    setPtyCwd(session?.ptyCwd ?? '');
    setPtyError(null);
    setInjectHint(null);
  }, [session?.id]);

  // Keep dynamic xterm palette synced with Graphite dark/light theme
  useEffect(() => {
    if (termRef.current) {
      termRef.current.options.theme =
        theme === 'light' ? LIGHT_XTERM_THEME : DARK_XTERM_THEME;
    }
  }, [theme]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || !session) return;

    const term = new Terminal({
      cursorBlink: true,
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
      fontSize: 13,
      lineHeight: 1.4,
      scrollback: 3000,
      theme: theme === 'light' ? LIGHT_XTERM_THEME : DARK_XTERM_THEME,
      allowProposedApi: true,
    });
    const fitAddon = new FitAddon();
    const linksAddon = new WebLinksAddon();
    term.loadAddon(fitAddon);
    term.loadAddon(linksAddon);
    term.open(el);
    fitAddon.fit();

    termRef.current = term;
    fitRef.current = fitAddon;

    let disposed = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let reconnectDelayMs = 1500;
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';

    const sendResize = () => {
      const activeWs = wsRef.current;
      if (!activeWs || activeWs.readyState !== WebSocket.OPEN) return;
      activeWs.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
    };

    const dataDisposable = term.onData((data) => {
      const activeWs = wsRef.current;
      if (activeWs && activeWs.readyState === WebSocket.OPEN) {
        activeWs.send(JSON.stringify({ type: 'input', data }));
      }
    });

    const observer = new ResizeObserver(() => {
      if (disposed) return;
      try {
        fitAddon.fit();
        sendResize();
      } catch {
        // ignore transient layout resize
      }
    });
    observer.observe(el);

    const connect = () => {
      if (disposed) return;
      const ws = new WebSocket(`${proto}//${window.location.host}/ws/pty/${session.id}`);
      wsRef.current = ws;

      ws.onopen = () => {
        reconnectDelayMs = 1500;
        sendResize();
      };

      ws.onmessage = (ev) => {
        if (disposed) return;
        try {
          const msg = JSON.parse(String(ev.data)) as {
            type?: string;
            data?: string;
            state?: PtyState;
            cwd?: string;
            alive?: boolean;
            message?: string;
          };

          if (msg.type === 'snapshot') {
            term.reset();
            if (msg.data) {
              term.write(msg.data);
            }
            if (msg.state) setPtyState(msg.state);
            if (typeof msg.cwd === 'string') setPtyCwd(msg.cwd);
            setAlive(Boolean(msg.alive));

            // Auto-start interactive CLI once on open if ready and not manually stopped
            if (
              !msg.alive &&
              profile?.health.status === 'ready' &&
              !manualStopSetRef.current.has(session.id)
            ) {
              void api
                .startSessionPty(session.id, { cols: term.cols, rows: term.rows })
                .catch((err) => {
                  setPtyError(err instanceof Error ? err.message : String(err));
                });
            }
          } else if (msg.type === 'data' && typeof msg.data === 'string') {
            term.write(msg.data);
          } else if (msg.type === 'status') {
            if (msg.state) setPtyState(msg.state);
            if (typeof msg.cwd === 'string') setPtyCwd(msg.cwd);
            if (typeof msg.alive === 'boolean') setAlive(msg.alive);
          } else if (msg.type === 'exit') {
            setPtyState('stopped');
            setAlive(false);
          } else if (msg.type === 'error' && msg.message) {
            setPtyError(msg.message);
          }
        } catch {
          // ignore invalid ws payload
        }
      };

      ws.onclose = () => {
        if (wsRef.current === ws) wsRef.current = null;
        if (!disposed) {
          const waitMs = reconnectDelayMs;
          reconnectDelayMs = Math.min(6000, reconnectDelayMs * 2);
          reconnectTimer = setTimeout(connect, waitMs);
        }
      };
    };

    connect();

    return () => {
      disposed = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      observer.disconnect();
      dataDisposable.dispose();
      const activeWs = wsRef.current;
      wsRef.current = null;
      if (activeWs) activeWs.close();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
  }, [session?.id]);

  if (!session) {
    return (
      <div className="flex flex-1 items-center justify-center p-6 text-[13px] text-[var(--fg-muted)]">
        在左侧选择一个 CLI 会话，或点右上角添加一个 CLI
      </div>
    );
  }

  const isProjectDir =
    session.workspaceMode === 'project-dir' || session.workspaceMode === 'shared-readonly';
  const enabledContexts = session.mountedContexts.filter((c) => c.enabled);

  async function handleStart() {
    if (!session) return;
    setBusyAction(true);
    setPtyError(null);
    manualStopSetRef.current.delete(session.id);
    try {
      const dims = termRef.current
        ? { cols: termRef.current.cols, rows: termRef.current.rows }
        : undefined;
      await api.startSessionPty(session.id, dims);
      termRef.current?.focus();
    } catch (err) {
      setPtyError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(false);
    }
  }

  async function handleStop() {
    if (!session) return;
    setBusyAction(true);
    manualStopSetRef.current.add(session.id);
    try {
      await api.stopSessionPty(session.id);
    } finally {
      setBusyAction(false);
    }
  }

  async function handleRestart() {
    if (!session) return;
    setBusyAction(true);
    setPtyError(null);
    manualStopSetRef.current.delete(session.id);
    try {
      termRef.current?.reset();
      const dims = termRef.current
        ? { cols: termRef.current.cols, rows: termRef.current.rows }
        : undefined;
      await api.restartSessionPty(session.id, dims);
      termRef.current?.focus();
    } catch (err) {
      setPtyError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(false);
    }
  }

  function handleSendInterrupt() {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: 'input', data: '\x03' }));
      termRef.current?.focus();
    }
  }

  async function handleSwitchWorkspaceMode(nextMode: WorkspaceMode) {
    if (!session || session.workspaceMode === nextMode) return;
    setBusyAction(true);
    setPtyError(null);
    try {
      await onChangeWorkspaceMode(nextMode);
      if (alive) {
        manualStopSetRef.current.delete(session.id);
        termRef.current?.reset();
        const dims = termRef.current
          ? { cols: termRef.current.cols, rows: termRef.current.rows }
          : undefined;
        await api.restartSessionPty(session.id, dims);
      }
    } catch (err) {
      setPtyError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(false);
    }
  }

  async function handleInject() {
    if (!session) return;
    const prompt = injectInput.trim();
    if (!prompt && enabledContexts.length === 0) return;
    setBusyAction(true);
    setPtyError(null);
    manualStopSetRef.current.delete(session.id);
    try {
      const res = await api.injectSessionPty(session.id, prompt || undefined);
      setInjectInput('');
      setInjectHint(
        res.injectedCount > 0
          ? `已生成上下文简报（${res.injectedCount} 项）并发送至终端`
          : '已发送到终端'
      );
      setTimeout(() => setInjectHint(null), 3000);
      termRef.current?.focus();
    } catch (err) {
      setPtyError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(false);
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Compact Terminal Control Strip */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--hairline)] bg-[var(--card)] px-4 py-2 text-[12px]">
        <div className="flex min-w-0 flex-wrap items-center gap-3">
          <span
            className={`mono inline-flex items-center gap-1.5 ${
              ptyState === 'working'
                ? 'text-[var(--signal)]'
                : ptyState === 'permission'
                  ? 'text-[var(--warning)]'
                  : alive
                    ? 'text-[var(--positive)]'
                    : 'text-[var(--fg-muted)]'
            }`}
          >
            {ptyState === 'working' ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={1.75} />
            ) : (
              <span
                className="h-1.5 w-1.5 rounded-full"
                style={{
                  backgroundColor:
                    ptyState === 'permission'
                      ? 'var(--warning)'
                      : alive
                        ? 'var(--positive)'
                        : 'var(--fg-muted)',
                }}
              />
            )}
            <span>
              {ptyState === 'working'
                ? 'CLI 运行中'
                : ptyState === 'permission'
                  ? '等待确认 / 审批'
                  : alive
                    ? '终端在线'
                    : '未启动'}
            </span>
          </span>

          <div className="inline-flex rounded-[6px] border border-[var(--hairline)] bg-[var(--bg)] p-0.5 text-[11px]">
            <button
              type="button"
              disabled={busyAction}
              onClick={() => void handleSwitchWorkspaceMode('project-dir')}
              title="在项目真实目录启动 CLI（可直接读写真实项目代码）"
              className={`motion-ui inline-flex items-center gap-1 rounded-[4px] px-2 py-0.5 ${
                isProjectDir
                  ? 'bg-[var(--raised)] font-medium text-[var(--fg)]'
                  : 'text-[var(--fg-muted)] hover:text-[var(--fg)]'
              }`}
            >
              <Folder className="h-3 w-3" strokeWidth={1.5} />
              <span>项目目录</span>
            </button>
            <button
              type="button"
              disabled={busyAction}
              onClick={() => void handleSwitchWorkspaceMode('isolated-dir')}
              title="在独立空沙盒目录启动 CLI（不触碰项目文件）"
              className={`motion-ui inline-flex items-center gap-1 rounded-[4px] px-2 py-0.5 ${
                !isProjectDir
                  ? 'bg-[var(--raised)] font-medium text-[var(--fg)]'
                  : 'text-[var(--fg-muted)] hover:text-[var(--fg)]'
              }`}
            >
              <Lock className="h-3 w-3" strokeWidth={1.5} />
              <span>独立隔离</span>
            </button>
          </div>

          {ptyCwd && (
            <span className="mono max-w-[260px] truncate text-[11px] text-[var(--fg-muted)]" title={ptyCwd}>
              {ptyCwd}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          {!alive ? (
            <button
              type="button"
              disabled={busyAction || profile?.health.status === 'missing'}
              onClick={() => void handleStart()}
              className="press-btn motion-ui inline-flex h-7 items-center gap-1.5 rounded-[6px] bg-[var(--fg)] px-2.5 text-[12px] font-medium text-[var(--bg)] hover:opacity-90 disabled:opacity-40"
            >
              <Play className="h-3.5 w-3.5" strokeWidth={1.5} />
              <span>启动终端</span>
            </button>
          ) : (
            <>
              <button
                type="button"
                onClick={handleSendInterrupt}
                title="发送 Ctrl+C 中断当前输出"
                className="mono press-btn motion-ui inline-flex h-7 items-center rounded-[6px] border border-[var(--hairline)] bg-[var(--bg)] px-2 text-[11px] text-[var(--fg-sec)] hover:border-[var(--hairline-strong)] hover:text-[var(--fg)]"
              >
                Ctrl+C
              </button>
              <button
                type="button"
                onClick={() => termRef.current?.clear()}
                title="清空屏幕显示"
                className="press-btn motion-ui inline-flex h-7 items-center gap-1 rounded-[6px] border border-[var(--hairline)] bg-[var(--bg)] px-2 text-[11px] text-[var(--fg-sec)] hover:border-[var(--hairline-strong)] hover:text-[var(--fg)]"
              >
                <Trash2 className="h-3 w-3" strokeWidth={1.5} />
                <span>清屏</span>
              </button>
              <button
                type="button"
                disabled={busyAction}
                onClick={() => void handleRestart()}
                title="重启当前 CLI 终端进程"
                className="press-btn motion-ui inline-flex h-7 items-center gap-1 rounded-[6px] border border-[var(--hairline)] bg-[var(--bg)] px-2 text-[11px] text-[var(--fg-sec)] hover:border-[var(--hairline-strong)] hover:text-[var(--fg)] disabled:opacity-40"
              >
                <RotateCw className="h-3 w-3" strokeWidth={1.5} />
                <span>重启</span>
              </button>
              <button
                type="button"
                disabled={busyAction}
                onClick={() => void handleStop()}
                title="停止当前 CLI 终端进程"
                className="press-btn motion-ui inline-flex h-7 items-center gap-1 rounded-[6px] border border-[var(--hairline)] bg-[var(--bg)] px-2 text-[11px] text-[var(--negative)] hover:border-[var(--hairline-strong)] disabled:opacity-40"
              >
                <Square className="h-3 w-3 fill-current" />
                <span>停止</span>
              </button>
            </>
          )}
        </div>
      </div>

      {ptyError && (
        <div className="border-b border-[var(--hairline)] bg-[var(--card)] px-4 py-2 text-[12px] text-[var(--negative)]">
          {ptyError}
        </div>
      )}

      {/* Live xterm.js Canvas */}
      <div
        className="relative min-h-0 flex-1 overflow-hidden p-3"
        style={{ backgroundColor: theme === 'light' ? '#fafafa' : '#141415' }}
        onClick={() => termRef.current?.focus()}
      >
        <div ref={containerRef} className="h-full w-full" />

        {!alive && profile?.health.status === 'missing' && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center p-6">
            <div className="pointer-events-auto max-w-md space-y-2 rounded-[12px] border border-[var(--hairline)] bg-[var(--card)] p-4 text-center text-[13px]">
              <div className="font-medium text-[var(--fg)]">
                未检测到 {profile?.name ?? session.profileId}
              </div>
              <div className="text-[12px] text-[var(--fg-muted)]">
                {profile?.health.detail || '请先在左下角「本机 CLI」配置有效可执行路径后启动终端。'}
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Bottom Context Injection Bar */}
      <div className="border-t border-[var(--hairline)] bg-[var(--card)] px-4 py-2.5">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-[12px]">
          <div className="flex flex-wrap items-center gap-2">
            {enabledContexts.length === 0 ? (
              <span className="inline-flex items-center gap-1.5 text-[var(--fg-muted)]">
                <Lock className="h-3.5 w-3.5" strokeWidth={1.5} />
                <span>独立上下文（右侧勾选其他 CLI 或文件后可一键注入终端）</span>
              </span>
            ) : (
              <>
                <span className="inline-flex items-center gap-1.5 font-medium text-[var(--fg)]">
                  <Link2 className="h-3.5 w-3.5" strokeWidth={1.5} />
                  <span>待注入上下文</span>
                </span>
                {enabledContexts.map((c) => (
                  <span
                    key={c.id}
                    className="mono rounded-[6px] border border-[var(--hairline)] bg-[var(--bg)] px-2 py-0.5 text-[11px] text-[var(--fg-sec)]"
                  >
                    {c.title}
                  </span>
                ))}
              </>
            )}
          </div>
          {injectHint && <span className="mono text-[11px] text-[var(--positive)]">{injectHint}</span>}
        </div>

        <div className="flex items-center gap-2">
          <input
            value={injectInput}
            onChange={(e) => setInjectInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void handleInject();
              }
            }}
            placeholder={
              enabledContexts.length > 0
                ? '输入任务指令，回车将自动携带已挂载上下文喂给终端 CLI...'
                : '快速发送整行指令到终端（或直接点击上方终端原生交互）'
            }
            className="h-8 min-w-0 flex-1 rounded-[8px] border border-[var(--hairline)] bg-[var(--bg)] px-3 text-[13px] text-[var(--fg)] placeholder-[var(--fg-muted)] focus:border-[var(--hairline-strong)] focus:outline-none"
          />
          <button
            type="button"
            disabled={busyAction || (!injectInput.trim() && enabledContexts.length === 0)}
            onClick={() => void handleInject()}
            className="press-btn motion-ui inline-flex h-8 shrink-0 items-center gap-1.5 rounded-[8px] bg-[var(--fg)] px-3 text-[12px] font-medium text-[var(--bg)] hover:opacity-90 disabled:opacity-40"
          >
            <Send className="h-3.5 w-3.5" strokeWidth={1.5} />
            <span>{enabledContexts.length > 0 ? '注入并发送' : '发送'}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
