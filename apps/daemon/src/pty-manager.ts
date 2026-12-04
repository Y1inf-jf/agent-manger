import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import * as pty from '@lydell/node-pty';
import type { Terminal as HeadlessTerminalType } from '@xterm/headless';
import type { SerializeAddon as SerializeAddonType } from '@xterm/addon-serialize';
import * as xtermHeadlessPkg from '@xterm/headless';
import * as xtermSerializePkg from '@xterm/addon-serialize';
import { getAdapter, killProcessTree, wrapCommandForWindows } from '@agent-manager/adapters';
import {
  computeContextBudgets,
  resolveEffectivePermissionMode,
  type CliSession,
  type PtyState,
  type WorkspaceProject,
} from '@agent-manager/shared';
import type { AppDatabase } from './db.js';
import type { SessionEngine } from './session-engine.js';

type TerminalCtor = new (
  options?: ConstructorParameters<typeof HeadlessTerminalType>[0]
) => HeadlessTerminalType;
type SerializeCtor = new () => SerializeAddonType;

const HeadlessTerminalCtor: TerminalCtor =
  (xtermHeadlessPkg as unknown as { Terminal?: TerminalCtor; default?: { Terminal?: TerminalCtor } })
    .Terminal ??
  (xtermHeadlessPkg as unknown as { default: { Terminal: TerminalCtor } }).default.Terminal;

const SerializeAddonCtor: SerializeCtor =
  (xtermSerializePkg as unknown as { SerializeAddon?: SerializeCtor; default?: { SerializeAddon?: SerializeCtor } })
    .SerializeAddon ??
  (xtermSerializePkg as unknown as { default: { SerializeAddon: SerializeCtor } }).default.SerializeAddon;

export interface PtyWsClient {
  send: (msg: string) => void;
}

interface ManagedPty {
  sessionId: string;
  proc: pty.IPty | null;
  headless: InstanceType<typeof HeadlessTerminalCtor>;
  serializer: InstanceType<typeof SerializeAddonCtor>;
  cols: number;
  rows: number;
  state: PtyState;
  pinnedByTitle: boolean;
  title: string;
  cwd: string;
  pid?: number;
  startedAt: string;
  exitCode?: number | null;
  idleTimer?: NodeJS.Timeout;
  clients: Set<PtyWsClient>;
  disposed: boolean;
}

const OSC_TITLE_RE = /\x1b](?:0|2);([^\x07\x1b]*)(?:\x07|\x1b\\)/g;
const ANSI_CSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const BRAILLE_SPINNER_RE = /[\u2801-\u28FF]/;
const PERMISSION_TITLE_RE = /(?:^|[^\w-])(action required|permission|waiting|approve)(?![\w-])/i;
const WORKING_TITLE_RE = /(?:^|[^\w-])(working|thinking|running)(?![\w-])/i;
const IDLE_TITLE_RE = /(?:^|[^\w-])(ready|idle|done)(?![\w-])/i;

function classifyTitleState(title: string): PtyState | null {
  if (!title.trim()) return null;
  if (PERMISSION_TITLE_RE.test(title) || title.includes('\u270B') || title.includes('✋')) {
    return 'permission';
  }
  if (
    BRAILLE_SPINNER_RE.test(title) ||
    WORKING_TITLE_RE.test(title) ||
    title.includes('✦')
  ) {
    return 'working';
  }
  if (IDLE_TITLE_RE.test(title) || title.includes('◇')) {
    return 'idle';
  }
  return null;
}

function hasVisibleTerminalActivity(chunk: string): boolean {
  const stripped = chunk
    .replace(ANSI_OSC_RE, '')
    .replace(ANSI_CSI_RE, '')
    .replace(/[\r\n\x00-\x1f\x7f]/g, '');
  return stripped.trim().length > 0;
}

export class PtyManager extends EventEmitter {
  private readonly entries = new Map<string, ManagedPty>();

  constructor(
    private readonly db: AppDatabase,
    private readonly sessionEngine: SessionEngine
  ) {
    super();
  }

  async resolveSessionCwd(project: WorkspaceProject, session: CliSession): Promise<string> {
    if (session.customWorkspacePath?.trim()) {
      const customDir = path.resolve(session.customWorkspacePath.trim());
      await fs.mkdir(customDir, { recursive: true });
      return customDir;
    }
    if (
      (session.workspaceMode === 'project-dir' || session.workspaceMode === 'shared-readonly') &&
      project.repoRoot
    ) {
      try {
        await fs.access(project.repoRoot);
        return path.resolve(project.repoRoot);
      } catch {
        // fallback below
      }
    }
    const workDir = path.join(this.db.dataDir, 'sessions', session.id, 'work');
    await fs.mkdir(workDir, { recursive: true });
    return workDir;
  }

  private broadcastToPtyClients(entry: ManagedPty, msg: Record<string, unknown>): void {
    const payload = JSON.stringify(msg);
    for (const client of entry.clients) {
      try {
        client.send(payload);
      } catch {
        entry.clients.delete(client);
      }
    }
  }

  private syncSessionPtyMeta(entry: ManagedPty, extra?: Partial<CliSession>): void {
    const session = this.db.getSession(entry.sessionId);
    if (!session) return;
    const next: CliSession = {
      ...session,
      ptyState: entry.state,
      ptyPid: entry.proc ? entry.pid : undefined,
      ptyCwd: entry.cwd,
      ptyTitle: entry.title || undefined,
      ...(entry.state === 'working' && !session.runningSince
        ? { runningSince: new Date().toISOString() }
        : entry.state !== 'working' && session.status !== 'running'
          ? { runningSince: undefined }
          : {}),
      ...extra,
      updatedAt: new Date().toISOString(),
    };
    this.db.upsertSession(next);
    this.emit('session:update', next);
  }

  private setEntryState(entry: ManagedPty, nextState: PtyState, forceTitle = false): void {
    if (entry.state === nextState && !forceTitle) return;
    entry.state = nextState;
    this.broadcastToPtyClients(entry, {
      type: 'status',
      state: entry.state,
      title: entry.title,
      pid: entry.proc ? entry.pid : undefined,
      cwd: entry.cwd,
      alive: Boolean(entry.proc),
    });
    this.syncSessionPtyMeta(entry);
  }

  private handleOutputData(entry: ManagedPty, chunk: string): void {
    if (entry.disposed) return;

    entry.headless.write(chunk);
    this.broadcastToPtyClients(entry, { type: 'data', data: chunk });

    let matchedTitle: string | null = null;
    OSC_TITLE_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = OSC_TITLE_RE.exec(chunk)) !== null) {
      matchedTitle = m[1].trim();
    }

    if (matchedTitle !== null) {
      entry.title = matchedTitle;
      const byTitle = classifyTitleState(matchedTitle);
      if (byTitle === 'permission') {
        entry.pinnedByTitle = true;
        if (entry.idleTimer) {
          clearTimeout(entry.idleTimer);
          entry.idleTimer = undefined;
        }
        this.setEntryState(entry, 'permission', true);
        return;
      }
      if (byTitle === 'working') {
        entry.pinnedByTitle = true;
        if (entry.idleTimer) {
          clearTimeout(entry.idleTimer);
          entry.idleTimer = undefined;
        }
        this.setEntryState(entry, 'working', true);
        return;
      }
      if (byTitle === 'idle') {
        entry.pinnedByTitle = false;
        if (entry.idleTimer) {
          clearTimeout(entry.idleTimer);
          entry.idleTimer = undefined;
        }
        this.setEntryState(entry, 'idle', true);
        return;
      }
    }

    if (hasVisibleTerminalActivity(chunk)) {
      if (entry.state !== 'permission') {
        this.setEntryState(entry, 'working');
      }
      if (!entry.pinnedByTitle) {
        if (entry.idleTimer) clearTimeout(entry.idleTimer);
        entry.idleTimer = setTimeout(() => {
          entry.idleTimer = undefined;
          if (entry.proc && !entry.disposed && !entry.pinnedByTitle && entry.state === 'working') {
            this.setEntryState(entry, 'idle');
          }
        }, 2500);
      }
    }
  }

  async start(
    sessionId: string,
    opts?: { cols?: number; rows?: number }
  ): Promise<{
    alive: boolean;
    state: PtyState;
    pid?: number;
    cwd: string;
    title: string;
  }> {
    const existing = this.entries.get(sessionId);
    if (existing?.proc) {
      return {
        alive: true,
        state: existing.state,
        pid: existing.pid,
        cwd: existing.cwd,
        title: existing.title,
      };
    }

    const session = this.db.getSession(sessionId);
    if (!session) throw new Error('Session not found');
    const project = this.db.getProject(session.projectId);
    if (!project) throw new Error('Project not found');
    const profile = this.db.getAgentProfile(session.profileId);
    if (!profile) throw new Error('Agent profile not found');

    const cwd = await this.resolveSessionCwd(project, session);
    const cols = Math.max(20, Math.min(400, Math.floor(opts?.cols ?? existing?.cols ?? 120)));
    const rows = Math.max(5, Math.min(160, Math.floor(opts?.rows ?? existing?.rows ?? 34)));

    const adapter = getAdapter(profile.adapter);
    if (!adapter.buildInteractiveInvocation) {
      throw new Error(`CLI 适配器 ${profile.adapter} 暂不支持交互式 PTY`);
    }

    const effectiveProfile = {
      ...profile,
      defaultPermissionMode: resolveEffectivePermissionMode(session, profile),
    };
    const launchSpec = await adapter.buildInteractiveInvocation({
      profile: effectiveProfile,
      cwd,
      modelOverride: session.modelOverride,
    });
    const wrapped = wrapCommandForWindows(launchSpec.command, launchSpec.args);

    const clients = existing?.clients ?? new Set<PtyWsClient>();
    if (existing?.idleTimer) clearTimeout(existing.idleTimer);
    if (existing) {
      existing.disposed = true;
      try {
        existing.headless.dispose();
      } catch {
        // ignore dispose error
      }
    }

    const headless = new HeadlessTerminalCtor({
      cols,
      rows,
      scrollback: 2000,
      allowProposedApi: true,
      logLevel: 'off',
    });
    const serializer = new SerializeAddonCtor();
    headless.loadAddon(serializer);

    const entry: ManagedPty = {
      sessionId,
      proc: null,
      headless,
      serializer,
      cols,
      rows,
      state: 'idle',
      pinnedByTitle: false,
      title: profile.name,
      cwd,
      startedAt: new Date().toISOString(),
      clients,
      disposed: false,
    };

    const proc = pty.spawn(wrapped.command, wrapped.args, {
      name: 'xterm-256color',
      cols,
      rows,
      cwd,
      env: {
        ...process.env,
        TERM: 'xterm-256color',
        COLORTERM: 'truecolor',
        PYTHONUTF8: '1',
        LANG: 'C.UTF-8',
        ...launchSpec.env,
      },
    });

    entry.proc = proc;
    entry.pid = proc.pid;
    this.entries.set(sessionId, entry);

    // Respond to startup terminal queries (DA1/CPR) only while no browser terminal is attached
    headless.onData((reply: string) => {
      if (entry.clients.size === 0 && entry.proc && !entry.disposed) {
        try {
          entry.proc.write(reply);
        } catch {
          // ignore write after exit
        }
      }
    });

    proc.onData((data) => {
      this.handleOutputData(entry, data);
    });

    proc.onExit(({ exitCode }) => {
      if (entry.idleTimer) {
        clearTimeout(entry.idleTimer);
        entry.idleTimer = undefined;
      }
      if (this.entries.get(sessionId) !== entry) return;
      entry.proc = null;
      entry.exitCode = exitCode;
      entry.state = 'stopped';
      entry.pinnedByTitle = false;
      const exitNote = `\r\n\x1b[90m[进程已退出 (exitCode=${String(exitCode)})]\x1b[0m\r\n`;
      entry.headless.write(exitNote);
      this.broadcastToPtyClients(entry, { type: 'data', data: exitNote });
      this.broadcastToPtyClients(entry, {
        type: 'exit',
        exitCode,
        state: 'stopped',
        alive: false,
      });
      this.syncSessionPtyMeta(entry, { ptyState: 'stopped', ptyPid: undefined });
    });

    this.broadcastToPtyClients(entry, {
      type: 'status',
      state: entry.state,
      title: entry.title,
      pid: entry.pid,
      cwd: entry.cwd,
      alive: true,
    });
    this.syncSessionPtyMeta(entry);

    return {
      alive: true,
      state: entry.state,
      pid: entry.pid,
      cwd: entry.cwd,
      title: entry.title,
    };
  }

  async stop(sessionId: string): Promise<void> {
    const entry = this.entries.get(sessionId);
    if (!entry) return;
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
    const proc = entry.proc;
    const pid = entry.pid;
    entry.proc = null;
    entry.state = 'stopped';
    entry.pinnedByTitle = false;

    if (proc) {
      try {
        proc.kill();
      } catch {
        // ignore
      }
      if (process.platform === 'win32' && pid) {
        await killProcessTree(pid);
      }
    }

    this.broadcastToPtyClients(entry, {
      type: 'status',
      state: 'stopped',
      alive: false,
      cwd: entry.cwd,
    });
    this.syncSessionPtyMeta(entry, { ptyState: 'stopped', ptyPid: undefined });
  }

  async restart(
    sessionId: string,
    opts?: { cols?: number; rows?: number }
  ): Promise<{
    alive: boolean;
    state: PtyState;
    pid?: number;
    cwd: string;
    title: string;
  }> {
    await this.stop(sessionId);
    return this.start(sessionId, opts);
  }

  write(sessionId: string, data: string): boolean {
    const entry = this.entries.get(sessionId);
    if (!entry?.proc) return false;
    entry.proc.write(data);
    return true;
  }

  resize(sessionId: string, cols: number, rows: number): void {
    const entry = this.entries.get(sessionId);
    if (!entry) return;
    const nextCols = Math.max(20, Math.min(400, Math.floor(cols)));
    const nextRows = Math.max(5, Math.min(160, Math.floor(rows)));
    if (entry.cols === nextCols && entry.rows === nextRows) return;
    entry.cols = nextCols;
    entry.rows = nextRows;
    try {
      entry.headless.resize(nextCols, nextRows);
    } catch {
      // ignore resize error
    }
    if (entry.proc) {
      try {
        entry.proc.resize(nextCols, nextRows);
      } catch {
        // ignore resize error
      }
    }
  }

  attachClient(sessionId: string, client: PtyWsClient): void {
    let entry = this.entries.get(sessionId);
    if (!entry) {
      const headless = new HeadlessTerminalCtor({
        cols: 120,
        rows: 34,
        scrollback: 2000,
        allowProposedApi: true,
        logLevel: 'off',
      });
      const serializer = new SerializeAddonCtor();
      headless.loadAddon(serializer);
      entry = {
        sessionId,
        proc: null,
        headless,
        serializer,
        cols: 120,
        rows: 34,
        state: 'stopped',
        pinnedByTitle: false,
        title: '',
        cwd: '',
        startedAt: new Date().toISOString(),
        clients: new Set(),
        disposed: false,
      };
      this.entries.set(sessionId, entry);
    }

    entry.clients.add(client);
    const snapshot = entry.serializer.serialize();
    try {
      client.send(
        JSON.stringify({
          type: 'snapshot',
          data: snapshot,
          cols: entry.cols,
          rows: entry.rows,
          state: entry.state,
          title: entry.title,
          pid: entry.proc ? entry.pid : undefined,
          cwd: entry.cwd,
          alive: Boolean(entry.proc),
        })
      );
    } catch {
      entry.clients.delete(client);
    }
  }

  detachClient(sessionId: string, client: PtyWsClient): void {
    const entry = this.entries.get(sessionId);
    if (!entry) return;
    entry.clients.delete(client);
  }

  getPlainTranscript(sessionId: string, maxChars = 16_000): string {
    const entry = this.entries.get(sessionId);
    if (!entry) return '';
    const buffer = entry.headless.buffer.active;
    const lines: string[] = [];
    for (let i = 0; i < buffer.length; i++) {
      const line = buffer.getLine(i);
      if (!line) continue;
      lines.push(line.translateToString(true));
    }
    while (lines.length > 0 && !lines[lines.length - 1].trim()) {
      lines.pop();
    }
    const text = lines.join('\n').trim();
    if (!text) return '';
    return text.length > maxChars ? text.slice(-maxChars) : text;
  }

  async injectContextAndPrompt(
    sessionId: string,
    prompt?: string
  ): Promise<{
    alive: boolean;
    briefPath?: string;
    injectedCount: number;
    writtenLine: string;
  }> {
    const session = this.db.getSession(sessionId);
    if (!session) throw new Error('Session not found');

    const { resolvedContexts, injected } =
      await this.sessionEngine.resolveMountedContextsForSession(sessionId);

    let briefPath: string | undefined;
    if (resolvedContexts.length > 0) {
      const budgets = computeContextBudgets(session.maxContextTokens, resolvedContexts.length);
      const sections: string[] = [
        `# 外部挂载上下文简报 (${session.title})`,
        `生成时间: ${new Date().toISOString()}`,
        '',
      ];
      let remainingMounted = budgets.mountedTotalChars;
      for (const { ctx, body } of resolvedContexts) {
        if (remainingMounted <= 0) {
          sections.push(
            `## [${ctx.kind.toUpperCase()}] ${ctx.title}\n...(超出当前会话外挂预算，已跳过)\n`
          );
          continue;
        }
        const limit = Math.min(budgets.perMountedChars, remainingMounted);
        const clipped =
          body.length > limit ? `${body.slice(0, limit)}\n...(已按当前上限截断)` : body;
        remainingMounted -= Math.min(body.length, limit);
        sections.push(`## [${ctx.kind.toUpperCase()}] ${ctx.title}\n\n${clipped}\n`);
      }

      briefPath = path.join(this.db.dataDir, 'sessions', sessionId, 'context-brief.md');
      await fs.mkdir(path.dirname(briefPath), { recursive: true });
      await fs.writeFile(briefPath, sections.join('\n'), 'utf8');
    }

    const status = await this.start(sessionId);
    const trimmedPrompt = (prompt ?? '').trim().replace(/[\r\n]+/g, ' ');
    let writtenLine = '';

    if (briefPath && trimmedPrompt) {
      writtenLine = `请先读取上下文简报文件 ${briefPath} ，然后执行：${trimmedPrompt}`;
    } else if (briefPath) {
      writtenLine = `请先读取上下文简报文件 ${briefPath} 作为参考背景。`;
    } else if (trimmedPrompt) {
      writtenLine = trimmedPrompt;
    }

    if (writtenLine) {
      const entry = this.entries.get(sessionId);
      if (entry?.proc) {
        entry.proc.write(writtenLine);
        setTimeout(() => {
          try {
            entry.proc?.write('\r');
          } catch {
            // ignore
          }
        }, 120);
      }
    }

    return {
      alive: status.alive,
      briefPath,
      injectedCount: injected.length,
      writtenLine,
    };
  }

  async disposeSession(sessionId: string): Promise<void> {
    await this.stop(sessionId);
    const entry = this.entries.get(sessionId);
    if (entry) {
      entry.disposed = true;
      try {
        entry.headless.dispose();
      } catch {
        // ignore
      }
      this.entries.delete(sessionId);
    }
  }

  async disposeAll(): Promise<void> {
    const ids = [...this.entries.keys()];
    for (const id of ids) {
      await this.stop(id);
      const entry = this.entries.get(id);
      if (entry) {
        entry.disposed = true;
        try {
          entry.headless.dispose();
        } catch {
          // ignore
        }
      }
      this.entries.delete(id);
    }
  }
}
