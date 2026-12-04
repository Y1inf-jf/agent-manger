import type {
  BlackboardEntry,
  BlackboardReducer,
  BlackboardRevision,
  ProjectWithSessions,
} from '@agent-manager/shared';
import {
  ArrowLeft,
  BookOpen,
  Check,
  Copy,
  FileText,
  History,
  Lock,
  Pin,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Trash2,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { api, type ProjectBlackboardSnapshot } from '../api';
import type { ConfirmRequest } from './ConfirmDialog';
import { MarkdownContent } from './MarkdownContent';

interface BlackboardStageProps {
  project: ProjectWithSessions;
  wsVersion: number;
  onRequestConfirm: (req: ConfirmRequest) => void;
  onBackToChat: () => void;
  onPendingCountChange?: (count: number) => void;
}

type BbTab = 'entries' | 'markdown' | 'proposals' | 'events';

interface EntryEditorDraft {
  isNew: boolean;
  key: string;
  title: string;
  summary: string;
  content: string;
  tagsText: string;
  reducer: BlackboardReducer;
  pinned: boolean;
  locked: boolean;
}

const EMPTY_DRAFT: EntryEditorDraft = {
  isNew: true,
  key: '',
  title: '',
  summary: '',
  content: '',
  tagsText: '',
  reducer: 'replace',
  pinned: false,
  locked: false,
};

function draftFromEntry(entry: BlackboardEntry): EntryEditorDraft {
  return {
    isNew: false,
    key: entry.key,
    title: entry.title,
    summary: entry.summary,
    content: entry.content,
    tagsText: entry.tags.join(', '),
    reducer: entry.reducer,
    pinned: entry.pinned,
    locked: entry.locked,
  };
}

const ACTION_LABEL: Record<string, string> = {
  list: '浏览目录',
  read: '拉取正文',
  write: '直接写入',
  propose: '提交提议',
  search: '关键词检索',
  denied: '拒绝访问',
};

export function BlackboardStage({
  project,
  wsVersion,
  onRequestConfirm,
  onBackToChat,
  onPendingCountChange,
}: BlackboardStageProps) {
  const [snapshot, setSnapshot] = useState<ProjectBlackboardSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [tab, setTab] = useState<BbTab>('entries');
  const [search, setSearch] = useState('');

  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [editing, setEditing] = useState<EntryEditorDraft | null>(null);
  const [revisions, setRevisions] = useState<BlackboardRevision[]>([]);
  const [revisionsOpen, setRevisionsOpen] = useState(false);

  const [rawDraft, setRawDraft] = useState('');
  const [rawDirty, setRawDirty] = useState(false);
  const [rawPreview, setRawPreview] = useState(true);

  const [saving, setSaving] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [copiedPath, setCopiedPath] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refreshBlackboard = useCallback(async () => {
    try {
      const data = await api.getProjectBlackboard(project.id);
      setSnapshot(data);
      if (!rawDirty) {
        setRawDraft(data.rawMarkdown);
      }
      const pendingCount = data.proposals.filter((p) => p.status === 'pending').length;
      onPendingCountChange?.(pendingCount);
      setSelectedKey((prev) => {
        if (prev && data.entries.some((e) => e.key === prev)) return prev;
        return data.entries[0]?.key ?? null;
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [project.id, rawDirty, onPendingCountChange]);

  useEffect(() => {
    setLoading(true);
    setEditing(null);
    setSelectedKey(null);
    setRawDirty(false);
    setRevisionsOpen(false);
    void refreshBlackboard();
  }, [project.id]);

  useEffect(() => {
    if (wsVersion > 0) {
      void refreshBlackboard();
    }
  }, [wsVersion, refreshBlackboard]);

  const entries = snapshot?.entries ?? [];
  const proposals = snapshot?.proposals ?? [];
  const events = snapshot?.events ?? [];
  const pendingProposals = proposals.filter((p) => p.status === 'pending');

  const selectedEntry = useMemo(
    () => entries.find((e) => e.key === selectedKey) ?? null,
    [entries, selectedKey]
  );

  const filteredEntries = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return entries;
    return entries.filter(
      (e) =>
        e.key.toLowerCase().includes(q) ||
        e.title.toLowerCase().includes(q) ||
        e.summary.toLowerCase().includes(q) ||
        e.tags.some((t) => t.toLowerCase().includes(q))
    );
  }, [entries, search]);

  async function loadRevisions(key: string) {
    const res = await api.getBlackboardRevisions(project.id, key);
    setRevisions(res.revisions);
  }

  async function handleSaveEntry() {
    if (!editing || !editing.key.trim() || saving) return;
    setSaving(true);
    setError(null);
    try {
      const tags = editing.tagsText
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean);
      const res = await api.upsertBlackboardEntry(project.id, {
        key: editing.key.trim(),
        title: editing.title.trim() || editing.key.trim(),
        summary: editing.summary.trim() || editing.title.trim() || editing.key.trim(),
        content: editing.content,
        tags,
        reducer: editing.reducer,
        pinned: editing.pinned,
        locked: editing.locked,
      });
      setSelectedKey(res.entry.key);
      setEditing(null);
      setRawDirty(false);
      await refreshBlackboard();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  function handleDeleteEntry(entry: BlackboardEntry) {
    onRequestConfirm({
      title: '删除黑板条目',
      description: `确定永久删除黑板条目「${entry.title}」(${entry.key}) 吗？删除后将同步从 BLACKBOARD.md 移除。`,
      confirmLabel: '确认删除',
      onConfirm: async () => {
        await api.deleteBlackboardEntry(project.id, entry.key);
        if (editing?.key === entry.key) setEditing(null);
        setRawDirty(false);
        await refreshBlackboard();
      },
    });
  }

  async function handleSaveRaw() {
    setSaving(true);
    setError(null);
    try {
      await api.saveBlackboardRaw(project.id, rawDraft);
      setRawDirty(false);
      await refreshBlackboard();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  async function handleReloadFromDisk() {
    setSyncing(true);
    setError(null);
    try {
      const res = await api.reloadBlackboardFromDisk(project.id);
      setRawDraft(res.markdown);
      setRawDirty(false);
      await refreshBlackboard();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSyncing(false);
    }
  }

  async function handleResolveProposal(proposalId: string, decision: 'accept' | 'reject') {
    setSaving(true);
    setError(null);
    try {
      const res = await api.resolveBlackboardProposal(project.id, proposalId, decision);
      setRawDirty(false);
      await refreshBlackboard();
      if (decision === 'accept' && res.entry) {
        setSelectedKey(res.entry.key);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  async function handleRollback(key: string, version: number) {
    setSaving(true);
    setError(null);
    try {
      await api.rollbackBlackboardEntry(project.id, key, version);
      setRawDirty(false);
      await Promise.all([refreshBlackboard(), loadRevisions(key)]);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  async function handleCopyFilePath() {
    if (!snapshot?.filePath) return;
    await navigator.clipboard.writeText(snapshot.filePath);
    setCopiedPath(true);
    setTimeout(() => setCopiedPath(false), 1600);
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-[var(--bg)]">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--hairline)] px-6 py-3">
        <div className="min-w-0 space-y-1">
          <div className="flex items-center gap-2">
            <BookOpen className="h-4 w-4 text-[var(--fg-sec)]" strokeWidth={1.5} />
            <span className="text-[14px] font-medium text-[var(--fg)]">
              项目全局黑板 · {project.name}
            </span>
          </div>
          {snapshot?.filePath && (
            <button
              type="button"
              onClick={() => void handleCopyFilePath()}
              title="点击复制 BLACKBOARD.md 文件路径"
              className="mono motion-ui inline-flex max-w-full items-center gap-1.5 text-[11px] text-[var(--fg-muted)] hover:text-[var(--fg)]"
            >
              {copiedPath ? (
                <Check className="h-3 w-3 shrink-0 text-[var(--positive)]" strokeWidth={1.5} />
              ) : (
                <Copy className="h-3 w-3 shrink-0" strokeWidth={1.5} />
              )}
              <span className="truncate">{snapshot.filePath}</span>
              {!snapshot.exists && <span>(尚未写盘，新建或保存后生成)</span>}
            </button>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={syncing}
            onClick={() => void handleReloadFromDisk()}
            className="press-btn motion-ui inline-flex h-8 items-center gap-1.5 rounded-[8px] border border-[var(--hairline)] bg-[var(--card)] px-2.5 text-[12px] font-medium text-[var(--fg-sec)] hover:border-[var(--hairline-strong)] hover:text-[var(--fg)] disabled:opacity-40"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${syncing ? 'animate-spin' : ''}`}
              strokeWidth={1.5}
            />
            <span>从磁盘同步</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setTab('entries');
              setEditing({ ...EMPTY_DRAFT });
              setRevisionsOpen(false);
            }}
            className="press-btn motion-ui inline-flex h-8 items-center gap-1.5 rounded-[8px] bg-[var(--fg)] px-3 text-[12px] font-medium text-[var(--bg)] hover:opacity-90"
          >
            <Plus className="h-3.5 w-3.5" strokeWidth={1.5} />
            <span>新建条目</span>
          </button>
          <button
            type="button"
            onClick={onBackToChat}
            className="press-btn motion-ui inline-flex h-8 items-center gap-1.5 rounded-[8px] border border-[var(--hairline)] bg-[var(--card)] px-2.5 text-[12px] font-medium text-[var(--fg-sec)] hover:border-[var(--hairline-strong)] hover:text-[var(--fg)]"
          >
            <ArrowLeft className="h-3.5 w-3.5" strokeWidth={1.5} />
            <span>返回对话</span>
          </button>
        </div>
      </div>

      {/* Sub-tabs */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--hairline)] bg-[var(--sidebar)] px-6 py-2">
        <div className="inline-flex items-center gap-1 rounded-[8px] border border-[var(--hairline)] bg-[var(--card)] p-1 text-[12px]">
          <button
            type="button"
            onClick={() => setTab('entries')}
            className={`motion-ui h-7 rounded-[6px] px-3 font-medium ${
              tab === 'entries'
                ? 'bg-[var(--fg)] text-[var(--bg)]'
                : 'text-[var(--fg-muted)] hover:text-[var(--fg)]'
            }`}
          >
            条目 ({entries.length})
          </button>
          <button
            type="button"
            onClick={() => setTab('markdown')}
            className={`motion-ui h-7 rounded-[6px] px-3 font-medium ${
              tab === 'markdown'
                ? 'bg-[var(--fg)] text-[var(--bg)]'
                : 'text-[var(--fg-muted)] hover:text-[var(--fg)]'
            }`}
          >
            BLACKBOARD.md{rawDirty ? ' *' : ''}
          </button>
          <button
            type="button"
            onClick={() => setTab('proposals')}
            className={`motion-ui inline-flex h-7 items-center gap-1.5 rounded-[6px] px-3 font-medium ${
              tab === 'proposals'
                ? 'bg-[var(--fg)] text-[var(--bg)]'
                : 'text-[var(--fg-muted)] hover:text-[var(--fg)]'
            }`}
          >
            <span>待审核提议</span>
            {pendingProposals.length > 0 && (
              <span
                className={`mono rounded-[4px] px-1.5 py-0 text-[10px] ${
                  tab === 'proposals'
                    ? 'bg-[var(--bg)]/20 text-[var(--bg)]'
                    : 'bg-[var(--warning)]/15 text-[var(--warning)]'
                }`}
              >
                {pendingProposals.length}
              </span>
            )}
          </button>
          <button
            type="button"
            onClick={() => setTab('events')}
            className={`motion-ui h-7 rounded-[6px] px-3 font-medium ${
              tab === 'events'
                ? 'bg-[var(--fg)] text-[var(--bg)]'
                : 'text-[var(--fg-muted)] hover:text-[var(--fg)]'
            }`}
          >
            读写审计 ({events.length})
          </button>
        </div>

        <span className="text-[12px] text-[var(--fg-muted)]">
          会话默认隔离，开启黑板后 Agent 仅看轻量目录并按需拉取正文
        </span>
      </div>

      {error && (
        <div className="mx-6 mt-3 flex items-center justify-between gap-2 rounded-[8px] border border-[var(--negative)]/40 bg-[var(--card)] px-3 py-2 text-[12px] text-[var(--negative)]">
          <span>{error}</span>
          <button type="button" onClick={() => setError(null)} className="hover:text-[var(--fg)]">
            <X className="h-3.5 w-3.5" strokeWidth={1.5} />
          </button>
        </div>
      )}

      {/* Body */}
      <div className="min-h-0 flex-1 overflow-hidden">
        {loading ? (
          <div className="p-8 text-center text-[13px] text-[var(--fg-muted)]">正在加载项目黑板…</div>
        ) : tab === 'entries' ? (
          <div className="flex h-full min-h-0 flex-col lg:flex-row">
            {/* Left Entries List */}
            <div className="flex w-full shrink-0 flex-col border-b border-[var(--hairline)] bg-[var(--sidebar)]/50 lg:w-[300px] lg:border-r lg:border-b-0">
              <div className="border-b border-[var(--hairline)] p-3">
                <input
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="搜索 key / 摘要 / 标签…"
                  className="h-8 w-full rounded-[8px] border border-[var(--hairline)] bg-[var(--bg)] px-2.5 text-[12px] text-[var(--fg)] focus:border-[var(--hairline-strong)] focus:outline-none"
                />
              </div>
              <div className="flex-1 space-y-1.5 overflow-y-auto p-3">
                {filteredEntries.length === 0 ? (
                  <div className="py-8 text-center text-[12px] text-[var(--fg-muted)]">
                    {entries.length === 0 ? '暂无黑板条目，点右上角「新建条目」开始' : '无匹配条目'}
                  </div>
                ) : (
                  filteredEntries.map((entry) => {
                    const active = !editing?.isNew && selectedKey === entry.key;
                    return (
                      <button
                        key={entry.key}
                        type="button"
                        onClick={() => {
                          setSelectedKey(entry.key);
                          setEditing(null);
                          setRevisionsOpen(false);
                        }}
                        className={`motion-ui w-full space-y-1 rounded-[10px] border p-3 text-left ${
                          active
                            ? 'border-[var(--hairline-strong)] bg-[var(--card)]'
                            : 'border-[var(--hairline)] bg-[var(--bg)] hover:border-[var(--hairline-strong)]'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="truncate text-[13px] font-medium text-[var(--fg)]">
                            {entry.title}
                          </span>
                          <div className="flex shrink-0 items-center gap-1">
                            {entry.pinned && (
                              <Pin className="h-3 w-3 text-[var(--signal)]" strokeWidth={1.6} />
                            )}
                            {entry.locked && (
                              <Lock className="h-3 w-3 text-[var(--warning)]" strokeWidth={1.6} />
                            )}
                            <span className="mono text-[11px] text-[var(--fg-muted)]">
                              v{entry.version}
                            </span>
                          </div>
                        </div>
                        <div className="mono truncate text-[11px] text-[var(--fg-muted)]">
                          {entry.key} · ~{entry.estimatedTokens} tok
                        </div>
                        <div className="line-clamp-2 text-[12px] leading-4 text-[var(--fg-sec)]">
                          {entry.summary}
                        </div>
                      </button>
                    );
                  })
                )}
              </div>
            </div>

            {/* Right Detail / Editor Pane */}
            <div className="min-w-0 flex-1 overflow-y-auto p-6">
              {editing ? (
                <div className="mx-auto max-w-[820px] space-y-4">
                  <div className="flex items-center justify-between">
                    <h3 className="text-[15px] font-medium text-[var(--fg)]">
                      {editing.isNew ? '新建黑板条目' : `编辑条目 · ${editing.key}`}
                    </h3>
                    <button
                      type="button"
                      onClick={() => setEditing(null)}
                      className="text-[12px] text-[var(--fg-muted)] hover:text-[var(--fg)]"
                    >
                      取消编辑
                    </button>
                  </div>

                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div className="space-y-1">
                      <label className="block text-[12px] text-[var(--fg-muted)]">
                        条目标识 Key（支持命名空间如 arch/api-spec）
                      </label>
                      <input
                        disabled={!editing.isNew}
                        value={editing.key}
                        onChange={(e) => setEditing({ ...editing, key: e.target.value })}
                        placeholder="arch/api-spec"
                        className="mono h-9 w-full rounded-[8px] border border-[var(--hairline)] bg-[var(--card)] px-3 text-[12px] text-[var(--fg)] disabled:opacity-60 focus:border-[var(--hairline-strong)] focus:outline-none"
                      />
                    </div>
                    <div className="space-y-1">
                      <label className="block text-[12px] text-[var(--fg-muted)]">显示标题</label>
                      <input
                        value={editing.title}
                        onChange={(e) => setEditing({ ...editing, title: e.target.value })}
                        placeholder="后端接口契约"
                        className="h-9 w-full rounded-[8px] border border-[var(--hairline)] bg-[var(--card)] px-3 text-[13px] text-[var(--fg)] focus:border-[var(--hairline-strong)] focus:outline-none"
                      />
                    </div>
                  </div>

                  <div className="space-y-1">
                    <label className="block text-[12px] text-[var(--fg-muted)]">
                      一句话摘要（用于向 Agent 推送目录，建议 120 字以内）
                    </label>
                    <input
                      value={editing.summary}
                      onChange={(e) => setEditing({ ...editing, summary: e.target.value })}
                      placeholder="定义 REST 鉴权字段、错误码与分页格式，修改前必须对齐"
                      className="h-9 w-full rounded-[8px] border border-[var(--hairline)] bg-[var(--card)] px-3 text-[13px] text-[var(--fg)] focus:border-[var(--hairline-strong)] focus:outline-none"
                    />
                  </div>

                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                    <div className="space-y-1">
                      <label className="block text-[12px] text-[var(--fg-muted)]">更新归并策略</label>
                      <select
                        value={editing.reducer}
                        onChange={(e) =>
                          setEditing({
                            ...editing,
                            reducer: e.target.value as BlackboardReducer,
                          })
                        }
                        className="h-9 w-full rounded-[8px] border border-[var(--hairline)] bg-[var(--card)] px-2.5 text-[12px] text-[var(--fg)] focus:outline-none"
                      >
                        <option value="replace">replace（覆盖最新）</option>
                        <option value="append">append（追加记录）</option>
                        <option value="json_merge">json_merge（JSON 浅合并）</option>
                      </select>
                    </div>
                    <div className="space-y-1 sm:col-span-2">
                      <label className="block text-[12px] text-[var(--fg-muted)]">标签（逗号分隔）</label>
                      <input
                        value={editing.tagsText}
                        onChange={(e) => setEditing({ ...editing, tagsText: e.target.value })}
                        placeholder="api, auth, backend"
                        className="mono h-9 w-full rounded-[8px] border border-[var(--hairline)] bg-[var(--card)] px-3 text-[12px] text-[var(--fg)] focus:border-[var(--hairline-strong)] focus:outline-none"
                      />
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-4 text-[12px] text-[var(--fg-sec)]">
                    <label className="inline-flex cursor-pointer items-center gap-2">
                      <input
                        type="checkbox"
                        checked={editing.pinned}
                        onChange={(e) => setEditing({ ...editing, pinned: e.target.checked })}
                      />
                      <span>置顶（开启黑板的会话每轮自动注入完整正文）</span>
                    </label>
                    <label className="inline-flex cursor-pointer items-center gap-2">
                      <input
                        type="checkbox"
                        checked={editing.locked}
                        onChange={(e) => setEditing({ ...editing, locked: e.target.checked })}
                      />
                      <span>锁定为只读真值（禁止 Agent 修改或覆盖）</span>
                    </label>
                  </div>

                  <div className="space-y-1">
                    <label className="block text-[12px] text-[var(--fg-muted)]">
                      正文内容（Markdown，Agent 通过 blackboard_read 按需拉取）
                    </label>
                    <textarea
                      rows={12}
                      value={editing.content}
                      onChange={(e) => setEditing({ ...editing, content: e.target.value })}
                      placeholder="在这里写下架构约定、接口定义、已知约束或排查结论…"
                      className="mono w-full rounded-[10px] border border-[var(--hairline)] bg-[var(--card)] p-3 text-[12px] leading-5 text-[var(--fg)] focus:border-[var(--hairline-strong)] focus:outline-none"
                    />
                  </div>

                  <div className="flex justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => setEditing(null)}
                      className="press-btn motion-ui h-8 rounded-[8px] border border-[var(--hairline)] px-3 text-[12px] text-[var(--fg-sec)]"
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      disabled={!editing.key.trim() || saving}
                      onClick={() => void handleSaveEntry()}
                      className="press-btn motion-ui inline-flex h-8 items-center gap-1.5 rounded-[8px] bg-[var(--fg)] px-3.5 text-[12px] font-medium text-[var(--bg)] disabled:opacity-40"
                    >
                      <Save className="h-3.5 w-3.5" strokeWidth={1.5} />
                      <span>{saving ? '保存中…' : '保存并同步到 BLACKBOARD.md'}</span>
                    </button>
                  </div>
                </div>
              ) : selectedEntry ? (
                <div className="mx-auto max-w-[820px] space-y-4">
                  <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[var(--hairline)] pb-4">
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <h3 className="text-[16px] font-semibold text-[var(--fg)]">
                          {selectedEntry.title}
                        </h3>
                        <span className="mono rounded-[5px] border border-[var(--hairline)] bg-[var(--card)] px-2 py-0.5 text-[11px] text-[var(--fg-sec)]">
                          {selectedEntry.key}
                        </span>
                        <span className="mono text-[11px] text-[var(--fg-muted)]">
                          v{selectedEntry.version} · ~{selectedEntry.estimatedTokens} tok
                        </span>
                        {selectedEntry.pinned && (
                          <span className="mono rounded-[4px] border border-[var(--signal)]/40 px-1.5 py-0.5 text-[10px] text-[var(--signal)]">
                            置顶必注
                          </span>
                        )}
                        {selectedEntry.locked && (
                          <span className="mono rounded-[4px] border border-[var(--warning)]/40 px-1.5 py-0.5 text-[10px] text-[var(--warning)]">
                            只读锁定
                          </span>
                        )}
                      </div>
                      <div className="text-[13px] text-[var(--fg-sec)]">{selectedEntry.summary}</div>
                      <div className="mono text-[11px] text-[var(--fg-muted)]">
                        最近更新：{selectedEntry.updatedBy} ·{' '}
                        {new Date(selectedEntry.updatedAt).toLocaleString('zh-CN')} · 策略{' '}
                        {selectedEntry.reducer}
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => {
                          const next = !revisionsOpen;
                          setRevisionsOpen(next);
                          if (next) void loadRevisions(selectedEntry.key);
                        }}
                        className="press-btn motion-ui inline-flex h-8 items-center gap-1 rounded-[8px] border border-[var(--hairline)] bg-[var(--card)] px-2.5 text-[12px] text-[var(--fg-sec)] hover:border-[var(--hairline-strong)] hover:text-[var(--fg)]"
                      >
                        <History className="h-3.5 w-3.5" strokeWidth={1.5} />
                        <span>历史</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setEditing(draftFromEntry(selectedEntry))}
                        className="press-btn motion-ui h-8 rounded-[8px] border border-[var(--hairline)] bg-[var(--card)] px-3 text-[12px] font-medium text-[var(--fg)] hover:border-[var(--hairline-strong)]"
                      >
                        编辑
                      </button>
                      <button
                        type="button"
                        onClick={() => handleDeleteEntry(selectedEntry)}
                        className="press-btn motion-ui inline-flex h-8 items-center gap-1 rounded-[8px] border border-[var(--hairline)] bg-[var(--card)] px-2.5 text-[12px] text-[var(--fg-muted)] hover:text-[var(--negative)]"
                      >
                        <Trash2 className="h-3.5 w-3.5" strokeWidth={1.5} />
                        <span>删除</span>
                      </button>
                    </div>
                  </div>

                  {revisionsOpen && (
                    <div className="space-y-2 rounded-[10px] border border-[var(--hairline)] bg-[var(--card)] p-3 text-[12px]">
                      <div className="font-medium text-[var(--fg)]">版本历史</div>
                      {revisions.length === 0 ? (
                        <div className="text-[var(--fg-muted)]">暂无历史修订记录</div>
                      ) : (
                        <div className="max-h-48 space-y-1.5 overflow-y-auto">
                          {revisions.map((rev) => (
                            <div
                              key={rev.id}
                              className="flex items-center justify-between gap-2 rounded-[8px] border border-[var(--hairline)] bg-[var(--bg)] px-3 py-2"
                            >
                              <div className="min-w-0">
                                <div className="mono text-[11px] text-[var(--fg)]">
                                  v{rev.version} · {rev.updatedBy} ·{' '}
                                  {new Date(rev.createdAt).toLocaleString('zh-CN')}
                                </div>
                                <div className="truncate text-[11px] text-[var(--fg-muted)]">
                                  {rev.summary}
                                </div>
                              </div>
                              {rev.version !== selectedEntry.version && (
                                <button
                                  type="button"
                                  disabled={saving}
                                  onClick={() => void handleRollback(selectedEntry.key, rev.version)}
                                  className="press-btn motion-ui inline-flex h-7 shrink-0 items-center gap-1 rounded-[6px] border border-[var(--hairline)] bg-[var(--card)] px-2 text-[11px] text-[var(--fg-sec)] hover:border-[var(--hairline-strong)] hover:text-[var(--fg)]"
                                >
                                  <RotateCcw className="h-3 w-3" strokeWidth={1.5} />
                                  <span>回滚此版本</span>
                                </button>
                              )}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}

                  <div className="rounded-[12px] border border-[var(--hairline)] bg-[var(--card)] p-5">
                    <MarkdownContent content={selectedEntry.content || '_暂无正文内容_'} />
                  </div>
                </div>
              ) : (
                <div className="flex h-full items-center justify-center text-[13px] text-[var(--fg-muted)]">
                  选择左侧黑板条目查看，或点击右上角「新建条目」创建第一条项目共识
                </div>
              )}
            </div>
          </div>
        ) : tab === 'markdown' ? (
          <div className="flex h-full min-h-0 flex-col p-5">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div className="mono flex items-center gap-2 text-[12px] text-[var(--fg-muted)]">
                <FileText className="h-4 w-4" strokeWidth={1.5} />
                <span>直接编辑项目目录下的 BLACKBOARD.md（保存后自动解析同步到条目与 SQLite）</span>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setRawPreview((v) => !v)}
                  className="press-btn motion-ui h-8 rounded-[8px] border border-[var(--hairline)] bg-[var(--card)] px-3 text-[12px] text-[var(--fg-sec)] hover:text-[var(--fg)]"
                >
                  {rawPreview ? '仅编辑源码' : '分栏预览'}
                </button>
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void handleSaveRaw()}
                  className="press-btn motion-ui inline-flex h-8 items-center gap-1.5 rounded-[8px] bg-[var(--fg)] px-3.5 text-[12px] font-medium text-[var(--bg)] disabled:opacity-40"
                >
                  <Save className="h-3.5 w-3.5" strokeWidth={1.5} />
                  <span>{saving ? '保存中…' : '保存到 BLACKBOARD.md'}</span>
                </button>
              </div>
            </div>

            <div
              className={`grid min-h-0 flex-1 gap-4 ${
                rawPreview ? 'grid-cols-1 lg:grid-cols-2' : 'grid-cols-1'
              }`}
            >
              <textarea
                value={rawDraft}
                onChange={(e) => {
                  setRawDraft(e.target.value);
                  setRawDirty(true);
                }}
                className="mono h-full min-h-[360px] w-full resize-none rounded-[12px] border border-[var(--hairline)] bg-[var(--card)] p-4 text-[12px] leading-5 text-[var(--fg)] focus:border-[var(--hairline-strong)] focus:outline-none"
              />
              {rawPreview && (
                <div className="h-full overflow-y-auto rounded-[12px] border border-[var(--hairline)] bg-[var(--card)] p-5">
                  <MarkdownContent content={rawDraft} />
                </div>
              )}
            </div>
          </div>
        ) : tab === 'proposals' ? (
          <div className="h-full overflow-y-auto p-6">
            <div className="mx-auto max-w-[880px] space-y-4">
              {proposals.length === 0 ? (
                <div className="rounded-[12px] border border-dashed border-[var(--hairline)] p-10 text-center text-[13px] text-[var(--fg-muted)]">
                  暂无 Agent 提交的黑板更新提议。当会话设置为「提议写入」时，Agent 调用 blackboard_write 会出现在这里等你确认。
                </div>
              ) : (
                proposals.map((p) => (
                  <div
                    key={p.id}
                    className="space-y-3 rounded-[12px] border border-[var(--hairline)] bg-[var(--card)] p-4"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-[14px] font-medium text-[var(--fg)]">
                            {p.title}
                          </span>
                          <span className="mono rounded-[5px] border border-[var(--hairline)] bg-[var(--bg)] px-2 py-0.5 text-[11px] text-[var(--fg-sec)]">
                            {p.key}
                          </span>
                          <span className="mono text-[11px] text-[var(--fg-muted)]">
                            来源：{p.sessionTitle} · {p.reducer}
                          </span>
                        </div>
                        <div className="text-[12px] text-[var(--fg-sec)]">{p.summary}</div>
                      </div>

                      {p.status === 'pending' ? (
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            disabled={saving}
                            onClick={() => void handleResolveProposal(p.id, 'reject')}
                            className="press-btn motion-ui h-8 rounded-[8px] border border-[var(--hairline)] bg-[var(--bg)] px-3 text-[12px] text-[var(--negative)] hover:border-[var(--hairline-strong)] disabled:opacity-40"
                          >
                            拒绝
                          </button>
                          <button
                            type="button"
                            disabled={saving}
                            onClick={() => void handleResolveProposal(p.id, 'accept')}
                            className="press-btn motion-ui inline-flex h-8 items-center gap-1 rounded-[8px] bg-[var(--fg)] px-3 text-[12px] font-medium text-[var(--bg)] disabled:opacity-40"
                          >
                            <Check className="h-3.5 w-3.5" strokeWidth={1.6} />
                            <span>采纳并写入黑板</span>
                          </button>
                        </div>
                      ) : (
                        <span
                          className={`mono text-[11px] ${
                            p.status === 'accepted' ? 'text-[var(--positive)]' : 'text-[var(--fg-muted)]'
                          }`}
                        >
                          {p.status === 'accepted' ? '已采纳' : '已拒绝'}
                        </span>
                      )}
                    </div>

                    <div className="rounded-[8px] border border-[var(--hairline)] bg-[var(--bg)] p-3">
                      <MarkdownContent content={p.content} />
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        ) : (
          <div className="h-full overflow-y-auto p-6">
            <div className="mx-auto max-w-[880px] space-y-2">
              {events.length === 0 ? (
                <div className="rounded-[12px] border border-dashed border-[var(--hairline)] p-10 text-center text-[13px] text-[var(--fg-muted)]">
                  暂无 Agent 黑板读写审计记录
                </div>
              ) : (
                events.map((ev) => (
                  <div
                    key={ev.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-[10px] border border-[var(--hairline)] bg-[var(--card)] px-4 py-2.5 text-[12px]"
                  >
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <span
                        className={`mono rounded-[4px] border border-[var(--hairline)] bg-[var(--bg)] px-1.5 py-0.5 text-[11px] ${
                          ev.action === 'denied'
                            ? 'text-[var(--negative)]'
                            : ev.action === 'write'
                              ? 'text-[var(--positive)]'
                              : ev.action === 'propose'
                                ? 'text-[var(--warning)]'
                                : 'text-[var(--signal)]'
                        }`}
                      >
                        {ACTION_LABEL[ev.action] ?? ev.action}
                      </span>
                      <span className="font-medium text-[var(--fg)]">{ev.sessionTitle}</span>
                      {ev.keys.length > 0 && (
                        <span className="mono truncate text-[var(--fg-sec)]">
                          {ev.keys.join(', ')}
                        </span>
                      )}
                      {ev.detail && (
                        <span className="truncate text-[var(--fg-muted)]">· {ev.detail}</span>
                      )}
                    </div>
                    <div className="mono flex shrink-0 items-center gap-3 text-[11px] text-[var(--fg-muted)]">
                      {ev.tokens > 0 && <span>{ev.tokens} tok</span>}
                      <span>{new Date(ev.createdAt).toLocaleTimeString('zh-CN')}</span>
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
