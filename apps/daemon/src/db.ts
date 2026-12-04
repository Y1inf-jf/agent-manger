import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { getDefaultAgentProfiles } from '@agent-manager/adapters';
import type {
  AgentProfile,
  ApprovalItem,
  AuditEventRecord,
  BlackboardEntry,
  BlackboardEvent,
  BlackboardProposal,
  BlackboardRevision,
  CliSession,
  ContextArtifact,
  DispatchSkill,
  NodeExecution,
  RunRecord,
  SessionMessage,
  WorkspaceProject,
} from '@agent-manager/shared';

export class AppDatabase {
  readonly db: DatabaseSync;
  readonly dataDir: string;
  private txDepth = 0;

  constructor(dataDir: string) {
    this.dataDir = dataDir;
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(path.join(dataDir, 'skills'), { recursive: true });
    fs.mkdirSync(path.join(dataDir, 'runs'), { recursive: true });

    this.db = new DatabaseSync(path.join(dataDir, 'state.db'));
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
    this.initSchema();
    this.seedDefaults();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS agent_profiles (
        id TEXT PRIMARY KEY,
        data TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS dispatch_skills (
        id TEXT PRIMARY KEY,
        slug TEXT NOT NULL UNIQUE,
        data TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        data TEXT NOT NULL,
        started_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS node_executions (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        node_id TEXT NOT NULL,
        round INTEGER NOT NULL,
        data TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS context_artifacts (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        node_id TEXT NOT NULL,
        round INTEGER NOT NULL,
        data TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS approval_items (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        status TEXT NOT NULL,
        data TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS audit_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL,
        node_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        data TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        data TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS cli_sessions (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        data TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS session_messages (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        data TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS blackboard_entries (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        entry_key TEXT NOT NULL,
        data TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(project_id, entry_key)
      );
      CREATE TABLE IF NOT EXISTS blackboard_proposals (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        status TEXT NOT NULL,
        data TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS blackboard_revisions (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        entry_key TEXT NOT NULL,
        version INTEGER NOT NULL,
        data TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS blackboard_events (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        data TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_node_executions_run_round ON node_executions(run_id, round);
      CREATE INDEX IF NOT EXISTS idx_context_artifacts_run_round ON context_artifacts(run_id, round);
      CREATE INDEX IF NOT EXISTS idx_approval_items_run_created ON approval_items(run_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_audit_events_run_node_id ON audit_events(run_id, node_id, id);
      CREATE INDEX IF NOT EXISTS idx_cli_sessions_project_created ON cli_sessions(project_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_session_messages_session_created ON session_messages(session_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_blackboard_entries_project_updated ON blackboard_entries(project_id, updated_at);
      CREATE INDEX IF NOT EXISTS idx_blackboard_proposals_project_status_created ON blackboard_proposals(project_id, status, created_at);
      CREATE INDEX IF NOT EXISTS idx_blackboard_revisions_project_key_ver ON blackboard_revisions(project_id, entry_key, version);
      CREATE INDEX IF NOT EXISTS idx_blackboard_events_project_created ON blackboard_events(project_id, created_at);
    `);
  }

  withTransaction<T>(fn: () => T): T {
    if (this.txDepth > 0) {
      return fn();
    }
    this.txDepth++;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore rollback error
      }
      throw err;
    } finally {
      this.txDepth--;
    }
  }

  reconcileStaleStateOnStartup(): {
    recoveredSessions: number;
    recoveredMessages: number;
    recoveredRuns: number;
  } {
    const now = new Date().toISOString();
    return this.withTransaction(() => {
      let recoveredSessions = 0;
      let recoveredMessages = 0;
      let recoveredRuns = 0;

      const sessionRows = this.db
        .prepare('SELECT id, data FROM cli_sessions')
        .all() as Array<{ id: string; data: string }>;
      for (const row of sessionRows) {
        const s = this.normalizeSession(JSON.parse(row.data) as CliSession);
        const hasActivePty =
          s.ptyState === 'idle' || s.ptyState === 'working' || s.ptyState === 'permission';
        if (s.status === 'running' || s.pendingPermission || hasActivePty) {
          const recovered: CliSession = {
            ...s,
            status: s.status === 'running' ? 'idle' : s.status,
            ptyState: hasActivePty ? 'stopped' : s.ptyState,
            ptyPid: undefined,
            activeStep: undefined,
            runningSince: undefined,
            pendingPermission: undefined,
            updatedAt: now,
          };
          this.upsertSession(recovered);
          recoveredSessions++;
        }
      }

      const streamingRows = this.db
        .prepare(`SELECT id, data FROM session_messages WHERE data LIKE '%"streaming"%'`)
        .all() as Array<{ id: string; data: string }>;
      for (const row of streamingRows) {
        const msg = JSON.parse(row.data) as SessionMessage;
        if (msg.status === 'streaming') {
          const updatedMsg: SessionMessage = {
            ...msg,
            status: 'stopped',
            errorMessage: msg.errorMessage || 'Daemon 已重启，上一轮流式输出已中断',
            finishedAt: now,
          };
          this.upsertSessionMessage(updatedMsg);
          recoveredMessages++;
        }
      }

      const runningRuns = this.db
        .prepare(`SELECT id, data FROM runs WHERE status = 'running'`)
        .all() as Array<{ id: string; data: string }>;
      for (const row of runningRuns) {
        const run = JSON.parse(row.data) as RunRecord;
        run.status = 'cancelled';
        run.finishedAt = now;
        this.upsertRun(run);
        for (const exec of this.listNodeExecutions(run.id)) {
          if (exec.status === 'running' || exec.status === 'pending') {
            exec.status = 'stopped';
            exec.errorMessage = exec.errorMessage || 'Daemon 已重启，运行已中止';
            exec.finishedAt = now;
            this.upsertNodeExecution(exec);
          }
        }
        recoveredRuns++;
      }

      return { recoveredSessions, recoveredMessages, recoveredRuns };
    });
  }

  private seedDefaults(): void {
    const profileCountRow = this.db
      .prepare('SELECT COUNT(*) as cnt FROM agent_profiles')
      .get() as { cnt: number };

    if (profileCountRow.cnt === 0) {
      for (const profile of getDefaultAgentProfiles()) {
        this.upsertAgentProfile(profile);
      }
    }

    const skillCountRow = this.db
      .prepare('SELECT COUNT(*) as cnt FROM dispatch_skills')
      .get() as { cnt: number };

    if (skillCountRow.cnt === 0) {
      const now = new Date().toISOString();
      const starterSkill: DispatchSkill = {
        id: 'skill_dual_arch_review',
        name: '双盲方案 + 独立审查技能',
        slug: 'dual-blind-arch-review',
        description: '遇到架构、方案选型或系统设计任务时，自动拆分为两路隔离探索 + 1 路汇总对比',
        triggerKeywords: ['架构', '方案', '设计', '选型', '对比'],
        autoRunMode: 'assisted',
        decompositionGuide: '拆为视角A（架构解耦）、视角B（风险与边界）两路隔离并行，再汇总对比。',
        subtaskTemplates: [
          {
            roleKey: 'arch_a',
            titlePattern: '视角 A：核心架构与模块拆分',
            taskType: 'architecture',
            workspaceMode: 'isolated-dir',
            promptHint: '从模块边界、接口定义与快速落地角度提出完整方案',
          },
          {
            roleKey: 'arch_b',
            titlePattern: '视角 B：高风险边界与容错设计',
            taskType: 'risk_analysis',
            workspaceMode: 'isolated-dir',
            promptHint: '独立思考并发冲突、权限隔离、异常止损等风险点',
          },
          {
            roleKey: 'synth',
            titlePattern: '汇聚对比与最终裁决',
            taskType: 'synthesis',
            workspaceMode: 'isolated-dir',
            promptHint: '对比 A/B 两份独立结论的优劣并输出最终合并方案',
          },
        ],
        routingRules: [
          {
            taskType: 'architecture',
            targetProfileId: 'claude-default',
            reason: '默认优先指派 Claude Code 负责架构拆分',
          },
          {
            taskType: 'risk_analysis',
            targetProfileId: 'opencode-default',
            reason: '默认指派 OpenCode 从独立视角做边界分析',
          },
          {
            taskType: 'synthesis',
            targetProfileId: 'zcode-default',
            reason: '默认指派 ZCode 负责汇总对比',
          },
        ],
        contextRules: [
          {
            fromTaskType: 'architecture',
            toTaskType: 'synthesis',
            policy: {
              shareMode: 'artifact_only',
              timing: 'on_all_upstream_done',
              filter: { stripToolOutputs: true, maxTokens: 4000 },
            },
          },
          {
            fromTaskType: 'risk_analysis',
            toTaskType: 'synthesis',
            policy: {
              shareMode: 'artifact_only',
              timing: 'on_all_upstream_done',
              filter: { stripToolOutputs: true, maxTokens: 4000 },
            },
          },
        ],
        defaultStopLoss: {
          maxRounds: 2,
          maxBudgetUsd: 5,
          onExceed: 'pause_for_human',
        },
        markdownPath: path.join(this.dataDir, 'skills', 'dual-blind-arch-review.skill.md'),
        createdAt: now,
        updatedAt: now,
      };
      this.upsertSkill(starterSkill);
      fs.writeFileSync(starterSkill.markdownPath, renderSkillMarkdown(starterSkill), 'utf8');
    }
  }

  private normalizeProfile(profile: AgentProfile): AgentProfile {
    return {
      ...profile,
      availableModels: profile.availableModels ?? [],
      supportsModelSelection: true,
    };
  }

  listAgentProfiles(): AgentProfile[] {
    const rows = this.db.prepare('SELECT data FROM agent_profiles').all() as Array<{ data: string }>;
    return rows.map((r) => this.normalizeProfile(JSON.parse(r.data) as AgentProfile));
  }

  getAgentProfile(id: string): AgentProfile | null {
    const row = this.db.prepare('SELECT data FROM agent_profiles WHERE id = ?').get(id) as
      | { data: string }
      | undefined;
    return row ? this.normalizeProfile(JSON.parse(row.data) as AgentProfile) : null;
  }

  upsertAgentProfile(profile: AgentProfile): void {
    this.db
      .prepare('INSERT OR REPLACE INTO agent_profiles (id, data) VALUES (?, ?)')
      .run(profile.id, JSON.stringify(profile));
  }

  deleteAgentProfile(id: string): void {
    this.db.prepare('DELETE FROM agent_profiles WHERE id = ?').run(id);
  }

  listSkills(): DispatchSkill[] {
    const rows = this.db
      .prepare('SELECT data FROM dispatch_skills ORDER BY updated_at DESC')
      .all() as Array<{ data: string }>;
    return rows.map((r) => JSON.parse(r.data) as DispatchSkill);
  }

  getSkill(id: string): DispatchSkill | null {
    const row = this.db.prepare('SELECT data FROM dispatch_skills WHERE id = ?').get(id) as
      | { data: string }
      | undefined;
    return row ? (JSON.parse(row.data) as DispatchSkill) : null;
  }

  upsertSkill(skill: DispatchSkill): void {
    this.db
      .prepare('INSERT OR REPLACE INTO dispatch_skills (id, slug, data, updated_at) VALUES (?, ?, ?, ?)')
      .run(skill.id, skill.slug, JSON.stringify(skill), skill.updatedAt);
  }

  deleteSkill(id: string): void {
    this.db.prepare('DELETE FROM dispatch_skills WHERE id = ?').run(id);
  }

  listRuns(): RunRecord[] {
    const rows = this.db
      .prepare('SELECT data FROM runs ORDER BY started_at DESC LIMIT 50')
      .all() as Array<{ data: string }>;
    return rows.map((r) => JSON.parse(r.data) as RunRecord);
  }

  listRunsByProject(projectId: string): RunRecord[] {
    const rows = this.db
      .prepare('SELECT data FROM runs ORDER BY started_at DESC LIMIT 100')
      .all() as Array<{ data: string }>;
    return rows
      .map((r) => JSON.parse(r.data) as RunRecord)
      .filter((r) => r.projectId === projectId)
      .slice(0, 20);
  }

  getRun(id: string): RunRecord | null {
    const row = this.db.prepare('SELECT data FROM runs WHERE id = ?').get(id) as
      | { data: string }
      | undefined;
    return row ? (JSON.parse(row.data) as RunRecord) : null;
  }

  upsertRun(run: RunRecord): void {
    this.db
      .prepare('INSERT OR REPLACE INTO runs (id, status, data, started_at) VALUES (?, ?, ?, ?)')
      .run(run.id, run.status, JSON.stringify(run), run.startedAt);
  }

  deleteRun(id: string): boolean {
    return this.withTransaction(() => {
      const existing = this.db.prepare('SELECT id FROM runs WHERE id = ?').get(id) as
        | { id: string }
        | undefined;
      if (!existing) return false;
      this.db.prepare('DELETE FROM node_executions WHERE run_id = ?').run(id);
      this.db.prepare('DELETE FROM context_artifacts WHERE run_id = ?').run(id);
      this.db.prepare('DELETE FROM approval_items WHERE run_id = ?').run(id);
      this.db.prepare('DELETE FROM audit_events WHERE run_id = ?').run(id);
      this.db.prepare('DELETE FROM runs WHERE id = ?').run(id);
      return true;
    });
  }

  listNodeExecutions(runId: string): NodeExecution[] {
    const rows = this.db
      .prepare('SELECT data FROM node_executions WHERE run_id = ? ORDER BY round ASC, id ASC')
      .all(runId) as Array<{ data: string }>;
    return rows.map((r) => JSON.parse(r.data) as NodeExecution);
  }

  upsertNodeExecution(exec: NodeExecution): void {
    this.db
      .prepare(
        'INSERT OR REPLACE INTO node_executions (id, run_id, node_id, round, data) VALUES (?, ?, ?, ?, ?)'
      )
      .run(exec.id, exec.runId, exec.nodeId, exec.round, JSON.stringify(exec));
  }

  listArtifacts(runId: string): ContextArtifact[] {
    const rows = this.db
      .prepare('SELECT data FROM context_artifacts WHERE run_id = ? ORDER BY round ASC, id ASC')
      .all(runId) as Array<{ data: string }>;
    return rows.map((r) => JSON.parse(r.data) as ContextArtifact);
  }

  upsertArtifact(artifact: ContextArtifact): void {
    this.db
      .prepare(
        'INSERT OR REPLACE INTO context_artifacts (id, run_id, node_id, round, data) VALUES (?, ?, ?, ?, ?)'
      )
      .run(artifact.id, artifact.runId, artifact.nodeId, artifact.round, JSON.stringify(artifact));
  }

  listApprovals(runId?: string): ApprovalItem[] {
    const rows = (
      runId
        ? this.db
            .prepare('SELECT data FROM approval_items WHERE run_id = ? ORDER BY created_at DESC')
            .all(runId)
        : this.db.prepare('SELECT data FROM approval_items ORDER BY created_at DESC').all()
    ) as Array<{ data: string }>;
    return rows.map((r) => JSON.parse(r.data) as ApprovalItem);
  }

  getApproval(id: string): ApprovalItem | null {
    const row = this.db.prepare('SELECT data FROM approval_items WHERE id = ?').get(id) as
      | { data: string }
      | undefined;
    return row ? (JSON.parse(row.data) as ApprovalItem) : null;
  }

  upsertApproval(item: ApprovalItem): void {
    this.db
      .prepare(
        'INSERT OR REPLACE INTO approval_items (id, run_id, status, data, created_at) VALUES (?, ?, ?, ?, ?)'
      )
      .run(item.id, item.runId, item.status, JSON.stringify(item), item.createdAt);
  }

  appendAuditEvent(runId: string, nodeId: string, eventType: string, payload: unknown): void {
    this.db
      .prepare(
        'INSERT INTO audit_events (run_id, node_id, event_type, data, created_at) VALUES (?, ?, ?, ?, ?)'
      )
      .run(runId, nodeId, eventType, JSON.stringify(payload), new Date().toISOString());
  }

  listAuditEvents(
    runId: string,
    options?: { nodeId?: string; includeTextDeltas?: boolean; limit?: number }
  ): AuditEventRecord[] {
    const clauses: string[] = ['run_id = ?'];
    const params: Array<string | number> = [runId];

    if (options?.nodeId) {
      clauses.push('node_id = ?');
      params.push(options.nodeId);
    }
    if (!options?.includeTextDeltas) {
      clauses.push("event_type != 'text_delta'");
    }

    const limit = Math.min(Math.max(options?.limit ?? 200, 1), 1000);
    params.push(limit);

    const rows = this.db
      .prepare(
        `SELECT id, run_id, node_id, event_type, data, created_at FROM audit_events WHERE ${clauses.join(' AND ')} ORDER BY id DESC LIMIT ?`
      )
      .all(...params) as Array<{
      id: number;
      run_id: string;
      node_id: string;
      event_type: string;
      data: string;
      created_at: string;
    }>;

    return rows.reverse().map((r) => {
      let payload: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(r.data) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          payload = parsed as Record<string, unknown>;
        } else {
          payload = { value: parsed };
        }
      } catch {
        payload = { raw: r.data };
      }
      return {
        id: r.id,
        runId: r.run_id,
        nodeId: r.node_id,
        type: r.event_type,
        payload,
        createdAt: r.created_at,
      };
    });
  }

  // ─── Projects, CLI Sessions & Messages ─────────────────────────────────────

  listProjects(): WorkspaceProject[] {
    const rows = this.db
      .prepare('SELECT data FROM projects ORDER BY created_at DESC')
      .all() as Array<{ data: string }>;
    return rows.map((r) => JSON.parse(r.data) as WorkspaceProject);
  }

  getProject(id: string): WorkspaceProject | undefined {
    const row = this.db
      .prepare('SELECT data FROM projects WHERE id = ?')
      .get(id) as { data: string } | undefined;
    return row ? (JSON.parse(row.data) as WorkspaceProject) : undefined;
  }

  upsertProject(project: WorkspaceProject): void {
    this.db
      .prepare(
        `INSERT INTO projects (id, data, created_at) VALUES (?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET data = excluded.data`
      )
      .run(project.id, JSON.stringify(project), project.createdAt);
  }

  deleteProject(id: string): void {
    this.withTransaction(() => {
      const sessions = this.listSessions(id);
      for (const s of sessions) {
        this.deleteSession(s.id);
      }
      this.db.prepare('DELETE FROM blackboard_events WHERE project_id = ?').run(id);
      this.db.prepare('DELETE FROM blackboard_revisions WHERE project_id = ?').run(id);
      this.db.prepare('DELETE FROM blackboard_proposals WHERE project_id = ?').run(id);
      this.db.prepare('DELETE FROM blackboard_entries WHERE project_id = ?').run(id);
      this.db.prepare('DELETE FROM projects WHERE id = ?').run(id);
    });
  }

  private normalizeSession(raw: CliSession): CliSession {
    return {
      ...raw,
      blackboardMode: raw.blackboardMode ?? 'off',
      blackboardAccess: raw.blackboardAccess ?? 'propose',
    };
  }

  listSessions(projectId?: string): CliSession[] {
    const rows = projectId
      ? (this.db
          .prepare('SELECT data FROM cli_sessions WHERE project_id = ? ORDER BY created_at ASC')
          .all(projectId) as Array<{ data: string }>)
      : (this.db
          .prepare('SELECT data FROM cli_sessions ORDER BY created_at ASC')
          .all() as Array<{ data: string }>);
    return rows.map((r) => this.normalizeSession(JSON.parse(r.data) as CliSession));
  }

  getSession(id: string): CliSession | undefined {
    const row = this.db
      .prepare('SELECT data FROM cli_sessions WHERE id = ?')
      .get(id) as { data: string } | undefined;
    return row ? this.normalizeSession(JSON.parse(row.data) as CliSession) : undefined;
  }

  upsertSession(session: CliSession): void {
    this.db
      .prepare(
        `INSERT INTO cli_sessions (id, project_id, data, created_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET project_id = excluded.project_id, data = excluded.data`
      )
      .run(session.id, session.projectId, JSON.stringify(session), session.createdAt);
  }

  deleteSession(id: string): void {
    this.withTransaction(() => {
      const target = this.getSession(id);
      if (target) {
        // Remove dangling mountedContexts referencing this session
        for (const sibling of this.listSessions(target.projectId)) {
          if (sibling.id === id) continue;
          const filtered = sibling.mountedContexts.filter((c) => c.sourceSessionId !== id);
          if (filtered.length !== sibling.mountedContexts.length) {
            this.upsertSession({
              ...sibling,
              mountedContexts: filtered,
              updatedAt: new Date().toISOString(),
            });
          }
        }
      }
      this.db.prepare('DELETE FROM session_messages WHERE session_id = ?').run(id);
      this.db.prepare('DELETE FROM cli_sessions WHERE id = ?').run(id);
    });
  }

  getLatestAssistantPreview(sessionId: string): string | undefined {
    const rows = this.db
      .prepare(
        'SELECT data FROM session_messages WHERE session_id = ? ORDER BY created_at DESC LIMIT 8'
      )
      .all(sessionId) as Array<{ data: string }>;
    for (const r of rows) {
      const msg = JSON.parse(r.data) as SessionMessage;
      if (msg.role === 'assistant' && msg.content.trim()) {
        return msg.content.trim().slice(0, 200);
      }
    }
    return undefined;
  }

  listSessionMessages(sessionId: string): SessionMessage[] {
    const rows = this.db
      .prepare('SELECT data FROM session_messages WHERE session_id = ? ORDER BY created_at ASC')
      .all(sessionId) as Array<{ data: string }>;
    return rows.map((r) => JSON.parse(r.data) as SessionMessage);
  }

  getSessionMessage(id: string): SessionMessage | undefined {
    const row = this.db
      .prepare('SELECT data FROM session_messages WHERE id = ?')
      .get(id) as { data: string } | undefined;
    return row ? (JSON.parse(row.data) as SessionMessage) : undefined;
  }

  upsertSessionMessage(message: SessionMessage): void {
    this.db
      .prepare(
        `INSERT INTO session_messages (id, session_id, data, created_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET data = excluded.data`
      )
      .run(message.id, message.sessionId, JSON.stringify(message), message.createdAt);
  }

  clearSessionMessages(sessionId: string): void {
    this.db.prepare('DELETE FROM session_messages WHERE session_id = ?').run(sessionId);
  }

  ensureDefaultProject(repoRoot: string): void {
    const existing = this.listProjects();
    if (existing.length > 0) return;

    const now = new Date().toISOString();
    const projId = `proj_${Date.now().toString(36)}`;
    const projectName = path.basename(path.resolve(repoRoot)) || 'Default Project';
    const project: WorkspaceProject = {
      id: projId,
      name: projectName,
      repoRoot,
      expanded: true,
      createdAt: now,
      updatedAt: now,
    };
    this.upsertProject(project);

    const profiles = this.listAgentProfiles();
    const readyNonMock = profiles.filter((p) => p.health.status === 'ready' && p.adapter !== 'mock');
    const readyAny = profiles.filter((p) => p.health.status === 'ready');
    const pool = readyNonMock.length > 0 ? readyNonMock : readyAny.length > 0 ? readyAny : profiles;
    const picked = pool.slice(0, 2);

    picked.forEach((profile, idx) => {
      const createdAt = new Date(Date.now() + idx * 10).toISOString();
      const session: CliSession = {
        id: `cli_${Date.now().toString(36)}_${idx}`,
        projectId: projId,
        title: `${profile.name} 1`,
        profileId: profile.id,
        modelOverride: profile.defaultModel,
        workspaceMode: 'isolated-dir',
        blackboardMode: 'off',
        blackboardAccess: 'propose',
        status: 'idle',
        maxContextTokens: 200000,
        selfTokens: 0,
        position: { x: 48 + idx * 340, y: 64 },
        mountedContexts: [],
        createdAt,
        updatedAt: createdAt,
      };
      this.upsertSession(session);
    });
  }

  // ─── Project Blackboard Entries, Proposals, Revisions & Events ─────────────

  listBlackboardEntries(projectId: string): BlackboardEntry[] {
    const rows = this.db
      .prepare('SELECT data FROM blackboard_entries WHERE project_id = ? ORDER BY updated_at DESC')
      .all(projectId) as Array<{ data: string }>;
    const parsed = rows.map((r) => JSON.parse(r.data) as BlackboardEntry);
    return parsed.sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return b.updatedAt.localeCompare(a.updatedAt);
    });
  }

  getBlackboardEntry(projectId: string, key: string): BlackboardEntry | null {
    const row = this.db
      .prepare('SELECT data FROM blackboard_entries WHERE project_id = ? AND entry_key = ?')
      .get(projectId, key) as { data: string } | undefined;
    return row ? (JSON.parse(row.data) as BlackboardEntry) : null;
  }

  upsertBlackboardEntry(entry: BlackboardEntry): void {
    this.db
      .prepare(
        `INSERT INTO blackboard_entries (id, project_id, entry_key, data, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(project_id, entry_key) DO UPDATE SET
           id = excluded.id,
           data = excluded.data,
           updated_at = excluded.updated_at`
      )
      .run(entry.id, entry.projectId, entry.key, JSON.stringify(entry), entry.updatedAt);
  }

  deleteBlackboardEntry(projectId: string, key: string): void {
    this.db
      .prepare('DELETE FROM blackboard_entries WHERE project_id = ? AND entry_key = ?')
      .run(projectId, key);
  }

  listBlackboardProposals(projectId: string): BlackboardProposal[] {
    const rows = this.db
      .prepare('SELECT data FROM blackboard_proposals WHERE project_id = ? ORDER BY created_at DESC')
      .all(projectId) as Array<{ data: string }>;
    return rows.map((r) => JSON.parse(r.data) as BlackboardProposal);
  }

  getBlackboardProposal(id: string): BlackboardProposal | null {
    const row = this.db
      .prepare('SELECT data FROM blackboard_proposals WHERE id = ?')
      .get(id) as { data: string } | undefined;
    return row ? (JSON.parse(row.data) as BlackboardProposal) : null;
  }

  upsertBlackboardProposal(proposal: BlackboardProposal): void {
    this.db
      .prepare(
        `INSERT INTO blackboard_proposals (id, project_id, status, data, created_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET status = excluded.status, data = excluded.data`
      )
      .run(
        proposal.id,
        proposal.projectId,
        proposal.status,
        JSON.stringify(proposal),
        proposal.createdAt
      );
  }

  listBlackboardRevisions(projectId: string, entryKey?: string): BlackboardRevision[] {
    const rows = entryKey
      ? (this.db
          .prepare(
            'SELECT data FROM blackboard_revisions WHERE project_id = ? AND entry_key = ? ORDER BY version DESC LIMIT 50'
          )
          .all(projectId, entryKey) as Array<{ data: string }>)
      : (this.db
          .prepare(
            'SELECT data FROM blackboard_revisions WHERE project_id = ? ORDER BY created_at DESC LIMIT 50'
          )
          .all(projectId) as Array<{ data: string }>);
    return rows.map((r) => JSON.parse(r.data) as BlackboardRevision);
  }

  insertBlackboardRevision(rev: BlackboardRevision): void {
    this.db
      .prepare(
        `INSERT INTO blackboard_revisions (id, project_id, entry_key, version, data, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(
        rev.id,
        rev.projectId,
        rev.entryKey,
        rev.version,
        JSON.stringify(rev),
        rev.createdAt
      );
  }

  listBlackboardEvents(projectId: string, limit = 100): BlackboardEvent[] {
    const rows = this.db
      .prepare(
        'SELECT data FROM blackboard_events WHERE project_id = ? ORDER BY created_at DESC LIMIT ?'
      )
      .all(projectId, limit) as Array<{ data: string }>;
    return rows.map((r) => JSON.parse(r.data) as BlackboardEvent);
  }

  insertBlackboardEvent(ev: BlackboardEvent): void {
    this.db
      .prepare(
        `INSERT INTO blackboard_events (id, project_id, session_id, data, created_at)
         VALUES (?, ?, ?, ?, ?)`
      )
      .run(ev.id, ev.projectId, ev.sessionId, JSON.stringify(ev), ev.createdAt);
  }

  close(): void {
    this.db.close();
  }
}

export function renderSkillMarkdown(skill: DispatchSkill): string {
  const lines: string[] = [
    `# Skill: ${skill.name}`,
    '',
    `- **Slug**: \`${skill.slug}\``,
    `- **触发关键词**: ${skill.triggerKeywords.join('、') || '手动选择'}`,
    `- **运行模式**: ${skill.autoRunMode === 'auto' ? '全自动拆解指派并执行' : '自动拆解指派 + 人工审图确认'}`,
    '',
    '## 拆解指导',
    skill.decompositionGuide,
    '',
    '## 子任务模板与自动指派规则',
    ...skill.subtaskTemplates.map((t) => {
      const route = skill.routingRules.find((r) => r.taskType === t.taskType);
      const modelNote = route?.modelOverride ? ` · 模型 \`${route.modelOverride}\`` : '';
      return `- **${t.titlePattern}** (\`${t.taskType}\`) → 指派 \`${route?.targetProfileId ?? '默认'}\`${modelNote} (${t.workspaceMode})`;
    }),
    '',
    '## 上下文共享与隔离规则',
    ...(skill.contextRules.length > 0
      ? skill.contextRules.map(
          (c) =>
            `- \`${c.fromTaskType}\` → \`${c.toTaskType}\`: **${c.policy.shareMode}** (${c.policy.timing})`
        )
      : ['- 默认相互隔离，无共享边']),
    '',
  ];
  return lines.join('\n');
}
