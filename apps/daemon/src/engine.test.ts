import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { AntigravityCliAdapter, ClaudeCodeAdapter } from '@agent-manager/adapters';
import {
  buildPlaybookGraph,
  computeContextBudgets,
  computeSessionContextUsage,
  getSessionSlashCommands,
  type CliSession,
  type SessionMessage,
} from '@agent-manager/shared';
import { AppDatabase } from './db.js';
import { WorkflowEngine } from './engine.js';
import { compileSkillFromGraph, decomposeGoal } from './planner.js';
import { PtyManager } from './pty-manager.js';
import { createServer } from './server.js';

async function waitForRunTerminal(db: AppDatabase, runId: string, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const run = db.getRun(runId);
    if (
      run &&
      (run.status === 'completed' ||
        run.status === 'paused_for_approval' ||
        run.status === 'failed' ||
        run.status === 'stopped_by_guard')
    ) {
      return run;
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Timed out waiting for run ${runId}`);
}

describe('Agent Manager Orchestrator Engine', () => {
  const tmpRoots: string[] = [];

  after(async () => {
    for (const dir of tmpRoots) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('enforces dual-blind isolation and converges artifacts after both upstream peers finish', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'am-test-blind-'));
    tmpRoots.push(tmpDir);

    const db = new AppDatabase(tmpDir);
    const engine = new WorkflowEngine(db);
    const profiles = db.listAgentProfiles();

    const graph = buildPlaybookGraph({
      playbookId: 'dual-blind',
      goal: '设计一个离线优先的笔记同步架构',
      repoRoot: tmpDir,
      profiles,
      overrides: {
        agentA: 'mock-default',
        agentB: 'mock-default',
        aggregator: 'mock-default',
      },
    });

    const run = await engine.startRun(graph, '设计一个离线优先的笔记同步架构');
    const finished = await waitForRunTerminal(db, run.id);
    assert.equal(finished.status, 'completed');

    const execs = db.listNodeExecutions(run.id);
    const execA = execs.find((e) => e.nodeId === 'blind_a')!;
    const execB = execs.find((e) => e.nodeId === 'blind_b')!;
    const execAgg = execs.find((e) => e.nodeId === 'aggregator')!;

    assert.equal(execA.injectedSources.length, 0);
    assert.ok(execA.blockedSources.some((s) => s.nodeId === 'blind_b'));
    assert.equal(execB.injectedSources.length, 0);
    assert.ok(execB.blockedSources.some((s) => s.nodeId === 'blind_a'));

    assert.equal(execAgg.injectedSources.length, 2);
    assert.ok(execAgg.briefPath);
    const briefContent = await fs.readFile(execAgg.briefPath!, 'utf8');
    assert.match(briefContent, /独立方案 A/);
    assert.match(briefContent, /独立方案 B/);

    db.close();
  });

  it('supports interactive decomposition -> user assignment -> Skill compilation -> auto-dispatch', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'am-test-skill-'));
    tmpRoots.push(tmpDir);

    const db = new AppDatabase(tmpDir);
    const profiles = db.listAgentProfiles();
    const mockPlanner = profiles.find((p) => p.adapter === 'mock')!;

    const first = await decomposeGoal({
      goal: '实现一个支持多人实时协作的文档编辑后端模块',
      repoRoot: tmpDir,
      plannerProfile: mockPlanner,
      availableProfiles: profiles,
    });

    assert.ok(first.graph.nodes.length >= 3);

    // Simulate user manually overriding agent & model assignments per subtask
    first.graph.nodes[0].assignedProfileId = 'claude-default';
    first.graph.nodes[0].modelOverride = 'opus';
    first.graph.nodes[1].assignedProfileId = 'opencode-default';
    first.graph.nodes[1].modelOverride = 'deepseek/deepseek-v4-pro';
    first.graph.nodes[2].assignedProfileId = 'zcode-default';

    const compiled = await compileSkillFromGraph({
      dataDir: tmpDir,
      name: '后端协作功能标准拆解指派',
      triggerKeywords: ['协作', '后端', '模块'],
      autoRunMode: 'auto',
      graph: first.graph,
    });
    db.upsertSkill(compiled);

    const skillMdStat = await fs.stat(compiled.markdownPath);
    assert.ok(skillMdStat.size > 50);
    const skillMdText = await fs.readFile(compiled.markdownPath, 'utf8');
    assert.match(skillMdText, /opus/);

    // New goal matching keywords automatically applies the compiled Skill, routing & model overrides!
    const second = await decomposeGoal({
      goal: '开发一个新的协作审批后端模块',
      repoRoot: tmpDir,
      plannerProfile: mockPlanner,
      availableProfiles: profiles,
      allSkills: db.listSkills(),
    });

    assert.equal(second.matchedSkill?.id, compiled.id);
    assert.equal(second.graph.nodes[0].assignedProfileId, 'claude-default');
    assert.equal(second.graph.nodes[0].modelOverride, 'opus');
    assert.equal(second.graph.nodes[1].assignedProfileId, 'opencode-default');
    assert.equal(second.graph.nodes[1].modelOverride, 'deepseek/deepseek-v4-pro');
    assert.equal(second.graph.nodes[2].assignedProfileId, 'zcode-default');
    assert.equal(second.graph.nodes[0].assignedBySkill, compiled.name);

    db.close();
  });

  it('triggers Stop-Loss approval after maxRounds in blind review loop and resumes on approval', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'am-test-stoploss-'));
    tmpRoots.push(tmpDir);

    const db = new AppDatabase(tmpDir);
    const engine = new WorkflowEngine(db);
    const profiles = db.listAgentProfiles();

    const graph = buildPlaybookGraph({
      playbookId: 'build-blind-review',
      goal: '重构支付网关幂等校验',
      repoRoot: tmpDir,
      profiles,
      overrides: {
        agentA: 'mock-default',
        reviewer: 'mock-default',
        maxRounds: 1,
      },
    });

    const run = await engine.startRun(graph, '重构支付网关幂等校验');
    const paused = await waitForRunTerminal(db, run.id);
    assert.equal(paused.status, 'paused_for_approval');

    const approvals = db.listApprovals(run.id);
    assert.equal(approvals.length, 1);
    assert.equal(approvals[0].reason, 'stop_loss_triggered');

    await engine.resolveApproval(approvals[0].id, {
      status: 'approved',
      resolutionNote: '风险可控，人工拍板放行',
    });

    const completed = await waitForRunTerminal(db, run.id);
    assert.equal(completed.status, 'completed');

    db.close();
  });

  it('supports Project -> Multi-CLI live chat sessions with mounted external contexts and transparent receipts', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'am-test-sessions-'));
    tmpRoots.push(tmpDir);

    const { app, db } = await createServer({ dataDir: tmpDir, repoRoot: tmpDir });

    const createProjRes = await app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: { name: 'demo-proj', repoRoot: tmpDir, initialProfileId: 'mock-default' },
    });
    assert.equal(createProjRes.statusCode, 200);
    const projBody = createProjRes.json() as {
      project: { id: string; sessions: Array<{ id: string }> };
    };
    const sessAId = projBody.project.sessions[0].id;

    const sessBRes = await app.inject({
      method: 'POST',
      url: `/api/projects/${projBody.project.id}/sessions`,
      payload: { profileId: 'mock-default', title: 'CLI B' },
    });
    const sessBId = (sessBRes.json() as { session: { id: string } }).session.id;

    const sessCRes = await app.inject({
      method: 'POST',
      url: `/api/projects/${projBody.project.id}/sessions`,
      payload: { profileId: 'mock-default', title: 'CLI C' },
    });
    const sessCId = (sessCRes.json() as { session: { id: string } }).session.id;

    // Send a message to A in complete isolation
    const sendARes = await app.inject({
      method: 'POST',
      url: `/api/sessions/${sessAId}/messages`,
      payload: { content: '给出存储层设计建议' },
    });
    assert.equal(sendARes.statusCode, 200);

    // Wait for A to finish
    const waitIdle = async (sid: string) => {
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        const s = db.getSession(sid);
        if (s && s.status === 'idle') return;
        await new Promise((r) => setTimeout(r, 60));
      }
      throw new Error(`Timed out waiting for session ${sid}`);
    };
    await waitIdle(sessAId);

    // Mount A onto B (leaving C isolated)
    const mountRes = await app.inject({
      method: 'POST',
      url: `/api/sessions/${sessBId}/contexts`,
      payload: { kind: 'cli', sourceSessionId: sessAId, syncMode: 'latest' },
    });
    assert.equal(mountRes.statusCode, 200);

    // Update maxContextTokens via PATCH and verify dynamic budget scaling
    const patchLimitRes = await app.inject({
      method: 'PATCH',
      url: `/api/sessions/${sessBId}`,
      payload: { maxContextTokens: 400000 },
    });
    assert.equal(patchLimitRes.statusCode, 200);
    assert.equal(db.getSession(sessBId)?.maxContextTokens, 400000);

    const budget200k = computeContextBudgets(200000);
    const budget400k = computeContextBudgets(400000);
    assert.ok(budget400k.historyMaxChars > budget200k.historyMaxChars);
    assert.ok(budget400k.mountedTotalChars > budget200k.mountedTotalChars);
    assert.ok(budget400k.fileReadChars > budget200k.fileReadChars);

    // Send message to B
    const sendBRes = await app.inject({
      method: 'POST',
      url: `/api/sessions/${sessBId}/messages`,
      payload: { content: '基于方案写出接口' },
    });
    assert.equal(sendBRes.statusCode, 200);
    await waitIdle(sessBId);

    const bDetailRes = await app.inject({ method: 'GET', url: `/api/sessions/${sessBId}` });
    const bDetail = bDetailRes.json() as {
      session: CliSession;
      messages: Array<{
        role: string;
        status: string;
        content: string;
        receipt?: { injected: Array<{ title: string }>; isolated: string[] };
      }>;
    };
    const bReply = bDetail.messages.find((m) => m.role === 'assistant');
    assert.ok(bReply);
    assert.equal(bReply.status, 'completed');
    assert.ok(bReply.content.length > 0);
    assert.equal(bReply.receipt?.injected.length, 1);
    assert.ok(bReply.receipt?.isolated.includes('CLI C'));

    assert.ok((bDetail.session.lastReportedInputTokens ?? 0) > 0);
    const usageAfterTurn = computeSessionContextUsage(bDetail.session);
    assert.equal(usageAfterTurn.source, 'reported');
    assert.equal(usageAfterTurn.totalTokens, bDetail.session.lastReportedInputTokens);

    // Clearing messages resets selfTokens & lastReportedInputTokens
    const clearBRes = await app.inject({
      method: 'DELETE',
      url: `/api/sessions/${sessBId}/messages`,
    });
    assert.equal(clearBRes.statusCode, 200);
    const clearedB = db.getSession(sessBId)!;
    assert.equal(clearedB.selfTokens, 0);
    assert.equal(clearedB.lastReportedInputTokens, undefined);

    // Renaming project and session updates titles & sibling mountedContext labels
    const renameProjRes = await app.inject({
      method: 'PATCH',
      url: `/api/projects/${projBody.project.id}`,
      payload: { name: 'renamed-demo-proj' },
    });
    assert.equal(renameProjRes.statusCode, 200);
    assert.equal(db.getProject(projBody.project.id)?.name, 'renamed-demo-proj');

    const renameSessARes = await app.inject({
      method: 'PATCH',
      url: `/api/sessions/${sessAId}`,
      payload: { title: 'Renamed CLI A' },
    });
    assert.equal(renameSessARes.statusCode, 200);
    assert.equal(db.getSession(sessAId)?.title, 'Renamed CLI A');
    assert.equal(
      db.getSession(sessBId)?.mountedContexts.find((c) => c.sourceSessionId === sessAId)?.title,
      'Renamed CLI A'
    );

    // Deleting A cascades to clean B's mountedContexts reference
    const delARes = await app.inject({ method: 'DELETE', url: `/api/sessions/${sessAId}` });
    assert.equal(delARes.statusCode, 200);
    assert.equal(db.getSession(sessBId)?.mountedContexts.length, 0);
    assert.ok(db.getSession(sessCId));

    await app.close();
  });

  it('supports creating, testing, chatting with, and deleting a generic-cli profile', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'am-test-generic-cli-'));
    tmpRoots.push(tmpDir);

    const echoCliPath = path.join(tmpDir, 'echo-cli.mjs');
    await fs.writeFile(
      echoCliPath,
      [
        "import fs from 'node:fs';",
        "if (process.argv.includes('--version')) { console.log('echo-cli 1.0.0'); process.exit(0); }",
        "const modelIdx = process.argv.indexOf('--model');",
        "const model = modelIdx >= 0 ? process.argv[modelIdx + 1] : '';",
        "const stdin = fs.readFileSync(0, 'utf8').trim();",
        "console.log(`ECHO:${stdin}|TAG:${process.env.CUSTOM_TAG ?? ''}|MODEL:${model}`);",
      ].join('\n'),
      'utf8'
    );

    const { app, db } = await createServer({ dataDir: tmpDir, repoRoot: tmpDir });
    let closedFirstApp = false;
    try {
      const createAgentRes = await app.inject({
        method: 'POST',
        url: '/api/agents',
        payload: {
          name: 'Echo Custom CLI',
          adapter: 'generic-cli',
          executablePath: process.execPath,
          defaultModel: 'echo-v1',
          availableModels: [{ id: 'echo-v1', label: 'Echo v1' }],
          env: { CUSTOM_TAG: 'AM_OK' },
          customCli: {
            promptMode: 'stdin',
            argsTemplate: `"${echoCliPath}"`,
            modelArgsTemplate: '--model {{model}}',
            outputMode: 'plain-text',
            versionArgs: `"${echoCliPath}" --version`,
          },
        },
      });
      assert.equal(createAgentRes.statusCode, 200);
      const createdProfile = (createAgentRes.json() as { profile: { id: string; health: { status: string } } }).profile;
      assert.equal(createdProfile.health.status, 'ready');

      // Connectivity test endpoint
      const testRes = await app.inject({
        method: 'POST',
        url: '/api/agents/test',
        payload: { profileId: createdProfile.id, prompt: 'PING' },
      });
      assert.equal(testRes.statusCode, 200);
      const testBody = testRes.json() as { ok: boolean; exitCode: number; outputText: string };
      assert.equal(testBody.ok, true);
      assert.equal(testBody.exitCode, 0);
      assert.match(testBody.outputText, /ECHO:PING\|TAG:AM_OK\|MODEL:echo-v1/);

      // Chat session with the custom CLI profile
      const projRes = await app.inject({
        method: 'POST',
        url: '/api/projects',
        payload: { name: 'custom-cli-proj', repoRoot: tmpDir, initialProfileId: createdProfile.id },
      });
      assert.equal(projRes.statusCode, 200);
      const sessId = (projRes.json() as { project: { sessions: Array<{ id: string }> } }).project
        .sessions[0].id;

      const msgRes = await app.inject({
        method: 'POST',
        url: `/api/sessions/${sessId}/messages`,
        payload: { content: 'HELLO_GENERIC' },
      });
      assert.equal(msgRes.statusCode, 200);

      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        const s = db.getSession(sessId);
        if (s && s.status === 'idle') break;
        await new Promise((r) => setTimeout(r, 60));
      }

      const detailRes = await app.inject({ method: 'GET', url: `/api/sessions/${sessId}` });
      const detail = detailRes.json() as { messages: SessionMessage[] };
      const reply = detail.messages.find((m) => m.role === 'assistant');
      assert.ok(reply);
      assert.equal(reply.status, 'completed');
      assert.equal(reply.exitCode, 0);
      assert.ok(reply.rawLogPath);
      assert.ok(reply.toolEvents.some((ev) => ev.kind === 'lifecycle' && ev.title === '进程已启动'));
      assert.ok(
        reply.toolEvents.some((ev) => ev.kind === 'lifecycle' && ev.status === 'done' && ev.title.includes('exit 0'))
      );
      assert.match(reply.content, /ECHO:[\s\S]*HELLO_GENERIC/);

      const logRes = await app.inject({
        method: 'GET',
        url: `/api/sessions/${sessId}/messages/${reply.id}/log`,
      });
      assert.equal(logRes.statusCode, 200);
      const logBody = logRes.json() as { exists: boolean; content: string };
      assert.equal(logBody.exists, true);
      assert.match(logBody.content, /\[STDOUT\] ECHO:/);
      assert.match(logBody.content, /\[META\] exitCode=0/);

      // Built-in profile can be deleted and restored without losing custom profiles
      const delBuiltinRes = await app.inject({ method: 'DELETE', url: '/api/agents/mock-default' });
      assert.equal(delBuiltinRes.statusCode, 200);
      assert.equal(db.getAgentProfile('mock-default'), null);

      const restoreRes = await app.inject({ method: 'POST', url: '/api/agents/restore-defaults' });
      assert.equal(restoreRes.statusCode, 200);
      const restoreBody = restoreRes.json() as { restoredIds: string[] };
      assert.ok(restoreBody.restoredIds.includes('mock-default'));
      assert.ok(db.getAgentProfile('mock-default'));
      assert.ok(db.getAgentProfile(createdProfile.id));

      // Custom profile can be deleted
      const delCustomRes = await app.inject({
        method: 'DELETE',
        url: `/api/agents/${createdProfile.id}`,
      });
      assert.equal(delCustomRes.statusCode, 200);
      assert.equal(db.getAgentProfile(createdProfile.id), null);
    } finally {
      await app.close();
    }
  });

  it('preserves partial output on non-zero exit, tracks full step lifecycle, and parses Antigravity states', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'am-test-steps-'));
    tmpRoots.push(tmpDir);

    // 1. Verify AntigravityCliAdapter preserves thinking, non-DONE states, and error results
    const agyAdapter = new AntigravityCliAdapter();
    const evThink = agyAdapter.parseLine(
      JSON.stringify({ event: 'step_update', step_update: { step_type: 'thinking', thinking_delta: '正在分析结构' } }),
      { runId: 'r1', nodeId: 'n1' }
    );
    assert.equal(evThink?.type, 'status');
    assert.equal(evThink?.payload.step_type, 'thinking');

    const evWait = agyAdapter.parseLine(
      JSON.stringify({
        event: 'step_update',
        step_update: {
          step_index: 2,
          step_type: 'tool',
          tool_name: 'run_command',
          state: 'WAITING_FOR_APPROVAL',
          tool_info: { parameters: { CommandLine: 'Get-ChildItem' } },
        },
      }),
      { runId: 'r1', nodeId: 'n1' }
    );
    assert.equal(evWait?.type, 'status');
    assert.equal(evWait?.payload.state, 'WAITING_FOR_APPROVAL');

    // 2. Verify a CLI that emits partial JSONL output/steps and then exits non-zero is marked failed
    const partialFailCli = path.join(tmpDir, 'partial-fail.mjs');
    await fs.writeFile(
      partialFailCli,
      [
        "if (process.argv.includes('--version')) { console.log('partial-fail 1.0'); process.exit(0); }",
        "console.log(JSON.stringify({ type: 'tool_use', id: 'call_1', name: 'run_command', input: { CommandLine: 'ls' }, state: 'running' }));",
        "console.log(JSON.stringify({ type: 'text', text: '我先查看一下目录结构。' }));",
        "console.error('permission denied in headless mode');",
        "process.exit(1);",
      ].join('\n'),
      'utf8'
    );

    const { app, db } = await createServer({ dataDir: tmpDir, repoRoot: tmpDir });
    let closedFirstApp = false;
    try {
      const agentRes = await app.inject({
        method: 'POST',
        url: '/api/agents',
        payload: {
          name: 'Partial Fail CLI',
          adapter: 'generic-cli',
          executablePath: process.execPath,
          customCli: {
            promptMode: 'stdin',
            argsTemplate: `"${partialFailCli}"`,
            modelArgsTemplate: '',
            outputMode: 'jsonl-auto',
            versionArgs: `"${partialFailCli}" --version`,
          },
        },
      });
      assert.equal(agentRes.statusCode, 200);
      const profileId = (agentRes.json() as { profile: { id: string } }).profile.id;

      const projRes = await app.inject({
        method: 'POST',
        url: '/api/projects',
        payload: { name: 'fail-step-proj', repoRoot: tmpDir, initialProfileId: profileId },
      });
      assert.equal(projRes.statusCode, 200);
      const sessId = (projRes.json() as { project: { sessions: Array<{ id: string }> } }).project
        .sessions[0].id;

      const sendRes = await app.inject({
        method: 'POST',
        url: `/api/sessions/${sessId}/messages`,
        payload: { content: 'TEST_PARTIAL_FAIL' },
      });
      assert.equal(sendRes.statusCode, 200);

      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        const s = db.getSession(sessId);
        if (s && s.status !== 'running') break;
        await new Promise((r) => setTimeout(r, 50));
      }

      const finalSession = db.getSession(sessId)!;
      assert.equal(finalSession.status, 'error');
      assert.equal(finalSession.activeStep, undefined);

      const detailRes = await app.inject({ method: 'GET', url: `/api/sessions/${sessId}` });
      const detail = detailRes.json() as { messages: SessionMessage[] };
      const reply = detail.messages.find((m) => m.role === 'assistant');
      assert.ok(reply);
      assert.equal(reply.status, 'failed');
      assert.equal(reply.exitCode, 1);
      assert.match(reply.content, /我先查看一下目录结构/);
      assert.match(reply.errorMessage ?? '', /exitCode=1[\s\S]*permission denied/);
      assert.ok(reply.toolEvents.some((e) => e.kind === 'stderr' && e.detail?.includes('permission denied')));
      assert.ok(
        reply.toolEvents.some(
          (e) => e.kind === 'tool' && e.status === 'error' && e.title.includes('未收到完成回执')
        )
      );
      assert.ok(
        reply.toolEvents.some(
          (e) => e.kind === 'lifecycle' && e.status === 'error' && e.title.includes('exit 1')
        )
      );
    } finally {
      await app.close();
    }
  });

  it('runs persistent PTY with context brief injection, clean transcript capture, and updated Antigravity args', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'am-test-pty-'));
    tmpRoots.push(tmpDir);

    // 1. Verify AntigravityCliAdapter headless flags & conversation resumption
    const agyAdapter = new AntigravityCliAdapter();
    const spec = await agyAdapter.buildInvocation({
      profile: {
        id: 'agy-default',
        name: 'Antigravity CLI',
        adapter: 'antigravity-cli',
        executablePath: 'agy',
        availableModels: [],
        supportsModelSelection: true,
        costTier: 'high',
        capabilities: ['coding'],
        defaultPermissionMode: 'accept-edits',
        maxConcurrency: 2,
        enabled: true,
        health: { status: 'ready' },
      },
      node: {
        id: 'n1',
        kind: 'agent',
        title: 't1',
        promptTemplate: 'hi',
        workspaceMode: 'project-dir',
        position: { x: 0, y: 0 },
      },
      execution: {
        id: 'exec_1',
        runId: 'run_1',
        nodeId: 'n1',
        round: 1,
        profileId: 'agy-default',
        status: 'running',
        workspacePath: tmpDir,
        injectedSources: [],
        blockedSources: [],
        usage: {},
        logPath: path.join(tmpDir, 'exec_1.log'),
      },
      prompt: '检查项目结构',
      resumeConversationId: 'conv-uuid-123',
    });

    assert.ok(spec.args.includes('--dangerously-skip-permissions'));
    assert.ok(spec.args.includes('--print-timeout'));
    assert.ok(spec.args.includes('24h'));
    assert.ok(spec.args.includes('--conversation'));
    assert.ok(spec.args.includes('conv-uuid-123'));
    assert.equal(spec.env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');

    // 2. Verify real PTY lifecycle + mounted context brief injection + headless transcript on mock-default
    const { app, db } = await createServer({ dataDir: tmpDir, repoRoot: tmpDir });
    let closedFirstApp = false;
    try {
      const projRes = await app.inject({
        method: 'POST',
        url: '/api/projects',
        payload: { name: 'pty-proj', repoRoot: tmpDir, initialProfileId: 'mock-default' },
      });
      assert.equal(projRes.statusCode, 200);
      const sess = (projRes.json() as { project: { sessions: CliSession[] } }).project.sessions[0];
      assert.equal(sess.workspaceMode, 'project-dir');

      const startRes = await app.inject({
        method: 'POST',
        url: `/api/sessions/${sess.id}/pty/start`,
        payload: { cols: 100, rows: 30 },
      });
      assert.equal(startRes.statusCode, 200);
      const startBody = startRes.json() as { alive: boolean; cwd: string };
      assert.equal(startBody.alive, true);
      assert.equal(path.resolve(startBody.cwd), path.resolve(tmpDir));

      const mountRes = await app.inject({
        method: 'POST',
        url: `/api/sessions/${sess.id}/contexts`,
        payload: { kind: 'text', title: '架构规范', content: '务必保持前后端接口向后兼容' },
      });
      assert.equal(mountRes.statusCode, 200);

      const injectRes = await app.inject({
        method: 'POST',
        url: `/api/sessions/${sess.id}/pty/inject`,
        payload: { prompt: 'HELLO_PTY_TEST' },
      });
      assert.equal(injectRes.statusCode, 200);
      const injectBody = injectRes.json() as {
        alive: boolean;
        briefPath?: string;
        injectedCount: number;
      };
      assert.equal(injectBody.alive, true);
      assert.equal(injectBody.injectedCount, 1);
      assert.ok(injectBody.briefPath);
      const briefText = await fs.readFile(injectBody.briefPath!, 'utf8');
      assert.match(briefText, /务必保持前后端接口向后兼容/);

      const deadline = Date.now() + 8000;
      let transcriptText = '';
      while (Date.now() < deadline) {
        const tRes = await app.inject({
          method: 'GET',
          url: `/api/sessions/${sess.id}/pty/transcript`,
        });
        assert.equal(tRes.statusCode, 200);
        transcriptText = (tRes.json() as { transcript: string }).transcript;
        if (transcriptText.includes('HELLO_PTY_TEST') && transcriptText.includes('[Mock 回复]')) {
          break;
        }
        await new Promise((r) => setTimeout(r, 80));
      }
      assert.match(transcriptText, /HELLO_PTY_TEST/);
      assert.match(transcriptText, /\[Mock 回复\]/);

      const stopRes = await app.inject({
        method: 'POST',
        url: `/api/sessions/${sess.id}/pty/stop`,
      });
      assert.equal(stopRes.statusCode, 200);
      assert.equal(db.getSession(sess.id)?.ptyState, 'stopped');
    } finally {
      await app.close();
    }
  });

  it('runs persistent ACP protocol with streaming steps, interactive permission approval, and process reuse', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'am-test-acp-'));
    tmpRoots.push(tmpDir);

    const acpServerPath = path.join(tmpDir, 'mock-acp-server.mjs');
    await fs.writeFile(
      acpServerPath,
      [
        "import readline from 'node:readline';",
        "if (process.argv.includes('--version')) { console.log('mock-acp 1.0'); process.exit(0); }",
        'const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });',
        'let promptSeq = 0;',
        'let pendingResolve = null;',
        'function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }',
        'rl.on("line", (line) => {',
        '  const trimmed = line.trim();',
        '  if (!trimmed) return;',
        '  const msg = JSON.parse(trimmed);',
        '  if (msg.method === "initialize") {',
        '    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "MockACP", version: "1.0" } } });',
        '    return;',
        '  }',
        '  if (msg.method === "session/new") {',
        '    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp_sess_1" } });',
        '    return;',
        '  }',
        '  if (msg.method === "session/prompt") {',
        '    promptSeq++;',
        '    const rpcId = msg.id;',
        '    const turn = promptSeq;',
        '    if (turn === 1) {',
        '      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp_sess_1", update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "先检查项目目录" } } } });',
        '      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp_sess_1", update: { sessionUpdate: "tool_call", toolCallId: "tc_1", title: "run_command", kind: "execute", status: "in_progress", rawInput: { CommandLine: "dir" } } } });',
        '      pendingResolve = (outcome) => {',
        '        const approved = outcome?.outcome === "selected";',
        '        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp_sess_1", update: { sessionUpdate: "tool_call_update", toolCallId: "tc_1", status: approved ? "completed" : "failed", rawOutput: { stdout: approved ? "DIR_OK" : "DENIED" } } } });',
        '        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp_sess_1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `ACP_TURN1_PID=${process.pid}` } } } });',
        '        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp_sess_1", update: { sessionUpdate: "usage_update", used: 1234 } } });',
        '        send({ jsonrpc: "2.0", id: rpcId, result: { stopReason: "end_turn", usage: { inputTokens: 1234, outputTokens: 88 } } });',
        '      };',
        '      send({ jsonrpc: "2.0", id: 9001, method: "session/request_permission", params: { sessionId: "acp_sess_1", toolCall: { toolCallId: "tc_1", title: "执行 dir 命令", rawInput: { CommandLine: "dir" } }, options: [{ optionId: "allow_once", name: "允许一次", kind: "allow_once" }, { optionId: "reject_once", name: "拒绝", kind: "reject_once" }] } });',
        '      return;',
        '    }',
        '    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp_sess_1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `ACP_TURN2_PID=${process.pid}` } } } });',
        '    send({ jsonrpc: "2.0", id: rpcId, result: { stopReason: "end_turn", usage: { inputTokens: 1500, outputTokens: 40 } } });',
        '    return;',
        '  }',
        '  if (msg.id === 9001 && !msg.method && pendingResolve) {',
        '    const fn = pendingResolve; pendingResolve = null;',
        '    fn(msg.result?.outcome);',
        '  }',
        '});',
      ].join('\n'),
      'utf8'
    );

    const { app, db } = await createServer({ dataDir: tmpDir, repoRoot: tmpDir });
    let closedFirstApp = false;
    try {
      const agentRes = await app.inject({
        method: 'POST',
        url: '/api/agents',
        payload: {
          name: 'Mock ACP CLI',
          adapter: 'generic-cli',
          executablePath: process.execPath,
          env: { AM_PROTOCOL: 'acp' },
          customCli: {
            promptMode: 'stdin',
            argsTemplate: `"${acpServerPath}"`,
            modelArgsTemplate: '',
            outputMode: 'plain-text',
            versionArgs: `"${acpServerPath}" --version`,
          },
        },
      });
      assert.equal(agentRes.statusCode, 200);
      const profileId = (agentRes.json() as { profile: { id: string } }).profile.id;

      const projRes = await app.inject({
        method: 'POST',
        url: '/api/projects',
        payload: { name: 'acp-proj', repoRoot: tmpDir, initialProfileId: profileId },
      });
      assert.equal(projRes.statusCode, 200);
      const sessId = (projRes.json() as { project: { sessions: CliSession[] } }).project.sessions[0]
        .id;

      // Turn 1: should pause on pendingPermission until approved via REST endpoint
      const send1 = await app.inject({
        method: 'POST',
        url: `/api/sessions/${sessId}/messages`,
        payload: { content: '跑一下 dir' },
      });
      assert.equal(send1.statusCode, 200);

      let pendingPermId: string | undefined;
      const permDeadline = Date.now() + 8000;
      while (Date.now() < permDeadline) {
        const s = db.getSession(sessId);
        if (s?.pendingPermission?.status === 'pending') {
          pendingPermId = s.pendingPermission.id;
          break;
        }
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.ok(pendingPermId, 'Expected ACP session to enter pendingPermission state');

      const approveRes = await app.inject({
        method: 'POST',
        url: `/api/sessions/${sessId}/permissions/${pendingPermId}`,
        payload: { optionId: 'allow_once' },
      });
      assert.equal(approveRes.statusCode, 200);

      const doneDeadline = Date.now() + 8000;
      while (Date.now() < doneDeadline) {
        const s = db.getSession(sessId);
        if (s && s.status !== 'running') break;
        await new Promise((r) => setTimeout(r, 40));
      }

      const afterTurn1 = db.getSession(sessId)!;
      assert.equal(afterTurn1.status, 'idle');
      assert.equal(afterTurn1.protocolMode, 'acp');
      assert.equal(afterTurn1.nativeConversationId, 'acp_sess_1');
      assert.equal(afterTurn1.pendingPermission, undefined);
      assert.equal(afterTurn1.lastReportedInputTokens, 1234);

      const detail1 = (
        await app.inject({ method: 'GET', url: `/api/sessions/${sessId}` })
      ).json() as { messages: SessionMessage[] };
      const reply1 = detail1.messages.filter((m) => m.role === 'assistant')[0];
      assert.equal(reply1.status, 'completed');
      const pidMatch1 = /ACP_TURN1_PID=(\d+)/.exec(reply1.content);
      assert.ok(pidMatch1);
      assert.ok(reply1.toolEvents.some((e) => e.kind === 'thinking' && e.output?.includes('先检查项目目录')));
      assert.ok(reply1.toolEvents.some((e) => e.kind === 'tool' && e.status === 'done' && e.output?.includes('DIR_OK')));

      // Turn 2: reuses exact same ACP child process PID
      const send2 = await app.inject({
        method: 'POST',
        url: `/api/sessions/${sessId}/messages`,
        payload: { content: '再来一轮' },
      });
      assert.equal(send2.statusCode, 200);

      const doneDeadline2 = Date.now() + 8000;
      while (Date.now() < doneDeadline2) {
        const s = db.getSession(sessId);
        if (s && s.status !== 'running') break;
        await new Promise((r) => setTimeout(r, 40));
      }

      const detail2 = (
        await app.inject({ method: 'GET', url: `/api/sessions/${sessId}` })
      ).json() as { messages: SessionMessage[] };
      const reply2 = detail2.messages.filter((m) => m.role === 'assistant')[1];
      assert.equal(reply2.status, 'completed');
      const pidMatch2 = /ACP_TURN2_PID=(\d+)/.exec(reply2.content);
      assert.ok(pidMatch2);
      assert.equal(pidMatch2[1], pidMatch1[1], 'Turn 2 must reuse the live ACP process PID');

      const clearRes = await app.inject({
        method: 'DELETE',
        url: `/api/sessions/${sessId}/messages`,
      });
      assert.equal(clearRes.statusCode, 200);
    } finally {
      await app.close();
    }
  });

  it('lists local directories with git detection, hidden filtering, and missing-path fallback', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'am-test-fs-'));
    tmpRoots.push(tmpDir);

    await fs.mkdir(path.join(tmpDir, 'alpha'));
    await fs.mkdir(path.join(tmpDir, 'beta-repo', '.git'), { recursive: true });
    await fs.mkdir(path.join(tmpDir, '.hidden-dir'));

    const { app } = await createServer({ dataDir: path.join(tmpDir, 'data'), repoRoot: tmpDir });
    try {
      const res1 = await app.inject({
        method: 'GET',
        url: `/api/fs/list-directories?path=${encodeURIComponent(tmpDir)}`,
      });
      assert.equal(res1.statusCode, 200);
      const body1 = res1.json() as {
        currentPath: string;
        parentPath: string | null;
        roots: string[];
        entries: Array<{ name: string; path: string; isGitRepo: boolean }>;
        requestedExists: boolean;
      };
      assert.equal(body1.requestedExists, true);
      assert.equal(path.resolve(body1.currentPath), path.resolve(tmpDir));
      assert.ok(body1.roots.length >= 1);
      const alpha = body1.entries.find((e) => e.name === 'alpha');
      const beta = body1.entries.find((e) => e.name === 'beta-repo');
      assert.ok(alpha);
      assert.equal(alpha.isGitRepo, false);
      assert.ok(beta);
      assert.equal(beta.isGitRepo, true);
      assert.equal(body1.entries.some((e) => e.name === '.hidden-dir'), false);

      const resHidden = await app.inject({
        method: 'GET',
        url: `/api/fs/list-directories?path=${encodeURIComponent(tmpDir)}&includeHidden=1`,
      });
      assert.equal(resHidden.statusCode, 200);
      const bodyHidden = resHidden.json() as {
        entries: Array<{ name: string }>;
      };
      assert.equal(bodyHidden.entries.some((e) => e.name === '.hidden-dir'), true);

      const missingPath = path.join(tmpDir, 'does-not-exist', 'sub');
      const resFallback = await app.inject({
        method: 'GET',
        url: `/api/fs/list-directories?path=${encodeURIComponent(missingPath)}`,
      });
      assert.equal(resFallback.statusCode, 200);
      const bodyFallback = resFallback.json() as {
        currentPath: string;
        requestedExists: boolean;
      };
      assert.equal(bodyFallback.requestedExists, false);
      assert.equal(path.resolve(bodyFallback.currentPath), path.resolve(tmpDir));
    } finally {
      await app.close();
    }
  });

  it('supports approveAllForSession, live auto-approve, profile permissionMode update, and snapshot usage updates', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'am-test-autoperms-'));
    tmpRoots.push(tmpDir);

    const acpScript = path.join(tmpDir, 'mock-acp-auto.cjs');
    await fs.writeFile(
      acpScript,
      [
        'const readline = require("node:readline");',
        'if (process.argv.includes("--version")) { console.log("mock-acp-auto 1.0"); process.exit(0); }',
        'const rl = readline.createInterface({ input: process.stdin });',
        'const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");',
        'let seq = 0;',
        'let pending = null;',
        'let resumedSessionId = null;',
        'rl.on("line", (line) => {',
        '  if (!line.trim()) return;',
        '  const msg = JSON.parse(line);',
        '  if (msg.method === "initialize") {',
        '    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } } });',
        '    return;',
        '  }',
        '  if (msg.method === "session/resume") {',
        '    resumedSessionId = msg.params?.sessionId || null;',
        '    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: resumedSessionId || "acp_perm_1" } });',
        '    return;',
        '  }',
        '  if (msg.method === "session/new") {',
        '    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp_perm_1" } });',
        '    return;',
        '  }',
        '  if (msg.method === "session/prompt") {',
        '    seq++;',
        '    const rpcId = msg.id;',
        '    const turn = seq;',
        '    const permId = 8000 + turn;',
        '    pending = { permId, fn: (outcome) => {',
        '      const ok = outcome?.outcome === "selected";',
        '      const used = resumedSessionId ? 95000 : turn === 1 ? 1500 : 81000;',
        '      const inTok = resumedSessionId ? 2100 : turn === 1 ? 1500 : 1800;',
        '      const cachedTok = resumedSessionId ? 92900 : turn === 1 ? 0 : 79200;',
        '      const outTok = resumedSessionId ? 55 : turn === 1 ? 32 : 45;',
        '      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp_perm_1", update: { sessionUpdate: "usage_update", used: turn === 1 ? 1200 : used, size: 400000 } } });',
        '      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp_perm_1", update: { sessionUpdate: "usage_update", used, size: 400000 } } });',
        '      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp_perm_1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `AUTO_TURN_${turn}=${ok ? outcome.optionId : "NO"}|RESUMED=${resumedSessionId || "NONE"}` } } } });',
        '      send({ jsonrpc: "2.0", id: rpcId, result: { stopReason: "end_turn", usage: { inputTokens: inTok, cachedReadTokens: cachedTok, outputTokens: outTok } } });',
        '    }};',
        '    send({ jsonrpc: "2.0", id: permId, method: "session/request_permission", params: { sessionId: "acp_perm_1", toolCall: { toolCallId: `tc_${turn}`, title: `执行测试指令 #${turn}`, rawInput: { CommandLine: "echo ok" } }, options: [{ optionId: "allow_once", name: "允许一次", kind: "allow_once" }, { optionId: "allow_always", name: "始终允许", kind: "allow_always" }, { optionId: "reject_once", name: "拒绝", kind: "reject_once" }] } });',
        '    return;',
        '  }',
        '  if (!msg.method && pending && msg.id === pending.permId) {',
        '    const fn = pending.fn; pending = null;',
        '    fn(msg.result?.outcome);',
        '  }',
        '});',
      ].join('\n'),
      'utf8'
    );

    const { app, db } = await createServer({ dataDir: tmpDir, repoRoot: tmpDir });
    let closedFirstApp = false;
    try {
      const agentRes = await app.inject({
        method: 'POST',
        url: '/api/agents',
        payload: {
          name: 'Mock AutoPerm CLI',
          adapter: 'generic-cli',
          executablePath: process.execPath,
          env: { AM_PROTOCOL: 'acp' },
          defaultPermissionMode: 'accept-edits',
          customCli: {
            promptMode: 'stdin',
            argsTemplate: `"${acpScript}"`,
            modelArgsTemplate: '',
            outputMode: 'plain-text',
            versionArgs: `"${acpScript}" --version`,
          },
        },
      });
      assert.equal(agentRes.statusCode, 200);
      const profileId = (agentRes.json() as { profile: { id: string } }).profile.id;

      // Profile defaultPermissionMode can be switched to auto-approve
      const patchAgentRes = await app.inject({
        method: 'PATCH',
        url: `/api/agents/${profileId}`,
        payload: { defaultPermissionMode: 'auto-approve' },
      });
      assert.equal(patchAgentRes.statusCode, 200);
      assert.equal(
        (patchAgentRes.json() as { profile: { defaultPermissionMode: string } }).profile
          .defaultPermissionMode,
        'auto-approve'
      );

      // Reset profile back to accept-edits so Turn 1 explicitly tests approveAllForSession
      await app.inject({
        method: 'PATCH',
        url: `/api/agents/${profileId}`,
        payload: { defaultPermissionMode: 'accept-edits' },
      });

      const projRes = await app.inject({
        method: 'POST',
        url: '/api/projects',
        payload: { name: 'perm-proj', repoRoot: tmpDir, initialProfileId: profileId },
      });
      assert.equal(projRes.statusCode, 200);
      const sessId = (projRes.json() as { project: { sessions: CliSession[] } }).project.sessions[0]
        .id;

      // Turn 1: pauses for permission -> approveAllForSession enables session auto-approve
      await app.inject({
        method: 'POST',
        url: `/api/sessions/${sessId}/messages`,
        payload: { content: '第一轮' },
      });

      let permId: string | undefined;
      const permDeadline = Date.now() + 8000;
      while (Date.now() < permDeadline) {
        const s = db.getSession(sessId);
        if (s?.pendingPermission?.status === 'pending') {
          permId = s.pendingPermission.id;
          break;
        }
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.ok(permId);

      const approveAllRes = await app.inject({
        method: 'POST',
        url: `/api/sessions/${sessId}/permissions/${permId}`,
        payload: { optionId: null, approveAllForSession: true },
      });
      assert.equal(approveAllRes.statusCode, 200);

      const done1 = Date.now() + 8000;
      while (Date.now() < done1) {
        const s = db.getSession(sessId);
        if (s && s.status !== 'running') break;
        await new Promise((r) => setTimeout(r, 40));
      }

      const sess1 = db.getSession(sessId)!;
      assert.equal(sess1.permissionMode, 'auto-approve');
      assert.equal(sess1.lastReportedInputTokens, 1500, 'Absolute usage_update must not double-count');
      assert.equal(sess1.lastReportedOutputTokens, 32);
      assert.equal(sess1.lastReportedContextSize, 400000);

      // Turn 2: requests permission again -> auto-approved with allow_always without pausing
      await app.inject({
        method: 'POST',
        url: `/api/sessions/${sessId}/messages`,
        payload: { content: '第二轮' },
      });

      const done2 = Date.now() + 8000;
      while (Date.now() < done2) {
        const s = db.getSession(sessId);
        if (s && s.status !== 'running') break;
        await new Promise((r) => setTimeout(r, 40));
      }

      const sess2 = db.getSession(sessId)!;
      assert.equal(sess2.status, 'idle');
      assert.equal(sess2.pendingPermission, undefined);

      const detail2 = (
        await app.inject({ method: 'GET', url: `/api/sessions/${sessId}` })
      ).json() as { messages: SessionMessage[] };
      const reply2 = detail2.messages.filter((m) => m.role === 'assistant')[1];
      assert.match(reply2.content, /AUTO_TURN_2=allow_always/);
      assert.ok(reply2.toolEvents.some((ev) => ev.title.startsWith('已自动放行:')));
      // usage_update.used (81000) must not be overwritten by per-turn non-cached inputTokens (1800)
      assert.equal(sess2.lastReportedInputTokens, 81000);
      assert.equal(reply2.contextUsedTokens, 81000);
      assert.equal(reply2.inputTokens, 1800);
      assert.equal(reply2.cachedReadTokens, 79200);
      assert.equal(reply2.outputTokens, 45);

      // Simulate daemon restart: close first server and boot a second server against the same dataDir
      await app.close();
      closedFirstApp = true;
      const restarted = await createServer({ dataDir: tmpDir, repoRoot: tmpDir });
      try {
        await restarted.app.inject({
          method: 'POST',
          url: `/api/sessions/${sessId}/messages`,
          payload: { content: '第三轮(重启恢复)' },
        });
        const done3 = Date.now() + 8000;
        while (Date.now() < done3) {
          const s = restarted.db.getSession(sessId);
          if (s && s.status !== 'running') break;
          await new Promise((r) => setTimeout(r, 40));
        }
        const sess3 = restarted.db.getSession(sessId)!;
        assert.equal(sess3.lastReportedInputTokens, 95000);
        const detail3 = (
          await restarted.app.inject({ method: 'GET', url: `/api/sessions/${sessId}` })
        ).json() as { messages: SessionMessage[] };
        const reply3 = detail3.messages.filter((m) => m.role === 'assistant')[2];
        assert.match(reply3.content, /RESUMED=acp_perm_1/);
        assert.equal(reply3.contextUsedTokens, 95000);
      } finally {
        await restarted.app.close();
      }
    } finally {
      if (!closedFirstApp) {
        await app.close();
      }
    }
  });

  it('syncs project BLACKBOARD.md and enforces pull-on-demand, propose workflow, and lock via stdio MCP bridge', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'am-test-bb-'));
    tmpRoots.push(tmpDir);

    const { app, db, blackboardService, blackboardIpcPath } = await createServer({
      dataDir: path.join(tmpDir, 'data'),
      repoRoot: tmpDir,
    });

    try {
      const projRes = await app.inject({
        method: 'POST',
        url: '/api/projects',
        payload: { name: 'bb-proj', repoRoot: tmpDir },
      });
      assert.equal(projRes.statusCode, 200);
      const createdProj = projRes.json() as {
        project: { id: string; sessions: CliSession[] };
      };
      const projectId = createdProj.project.id;
      const sess = createdProj.project.sessions[0];
      assert.equal(sess.blackboardMode, 'off');
      assert.equal(sess.blackboardAccess, 'propose');

      // 1. Upsert manual entry -> syncs to <repoRoot>/.agent-manager/BLACKBOARD.md
      const putRes = await app.inject({
        method: 'PUT',
        url: `/api/projects/${projectId}/blackboard/entries`,
        payload: {
          key: 'arch/api-spec',
          title: 'API 接口规范',
          summary: '统一使用 JSON 与 Bearer Token 鉴权',
          content: '## 约定\n- 所有返回包含 `ok` 字段',
          tags: ['api'],
          reducer: 'replace',
        },
      });
      assert.equal(putRes.statusCode, 200);

      const bbMdPath = path.join(tmpDir, '.agent-manager', 'BLACKBOARD.md');
      const mirrorPath = path.join(tmpDir, '.agent-manager', 'blackboard', 'arch__api-spec.md');
      const diskMd = await fs.readFile(bbMdPath, 'utf8');
      assert.match(diskMd, /arch\/api-spec/);
      assert.match(diskMd, /统一使用 JSON 与 Bearer Token 鉴权/);
      assert.match(await fs.readFile(mirrorPath, 'utf8'), /API 接口规范/);

      // 2. Edit BLACKBOARD.md on disk -> reload updates SQLite entry
      const editedMd = diskMd.replace('所有返回包含 `ok` 字段', '所有返回包含 `ok` 与 `traceId` 字段');
      await fs.writeFile(bbMdPath, editedMd, 'utf8');
      const reloadRes = await app.inject({
        method: 'POST',
        url: `/api/projects/${projectId}/blackboard/reload`,
      });
      assert.equal(reloadRes.statusCode, 200);
      assert.match(
        db.getBlackboardEntry(projectId, 'arch/api-spec')?.content ?? '',
        /traceId/
      );

      // 3. Spawn real stdio MCP bridge process
      const bridgePath = path.resolve(
        path.dirname(fileURLToPath(import.meta.url)),
        'blackboard-mcp-bridge.js'
      );
      const token = blackboardService.issueSessionToken(projectId, sess.id);
      const bridge = spawn(process.execPath, [bridgePath], {
        env: { ...process.env, AM_BB_PIPE: blackboardIpcPath, AM_BB_TOKEN: token },
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      const rl = readline.createInterface({ input: bridge.stdout });
      const pendingCalls = new Map<number, (res: Record<string, unknown>) => void>();
      let rpcSeq = 1;
      rl.on('line', (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line) as { id?: number; result?: Record<string, unknown> };
        if (typeof msg.id === 'number' && pendingCalls.has(msg.id)) {
          const cb = pendingCalls.get(msg.id)!;
          pendingCalls.delete(msg.id);
          cb(msg.result ?? {});
        }
      });

      const callMcp = (method: string, params: Record<string, unknown> = {}) =>
        new Promise<Record<string, unknown>>((resolve, reject) => {
          const id = rpcSeq++;
          const timer = setTimeout(() => reject(new Error(`MCP timeout ${method}`)), 8000);
          pendingCalls.set(id, (res) => {
            clearTimeout(timer);
            resolve(res);
          });
          bridge.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
        });

      try {
        const initRes = await callMcp('initialize', { protocolVersion: '2024-11-05' });
        assert.equal((initRes.serverInfo as { name: string }).name, 'agent-manager-blackboard');

        const toolsRes = await callMcp('tools/list');
        const toolNames = (toolsRes.tools as Array<{ name: string }>).map((t) => t.name);
        assert.deepEqual(toolNames, [
          'blackboard_list',
          'blackboard_read',
          'blackboard_write',
          'blackboard_search',
        ]);

        // 3a. Session starts with blackboardMode='off' -> denied
        const deniedRes = await callMcp('tools/call', {
          name: 'blackboard_read',
          arguments: { keys: ['arch/api-spec'] },
        });
        assert.equal(deniedRes.isError, true);

        // 3b. Switch session to index-push + propose
        await app.inject({
          method: 'PATCH',
          url: `/api/sessions/${sess.id}`,
          payload: { blackboardMode: 'index-push', blackboardAccess: 'propose' },
        });

        const listRes = await callMcp('tools/call', {
          name: 'blackboard_list',
          arguments: {},
        });
        assert.equal(listRes.isError, false);
        const listData = JSON.parse(
          ((listRes.content as Array<{ text: string }>)[0]?.text ?? '{}')
        ) as { ok: boolean; entries: Array<{ key: string; content?: string }> };
        assert.equal(listData.ok, true);
        assert.equal(listData.entries[0].key, 'arch/api-spec');
        assert.equal(listData.entries[0].content, undefined);

        const readRes = await callMcp('tools/call', {
          name: 'blackboard_read',
          arguments: { keys: ['arch/api-spec'] },
        });
        const readData = JSON.parse(
          ((readRes.content as Array<{ text: string }>)[0]?.text ?? '{}')
        ) as { ok: boolean; entries: Array<{ key: string; content: string }> };
        assert.equal(readData.ok, true);
        assert.match(readData.entries[0].content, /traceId/);

        // 3c. Write in propose mode -> creates pending proposal without overwriting entry
        const proposeRes = await callMcp('tools/call', {
          name: 'blackboard_write',
          arguments: {
            key: 'arch/api-spec',
            summary: '新增分页参数规范',
            content: '## 约定\n- 所有返回包含 `ok`、`traceId` 与 `cursor`',
          },
        });
        const proposeData = JSON.parse(
          ((proposeRes.content as Array<{ text: string }>)[0]?.text ?? '{}')
        ) as { ok: boolean; status: string; proposalId: string };
        assert.equal(proposeData.ok, true);
        assert.equal(proposeData.status, 'proposed');
        assert.equal(db.getBlackboardEntry(projectId, 'arch/api-spec')?.version, 2);

        // 3d. Accept proposal -> bumps version and syncs BLACKBOARD.md
        const acceptRes = await app.inject({
          method: 'POST',
          url: `/api/projects/${projectId}/blackboard/proposals/${proposeData.proposalId}/resolve`,
          payload: { decision: 'accept' },
        });
        assert.equal(acceptRes.statusCode, 200);
        assert.equal(db.getBlackboardEntry(projectId, 'arch/api-spec')?.version, 3);
        assert.match(await fs.readFile(bbMdPath, 'utf8'), /cursor/);

        // 3e. Lock entry & test read-write denial
        await app.inject({
          method: 'PUT',
          url: `/api/projects/${projectId}/blackboard/entries`,
          payload: {
            key: 'arch/api-spec',
            title: 'API 接口规范',
            summary: '已锁定终稿',
            content: '锁定内容',
            locked: true,
          },
        });
        await app.inject({
          method: 'PATCH',
          url: `/api/sessions/${sess.id}`,
          payload: { blackboardAccess: 'read-write' },
        });
        const lockDeniedRes = await callMcp('tools/call', {
          name: 'blackboard_write',
          arguments: {
            key: 'arch/api-spec',
            summary: '尝试改写',
            content: '非法覆盖',
          },
        });
        assert.equal(lockDeniedRes.isError, true);
      } finally {
        rl.close();
        bridge.kill();
      }
    } finally {
      await app.close();
    }
  });

  it('enforces local Origin/Host security, stores project-dir logs inside dataDir, deduplicates Claude streaming, recovers stale state, and prevents send races & stale proposal accepts', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'am-test-hardening-'));
    tmpRoots.push(tmpDir);
    const dataDir = path.join(tmpDir, 'data');
    const repoDir = path.join(tmpDir, 'user-repo');
    await fs.mkdir(repoDir, { recursive: true });

    // 1. ClaudeCodeAdapter marks summary assistant message as isSnapshot=true and avoids double text
    const claude = new ClaudeCodeAdapter();
    const evStream = claude.parseLine(
      JSON.stringify({
        type: 'stream_event',
        event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hello Claude' } },
      }),
      { runId: 'r', nodeId: 'n' }
    );
    assert.equal(evStream?.type, 'text_delta');
    assert.equal(evStream?.payload.isSnapshot, undefined);

    const evSummary = claude.parseLine(
      JSON.stringify({
        type: 'assistant',
        message: {
          content: [
            { type: 'text', text: 'Hello Claude' },
            { type: 'tool_use', id: 'tu_1', name: 'Read', input: { file_path: 'README.md' } },
          ],
        },
      }),
      { runId: 'r', nodeId: 'n' }
    );
    assert.equal(evSummary?.type, 'text_delta');
    assert.equal(evSummary?.payload.isSnapshot, true);
    assert.ok(Array.isArray(evSummary?.payload.toolUses));

    // Fake Claude CLI emitting stream_event + summary assistant + result
    const fakeClaudePath = path.join(tmpDir, 'fake-claude.mjs');
    await fs.writeFile(
      fakeClaudePath,
      [
        "if (process.argv.includes('--version')) { console.log('2.0.0 (Claude Code)'); process.exit(0); }",
        "console.log(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'DEDUP_OK' } } }));",
        "console.log(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'DEDUP_OK' }] } }));",
        "console.log(JSON.stringify({ type: 'result', result: 'DEDUP_OK', usage: { input_tokens: 10, output_tokens: 5 } }));",
      ].join('\n'),
      'utf8'
    );
    const fakeClaudeExe =
      process.platform === 'win32'
        ? path.join(tmpDir, 'fake-claude.cmd')
        : path.join(tmpDir, 'fake-claude.sh');
    await fs.writeFile(
      fakeClaudeExe,
      process.platform === 'win32'
        ? `@echo off\r\n"${process.execPath}" "${fakeClaudePath}" %*\r\n`
        : `#!/bin/sh\nexec "${process.execPath}" "${fakeClaudePath}" "$@"\n`,
      { encoding: 'utf8', mode: 0o755 }
    );

    let sessId = '';
    const { app, db } = await createServer({ dataDir, repoRoot: repoDir });
    try {
      // 2. Security headers & Zod 400 validation
      const badOriginRes = await app.inject({
        method: 'GET',
        url: '/api/projects',
        headers: { origin: 'https://evil.example.com' },
      });
      assert.equal(badOriginRes.statusCode, 403);

      const badHostRes = await app.inject({
        method: 'GET',
        url: '/api/projects',
        headers: { host: 'evil.example.com:4310' },
      });
      assert.equal(badHostRes.statusCode, 403);

      const crossSiteRes = await app.inject({
        method: 'GET',
        url: '/api/projects',
        headers: { 'sec-fetch-site': 'cross-site' },
      });
      assert.equal(crossSiteRes.statusCode, 403);

      const localViteRes = await app.inject({
        method: 'GET',
        url: '/api/projects',
        headers: { origin: 'http://localhost:5173', host: '127.0.0.1:4310' },
      });
      assert.equal(localViteRes.statusCode, 200);

      const zodBadRes = await app.inject({
        method: 'POST',
        url: '/api/projects',
        payload: { name: '' },
      });
      assert.equal(zodBadRes.statusCode, 400);

      // 3. Separate dataDir vs repoDir: logs stay inside dataDir (no msg_*.log in repoDir) and log API returns 200
      const agentRes = await app.inject({
        method: 'POST',
        url: '/api/agents',
        payload: {
          name: 'Fake Claude',
          adapter: 'generic-cli',
          executablePath: process.execPath,
          customCli: {
            promptMode: 'stdin',
            argsTemplate: `"${fakeClaudePath}"`,
            modelArgsTemplate: '',
            outputMode: 'jsonl-auto',
            versionArgs: `"${fakeClaudePath}" --version`,
          },
        },
      });
      const fakeGenericProfileId = (agentRes.json() as { profile: { id: string } }).profile.id;
      const claudeLikeProfile = db.getAgentProfile(fakeGenericProfileId)!;
      db.upsertAgentProfile({
        ...claudeLikeProfile,
        adapter: 'claude-code',
        executablePath: fakeClaudeExe,
        customCli: undefined,
      });

      const projRes = await app.inject({
        method: 'POST',
        url: '/api/projects',
        payload: { name: 'iso-log-proj', repoRoot: repoDir, initialProfileId: fakeGenericProfileId },
      });
      assert.equal(projRes.statusCode, 200);
      const projId = (projRes.json() as { project: { id: string } }).project.id;
      sessId = (projRes.json() as { project: { sessions: CliSession[] } }).project.sessions[0].id;

      // Concurrent sendMessage guard
      const [sendA, sendB] = await Promise.all([
        app.inject({
          method: 'POST',
          url: `/api/sessions/${sessId}/messages`,
          payload: { content: '测试并发与日志目录' },
        }),
        app.inject({
          method: 'POST',
          url: `/api/sessions/${sessId}/messages`,
          payload: { content: '重复并发请求' },
        }),
      ]);
      const statuses = [sendA.statusCode, sendB.statusCode].sort();
      assert.deepEqual(statuses, [200, 400]);

      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        const s = db.getSession(sessId);
        if (s && s.status !== 'running') break;
        await new Promise((r) => setTimeout(r, 50));
      }

      const repoFiles = await fs.readdir(repoDir);
      assert.equal(
        repoFiles.some((f) => f.endsWith('.log')),
        false,
        'project-dir session must never write msg_*.log into user repoRoot'
      );

      const detail = (await app.inject({ method: 'GET', url: `/api/sessions/${sessId}` })).json() as {
        messages: SessionMessage[];
      };
      const reply = detail.messages.find((m) => m.role === 'assistant')!;
      assert.equal(reply.status, 'completed');
      assert.equal(reply.content, 'DEDUP_OK', 'Claude stream_event + assistant snapshot must not duplicate text');

      const logRes = await app.inject({
        method: 'GET',
        url: `/api/sessions/${sessId}/messages/${reply.id}/log`,
      });
      assert.equal(logRes.statusCode, 200);
      assert.equal((logRes.json() as { exists: boolean }).exists, true);

      // 4. Blackboard proposal rejects stale expectedVersion and locked entries
      await app.inject({
        method: 'PUT',
        url: `/api/projects/${projId}/blackboard/entries`,
        payload: { key: 'cfg/db', title: 'DB', summary: 'v1', content: 'v1', locked: false },
      });
      await app.inject({
        method: 'PUT',
        url: `/api/projects/${projId}/blackboard/entries`,
        payload: { key: 'cfg/db', title: 'DB', summary: 'v2', content: 'v2', locked: false },
      });
      db.upsertBlackboardProposal({
        id: 'prop_stale_1',
        projectId: projId,
        sessionId: sessId,
        sessionTitle: 'S1',
        key: 'cfg/db',
        title: 'DB',
        summary: 'stale',
        content: 'stale overwrite',
        tags: [],
        reducer: 'replace',
        expectedVersion: 1,
        status: 'pending',
        createdAt: new Date().toISOString(),
      });
      const staleAcceptRes = await app.inject({
        method: 'POST',
        url: `/api/projects/${projId}/blackboard/proposals/prop_stale_1/resolve`,
        payload: { decision: 'accept' },
      });
      assert.equal(staleAcceptRes.statusCode, 400);

      // 5. Crash reconciliation recovers running/streaming state on startup while keeping nativeConversationId
      const sess = db.getSession(sessId)!;
      db.upsertSession({
        ...sess,
        status: 'running',
        ptyState: 'working',
        ptyPid: 999999,
        nativeConversationId: 'conv_keep_123',
        pendingPermission: {
          id: 'perm_stale',
          sessionId: sessId,
          title: 'stale perm',
          options: [{ optionId: 'allow_once', name: '允许' }],
          status: 'pending',
          createdAt: new Date().toISOString(),
        },
      });
      db.upsertSessionMessage({
        id: 'msg_stale_stream',
        sessionId: sessId,
        role: 'assistant',
        content: 'partial...',
        status: 'streaming',
        toolEvents: [],
        createdAt: new Date().toISOString(),
      });
    } finally {
      await app.close();
    }

    const restarted = await createServer({ dataDir, repoRoot: repoDir });
    try {
      const recovered = restarted.db.getSession(sessId)!;
      assert.ok(recovered);
      assert.equal(recovered.status, 'idle');
      assert.equal(recovered.ptyState, 'stopped');
      assert.equal(recovered.ptyPid, undefined);
      assert.equal(recovered.pendingPermission, undefined);
      assert.equal(recovered.nativeConversationId, 'conv_keep_123');
      const recoveredMsg = restarted.db.getSessionMessage('msg_stale_stream');
      assert.equal(recoveredMsg?.status, 'stopped');
    } finally {
      await restarted.app.close();
    }
  });

  it('coexists lightweight Live Sessions with DAG workflows: playbook provisioning, canvas DAG + cycle guard, and human takeover mark-passed', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'am-test-dag-live-'));
    tmpRoots.push(tmpDir);
    const dataDir = path.join(tmpDir, 'data');
    const repoDir = path.join(tmpDir, 'repo');
    await fs.mkdir(repoDir, { recursive: true });

    const { app, db } = await createServer({ dataDir, repoRoot: repoDir });
    try {
      // 1. Create a project with a free single CLI session
      const projRes = await app.inject({
        method: 'POST',
        url: '/api/projects',
        payload: { name: 'coexist-proj', repoRoot: repoDir, initialProfileId: 'mock-default' },
      });
      assert.equal(projRes.statusCode, 200);
      const proj = (projRes.json() as { project: { id: string; sessions: CliSession[] } }).project;
      const projId = proj.id;
      const freeSessA = proj.sessions[0].id;

      // 2. Start a dual-blind Playbook DAG inside the project -> creates 3 Live Sessions and drives them via SessionEngine
      const wfRes = await app.inject({
        method: 'POST',
        url: `/api/projects/${projId}/workflows/start`,
        payload: {
          mode: 'playbook',
          playbookId: 'dual-blind',
          goal: '设计并对比本地缓存失效策略',
          overrides: {
            agentA: 'mock-default',
            agentB: 'mock-default',
            aggregator: 'mock-default',
          },
        },
      });
      assert.equal(wfRes.statusCode, 200);
      const wfBody = wfRes.json() as { run: { id: string; nodeSessionIds?: Record<string, string> }; sessions: CliSession[] };
      assert.equal(wfBody.sessions.length, 3);
      assert.ok(wfBody.run.nodeSessionIds?.blind_a);
      assert.ok(wfBody.run.nodeSessionIds?.blind_b);
      assert.ok(wfBody.run.nodeSessionIds?.aggregator);

      const finishedWf = await waitForRunTerminal(db, wfBody.run.id);
      assert.equal(finishedWf.status, 'completed');

      // Every node's Live Session has real completed SessionMessages and workflowNodeStatus === 'passed'
      for (const sid of Object.values(wfBody.run.nodeSessionIds!)) {
        const s = db.getSession(sid)!;
        assert.equal(s.workflowRunId, wfBody.run.id);
        assert.equal(s.workflowNodeStatus, 'passed');
        const msgs = db.listSessionMessages(sid);
        assert.ok(msgs.some((m) => m.role === 'assistant' && m.status === 'completed' && m.content.trim().length > 0));
      }

      // 3. Canvas DAG execution reusing existing free sessions (A -> B), plus cycle detection
      const sessBRes = await app.inject({
        method: 'POST',
        url: `/api/projects/${projId}/sessions`,
        payload: { profileId: 'mock-default', title: 'Free CLI B' },
      });
      const freeSessB = (sessBRes.json() as { session: CliSession }).session.id;

      await app.inject({
        method: 'POST',
        url: `/api/sessions/${freeSessB}/contexts`,
        payload: { kind: 'cli', sourceSessionId: freeSessA, syncMode: 'latest' },
      });

      const canvasRunRes = await app.inject({
        method: 'POST',
        url: `/api/projects/${projId}/workflows/run-canvas`,
        payload: { goal: '基于 A 的分析写出 B 的实现', sessionIds: [freeSessA, freeSessB] },
      });
      assert.equal(canvasRunRes.statusCode, 200);
      const canvasRunId = (canvasRunRes.json() as { run: { id: string } }).run.id;
      const finishedCanvas = await waitForRunTerminal(db, canvasRunId);
      assert.equal(finishedCanvas.status, 'completed');

      // Adding B -> A creates a cycle and must be rejected with 400
      await app.inject({
        method: 'POST',
        url: `/api/sessions/${freeSessA}/contexts`,
        payload: { kind: 'cli', sourceSessionId: freeSessB, syncMode: 'latest' },
      });
      const cyclicRes = await app.inject({
        method: 'POST',
        url: `/api/projects/${projId}/workflows/run-canvas`,
        payload: { goal: '环路检测', sessionIds: [freeSessA, freeSessB] },
      });
      assert.equal(cyclicRes.statusCode, 400);

      // 4. Human-in-the-loop takeover: step1 fails -> user fixes in Live Session & marks passed -> step2 completes
      const failScript = path.join(tmpDir, 'fail-once.mjs');
      await fs.writeFile(
        failScript,
        [
          "if (process.argv.includes('--version')) { console.log('fail-once 1.0'); process.exit(0); }",
          "console.error('simulated node failure');",
          'process.exit(1);',
        ].join('\n'),
        'utf8'
      );
      const failAgentRes = await app.inject({
        method: 'POST',
        url: '/api/agents',
        payload: {
          name: 'Fail Once CLI',
          adapter: 'generic-cli',
          executablePath: process.execPath,
          customCli: {
            promptMode: 'stdin',
            argsTemplate: `"${failScript}"`,
            modelArgsTemplate: '',
            outputMode: 'plain-text',
            versionArgs: `"${failScript}" --version`,
          },
        },
      });
      const failProfId = (failAgentRes.json() as { profile: { id: string } }).profile.id;

      const takeoverRunRes = await app.inject({
        method: 'POST',
        url: `/api/projects/${projId}/workflows/start`,
        payload: {
          mode: 'custom',
          goal: '人工接管测试',
          graph: {
            id: 'graph_takeover_1',
            name: '失败接管恢复流',
            repoRoot: repoDir,
            nodes: [
              {
                id: 'step1',
                kind: 'agent',
                title: '易错节点 1',
                promptTemplate: 'step1',
                assignedProfileId: failProfId,
                workspaceMode: 'isolated-dir',
                position: { x: 40, y: 80 },
              },
              {
                id: 'step2',
                kind: 'aggregator',
                title: '下游节点 2',
                promptTemplate: 'step2',
                assignedProfileId: 'mock-default',
                workspaceMode: 'isolated-dir',
                position: { x: 360, y: 80 },
              },
            ],
            edges: [
              {
                id: 'e_1_2',
                sourceNodeId: 'step1',
                targetNodeId: 'step2',
                edgeKind: 'context_flow',
                policy: {
                  shareMode: 'artifact_only',
                  timing: 'on_all_upstream_done',
                },
              },
            ],
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
        },
      });
      assert.equal(takeoverRunRes.statusCode, 200);
      const takeoverRun = (takeoverRunRes.json() as { run: { id: string; nodeSessionIds?: Record<string, string> } }).run;

      const failedRun = await waitForRunTerminal(db, takeoverRun.id);
      assert.equal(failedRun.status, 'failed');
      const step1Sid = takeoverRun.nodeSessionIds!.step1;
      assert.equal(db.getSession(step1Sid)?.workflowNodeStatus, 'failed');
      assert.equal(
        db.listNodeExecutions(takeoverRun.id).some((e) => e.nodeId === 'step2'),
        false
      );

      // Simulate user switching step1's session to mock-default and continuing chat to fix it
      await app.inject({
        method: 'PATCH',
        url: `/api/sessions/${step1Sid}`,
        payload: { profileId: 'mock-default' },
      });
      await app.inject({
        method: 'POST',
        url: `/api/sessions/${step1Sid}/messages`,
        payload: { content: '人工补救完成方案' },
      });
      const waitStep1Idle = Date.now() + 8000;
      while (Date.now() < waitStep1Idle) {
        if (db.getSession(step1Sid)?.status === 'idle') break;
        await new Promise((r) => setTimeout(r, 40));
      }

      // Mark step1 passed -> step2 runs automatically and run completes!
      const markRes = await app.inject({
        method: 'POST',
        url: `/api/runs/${takeoverRun.id}/nodes/step1/mark-passed`,
        payload: {},
      });
      assert.equal(markRes.statusCode, 200);

      const resumedComplete = await waitForRunTerminal(db, takeoverRun.id);
      assert.equal(resumedComplete.status, 'completed');
      assert.equal(
        db.getSession(takeoverRun.nodeSessionIds!.step2)?.workflowNodeStatus,
        'passed'
      );
    } finally {
      await app.close();
    }
  });

  it('aligns PTY cwd with customWorkspacePath, keeps borrowed canvas sessions free & detachable, and syncs cancelled workflow node statuses', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'am-test-wf-pty-fixes-'));
    tmpRoots.push(tmpDir);
    const dataDir = path.join(tmpDir, 'data');
    const repoDir = path.join(tmpDir, 'repo');
    await fs.mkdir(repoDir, { recursive: true });

    const { app, db, sessionEngine } = await createServer({ dataDir, repoRoot: repoDir });
    const ptyMgr = new PtyManager(db, sessionEngine);
    try {
      // 1. PTY cwd alignment with customWorkspacePath and clearing on workspaceMode change
      const projRes = await app.inject({
        method: 'POST',
        url: '/api/projects',
        payload: { name: 'wf-pty-fixes', repoRoot: repoDir, initialProfileId: 'mock-default' },
      });
      assert.equal(projRes.statusCode, 200);
      const proj = (projRes.json() as { project: { id: string; sessions: CliSession[] } }).project;
      const projId = proj.id;
      const sessAId = proj.sessions[0].id;

      const customWorktreeDir = path.join(tmpDir, 'custom-wt');
      db.upsertSession({
        ...db.getSession(sessAId)!,
        customWorkspacePath: customWorktreeDir,
      });

      const resolvedCustomCwd = await ptyMgr.resolveSessionCwd(
        db.getProject(projId)!,
        db.getSession(sessAId)!
      );
      assert.equal(resolvedCustomCwd, path.resolve(customWorktreeDir));

      const switchWsRes = await app.inject({
        method: 'PATCH',
        url: `/api/sessions/${sessAId}`,
        payload: { workspaceMode: 'project-dir' },
      });
      assert.equal(switchWsRes.statusCode, 200);
      assert.equal(db.getSession(sessAId)?.customWorkspacePath, undefined);
      const resolvedProjCwd = await ptyMgr.resolveSessionCwd(
        db.getProject(projId)!,
        db.getSession(sessAId)!
      );
      assert.equal(resolvedProjCwd, path.resolve(repoDir));

      // 2. workflowBinding ('owned' for playbook vs 'borrowed' for reused canvas sessions) + detachWorkflow
      const pbRes = await app.inject({
        method: 'POST',
        url: `/api/projects/${projId}/workflows/start`,
        payload: {
          mode: 'playbook',
          playbookId: 'dual-blind',
          goal: '验证工作流会话归属标记',
          overrides: {
            agentA: 'mock-default',
            agentB: 'mock-default',
            aggregator: 'mock-default',
          },
        },
      });
      assert.equal(pbRes.statusCode, 200);
      const pbBody = pbRes.json() as {
        run: { id: string; nodeSessionIds?: Record<string, string> };
      };
      const pbDone = await waitForRunTerminal(db, pbBody.run.id);
      assert.equal(pbDone.status, 'completed');
      for (const sid of Object.values(pbBody.run.nodeSessionIds!)) {
        assert.equal(db.getSession(sid)?.workflowBinding, 'owned');
      }

      const sessBRes = await app.inject({
        method: 'POST',
        url: `/api/projects/${projId}/sessions`,
        payload: { profileId: 'mock-default', title: 'Free CLI B' },
      });
      assert.equal(sessBRes.statusCode, 200);
      const sessBId = (sessBRes.json() as { session: CliSession }).session.id;

      await app.inject({
        method: 'POST',
        url: `/api/sessions/${sessBId}/contexts`,
        payload: { kind: 'cli', sourceSessionId: sessAId, syncMode: 'latest' },
      });

      const canvasRunRes = await app.inject({
        method: 'POST',
        url: `/api/projects/${projId}/workflows/run-canvas`,
        payload: { goal: '借用自由会话跑拓扑', sessionIds: [sessAId, sessBId] },
      });
      assert.equal(canvasRunRes.statusCode, 200);
      const canvasRunId = (canvasRunRes.json() as { run: { id: string } }).run.id;
      const canvasDone = await waitForRunTerminal(db, canvasRunId);
      assert.equal(canvasDone.status, 'completed');
      assert.equal(db.getSession(sessAId)?.workflowBinding, 'borrowed');
      assert.equal(db.getSession(sessBId)?.workflowBinding, 'borrowed');

      // Detach sessA -> clears all workflow fields
      const detachRes = await app.inject({
        method: 'PATCH',
        url: `/api/sessions/${sessAId}`,
        payload: { detachWorkflow: true },
      });
      assert.equal(detachRes.statusCode, 200);
      const detachedA = db.getSession(sessAId)!;
      assert.equal(detachedA.workflowRunId, undefined);
      assert.equal(detachedA.workflowNodeId, undefined);
      assert.equal(detachedA.workflowRole, undefined);
      assert.equal(detachedA.workflowNodeStatus, undefined);
      assert.equal(detachedA.workflowBinding, undefined);
      assert.equal(detachedA.customWorkspacePath, undefined);

      // Re-running canvas without explicit sessionIds still treats detached + borrowed sessions as free
      const autoFreeCanvasRes = await app.inject({
        method: 'POST',
        url: `/api/projects/${projId}/workflows/run-canvas`,
        payload: { goal: '二次自动拾取自由与借用会话' },
      });
      assert.equal(autoFreeCanvasRes.statusCode, 200);
      const autoFreeRun = (
        autoFreeCanvasRes.json() as { run: { id: string; nodeSessionIds?: Record<string, string> } }
      ).run;
      const autoFreeDone = await waitForRunTerminal(db, autoFreeRun.id);
      assert.equal(autoFreeDone.status, 'completed');
      const autoFreeSids = new Set(Object.values(autoFreeRun.nodeSessionIds ?? {}));
      assert.equal(autoFreeSids.has(sessAId), true);
      assert.equal(autoFreeSids.has(sessBId), true);
      for (const ownedSid of Object.values(pbBody.run.nodeSessionIds!)) {
        assert.equal(autoFreeSids.has(ownedSid), false);
      }

      // 3. cancelRun syncs unstarted downstream 'pending' sessions to 'stopped'
      const slowScript = path.join(tmpDir, 'slow-cli.mjs');
      await fs.writeFile(
        slowScript,
        [
          "if (process.argv.includes('--version')) { console.log('slow-cli 1.0'); process.exit(0); }",
          "setTimeout(() => { console.log('SLOW_DONE'); process.exit(0); }, 15000);",
        ].join('\n'),
        'utf8'
      );
      const slowAgentRes = await app.inject({
        method: 'POST',
        url: '/api/agents',
        payload: {
          name: 'Slow CLI',
          adapter: 'generic-cli',
          executablePath: process.execPath,
          customCli: {
            promptMode: 'stdin',
            argsTemplate: `"${slowScript}"`,
            modelArgsTemplate: '',
            outputMode: 'plain-text',
            versionArgs: `"${slowScript}" --version`,
          },
        },
      });
      assert.equal(slowAgentRes.statusCode, 200);
      const slowProfId = (slowAgentRes.json() as { profile: { id: string } }).profile.id;

      const cancelTestRunRes = await app.inject({
        method: 'POST',
        url: `/api/projects/${projId}/workflows/start`,
        payload: {
          mode: 'custom',
          goal: '验证整条工作流中止同步下游状态',
          graph: {
            id: 'graph_cancel_sync_1',
            name: '中止同步测试流',
            repoRoot: repoDir,
            nodes: [
              {
                id: 'slow1',
                kind: 'agent',
                title: '慢节点 1',
                promptTemplate: 'slow1',
                assignedProfileId: slowProfId,
                workspaceMode: 'isolated-dir',
                position: { x: 40, y: 80 },
              },
              {
                id: 'downstream2',
                kind: 'aggregator',
                title: '下游节点 2',
                promptTemplate: 'downstream2',
                assignedProfileId: 'mock-default',
                workspaceMode: 'isolated-dir',
                position: { x: 360, y: 80 },
              },
            ],
            edges: [
              {
                id: 'e_slow_down',
                sourceNodeId: 'slow1',
                targetNodeId: 'downstream2',
                edgeKind: 'context_flow',
                policy: {
                  shareMode: 'artifact_only',
                  timing: 'on_all_upstream_done',
                },
              },
            ],
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
        },
      });
      assert.equal(cancelTestRunRes.statusCode, 200);
      const cancelTestRun = (
        cancelTestRunRes.json() as { run: { id: string; nodeSessionIds?: Record<string, string> } }
      ).run;
      const slow1Sid = cancelTestRun.nodeSessionIds!.slow1;
      const downstream2Sid = cancelTestRun.nodeSessionIds!.downstream2;

      const waitRunningDeadline = Date.now() + 8000;
      while (Date.now() < waitRunningDeadline) {
        if (db.getSession(slow1Sid)?.workflowNodeStatus === 'running') break;
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.equal(db.getSession(slow1Sid)?.workflowNodeStatus, 'running');
      assert.equal(db.getSession(downstream2Sid)?.workflowNodeStatus, 'pending');

      // Detaching a running session must be rejected with 400
      const detachRunningRes = await app.inject({
        method: 'PATCH',
        url: `/api/sessions/${slow1Sid}`,
        payload: { detachWorkflow: true },
      });
      assert.equal(detachRunningRes.statusCode, 400);

      const cancelRes = await app.inject({
        method: 'POST',
        url: `/api/runs/${cancelTestRun.id}/cancel`,
      });
      assert.equal(cancelRes.statusCode, 200);

      assert.equal(db.getRun(cancelTestRun.id)?.status, 'cancelled');
      assert.equal(db.getSession(slow1Sid)?.workflowNodeStatus, 'stopped');
      assert.equal(db.getSession(downstream2Sid)?.workflowNodeStatus, 'stopped');

      const waitIdleDeadline = Date.now() + 8000;
      while (Date.now() < waitIdleDeadline) {
        if (db.getSession(slow1Sid)?.status === 'idle') break;
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.equal(db.getSession(slow1Sid)?.status, 'idle');
    } finally {
      await ptyMgr.disposeAll();
      await app.close();
    }
  });

  it('handles /compact slash command cleanly and drops context usage until next CLI measurement', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'am-test-compact-'));
    tmpRoots.push(tmpDir);
    const repoDir = path.join(tmpDir, 'repo');
    const dataDir = path.join(tmpDir, 'data');
    await fs.mkdir(repoDir, { recursive: true });
    await fs.mkdir(dataDir, { recursive: true });

    const fakeAcpScript = path.join(tmpDir, 'fake-acp.mjs');
    const promptLogPath = path.join(tmpDir, 'acp-prompts.json');
    await fs.writeFile(
      fakeAcpScript,
      [
        "import fs from 'node:fs';",
        "import readline from 'node:readline';",
        `const promptLogPath = ${JSON.stringify(promptLogPath)};`,
        "const recordedPrompts = [];",
        "const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });",
        "const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');",
        "let turn = 0;",
        "rl.on('line', (line) => {",
        "  if (!line.trim()) return;",
        "  const msg = JSON.parse(line);",
        "  if (msg.method === 'initialize') {",
        "    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });",
        "    return;",
        "  }",
        "  if (msg.method === 'session/new') {",
        "    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp_compact_1' } });",
        "    send({",
        "      jsonrpc: '2.0',",
        "      method: 'session/update',",
        "      params: {",
        "        sessionId: 'acp_compact_1',",
        "        update: {",
        "          sessionUpdate: 'available_commands_update',",
        "          availableCommands: [",
        "            { name: 'compact', description: 'Compact history' },",
        "            { name: 'plan', description: 'Enter plan mode', input: { hint: '<task>' } },",
        "            { name: 'unslop', description: 'Polish UI' }",
        "          ]",
        "        }",
        "      }",
        "    });",
        "    return;",
        "  }",
        "  if (msg.method === 'session/prompt') {",
        "    turn += 1;",
        "    const blocks = Array.isArray(msg.params?.prompt) ? msg.params.prompt : [];",
        "    recordedPrompts.push(blocks.map((b) => b.text));",
        "    fs.writeFileSync(promptLogPath, JSON.stringify(recordedPrompts, null, 2));",
        "    const sid = msg.params?.sessionId ?? 'acp_compact_1';",
        "    if (turn === 1) {",
        "      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '分析完毕' } } } });",
        "      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'usage_update', used: 280000, size: 1048576 } } });",
        "      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', usage: { inputTokens: 279000, outputTokens: 1000 } } });",
        "      return;",
        "    }",
        "    if (turn === 2) {",
        "      // /compact emits summarizer token usage without agent_message_chunk",
        "      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'usage_update', used: 316352, size: 1048576 } } });",
        "      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', usage: { inputTokens: 313638, outputTokens: 2714 } } });",
        "      return;",
        "    }",
        "    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '继续执行中' } } } });",
        "    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'usage_update', used: 18500, size: 1048576 } } });",
        "    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', usage: { inputTokens: 18000, outputTokens: 500 } } });",
        "  }",
        "});",
      ].join('\n'),
      'utf8'
    );

    const { app, db, sessionEngine } = await createServer({
      repoRoot: repoDir,
      dataDir,
    });

    try {
      const projRes = await app.inject({
        method: 'POST',
        url: '/api/projects',
        payload: { name: 'Compact Proj', repoRoot: repoDir },
      });
      assert.equal(projRes.statusCode, 200);
      const projId = (projRes.json() as { project: { id: string } }).project.id;

      const agentRes = await app.inject({
        method: 'POST',
        url: '/api/agents',
        payload: {
          name: 'Fake ACP CLI',
          adapter: 'generic-cli',
          executablePath: process.execPath,
          extraArgs: [fakeAcpScript],
          env: { AM_PROTOCOL: 'acp' },
        },
      });
      assert.equal(agentRes.statusCode, 200);
      const profId = (agentRes.json() as { profile: { id: string } }).profile.id;

      const sessRes = await app.inject({
        method: 'POST',
        url: `/api/projects/${projId}/sessions`,
        payload: {
          title: 'ACP 会话',
          profileId: profId,
          workspaceMode: 'project-dir',
        },
      });
      assert.equal(sessRes.statusCode, 200);
      const sid = (sessRes.json() as { session: CliSession }).session.id;

      // Mount an external context to confirm /compact passes through raw without mounted prefix
      const mountRes = await app.inject({
        method: 'POST',
        url: `/api/sessions/${sid}/contexts`,
        payload: {
          kind: 'text',
          title: '参考片段',
          content: '这里是一段不会被注入到 /compact 指令中的外部上下文参考。',
        },
      });
      assert.equal(mountRes.statusCode, 200);

      // Turn 1: normal high-context prompt
      const t1 = await sessionEngine.sendMessage(sid, '正常分析');
      const m1 = await sessionEngine.waitForMessageCompletion(t1.assistantMessage.id);
      assert.equal(m1.status, 'completed');
      const sAfter1 = db.getSession(sid)!;
      assert.equal(sAfter1.lastReportedInputTokens, 280000);
      assert.equal(sAfter1.contextCompactedPendingRefresh, undefined);
      assert.equal(sAfter1.availableCommands?.length, 3);
      assert.deepEqual(
        getSessionSlashCommands(sAfter1, 'antigravity-cli').map((c) => c.name),
        ['compact', 'plan', 'unslop']
      );
      assert.equal(sAfter1.availableCommands?.[1]?.inputHint, '<task>');
      assert.equal(sAfter1.availableCommands?.[0]?.source, 'cli');

      // Turn 2: /compact command
      const t2 = await sessionEngine.sendMessage(sid, '  /compact  ');
      const m2 = await sessionEngine.waitForMessageCompletion(t2.assistantMessage.id);
      assert.equal(m2.status, 'completed');
      assert.match(m2.content, /已完成上下文压缩/);
      assert.equal(m2.contextUsedTokens, undefined);
      assert.equal(m2.inputTokens, 313638);
      assert.equal(m2.outputTokens, 2714);

      const sAfter2 = db.getSession(sid)!;
      assert.ok(sAfter2.lastCompactedAt);
      assert.equal(sAfter2.lastReportedInputTokens, 2714);
      assert.equal(sAfter2.contextCompactedPendingRefresh, true);
      const usageAfter2 = computeSessionContextUsage(sAfter2);
      assert.equal(usageAfter2.selfTokens, 2714);
      assert.equal(usageAfter2.compactedPendingRefresh, true);

      const promptsSent = JSON.parse(await fs.readFile(promptLogPath, 'utf8')) as string[][];
      assert.deepEqual(promptsSent[1], ['/compact']);

      // Turn 3: next normal prompt recalibrates to CLI-reported window size
      const t3 = await sessionEngine.sendMessage(sid, '继续任务');
      const m3 = await sessionEngine.waitForMessageCompletion(t3.assistantMessage.id);
      assert.equal(m3.status, 'completed');
      assert.equal(m3.content, '继续执行中');

      const sAfter3 = db.getSession(sid)!;
      assert.equal(sAfter3.lastReportedInputTokens, 18500);
      assert.equal(sAfter3.contextCompactedPendingRefresh, undefined);
      const usageAfter3 = computeSessionContextUsage(sAfter3);
      assert.equal(usageAfter3.compactedPendingRefresh, false);
      assert.ok(usageAfter3.selfTokens < 20000);

      // Turn 4: non-/compact slash command keeps command at start ahead of mounted context
      const t4 = await sessionEngine.sendMessage(sid, '/plan 优化登录流程');
      const m4 = await sessionEngine.waitForMessageCompletion(t4.assistantMessage.id);
      assert.equal(m4.status, 'completed');
      const promptsAfter4 = JSON.parse(await fs.readFile(promptLogPath, 'utf8')) as string[][];
      const sent4 = promptsAfter4[3]?.[0] ?? '';
      assert.ok(sent4.startsWith('/plan 优化登录流程\n\n'));
      assert.match(sent4, /不会被注入到 \/compact 指令中的外部上下文参考/);
    } finally {
      await app.close();
    }
  });
});
