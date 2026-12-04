import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import readline from 'node:readline';
import {
  getAdapter,
  killProcessTree,
  resolveExecutable,
  splitArgsTemplate,
  wrapCommandForWindows,
  type AcpLaunchSpec,
  type AgentAdapter,
} from '@agent-manager/adapters';
import type {
  AgentProfile,
  SessionPermissionOption,
  SessionPermissionRequest,
  SlashCommandOption,
  UnifiedAgentEvent,
} from '@agent-manager/shared';

interface ActiveTurnHooks {
  messageId: string;
  onEvent: (ev: UnifiedAgentEvent) => void;
  onPermissionRequest: (req: SessionPermissionRequest) => void;
  onPermissionAutoApproved?: (req: SessionPermissionRequest, chosen: SessionPermissionOption) => void;
  onRawLog: (prefix: string, line: string) => void;
}

interface PendingRpcCall {
  resolve: (val: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

interface PendingPermissionEntry {
  rpcId: string | number;
  req: SessionPermissionRequest;
}

export interface AcpMcpServerStdio {
  name: string;
  command: string;
  args: string[];
  env: Array<{ name: string; value: string }>;
}

interface ManagedAcpSession {
  sessionId: string;
  profileId: string;
  cwd: string;
  command: string;
  child: ChildProcessWithoutNullStreams;
  pid: number | undefined;
  acpSessionId: string;
  currentModelId?: string;
  nextRpcId: number;
  closed: boolean;
  pendingCalls: Map<number, PendingRpcCall>;
  pendingPermissions: Map<string, PendingPermissionEntry>;
  activeTurn: ActiveTurnHooks | null;
  autoApprove: boolean;
  hasBlackboardMcp: boolean;
  availableCommands?: SlashCommandOption[];
}

export function pickBestAllowOption(options: SessionPermissionOption[]): SessionPermissionOption {
  const allowAlways = options.find(
    (o) => o.kind === 'allow_always' || /allow_always/i.test(o.optionId)
  );
  if (allowAlways) return allowAlways;
  const allowOnce = options.find(
    (o) => o.kind === 'allow_once' || /allow/i.test(o.kind ?? o.optionId)
  );
  if (allowOnce) return allowOnce;
  const nonReject = options.find((o) => !/reject|deny/i.test(o.kind ?? o.optionId));
  if (nonReject) return nonReject;
  return options[0] ?? { optionId: 'allow_once', name: '允许本次', kind: 'allow_once' };
}

function extractAcpContentText(blocks: unknown): string {
  if (!Array.isArray(blocks)) return '';
  const parts: string[] = [];
  for (const item of blocks) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    if (obj.type === 'content' && obj.content && typeof obj.content === 'object') {
      const inner = obj.content as Record<string, unknown>;
      if (typeof inner.text === 'string' && inner.text.trim()) {
        parts.push(inner.text);
      }
    } else if (obj.type === 'diff') {
      const filePath = String(obj.path ?? '');
      const newText = typeof obj.newText === 'string' ? obj.newText : '';
      parts.push(`[diff] ${filePath}\n${newText.slice(0, 600)}`);
    } else if (typeof obj.text === 'string' && obj.text.trim()) {
      parts.push(obj.text);
    }
  }
  return parts.join('\n').trim();
}

function formatAcpDetail(rawInput: unknown, locations: unknown): string | undefined {
  if (rawInput && typeof rawInput === 'object') {
    const obj = rawInput as Record<string, unknown>;
    const preferred =
      obj.CommandLine ??
      obj.command ??
      obj.cmd ??
      obj.Path ??
      obj.AbsolutePath ??
      obj.TargetFile ??
      obj.file_path ??
      obj.path ??
      obj.query ??
      obj.task;
    if (preferred !== undefined && preferred !== null && String(preferred).trim()) {
      return String(preferred).slice(0, 400);
    }
    const serialized = JSON.stringify(obj);
    if (serialized && serialized !== '{}') return serialized.slice(0, 400);
  }
  if (Array.isArray(locations) && locations.length > 0) {
    const paths = locations
      .map((l) => (l && typeof l === 'object' ? (l as Record<string, unknown>).path : undefined))
      .filter((p): p is string => typeof p === 'string' && p.length > 0);
    if (paths.length > 0) return paths.join(', ').slice(0, 400);
  }
  return undefined;
}

function mapAcpToolState(rawStatus: unknown): string | undefined {
  if (typeof rawStatus !== 'string' || !rawStatus.trim()) return undefined;
  const s = rawStatus.trim().toLowerCase();
  if (s === 'completed' || s === 'done' || s === 'succeeded') return 'DONE';
  if (s === 'failed' || s === 'error' || s === 'cancelled') return 'ERROR';
  if (s === 'pending' || s === 'in_progress' || s === 'running') return 'RUNNING';
  return rawStatus.trim();
}

export class AcpManager {
  private readonly sessions = new Map<string, ManagedAcpSession>();
  private onCommandsUpdate?: (sessionId: string, commands: SlashCommandOption[]) => void;

  setCommandsUpdateHandler(
    fn: (sessionId: string, commands: SlashCommandOption[]) => void
  ): void {
    this.onCommandsUpdate = fn;
  }

  supportsProfile(profile: AgentProfile, adapter?: AgentAdapter): boolean {
    const resolvedAdapter = adapter ?? getAdapter(profile.adapter);
    if (typeof resolvedAdapter.buildAcpInvocation === 'function') return true;
    return profile.adapter === 'generic-cli' && profile.env?.AM_PROTOCOL === 'acp';
  }

  private async resolveLaunchSpec(
    profile: AgentProfile,
    cwd: string,
    modelOverride?: string
  ): Promise<AcpLaunchSpec> {
    const adapter = getAdapter(profile.adapter);
    if (adapter.buildAcpInvocation) {
      return adapter.buildAcpInvocation({ profile, cwd, modelOverride });
    }
    const resolved = (await resolveExecutable(profile.executablePath)) ?? profile.executablePath;
    const args = [
      ...(profile.customCli?.argsTemplate ? splitArgsTemplate(profile.customCli.argsTemplate) : []),
      ...(profile.extraArgs ?? []),
    ];
    return {
      command: resolved,
      args,
      cwd,
      env: profile.env ?? {},
    };
  }

  private writeJsonLine(entry: ManagedAcpSession, payload: Record<string, unknown>): void {
    if (entry.closed || !entry.child.stdin.writable) {
      throw new Error('ACP 进程标准输入流已关闭');
    }
    const line = JSON.stringify(payload);
    entry.activeTurn?.onRawLog('ACP>>', line);
    entry.child.stdin.write(`${line}\n`, 'utf8');
  }

  private sendRequest<T = unknown>(
    entry: ManagedAcpSession,
    method: string,
    params: unknown,
    timeoutMs: number
  ): Promise<T> {
    const id = entry.nextRpcId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        entry.pendingCalls.delete(id);
        reject(new Error(`ACP 请求超时 (${method}, ${Math.round(timeoutMs / 1000)}s)`));
      }, timeoutMs);
      entry.pendingCalls.set(id, {
        resolve: (val) => resolve(val as T),
        reject,
        timer,
      });
      try {
        this.writeJsonLine(entry, { jsonrpc: '2.0', id, method, params });
      } catch (err) {
        clearTimeout(timer);
        entry.pendingCalls.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private sendNotification(entry: ManagedAcpSession, method: string, params: unknown): void {
    if (entry.closed || !entry.child.stdin.writable) return;
    try {
      this.writeJsonLine(entry, { jsonrpc: '2.0', method, params });
    } catch {
      // ignore closed pipe
    }
  }

  private sendResponse(
    entry: ManagedAcpSession,
    id: string | number,
    result: unknown
  ): void {
    if (entry.closed || !entry.child.stdin.writable) return;
    this.writeJsonLine(entry, { jsonrpc: '2.0', id, result });
  }

  private sendError(
    entry: ManagedAcpSession,
    id: string | number,
    code: number,
    message: string
  ): void {
    if (entry.closed || !entry.child.stdin.writable) return;
    this.writeJsonLine(entry, { jsonrpc: '2.0', id, error: { code, message } });
  }

  private handleLine(entry: ManagedAcpSession, rawLine: string): void {
    const trimmed = rawLine.trim();
    if (!trimmed) return;
    entry.activeTurn?.onRawLog('ACP<<', trimmed);
    if (!trimmed.startsWith('{')) return;

    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return;
    }

    const hasId = msg.id !== undefined && msg.id !== null;
    const method = typeof msg.method === 'string' ? msg.method : '';

    // 1. JSON-RPC Response to our outbound request
    if (hasId && !method) {
      const rpcId = Number(msg.id);
      const pending = entry.pendingCalls.get(rpcId);
      if (!pending) return;
      entry.pendingCalls.delete(rpcId);
      clearTimeout(pending.timer);
      if (msg.error && typeof msg.error === 'object') {
        const errObj = msg.error as Record<string, unknown>;
        const errMsg = String(errObj.message ?? JSON.stringify(errObj));
        pending.reject(new Error(errMsg));
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    const nowIso = new Date().toISOString();
    const turn = entry.activeTurn;

    // 2. Incoming Request from ACP Agent Server (e.g., permission request)
    if (hasId && method) {
      const rpcId = msg.id as string | number;
      if (method === 'session/request_permission') {
        const params =
          msg.params && typeof msg.params === 'object'
            ? (msg.params as Record<string, unknown>)
            : {};
        const toolCall =
          params.toolCall && typeof params.toolCall === 'object'
            ? (params.toolCall as Record<string, unknown>)
            : {};
        const rawOptions = Array.isArray(params.options) ? params.options : [];
        const options: SessionPermissionOption[] = rawOptions
          .filter((o): o is Record<string, unknown> => Boolean(o && typeof o === 'object'))
          .map((o) => ({
            optionId: String(o.optionId ?? ''),
            name: String(o.name ?? o.optionId ?? '允许'),
            kind: typeof o.kind === 'string' ? o.kind : undefined,
          }))
          .filter((o) => o.optionId.length > 0);

        const reqId = `perm_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
        const permReq: SessionPermissionRequest = {
          id: reqId,
          sessionId: entry.sessionId,
          messageId: turn?.messageId,
          toolCallId: typeof toolCall.toolCallId === 'string' ? toolCall.toolCallId : undefined,
          title: String(toolCall.title ?? toolCall.name ?? 'CLI 请求执行授权'),
          detail: formatAcpDetail(toolCall.rawInput, toolCall.locations),
          options:
            options.length > 0
              ? options
              : [
                  { optionId: 'allow_once', name: '允许本次', kind: 'allow_once' },
                  { optionId: 'reject_once', name: '拒绝', kind: 'reject_once' },
                ],
          status: 'pending',
          createdAt: nowIso,
        };

        if (entry.autoApprove) {
          const chosen = pickBestAllowOption(permReq.options);
          this.sendResponse(entry, rpcId, {
            outcome: { outcome: 'selected', optionId: chosen.optionId },
          });
          turn?.onPermissionAutoApproved?.(permReq, chosen);
          return;
        }

        entry.pendingPermissions.set(reqId, { rpcId, req: permReq });
        if (turn) {
          turn.onPermissionRequest(permReq);
        } else {
          entry.pendingPermissions.delete(reqId);
          this.sendResponse(entry, rpcId, { outcome: { outcome: 'cancelled' } });
        }
        return;
      }

      this.sendError(entry, rpcId, -32601, `Unsupported client method: ${method}`);
      return;
    }

    // 3. Server Notifications (`session/update`)
    if (method === 'session/update') {
      const params =
        msg.params && typeof msg.params === 'object'
          ? (msg.params as Record<string, unknown>)
          : {};
      const update =
        params.update && typeof params.update === 'object'
          ? (params.update as Record<string, unknown>)
          : {};
      const kind = String(update.sessionUpdate ?? '');
      const meta = { runId: entry.sessionId, nodeId: entry.sessionId };

      if (kind === 'available_commands_update' && Array.isArray(update.availableCommands)) {
        const seen = new Set<string>();
        const parsed: SlashCommandOption[] = [];
        for (const raw of update.availableCommands) {
          if (!raw || typeof raw !== 'object') continue;
          const obj = raw as Record<string, unknown>;
          const rawName = typeof obj.name === 'string' ? obj.name.trim().replace(/^\/+/, '') : '';
          if (!rawName || seen.has(rawName)) continue;
          seen.add(rawName);
          const inputObj =
            obj.input && typeof obj.input === 'object'
              ? (obj.input as Record<string, unknown>)
              : undefined;
          const hint =
            typeof inputObj?.hint === 'string' && inputObj.hint.trim()
              ? inputObj.hint.trim()
              : undefined;
          parsed.push({
            name: rawName,
            description: typeof obj.description === 'string' ? obj.description.trim() : '',
            ...(hint ? { inputHint: hint } : {}),
            source: 'cli',
          });
        }
        if (parsed.length > 0) {
          entry.availableCommands = parsed;
          this.onCommandsUpdate?.(entry.sessionId, parsed);
        }
        return;
      }

      if (!turn) return;

      if (kind === 'agent_message_chunk') {
        const content = update.content as Record<string, unknown> | undefined;
        if (content?.type === 'text' && typeof content.text === 'string' && content.text) {
          turn.onEvent({
            timestamp: nowIso,
            ...meta,
            type: 'text_delta',
            payload: { text: content.text },
          });
        }
        return;
      }

      if (kind === 'agent_thought_chunk') {
        const content = update.content as Record<string, unknown> | undefined;
        if (content?.type === 'text' && typeof content.text === 'string' && content.text) {
          turn.onEvent({
            timestamp: nowIso,
            ...meta,
            type: 'status',
            payload: { step_type: 'thinking', thinking_delta: content.text },
          });
        }
        return;
      }

      if (kind === 'tool_call' || kind === 'tool_call_update') {
        const toolCallId =
          typeof update.toolCallId === 'string' ? update.toolCallId : undefined;
        const name = String(update.title ?? update.name ?? update.kind ?? 'tool');
        const detail = formatAcpDetail(update.rawInput, update.locations);
        const contentOut = extractAcpContentText(update.content);
        const rawOutputText =
          update.rawOutput !== undefined && update.rawOutput !== null
            ? typeof update.rawOutput === 'string'
              ? update.rawOutput
              : JSON.stringify(update.rawOutput)
            : '';
        const combinedOut = contentOut || rawOutputText || undefined;
        const mappedState = mapAcpToolState(update.status) ?? (kind === 'tool_call' ? 'RUNNING' : undefined);

        turn.onEvent({
          timestamp: nowIso,
          ...meta,
          type: 'tool_call',
          payload: {
            id: toolCallId,
            name,
            state: mappedState,
            ...(detail ? { input: detail } : {}),
            ...(combinedOut ? { output: combinedOut } : {}),
          },
        });
        return;
      }

      if (kind === 'plan' && Array.isArray(update.entries)) {
        const lines = (update.entries as Array<Record<string, unknown>>)
          .map((e) => {
            const mark =
              e.status === 'completed' ? '[x]' : e.status === 'in_progress' ? '[~]' : '[ ]';
            return `${mark} ${String(e.content ?? '')}`;
          })
          .join('\n');
        turn.onEvent({
          timestamp: nowIso,
          ...meta,
          type: 'status',
          payload: { step_type: '执行计划', message: lines },
        });
        return;
      }

      if (kind === 'usage_update') {
        const costObj =
          update.cost && typeof update.cost === 'object'
            ? (update.cost as Record<string, unknown>)
            : undefined;
        turn.onEvent({
          timestamp: nowIso,
          ...meta,
          type: 'usage',
          payload: {
            contextUsedTokens: typeof update.used === 'number' ? update.used : undefined,
            contextSize: typeof update.size === 'number' ? update.size : undefined,
            isAbsolute: true,
            costUsd: typeof costObj?.amount === 'number' ? costObj.amount : undefined,
          },
        });
      }
    }
  }

  private async ensureSession(params: {
    sessionId: string;
    profile: AgentProfile;
    cwd: string;
    modelOverride?: string;
    autoApprove?: boolean;
    mcpServers?: AcpMcpServerStdio[];
    resumeSessionId?: string;
    hooks: ActiveTurnHooks;
  }): Promise<{ entry: ManagedAcpSession; reused: boolean }> {
    const autoApprove = params.autoApprove ?? params.profile.defaultPermissionMode === 'auto-approve';
    const wantMcp = Boolean(params.mcpServers && params.mcpServers.length > 0);
    const existing = this.sessions.get(params.sessionId);
    if (
      existing &&
      !existing.closed &&
      existing.profileId === params.profile.id &&
      existing.cwd === params.cwd &&
      existing.hasBlackboardMcp === wantMcp
    ) {
      existing.autoApprove = autoApprove;
      existing.activeTurn = params.hooks;
      return { entry: existing, reused: true };
    }

    if (existing) {
      await this.closeSession(params.sessionId);
    }

    const spec = await this.resolveLaunchSpec(params.profile, params.cwd, params.modelOverride);
    const wrapped = wrapCommandForWindows(spec.command, spec.args);

    const child = spawn(wrapped.command, wrapped.args, {
      cwd: spec.cwd,
      env: {
        ...process.env,
        PYTHONUTF8: '1',
        LANG: 'C.UTF-8',
        NO_COLOR: '1',
        ...spec.env,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    const entry: ManagedAcpSession = {
      sessionId: params.sessionId,
      profileId: params.profile.id,
      cwd: spec.cwd,
      command: spec.command,
      child,
      pid: child.pid,
      acpSessionId: '',
      nextRpcId: 1,
      closed: false,
      pendingCalls: new Map(),
      pendingPermissions: new Map(),
      activeTurn: params.hooks,
      autoApprove,
      hasBlackboardMcp: wantMcp,
    };

    const cleanupOnExit = (reason: string) => {
      if (entry.closed) return;
      entry.closed = true;
      for (const pending of entry.pendingCalls.values()) {
        clearTimeout(pending.timer);
        pending.reject(new Error(reason));
      }
      entry.pendingCalls.clear();
      entry.pendingPermissions.clear();
      if (this.sessions.get(params.sessionId) === entry) {
        this.sessions.delete(params.sessionId);
      }
    };

    const rlOut = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    rlOut.on('line', (line) => this.handleLine(entry, line));

    const rlErr = readline.createInterface({ input: child.stderr, crlfDelay: Infinity });
    rlErr.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      entry.activeTurn?.onRawLog('STDERR', trimmed);
      entry.activeTurn?.onEvent({
        timestamp: new Date().toISOString(),
        runId: params.sessionId,
        nodeId: params.sessionId,
        type: 'status',
        payload: { stderr: trimmed },
      });
    });

    child.once('error', (err) => {
      rlOut.close();
      rlErr.close();
      cleanupOnExit(`ACP 进程启动失败: ${err.message}`);
    });
    child.once('close', (code) => {
      rlOut.close();
      rlErr.close();
      cleanupOnExit(`ACP 进程已退出 (exitCode=${String(code)})`);
    });

    try {
      const initRes = await this.sendRequest<Record<string, unknown>>(
        entry,
        'initialize',
        {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: { name: 'agent-manager', version: '0.1.0' },
        },
        20_000
      );

      const agentCaps = initRes?.agentCapabilities as Record<string, unknown> | undefined;
      const sessCaps = (agentCaps?.sessionCapabilities ??
        agentCaps?.session_capabilities) as Record<string, unknown> | undefined;
      const canResume = Boolean(
        sessCaps && typeof sessCaps.resume === 'object' && sessCaps.resume !== null
      );

      if (params.resumeSessionId && canResume) {
        entry.activeTurn = null;
        try {
          const resumeRes = (await this.sendRequest<Record<string, unknown>>(
            entry,
            'session/resume',
            {
              sessionId: params.resumeSessionId,
              cwd: spec.cwd,
              mcpServers: params.mcpServers ?? [],
            },
            20_000
          )) as {
            sessionId?: string;
            models?: { currentModelId?: string };
          };
          entry.acpSessionId = resumeRes?.sessionId || params.resumeSessionId;
          entry.currentModelId = resumeRes?.models?.currentModelId;
          entry.activeTurn = params.hooks;
          params.hooks.onRawLog(
            'ACP-META',
            `session/resume succeeded: ${entry.acpSessionId}`
          );
          this.sessions.set(params.sessionId, entry);
          return { entry, reused: true };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          entry.activeTurn = params.hooks;
          params.hooks.onRawLog(
            'ACP-META',
            `session/resume failed, falling back to session/new: ${msg}`
          );
        }
      }

      const newRes = (await this.sendRequest<Record<string, unknown>>(
        entry,
        'session/new',
        { cwd: spec.cwd, mcpServers: params.mcpServers ?? [] },
        25_000
      )) as {
        sessionId?: string;
        models?: { currentModelId?: string };
      };

      if (!newRes?.sessionId) {
        throw new Error('ACP session/new 未返回 sessionId');
      }
      entry.acpSessionId = newRes.sessionId;
      entry.currentModelId = newRes.models?.currentModelId;
      this.sessions.set(params.sessionId, entry);
      return { entry, reused: false };
    } catch (err) {
      await this.terminateProcess(entry);
      throw err;
    }
  }

  async runPrompt(params: {
    sessionId: string;
    profile: AgentProfile;
    cwd: string;
    modelOverride?: string;
    autoApprove?: boolean;
    mcpServers?: AcpMcpServerStdio[];
    resumeSessionId?: string;
    promptText: string;
    freshHistoryPrefix?: string;
    hooks: ActiveTurnHooks;
  }): Promise<{
    stopReason?: string;
    inputTokens?: number;
    outputTokens?: number;
    cachedReadTokens?: number;
    acpSessionId: string;
    pid?: number;
    reused: boolean;
  }> {
    const { entry, reused } = await this.ensureSession({
      sessionId: params.sessionId,
      profile: params.profile,
      cwd: params.cwd,
      modelOverride: params.modelOverride,
      autoApprove: params.autoApprove,
      mcpServers: params.mcpServers,
      resumeSessionId: params.resumeSessionId,
      hooks: params.hooks,
    });

    const desiredModel = params.modelOverride?.trim() || params.profile.defaultModel?.trim();
    if (desiredModel && desiredModel !== entry.currentModelId) {
      try {
        await this.sendRequest(
          entry,
          'session/set_model',
          { sessionId: entry.acpSessionId, modelId: desiredModel },
          10_000
        );
        entry.currentModelId = desiredModel;
      } catch {
        // Ignore if runtime rejects or doesn't support live model switch
      }
    }

    const promptBlocks: Array<{ type: 'text'; text: string }> = [];
    if (!reused && params.freshHistoryPrefix?.trim()) {
      promptBlocks.push({ type: 'text', text: params.freshHistoryPrefix.trim() });
    }
    promptBlocks.push({ type: 'text', text: params.promptText });

    try {
      const res = (await this.sendRequest<Record<string, unknown>>(
        entry,
        'session/prompt',
        {
          sessionId: entry.acpSessionId,
          prompt: promptBlocks,
        },
        600_000
      )) as {
        stopReason?: string;
        usage?: { inputTokens?: number; outputTokens?: number; cachedReadTokens?: number };
      };

      return {
        stopReason: res?.stopReason,
        inputTokens: res?.usage?.inputTokens,
        outputTokens: res?.usage?.outputTokens,
        cachedReadTokens: res?.usage?.cachedReadTokens,
        acpSessionId: entry.acpSessionId,
        pid: entry.pid,
        reused,
      };
    } finally {
      if (entry.activeTurn === params.hooks) {
        entry.activeTurn = null;
      }
      for (const [reqId, p] of entry.pendingPermissions.entries()) {
        this.sendResponse(entry, p.rpcId, { outcome: { outcome: 'cancelled' } });
        entry.pendingPermissions.delete(reqId);
      }
    }
  }

  setAutoApprove(sessionId: string, enabled: boolean): void {
    const entry = this.sessions.get(sessionId);
    if (entry && !entry.closed) {
      entry.autoApprove = enabled;
    }
  }

  resolvePermission(sessionId: string, reqId: string, optionId: string | null): boolean {
    const entry = this.sessions.get(sessionId);
    if (!entry) return false;
    const pending = entry.pendingPermissions.get(reqId);
    if (!pending) return false;
    entry.pendingPermissions.delete(reqId);
    this.sendResponse(entry, pending.rpcId, {
      outcome: optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' },
    });
    return true;
  }

  async cancelTurn(sessionId: string): Promise<void> {
    const entry = this.sessions.get(sessionId);
    if (!entry || entry.closed) return;
    for (const [reqId, pending] of entry.pendingPermissions.entries()) {
      this.sendResponse(entry, pending.rpcId, { outcome: { outcome: 'cancelled' } });
      entry.pendingPermissions.delete(reqId);
    }
    if (entry.acpSessionId) {
      this.sendNotification(entry, 'session/cancel', { sessionId: entry.acpSessionId });
    }
  }

  async setModel(sessionId: string, modelId: string): Promise<void> {
    const entry = this.sessions.get(sessionId);
    if (!entry || entry.closed || !entry.acpSessionId || !modelId.trim()) return;
    try {
      await this.sendRequest(
        entry,
        'session/set_model',
        { sessionId: entry.acpSessionId, modelId: modelId.trim() },
        8000
      );
      entry.currentModelId = modelId.trim();
    } catch {
      // ignore if unsupported mid-session
    }
  }

  private async terminateProcess(entry: ManagedAcpSession): Promise<void> {
    if (entry.closed) return;
    entry.closed = true;
    for (const pending of entry.pendingCalls.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('ACP 会话已关闭'));
    }
    entry.pendingCalls.clear();
    entry.pendingPermissions.clear();
    try {
      entry.child.stdin.end();
    } catch {
      // ignore
    }
    if (entry.pid) {
      await killProcessTree(entry.pid);
    } else {
      try {
        entry.child.kill();
      } catch {
        // ignore
      }
    }
  }

  async closeSession(sessionId: string): Promise<void> {
    const entry = this.sessions.get(sessionId);
    if (!entry) return;
    this.sessions.delete(sessionId);
    await this.terminateProcess(entry);
  }

  async disposeAll(): Promise<void> {
    const ids = [...this.sessions.keys()];
    await Promise.all(ids.map((id) => this.closeSession(id)));
  }
}
