import { AlertTriangle, X } from 'lucide-react';
import { useEffect, useState } from 'react';

export interface ConfirmRequest {
  title: string;
  description: string;
  confirmLabel?: string;
  onConfirm: () => Promise<void> | void;
}

interface ConfirmDialogProps {
  request: ConfirmRequest | null;
  onClose: () => void;
}

export function ConfirmDialog({ request, onClose }: ConfirmDialogProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setBusy(false);
    setError(null);
  }, [request]);

  useEffect(() => {
    if (!request) return;
    function handleKeyDown(ev: KeyboardEvent) {
      if (ev.key === 'Escape' && !busy) {
        onClose();
      }
    }
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [request, busy, onClose]);

  if (!request) return null;

  async function handleConfirm() {
    if (!request || busy) return;
    setBusy(true);
    setError(null);
    try {
      await request.onConfirm();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) {
          onClose();
        }
      }}
    >
      <div
        role="alertdialog"
        aria-modal="true"
        className="w-full max-w-md space-y-4 rounded-[14px] border border-[var(--hairline-strong)] bg-[var(--card)] p-5 text-[13px]"
      >
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-2">
            <AlertTriangle
              className="h-4 w-4 shrink-0"
              style={{ color: 'var(--negative)' }}
              strokeWidth={1.5}
            />
            <h3 className="text-[15px] font-medium text-[var(--fg)]">{request.title}</h3>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            className="motion-ui rounded-[6px] p-1 text-[var(--fg-muted)] hover:text-[var(--fg)] disabled:opacity-40"
            title="取消"
          >
            <X className="h-4 w-4" strokeWidth={1.5} />
          </button>
        </div>

        <p className="text-[13px] leading-6 text-[var(--fg-sec)]">{request.description}</p>

        {error && (
          <div className="rounded-[8px] border border-[var(--hairline)] bg-[var(--bg)] px-3 py-2 text-[12px] text-[var(--negative)]">
            {error}
          </div>
        )}

        <div className="flex items-center justify-end gap-2 pt-1">
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            className="press-btn motion-ui h-8 rounded-[8px] border border-[var(--hairline)] bg-[var(--bg)] px-3 font-medium text-[var(--fg-sec)] hover:border-[var(--hairline-strong)] hover:text-[var(--fg)] disabled:opacity-40"
          >
            取消
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleConfirm()}
            className="press-btn motion-ui h-8 rounded-[8px] border border-[var(--negative)] bg-[var(--negative)] px-3.5 font-medium text-white hover:opacity-90 disabled:opacity-40"
          >
            {busy ? '处理中...' : (request.confirmLabel ?? '确认删除')}
          </button>
        </div>
      </div>
    </div>
  );
}
