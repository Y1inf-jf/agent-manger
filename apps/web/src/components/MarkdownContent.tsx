import { Check, ChevronDown, Copy, FileCode2, Folder, ListTree } from 'lucide-react';
import { Fragment, type ReactNode, useMemo, useState } from 'react';
import {
  type AlertKind,
  type ListBlockNode,
  parseFileUri,
  parseMarkdownDocument,
  type TocHeading,
} from './markdown-parser';

interface MarkdownContentProps {
  content: string;
  messageId?: string;
}

const ALERT_STYLES: Record<AlertKind, { label: string; border: string; color: string }> = {
  NOTE: { label: '说明', border: 'border-[var(--signal)]', color: 'text-[var(--signal)]' },
  TIP: { label: '提示', border: 'border-[var(--positive)]', color: 'text-[var(--positive)]' },
  IMPORTANT: {
    label: '重要',
    border: 'border-[var(--fg-sec)]',
    color: 'text-[var(--fg)]',
  },
  WARNING: { label: '注意', border: 'border-[var(--warning)]', color: 'text-[var(--warning)]' },
  CAUTION: { label: '警告', border: 'border-[var(--negative)]', color: 'text-[var(--negative)]' },
};

function FileLinkChip({
  label,
  localPath,
  lineRange,
  isDirectory,
}: {
  label: string;
  localPath: string;
  lineRange?: string;
  isDirectory: boolean;
}) {
  const [copied, setCopied] = useState(false);

  async function handleCopyPath() {
    try {
      await navigator.clipboard.writeText(localPath);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      // ignore clipboard errors
    }
  }

  return (
    <button
      type="button"
      onClick={() => void handleCopyPath()}
      title={`${localPath}${lineRange ? `:${lineRange}` : ''}（点击复制本地路径）`}
      className="mono motion-ui mx-0.5 inline-flex max-w-full items-center gap-1 align-baseline rounded-[5px] border border-[var(--hairline)] bg-[var(--card)] px-1.5 py-0.5 text-[12px] leading-4 text-[var(--fg)] hover:border-[var(--hairline-strong)] hover:text-[var(--signal)]"
    >
      {copied ? (
        <Check className="h-3.5 w-3.5 shrink-0 text-[var(--positive)]" strokeWidth={1.6} />
      ) : isDirectory ? (
        <Folder className="h-3.5 w-3.5 shrink-0 text-[var(--fg-sec)]" strokeWidth={1.5} />
      ) : (
        <FileCode2 className="h-3.5 w-3.5 shrink-0 text-[var(--fg-sec)]" strokeWidth={1.5} />
      )}
      <span className="truncate">{label}</span>
      {lineRange && <span className="shrink-0 text-[11px] text-[var(--fg-muted)]">:{lineRange}</span>}
    </button>
  );
}

function renderInline(text: string, depth = 0): ReactNode[] {
  if (!text) return [];
  if (depth > 4) return [text];

  const nodes: ReactNode[] = [];
  const pattern =
    /(`[^`\n]+`|\[[^\]]+\]\([^)\s]+\)|\*\*[\s\S]+?\*\*|~~[^~\n]+~~|\*[^*\n]+\*)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let keyIdx = 0;

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }

    const token = match[0];
    if (token.startsWith('`') && token.endsWith('`')) {
      nodes.push(
        <code
          key={keyIdx++}
          className="mono rounded-[4px] border border-[var(--hairline)] bg-[var(--card)] px-1.5 py-0.5 text-[12px] text-[var(--fg)]"
        >
          {token.slice(1, -1)}
        </code>
      );
    } else if (token.startsWith('[')) {
      const mid = token.indexOf('](');
      const label = mid >= 0 ? token.slice(1, mid) : token;
      const href = mid >= 0 ? token.slice(mid + 2, -1) : '';
      const fileParsed = href ? parseFileUri(href) : null;

      if (fileParsed) {
        nodes.push(
          <FileLinkChip
            key={keyIdx++}
            label={label}
            localPath={fileParsed.localPath}
            lineRange={fileParsed.lineRange}
            isDirectory={fileParsed.isDirectory}
          />
        );
      } else if (/^(https?:\/\/|mailto:)/i.test(href)) {
        nodes.push(
          <a
            key={keyIdx++}
            href={href}
            target="_blank"
            rel="noreferrer"
            className="underline decoration-[var(--hairline-strong)] underline-offset-2 hover:text-[var(--signal)]"
          >
            {label}
          </a>
        );
      } else {
        nodes.push(<Fragment key={keyIdx++}>{label}</Fragment>);
      }
    } else if (token.startsWith('**') && token.endsWith('**')) {
      nodes.push(
        <strong key={keyIdx++} className="font-semibold text-[var(--fg)]">
          {renderInline(token.slice(2, -2), depth + 1)}
        </strong>
      );
    } else if (token.startsWith('~~') && token.endsWith('~~')) {
      nodes.push(
        <del key={keyIdx++} className="text-[var(--fg-muted)] line-through">
          {renderInline(token.slice(2, -2), depth + 1)}
        </del>
      );
    } else if (token.startsWith('*') && token.endsWith('*')) {
      nodes.push(
        <em key={keyIdx++} className="italic text-[var(--fg-sec)]">
          {renderInline(token.slice(1, -1), depth + 1)}
        </em>
      );
    }

    lastIndex = pattern.lastIndex;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }
  return nodes;
}

function CodeBlock({
  lang,
  code,
  streaming,
}: {
  lang: string;
  code: string;
  streaming?: boolean;
}) {
  const [copied, setCopied] = useState(false);

  async function handleCopy() {
    await navigator.clipboard.writeText(code);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  }

  return (
    <div className="my-3 overflow-hidden rounded-[8px] border border-[var(--hairline)] bg-[var(--sidebar)]">
      <div className="flex items-center justify-between border-b border-[var(--hairline)] px-3 py-1.5 text-[11px] text-[var(--fg-muted)]">
        <div className="mono flex items-center gap-2">
          <span>{lang || 'text'}</span>
          {streaming && <span className="text-[var(--signal)]">生成中…</span>}
        </div>
        <button
          type="button"
          onClick={() => void handleCopy()}
          className="motion-ui inline-flex items-center gap-1 hover:text-[var(--fg)]"
        >
          {copied ? (
            <Check className="h-3.5 w-3.5 text-[var(--positive)]" strokeWidth={1.5} />
          ) : (
            <Copy className="h-3.5 w-3.5" strokeWidth={1.5} />
          )}
          <span>{copied ? '已复制' : '复制'}</span>
        </button>
      </div>
      <pre className="mono overflow-x-auto p-3 text-[12px] leading-[18px] text-[var(--fg)]">
        <code>{code}</code>
      </pre>
    </div>
  );
}

function renderListBlock(list: ListBlockNode, depth: number, key: string): ReactNode {
  const bulletCls =
    depth === 0 ? 'list-disc' : depth === 1 ? 'list-[circle]' : 'list-[square]';
  const containerCls =
    depth === 0
      ? `my-2 ${list.ordered ? 'list-decimal' : bulletCls} space-y-1.5 pl-5 text-[14px] leading-[24px] text-[var(--fg)]`
      : `mt-1.5 mb-0.5 ${list.ordered ? 'list-decimal' : bulletCls} space-y-1 pl-5 text-[14px] leading-[23px] text-[var(--fg-sec)]`;

  const Tag = list.ordered ? 'ol' : 'ul';

  return (
    <Tag key={key} className={containerCls}>
      {list.items.map((item, idx) => {
        const isTask = item.checked !== undefined;
        return (
          <li key={idx} className={isTask ? '-ml-4 list-none' : 'pl-0.5'}>
            <div className={isTask ? 'flex items-start gap-2' : undefined}>
              {isTask && (
                <span
                  aria-checked={item.checked}
                  className={`mt-1 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-[4px] border ${
                    item.checked
                      ? 'border-[var(--positive)] bg-[var(--positive)]/15 text-[var(--positive)]'
                      : 'border-[var(--hairline-strong)] bg-[var(--bg)] text-transparent'
                  }`}
                >
                  {item.checked && <Check className="h-3 w-3" strokeWidth={2} />}
                </span>
              )}
              <div className="min-w-0 flex-1 whitespace-pre-wrap">
                {renderInline(item.text)}
              </div>
            </div>
            {item.children.map((childList, childIdx) =>
              renderListBlock(childList, depth + 1, `${key}-${idx}-${childIdx}`)
            )}
          </li>
        );
      })}
    </Tag>
  );
}

function TableOfContents({
  headings,
  onSelectHeading,
}: {
  headings: TocHeading[];
  onSelectHeading: (id: string) => void;
}) {
  const [open, setOpen] = useState(true);
  const minLevel = useMemo(
    () => Math.min(...headings.map((h) => h.level)),
    [headings]
  );

  return (
    <div className="mb-3 rounded-[10px] border border-[var(--hairline)] bg-[var(--card)]/60 text-[12px]">
      <button
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        className="motion-ui flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-[var(--fg-sec)] hover:text-[var(--fg)]"
      >
        <span className="inline-flex items-center gap-2 font-medium text-[var(--fg)]">
          <ListTree className="h-3.5 w-3.5 text-[var(--fg-sec)]" strokeWidth={1.5} />
          <span>目录</span>
          <span className="mono text-[11px] font-normal text-[var(--fg-muted)]">
            {headings.length} 节
          </span>
        </span>
        <ChevronDown
          className={`h-3.5 w-3.5 text-[var(--fg-muted)] motion-ui ${open ? 'rotate-180' : ''}`}
          strokeWidth={1.5}
        />
      </button>

      {open && (
        <nav className="space-y-0.5 border-t border-[var(--hairline)] px-2 py-2">
          {headings.map((h) => {
            const indentLevel = Math.max(0, h.level - minLevel);
            return (
              <button
                key={h.id}
                type="button"
                onClick={() => onSelectHeading(h.id)}
                style={{ paddingLeft: `${10 + indentLevel * 14}px` }}
                className="motion-ui flex w-full items-center gap-2 rounded-[6px] py-1 pr-2 text-left text-[12px] leading-5 text-[var(--fg-sec)] hover:bg-[var(--card)] hover:text-[var(--fg)]"
              >
                <span
                  className={`shrink-0 rounded-full ${
                    indentLevel === 0
                      ? 'h-1.5 w-1.5 bg-[var(--fg-sec)]'
                      : 'h-1 w-1 bg-[var(--fg-muted)]'
                  }`}
                />
                <span className="truncate">{h.text}</span>
              </button>
            );
          })}
        </nav>
      )}
    </div>
  );
}

export function MarkdownContent({ content, messageId }: MarkdownContentProps) {
  const [activeHeadingId, setActiveHeadingId] = useState<string | null>(null);
  const idPrefix = messageId ? `msg-${messageId}` : 'md';

  const { blocks, headings } = useMemo(
    () => parseMarkdownDocument(content, idPrefix),
    [content, idPrefix]
  );

  if (blocks.length === 0) {
    return null;
  }

  function handleSelectHeading(id: string) {
    const target = document.getElementById(id);
    if (target) {
      target.scrollIntoView({ behavior: 'smooth', block: 'center' });
      setActiveHeadingId(id);
      setTimeout(() => {
        setActiveHeadingId((prev) => (prev === id ? null : prev));
      }, 1400);
    }
  }

  return (
    <div className="space-y-1.5 break-words text-[var(--fg)]">
      {headings.length >= 2 && (
        <TableOfContents headings={headings} onSelectHeading={handleSelectHeading} />
      )}

      {blocks.map((block, idx) => {
        if (block.type === 'hr') {
          return <hr key={`hr-${idx}`} className="my-4 border-t border-[var(--hairline)]" />;
        }

        if (block.type === 'heading') {
          const isHighlighted = activeHeadingId === block.id;
          const levelCls =
            block.level === 1
              ? 'mt-5 mb-2 border-b border-[var(--hairline)] pb-1.5 text-[18px] leading-[26px] font-semibold text-[var(--fg)]'
              : block.level === 2
                ? 'mt-5 mb-2 border-b border-[var(--hairline)] pb-1.5 text-[16px] leading-[24px] font-semibold text-[var(--fg)]'
                : block.level === 3
                  ? 'mt-4 mb-1.5 text-[15px] leading-[22px] font-semibold text-[var(--fg)]'
                  : block.level === 4
                    ? 'mt-3.5 mb-1 text-[14px] leading-[21px] font-semibold text-[var(--fg)]'
                    : 'mt-3 mb-1 text-[13px] leading-[20px] font-semibold text-[var(--fg-sec)]';

          return (
            <div
              key={block.id}
              id={block.id}
              className={`scroll-mt-6 motion-ui ${levelCls} ${
                isHighlighted ? 'border-l-2 border-l-[var(--signal)] pl-2.5' : ''
              }`}
            >
              {renderInline(block.text)}
            </div>
          );
        }

        if (block.type === 'code') {
          return (
            <CodeBlock
              key={`code-${idx}`}
              lang={block.lang}
              code={block.code}
              streaming={block.streaming}
            />
          );
        }

        if (block.type === 'table') {
          return (
            <div
              key={`tbl-${idx}`}
              className="my-3 overflow-x-auto rounded-[10px] border border-[var(--hairline)] bg-[var(--card)]/40"
            >
              <table className="w-full border-collapse text-left text-[13px] leading-[20px]">
                <thead>
                  <tr className="border-b border-[var(--hairline)] bg-[var(--card)] text-[12px] font-semibold text-[var(--fg)]">
                    {block.headers.map((header, colIdx) => {
                      const align = block.alignments[colIdx] ?? 'left';
                      const alignCls =
                        align === 'center'
                          ? 'text-center'
                          : align === 'right'
                            ? 'text-right'
                            : 'text-left';
                      return (
                        <th key={colIdx} className={`px-3.5 py-2.5 whitespace-nowrap ${alignCls}`}>
                          {renderInline(header)}
                        </th>
                      );
                    })}
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--hairline)]">
                  {block.rows.map((row, rowIdx) => (
                    <tr key={rowIdx} className="motion-ui hover:bg-[var(--card)]/70">
                      {row.map((cell, colIdx) => {
                        const align = block.alignments[colIdx] ?? 'left';
                        const alignCls =
                          align === 'center'
                            ? 'text-center'
                            : align === 'right'
                              ? 'text-right'
                              : 'text-left';
                        return (
                          <td
                            key={colIdx}
                            className={`px-3.5 py-2.5 align-top text-[var(--fg-sec)] ${alignCls}`}
                          >
                            {renderInline(cell)}
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          );
        }

        if (block.type === 'blockquote') {
          const alertCfg = block.alert ? ALERT_STYLES[block.alert] : undefined;
          return (
            <blockquote
              key={`bq-${idx}`}
              className={`my-2.5 rounded-r-[8px] border-l-2 bg-[var(--card)]/50 py-2 pr-3 pl-3.5 text-[13px] leading-[21px] text-[var(--fg-sec)] ${
                alertCfg ? alertCfg.border : 'border-[var(--hairline-strong)]'
              }`}
            >
              {alertCfg && (
                <div className={`mb-1 text-[12px] font-semibold ${alertCfg.color}`}>
                  {alertCfg.label}
                </div>
              )}
              {block.lines.map((ql, lineIdx) => (
                <div key={lineIdx} className={lineIdx > 0 ? 'mt-1' : undefined}>
                  {renderInline(ql)}
                </div>
              ))}
            </blockquote>
          );
        }

        if (block.type === 'list') {
          return renderListBlock(block, 0, `list-${idx}`);
        }

        return (
          <p
            key={`p-${idx}`}
            className="my-2.5 whitespace-pre-wrap text-[14px] leading-[24px] text-[var(--fg)]"
          >
            {block.lines.map((pl, lineIdx) => (
              <Fragment key={lineIdx}>
                {lineIdx > 0 && '\n'}
                {renderInline(pl)}
              </Fragment>
            ))}
          </p>
        );
      })}
    </div>
  );
}
