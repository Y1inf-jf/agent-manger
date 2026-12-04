import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import cors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import websocket from '@fastify/websocket';
import {
  getAdapter,
  getDefaultAgentProfiles,
  probeAllProfiles,
  probeProfile,
  spawnCliProcess,
} from '@agent-manager/adapters';
import {
  AdapterKindSchema,
  BlackboardAccessSchema,
  BlackboardModeSchema,
  BlackboardReducerSchema,
  buildPlaybookGraph,
  CustomCliConfigSchema,
  HUMAN_CONTEXT_PRESETS,
  humanPresetKeyToPolicy,
  ModelOptionSchema,
  PermissionModeSchema,
  PLAYBOOK_TEMPLATES,
  resolveEffectivePermissionMode,
  WorkflowGraphSchema,
  type AgentProfile,
  type ApprovalItem,
  type CliSession,
  type ContextEdge,
  type DispatchSkill,
  type NodeExecution,
  type ProjectWithSessions,
  type TaskNode,
  type WorkflowGraph,
  type WorkspaceProject,
} from '@agent-manager/shared';
import Fastify, { type FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AcpManager } from './acp-manager.js';
import { BlackboardService } from './blackboard-service.js';
import { AppDatabase } from './db.js';
import { WorkflowEngine } from './engine.js';
import { listDirectories, pickNativeDirectory } from './fs-browser.js';
import { compileSkillFromGraph, decomposeGoal } from './planner.js';
import { PtyManager } from './pty-manager.js';
import { SessionEngine } from './session-engine.js';

function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === '127.0.0.1' || lower === 'localhost' || lower === '::1' || lower === '[::1]';
}

function isAllowedLocalOrigin(origin: string | undefined): boolean {
  if (!origin) return true;
  if (origin === 'null') return false;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    return isLoopbackHostname(parsed.hostname);
  } catch {
    return false;
  }
}

function isAllowedHostHeader(hostHeader: string | undefined): boolean {
  if (!hostHeader) return true;
  const trimmed = hostHeader.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(`http://${trimmed}`);
    return isLoopbackHostname(parsed.hostname);
  } catch {
    return false;
  }
}

function verifyOptionalDaemonToken(
  reqHeaders: Record<string, unknown>,
  queryToken: string | undefined,
  expectedToken: string | undefined
): boolean {
  if (!expectedToken) return true;
  const authHeader = typeof reqHeaders.authorization === 'string' ? reqHeaders.authorization : '';
  const headerToken =
    typeof reqHeaders['x-agent-manager-token'] === 'string'
      ? reqHeaders['x-agent-manager-token']
      : authHeader.startsWith('Bearer ')
        ? authHeader.slice(7).trim()
        : '';
  const candidate = (headerToken || queryToken || '').trim();
  if (!candidate) return false;
  const a = Buffer.from(candidate, 'utf8');
  const b = Buffer.from(expectedToken, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export async function createServer(options?: {
  dataDir?: string;
  repoRoot?: string;
  baseUrl?: string;
  authToken?: string;
}): Promise<{
  app: FastifyInstance;
  db: AppDatabase;
  engine: WorkflowEngine;
  sessionEngine: SessionEngine;
  blackboardService: BlackboardService;
  blackboardIpcPath: string;
}> {
  const repoRoot = options?.repoRoot ?? process.cwd();
  const dataDir =
    options?.dataDir ??
    process.env.AGENT_MANAGER_DATA_DIR ??
    path.join(repoRoot, '.agent-manager');

  const db = new AppDatabase(dataDir);
  db.reconcileStaleStateOnStartup();
  const sessionEngine = new SessionEngine(db);
  const engine = new WorkflowEngine(db, sessionEngine);
  const acpManager = new AcpManager();
  sessionEngine.setAcpManager(acpManager);
  const blackboardService = new BlackboardService(db);
  let daemonBaseUrl =
    options?.baseUrl ?? `http://${process.env.HOST ?? '127.0.0.1'}:${process.env.PORT ?? 4310}`;
  const ipcSuffix = `${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const blackboardIpcPath =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\am-bb-${ipcSuffix}`
      : path.join(db.dataDir, `bb-rpc-${ipcSuffix}.sock`);

  const ipcServer = net.createServer((socket) => {
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      let nl = buffer.indexOf('\n');
      while (nl >= 0) {
        const rawLine = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        nl = buffer.indexOf('\n');
        if (!rawLine) continue;
        void (async () => {
          try {
            const parsed = JSON.parse(rawLine) as {
              token?: string;
              method?: string;
              args?: Record<string, unknown>;
            };
            const res = await blackboardService.handleAgentRpc(
              String(parsed.token ?? ''),
              String(parsed.method ?? ''),
              parsed.args && typeof parsed.args === 'object' ? parsed.args : {}
            );
            socket.end(`${JSON.stringify(res)}\n`);
          } catch (err) {
            socket.end(
              `${JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) })}\n`
            );
          }
        })();
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    ipcServer.once('error', reject);
    ipcServer.listen(blackboardIpcPath, () => {
      ipcServer.off('error', reject);
      resolve();
    });
  });

  sessionEngine.setBlackboardService(
    blackboardService,
    () => daemonBaseUrl,
    () => blackboardIpcPath
  );
  const ptyManager = new PtyManager(db, sessionEngine);
  sessionEngine.setPtyTranscriptProvider((sid) => ptyManager.getPlainTranscript(sid));
  const app = Fastify({ logger: false });

  app.addHook('onListen', async () => {
    const addr = app.server.address();
    if (addr && typeof addr === 'object' && typeof addr.port === 'number') {
      const host =
        addr.address === '0.0.0.0' || addr.address === '::' || !addr.address
          ? '127.0.0.1'
          : addr.address;
      daemonBaseUrl = `http://${host}:${addr.port}`;
    }
  });

  const daemonAuthToken =
    (options?.authToken ?? process.env.AGENT_MANAGER_TOKEN?.trim()) || undefined;

  app.addHook('onRequest', async (req, reply) => {
    const rawUrl = req.raw.url ?? '';
    const pathname = rawUrl.split('?')[0] || '';
    const hostHeader = typeof req.headers.host === 'string' ? req.headers.host : undefined;
    if (!isAllowedHostHeader(hostHeader)) {
      return reply.code(403).send({ error: 'Forbidden Host header' });
    }

    const isProtectedPath = pathname.startsWith('/api/') || pathname.startsWith('/ws');
    if (!isProtectedPath) return;

    const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
    if (!isAllowedLocalOrigin(originHeader)) {
      return reply.code(403).send({ error: 'Forbidden Origin' });
    }

    const fetchSite =
      typeof req.headers['sec-fetch-site'] === 'string'
        ? req.headers['sec-fetch-site'].toLowerCase()
        : '';
    if (fetchSite === 'cross-site') {
      return reply.code(403).send({ error: 'Forbidden cross-site request' });
    }

    if (pathname !== '/api/blackboard/rpc' && pathname !== '/api/health') {
      const q = req.query as { token?: string } | undefined;
      if (!verifyOptionalDaemonToken(req.headers, q?.token, daemonAuthToken)) {
        return reply.code(401).send({ error: 'Unauthorized daemon request' });
      }
    }
  });

  await app.register(cors, {
    origin: (origin, cb) => {
      if (!origin || isAllowedLocalOrigin(origin)) {
        cb(null, true);
        return;
      }
      const err = new Error('Forbidden cross-origin request') as Error & { statusCode?: number };
      err.statusCode = 403;
      cb(err, false);
    },
  });
  await app.register(websocket);

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof z.ZodError) {
      const issues = err.issues
        .map((i) => `${i.path.join('.') || 'body'}: ${i.message}`)
        .join('; ');
      return reply.code(400).send({ error: `请求参数校验失败: ${issues}` });
    }
    const statusCode =
      typeof (err as { statusCode?: unknown }).statusCode === 'number'
        ? (err as { statusCode: number }).statusCode
        : 500;
    const message = err instanceof Error ? err.message : String(err);
    return reply.code(statusCode).send({ error: message });
  });

  const wsClients = new Set<{ send: (msg: string) => void }>();
  const broadcast = (event: string, payload: unknown) => {
    const msg = JSON.stringify({ event, payload });
    for (const client of wsClients) {
      try {
        client.send(msg);
      } catch {
        wsClients.delete(client);
      }
    }
  };

  engine.on('run:update', (payload) => broadcast('run:update', payload));
  engine.on('node:update', (payload) => broadcast('node:update', payload));
  engine.on('node:event', (payload) => broadcast('node:event', payload));
  engine.on('approval:created', (payload) => broadcast('approval:created', payload));
  sessionEngine.on('session:update', (payload) => broadcast('session:update', payload));
  sessionEngine.on('session:message', (payload) => broadcast('session:message', payload));
  ptyManager.on('session:update', (payload) => broadcast('session:update', payload));
  blackboardService.on('blackboard:update', (payload) => broadcast('blackboard:update', payload));
  blackboardService.on('blackboard:event', (payload) => broadcast('blackboard:event', payload));

  app.get('/ws', { websocket: true }, (socket, req) => {
    const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
    const hostHeader = typeof req.headers.host === 'string' ? req.headers.host : undefined;
    if (!isAllowedLocalOrigin(originHeader) || !isAllowedHostHeader(hostHeader)) {
      socket.close(1008, 'Forbidden origin or host');
      return;
    }
    wsClients.add(socket);
    socket.on('close', () => wsClients.delete(socket));
  });

  app.get('/ws/pty/:sessionId', { websocket: true }, (socket, req) => {
    const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
    const hostHeader = typeof req.headers.host === 'string' ? req.headers.host : undefined;
    if (!isAllowedLocalOrigin(originHeader) || !isAllowedHostHeader(hostHeader)) {
      socket.close(1008, 'Forbidden origin or host');
      return;
    }
    const { sessionId } = req.params as { sessionId: string };
    const existing = db.getSession(sessionId);
    if (!existing) {
      socket.send(JSON.stringify({ type: 'error', message: 'Session not found' }));
      socket.close();
      return;
    }

    ptyManager.attachClient(sessionId, socket);
    socket.on('message', (raw: unknown) => {
      try {
        const msg = JSON.parse(String(raw)) as {
          type?: string;
          data?: string;
          cols?: number;
          rows?: number;
        };
        if (msg.type === 'input' && typeof msg.data === 'string') {
          ptyManager.write(sessionId, msg.data);
        } else if (
          msg.type === 'resize' &&
          typeof msg.cols === 'number' &&
          typeof msg.rows === 'number'
        ) {
          ptyManager.resize(sessionId, msg.cols, msg.rows);
        } else if (msg.type === 'start') {
          void ptyManager.start(sessionId, { cols: msg.cols, rows: msg.rows });
        } else if (msg.type === 'restart') {
          void ptyManager.restart(sessionId, { cols: msg.cols, rows: msg.rows });
        } else if (msg.type === 'stop') {
          void ptyManager.stop(sessionId);
        }
      } catch {
        // ignore malformed pty frame
      }
    });
    socket.on('close', () => {
      ptyManager.detachClient(sessionId, socket);
    });
  });

  app.get('/api/health', async () => ({
    ok: true,
    dataDir,
    repoRoot,
    time: new Date().toISOString(),
  }));

  app.get('/api/agents', async () => {
    return { profiles: db.listAgentProfiles() };
  });

  app.post('/api/agents', async (req, reply) => {
    try {
      const body = z
        .object({
          name: z.string().min(1),
          adapter: AdapterKindSchema.default('generic-cli'),
          executablePath: z.string().min(1),
          defaultModel: z.string().optional(),
          availableModels: z.array(ModelOptionSchema).optional(),
          env: z.record(z.string()).optional(),
          extraArgs: z.array(z.string()).optional(),
          customCli: CustomCliConfigSchema.optional(),
          defaultPermissionMode: PermissionModeSchema.optional(),
        })
        .parse(req.body);

      const profile: AgentProfile = {
        id: `custom_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
        name: body.name.trim(),
        adapter: body.adapter,
        executablePath: body.executablePath.trim(),
        defaultModel: body.defaultModel?.trim() || undefined,
        availableModels: body.availableModels ?? [],
        supportsModelSelection: true,
        costTier: 'medium',
        capabilities: ['coding', 'research', 'review'],
        defaultPermissionMode: body.defaultPermissionMode ?? 'accept-edits',
        maxConcurrency: 3,
        extraArgs: body.extraArgs,
        env: body.env,
        customCli: body.adapter === 'generic-cli' ? body.customCli : undefined,
        enabled: true,
        health: { status: 'missing' },
      };

      const probed = await probeProfile(profile);
      db.upsertAgentProfile(probed);
      return { profile: probed };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return reply.code(400).send({ error: msg });
    }
  });

  app.post('/api/agents/probe', async () => {
    const current = db.listAgentProfiles();
    const probed = await probeAllProfiles(current);
    for (const p of probed) {
      db.upsertAgentProfile(p);
    }
    return { profiles: probed };
  });

  app.patch('/api/agents/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const existing = db.getAgentProfile(id);
    if (!existing) {
      return reply.code(404).send({ error: 'Agent profile not found' });
    }
    const patch = z
      .object({
        name: z.string().min(1).optional(),
        adapter: AdapterKindSchema.optional(),
        executablePath: z.string().min(1).optional(),
        defaultModel: z.string().nullable().optional(),
        availableModels: z.array(ModelOptionSchema).optional(),
        env: z.record(z.string()).nullable().optional(),
        extraArgs: z.array(z.string()).nullable().optional(),
        customCli: CustomCliConfigSchema.nullable().optional(),
        defaultPermissionMode: PermissionModeSchema.optional(),
        enabled: z.boolean().optional(),
      })
      .parse(req.body);

    const updated: AgentProfile = {
      ...existing,
      ...(patch.name !== undefined ? { name: patch.name.trim() } : {}),
      ...(patch.adapter !== undefined ? { adapter: patch.adapter } : {}),
      ...(patch.executablePath !== undefined
        ? { executablePath: patch.executablePath.trim() }
        : {}),
      ...(patch.defaultModel !== undefined
        ? { defaultModel: patch.defaultModel?.trim() || undefined }
        : {}),
      ...(patch.availableModels !== undefined ? { availableModels: patch.availableModels } : {}),
      ...(patch.env !== undefined ? { env: patch.env ?? undefined } : {}),
      ...(patch.extraArgs !== undefined ? { extraArgs: patch.extraArgs ?? undefined } : {}),
      ...(patch.customCli !== undefined ? { customCli: patch.customCli ?? undefined } : {}),
      ...(patch.defaultPermissionMode !== undefined
        ? { defaultPermissionMode: patch.defaultPermissionMode }
        : {}),
      ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
      id: existing.id,
    };
    db.upsertAgentProfile(updated);
    return { profile: updated };
  });

  app.delete('/api/agents/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const existing = db.getAgentProfile(id);
    if (!existing) {
      return reply.code(404).send({ error: 'Agent profile not found' });
    }
    db.deleteAgentProfile(id);
    return { ok: true, id };
  });

  app.post('/api/agents/restore-defaults', async () => {
    const existingIds = new Set(db.listAgentProfiles().map((p) => p.id));
    const defaults = getDefaultAgentProfiles();
    const restoredIds: string[] = [];
    for (const def of defaults) {
      if (existingIds.has(def.id)) continue;
      const probed = await probeProfile(def);
      db.upsertAgentProfile(probed);
      restoredIds.push(probed.id);
    }
    return { restoredIds, profiles: db.listAgentProfiles() };
  });

  app.post('/api/agents/test', async (req, reply) => {
    const body = z
      .object({
        profileId: z.string().optional(),
        draft: z
          .object({
            name: z.string().optional(),
            adapter: AdapterKindSchema,
            executablePath: z.string().min(1),
            defaultModel: z.string().optional(),
            customCli: CustomCliConfigSchema.optional(),
            env: z.record(z.string()).optional(),
            extraArgs: z.array(z.string()).optional(),
            defaultPermissionMode: PermissionModeSchema.optional(),
          })
          .optional(),
        prompt: z.string().optional(),
      })
      .parse(req.body);

    const existing = body.profileId ? db.getAgentProfile(body.profileId) : null;
    if (body.profileId && !existing && !body.draft) {
      return reply.code(404).send({ error: 'Agent profile not found' });
    }

    const targetProfile: AgentProfile = {
      id: existing?.id ?? `test_${Date.now().toString(36)}`,
      name: body.draft?.name?.trim() || existing?.name || 'CLI Connectivity Test',
      adapter: body.draft?.adapter ?? existing?.adapter ?? 'generic-cli',
      executablePath: body.draft?.executablePath.trim() || existing?.executablePath || '',
      defaultModel:
        body.draft?.defaultModel !== undefined
          ? body.draft.defaultModel.trim() || undefined
          : existing?.defaultModel,
      availableModels: existing?.availableModels ?? [],
      supportsModelSelection: true,
      costTier: existing?.costTier ?? 'medium',
      capabilities: existing?.capabilities ?? ['coding'],
      defaultPermissionMode:
        body.draft?.defaultPermissionMode ?? existing?.defaultPermissionMode ?? 'accept-edits',
      maxConcurrency: existing?.maxConcurrency ?? 2,
      extraArgs: body.draft?.extraArgs ?? existing?.extraArgs,
      env: body.draft?.env ?? existing?.env,
      customCli:
        body.draft?.customCli !== undefined ? body.draft.customCli : existing?.customCli,
      enabled: true,
      health: existing?.health ?? { status: 'missing' },
    };

    if (!targetProfile.executablePath) {
      return reply.code(400).send({ error: '请先填写可执行文件路径或命令名' });
    }

    const testId = `probe_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`;
    const scratchDir = path.join(db.dataDir, 'tmp-probe', testId);
    await fs.promises.mkdir(scratchDir, { recursive: true });

    const prompt = body.prompt?.trim() || 'Reply with OK only.';
    const startMs = Date.now();
    const adapter = getAdapter(targetProfile.adapter);

    const nodeShim: TaskNode = {
      id: testId,
      kind: 'agent',
      title: targetProfile.name,
      taskType: 'test',
      promptTemplate: prompt,
      assignedProfileId: targetProfile.id,
      modelOverride: targetProfile.defaultModel,
      workspaceMode: 'isolated-dir',
      position: { x: 0, y: 0 },
    };

    const execShim: NodeExecution = {
      id: testId,
      runId: testId,
      nodeId: testId,
      round: 1,
      profileId: targetProfile.id,
      modelUsed: targetProfile.defaultModel,
      status: 'running',
      workspacePath: scratchDir,
      injectedSources: [],
      blockedSources: [],
      usage: {},
      logPath: path.join(scratchDir, 'test.log'),
      startedAt: new Date().toISOString(),
    };

    try {
      if (adapter.runSimulated) {
        const res = await adapter.runSimulated(
          { profile: targetProfile, node: nodeShim, execution: execShim, prompt },
          () => {},
          new AbortController().signal
        );
        return {
          ok: res.exitCode === 0,
          exitCode: res.exitCode,
          timedOut: false,
          durationMs: Date.now() - startMs,
          command: 'mock',
          args: [] as string[],
          outputText: res.outputText.trim().slice(0, 2000),
          stdoutTail: res.outputText.trim().slice(0, 2000),
          stderrTail: '',
        };
      }

      const spec = await adapter.buildInvocation({
        profile: targetProfile,
        node: nodeShim,
        execution: execShim,
        prompt,
      });

      const stdoutLines: string[] = [];
      const stderrLines: string[] = [];
      let outputText = '';

      const proc = spawnCliProcess(
        spec,
        (line) => {
          stdoutLines.push(line);
          if (stdoutLines.length > 80) stdoutLines.shift();
          const ev = adapter.parseLine(line, { runId: testId, nodeId: testId }, targetProfile);
          if (ev?.type === 'text_delta' && typeof ev.payload.text === 'string') {
            outputText += ev.payload.text;
          } else if (
            ev?.type === 'completed' &&
            typeof ev.payload.resultText === 'string' &&
            ev.payload.resultText.length > outputText.length
          ) {
            outputText = ev.payload.resultText;
          }
        },
        (errLine) => {
          stderrLines.push(errLine);
          if (stderrLines.length > 40) stderrLines.shift();
        },
        { timeoutMs: 20_000 }
      );

      const { exitCode, timedOut } = await proc.promise;
      for (const tmp of spec.tempFilesToCleanup) {
        void fs.promises.rm(tmp, { force: true });
      }

      return {
        ok: exitCode === 0 && !timedOut,
        exitCode,
        timedOut,
        durationMs: Date.now() - startMs,
        command: spec.command,
        args: spec.args,
        outputText: outputText.trim().slice(0, 2000),
        stdoutTail: stdoutLines.join('\n').trim().slice(0, 2000),
        stderrTail: stderrLines.join('\n').trim().slice(0, 2000),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        exitCode: null,
        timedOut: false,
        durationMs: Date.now() - startMs,
        command: targetProfile.executablePath,
        args: [] as string[],
        outputText: '',
        stdoutTail: '',
        stderrTail: msg,
      };
    } finally {
      await fs.promises.rm(scratchDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  app.get('/api/playbooks', async () => ({
    playbooks: PLAYBOOK_TEMPLATES,
    contextPresets: Object.values(HUMAN_CONTEXT_PRESETS),
  }));

  app.post('/api/playbooks/build', async (req) => {
    const body = z
      .object({
        playbookId: z.enum(['dual-blind', 'build-blind-review', 'decompose-dispatch']),
        goal: z.string().min(1),
        repoRoot: z.string().optional(),
        overrides: z
          .object({
            agentA: z.string().optional(),
            agentB: z.string().optional(),
            aggregator: z.string().optional(),
            reviewer: z.string().optional(),
            maxRounds: z.number().int().min(1).max(10).optional(),
          })
          .optional(),
      })
      .parse(req.body);

    const graph = buildPlaybookGraph({
      playbookId: body.playbookId,
      goal: body.goal,
      repoRoot: body.repoRoot ?? repoRoot,
      profiles: db.listAgentProfiles(),
      overrides: body.overrides,
    });
    return { graph };
  });

  app.post('/api/decompose', async (req) => {
    const body = z
      .object({
        goal: z.string().min(1),
        plannerProfileId: z.string().optional(),
        skillId: z.string().optional(),
        repoRoot: z.string().optional(),
      })
      .parse(req.body);

    const profiles = db.listAgentProfiles();
    const plannerProfile =
      profiles.find((p) => p.id === body.plannerProfileId) ??
      profiles.find((p) => p.adapter === 'mock') ??
      profiles[0];

    const skill = body.skillId ? db.getSkill(body.skillId) : undefined;
    const allSkills = db.listSkills();

    const result = await decomposeGoal({
      goal: body.goal,
      repoRoot: body.repoRoot ?? repoRoot,
      plannerProfile,
      availableProfiles: profiles,
      skill,
      allSkills,
    });

    return result;
  });

  app.get('/api/skills', async () => ({
    skills: db.listSkills(),
  }));

  app.post('/api/skills/compile', async (req) => {
    const body = z
      .object({
        name: z.string().min(1),
        description: z.string().optional(),
        triggerKeywords: z.array(z.string()).default([]),
        autoRunMode: z.enum(['assisted', 'auto']).default('assisted'),
        graph: WorkflowGraphSchema,
      })
      .parse(req.body);

    const skill = await compileSkillFromGraph({
      dataDir: db.dataDir,
      name: body.name,
      description: body.description,
      triggerKeywords: body.triggerKeywords,
      autoRunMode: body.autoRunMode,
      graph: body.graph,
    });
    db.upsertSkill(skill);
    return { skill };
  });

  app.patch('/api/skills/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const existing = db.getSkill(id);
    if (!existing) return reply.code(404).send({ error: 'Skill not found' });
    const patch = z
      .object({
        name: z.string().trim().min(1).optional(),
        description: z.string().optional(),
        triggerKeywords: z.array(z.string()).optional(),
        autoRunMode: z.enum(['assisted', 'auto']).optional(),
        decompositionGuide: z.string().optional(),
      })
      .parse(req.body);
    const updated: DispatchSkill = {
      ...existing,
      ...patch,
      id: existing.id,
      updatedAt: new Date().toISOString(),
    };
    db.upsertSkill(updated);
    return { skill: updated };
  });

  app.delete('/api/skills/:id', async (req) => {
    const { id } = req.params as { id: string };
    db.deleteSkill(id);
    return { ok: true };
  });

  app.get('/api/runs', async () => ({
    runs: db.listRuns(),
  }));

  app.get('/api/runs/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const run = db.getRun(id);
    if (!run) return reply.code(404).send({ error: 'Run not found' });
    return {
      run,
      executions: db.listNodeExecutions(id),
      artifacts: db.listArtifacts(id),
      approvals: db.listApprovals(id),
    };
  });

  app.post('/api/runs', async (req) => {
    const body = z
      .object({
        goal: z.string().min(1),
        graph: WorkflowGraphSchema,
        projectId: z.string().optional(),
      })
      .parse(req.body);

    const run = await engine.startRun(body.graph, body.goal, {
      ...(body.projectId ? { projectId: body.projectId } : {}),
    });
    return { run };
  });

  app.post('/api/runs/:id/cancel', async (req, reply) => {
    const { id } = req.params as { id: string };
    const run = await engine.cancelRun(id);
    if (!run) return reply.code(404).send({ error: 'Run not found' });
    return { run };
  });

  app.get('/api/runs/:id/events', async (req, reply) => {
    const { id } = req.params as { id: string };
    const run = db.getRun(id);
    if (!run) return reply.code(404).send({ error: 'Run not found' });

    const query = req.query as {
      nodeId?: string;
      includeTextDeltas?: string;
      limit?: string;
    };
    const parsedLimit = query.limit ? Number(query.limit) : undefined;
    const events = db.listAuditEvents(id, {
      nodeId: query.nodeId || undefined,
      includeTextDeltas: query.includeTextDeltas === 'true',
      limit: parsedLimit && Number.isFinite(parsedLimit) ? parsedLimit : undefined,
    });
    return { events };
  });

  app.post('/api/runs/:id/nodes/:nodeId/cancel', async (req, reply) => {
    const { id, nodeId } = req.params as { id: string; nodeId: string };
    const execution = await engine.cancelNode(id, nodeId);
    if (!execution) return reply.code(404).send({ error: 'Node execution not found' });
    return { execution };
  });

  app.post('/api/runs/:id/nodes/:nodeId/mark-passed', async (req, reply) => {
    const { id, nodeId } = req.params as { id: string; nodeId: string };
    const result = await engine.markNodePassed(id, nodeId);
    if (!result) return reply.code(404).send({ error: 'Run or node execution not found' });
    return result;
  });

  app.delete('/api/runs/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const run = db.getRun(id);
    if (!run) return reply.code(404).send({ error: 'Run not found' });

    if (run.status === 'running' || run.status === 'paused_for_approval') {
      await engine.cancelRun(id);
    }
    await engine.workspaceMgr.cleanupRunWorktrees(run.graph.repoRoot, id);
    db.deleteRun(id);

    if (id && !/[\\/]/.test(id) && id !== '.' && id !== '..') {
      const runDir = path.join(db.dataDir, 'runs', id);
      await fs.promises.rm(runDir, { recursive: true, force: true }).catch(() => {});
    }
    return { ok: true, id };
  });

  app.get('/api/approvals', async () => ({
    approvals: db.listApprovals(),
  }));

  app.post('/api/approvals/:id/resolve', async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = z
      .object({
        status: z.enum(['approved', 'rejected']),
        resolutionNote: z.string().optional(),
      })
      .parse(req.body);
    const updated = await engine.resolveApproval(id, body);
    if (!updated) return reply.code(404).send({ error: 'Approval item not found' });
    return { approval: updated };
  });

  // ─── Project-Scoped Workflows (DAG driving Live Sessions) ─────────────────

  app.get('/api/projects/:id/runs', async (req, reply) => {
    const { id } = req.params as { id: string };
    const project = db.getProject(id);
    if (!project) return reply.code(404).send({ error: 'Project not found' });

    const runs = db.listRunsByProject(id);
    const executionsByRun: Record<string, NodeExecution[]> = {};
    const approvals: ApprovalItem[] = [];
    for (const r of runs) {
      executionsByRun[r.id] = db.listNodeExecutions(r.id);
      approvals.push(...db.listApprovals(r.id));
    }
    approvals.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return { runs, executionsByRun, approvals };
  });

  app.post('/api/projects/:id/workflows/start', async (req, reply) => {
    const { id } = req.params as { id: string };
    const project = db.getProject(id);
    if (!project) return reply.code(404).send({ error: 'Project not found' });

    const body = z
      .object({
        mode: z.enum(['playbook', 'decompose', 'custom']).default('playbook'),
        playbookId: z
          .enum(['dual-blind', 'build-blind-review', 'decompose-dispatch'])
          .optional(),
        goal: z.string().min(1),
        plannerProfileId: z.string().optional(),
        skillId: z.string().optional(),
        overrides: z
          .object({
            agentA: z.string().optional(),
            agentB: z.string().optional(),
            aggregator: z.string().optional(),
            reviewer: z.string().optional(),
            maxRounds: z.number().int().min(1).max(10).optional(),
          })
          .optional(),
        graph: WorkflowGraphSchema.optional(),
      })
      .parse(req.body);

    const profiles = db.listAgentProfiles();
    let graph: WorkflowGraph;

    if (body.mode === 'custom' && body.graph) {
      graph = { ...body.graph, repoRoot: project.repoRoot };
    } else if (body.mode === 'decompose' || body.playbookId === 'decompose-dispatch') {
      const plannerProfile =
        profiles.find((p) => p.id === body.plannerProfileId) ??
        profiles.find((p) => p.adapter === 'mock') ??
        profiles[0];
      const skill = body.skillId ? db.getSkill(body.skillId) : undefined;
      const res = await decomposeGoal({
        goal: body.goal,
        repoRoot: project.repoRoot,
        plannerProfile,
        availableProfiles: profiles,
        skill,
        allSkills: db.listSkills(),
      });
      graph = res.graph;
    } else {
      graph = buildPlaybookGraph({
        playbookId: body.playbookId ?? 'dual-blind',
        goal: body.goal,
        repoRoot: project.repoRoot,
        profiles,
        overrides: body.overrides,
      });
    }

    if (graph.nodes.length === 0) {
      return reply.code(400).send({ error: '工作流节点不能为空' });
    }

    const run = await engine.startRun(graph, body.goal, { projectId: project.id });
    const sessionIds = new Set(Object.values(run.nodeSessionIds ?? {}));
    const sessions = db.listSessions(project.id).filter((s) => sessionIds.has(s.id));
    return { run, sessions };
  });

  app.post('/api/projects/:id/workflows/run-canvas', async (req, reply) => {
    const { id } = req.params as { id: string };
    const project = db.getProject(id);
    if (!project) return reply.code(404).send({ error: 'Project not found' });

    const body = z
      .object({
        goal: z.string().min(1),
        sessionIds: z.array(z.string()).optional(),
        nodePrompts: z.record(z.string()).optional(),
      })
      .parse(req.body);

    const allSessions = db.listSessions(project.id);
    let targetSessions: CliSession[];
    if (body.sessionIds && body.sessionIds.length > 0) {
      const wantSet = new Set(body.sessionIds);
      targetSessions = allSessions.filter((s) => wantSet.has(s.id));
    } else {
      const freeSessions = allSessions.filter(
        (s) => !s.workflowRunId || s.workflowBinding === 'borrowed'
      );
      targetSessions = freeSessions.length > 0 ? freeSessions : allSessions;
    }

    if (targetSessions.length === 0) {
      return reply.code(400).send({ error: '画布中没有可运行的 CLI 会话' });
    }
    if (targetSessions.some((s) => s.status === 'running')) {
      return reply.code(400).send({ error: '目标会话中有正在运行的 CLI，请先等待完成或中止' });
    }

    const targetIds = new Set(targetSessions.map((s) => s.id));
    const edges: ContextEdge[] = [];
    for (const target of targetSessions) {
      for (const ctx of target.mountedContexts) {
        if (ctx.kind !== 'cli' || !ctx.sourceSessionId || !ctx.enabled) continue;
        if (!targetIds.has(ctx.sourceSessionId) || ctx.sourceSessionId === target.id) continue;
        edges.push({
          id: `e_${ctx.sourceSessionId}_${target.id}_${ctx.id}`,
          sourceNodeId: ctx.sourceSessionId,
          targetNodeId: target.id,
          edgeKind: 'context_flow',
          policy: humanPresetKeyToPolicy('conclusion_on_done'),
        });
      }
    }

    // Kahn's topological sort to reject cyclic canvas links before starting
    const inDegree = new Map<string, number>();
    const adj = new Map<string, string[]>();
    for (const s of targetSessions) {
      inDegree.set(s.id, 0);
      adj.set(s.id, []);
    }
    for (const e of edges) {
      adj.get(e.sourceNodeId)?.push(e.targetNodeId);
      inDegree.set(e.targetNodeId, (inDegree.get(e.targetNodeId) ?? 0) + 1);
    }
    const queue = targetSessions.filter((s) => (inDegree.get(s.id) ?? 0) === 0).map((s) => s.id);
    let visited = 0;
    while (queue.length > 0) {
      const curr = queue.shift()!;
      visited++;
      for (const next of adj.get(curr) ?? []) {
        const deg = (inDegree.get(next) ?? 1) - 1;
        inDegree.set(next, deg);
        if (deg === 0) queue.push(next);
      }
    }
    if (visited < targetSessions.length) {
      return reply
        .code(400)
        .send({ error: '画布连线存在循环依赖，请先断开环路后再自动运行' });
    }

    const existingNodeSessionIds: Record<string, string> = {};
    const nodes: TaskNode[] = targetSessions.map((s) => {
      existingNodeSessionIds[s.id] = s.id;
      const customPrompt = body.nodePrompts?.[s.id]?.trim();
      const hasUpstream = edges.some((e) => e.targetNodeId === s.id);
      return {
        id: s.id,
        kind: hasUpstream ? 'aggregator' : 'agent',
        title: s.title,
        taskType: hasUpstream ? 'synthesis' : 'agent',
        promptTemplate:
          customPrompt ||
          (hasUpstream
            ? `你担任「${s.title}」，请综合上游注入的结论完成你的职责：\n\n${body.goal}`
            : `你担任「${s.title}」，请独立完成以下任务并给出清晰结论：\n\n${body.goal}`),
        assignedProfileId: s.profileId,
        modelOverride: s.modelOverride,
        workspaceMode: s.workspaceMode,
        position: s.position,
      };
    });

    const now = new Date().toISOString();
    const graph: WorkflowGraph = {
      id: `graph_canvas_${Date.now().toString(36)}`,
      name: `画布工作流 (${targetSessions.length} 节点)`,
      description: body.goal,
      repoRoot: project.repoRoot,
      nodes,
      edges,
      globalStopLoss: { maxRounds: 2, maxBudgetUsd: 5, onExceed: 'pause_for_human' },
      createdAt: now,
      updatedAt: now,
    };

    const run = await engine.startRun(graph, body.goal, {
      projectId: project.id,
      existingNodeSessionIds,
    });
    return { run };
  });

  // ─── Local Filesystem Directory Picker & Browser ─────────────────────────

  app.get('/api/fs/list-directories', async (req) => {
    const query = req.query as { path?: string; includeHidden?: string };
    const includeHidden =
      query.includeHidden === '1' || query.includeHidden === 'true';
    return await listDirectories(query.path, repoRoot, includeHidden);
  });

  app.post('/api/fs/pick-directory', async (req, reply) => {
    const body = z
      .object({
        initialPath: z.string().optional(),
        title: z.string().optional(),
      })
      .optional()
      .default({})
      .parse(req.body);

    try {
      return await pickNativeDirectory(body.initialPath || repoRoot, body.title);
    } catch (err) {
      const code = (err as { code?: string } | null)?.code;
      if (code === 'PICKER_BUSY') {
        return reply
          .code(409)
          .send({ error: '文件夹选择窗口已打开，请先完成或取消当前选择' });
      }
      return reply
        .code(500)
        .send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // ─── Projects & Multi-CLI Live Sessions ───────────────────────────────────

  app.get('/api/projects', async () => {
    db.ensureDefaultProject(repoRoot);
    const projects: ProjectWithSessions[] = db.listProjects().map((proj) => {
      const sessions = db.listSessions(proj.id).map((s) => ({
        ...s,
        lastAssistantPreview: db.getLatestAssistantPreview(s.id),
      }));
      return { ...proj, sessions };
    });
    return { projects };
  });

  app.post('/api/projects', async (req) => {
    const body = z
      .object({
        name: z.string().min(1),
        repoRoot: z.string().default('.'),
        initialProfileId: z.string().optional(),
      })
      .parse(req.body);

    const now = new Date().toISOString();
    const project: WorkspaceProject = {
      id: `proj_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
      name: body.name.trim(),
      repoRoot: body.repoRoot.trim() || '.',
      expanded: true,
      createdAt: now,
      updatedAt: now,
    };
    db.upsertProject(project);

    const profiles = db.listAgentProfiles();
    const chosenProfile =
      (body.initialProfileId ? db.getAgentProfile(body.initialProfileId) : undefined) ??
      profiles.find((p) => p.health.status === 'ready' && p.adapter !== 'mock') ??
      profiles.find((p) => p.health.status === 'ready') ??
      profiles[0];

    const createdSessions: CliSession[] = [];
    if (chosenProfile) {
      const session: CliSession = {
        id: `cli_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
        projectId: project.id,
        title: `${chosenProfile.name} 1`,
        profileId: chosenProfile.id,
        modelOverride: chosenProfile.defaultModel,
        workspaceMode: 'project-dir',
        blackboardMode: 'off',
        blackboardAccess: 'propose',
        status: 'idle',
        maxContextTokens: 200000,
        selfTokens: 0,
        position: { x: 48, y: 64 },
        mountedContexts: [],
        createdAt: now,
        updatedAt: now,
      };
      db.upsertSession(session);
      createdSessions.push(session);
    }

    return { project: { ...project, sessions: createdSessions } };
  });

  app.patch('/api/projects/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const existing = db.getProject(id);
    if (!existing) return reply.code(404).send({ error: 'Project not found' });

    const body = z
      .object({
        name: z.string().trim().min(1).optional(),
        repoRoot: z.string().optional(),
        expanded: z.boolean().optional(),
      })
      .parse(req.body);

    const updated: WorkspaceProject = {
      ...existing,
      ...(body.name !== undefined ? { name: body.name.trim() } : {}),
      ...(body.repoRoot !== undefined ? { repoRoot: body.repoRoot.trim() || '.' } : {}),
      ...(body.expanded !== undefined ? { expanded: body.expanded } : {}),
      updatedAt: new Date().toISOString(),
    };
    db.upsertProject(updated);
    return { project: updated };
  });

  app.delete('/api/projects/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const existing = db.getProject(id);
    if (!existing) return reply.code(404).send({ error: 'Project not found' });

    for (const s of db.listSessions(id)) {
      await acpManager.closeSession(s.id);
      await ptyManager.disposeSession(s.id);
      if (s.status === 'running') {
        await sessionEngine.stopSession(s.id);
      }
      const sessDir = path.join(db.dataDir, 'sessions', s.id);
      await fs.promises.rm(sessDir, { recursive: true, force: true }).catch(() => {});
    }
    db.deleteProject(id);
    return { ok: true, id };
  });

  app.post('/api/projects/:id/sessions', async (req, reply) => {
    const { id: projectId } = req.params as { id: string };
    const project = db.getProject(projectId);
    if (!project) return reply.code(404).send({ error: 'Project not found' });

    const body = z
      .object({
        profileId: z.string().min(1),
        title: z.string().optional(),
        modelOverride: z.string().optional(),
        workspaceMode: z
          .enum(['project-dir', 'git-worktree', 'isolated-dir', 'shared-readonly'])
          .optional(),
        position: z.object({ x: z.number(), y: z.number() }).optional(),
      })
      .parse(req.body);

    const profile = db.getAgentProfile(body.profileId);
    if (!profile) return reply.code(404).send({ error: 'Agent profile not found' });

    const siblings = db.listSessions(projectId);
    const sameEngineCount = siblings.filter((s) => s.profileId === profile.id).length;
    const now = new Date().toISOString();

    const session: CliSession = {
      id: `cli_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
      projectId,
      title: body.title?.trim() || `${profile.name} ${sameEngineCount + 1}`,
      profileId: profile.id,
      modelOverride: body.modelOverride?.trim() || profile.defaultModel,
      workspaceMode: body.workspaceMode ?? 'project-dir',
      blackboardMode: 'off',
      blackboardAccess: 'propose',
      status: 'idle',
      maxContextTokens: 200000,
      selfTokens: 0,
      position: body.position ?? {
        x: 48 + (siblings.length % 3) * 320,
        y: 64 + Math.floor(siblings.length / 3) * 180,
      },
      mountedContexts: [],
      createdAt: now,
      updatedAt: now,
    };

    db.upsertSession(session);
    return { session };
  });

  app.get('/api/sessions/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const session = db.getSession(id);
    if (!session) return reply.code(404).send({ error: 'Session not found' });
    return {
      session,
      messages: db.listSessionMessages(id),
    };
  });

  app.patch('/api/sessions/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const existing = db.getSession(id);
    if (!existing) return reply.code(404).send({ error: 'Session not found' });

    const body = z
      .object({
        title: z.string().trim().min(1).optional(),
        profileId: z.string().optional(),
        modelOverride: z.string().nullable().optional(),
        workspaceMode: z
          .enum(['project-dir', 'git-worktree', 'isolated-dir', 'shared-readonly'])
          .optional(),
        permissionMode: PermissionModeSchema.nullable().optional(),
        blackboardMode: BlackboardModeSchema.optional(),
        blackboardAccess: BlackboardAccessSchema.optional(),
        position: z.object({ x: z.number(), y: z.number() }).optional(),
        maxContextTokens: z.number().int().min(8000).max(4_000_000).optional(),
        detachWorkflow: z.boolean().optional(),
      })
      .parse(req.body);

    if (body.detachWorkflow === true && existing.status === 'running') {
      return reply.code(400).send({ error: '运行中的会话无法解除工作流关联，请先中止' });
    }

    const workspaceModeChanged =
      body.workspaceMode !== undefined && body.workspaceMode !== existing.workspaceMode;
    const workspaceOverrideRequested = body.workspaceMode !== undefined;

    const updated: CliSession = {
      ...existing,
      ...(body.title !== undefined ? { title: body.title.trim() } : {}),
      ...(body.profileId !== undefined ? { profileId: body.profileId } : {}),
      ...(body.modelOverride !== undefined
        ? { modelOverride: body.modelOverride ?? undefined }
        : {}),
      ...(body.workspaceMode !== undefined ? { workspaceMode: body.workspaceMode } : {}),
      ...(workspaceOverrideRequested ? { customWorkspacePath: undefined } : {}),
      ...(body.permissionMode !== undefined
        ? { permissionMode: body.permissionMode ?? undefined }
        : {}),
      ...(body.blackboardMode !== undefined ? { blackboardMode: body.blackboardMode } : {}),
      ...(body.blackboardAccess !== undefined ? { blackboardAccess: body.blackboardAccess } : {}),
      ...(body.position !== undefined ? { position: body.position } : {}),
      ...(body.maxContextTokens !== undefined
        ? { maxContextTokens: body.maxContextTokens }
        : {}),
      ...(body.detachWorkflow === true
        ? {
            workflowRunId: undefined,
            workflowNodeId: undefined,
            workflowRole: undefined,
            workflowNodeStatus: undefined,
            workflowBinding: undefined,
            customWorkspacePath: undefined,
          }
        : {}),
      updatedAt: new Date().toISOString(),
    };
    db.upsertSession(updated);
    sessionEngine.emit('session:update', updated);

    const prof = db.getAgentProfile(updated.profileId);
    const effectivePerm = resolveEffectivePermissionMode(updated, prof);
    acpManager.setAutoApprove(id, effectivePerm === 'auto-approve');

    if (effectivePerm === 'auto-approve' && updated.pendingPermission) {
      try {
        await sessionEngine.resolvePermission(id, updated.pendingPermission.id, null, {
          approveAllForSession: true,
        });
      } catch {
        // ignore if already expired
      }
    }

    const wasBbOff = (existing.blackboardMode ?? 'off') === 'off';
    const isBbOff = (updated.blackboardMode ?? 'off') === 'off';
    const hadCustomWs = Boolean(existing.customWorkspacePath?.trim());
    const clearedCustomWs = (workspaceOverrideRequested || body.detachWorkflow === true) && hadCustomWs;
    if (workspaceModeChanged || wasBbOff !== isBbOff || clearedCustomWs) {
      await acpManager.closeSession(id);
    } else if (body.modelOverride !== undefined && body.modelOverride) {
      void acpManager.setModel(id, body.modelOverride);
    }

    if (updated.title !== existing.title) {
      for (const sibling of db.listSessions(updated.projectId)) {
        if (sibling.id === updated.id) continue;
        let changed = false;
        const nextMounts = sibling.mountedContexts.map((c) => {
          if (c.kind === 'cli' && c.sourceSessionId === updated.id && c.title === existing.title) {
            changed = true;
            return { ...c, title: updated.title };
          }
          return c;
        });
        if (changed) {
          const syncedSibling: CliSession = {
            ...sibling,
            mountedContexts: nextMounts,
            updatedAt: new Date().toISOString(),
          };
          db.upsertSession(syncedSibling);
          sessionEngine.emit('session:update', syncedSibling);
        }
      }
    }

    return { session: db.getSession(id) ?? updated };
  });

  app.delete('/api/sessions/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const existing = db.getSession(id);
    if (!existing) return reply.code(404).send({ error: 'Session not found' });

    await acpManager.closeSession(id);
    await ptyManager.disposeSession(id);
    if (existing.status === 'running') {
      await sessionEngine.stopSession(id);
    }
    db.deleteSession(id);
    if (id && !/[\\/]/.test(id) && id !== '.' && id !== '..') {
      const sessDir = path.join(db.dataDir, 'sessions', id);
      await fs.promises.rm(sessDir, { recursive: true, force: true }).catch(() => {});
    }
    return { ok: true, id };
  });

  app.post('/api/sessions/:id/messages', async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = z.object({ content: z.string().min(1) }).parse(req.body);
    try {
      const result = await sessionEngine.sendMessage(id, body.content);
      return result;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return reply.code(msg.includes('not found') ? 404 : 400).send({ error: msg });
    }
  });

  app.post('/api/sessions/:id/stop', async (req, reply) => {
    const { id } = req.params as { id: string };
    const session = await sessionEngine.stopSession(id);
    if (!session) return reply.code(404).send({ error: 'Session not found' });
    return { session };
  });

  app.post('/api/sessions/:id/permissions/:reqId', async (req, reply) => {
    const { id, reqId } = req.params as { id: string; reqId: string };
    const body = z
      .object({
        optionId: z.string().nullable().optional(),
        approveAllForSession: z.boolean().optional(),
      })
      .optional()
      .parse(req.body);
    try {
      const session = await sessionEngine.resolvePermission(id, reqId, body?.optionId ?? null, {
        approveAllForSession: body?.approveAllForSession,
      });
      if (!session) return reply.code(404).send({ error: 'Session not found' });
      return { session };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return reply.code(400).send({ error: msg });
    }
  });

  app.delete('/api/sessions/:id/messages', async (req, reply) => {
    const { id } = req.params as { id: string };
    const existing = db.getSession(id);
    if (!existing) return reply.code(404).send({ error: 'Session not found' });
    if (existing.status === 'running') {
      await sessionEngine.stopSession(id);
    }
    await acpManager.closeSession(id);
    db.clearSessionMessages(id);
    const updated: CliSession = {
      ...existing,
      selfTokens: 0,
      lastReportedInputTokens: undefined,
      lastReportedOutputTokens: undefined,
      lastReportedContextSize: undefined,
      lastTurnMountedTokens: undefined,
      lastCompactedAt: undefined,
      contextCompactedPendingRefresh: undefined,
      nativeConversationId: undefined,
      pendingPermission: undefined,
      status: 'idle',
      activeStep: undefined,
      runningSince: undefined,
      updatedAt: new Date().toISOString(),
    };
    db.upsertSession(updated);
    sessionEngine.emit('session:update', updated);
    return { session: db.getSession(id) ?? updated };
  });

  app.post('/api/sessions/:id/pty/start', async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = z
      .object({
        cols: z.number().int().min(20).max(400).optional(),
        rows: z.number().int().min(5).max(160).optional(),
      })
      .optional()
      .parse(req.body);
    try {
      const result = await ptyManager.start(id, body);
      return result;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return reply.code(msg.includes('not found') ? 404 : 400).send({ error: msg });
    }
  });

  app.post('/api/sessions/:id/pty/stop', async (req, reply) => {
    const { id } = req.params as { id: string };
    const existing = db.getSession(id);
    if (!existing) return reply.code(404).send({ error: 'Session not found' });
    await acpManager.closeSession(id);
    await ptyManager.stop(id);
    return { ok: true, id };
  });

  app.post('/api/sessions/:id/pty/restart', async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = z
      .object({
        cols: z.number().int().min(20).max(400).optional(),
        rows: z.number().int().min(5).max(160).optional(),
      })
      .optional()
      .parse(req.body);
    try {
      const result = await ptyManager.restart(id, body);
      return result;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return reply.code(msg.includes('not found') ? 404 : 400).send({ error: msg });
    }
  });

  app.post('/api/sessions/:id/pty/inject', async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = z
      .object({
        prompt: z.string().optional(),
      })
      .optional()
      .parse(req.body);
    try {
      const result = await ptyManager.injectContextAndPrompt(id, body?.prompt);
      return result;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return reply.code(msg.includes('not found') ? 404 : 400).send({ error: msg });
    }
  });

  app.get('/api/sessions/:id/pty/transcript', async (req, reply) => {
    const { id } = req.params as { id: string };
    const existing = db.getSession(id);
    if (!existing) return reply.code(404).send({ error: 'Session not found' });
    return {
      sessionId: id,
      state: existing.ptyState ?? 'stopped',
      transcript: ptyManager.getPlainTranscript(id),
    };
  });

  app.get('/api/sessions/:id/messages/:msgId/log', async (req, reply) => {
    const { id, msgId } = req.params as { id: string; msgId: string };
    const msg = db.listSessionMessages(id).find((m) => m.id === msgId);
    if (!msg) return reply.code(404).send({ error: 'Message not found' });
    if (!msg.rawLogPath) {
      return { exists: false, content: '', truncated: false };
    }

    const dataRoot = path.resolve(db.dataDir);
    const resolvedLog = path.resolve(msg.rawLogPath);
    if (!resolvedLog.startsWith(`${dataRoot}${path.sep}`)) {
      return reply.code(403).send({ error: 'Forbidden log path' });
    }

    try {
      const raw = await fs.promises.readFile(resolvedLog, 'utf8');
      const MAX_CHARS = 32768;
      if (raw.length > MAX_CHARS) {
        return {
          exists: true,
          content: raw.slice(-MAX_CHARS),
          truncated: true,
        };
      }
      return { exists: true, content: raw, truncated: false };
    } catch {
      return { exists: false, content: '', truncated: false };
    }
  });

  app.post('/api/sessions/:id/contexts', async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = z
      .object({
        kind: z.enum(['cli', 'text', 'file']),
        sourceSessionId: z.string().optional(),
        filePath: z.string().optional(),
        title: z.string().optional(),
        syncMode: z.enum(['latest', 'snapshot']).optional(),
        content: z.string().optional(),
      })
      .parse(req.body);

    try {
      const session = await sessionEngine.mountContext(id, body);
      return { session };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return reply.code(400).send({ error: msg });
    }
  });

  app.patch('/api/sessions/:id/contexts/:ctxId', async (req, reply) => {
    const { id, ctxId } = req.params as { id: string; ctxId: string };
    const session = db.getSession(id);
    if (!session) return reply.code(404).send({ error: 'Session not found' });

    const ctx = session.mountedContexts.find((c) => c.id === ctxId);
    if (!ctx) return reply.code(404).send({ error: 'Context item not found' });

    const body = z
      .object({
        enabled: z.boolean().optional(),
        syncMode: z.enum(['latest', 'snapshot']).optional(),
        title: z.string().optional(),
        content: z.string().optional(),
      })
      .parse(req.body);

    if (body.enabled !== undefined) ctx.enabled = body.enabled;
    if (body.syncMode !== undefined) ctx.syncMode = body.syncMode;
    if (body.title !== undefined) ctx.title = body.title.trim() || ctx.title;
    if (body.content !== undefined) ctx.content = body.content;

    session.updatedAt = new Date().toISOString();
    db.upsertSession(session);
    return { session };
  });

  app.delete('/api/sessions/:id/contexts/:ctxId', async (req, reply) => {
    const { id, ctxId } = req.params as { id: string; ctxId: string };
    const session = db.getSession(id);
    if (!session) return reply.code(404).send({ error: 'Session not found' });

    session.mountedContexts = session.mountedContexts.filter((c) => c.id !== ctxId);
    session.updatedAt = new Date().toISOString();
    db.upsertSession(session);
    return { session };
  });

  // ─── Project Blackboard (BLACKBOARD.md + MCP RPC) ─────────────────────────

  app.get('/api/projects/:id/blackboard', async (req, reply) => {
    const { id } = req.params as { id: string };
    const project = db.getProject(id);
    if (!project) return reply.code(404).send({ error: 'Project not found' });

    const rawInfo = await blackboardService.readRawMarkdownFile(project);
    const entries = db.listBlackboardEntries(id);
    const proposals = db.listBlackboardProposals(id);
    const events = db.listBlackboardEvents(id, 100);
    return {
      filePath: rawInfo.filePath,
      exists: rawInfo.exists,
      rawMarkdown: rawInfo.markdown,
      entries,
      proposals,
      events,
    };
  });

  app.put('/api/projects/:id/blackboard/entries', async (req, reply) => {
    const { id } = req.params as { id: string };
    const project = db.getProject(id);
    if (!project) return reply.code(404).send({ error: 'Project not found' });

    const body = z
      .object({
        key: z.string().min(1),
        title: z.string().optional(),
        summary: z.string().default(''),
        content: z.string().default(''),
        tags: z.array(z.string()).optional(),
        reducer: BlackboardReducerSchema.optional(),
        pinned: z.boolean().optional(),
        locked: z.boolean().optional(),
      })
      .parse(req.body);

    try {
      const entry = await blackboardService.upsertEntryManual(project, body);
      return { entry };
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.delete('/api/projects/:id/blackboard/entry', async (req, reply) => {
    const { id } = req.params as { id: string };
    const { key } = req.query as { key?: string };
    const project = db.getProject(id);
    if (!project) return reply.code(404).send({ error: 'Project not found' });
    if (!key || !key.trim()) return reply.code(400).send({ error: 'Missing key query parameter' });

    try {
      await blackboardService.deleteEntryManual(project, key);
      return { ok: true, key };
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/projects/:id/blackboard/revisions', async (req, reply) => {
    const { id } = req.params as { id: string };
    const { key } = req.query as { key?: string };
    const project = db.getProject(id);
    if (!project) return reply.code(404).send({ error: 'Project not found' });
    return { revisions: db.listBlackboardRevisions(id, key?.trim() || undefined) };
  });

  app.post('/api/projects/:id/blackboard/rollback', async (req, reply) => {
    const { id } = req.params as { id: string };
    const project = db.getProject(id);
    if (!project) return reply.code(404).send({ error: 'Project not found' });

    const body = z
      .object({
        key: z.string().min(1),
        version: z.number().int().min(1),
      })
      .parse(req.body);

    try {
      const entry = await blackboardService.rollbackEntry(project, body.key, body.version);
      return { entry };
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.put('/api/projects/:id/blackboard/raw', async (req, reply) => {
    const { id } = req.params as { id: string };
    const project = db.getProject(id);
    if (!project) return reply.code(404).send({ error: 'Project not found' });

    const body = z.object({ markdown: z.string() }).parse(req.body);
    try {
      const res = await blackboardService.saveRawMarkdownFile(project, body.markdown);
      return res;
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/projects/:id/blackboard/reload', async (req, reply) => {
    const { id } = req.params as { id: string };
    const project = db.getProject(id);
    if (!project) return reply.code(404).send({ error: 'Project not found' });

    try {
      const res = await blackboardService.reloadFromMarkdownFile(project);
      return res;
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/projects/:id/blackboard/proposals/:proposalId/resolve', async (req, reply) => {
    const { id, proposalId } = req.params as { id: string; proposalId: string };
    const project = db.getProject(id);
    if (!project) return reply.code(404).send({ error: 'Project not found' });

    const body = z
      .object({
        decision: z.enum(['accept', 'reject']),
        note: z.string().optional(),
      })
      .parse(req.body);

    try {
      const res = await blackboardService.resolveProposal(
        project,
        proposalId,
        body.decision,
        body.note
      );
      return res;
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/blackboard/rpc', async (req, reply) => {
    const authHeader = String(req.headers.authorization ?? '');
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    if (!token) {
      return reply.code(401).send({ ok: false, error: 'Missing Authorization Bearer token' });
    }

    const body = z
      .object({
        method: z.string().min(1),
        args: z.record(z.unknown()).optional().default({}),
      })
      .parse(req.body);

    const rpcRes = await blackboardService.handleAgentRpc(token, body.method, body.args);
    return rpcRes;
  });

  // Serve built web assets in production mode if present
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const webDist = path.resolve(currentDir, '../../web/dist');
  if (fs.existsSync(webDist)) {
    await app.register(fastifyStatic, { root: webDist, prefix: '/' });
  }

  app.addHook('onClose', async () => {
    await new Promise<void>((resolve) => ipcServer.close(() => resolve()));
    if (process.platform !== 'win32') {
      await fs.promises.rm(blackboardIpcPath, { force: true }).catch(() => {});
    }
    await sessionEngine.disposeAll();
    await acpManager.disposeAll();
    await ptyManager.disposeAll();
    db.close();
  });

  return { app, db, engine, sessionEngine, blackboardService, blackboardIpcPath };
}
