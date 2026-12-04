export interface TocHeading {
  id: string;
  level: number;
  text: string;
}

export interface ListItemNode {
  text: string;
  checked?: boolean;
  children: ListBlockNode[];
}

export interface ListBlockNode {
  type: 'list';
  ordered: boolean;
  items: ListItemNode[];
}

export type AlertKind = 'NOTE' | 'TIP' | 'IMPORTANT' | 'WARNING' | 'CAUTION';

export type MarkdownBlock =
  | { type: 'heading'; level: number; text: string; id: string }
  | { type: 'hr' }
  | { type: 'code'; lang: string; code: string; streaming?: boolean }
  | { type: 'blockquote'; alert?: AlertKind; lines: string[] }
  | {
      type: 'table';
      headers: string[];
      alignments: Array<'left' | 'center' | 'right'>;
      rows: string[][];
    }
  | ListBlockNode
  | { type: 'paragraph'; lines: string[] };

export interface ParsedFileLink {
  localPath: string;
  lineRange?: string;
  isDirectory: boolean;
}

export function parseFileUri(href: string): ParsedFileLink | null {
  const match = /^file:\/\/\/?(.+)$/i.exec(href.trim());
  if (!match) return null;

  const rawRest = match[1];
  const hashIdx = rawRest.indexOf('#');
  const rawPathPart = hashIdx >= 0 ? rawRest.slice(0, hashIdx) : rawRest;
  const rawHash = hashIdx >= 0 ? rawRest.slice(hashIdx + 1).trim() : '';

  let decodedPath = rawPathPart;
  try {
    decodedPath = decodeURIComponent(rawPathPart);
  } catch {
    // Keep raw path if URI decoding fails
  }

  // Normalize leading slash on Windows drive letters: /D:/foo -> D:/foo
  const localPath = decodedPath.replace(/^\/([A-Za-z]:[\\/])/, '$1');
  if (!localPath) return null;

  const lineRange = /^L\d+(?:-L\d+)?$/i.test(rawHash) ? rawHash : undefined;

  const trimmedForExt = localPath.replace(/[\\/]+$/, '');
  const endsWithSlash = localPath !== trimmedForExt;
  const lastSlash = Math.max(trimmedForExt.lastIndexOf('/'), trimmedForExt.lastIndexOf('\\'));
  const basename = lastSlash >= 0 ? trimmedForExt.slice(lastSlash + 1) : trimmedForExt;
  const isDirectory =
    endsWithSlash || (basename.length > 0 && !basename.includes('.') && !basename.endsWith(':'));

  return {
    localPath,
    ...(lineRange ? { lineRange } : {}),
    isDirectory,
  };
}

export function stripInlineMarkdown(text: string): string {
  return text
    .replace(/\[([^\]]+)\]\([^)\s]+\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .trim();
}

function isHorizontalRule(line: string): boolean {
  return /^\s*([-*_])(?:\s*\1){2,}\s*$/.test(line);
}

function isTableDelimiterRow(line: string): boolean {
  if (!line.includes('|')) return false;
  return /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)*\|?\s*$/.test(line);
}

function splitTableRow(line: string): string[] {
  const cells: string[] = [];
  let current = '';
  let inBackticks = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '\\' && i + 1 < line.length && line[i + 1] === '|') {
      current += '|';
      i++;
      continue;
    }
    if (ch === '`') {
      inBackticks = !inBackticks;
      current += ch;
      continue;
    }
    if (ch === '|' && !inBackticks) {
      cells.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());

  const trimmed = line.trim();
  if (trimmed.startsWith('|') && cells.length > 0 && cells[0] === '') {
    cells.shift();
  }
  if (trimmed.endsWith('|') && cells.length > 0 && cells[cells.length - 1] === '') {
    cells.pop();
  }
  return cells;
}

function parseTableAlignments(
  delimiterLine: string,
  colCount: number
): Array<'left' | 'center' | 'right'> {
  const raw = splitTableRow(delimiterLine);
  const alignments: Array<'left' | 'center' | 'right'> = [];
  for (let c = 0; c < colCount; c++) {
    const cell = (raw[c] ?? '').trim();
    const startsColon = cell.startsWith(':');
    const endsColon = cell.endsWith(':');
    if (startsColon && endsColon) {
      alignments.push('center');
    } else if (endsColon) {
      alignments.push('right');
    } else {
      alignments.push('left');
    }
  }
  return alignments;
}

function normalizeRowCells(cells: string[], colCount: number): string[] {
  const row = cells.slice(0, colCount);
  while (row.length < colCount) row.push('');
  return row;
}

function matchHeading(line: string): { level: number; text: string } | null {
  const m = /^\s*(#{1,6})\s+(.+?)\s*#*$/.exec(line);
  if (!m) return null;
  return { level: m[1].length, text: m[2].trim() };
}

function matchFenceStart(line: string): { markerChar: string; markerLen: number; lang: string } | null {
  const m = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
  if (!m) return null;
  const marker = m[1];
  const lang = m[2].trim().split(/\s+/)[0] ?? '';
  if (marker[0] === '`' && m[2].includes('`')) return null;
  return { markerChar: marker[0], markerLen: marker.length, lang };
}

function isFenceClose(line: string, markerChar: string, markerLen: number): boolean {
  const trimmed = line.trim();
  if (!trimmed.startsWith(markerChar.repeat(markerLen))) return false;
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] !== markerChar) return false;
  }
  return true;
}

function measureIndent(rawIndent: string): number {
  let width = 0;
  for (const ch of rawIndent) {
    width += ch === '\t' ? 2 : 1;
  }
  return width;
}

interface MatchedListLine {
  indent: number;
  ordered: boolean;
  text: string;
  checked?: boolean;
}

function matchListLine(line: string): MatchedListLine | null {
  if (isHorizontalRule(line)) return null;
  const m = /^([ \t]*)(?:([-*+])|(\d+)[.)])\s+(.*)$/.exec(line);
  if (!m) return null;

  const indent = measureIndent(m[1]);
  const ordered = Boolean(m[3]);
  let text = m[4];
  let checked: boolean | undefined;

  const taskMatch = /^\[([ xX])\]\s+(.*)$/.exec(text);
  if (taskMatch) {
    checked = taskMatch[1].toLowerCase() === 'x';
    text = taskMatch[2];
  }

  return { indent, ordered, text, checked };
}

function isBlockStart(lines: string[], idx: number): boolean {
  const line = lines[idx];
  const trimmed = line.trim();
  if (!trimmed) return false;
  if (matchFenceStart(line)) return true;
  if (isHorizontalRule(line)) return true;
  if (matchHeading(line)) return true;
  if (trimmed.startsWith('>')) return true;
  if (matchListLine(line)) return true;
  if (line.includes('|') && idx + 1 < lines.length && isTableDelimiterRow(lines[idx + 1])) {
    return true;
  }
  return false;
}

function parseListBlock(lines: string[], startIdx: number): { block: ListBlockNode; nextIdx: number } {
  const first = matchListLine(lines[startIdx])!;
  const rootList: ListBlockNode = { type: 'list', ordered: first.ordered, items: [] };
  const stack: Array<{ indent: number; list: ListBlockNode }> = [
    { indent: first.indent, list: rootList },
  ];

  let i = startIdx;
  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      let lookahead = i + 1;
      while (lookahead < lines.length && !lines[lookahead].trim()) {
        lookahead++;
      }
      if (lookahead < lines.length && matchListLine(lines[lookahead])) {
        i = lookahead;
        continue;
      }
      break;
    }

    const matched = matchListLine(line);
    if (!matched) {
      const topList = stack[stack.length - 1].list;
      const lastItem = topList.items[topList.items.length - 1];
      const lineIndent = measureIndent(/^[ \t]*/.exec(line)?.[0] ?? '');
      if (lastItem && lineIndent > stack[0].indent && !isBlockStart(lines, i)) {
        lastItem.text = `${lastItem.text}\n${trimmed}`;
        i++;
        continue;
      }
      break;
    }

    let currentTop = stack[stack.length - 1];
    if (matched.indent > currentTop.indent) {
      const parentItem = currentTop.list.items[currentTop.list.items.length - 1];
      if (parentItem) {
        const childList: ListBlockNode = {
          type: 'list',
          ordered: matched.ordered,
          items: [],
        };
        parentItem.children.push(childList);
        stack.push({ indent: matched.indent, list: childList });
        currentTop = stack[stack.length - 1];
      }
    } else if (matched.indent < currentTop.indent) {
      while (stack.length > 1 && matched.indent < stack[stack.length - 1].indent) {
        stack.pop();
      }
      currentTop = stack[stack.length - 1];
    }

    // If list type flipped at the root indent (bullet <-> ordered), terminate so outer parser starts a fresh list
    if (stack.length === 1 && matched.ordered !== currentTop.list.ordered) {
      break;
    }

    // At nested indent, if sibling switched list type, start another child list on the parent item
    if (stack.length > 1 && matched.ordered !== currentTop.list.ordered) {
      stack.pop();
      const parent = stack[stack.length - 1];
      const parentItem = parent.list.items[parent.list.items.length - 1];
      if (parentItem) {
        const siblingChild: ListBlockNode = {
          type: 'list',
          ordered: matched.ordered,
          items: [],
        };
        parentItem.children.push(siblingChild);
        stack.push({ indent: matched.indent, list: siblingChild });
        currentTop = stack[stack.length - 1];
      }
    }

    currentTop.list.items.push({
      text: matched.text,
      ...(matched.checked !== undefined ? { checked: matched.checked } : {}),
      children: [],
    });
    i++;
  }

  return { block: rootList, nextIdx: i };
}

export function parseMarkdownDocument(
  content: string,
  idPrefix = 'md'
): { blocks: MarkdownBlock[]; headings: TocHeading[] } {
  const lines = content.split(/\r?\n/);
  const blocks: MarkdownBlock[] = [];
  const headings: TocHeading[] = [];
  let headingSeq = 0;
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i++;
      continue;
    }

    const fence = matchFenceStart(line);
    if (fence) {
      const codeLines: string[] = [];
      let closed = false;
      i++;
      while (i < lines.length) {
        if (isFenceClose(lines[i], fence.markerChar, fence.markerLen)) {
          closed = true;
          i++;
          break;
        }
        codeLines.push(lines[i]);
        i++;
      }
      blocks.push({
        type: 'code',
        lang: fence.lang,
        code: codeLines.join('\n'),
        ...(!closed ? { streaming: true } : {}),
      });
      continue;
    }

    if (isHorizontalRule(line)) {
      blocks.push({ type: 'hr' });
      i++;
      continue;
    }

    const heading = matchHeading(line);
    if (heading) {
      const id = `${idPrefix}-h-${headingSeq++}`;
      blocks.push({
        type: 'heading',
        level: heading.level,
        text: heading.text,
        id,
      });
      const cleanLabel = stripInlineMarkdown(heading.text);
      if (cleanLabel) {
        headings.push({
          id,
          level: heading.level,
          text: cleanLabel,
        });
      }
      i++;
      continue;
    }

    if (line.includes('|') && i + 1 < lines.length && isTableDelimiterRow(lines[i + 1])) {
      const rawHeaders = splitTableRow(line);
      const colCount = Math.max(1, rawHeaders.length);
      const headers = normalizeRowCells(rawHeaders, colCount);
      const alignments = parseTableAlignments(lines[i + 1], colCount);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length) {
        const rowLine = lines[i];
        if (!rowLine.trim()) break;
        if (isBlockStart(lines, i)) break;
        if (!rowLine.includes('|')) break;
        rows.push(normalizeRowCells(splitTableRow(rowLine), colCount));
        i++;
      }
      blocks.push({ type: 'table', headers, alignments, rows });
      continue;
    }

    if (trimmed.startsWith('>')) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ''));
        i++;
      }
      let alert: AlertKind | undefined;
      if (quoteLines.length > 0) {
        const alertMatch = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*$/.exec(
          quoteLines[0].trim()
        );
        if (alertMatch) {
          alert = alertMatch[1] as AlertKind;
          quoteLines.shift();
        }
      }
      blocks.push({
        type: 'blockquote',
        ...(alert ? { alert } : {}),
        lines: quoteLines,
      });
      continue;
    }

    if (matchListLine(line)) {
      const parsed = parseListBlock(lines, i);
      blocks.push(parsed.block);
      i = parsed.nextIdx;
      continue;
    }

    const paraLines: string[] = [];
    while (i < lines.length) {
      const cur = lines[i];
      if (!cur.trim()) break;
      if (paraLines.length > 0 && isBlockStart(lines, i)) break;
      paraLines.push(cur);
      i++;
    }
    blocks.push({ type: 'paragraph', lines: paraLines });
  }

  return { blocks, headings };
}
