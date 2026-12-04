import type { AgentProfile } from '@agent-manager/shared';
import { useState } from 'react';

interface ModelPickerProps {
  profile?: AgentProfile;
  value?: string;
  allowInheritDefault?: boolean;
  compact?: boolean;
  onChange: (model: string | undefined) => void;
}

export function ModelPicker({
  profile,
  value,
  allowInheritDefault = true,
  compact = false,
  onChange,
}: ModelPickerProps) {
  const [customMode, setCustomMode] = useState(false);

  if (!profile || !profile.supportsModelSelection) {
    return (
      <span
        className="mono inline-flex h-8 items-center rounded-[8px] border border-[var(--hairline)] bg-[var(--card)] px-2.5 text-[12px] text-[var(--fg-muted)]"
        title="该 CLI 无头模式沿用其本地配置文件的默认模型"
      >
        跟随本地配置
      </span>
    );
  }

  const models = profile.availableModels ?? [];
  const inList = Boolean(value && models.some((m) => m.id === value));
  const isCustomValue = Boolean(value && !inList);

  if (customMode) {
    return (
      <div className="flex items-center gap-1.5">
        <input
          value={value ?? ''}
          onChange={(e) => onChange(e.target.value || undefined)}
          placeholder="模型 ID"
          className={`mono h-8 rounded-[8px] border border-[var(--hairline-strong)] bg-[var(--card)] px-2.5 text-[12px] text-[var(--fg)] focus:outline-none ${
            compact ? 'w-36' : 'w-full'
          }`}
        />
        <button
          type="button"
          onClick={() => setCustomMode(false)}
          className="motion-ui h-8 shrink-0 rounded-[8px] border border-[var(--hairline)] bg-[var(--card)] px-2.5 text-[12px] text-[var(--fg-sec)] hover:text-[var(--fg)]"
        >
          列表
        </button>
      </div>
    );
  }

  const CUSTOM_SENTINEL = '__custom__';

  return (
    <select
      value={value ?? ''}
      onChange={(e) => {
        const next = e.target.value;
        if (next === CUSTOM_SENTINEL) {
          setCustomMode(true);
          return;
        }
        onChange(next || undefined);
      }}
      className={`motion-ui mono h-8 rounded-[8px] border border-[var(--hairline)] bg-[var(--card)] px-2.5 text-[12px] text-[var(--fg)] focus:border-[var(--hairline-strong)] focus:outline-none ${
        compact ? 'max-w-[210px]' : 'w-full'
      }`}
    >
      <option value="">
        {allowInheritDefault
          ? `默认 (${profile.defaultModel || 'CLI默认'})`
          : '跟随 CLI 本地默认'}
      </option>
      {models.map((m) => (
        <option key={m.id} value={m.id}>
          {m.label !== m.id ? `${m.label} (${m.id})` : m.id}
        </option>
      ))}
      {isCustomValue && value && <option value={value}>{value} (自定义)</option>}
      <option value={CUSTOM_SENTINEL}>自定义模型 ID</option>
    </select>
  );
}
