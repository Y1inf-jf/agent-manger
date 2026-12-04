import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  BlackboardAccess,
  BlackboardEntry,
  BlackboardEvent,
  BlackboardMode,
  BlackboardProposal,
  BlackboardReducer,
  BlackboardRevision,
  CliSession,
  WorkspaceProject,
} from '@agent-manager/shared';
import type { AppDatabase } from './db.js';

export interface BlackboardTurnTrace {
  messageId: string;
  pulledMap: Map<string, number>;
  writtenKeys: Set<string>;
  proposedKeys: Set<string>;
}

export interface BlackboardPromptBlock {
  text: string;
  indexInjectedTokens: number;
  pinnedTokens: number;
}

export interface BlackboardRpcResponse {
  ok: boolean;
  error?: string;
  conflict?: boolean;
  currentVersion?: number;
  currentContent?: string;
  [k: string]: unknown;
}

function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.max(1, Math.ceil(text.length / 2.5));
}

function sanitizeKey(rawKey: string): string {
  const cleaned = rawKey
    .trim()
    .replace(/^\/+|\/+$/g, '')
    .replace(/\.\.+/g, '')
    .replace(/[\r\n\t]/g, '');
  if (!cleaned) {
    throw new Error('黑板条目 key 不能为空');
  }
  return cleaned;
}

function keyToMirrorFilename(key: string): string {
  const safe = key.replace(/[^a-zA-Z0-9._\-\u4e00-\u9fa5]/g, '__');
  return `${safe || 'entry'}.md`;
}

function escapeAttr(val: string): string {
  return val
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/\r?\n/g, ' ')
    .replace(/--/g, '&#45;&#45;');
}

function unescapeAttr(val: string): string {
  return val
    .replace(/&#45;&#45;/g, '--')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&');
}

function parseEntryAttributes(attrStr: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([a-zA-Z0-9_-]+)="([^"]*)"/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(attrStr)) !== null) {
    attrs[match[1]] = unescapeAttr(match[2]);
  }
  return attrs;
}

function slugifyHeading(title: string, idx: number): string {
  const slug = title
    .trim()
    .toLowerCase()
    .replace(/[^\w\u4e00-\u9fa5/-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || `section-${idx + 1}`;
}

export function applyBlackboardReducer(
  existingContent: string | undefined,
  incomingContent: string,
  reducer: BlackboardReducer
): string {
  if (reducer === 'append') {
    if (existingContent && existingContent.trim()) {
      return `${existingContent.trimEnd()}\n\n${incomingContent.trim()}`;
    }
    return incomingContent;
  }
  if (reducer === 'json_merge') {
    try {
      const nextObj = JSON.parse(incomingContent);
      const prevObj = existingContent ? JSON.parse(existingContent) : {};
      if (
        prevObj &&
        typeof prevObj === 'object' &&
        !Array.isArray(prevObj) &&
        nextObj &&
        typeof nextObj === 'object' &&
        !Array.isArray(nextObj)
      ) {
        return JSON.stringify({ ...prevObj, ...nextObj }, null, 2);
      }
    } catch {
      // fallback to replace if invalid JSON
    }
  }
  return incomingContent;
}

export interface ParsedMarkdownEntryDraft {
  key: string;
  title: string;
  summary: string;
  content: string;
  reducer: BlackboardReducer;
  pinned: boolean;
  locked: boolean;
  tags: string[];
}

export class BlackboardService extends EventEmitter {
  private readonly db: AppDatabase;
  private readonly hmacSecret: Buffer;
  private readonly turnTraces = new Map<string, BlackboardTurnTrace>();
  private readonly projectLocks = new Map<string, Promise<void>>();

  constructor(db: AppDatabase) {
    super();
    this.db = db;
    this.hmacSecret = crypto.randomBytes(32);
  }

  private async withProjectLock<T>(projectId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.projectLocks.get(projectId) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => next, () => next);
    this.projectLocks.set(projectId, tail);
    await prev.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
      if (this.projectLocks.get(projectId) === tail) {
        this.projectLocks.delete(projectId);
      }
    }
  }

  private async atomicWriteFile(targetPath: string, content: string): Promise<void> {
    const dir = path.dirname(targetPath);
    const tmpPath = path.join(
      dir,
      `.tmp-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
    );
    await fs.writeFile(tmpPath, content, 'utf8');
    await fs.rename(tmpPath, targetPath);
  }

  // ─── Token Auth & Active Turn Tracking ────────────────────────────────────

  issueSessionToken(projectId: string, sessionId: string): string {
    const payload = Buffer.from(JSON.stringify({ p: projectId, s: sessionId }), 'utf8').toString(
      'base64url'
    );
    const sig = crypto.createHmac('sha256', this.hmacSecret).update(payload).digest('hex');
    return `${payload}.${sig}`;
  }

  verifySessionToken(token: string): { projectId: string; sessionId: string } | null {
    const dotIdx = token.indexOf('.');
    if (dotIdx <= 0) return null;
    const payload = token.slice(0, dotIdx);
    const sigHex = token.slice(dotIdx + 1);
    const expectedHex = crypto.createHmac('sha256', this.hmacSecret).update(payload).digest('hex');
    const a = Buffer.from(sigHex, 'utf8');
    const b = Buffer.from(expectedHex, 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return null;
    }
    try {
      const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
        p?: string;
        s?: string;
      };
      if (!parsed.p || !parsed.s) return null;
      return { projectId: parsed.p, sessionId: parsed.s };
    } catch {
      return null;
    }
  }

  beginTurn(sessionId: string, messageId: string): void {
    this.turnTraces.set(sessionId, {
      messageId,
      pulledMap: new Map(),
      writtenKeys: new Set(),
      proposedKeys: new Set(),
    });
  }

  endTurn(sessionId: string): {
    pulledKeys: Array<{ key: string; tokens: number }>;
    writtenKeys: string[];
    proposedKeys: string[];
  } {
    const trace = this.turnTraces.get(sessionId);
    this.turnTraces.delete(sessionId);
    if (!trace) {
      return { pulledKeys: [], writtenKeys: [], proposedKeys: [] };
    }
    return {
      pulledKeys: [...trace.pulledMap.entries()].map(([key, tokens]) => ({ key, tokens })),
      writtenKeys: [...trace.writtenKeys],
      proposedKeys: [...trace.proposedKeys],
    };
  }

  // ─── Markdown Paths, Rendering & Bidirectional File Sync ─────────────────

  getBlackboardPaths(project: WorkspaceProject): {
    filePath: string;
    entriesDir: string;
  } {
    const resolvedRoot =
      project.repoRoot && project.repoRoot !== '.'
        ? path.resolve(project.repoRoot)
        : path.resolve(this.db.dataDir, '..');
    const baseDir = path.join(resolvedRoot, '.agent-manager');
    return {
      filePath: path.join(baseDir, 'BLACKBOARD.md'),
      entriesDir: path.join(baseDir, 'blackboard'),
    };
  }

  private getFallbackPaths(projectId: string): { filePath: string; entriesDir: string } {
    const baseDir = path.join(this.db.dataDir, 'projects', projectId);
    return {
      filePath: path.join(baseDir, 'BLACKBOARD.md'),
      entriesDir: path.join(baseDir, 'blackboard'),
    };
  }

  renderMarkdownDocument(project: WorkspaceProject, entries: BlackboardEntry[]): string {
    const lines: string[] = [
      `# 项目黑板 · ${project.name}`,
      '',
      `> 本文件由 Agent Manager 自动与项目黑板同步（\`${entries.length}\` 条记录）。你可以直接编辑正文或小节，Agent 可通过工具按需检索并提议更新。`,
      '',
    ];

    if (entries.length === 0) {
      lines.push(
        '_当前黑板为空。你可以在 Web 端「黑板」视图新建条目，或直接在此文件中按 `## 标题` 添加内容后点击同步。_',
        ''
      );
      return lines.join('\n');
    }

    for (const entry of entries) {
      const flags = [
        `v${entry.version}`,
        entry.pinned ? '置顶' : '',
        entry.locked ? '锁定只读' : '',
        entry.reducer !== 'replace' ? entry.reducer : '',
      ]
        .filter(Boolean)
        .join(' · ');

      lines.push(
        `<!-- am-bb:entry key="${escapeAttr(entry.key)}" title="${escapeAttr(entry.title)}" summary="${escapeAttr(entry.summary)}" version="${entry.version}" reducer="${entry.reducer}" pinned="${String(entry.pinned)}" locked="${String(entry.locked)}" tags="${escapeAttr(entry.tags.join(','))}" updatedBy="${escapeAttr(entry.updatedBy)}" updatedAt="${escapeAttr(entry.updatedAt)}" -->`,
        `## ${entry.title || entry.key}`,
        '',
        `> **Key**: \`${entry.key}\` · **摘要**: ${entry.summary}${flags ? ` · **状态**: ${flags}` : ''}`,
        '',
        entry.content.trimEnd(),
        '',
        '<!-- /am-bb:entry -->',
        ''
      );
    }

    return lines.join('\n');
  }

  parseMarkdownDocument(raw: string): ParsedMarkdownEntryDraft[] {
    const structuredRe = /<!--\s*am-bb:entry\s+([\s\S]*?)-->([\s\S]*?)<!--\s*\/am-bb:entry\s*-->/g;
    const drafts: ParsedMarkdownEntryDraft[] = [];
    let match: RegExpExecArray | null;

    while ((match = structuredRe.exec(raw)) !== null) {
      const attrs = parseEntryAttributes(match[1]);
      if (!attrs.key?.trim()) continue;

      const bodyLines = match[2].replace(/^\r?\n+/, '').split(/\r?\n/);
      // Strip generated heading line and metadata blockquote at top of section
      if (bodyLines[0] && /^##\s+/.test(bodyLines[0].trim())) {
        bodyLines.shift();
        while (bodyLines.length > 0 && !bodyLines[0].trim()) bodyLines.shift();
      }
      if (bodyLines[0] && /^>\s*\*\*Key\*\*:/.test(bodyLines[0].trim())) {
        bodyLines.shift();
        while (bodyLines.length > 0 && !bodyLines[0].trim()) bodyLines.shift();
      }

      const content = bodyLines.join('\n').trimEnd();
      const reducer: BlackboardReducer =
        attrs.reducer === 'append' || attrs.reducer === 'json_merge' ? attrs.reducer : 'replace';
      const tags = attrs.tags
        ? attrs.tags
            .split(',')
            .map((t) => t.trim())
            .filter(Boolean)
        : [];

      drafts.push({
        key: sanitizeKey(attrs.key),
        title: attrs.title?.trim() || attrs.key.trim(),
        summary: attrs.summary?.trim() || content.slice(0, 100) || attrs.key.trim(),
        content,
        reducer,
        pinned: attrs.pinned === 'true',
        locked: attrs.locked === 'true',
        tags,
      });
    }

    if (drafts.length > 0) {
      return drafts;
    }

    // Fallback: plain Markdown headings (`## Title`)
    const lines = raw.split(/\r?\n/);
    let currentTitle = '';
    let currentLines: string[] = [];
    let sectionIdx = 0;

    const flushPlain = () => {
      if (!currentTitle) return;
      const body = currentLines.join('\n').trim();
      const firstNonEmpty = body.split(/\r?\n/).find((l) => l.trim()) ?? currentTitle;
      drafts.push({
        key: slugifyHeading(currentTitle, sectionIdx++),
        title: currentTitle,
        summary: firstNonEmpty.replace(/^[#>*\-\s]+/, '').slice(0, 120) || currentTitle,
        content: body,
        reducer: 'replace',
        pinned: false,
        locked: false,
        tags: [],
      });
    };

    for (const line of lines) {
      const h2 = /^##\s+(.+)$/.exec(line.trim());
      if (h2) {
        flushPlain();
        currentTitle = h2[1].trim();
        currentLines = [];
      } else if (currentTitle) {
        currentLines.push(line);
      }
    }
    flushPlain();

    return drafts;
  }

  private async resolveWritablePaths(
    project: WorkspaceProject
  ): Promise<{ filePath: string; entriesDir: string }> {
    const primary = this.getBlackboardPaths(project);
    try {
      await fs.mkdir(primary.entriesDir, { recursive: true });
      return primary;
    } catch {
      const fallback = this.getFallbackPaths(project.id);
      await fs.mkdir(fallback.entriesDir, { recursive: true });
      return fallback;
    }
  }

  async syncToMarkdownFile(
    project: WorkspaceProject
  ): Promise<{ filePath: string; markdown: string }> {
    const entries = this.db.listBlackboardEntries(project.id);
    const markdown = this.renderMarkdownDocument(project, entries);
    const paths = await this.resolveWritablePaths(project);

    await this.atomicWriteFile(paths.filePath, markdown);

    const expectedFiles = new Set<string>();
    for (const entry of entries) {
      const fname = keyToMirrorFilename(entry.key);
      expectedFiles.add(fname);
      const singleMd = [
        `# ${entry.title || entry.key}`,
        '',
        `- **Key**: \`${entry.key}\``,
        `- **摘要**: ${entry.summary}`,
        `- **版本**: v${entry.version} · **写入者**: ${entry.updatedBy}`,
        '',
        entry.content.trimEnd(),
        '',
      ].join('\n');
      await this.atomicWriteFile(path.join(paths.entriesDir, fname), singleMd);
    }

    const existingMirrors = await fs.readdir(paths.entriesDir).catch(() => []);
    for (const file of existingMirrors) {
      if (file.endsWith('.md') && !expectedFiles.has(file)) {
        await fs.rm(path.join(paths.entriesDir, file), { force: true }).catch(() => {});
      }
    }

    return { filePath: paths.filePath, markdown };
  }

  async readRawMarkdownFile(project: WorkspaceProject): Promise<{
    filePath: string;
    exists: boolean;
    markdown: string;
  }> {
    const primary = this.getBlackboardPaths(project);
    try {
      const disk = await fs.readFile(primary.filePath, 'utf8');
      return { filePath: primary.filePath, exists: true, markdown: disk };
    } catch {
      const fallback = this.getFallbackPaths(project.id);
      try {
        const diskFb = await fs.readFile(fallback.filePath, 'utf8');
        return { filePath: fallback.filePath, exists: true, markdown: diskFb };
      } catch {
        const entries = this.db.listBlackboardEntries(project.id);
        return {
          filePath: primary.filePath,
          exists: false,
          markdown: this.renderMarkdownDocument(project, entries),
        };
      }
    }
  }

  private reconcileDrafts(
    project: WorkspaceProject,
    drafts: ParsedMarkdownEntryDraft[],
    updatedBy: string
  ): BlackboardEntry[] {
    const now = new Date().toISOString();
    const existingList = this.db.listBlackboardEntries(project.id);
    const existingMap = new Map(existingList.map((e) => [e.key, e]));
    const nextKeys = new Set<string>();
    const result: BlackboardEntry[] = [];

    for (const draft of drafts) {
      nextKeys.add(draft.key);
      const prev = existingMap.get(draft.key);
      const changed =
        !prev ||
        prev.title !== draft.title ||
        prev.summary !== draft.summary ||
        prev.content !== draft.content ||
        prev.reducer !== draft.reducer ||
        prev.pinned !== draft.pinned ||
        prev.locked !== draft.locked ||
        prev.tags.join(',') !== draft.tags.join(',');

      if (prev && !changed) {
        result.push(prev);
        continue;
      }

      const nextVersion = prev ? prev.version + 1 : 1;
      const entry: BlackboardEntry = {
        id: prev?.id ?? `bb_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
        projectId: project.id,
        key: draft.key,
        title: draft.title || draft.key,
        summary: draft.summary || draft.title || draft.key,
        content: draft.content,
        tags: draft.tags,
        reducer: draft.reducer,
        version: nextVersion,
        pinned: draft.pinned,
        locked: draft.locked,
        estimatedTokens: estimateTokens(`${draft.summary}\n${draft.content}`),
        updatedBy,
        createdAt: prev?.createdAt ?? now,
        updatedAt: now,
      };
      this.db.upsertBlackboardEntry(entry);
      this.db.insertBlackboardRevision({
        id: `bbrev_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
        projectId: project.id,
        entryKey: entry.key,
        version: entry.version,
        title: entry.title,
        summary: entry.summary,
        content: entry.content,
        updatedBy,
        createdAt: now,
      });
      result.push(entry);
    }

    for (const old of existingList) {
      if (!nextKeys.has(old.key)) {
        this.db.deleteBlackboardEntry(project.id, old.key);
      }
    }

    return result;
  }

  async saveRawMarkdownFile(
    project: WorkspaceProject,
    rawMarkdown: string
  ): Promise<{ filePath: string; entries: BlackboardEntry[]; markdown: string }> {
    return this.withProjectLock(project.id, async () => {
      const drafts = this.parseMarkdownDocument(rawMarkdown);
      this.reconcileDrafts(project, drafts, '编辑 BLACKBOARD.md');
      const synced = await this.syncToMarkdownFile(project);
      const entries = this.db.listBlackboardEntries(project.id);
      this.emit('blackboard:update', { projectId: project.id });
      return { filePath: synced.filePath, entries, markdown: synced.markdown };
    });
  }

  async reloadFromMarkdownFile(
    project: WorkspaceProject
  ): Promise<{ filePath: string; exists: boolean; entries: BlackboardEntry[]; markdown: string }> {
    return this.withProjectLock(project.id, async () => {
      const read = await this.readRawMarkdownFile(project);
      if (!read.exists) {
        const synced = await this.syncToMarkdownFile(project);
        return {
          filePath: synced.filePath,
          exists: false,
          entries: this.db.listBlackboardEntries(project.id),
          markdown: synced.markdown,
        };
      }
      const drafts = this.parseMarkdownDocument(read.markdown);
      this.reconcileDrafts(project, drafts, '磁盘文件同步');
      const synced = await this.syncToMarkdownFile(project);
      const entries = this.db.listBlackboardEntries(project.id);
      this.emit('blackboard:update', { projectId: project.id });
      return { filePath: synced.filePath, exists: true, entries, markdown: synced.markdown };
    });
  }

  // ─── Manual Operations (Web UI) ───────────────────────────────────────────

  async upsertEntryManual(
    project: WorkspaceProject,
    input: {
      key: string;
      title?: string;
      summary: string;
      content: string;
      tags?: string[];
      reducer?: BlackboardReducer;
      pinned?: boolean;
      locked?: boolean;
    }
  ): Promise<BlackboardEntry> {
    return this.withProjectLock(project.id, async () => {
      const key = sanitizeKey(input.key);
      const prev = this.db.getBlackboardEntry(project.id, key);
      const now = new Date().toISOString();
      const entry: BlackboardEntry = {
        id: prev?.id ?? `bb_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
        projectId: project.id,
        key,
        title: input.title?.trim() || prev?.title || key,
        summary: input.summary.trim() || input.title?.trim() || key,
        content: input.content,
        tags: input.tags ?? prev?.tags ?? [],
        reducer: input.reducer ?? prev?.reducer ?? 'replace',
        version: prev ? prev.version + 1 : 1,
        pinned: input.pinned ?? prev?.pinned ?? false,
        locked: input.locked ?? prev?.locked ?? false,
        estimatedTokens: estimateTokens(`${input.summary}\n${input.content}`),
        updatedBy: '人工',
        createdAt: prev?.createdAt ?? now,
        updatedAt: now,
      };

      this.db.upsertBlackboardEntry(entry);
      this.db.insertBlackboardRevision({
        id: `bbrev_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
        projectId: project.id,
        entryKey: entry.key,
        version: entry.version,
        title: entry.title,
        summary: entry.summary,
        content: entry.content,
        updatedBy: '人工',
        createdAt: now,
      });
      await this.syncToMarkdownFile(project);
      this.emit('blackboard:update', { projectId: project.id });
      return entry;
    });
  }

  async deleteEntryManual(project: WorkspaceProject, key: string): Promise<void> {
    return this.withProjectLock(project.id, async () => {
      this.db.deleteBlackboardEntry(project.id, sanitizeKey(key));
      await this.syncToMarkdownFile(project);
      this.emit('blackboard:update', { projectId: project.id });
    });
  }

  async rollbackEntry(
    project: WorkspaceProject,
    rawKey: string,
    targetVersion: number
  ): Promise<BlackboardEntry> {
    return this.withProjectLock(project.id, async () => {
      const key = sanitizeKey(rawKey);
      const revisions = this.db.listBlackboardRevisions(project.id, key);
      const target = revisions.find((r) => r.version === targetVersion);
      if (!target) {
        throw new Error(`未找到 ${key} 的 v${targetVersion} 历史版本`);
      }
      const prev = this.db.getBlackboardEntry(project.id, key);
      const now = new Date().toISOString();
      const entry: BlackboardEntry = {
        id: prev?.id ?? `bb_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
        projectId: project.id,
        key,
        title: target.title,
        summary: target.summary,
        content: target.content,
        tags: prev?.tags ?? [],
        reducer: prev?.reducer ?? 'replace',
        version: (prev?.version ?? target.version) + 1,
        pinned: prev?.pinned ?? false,
        locked: prev?.locked ?? false,
        estimatedTokens: estimateTokens(`${target.summary}\n${target.content}`),
        updatedBy: `回滚至 v${targetVersion}`,
        createdAt: prev?.createdAt ?? now,
        updatedAt: now,
      };

      this.db.upsertBlackboardEntry(entry);
      this.db.insertBlackboardRevision({
        id: `bbrev_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
        projectId: project.id,
        entryKey: entry.key,
        version: entry.version,
        title: entry.title,
        summary: entry.summary,
        content: entry.content,
        updatedBy: entry.updatedBy,
        createdAt: now,
      });
      await this.syncToMarkdownFile(project);
      this.emit('blackboard:update', { projectId: project.id });
      return entry;
    });
  }

  async resolveProposal(
    project: WorkspaceProject,
    proposalId: string,
    decision: 'accept' | 'reject',
    resolutionNote?: string
  ): Promise<{ proposal: BlackboardProposal; entry?: BlackboardEntry }> {
    return this.withProjectLock(project.id, async () => {
      const proposal = this.db.getBlackboardProposal(proposalId);
      if (!proposal || proposal.projectId !== project.id) {
        throw new Error('黑板提议不存在');
      }
      if (proposal.status !== 'pending') {
        throw new Error('该提议已处理过');
      }

      const now = new Date().toISOString();
      let updatedEntry: BlackboardEntry | undefined;
      if (decision === 'accept') {
        const prev = this.db.getBlackboardEntry(project.id, proposal.key);
        if (prev?.locked) {
          throw new Error('条目已被人工锁定为只读真值，请先解锁后再采纳提议');
        }
        if (
          prev &&
          proposal.reducer !== 'append' &&
          proposal.expectedVersion !== undefined &&
          prev.version !== proposal.expectedVersion
        ) {
          throw new Error(
            `版本冲突：提议基于 v${proposal.expectedVersion}，但当前黑板已是 v${prev.version}，请驳回后重新生成提议`
          );
        }
        const mergedContent = applyBlackboardReducer(
          prev?.content,
          proposal.content,
          proposal.reducer
        );
        updatedEntry = {
          id: prev?.id ?? `bb_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
          projectId: project.id,
          key: proposal.key,
          title: proposal.title || prev?.title || proposal.key,
          summary: proposal.summary || prev?.summary || proposal.key,
          content: mergedContent,
          tags: proposal.tags.length > 0 ? proposal.tags : prev?.tags ?? [],
          reducer: proposal.reducer,
          version: prev ? prev.version + 1 : 1,
          pinned: prev?.pinned ?? false,
          locked: prev?.locked ?? false,
          estimatedTokens: estimateTokens(`${proposal.summary}\n${mergedContent}`),
          updatedBy: `采纳提议 (${proposal.sessionTitle})`,
          updatedBySessionId: proposal.sessionId,
          createdAt: prev?.createdAt ?? now,
          updatedAt: now,
        };
        this.db.upsertBlackboardEntry(updatedEntry);
        this.db.insertBlackboardRevision({
          id: `bbrev_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
          projectId: project.id,
          entryKey: updatedEntry.key,
          version: updatedEntry.version,
          title: updatedEntry.title,
          summary: updatedEntry.summary,
          content: updatedEntry.content,
          updatedBy: updatedEntry.updatedBy,
          createdAt: now,
        });
        await this.syncToMarkdownFile(project);
      }

      const updatedProposal: BlackboardProposal = {
        ...proposal,
        status: decision === 'accept' ? 'accepted' : 'rejected',
        ...(resolutionNote ? { resolutionNote } : {}),
        resolvedAt: now,
      };
      this.db.upsertBlackboardProposal(updatedProposal);

      this.emit('blackboard:update', { projectId: project.id });
      return { proposal: updatedProposal, ...(updatedEntry ? { entry: updatedEntry } : {}) };
    });
  }

  // ─── Prompt Builder (Index Push / Pull-Only / Pinned) ──────────────────────

  buildPromptBlock(project: WorkspaceProject, session: CliSession): BlackboardPromptBlock | null {
    const mode: BlackboardMode = session.blackboardMode ?? 'off';
    const access: BlackboardAccess = session.blackboardAccess ?? 'propose';
    if (mode === 'off' || access === 'none') {
      return null;
    }

    const entries = this.db.listBlackboardEntries(project.id);
    const paths = this.getBlackboardPaths(project);

    const pinnedEntries = entries.filter((e) => e.pinned);
    const indexEntries = mode === 'index-push' ? entries.filter((e) => !e.pinned) : [];

    const accessDesc =
      access === 'read-only'
        ? '只读（仅可查询/读取，禁止写入）'
        : access === 'propose'
          ? '提议写入（调用 blackboard_write 会生成待审提议，用户采纳后生效）'
          : '自由读写（可直接更新未锁定的条目）';

    const sections: string[] = [
      `### 项目级全局黑板（模式: ${mode === 'index-push' ? '推送目录 + 按需拉取' : '纯按需拉取'} · 权限: ${accessDesc}）`,
      `黑板对应本地文件：\`${paths.filePath}\`（条目目录：\`${paths.entriesDir}\`）。`,
      '你拥有黑板工具：`blackboard_list`、`blackboard_read`、`blackboard_search`、`blackboard_write`。仅当当前任务确实需要某条黑板详细信息时，再主动调用 `blackboard_read(keys)` 拉入正文；当你产出值得沉淀给同项目其他 Agent 的关键结论或接口契约时，可调用 `blackboard_write` 写入或更新。',
    ];

    let pinnedTokens = 0;
    if (pinnedEntries.length > 0) {
      const pinnedLines = pinnedEntries.map((e) => {
        pinnedTokens += e.estimatedTokens;
        return `#### [置顶规范] ${e.title} (\`${e.key}\`, v${e.version})\n${e.content}`;
      });
      sections.push(pinnedLines.join('\n\n'));
    }

    let indexInjectedTokens = 0;
    if (mode === 'index-push') {
      if (indexEntries.length > 0) {
        const indexLines = indexEntries.map(
          (e) =>
            `- \`${e.key}\` (v${e.version}, ~${e.estimatedTokens} tok${e.locked ? ', 已锁定' : ''}): ${e.summary}`
        );
        const indexText = `#### 当前黑板目录（共 ${indexEntries.length} 条按需条目）\n${indexLines.join('\n')}`;
        indexInjectedTokens = estimateTokens(indexText);
        sections.push(indexText);
      } else {
        sections.push('#### 当前黑板目录\n- 暂无非置顶条目，如需查询实时更新可调用 `blackboard_list`。');
      }
    }

    return {
      text: sections.join('\n\n'),
      indexInjectedTokens,
      pinnedTokens,
    };
  }

  // ─── Agent MCP RPC Handler ────────────────────────────────────────────────

  private logEvent(params: {
    projectId: string;
    sessionId: string;
    sessionTitle: string;
    messageId?: string;
    action: BlackboardEvent['action'];
    keys?: string[];
    tokens?: number;
    detail?: string;
  }): void {
    const ev: BlackboardEvent = {
      id: `bbev_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      projectId: params.projectId,
      sessionId: params.sessionId,
      sessionTitle: params.sessionTitle,
      ...(params.messageId ? { messageId: params.messageId } : {}),
      action: params.action,
      keys: params.keys ?? [],
      tokens: params.tokens ?? 0,
      ...(params.detail ? { detail: params.detail } : {}),
      createdAt: new Date().toISOString(),
    };
    this.db.insertBlackboardEvent(ev);
    this.emit('blackboard:event', ev);
  }

  async handleAgentRpc(
    token: string,
    method: string,
    args: Record<string, unknown>
  ): Promise<BlackboardRpcResponse> {
    const verified = this.verifySessionToken(token);
    if (!verified) {
      return { ok: false, error: '无效或过期的黑板会话令牌' };
    }

    const project = this.db.getProject(verified.projectId);
    const session = this.db.getSession(verified.sessionId);
    if (!project || !session || session.projectId !== project.id) {
      return { ok: false, error: '关联的项目或 CLI 会话不存在' };
    }

    const trace = this.turnTraces.get(session.id);
    const messageId = trace?.messageId;

    const mode: BlackboardMode = session.blackboardMode ?? 'off';
    const access: BlackboardAccess = session.blackboardAccess ?? 'propose';
    if (mode === 'off' || access === 'none') {
      this.logEvent({
        projectId: project.id,
        sessionId: session.id,
        sessionTitle: session.title,
        messageId,
        action: 'denied',
        detail: `会话黑板未开启 (mode=${mode}, access=${access})`,
      });
      return {
        ok: false,
        error: '当前会话尚未开启项目黑板访问权限（如需使用请用户在对话框切换为「目录推送」或「按需拉取」）',
      };
    }

    const entries = this.db.listBlackboardEntries(project.id);
    const paths = this.getBlackboardPaths(project);

    if (method === 'list') {
      const prefix = typeof args.prefix === 'string' ? args.prefix.trim() : '';
      const tag = typeof args.tag === 'string' ? args.tag.trim() : '';
      const filtered = entries.filter((e) => {
        if (prefix && !e.key.startsWith(prefix)) return false;
        if (tag && !e.tags.includes(tag)) return false;
        return true;
      });
      this.logEvent({
        projectId: project.id,
        sessionId: session.id,
        sessionTitle: session.title,
        messageId,
        action: 'list',
        keys: filtered.map((e) => e.key),
      });
      return {
        ok: true,
        blackboardFile: paths.filePath,
        entries: filtered.map((e) => ({
          key: e.key,
          title: e.title,
          summary: e.summary,
          version: e.version,
          tokens: e.estimatedTokens,
          pinned: e.pinned,
          locked: e.locked,
          reducer: e.reducer,
          tags: e.tags,
          updatedBy: e.updatedBy,
          updatedAt: e.updatedAt,
          filePath: path.join(paths.entriesDir, keyToMirrorFilename(e.key)),
        })),
      };
    }

    if (method === 'read') {
      const rawKeys = Array.isArray(args.keys)
        ? args.keys.map((k) => String(k).trim()).filter(Boolean)
        : typeof args.key === 'string' && args.key.trim()
          ? [args.key.trim()]
          : [];
      if (rawKeys.length === 0) {
        return { ok: false, error: '请提供至少一个要读取的黑板条目 key（keys 数组）' };
      }

      const maxTokens =
        typeof args.maxTokens === 'number' && args.maxTokens > 0
          ? Math.min(80_000, Math.floor(args.maxTokens))
          : 12_000;

      const entryMap = new Map(entries.map((e) => [e.key, e]));
      const readEntries: Array<Record<string, unknown>> = [];
      const missingKeys: string[] = [];
      let totalTokens = 0;
      let truncated = false;

      for (const k of rawKeys) {
        const entry = entryMap.get(k);
        if (!entry) {
          missingKeys.push(k);
          continue;
        }
        const remainingTokens = maxTokens - totalTokens;
        if (remainingTokens <= 0) {
          truncated = true;
          break;
        }
        let body = entry.content;
        let itemTokens = entry.estimatedTokens;
        if (itemTokens > remainingTokens) {
          const maxChars = Math.max(200, Math.floor(remainingTokens * 2.5));
          body = `${entry.content.slice(0, maxChars)}\n...(已超出本次读取 maxTokens=${maxTokens} 上限截断)`;
          itemTokens = remainingTokens;
          truncated = true;
        }
        totalTokens += itemTokens;
        trace?.pulledMap.set(entry.key, itemTokens);
        readEntries.push({
          key: entry.key,
          title: entry.title,
          summary: entry.summary,
          content: body,
          version: entry.version,
          locked: entry.locked,
          reducer: entry.reducer,
          tokens: itemTokens,
          updatedBy: entry.updatedBy,
          updatedAt: entry.updatedAt,
        });
      }

      this.logEvent({
        projectId: project.id,
        sessionId: session.id,
        sessionTitle: session.title,
        messageId,
        action: 'read',
        keys: readEntries.map((e) => String(e.key)),
        tokens: totalTokens,
      });

      return {
        ok: true,
        entries: readEntries,
        missingKeys,
        totalTokens,
        truncated,
      };
    }

    if (method === 'search') {
      const query = typeof args.query === 'string' ? args.query.trim().toLowerCase() : '';
      if (!query) {
        return { ok: false, error: '请提供检索关键词 query' };
      }
      const matches = entries.filter(
        (e) =>
          e.key.toLowerCase().includes(query) ||
          e.title.toLowerCase().includes(query) ||
          e.summary.toLowerCase().includes(query) ||
          e.content.toLowerCase().includes(query) ||
          e.tags.some((t) => t.toLowerCase().includes(query))
      );
      this.logEvent({
        projectId: project.id,
        sessionId: session.id,
        sessionTitle: session.title,
        messageId,
        action: 'search',
        keys: matches.map((m) => m.key),
        detail: `query="${query}"`,
      });
      return {
        ok: true,
        matches: matches.slice(0, 20).map((e) => ({
          key: e.key,
          title: e.title,
          summary: e.summary,
          version: e.version,
          tokens: e.estimatedTokens,
          snippet: e.content.slice(0, 180),
        })),
      };
    }

    if (method === 'write') {
      if (access === 'read-only') {
        this.logEvent({
          projectId: project.id,
          sessionId: session.id,
          sessionTitle: session.title,
          messageId,
          action: 'denied',
          keys: typeof args.key === 'string' ? [args.key] : [],
          detail: '当前会话黑板权限为只读 (read-only)',
        });
        return { ok: false, error: '当前会话黑板权限为只读，无法写入或提交提议' };
      }

      let key: string;
      try {
        key = sanitizeKey(String(args.key ?? ''));
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }

      const content = typeof args.content === 'string' ? args.content : '';
      const summary =
        typeof args.summary === 'string' && args.summary.trim()
          ? args.summary.trim().slice(0, 180)
          : content.slice(0, 120).trim() || key;
      const title =
        typeof args.title === 'string' && args.title.trim() ? args.title.trim() : key;
      const reducer: BlackboardReducer =
        args.reducer === 'append' || args.reducer === 'json_merge' ? args.reducer : 'replace';
      const tags = Array.isArray(args.tags)
        ? args.tags.map((t) => String(t).trim()).filter(Boolean)
        : [];
      const expectedVersion =
        typeof args.expectedVersion === 'number' && Number.isInteger(args.expectedVersion)
          ? args.expectedVersion
          : undefined;

      const existing = this.db.getBlackboardEntry(project.id, key);
      if (existing?.locked) {
        this.logEvent({
          projectId: project.id,
          sessionId: session.id,
          sessionTitle: session.title,
          messageId,
          action: 'denied',
          keys: [key],
          detail: '条目已被人工锁定为只读真值',
        });
        return {
          ok: false,
          error: `条目 "${key}" 已被人工锁定为只读真值，禁止修改`,
        };
      }

      if (access === 'propose') {
        const proposal: BlackboardProposal = {
          id: `bbp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
          projectId: project.id,
          sessionId: session.id,
          sessionTitle: session.title,
          ...(messageId ? { messageId } : {}),
          key,
          title,
          summary,
          content,
          tags,
          reducer,
          ...(expectedVersion !== undefined ? { expectedVersion } : {}),
          status: 'pending',
          createdAt: new Date().toISOString(),
        };
        this.db.upsertBlackboardProposal(proposal);
        trace?.proposedKeys.add(key);
        this.logEvent({
          projectId: project.id,
          sessionId: session.id,
          sessionTitle: session.title,
          messageId,
          action: 'propose',
          keys: [key],
          tokens: estimateTokens(content),
          detail: summary,
        });
        this.emit('blackboard:update', { projectId: project.id });
        return {
          ok: true,
          status: 'proposed',
          proposalId: proposal.id,
          key,
          message: '已提交黑板更新提议，等待用户在「黑板」视图审核采纳后生效。',
        };
      }

      // access === 'read-write'
      return this.withProjectLock(project.id, async () => {
        const latestExisting = this.db.getBlackboardEntry(project.id, key);
        if (latestExisting?.locked) {
          this.logEvent({
            projectId: project.id,
            sessionId: session.id,
            sessionTitle: session.title,
            messageId,
            action: 'denied',
            keys: [key],
            detail: '条目已被人工锁定为只读真值',
          });
          return {
            ok: false,
            error: `条目 "${key}" 已被人工锁定为只读真值，禁止修改`,
          };
        }
        if (
          latestExisting &&
          reducer !== 'append' &&
          expectedVersion !== undefined &&
          latestExisting.version !== expectedVersion
        ) {
          this.logEvent({
            projectId: project.id,
            sessionId: session.id,
            sessionTitle: session.title,
            messageId,
            action: 'denied',
            keys: [key],
            detail: `乐观锁版本冲突: expected v${expectedVersion}, actual v${latestExisting.version}`,
          });
          return {
            ok: false,
            conflict: true,
            currentVersion: latestExisting.version,
            currentContent: latestExisting.content,
            error: `版本冲突：你基于 v${expectedVersion} 提交更新，但当前黑板已是 v${latestExisting.version}。请先读取最新版本合并后重试。`,
          };
        }

        const now = new Date().toISOString();
        const mergedContent = applyBlackboardReducer(latestExisting?.content, content, reducer);
        const nextEntry: BlackboardEntry = {
          id:
            latestExisting?.id ??
            `bb_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
          projectId: project.id,
          key,
          title: title || latestExisting?.title || key,
          summary,
          content: mergedContent,
          tags: tags.length > 0 ? tags : latestExisting?.tags ?? [],
          reducer,
          version: latestExisting ? latestExisting.version + 1 : 1,
          pinned: latestExisting?.pinned ?? false,
          locked: false,
          estimatedTokens: estimateTokens(`${summary}\n${mergedContent}`),
          updatedBy: session.title,
          updatedBySessionId: session.id,
          createdAt: latestExisting?.createdAt ?? now,
          updatedAt: now,
        };

        this.db.upsertBlackboardEntry(nextEntry);
        this.db.insertBlackboardRevision({
          id: `bbrev_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
          projectId: project.id,
          entryKey: nextEntry.key,
          version: nextEntry.version,
          title: nextEntry.title,
          summary: nextEntry.summary,
          content: nextEntry.content,
          updatedBy: session.title,
          createdAt: now,
        });
        await this.syncToMarkdownFile(project);
        trace?.writtenKeys.add(key);
        this.logEvent({
          projectId: project.id,
          sessionId: session.id,
          sessionTitle: session.title,
          messageId,
          action: 'write',
          keys: [key],
          tokens: nextEntry.estimatedTokens,
          detail: `v${nextEntry.version} (${reducer})`,
        });
        this.emit('blackboard:update', { projectId: project.id });
        return {
          ok: true,
          status: 'written',
          entry: {
            key: nextEntry.key,
            version: nextEntry.version,
            tokens: nextEntry.estimatedTokens,
          },
        };
      });
    }

    return { ok: false, error: `未知黑板操作: ${method}` };
  }
}
