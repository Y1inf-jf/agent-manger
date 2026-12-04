import { EventEmitter } from 'node:events';
import { createWriteStream, existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getAdapter, spawnCliProcess, ZCodeAdapter } from '@agent-manager/adapters';
import {
  computeContextBudgets,
  DEFAULT_SLASH_COMMANDS_BY_ADAPTER,
  formatTokensCompact,
  isCompactSlashCommand,
  resolveEffectivePermissionMode,
  type AgentProfile,
  type ChatReceipt,
  type CliSession,
  type MountedContext,
  type NodeExecution,
  type SessionMessage,
  type SessionToolEvent,
  type SlashCommandOption,
  type TaskNode,
  type UnifiedAgentEvent,
  type WorkspaceProject,
} from '@agent-manager/shared';
import {
  pickBestAllowOption,
  type AcpManager,
  type AcpMcpServerStdio,
} from './acp-manager.js';
import type { BlackboardService } from './blackboard-service.js';
import type { AppDatabase } from './db.js';

const MAX_TOOL_EVENTS = 200;
const MAX_RAW_LOG_BYTES = 2 * 1024 * 1024;

export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.max(1, Math.ceil(text.length / 2.5));
}

function safeStringify(val: unknown, maxLen: number): string {
  if (val === undefined || val === null) return '';
  const text = typeof val === 'string' ? val : JSON.stringify(val);
  return text.length > maxLen ? `${text.slice(0, maxLen)}…` : text;
}

function fmtStepDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '0s';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function extractToolArgHint(params: Record<string, unknown>): string | undefined {
  const preferred =
    params.CommandLine ??
    params.command ??
    params.cmd ??
    params.Path ??
    params.TargetFile ??
    params.filePath ??
    params.SearchPath ??
    params.query ??
    params.task ??
    params.url;
  if (preferred !== undefined && preferred !== null && String(preferred).trim()) {
    return safeStringify(preferred, 400);
  }
  const compact = safeStringify(params, 400);
  return compact && compact !== '{}' ? compact : undefined;
}

function extractErrorDetail(p: Record<string, unknown>): string {
  const candidate =
    p.error ??
    p.message ??
    (typeof p.tool_info === 'object' && p.tool_info !== null
      ? (p.tool_info as Record<string, unknown>).error
      : undefined) ??
    p;
  return safeStringify(candidate, 800);
}

function pushBoundedEvent(events: SessionToolEvent[], item: SessionToolEvent): void {
  events.push(item);
  while (events.length > MAX_TOOL_EVENTS) {
    events.shift();
  }
}

function closeRunningThinking(events: SessionToolEvent[], nowIso: string): boolean {
  let changed = false;
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i];
    if (ev.kind === 'thinking' && ev.status === 'running') {
      ev.status = 'done';
      ev.title = '模型思考完成';
      ev.updatedAt = nowIso;
      changed = true;
    }
  }
  return changed;
}

function classifyToolState(rawState: string): {
  status: 'running' | 'done' | 'error';
  label: string;
} {
  const trimmed = rawState.trim();
  const upper = trimmed.toUpperCase();
  if (/DONE|COMPLETE|SUCCESS|FINISHED/.test(upper)) {
    return { status: 'done', label: '完成' };
  }
  if (/ERROR|FAIL|DENIED|REJECT|CANCEL|ABORT|BLOCK/.test(upper)) {
    return { status: 'error', label: trimmed || '失败' };
  }
  if (/WAIT|APPROV|PERMISSION/.test(upper)) {
    return { status: 'running', label: `等待确认 (${trimmed})` };
  }
  return { status: 'running', label: trimmed || '执行中' };
}

function upsertToolStep(
  events: SessionToolEvent[],
  params: {
    stepId?: string;
    toolName: string;
    status: 'running' | 'done' | 'error';
    label: string;
    rawState?: string;
    detail?: string;
    output?: string;
    timestamp: string;
  }
): void {
  const title = `${params.toolName} (${params.label})`;
  let existing: SessionToolEvent | undefined;
  if (params.stepId) {
    existing = [...events]
      .reverse()
      .find((e) => e.kind === 'tool' && e.id === params.stepId);
  }
  if (!existing) {
    existing = [...events]
      .reverse()
      .find(
        (e) =>
          e.kind === 'tool' &&
          e.status === 'running' &&
          e.title.startsWith(`${params.toolName} (`) &&
          (!params.detail || !e.detail || e.detail === params.detail)
      );
  }

  if (existing) {
    existing.status = params.status;
    existing.title = title;
    if (params.rawState) existing.rawState = params.rawState;
    if (params.detail && (!existing.detail || params.detail.length > existing.detail.length)) {
      existing.detail = params.detail;
    }
    if (params.output) existing.output = params.output;
    existing.updatedAt = params.timestamp;
    return;
  }

  pushBoundedEvent(events, {
    id: params.stepId,
    kind: 'tool',
    status: params.status,
    title,
    ...(params.rawState ? { rawState: params.rawState } : {}),
    ...(params.detail ? { detail: params.detail } : {}),
    ...(params.output ? { output: params.output } : {}),
    createdAt: params.timestamp,
    updatedAt: params.timestamp,
  });
}

/**
 * Applies a normalized agent event onto `events` (mutating in-place) and returns
 * whether a structural step changed (`stepChanged`) that should flush immediately.
 */
function applyEventToToolEvents(
  events: SessionToolEvent[],
  ev: UnifiedAgentEvent
): { stepChanged: boolean; textOnly: boolean } {
  const p = ev.payload;
  const ts = ev.timestamp;

  if (ev.type === 'text_delta') {
    const closedThinking = closeRunningThinking(events, ts);
    const toolUses = Array.isArray(p.toolUses)
      ? (p.toolUses as Array<Record<string, unknown>>)
      : [];
    for (const tu of toolUses) {
      const name = String(tu.name ?? 'tool');
      const id = tu.id !== undefined ? String(tu.id) : undefined;
      const detail = tu.input !== undefined ? safeStringify(tu.input, 400) : undefined;
      upsertToolStep(events, {
        stepId: id,
        toolName: name,
        status: 'running',
        label: '调用中',
        detail,
        timestamp: ts,
      });
    }
    return {
      stepChanged: closedThinking || toolUses.length > 0,
      textOnly: !closedThinking && toolUses.length === 0,
    };
  }

  if (p.stage === 'process_started') {
    const parts = [
      String(p.command ?? ''),
      `模型: ${String(p.model ?? 'CLI 默认')}`,
      p.cwd ? `目录: ${String(p.cwd)}` : '',
    ].filter(Boolean);
    pushBoundedEvent(events, {
      kind: 'lifecycle',
      status: 'info',
      title: '进程已启动',
      detail: parts.join(' · '),
      createdAt: ts,
      updatedAt: ts,
    });
    return { stepChanged: true, textOnly: false };
  }

  if (typeof p.stderr === 'string' && p.stderr.trim()) {
    pushBoundedEvent(events, {
      kind: 'stderr',
      status: 'info',
      title: 'STDERR',
      detail: p.stderr.trim().slice(0, 600),
      createdAt: ts,
      updatedAt: ts,
    });
    return { stepChanged: true, textOnly: false };
  }

  if (ev.type === 'error') {
    pushBoundedEvent(events, {
      kind: 'error',
      status: 'error',
      title: 'CLI 报错',
      detail: extractErrorDetail(p),
      createdAt: ts,
      updatedAt: ts,
    });
    return { stepChanged: true, textOnly: false };
  }

  if (
    p.step_type === 'thinking' ||
    typeof p.thinking === 'string' ||
    typeof p.thinking_delta === 'string' ||
    typeof p.thought === 'string'
  ) {
    const chunk = String(p.thinking_delta ?? p.thinking ?? p.thought ?? '');
    const last = events[events.length - 1];
    if (last && last.kind === 'thinking' && last.status === 'running') {
      if (chunk) {
        const nextOut = `${last.output ?? ''}${chunk}`;
        last.output = nextOut.length > 2000 ? nextOut.slice(-2000) : nextOut;
      }
      last.updatedAt = ts;
      return { stepChanged: false, textOnly: true };
    }
    pushBoundedEvent(events, {
      kind: 'thinking',
      status: 'running',
      title: '模型思考中',
      ...(chunk ? { output: chunk.slice(0, 2000) } : {}),
      createdAt: ts,
      updatedAt: ts,
    });
    return { stepChanged: true, textOnly: false };
  }

  if (p.step_type === 'tool') {
    closeRunningThinking(events, ts);
    const toolName = String(p.tool_name ?? 'tool');
    const rawState = String(p.state ?? '');
    const classified = classifyToolState(rawState);
    const info = (p.tool_info ?? {}) as Record<string, unknown>;
    const params = (info.parameters ?? {}) as Record<string, unknown>;
    const detail = extractToolArgHint(params);
    const outRaw =
      info.output ?? info.result ?? info.stdout ?? info.stderr ?? info.error ?? p.output ?? p.result ?? p.error;
    const output = outRaw !== undefined ? safeStringify(outRaw, 1600) : undefined;
    const stepIdRaw = p.step_id ?? p.call_id ?? p.step_index;
    const stepId = stepIdRaw !== undefined ? `step_${String(stepIdRaw)}` : undefined;

    upsertToolStep(events, {
      stepId,
      toolName,
      status: classified.status,
      label: classified.label,
      rawState: rawState || undefined,
      detail,
      output,
      timestamp: ts,
    });
    return { stepChanged: true, textOnly: false };
  }

  if (ev.type === 'tool_call') {
    closeRunningThinking(events, ts);
    const list =
      Array.isArray(p.toolUses) && p.toolUses.length > 0
        ? (p.toolUses as Array<Record<string, unknown>>).map((tu) => ({
            id: tu.id !== undefined ? String(tu.id) : undefined,
            name: String(tu.name ?? 'tool'),
            input: tu.input,
            state: p.state,
            output: p.output,
            error: p.error,
          }))
        : [
            {
              id: p.id !== undefined ? String(p.id) : p.callId !== undefined ? String(p.callId) : undefined,
              name: String(p.name ?? p.tool ?? 'tool'),
              input: p.input,
              state: p.state,
              output: p.output,
              error: p.error,
            },
          ];

    for (const item of list) {
      const rawState = typeof item.state === 'string' ? item.state : '';
      let status: 'running' | 'done' | 'error' = 'running';
      let label = '调用中';
      if (item.error !== undefined || /error|fail/i.test(rawState)) {
        status = 'error';
        label = rawState || '失败';
      } else if (item.output !== undefined || /completed|done|success/i.test(rawState)) {
        status = 'done';
        label = '完成';
      } else if (rawState) {
        const c = classifyToolState(rawState);
        status = c.status;
        label = c.label;
      }
      const detail = item.input !== undefined ? safeStringify(item.input, 400) : undefined;
      const outRaw = item.error ?? item.output;
      const output = outRaw !== undefined ? safeStringify(outRaw, 1600) : undefined;
      upsertToolStep(events, {
        stepId: item.id,
        toolName: item.name,
        status,
        label,
        rawState: rawState || undefined,
        detail,
        output,
        timestamp: ts,
      });
    }
    return { stepChanged: true, textOnly: false };
  }

  if (ev.type === 'tool_result') {
    closeRunningThinking(events, ts);
    const callIdRaw = p.tool_use_id ?? p.callId ?? p.id;
    const callId = callIdRaw !== undefined ? String(callIdRaw) : undefined;
    const isErr = Boolean(p.is_error || p.error);
    const out = safeStringify(p.error ?? p.output ?? p.content, 1600);

    let matched = callId
      ? [...events].reverse().find((e) => e.kind === 'tool' && e.id === callId)
      : undefined;
    if (!matched) {
      matched = [...events].reverse().find((e) => e.kind === 'tool' && e.status === 'running');
    }
    if (matched) {
      const baseName = matched.title.replace(/\s*\([^)]*\)\s*$/, '');
      matched.status = isErr ? 'error' : 'done';
      matched.title = `${baseName} (${isErr ? '失败' : '完成'})`;
      if (out) matched.output = out;
      matched.updatedAt = ts;
      return { stepChanged: true, textOnly: false };
    }

    pushBoundedEvent(events, {
      id: callId,
      kind: 'result',
      status: isErr ? 'error' : 'done',
      title: isErr ? '工具执行失败' : '工具返回结果',
      ...(out ? { output: out } : {}),
      createdAt: ts,
      updatedAt: ts,
    });
    return { stepChanged: true, textOnly: false };
  }

  if (ev.type === 'status') {
    const stepType = p.step_type ?? p.subtype ?? p.type;
    const msgText = p.message ?? p.status ?? p.state ?? p.detail;
    if (stepType || msgText) {
      const rawState = typeof p.state === 'string' ? p.state : typeof p.status === 'string' ? p.status : undefined;
      const isErr = /error|fail|denied|reject/i.test(String(rawState ?? ''));
      const title = String(stepType || '状态更新');
      const detail = msgText !== undefined ? safeStringify(msgText, 400) : safeStringify(p, 400);
      pushBoundedEvent(events, {
        kind: 'status',
        status: isErr ? 'error' : 'info',
        title,
        ...(detail && detail !== title ? { detail } : {}),
        ...(rawState ? { rawState } : {}),
        createdAt: ts,
        updatedAt: ts,
      });
      return { stepChanged: true, textOnly: false };
    }
  }

  return { stepChanged: false, textOnly: false };
}

function deriveActiveStepLabel(events: SessionToolEvent[], hasOutputText: boolean): string {
  const running = [...events].reverse().find((e) => e.status === 'running');
  if (running) {
    return running.detail ? `${running.title} · ${running.detail.slice(0, 60)}` : running.title;
  }
  const latest = events[events.length - 1];
  if (latest) {
    return latest.detail ? `${latest.title} · ${latest.detail.slice(0, 60)}` : latest.title;
  }
  return hasOutputText ? '正在输出回复...' : '正在执行本机 CLI...';
}

function resolveBlackboardBridgeLaunch(): { command: string; args: string[] } {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const sameDirJs = path.resolve(currentDir, 'blackboard-mcp-bridge.js');
  if (existsSync(sameDirJs)) {
    return { command: process.execPath, args: [sameDirJs] };
  }
  const distJs = path.resolve(currentDir, '..', 'dist', 'blackboard-mcp-bridge.js');
  if (existsSync(distJs)) {
    return { command: process.execPath, args: [distJs] };
  }
  const devTs = path.resolve(currentDir, 'blackboard-mcp-bridge.ts');
  return { command: process.execPath, args: ['--import', 'tsx', devTs] };
}

async function readBoundedUtf8File(filePath: string, maxChars: number): Promise<string> {
  const st = await fs.stat(filePath);
  if (!st.isFile()) {
    throw new Error('目标路径不是可读文件');
  }
  const maxBytes = Math.min(st.size, Math.max(4096, maxChars * 4));
  if (maxBytes === 0) return '';
  const handle = await fs.open(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(maxBytes);
    const { bytesRead } = await handle.read(buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead).toString('utf8').slice(0, maxChars);
  } finally {
    await handle.close();
  }
}

export interface SendMessageOptions {
  briefPath?: string;
  skipMountedContexts?: boolean;
  managedReceipt?: ChatReceipt;
  timeoutMs?: number;
}

export class SessionEngine extends EventEmitter {
  readonly db: AppDatabase;
  private activeCancelers = new Map<string, () => Promise<void>>();
  private activeTurnPromises = new Set<Promise<void>>();
  private inFlightSessions = new Set<string>();
  private stoppedSessions = new Set<string>();
  private turnCompletionWaiters = new Map<string, Array<(msg: SessionMessage) => void>>();
  private ptyTranscriptProvider?: (sessionId: string) => string;
  private acpManager?: AcpManager;
  private blackboardService?: BlackboardService;
  private getDaemonBaseUrl?: () => string;
  private getBlackboardIpcPath?: () => string | undefined;

  constructor(db: AppDatabase) {
    super();
    this.db = db;
  }

  setPtyTranscriptProvider(fn: (sessionId: string) => string): void {
    this.ptyTranscriptProvider = fn;
  }

  setAcpManager(mgr: AcpManager): void {
    this.acpManager = mgr;
    mgr.setCommandsUpdateHandler((sessionId, commands) => {
      this.updateSessionAvailableCommands(sessionId, commands);
    });
  }

  updateSessionAvailableCommands(sessionId: string, commands: SlashCommandOption[]): void {
    if (commands.length === 0) return;
    const sess = this.db.getSession(sessionId);
    if (!sess) return;
    if (JSON.stringify(sess.availableCommands ?? []) === JSON.stringify(commands)) return;
    sess.availableCommands = commands;
    sess.updatedAt = new Date().toISOString();
    this.db.upsertSession(sess);
    this.emit('session:update', sess);
  }

  setBlackboardService(
    svc: BlackboardService,
    getBaseUrl: () => string,
    getIpcPath?: () => string | undefined
  ): void {
    this.blackboardService = svc;
    this.getDaemonBaseUrl = getBaseUrl;
    this.getBlackboardIpcPath = getIpcPath;
  }

  setSessionAutoApprove(sessionId: string, enabled: boolean): void {
    this.acpManager?.setAutoApprove(sessionId, enabled);
  }

  async resolvePermission(
    sessionId: string,
    reqId: string,
    optionId: string | null,
    opts?: { approveAllForSession?: boolean }
  ): Promise<CliSession | null> {
    const session = this.db.getSession(sessionId);
    if (!session) return null;
    if (!this.acpManager) {
      throw new Error('ACP 管理器未初始化');
    }

    const approveAll = Boolean(opts?.approveAllForSession);
    const options = session.pendingPermission?.options ?? [];
    const effectiveOptionId = approveAll
      ? pickBestAllowOption(options).optionId
      : optionId;

    const handled = this.acpManager.resolvePermission(sessionId, reqId, effectiveOptionId);
    if (!handled) {
      throw new Error('审批请求已过期或不存在');
    }

    if (approveAll) {
      session.permissionMode = 'auto-approve';
      this.acpManager.setAutoApprove(sessionId, true);
    }

    const chosenLabel =
      effectiveOptionId === null
        ? '已取消'
        : (options.find((o) => o.optionId === effectiveOptionId)?.name ?? effectiveOptionId);
    const pendingTitle = session.pendingPermission?.title ?? '权限请求';
    const messageId = session.pendingPermission?.messageId;

    session.pendingPermission = undefined;
    session.activeStep = approveAll
      ? `已开启本会话全自动并放行: ${chosenLabel}`
      : `${pendingTitle} · 用户选择: ${chosenLabel}`;
    session.updatedAt = new Date().toISOString();
    this.db.upsertSession(session);
    this.emit('session:update', session);

    if (messageId) {
      const msg = this.db.listSessionMessages(sessionId).find((m) => m.id === messageId);
      if (msg) {
        pushBoundedEvent(msg.toolEvents, {
          kind: 'status',
          status: effectiveOptionId ? 'done' : 'info',
          title: approveAll
            ? `已开启本会话全自动 · 放行 (${chosenLabel})`
            : `权限决策: ${chosenLabel}`,
          detail: pendingTitle,
          createdAt: session.updatedAt,
          updatedAt: session.updatedAt,
        });
        this.db.upsertSessionMessage(msg);
        this.emit('session:message', msg);
      }
    }

    return session;
  }

  async resolveMountedContextsForSession(sessionId: string): Promise<{
    resolvedContexts: Array<{ ctx: MountedContext; body: string }>;
    injected: ChatReceipt['injected'];
    injectedSourceIds: Set<string>;
  }> {
    const session = this.db.getSession(sessionId);
    if (!session) throw new Error('Session not found');
    const project = this.db.getProject(session.projectId);
    if (!project) throw new Error('Project not found');

    const resolvedContexts: Array<{ ctx: MountedContext; body: string }> = [];
    const injected: ChatReceipt['injected'] = [];
    const injectedSourceIds = new Set<string>();

    for (const ctx of session.mountedContexts) {
      if (!ctx.enabled) continue;
      let body = ctx.content ?? '';
      if (ctx.kind === 'cli' && ctx.sourceSessionId) {
        injectedSourceIds.add(ctx.sourceSessionId);
        if (ctx.syncMode === 'latest') {
          const latest = this.getLatestAssistantContent(ctx.sourceSessionId);
          if (latest) {
            body = latest;
            ctx.content = latest;
          }
        }
      } else if (ctx.kind === 'file' && ctx.filePath) {
        const resolvedPath = path.isAbsolute(ctx.filePath)
          ? ctx.filePath
          : path.resolve(project.repoRoot, ctx.filePath);
        try {
          const { fileReadChars } = computeContextBudgets(session.maxContextTokens);
          body = await readBoundedUtf8File(resolvedPath, fileReadChars);
          ctx.content = body;
        } catch {
          // Keep cached content if file temporarily unavailable
        }
      }

      if (body.trim()) {
        ctx.estimatedTokens = estimateTokens(body);
        resolvedContexts.push({ ctx, body });
        injected.push({
          id: ctx.id,
          title: ctx.title,
          tokens: ctx.estimatedTokens,
        });
      }
    }

    return { resolvedContexts, injected, injectedSourceIds };
  }

  async mountContext(
    sessionId: string,
    input: {
      kind: 'cli' | 'text' | 'file';
      sourceSessionId?: string;
      filePath?: string;
      title?: string;
      syncMode?: 'latest' | 'snapshot';
      content?: string;
    }
  ): Promise<CliSession> {
    const session = this.db.getSession(sessionId);
    if (!session) throw new Error('Session not found');
    const project = this.db.getProject(session.projectId);
    if (!project) throw new Error('Project not found');

    if (input.kind === 'cli') {
      if (!input.sourceSessionId || input.sourceSessionId === sessionId) {
        throw new Error('无效的源 CLI 会话');
      }
      const existing = session.mountedContexts.find(
        (c) => c.kind === 'cli' && c.sourceSessionId === input.sourceSessionId
      );
      const srcSession = this.db.getSession(input.sourceSessionId);
      if (!srcSession) throw new Error('源 CLI 会话不存在');

      const latestReply = this.getLatestAssistantContent(srcSession.id);
      const snapshotText = input.content ?? latestReply;
      const tokens = estimateTokens(snapshotText);

      if (existing) {
        existing.enabled = true;
        existing.syncMode = input.syncMode ?? existing.syncMode;
        existing.content = snapshotText;
        existing.estimatedTokens = tokens;
        existing.title = input.title?.trim() || srcSession.title;
      } else {
        const ctx: MountedContext = {
          id: `ctx_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
          kind: 'cli',
          sourceSessionId: srcSession.id,
          title: input.title?.trim() || srcSession.title,
          syncMode: input.syncMode ?? 'latest',
          content: snapshotText,
          enabled: true,
          estimatedTokens: tokens,
          createdAt: new Date().toISOString(),
        };
        session.mountedContexts.push(ctx);
      }
    } else if (input.kind === 'file') {
      const rawPath = (input.filePath ?? '').trim();
      if (!rawPath) throw new Error('文件路径不能为空');
      const repoResolved = path.resolve(project.repoRoot);
      const resolvedPath = path.isAbsolute(rawPath)
        ? path.resolve(rawPath)
        : path.resolve(repoResolved, rawPath);
      if (!path.isAbsolute(rawPath)) {
        const rel = path.relative(repoResolved, resolvedPath);
        if (rel.startsWith('..') || path.isAbsolute(rel)) {
          throw new Error('相对文件路径不能越出当前项目根目录');
        }
      }
      const { fileReadChars } = computeContextBudgets(session.maxContextTokens);
      const fileContent = await readBoundedUtf8File(resolvedPath, fileReadChars);
      const ctx: MountedContext = {
        id: `ctx_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
        kind: 'file',
        filePath: rawPath,
        title: input.title?.trim() || path.basename(rawPath),
        syncMode: 'latest',
        content: fileContent,
        enabled: true,
        estimatedTokens: estimateTokens(fileContent),
        createdAt: new Date().toISOString(),
      };
      session.mountedContexts.push(ctx);
    } else {
      const content = (input.content ?? '').trim();
      if (!content) throw new Error('外部上下文文本不能为空');
      const ctx: MountedContext = {
        id: `ctx_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
        kind: 'text',
        title: input.title?.trim() || '外部参考文本',
        syncMode: 'snapshot',
        content,
        enabled: true,
        estimatedTokens: estimateTokens(content),
        createdAt: new Date().toISOString(),
      };
      session.mountedContexts.push(ctx);
    }

    session.updatedAt = new Date().toISOString();
    this.db.upsertSession(session);
    this.emit('session:update', session);
    return session;
  }

  async sendMessage(
    sessionId: string,
    rawContent: string,
    options?: SendMessageOptions
  ): Promise<{
    userMessage: SessionMessage;
    assistantMessage: SessionMessage;
    session: CliSession;
  }> {
    const content = rawContent.trim();
    if (!content) throw new Error('消息内容不能为空');

    if (this.inFlightSessions.has(sessionId)) {
      throw new Error('当前 CLI 正在执行上一条任务，请等待完成或先中止');
    }
    this.inFlightSessions.add(sessionId);

    try {
      const session = this.db.getSession(sessionId);
      if (!session) throw new Error('Session not found');
      if (session.status === 'running') {
        throw new Error('当前 CLI 正在执行上一条任务，请等待完成或先中止');
      }

      const project = this.db.getProject(session.projectId);
      if (!project) throw new Error('Project not found');
      const profile = this.db.getAgentProfile(session.profileId);
      if (!profile) throw new Error('Agent profile not found');

      const now = new Date().toISOString();
      const userMessage: SessionMessage = {
        id: `msg_${Date.now().toString(36)}_u_${Math.random().toString(36).slice(2, 5)}`,
        sessionId,
        role: 'user',
        content,
        status: 'completed',
        toolEvents: [],
        createdAt: now,
        finishedAt: now,
      };

      let resolvedContexts: Array<{ ctx: MountedContext; body: string }> = [];
      let receipt: ChatReceipt;
      let turnMountedTokens = 0;
      const isCompactTurn = isCompactSlashCommand(content);

      if (options?.skipMountedContexts || isCompactTurn) {
        receipt = options?.managedReceipt ?? { injected: [], isolated: [] };
        turnMountedTokens = receipt.injected.reduce((sum, item) => sum + item.tokens, 0);
      } else {
        // Resolve mounted contexts & compute transparent receipt
        const resolved = await this.resolveMountedContextsForSession(sessionId);
        resolvedContexts = resolved.resolvedContexts;

        const siblings = this.db.listSessions(project.id).filter((s) => s.id !== sessionId);
        const isolated = siblings
          .filter((s) => !resolved.injectedSourceIds.has(s.id))
          .map((s) => s.title);

        receipt = { injected: resolved.injected, isolated };
        turnMountedTokens = resolved.injected.reduce((sum, item) => sum + item.tokens, 0);
      }
      const modelUsed = session.modelOverride?.trim() || profile.defaultModel?.trim();

      const assistantMessage: SessionMessage = {
        id: `msg_${Date.now().toString(36)}_a_${Math.random().toString(36).slice(2, 5)}`,
        sessionId,
        role: 'assistant',
        content: '',
        status: 'streaming',
        modelUsed,
        receipt,
        toolEvents: [],
        createdAt: new Date(Date.now() + 1).toISOString(),
      };

      const historyBefore = this.db.listSessionMessages(sessionId);

      this.db.upsertSessionMessage(userMessage);
      this.db.upsertSessionMessage(assistantMessage);

      session.status = 'running';
      session.runningSince = assistantMessage.createdAt;
      session.activeStep = '正在启动本机 CLI...';
      session.selfTokens = this.computeSessionSelfTokens(sessionId, session.lastCompactedAt);
      session.updatedAt = new Date().toISOString();
      this.db.upsertSession(session);

      this.emit('session:message', userMessage);
      this.emit('session:message', assistantMessage);
      this.emit('session:update', session);

      const turnPromise = this.runTurn({
        project,
        session,
        profile,
        userMessage,
        assistantMessage,
        historyBefore,
        resolvedContexts,
        turnMountedTokens,
        briefPath: options?.briefPath,
        timeoutMs: options?.timeoutMs,
      }).finally(() => {
        this.activeTurnPromises.delete(turnPromise);
      });
      this.activeTurnPromises.add(turnPromise);

      return { userMessage, assistantMessage, session };
    } catch (err) {
      this.inFlightSessions.delete(sessionId);
      throw err;
    }
  }

  async stopSession(sessionId: string): Promise<CliSession | null> {
    const session = this.db.getSession(sessionId);
    if (!session) return null;

    this.stoppedSessions.add(sessionId);
    const cancel = this.activeCancelers.get(sessionId);
    if (cancel) {
      await cancel();
    }

    const nowIso = new Date().toISOString();
    const msgs = this.db.listSessionMessages(sessionId);
    const streaming = [...msgs].reverse().find((m) => m.status === 'streaming');
    if (streaming) {
      closeRunningThinking(streaming.toolEvents, nowIso);
      for (const ev of streaming.toolEvents) {
        if (ev.kind === 'tool' && ev.status === 'running') {
          ev.status = 'info';
          ev.title = `${ev.title.replace(/\s*\([^)]*\)\s*$/, '')} (已中止)`;
          ev.updatedAt = nowIso;
        }
      }
      pushBoundedEvent(streaming.toolEvents, {
        kind: 'lifecycle',
        status: 'info',
        title: '已手动中止执行',
        detail: `耗时 ${fmtStepDuration(Date.now() - Date.parse(streaming.createdAt))}`,
        createdAt: nowIso,
        updatedAt: nowIso,
      });
      streaming.status = 'stopped';
      streaming.errorMessage = '已手动中止本轮执行';
      streaming.finishedAt = nowIso;
      this.db.upsertSessionMessage(streaming);
      this.emit('session:message', streaming);
    }

    session.status = 'idle';
    session.activeStep = undefined;
    session.runningSince = undefined;
    session.pendingPermission = undefined;
    session.updatedAt = nowIso;
    this.db.upsertSession(session);
    this.emit('session:update', session);
    return session;
  }

  async disposeAll(): Promise<void> {
    for (const sid of this.activeCancelers.keys()) {
      this.stoppedSessions.add(sid);
    }
    await Promise.allSettled([...this.activeCancelers.values()].map((fn) => fn()));
    if (this.activeTurnPromises.size > 0) {
      await Promise.race([
        Promise.allSettled([...this.activeTurnPromises]),
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 5000);
          t.unref();
        }),
      ]);
    }
  }

  waitForMessageCompletion(messageId: string): Promise<SessionMessage> {
    const existing = this.db.getSessionMessage(messageId);
    if (
      existing &&
      (existing.status === 'completed' ||
        existing.status === 'failed' ||
        existing.status === 'stopped')
    ) {
      return Promise.resolve(existing);
    }
    return new Promise<SessionMessage>((resolve) => {
      const list = this.turnCompletionWaiters.get(messageId) ?? [];
      list.push(resolve);
      this.turnCompletionWaiters.set(messageId, list);
    });
  }

  getLatestAssistantText(sessionId: string): string {
    return this.getLatestAssistantContent(sessionId);
  }

  private getLatestAssistantContent(sessionId: string): string {
    const msgs = this.db.listSessionMessages(sessionId);
    const latest = [...msgs]
      .reverse()
      .find((m) => m.role === 'assistant' && m.status === 'completed' && m.content.trim());
    if (latest?.content.trim()) {
      return latest.content.trim();
    }
    const ptyText = this.ptyTranscriptProvider?.(sessionId)?.trim();
    return ptyText ?? '';
  }

  private computeSessionSelfTokens(sessionId: string, afterIso?: string): number {
    const msgs = this.db.listSessionMessages(sessionId);
    let total = 0;
    for (const m of msgs) {
      if (afterIso && m.createdAt <= afterIso) continue;
      if (m.role === 'assistant' && typeof m.outputTokens === 'number' && m.outputTokens > 0) {
        total += m.outputTokens;
      } else {
        total += estimateTokens(m.content);
      }
    }
    return total;
  }

  private buildMountedSection(
    session: CliSession,
    resolvedContexts: Array<{ ctx: MountedContext; body: string }>
  ): string {
    if (resolvedContexts.length === 0) return '';
    const budgets = computeContextBudgets(session.maxContextTokens, resolvedContexts.length);
    const sections: string[] = ['### 以下为人工明确挂载给本会话的外部参考上下文'];
    let remainingMounted = budgets.mountedTotalChars;
    for (const { ctx, body } of resolvedContexts) {
      if (remainingMounted <= 0) {
        sections.push(
          `#### [${ctx.kind.toUpperCase()}] ${ctx.title}\n...(超出当前会话外挂预算，已跳过)`
        );
        continue;
      }
      const limit = Math.min(budgets.perMountedChars, remainingMounted);
      const clipped =
        body.length > limit ? `${body.slice(0, limit)}\n...(已按当前上限截断)` : body;
      remainingMounted -= Math.min(body.length, limit);
      sections.push(`#### [${ctx.kind.toUpperCase()}] ${ctx.title}\n${clipped}`);
    }
    return sections.join('\n\n');
  }

  private buildHistorySection(
    project: WorkspaceProject,
    session: CliSession,
    historyBefore: SessionMessage[]
  ): string {
    const budgets = computeContextBudgets(session.maxContextTokens, 1);
    const afterCompact = session.lastCompactedAt
      ? historyBefore.filter((m) => m.createdAt > session.lastCompactedAt!)
      : historyBefore;
    const recentCompleted = afterCompact
      .filter((m) => m.status === 'completed' && m.content.trim())
      .slice(-budgets.historyMaxMessages);
    if (recentCompleted.length === 0) return '';

    let budget = budgets.historyMaxChars;
    const turns: string[] = [];
    for (let i = recentCompleted.length - 1; i >= 0; i--) {
      const m = recentCompleted[i];
      const line = `${m.role === 'user' ? '用户' : session.title}: ${m.content.trim()}`;
      if (budget - line.length < 0 && turns.length > 0) break;
      budget -= line.length;
      turns.unshift(line);
    }
    return `### 本会话历史对话（项目：${project.name}）\n${turns.join('\n\n')}`;
  }

  private buildTurnPrompt(params: {
    project: WorkspaceProject;
    session: CliSession;
    historyBefore: SessionMessage[];
    resolvedContexts: Array<{ ctx: MountedContext; body: string }>;
    extraBlocks?: string[];
    userPrompt: string;
  }): string {
    const { project, session, historyBefore, resolvedContexts, extraBlocks, userPrompt } = params;
    const trimmedPrompt = userPrompt.trim();
    const isSlashCommand = trimmedPrompt.startsWith('/');
    const contextSections = [
      ...(extraBlocks ?? []).filter((s) => Boolean(s && s.trim())),
      this.buildMountedSection(session, resolvedContexts),
      this.buildHistorySection(project, session, historyBefore),
    ].filter((s) => Boolean(s && s.trim()));
    if (isSlashCommand) {
      return [trimmedPrompt, ...contextSections].join('\n\n');
    }
    return [...contextSections, `### 当前指令\n${userPrompt}`].join('\n\n');
  }

  private async prepareSessionWorkspace(
    project: WorkspaceProject,
    session: CliSession
  ): Promise<string> {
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

  private async runTurn(params: {
    project: WorkspaceProject;
    session: CliSession;
    profile: AgentProfile;
    userMessage: SessionMessage;
    assistantMessage: SessionMessage;
    historyBefore: SessionMessage[];
    resolvedContexts: Array<{ ctx: MountedContext; body: string }>;
    turnMountedTokens: number;
    briefPath?: string;
    timeoutMs?: number;
  }): Promise<void> {
    const {
      project,
      session,
      profile,
      userMessage,
      assistantMessage,
      historyBefore,
      resolvedContexts,
      turnMountedTokens,
      briefPath,
      timeoutMs: customTimeoutMs,
    } = params;

    const sessionId = session.id;
    this.stoppedSessions.delete(sessionId);
    const isCompactTurn = isCompactSlashCommand(userMessage.content);
    const isSlashCommand = userMessage.content.trim().startsWith('/');
    const previousReportedTokens =
      typeof session.lastReportedInputTokens === 'number' && session.lastReportedInputTokens > 0
        ? session.lastReportedInputTokens
        : undefined;

    const workDir = await this.prepareSessionWorkspace(project, session);
    const bbMode = session.blackboardMode ?? 'off';
    const bbAccess = session.blackboardAccess ?? 'propose';
    const bbEnabled = Boolean(
      !isCompactTurn && this.blackboardService && bbMode !== 'off' && bbAccess !== 'none'
    );
    const bbBlock =
      bbEnabled && this.blackboardService
        ? this.blackboardService.buildPromptBlock(project, session)
        : null;

    const prompt = this.buildTurnPrompt({
      project,
      session,
      historyBefore,
      resolvedContexts,
      extraBlocks: bbBlock ? [bbBlock.text] : undefined,
      userPrompt: userMessage.content,
    });

    let tempMcpConfigPath: string | undefined;
    let acpMcpServers: AcpMcpServerStdio[] | undefined;
    if (bbEnabled && this.blackboardService) {
      this.blackboardService.beginTurn(sessionId, assistantMessage.id);
      const bridgeLaunch = resolveBlackboardBridgeLaunch();
      const bbToken = this.blackboardService.issueSessionToken(project.id, sessionId);
      const bbUrl = this.getDaemonBaseUrl?.() ?? 'http://127.0.0.1:4310';
      const bbPipe = this.getBlackboardIpcPath?.();
      acpMcpServers = [
        {
          name: 'agent-manager-blackboard',
          command: bridgeLaunch.command,
          args: bridgeLaunch.args,
          env: [
            { name: 'AM_BB_URL', value: bbUrl },
            { name: 'AM_BB_TOKEN', value: bbToken },
            ...(bbPipe ? [{ name: 'AM_BB_PIPE', value: bbPipe }] : []),
          ],
        },
      ];
      if (profile.adapter === 'claude-code') {
        const cfgDir = path.join(this.db.dataDir, 'sessions', sessionId);
        await fs.mkdir(cfgDir, { recursive: true });
        tempMcpConfigPath = path.join(cfgDir, `mcp-bb-${assistantMessage.id}.json`);
        await fs.writeFile(
          tempMcpConfigPath,
          JSON.stringify(
            {
              mcpServers: {
                'agent-manager-blackboard': {
                  command: bridgeLaunch.command,
                  args: bridgeLaunch.args,
                  env: {
                    AM_BB_URL: bbUrl,
                    AM_BB_TOKEN: bbToken,
                    ...(bbPipe ? { AM_BB_PIPE: bbPipe } : {}),
                  },
                },
              },
            },
            null,
            2
          ),
          'utf8'
        );
      }
    }

    const sessionLogsDir = path.join(this.db.dataDir, 'sessions', session.id, 'logs');
    const sessionRuntimeDir = path.join(this.db.dataDir, 'sessions', session.id, 'runtime');

    const nodeShim: TaskNode = {
      id: session.id,
      kind: 'agent',
      title: session.title,
      taskType: 'chat',
      promptTemplate: prompt,
      assignedProfileId: profile.id,
      modelOverride: session.modelOverride,
      workspaceMode: session.workspaceMode,
      position: session.position,
    };

    const execShim: NodeExecution = {
      id: assistantMessage.id,
      runId: session.id,
      nodeId: session.id,
      round: 1,
      profileId: profile.id,
      modelUsed: assistantMessage.modelUsed,
      status: 'running',
      workspacePath: workDir,
      injectedSources: (assistantMessage.receipt?.injected ?? []).map((x) => ({
        nodeId: x.id,
        nodeTitle: x.title,
        reason: '人工挂载上下文',
      })),
      blockedSources: (assistantMessage.receipt?.isolated ?? []).map((title) => ({
        nodeId: title,
        nodeTitle: title,
        reason: '默认上下文隔离',
      })),
      usage: {},
      logPath: path.join(sessionLogsDir, `${assistantMessage.id}.log`),
      startedAt: assistantMessage.createdAt,
    };

    const adapter = getAdapter(profile.adapter);
    const effectivePermissionMode = resolveEffectivePermissionMode(session, profile);
    const effectiveProfile: AgentProfile = {
      ...profile,
      defaultPermissionMode: effectivePermissionMode,
    };
    let outputText = '';
    let sawStreamTextDelta = false;
    let errorMessage: string | undefined;
    let completedError: string | undefined;
    let completedStopReason: string | undefined;
    let capturedConversationId: string | undefined;
    let usedProtocolMode: 'acp' | 'stream' = 'stream';
    let exitCode: number | null | undefined = undefined;
    let timedOut = false;
    let costUsd = 0;
    let inputTokens: number | undefined;
    let outputTokens: number | undefined;
    let cachedReadTokens: number | undefined;
    let reportedContextUsed: number | undefined;
    let reportedContextSize: number | undefined;
    const stderrLines: string[] = [];
    const startMs = Date.now();
    let lastFlushAt = 0;
    let flushTimer: NodeJS.Timeout | undefined;
    let turnFinished = false;
    let lastActiveStepSent = session.activeStep;
    let lastSyncedWindowUsed: number | undefined;
    let lastSyncedContextSize: number | undefined;

    let logStream: ReturnType<typeof createWriteStream> | undefined;
    let logBytesWritten = 0;
    let logTruncatedNoted = false;
    const writeRawLog = (prefix: string, text: string) => {
      if (!logStream || logBytesWritten >= MAX_RAW_LOG_BYTES) {
        if (logStream && !logTruncatedNoted) {
          logTruncatedNoted = true;
          logStream.write('[META] 日志已超过 2MB 上限，后续输出已截断\n');
        }
        return;
      }
      const lineOut = `[${prefix}] ${text}\n`;
      logBytesWritten += Buffer.byteLength(lineOut, 'utf8');
      logStream.write(lineOut);
    };

    const flushNow = () => {
      if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = undefined;
      }
      if (turnFinished) return;
      assistantMessage.content = outputText;
      assistantMessage.inputTokens = inputTokens;
      assistantMessage.outputTokens = outputTokens;
      assistantMessage.contextUsedTokens = reportedContextUsed;
      assistantMessage.cachedReadTokens = cachedReadTokens;
      assistantMessage.costUsd = costUsd;
      assistantMessage.durationMs = Date.now() - startMs;
      this.db.upsertSessionMessage(assistantMessage);
      this.emit('session:message', assistantMessage);

      const nextActiveStep = deriveActiveStepLabel(
        assistantMessage.toolEvents,
        outputText.length > 0
      );
      const nextWindowUsed =
        typeof reportedContextUsed === 'number' && reportedContextUsed > 0
          ? Math.round(reportedContextUsed)
          : undefined;
      const nextContextSize =
        typeof reportedContextSize === 'number' && reportedContextSize > 0
          ? Math.round(reportedContextSize)
          : undefined;
      const stepChanged = nextActiveStep !== lastActiveStepSent;
      const windowChanged =
        !isCompactTurn && nextWindowUsed !== undefined && nextWindowUsed !== lastSyncedWindowUsed;
      const sizeChanged =
        nextContextSize !== undefined && nextContextSize !== lastSyncedContextSize;

      if (stepChanged || windowChanged || sizeChanged) {
        if (stepChanged) lastActiveStepSent = nextActiveStep;
        if (windowChanged) lastSyncedWindowUsed = nextWindowUsed;
        if (sizeChanged) lastSyncedContextSize = nextContextSize;
        const currSession = this.db.getSession(sessionId);
        if (currSession && currSession.status === 'running') {
          currSession.activeStep = nextActiveStep;
          if (!isCompactTurn && nextWindowUsed !== undefined) {
            currSession.lastReportedInputTokens = nextWindowUsed;
            currSession.lastTurnMountedTokens = turnMountedTokens;
            currSession.contextCompactedPendingRefresh = undefined;
          }
          if (nextContextSize !== undefined) {
            currSession.lastReportedContextSize = nextContextSize;
          }
          currSession.updatedAt = new Date().toISOString();
          this.db.upsertSession(currSession);
          this.emit('session:update', currSession);
        }
      }
      lastFlushAt = Date.now();
    };

    const scheduleFlush = (immediate = false) => {
      if (turnFinished) return;
      const elapsedSinceFlush = Date.now() - lastFlushAt;
      if (immediate || elapsedSinceFlush >= 250) {
        flushNow();
        return;
      }
      if (!flushTimer) {
        flushTimer = setTimeout(() => {
          flushNow();
        }, 250 - elapsedSinceFlush);
      }
    };

    const emitEvent = (ev: UnifiedAgentEvent) => {
      if (
        typeof ev.payload.conversationId === 'string' &&
        ev.payload.conversationId.trim()
      ) {
        capturedConversationId = ev.payload.conversationId.trim();
      }
      if (ev.type === 'status' && Array.isArray(ev.payload.slash_commands)) {
        const defaultsMap = new Map(
          (DEFAULT_SLASH_COMMANDS_BY_ADAPTER[profile.adapter] ?? []).map((c) => [c.name, c.description])
        );
        const seen = new Set<string>();
        const parsed: SlashCommandOption[] = [];
        for (const item of ev.payload.slash_commands) {
          if (typeof item !== 'string') continue;
          const name = item.trim().replace(/^\/+/, '');
          if (!name || seen.has(name)) continue;
          seen.add(name);
          parsed.push({
            name,
            description: defaultsMap.get(name) ?? '',
            source: 'cli',
          });
        }
        if (parsed.length > 0) {
          this.updateSessionAvailableCommands(sessionId, parsed);
        }
      }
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
        if (typeof ev.payload.contextSize === 'number' && ev.payload.contextSize > 0) {
          reportedContextSize = ev.payload.contextSize;
        }
        if (typeof ev.payload.contextUsedTokens === 'number' && ev.payload.contextUsedTokens > 0) {
          reportedContextUsed = ev.payload.contextUsedTokens;
        }
        if (ev.payload.isAbsolute === true) {
          if (typeof ev.payload.costUsd === 'number') costUsd = ev.payload.costUsd;
          if (typeof ev.payload.inputTokens === 'number') {
            inputTokens = ev.payload.inputTokens;
          }
          if (typeof ev.payload.cachedReadTokens === 'number') {
            cachedReadTokens = ev.payload.cachedReadTokens;
          }
          if (typeof ev.payload.outputTokens === 'number') {
            outputTokens = ev.payload.outputTokens;
          }
        } else {
          if (typeof ev.payload.costUsd === 'number') costUsd += ev.payload.costUsd;
          if (typeof ev.payload.inputTokens === 'number') {
            inputTokens = (inputTokens ?? 0) + ev.payload.inputTokens;
          }
          if (typeof ev.payload.cachedReadTokens === 'number') {
            cachedReadTokens = (cachedReadTokens ?? 0) + ev.payload.cachedReadTokens;
          }
          if (typeof ev.payload.outputTokens === 'number') {
            outputTokens = (outputTokens ?? 0) + ev.payload.outputTokens;
          }
        }
      } else if (ev.type === 'completed') {
        if (
          typeof ev.payload.resultText === 'string' &&
          ev.payload.resultText.length > outputText.length
        ) {
          outputText = ev.payload.resultText;
        }
        if (typeof ev.payload.costUsd === 'number') costUsd = ev.payload.costUsd;
        if (typeof ev.payload.inputTokens === 'number') inputTokens = ev.payload.inputTokens;
        if (typeof ev.payload.cachedReadTokens === 'number') {
          cachedReadTokens = ev.payload.cachedReadTokens;
        }
        if (typeof ev.payload.outputTokens === 'number') outputTokens = ev.payload.outputTokens;
        if (typeof ev.payload.stopReason === 'string' && ev.payload.stopReason) {
          completedStopReason = ev.payload.stopReason;
        }
        if (ev.payload.isError || typeof ev.payload.error === 'string') {
          completedError =
            typeof ev.payload.error === 'string' && ev.payload.error
              ? ev.payload.error
              : 'CLI 返回错误结束状态';
        }
      }

      const { stepChanged } = applyEventToToolEvents(assistantMessage.toolEvents, ev);
      scheduleFlush(stepChanged);
    };

    const abortController = new AbortController();

    try {
      if (adapter.runSimulated) {
        this.activeCancelers.set(sessionId, async () => abortController.abort());
        const res = await adapter.runSimulated(
          {
            profile: effectiveProfile,
            node: nodeShim,
            execution: execShim,
            prompt,
            briefPath,
          },
          emitEvent,
          abortController.signal
        );
        if (res.outputText && res.outputText.length >= outputText.length) {
          outputText = res.outputText;
        }
        costUsd = res.usage?.costUsd ?? costUsd;
        inputTokens = res.usage?.inputTokens ?? inputTokens;
        outputTokens = res.usage?.outputTokens ?? outputTokens;
        exitCode = 0;
      } else if (this.acpManager && this.acpManager.supportsProfile(effectiveProfile, adapter)) {
        usedProtocolMode = 'acp';
        await fs.mkdir(path.dirname(execShim.logPath), { recursive: true });
        logStream = createWriteStream(execShim.logPath, { flags: 'w', encoding: 'utf8' });
        assistantMessage.rawLogPath = execShim.logPath;

        this.activeCancelers.set(sessionId, async () => {
          await this.acpManager!.cancelTurn(sessionId);
        });

        emitEvent({
          timestamp: new Date().toISOString(),
          runId: sessionId,
          nodeId: sessionId,
          type: 'status',
          payload: {
            stage: 'process_started',
            command: `${path.basename(profile.executablePath)} acp (常驻协议)`,
            model: assistantMessage.modelUsed ?? 'CLI 默认',
            cwd: workDir,
          },
        });

        const mountedBlock = this.buildMountedSection(session, resolvedContexts);
        const promptSegments = [bbBlock?.text, mountedBlock]
          .filter((s): s is string => Boolean(s && s.trim()))
          .join('\n\n');
        const basePromptText = promptSegments
          ? isSlashCommand
            ? `${userMessage.content.trim()}\n\n${promptSegments}`
            : `${promptSegments}\n\n### 当前指令\n${userMessage.content}`
          : userMessage.content;
        const promptText = isCompactTurn
          ? userMessage.content.trim()
          : briefPath
            ? `请先阅读只读上下文简报文件（仅允许查阅此文件，不要读取其他隔离目录）：${briefPath}\n\n${basePromptText}`
            : basePromptText;
        const freshHistoryPrefix = isCompactTurn
          ? ''
          : this.buildHistorySection(project, session, historyBefore);

        const acpRes = await this.acpManager.runPrompt({
          sessionId,
          profile: effectiveProfile,
          cwd: workDir,
          modelOverride: session.modelOverride,
          autoApprove: effectivePermissionMode === 'auto-approve',
          mcpServers: acpMcpServers,
          resumeSessionId: session.nativeConversationId,
          promptText,
          freshHistoryPrefix,
          hooks: {
            messageId: assistantMessage.id,
            onEvent: emitEvent,
            onRawLog: (prefix, line) => writeRawLog(prefix, line),
            onPermissionAutoApproved: (req, chosen) => {
              const nowStr = new Date().toISOString();
              const curr = this.db.getSession(sessionId);
              if (curr && curr.status === 'running') {
                curr.activeStep = `已自动放行: ${req.title}`;
                curr.updatedAt = nowStr;
                this.db.upsertSession(curr);
                this.emit('session:update', curr);
              }
              pushBoundedEvent(assistantMessage.toolEvents, {
                kind: 'status',
                status: 'done',
                title: `已自动放行: ${req.title}`,
                detail: req.detail ? `${chosen.name} · ${req.detail}` : chosen.name,
                createdAt: nowStr,
                updatedAt: nowStr,
              });
              scheduleFlush(true);
            },
            onPermissionRequest: (req) => {
              const curr = this.db.getSession(sessionId);
              if (curr && curr.status === 'running') {
                curr.pendingPermission = req;
                curr.activeStep = `等待审批: ${req.title}`;
                curr.updatedAt = new Date().toISOString();
                this.db.upsertSession(curr);
                this.emit('session:update', curr);
              }
              pushBoundedEvent(assistantMessage.toolEvents, {
                kind: 'status',
                status: 'running',
                title: `请求执行审批: ${req.title}`,
                ...(req.detail ? { detail: req.detail } : {}),
                rawState: 'PERMISSION',
                createdAt: req.createdAt,
                updatedAt: req.createdAt,
              });
              scheduleFlush(true);
            },
          },
        });

        capturedConversationId = acpRes.acpSessionId;
        if (typeof acpRes.inputTokens === 'number') inputTokens = acpRes.inputTokens;
        if (typeof acpRes.cachedReadTokens === 'number') cachedReadTokens = acpRes.cachedReadTokens;
        if (typeof acpRes.outputTokens === 'number') outputTokens = acpRes.outputTokens;
        if (acpRes.stopReason) completedStopReason = acpRes.stopReason;
        if (acpRes.stopReason === 'refusal') {
          errorMessage = 'CLI 拒绝执行本次请求 (refusal)';
        }
        exitCode = 0;
      } else {
        const resumeConversationId =
          resolvedContexts.length === 0 ? session.nativeConversationId : undefined;
        const streamPrompt = isCompactTurn
          ? userMessage.content.trim()
          : resumeConversationId
            ? bbBlock
              ? isSlashCommand
                ? `${userMessage.content.trim()}\n\n${bbBlock.text}`
                : `${bbBlock.text}\n\n### 当前指令\n${userMessage.content}`
              : userMessage.content
            : prompt;
        const spec = await adapter.buildInvocation({
          profile: effectiveProfile,
          node: nodeShim,
          execution: execShim,
          prompt: streamPrompt,
          runtimeDir: sessionRuntimeDir,
          briefPath,
          mcpConfigPath: tempMcpConfigPath,
          resumeConversationId,
        });

        await fs.mkdir(path.dirname(execShim.logPath), { recursive: true });
        logStream = createWriteStream(execShim.logPath, { flags: 'w', encoding: 'utf8' });
        assistantMessage.rawLogPath = execShim.logPath;
        writeRawLog(
          'META',
          `cmd=${spec.command} args=${JSON.stringify(spec.args.map((a) => (a.length > 240 ? `${a.slice(0, 240)}…` : a)))} cwd=${spec.cwd}`
        );

        emitEvent({
          timestamp: new Date().toISOString(),
          runId: sessionId,
          nodeId: sessionId,
          type: 'status',
          payload: {
            stage: 'process_started',
            command: path.basename(spec.command),
            model: assistantMessage.modelUsed ?? 'CLI 默认',
            cwd: spec.cwd,
          },
        });

        const timeoutMs = customTimeoutMs ?? 600_000;
        const proc = spawnCliProcess(
          spec,
          (line) => {
            writeRawLog('STDOUT', line);
            const ev = adapter.parseLine(line, { runId: sessionId, nodeId: sessionId }, profile);
            if (ev) emitEvent(ev);
          },
          (errLine) => {
            writeRawLog('STDERR', errLine);
            const trimmedErr = errLine.trim();
            if (trimmedErr) {
              stderrLines.push(trimmedErr);
              if (stderrLines.length > 20) stderrLines.shift();
              emitEvent({
                timestamp: new Date().toISOString(),
                runId: sessionId,
                nodeId: sessionId,
                type: 'status',
                payload: { stderr: trimmedErr },
              });
            }
          },
          { timeoutMs }
        );

        this.activeCancelers.set(sessionId, proc.cancel);
        const procRes = await proc.promise;
        exitCode = procRes.exitCode;
        timedOut = procRes.timedOut;
        writeRawLog('META', `exitCode=${String(exitCode)} timedOut=${String(timedOut)}`);

        for (const tmp of spec.tempFilesToCleanup) {
          void fs.rm(tmp, { force: true });
        }

        if (timedOut) {
          errorMessage = `CLI 执行超时（已达 ${Math.round(timeoutMs / 1000)} 秒上限）`;
        } else if (exitCode !== 0) {
          const stderrTail = stderrLines.slice(-4).join(' | ');
          const zcodeHint = /Select a model before sending a message/i.test(stderrTail)
            ? '（ZCode 独立 CLI 需独立凭据授权，请在项目根目录 PowerShell 运行：powershell -ExecutionPolicy Bypass -File .\\scripts\\zcode-login.ps1）'
            : '';
          errorMessage = stderrTail
            ? `CLI 进程非零退出 (exitCode=${exitCode}): ${stderrTail}${zcodeHint}`
            : `CLI 进程非零退出 (exitCode=${exitCode})`;
        } else if (completedError) {
          errorMessage = completedError;
        }
      }
    } catch (err) {
      if (!abortController.signal.aborted) {
        errorMessage = err instanceof Error ? err.message : String(err);
      }
    } finally {
      turnFinished = true;
      if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = undefined;
      }
      this.activeCancelers.delete(sessionId);
      this.inFlightSessions.delete(sessionId);
      if (adapter instanceof ZCodeAdapter) {
        adapter.clearBuffer({ runId: sessionId, nodeId: sessionId });
      }
      if (tempMcpConfigPath) {
        void fs.rm(tempMcpConfigPath, { force: true });
      }
      if (logStream) {
        await new Promise<void>((resolve) => logStream!.end(resolve));
      }
    }

    if (bbEnabled && this.blackboardService) {
      const trace = this.blackboardService.endTurn(sessionId);
      assistantMessage.receipt = {
        injected: assistantMessage.receipt?.injected ?? [],
        isolated: assistantMessage.receipt?.isolated ?? [],
        blackboard: {
          mode: bbMode,
          indexInjectedTokens: bbBlock?.indexInjectedTokens ?? 0,
          pinnedTokens: bbBlock?.pinnedTokens ?? 0,
          pulledKeys: trace.pulledKeys,
          writtenKeys: trace.writtenKeys,
          proposedKeys: trace.proposedKeys,
        },
      };
    }

    const wasStopped = this.stoppedSessions.delete(sessionId);
    const finishedAt = new Date().toISOString();
    const durationMs = Date.now() - startMs;

    if (wasStopped) {
      errorMessage = undefined;
    }

    closeRunningThinking(assistantMessage.toolEvents, finishedAt);
    for (const ev of assistantMessage.toolEvents) {
      if (ev.kind === 'tool' && ev.status === 'running') {
        ev.status = wasStopped ? 'info' : errorMessage ? 'error' : 'info';
        const base = ev.title.replace(/\s*\([^)]*\)\s*$/, '');
        ev.title = `${base} (${wasStopped ? '已中止' : '进程已退出，未收到完成回执'})`;
        ev.updatedAt = finishedAt;
      }
    }

    if (wasStopped) {
      pushBoundedEvent(assistantMessage.toolEvents, {
        kind: 'lifecycle',
        status: 'info',
        title: '已手动中止执行',
        detail: `耗时 ${fmtStepDuration(durationMs)}`,
        createdAt: finishedAt,
        updatedAt: finishedAt,
      });
    } else if (errorMessage) {
      pushBoundedEvent(assistantMessage.toolEvents, {
        kind: 'lifecycle',
        status: 'error',
        title: exitCode !== undefined && exitCode !== null ? `进程异常退出 (exit ${exitCode})` : '执行失败',
        detail: errorMessage,
        createdAt: finishedAt,
        updatedAt: finishedAt,
      });
    } else {
      const doneDetails = [
        `耗时 ${fmtStepDuration(durationMs)}`,
        outputTokens !== undefined ? `输出 ${outputTokens} tok` : '',
        completedStopReason ? `stop: ${completedStopReason}` : '',
      ]
        .filter(Boolean)
        .join(' · ');
      pushBoundedEvent(assistantMessage.toolEvents, {
        kind: 'lifecycle',
        status: 'done',
        title: exitCode === 0 ? '执行完成 (exit 0)' : '执行完成',
        detail: doneDetails,
        createdAt: finishedAt,
        updatedAt: finishedAt,
      });
    }

    const compactSucceeded = isCompactTurn && !wasStopped && !errorMessage;
    const hasGenuinePostCompactDrop = Boolean(
      compactSucceeded &&
        typeof reportedContextUsed === 'number' &&
        reportedContextUsed > 0 &&
        (previousReportedTokens === undefined ||
          reportedContextUsed < previousReportedTokens * 0.7) &&
        (typeof inputTokens !== 'number' || reportedContextUsed < inputTokens * 0.7)
    );
    const estimatedCompactSummaryTokens = compactSucceeded
      ? typeof outputTokens === 'number' && outputTokens > 0
        ? Math.round(outputTokens)
        : outputText.trim()
          ? estimateTokens(outputText)
          : undefined
      : undefined;

    if (compactSucceeded && !outputText.trim()) {
      if (hasGenuinePostCompactDrop && previousReportedTokens !== undefined) {
        outputText = `已完成上下文压缩（窗口已从 ${formatTokensCompact(previousReportedTokens)} 压缩至 ${formatTokensCompact(reportedContextUsed!)}）。`;
      } else if (estimatedCompactSummaryTokens !== undefined) {
        outputText = `已完成上下文压缩${
          previousReportedTokens !== undefined
            ? `（压缩前窗口约 ${formatTokensCompact(previousReportedTokens)}，生成摘要约 ${formatTokensCompact(estimatedCompactSummaryTokens)}）`
            : `（生成摘要约 ${formatTokensCompact(estimatedCompactSummaryTokens)}）`
        }。当前右侧窗口已按摘要体积回落，发送下一条消息后将自动校准为 CLI 实测值。`;
      } else {
        outputText = '已触发 CLI 上下文压缩。发送下一条消息后将自动校准为 CLI 实测窗口占用。';
      }
    }

    assistantMessage.content = outputText || (wasStopped ? '(已中止生成)' : '');
    assistantMessage.inputTokens = inputTokens;
    assistantMessage.outputTokens = outputTokens;
    assistantMessage.contextUsedTokens = compactSucceeded
      ? hasGenuinePostCompactDrop
        ? reportedContextUsed
        : undefined
      : reportedContextUsed;
    assistantMessage.cachedReadTokens = cachedReadTokens;
    assistantMessage.costUsd = costUsd;
    assistantMessage.durationMs = durationMs;
    assistantMessage.exitCode = exitCode ?? null;
    assistantMessage.errorMessage = errorMessage;
    assistantMessage.finishedAt = finishedAt;
    assistantMessage.status = wasStopped
      ? 'stopped'
      : errorMessage
        ? 'failed'
        : 'completed';

    this.db.upsertSessionMessage(assistantMessage);
    this.emit('session:message', assistantMessage);

    const latestSession = this.db.getSession(sessionId);
    if (latestSession) {
      latestSession.status = assistantMessage.status === 'failed' ? 'error' : 'idle';
      latestSession.activeStep = undefined;
      latestSession.runningSince = undefined;
      latestSession.pendingPermission = undefined;
      latestSession.protocolMode = usedProtocolMode;
      if (capturedConversationId) {
        latestSession.nativeConversationId = capturedConversationId;
      }
      if (compactSucceeded) {
        latestSession.lastCompactedAt = finishedAt;
        if (hasGenuinePostCompactDrop) {
          latestSession.lastReportedInputTokens = Math.round(reportedContextUsed!);
          latestSession.lastTurnMountedTokens = 0;
          latestSession.contextCompactedPendingRefresh = undefined;
        } else {
          latestSession.lastReportedInputTokens = estimatedCompactSummaryTokens;
          latestSession.lastTurnMountedTokens = 0;
          latestSession.contextCompactedPendingRefresh = true;
        }
        latestSession.selfTokens = estimatedCompactSummaryTokens ?? 0;
      } else {
        const windowUsed =
          typeof reportedContextUsed === 'number' && reportedContextUsed > 0
            ? reportedContextUsed
            : typeof inputTokens === 'number' && inputTokens > 0
              ? inputTokens
              : undefined;
        if (windowUsed !== undefined) {
          latestSession.lastReportedInputTokens = Math.round(windowUsed);
          latestSession.lastTurnMountedTokens = turnMountedTokens;
          latestSession.contextCompactedPendingRefresh = undefined;
        }
        latestSession.selfTokens = this.computeSessionSelfTokens(
          sessionId,
          latestSession.lastCompactedAt
        );
      }
      if (typeof outputTokens === 'number' && outputTokens > 0) {
        latestSession.lastReportedOutputTokens = Math.round(outputTokens);
      }
      if (typeof reportedContextSize === 'number' && reportedContextSize > 0) {
        latestSession.lastReportedContextSize = Math.round(reportedContextSize);
      }
      latestSession.updatedAt = finishedAt;
      this.db.upsertSession(latestSession);
      this.emit('session:update', latestSession);
    }

    const waiters = this.turnCompletionWaiters.get(assistantMessage.id);
    if (waiters && waiters.length > 0) {
      this.turnCompletionWaiters.delete(assistantMessage.id);
      for (const resolve of waiters) {
        resolve(assistantMessage);
      }
    }
  }
}
