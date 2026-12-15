/**
 * Markdown line shapes the spec sources share, read by hand: no pattern here can backtrack, so a
 * hostile line costs time in proportion to its length. Text is data and is never run or resolved.
 */
import { structuralMarkdownLines } from '../generator/openspec-compat.js';

/**
 * The lines of a Markdown file with code fences and HTML comments blanked, and the index of the
 * first line after its front matter (0 when it has none). A byte-order mark is dropped.
 */
export function proseLines(content: string): { lines: string[]; start: number } {
  const lines = structuralMarkdownLines(content.charCodeAt(0) === 0xfeff ? content.slice(1) : content);
  if (lines[0]?.trim() !== '---') return { lines, start: 0 };
  // Front matter is metadata. An unclosed block (or one longer than the limit) is body text.
  for (let i = 1; i < lines.length && i < FRONT_MATTER_LINES; i++) {
    const t = lines[i].trim();
    if (t === '---' || t === '...') return { lines, start: i + 1 };
  }
  return { lines, start: 0 };
}

const FRONT_MATTER_LINES = 400;

/** An ATX heading (`# Title`): up to 3 spaces, 1 to 6 `#`, then a space or the end. */
export function atxHeading(line: string): { level: number; text: string } | null {
  let i = 0;
  while (i < 3 && line[i] === ' ') i++;
  let level = 0;
  while (level <= 6 && line[i + level] === '#') level++;
  if (level < 1 || level > 6) return null;
  const after = line[i + level];
  if (after !== undefined && after !== ' ' && after !== '\t') return null;
  let text = line.slice(i + level).trim();
  // A closing run of `#` after a space is decoration, not text.
  let end = text.length;
  while (end > 0 && text[end - 1] === '#') end--;
  if (end < text.length && (end === 0 || text[end - 1] === ' ')) text = text.slice(0, end).trim();
  return { level, text };
}

export function cut(text: string, max: number): string {
  const clean = text.trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

const isDigit = (c: string | undefined) => c !== undefined && c >= '0' && c <= '9';

/** The count of digits at `at`. */
export function digitRun(text: string, at: number): number {
  let n = 0;
  while (isDigit(text[at + n])) n++;
  return n;
}

export interface ListItem {
  /** The text after the marker, trimmed. */
  text: string;
  /** The number of an ordered item (`3.` or `3)`); absent for a bullet. */
  number?: number;
}

/** A list item on one line: `- text`, `* text`, `+ text`, `1. text` or `1) text`, at any indent. */
export function listItem(line: string): ListItem | null {
  let i = 0;
  while (line[i] === ' ' || line[i] === '\t') i++;
  const c = line[i];
  if ((c === '-' || c === '*' || c === '+') && (line[i + 1] === ' ' || line[i + 1] === '\t')) {
    return { text: line.slice(i + 2).trim() };
  }
  const digits = digitRun(line, i);
  if (digits >= 1 && digits <= 9) {
    const mark = line[i + digits];
    const gap = line[i + digits + 1];
    if ((mark === '.' || mark === ')') && (gap === ' ' || gap === '\t')) {
      return { text: line.slice(i + digits + 2).trim(), number: Number(line.slice(i, i + digits)) };
    }
  }
  return null;
}

/** A task checkbox at the start of list-item text: `[ ] text` or `[x] text`. */
export function checkbox(itemText: string): { checked: boolean; text: string } | null {
  if (itemText[0] !== '[' || itemText[2] !== ']') return null;
  const mark = itemText[1];
  if (mark !== ' ' && mark !== 'x' && mark !== 'X') return null;
  if (itemText[3] !== ' ' && itemText[3] !== '\t') return null;
  const text = itemText.slice(4).trim();
  return text ? { checked: mark !== ' ', text } : null;
}

/** Text with the bold marks (`**`, `__`) removed and runs of spaces made one. */
export function plainText(text: string): string {
  return text.replaceAll('**', '').replaceAll('__', '').split(/[ \t]+/).filter(Boolean).join(' ');
}

/** Gives each id once: a repeat within one file gets `#2`, `#3`, … so two items never share an id. */
export class UniqueIds {
  private readonly seen = new Map<string, number>();
  next(id: string): string {
    const count = (this.seen.get(id) ?? 0) + 1;
    this.seen.set(id, count);
    return count === 1 ? id : `${id}#${count}`;
  }
}

/** A repository-relative `.md` path without its extension. */
export function withoutMd(file: string): string {
  return file.slice(0, file.length - '.md'.length);
}
