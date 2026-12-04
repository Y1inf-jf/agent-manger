import { ArrowUp, Check, ChevronDown, Folder, FolderOpen, Loader2 } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { api, type DirectoryListing } from '../api';

interface NewProjectModalProps {
  open: boolean;
  defaultPath: string;
  onClose: () => void;
  onCreate: (payload: { name: string; repoRoot: string }) => Promise<void>;
}

function extractFolderName(rawPath: string): string {
  const trimmed = rawPath.trim().replace(/[\\/]+$/, '');
  if (!trimmed) return '';
  const parts = trimmed.split(/[/\\]/).filter(Boolean);
  if (parts.length === 0) return '';
  const last = parts[parts.length - 1];
  if (last.endsWith(':')) return '';
  return last;
}

export function NewProjectModal({ open, defaultPath, onClose, onCreate }: NewProjectModalProps) {
  const [repoPath, setRepoPath] = useState(defaultPath);
  const [name, setName] = useState('');
  const [nameTouched, setNameTouched] = useState(false);

  const [browserOpen, setBrowserOpen] = useState(false);
  const [pickingNative, setPickingNative] = useState(false);
  const [loadingListing, setLoadingListing] = useState(false);
  const [listing, setListing] = useState<DirectoryListing | null>(null);
  const [filter, setFilter] = useState('');
  const [includeHidden, setIncludeHidden] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const loadDirectory = useCallback(
    async (targetPath: string | undefined, showHidden: boolean) => {
      setLoadingListing(true);
      setError(null);
      try {
        const res = await api.listDirectories(targetPath, showHidden);
        setListing(res);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoadingListing(false);
      }
    },
    []
  );

  useEffect(() => {
    if (!open) return;
    setRepoPath(defaultPath);
    setName('');
    setNameTouched(false);
    setBrowserOpen(false);
    setPickingNative(false);
    setListing(null);
    setFilter('');
    setIncludeHidden(false);
    setError(null);
    setSubmitting(false);
  }, [open, defaultPath]);

  const applySelectedPath = useCallback(
    (selectedPath: string) => {
      setRepoPath(selectedPath);
      setError(null);
      if (!nameTouched || !name.trim()) {
        const autoName = extractFolderName(selectedPath);
        if (autoName) setName(autoName);
      }
    },
    [nameTouched, name]
  );

  async function handleNativePick() {
    setPickingNative(true);
    setError(null);
    try {
      const res = await api.pickDirectory(repoPath.trim() || defaultPath, '选择本地项目文件夹');
      if (!res.cancelled && res.path) {
        applySelectedPath(res.path);
        setBrowserOpen(false);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(`系统文件夹选择窗口调用失败：${msg}`);
      setBrowserOpen(true);
      void loadDirectory(repoPath.trim() || defaultPath, includeHidden);
    } finally {
      setPickingNative(false);
    }
  }

  function handleToggleBrowser() {
    const next = !browserOpen;
    setBrowserOpen(next);
    if (next) {
      setFilter('');
      void loadDirectory(repoPath.trim() || defaultPath, includeHidden);
    }
  }

  async function handleSubmit() {
    const trimmedName = name.trim();
    if (!trimmedName || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      await onCreate({
        name: trimmedName,
        repoRoot: repoPath.trim() || defaultPath,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setSubmitting(false);
    }
  }

  const filteredEntries = useMemo(() => {
    if (!listing) return [];
    const q = filter.trim().toLowerCase();
    if (!q) return listing.entries;
    return listing.entries.filter((entry) => entry.name.toLowerCase().includes(q));
  }, [listing, filter]);

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4">
      <div
        className={`w-full space-y-4 rounded-[16px] border border-[var(--hairline)] bg-[var(--card)] p-5 text-[13px] ${
          browserOpen ? 'max-w-xl' : 'max-w-md'
        }`}
      >
        <div className="text-[15px] font-medium text-[var(--fg)]">新建项目</div>

        {/* Field 1: Local Folder */}
        <div className="space-y-2">
          <label className="block text-[12px] text-[var(--fg-muted)]">本地文件夹</label>
          <div className="flex flex-wrap items-center gap-2">
            <input
              value={repoPath}
              onChange={(e) => setRepoPath(e.target.value)}
              placeholder="d:\Projects\payment-gateway"
              className="mono h-9 min-w-0 flex-1 rounded-[8px] border border-[var(--hairline)] bg-[var(--bg)] px-3 text-[12px] text-[var(--fg)] focus:border-[var(--hairline-strong)] focus:outline-none"
            />
            <button
              type="button"
              disabled={pickingNative}
              onClick={() => void handleNativePick()}
              className="press-btn motion-ui inline-flex h-9 shrink-0 items-center gap-1.5 rounded-[8px] border border-[var(--hairline)] bg-[var(--bg)] px-3 text-[12px] font-medium text-[var(--fg)] hover:border-[var(--hairline-strong)] hover:bg-[var(--card-elevated)] disabled:opacity-50"
            >
              {pickingNative ? (
                <Loader2 className="h-4 w-4 animate-spin" strokeWidth={1.5} />
              ) : (
                <FolderOpen className="h-4 w-4" strokeWidth={1.5} />
              )}
              <span>选择文件夹</span>
            </button>
            <button
              type="button"
              onClick={handleToggleBrowser}
              aria-expanded={browserOpen}
              className={`press-btn motion-ui inline-flex h-9 shrink-0 items-center gap-1 rounded-[8px] border px-2.5 text-[12px] font-medium ${
                browserOpen
                  ? 'border-[var(--hairline-strong)] bg-[var(--fg)] text-[var(--bg)]'
                  : 'border-[var(--hairline)] bg-[var(--bg)] text-[var(--fg-sec)] hover:border-[var(--hairline-strong)] hover:text-[var(--fg)]'
              }`}
            >
              <Folder className="h-3.5 w-3.5" strokeWidth={1.5} />
              <span>站内浏览</span>
              <ChevronDown
                className={`h-3.5 w-3.5 motion-ui ${browserOpen ? 'rotate-180' : ''}`}
                strokeWidth={1.5}
              />
            </button>
          </div>
        </div>

        {/* Collapsible Inline Directory Browser */}
        {browserOpen && (
          <div className="space-y-2.5 rounded-[12px] border border-[var(--hairline)] bg-[var(--bg)] p-3">
            {/* Quick Jump Bar */}
            {listing && (listing.roots.length > 0 || listing.quickPaths.length > 0) && (
              <div className="flex flex-wrap items-center gap-1.5">
                {listing.roots.map((root) => (
                  <button
                    key={root}
                    type="button"
                    onClick={() => void loadDirectory(root, includeHidden)}
                    className={`press-btn motion-ui h-6 rounded-[6px] border px-2 text-[11px] font-medium mono ${
                      listing.currentPath.toLowerCase() === root.toLowerCase()
                        ? 'border-[var(--hairline-strong)] bg-[var(--fg)] text-[var(--bg)]'
                        : 'border-[var(--hairline)] bg-[var(--card)] text-[var(--fg-sec)] hover:text-[var(--fg)]'
                    }`}
                  >
                    {root}
                  </button>
                ))}
                {listing.quickPaths.map((q) => (
                  <button
                    key={q.path}
                    type="button"
                    onClick={() => void loadDirectory(q.path, includeHidden)}
                    className={`press-btn motion-ui h-6 rounded-[6px] border px-2 text-[11px] font-medium ${
                      listing.currentPath.toLowerCase() === q.path.toLowerCase()
                        ? 'border-[var(--hairline-strong)] bg-[var(--fg)] text-[var(--bg)]'
                        : 'border-[var(--hairline)] bg-[var(--card)] text-[var(--fg-sec)] hover:text-[var(--fg)]'
                    }`}
                  >
                    {q.label}
                  </button>
                ))}
              </div>
            )}

            {/* Path Toolbar */}
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                disabled={!listing?.parentPath || loadingListing}
                onClick={() => listing?.parentPath && void loadDirectory(listing.parentPath, includeHidden)}
                className="press-btn motion-ui inline-flex h-7 shrink-0 items-center gap-1 rounded-[6px] border border-[var(--hairline)] bg-[var(--card)] px-2 text-[11px] font-medium text-[var(--fg-sec)] hover:border-[var(--hairline-strong)] hover:text-[var(--fg)] disabled:opacity-40"
              >
                <ArrowUp className="h-3.5 w-3.5" strokeWidth={1.5} />
                <span>上一级</span>
              </button>
              <div
                title={listing?.currentPath ?? repoPath}
                className="mono min-w-0 flex-1 truncate rounded-[6px] border border-[var(--hairline)] bg-[var(--card)] px-2.5 py-1 text-[11px] text-[var(--fg-sec)]"
              >
                {listing?.currentPath ?? (repoPath || '加载中…')}
              </div>
              <button
                type="button"
                onClick={() => {
                  const nextHidden = !includeHidden;
                  setIncludeHidden(nextHidden);
                  void loadDirectory(listing?.currentPath ?? (repoPath.trim() || defaultPath), nextHidden);
                }}
                className={`press-btn motion-ui h-7 shrink-0 rounded-[6px] border px-2 text-[11px] font-medium ${
                  includeHidden
                    ? 'border-[var(--hairline-strong)] bg-[var(--fg)] text-[var(--bg)]'
                    : 'border-[var(--hairline)] bg-[var(--card)] text-[var(--fg-muted)] hover:text-[var(--fg)]'
                }`}
              >
                隐藏目录
              </button>
              {listing && (
                <button
                  type="button"
                  onClick={() => {
                    applySelectedPath(listing.currentPath);
                    setBrowserOpen(false);
                  }}
                  className="press-btn motion-ui inline-flex h-7 shrink-0 items-center gap-1 rounded-[6px] bg-[var(--fg)] px-2.5 text-[11px] font-medium text-[var(--bg)]"
                >
                  <Check className="h-3.5 w-3.5" strokeWidth={1.5} />
                  <span>选定当前目录</span>
                </button>
              )}
            </div>

            {listing && !listing.requestedExists && (
              <div className="rounded-[6px] border border-[var(--hairline)] bg-[var(--card)] px-2.5 py-1.5 text-[11px] text-[var(--warning)]">
                输入的路径不存在，已定位到最近的上级目录
              </div>
            )}

            {/* Subdirectory Filter */}
            <input
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder="筛选子目录…"
              className="h-8 w-full rounded-[6px] border border-[var(--hairline)] bg-[var(--card)] px-2.5 text-[12px] text-[var(--fg)] focus:border-[var(--hairline-strong)] focus:outline-none"
            />

            {/* Subdirectory List */}
            <div className="max-h-56 space-y-1 overflow-y-auto pr-0.5">
              {loadingListing ? (
                <div className="flex items-center justify-center gap-2 py-8 text-[12px] text-[var(--fg-muted)]">
                  <Loader2 className="h-4 w-4 animate-spin" strokeWidth={1.5} />
                  <span>正在读取目录…</span>
                </div>
              ) : filteredEntries.length === 0 ? (
                <div className="py-6 text-center text-[12px] text-[var(--fg-muted)]">
                  {listing && listing.entries.length > 0 ? '没有匹配的子目录' : '当前目录下无子文件夹'}
                </div>
              ) : (
                filteredEntries.map((entry) => (
                  <div
                    key={entry.path}
                    onClick={() => {
                      setFilter('');
                      void loadDirectory(entry.path, includeHidden);
                    }}
                    className="motion-ui flex cursor-pointer items-center justify-between gap-2 rounded-[8px] border border-transparent px-2.5 py-1.5 hover:border-[var(--hairline)] hover:bg-[var(--card)]"
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <Folder className="h-4 w-4 shrink-0 text-[var(--fg-sec)]" strokeWidth={1.5} />
                      <span className="truncate text-[12px] text-[var(--fg)]">{entry.name}</span>
                      {entry.isGitRepo && (
                        <span className="shrink-0 rounded-[4px] border border-[var(--hairline)] bg-[var(--card)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--positive)]">
                          git
                        </span>
                      )}
                    </div>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        applySelectedPath(entry.path);
                        setBrowserOpen(false);
                      }}
                      className="press-btn motion-ui h-6 shrink-0 rounded-[6px] border border-[var(--hairline)] bg-[var(--card)] px-2 text-[11px] font-medium text-[var(--fg-sec)] hover:border-[var(--hairline-strong)] hover:text-[var(--fg)]"
                    >
                      选择
                    </button>
                  </div>
                ))
              )}
              {listing?.truncated && !loadingListing && (
                <div className="pt-1 text-center text-[11px] text-[var(--fg-muted)]">
                  仅显示前 200 个子目录，可用上方筛选框缩小范围
                </div>
              )}
            </div>
          </div>
        )}

        {/* Field 2: Project Name */}
        <div className="space-y-1.5">
          <label className="block text-[12px] text-[var(--fg-muted)]">项目名称</label>
          <input
            value={name}
            onChange={(e) => {
              const val = e.target.value;
              setName(val);
              setNameTouched(Boolean(val.trim()));
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && name.trim() && !submitting) {
                e.preventDefault();
                void handleSubmit();
              }
            }}
            placeholder="选择文件夹后自动填充，也可自定义"
            className="h-9 w-full rounded-[8px] border border-[var(--hairline)] bg-[var(--bg)] px-3 text-[var(--fg)] focus:border-[var(--hairline-strong)] focus:outline-none"
          />
        </div>

        {error && (
          <div className="rounded-[8px] border border-[var(--hairline)] bg-[var(--bg)] px-3 py-2 text-[12px] text-[var(--negative)]">
            {error}
          </div>
        )}

        <div className="flex justify-end gap-2 pt-1">
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            className="press-btn motion-ui h-8 rounded-[8px] border border-[var(--hairline)] px-3 font-medium text-[var(--fg-sec)] disabled:opacity-40"
          >
            取消
          </button>
          <button
            type="button"
            disabled={!name.trim() || submitting}
            onClick={() => void handleSubmit()}
            className="press-btn motion-ui h-8 rounded-[8px] bg-[var(--fg)] px-3.5 font-medium text-[var(--bg)] disabled:opacity-40"
          >
            {submitting ? '创建中…' : '创建'}
          </button>
        </div>
      </div>
    </div>
  );
}
