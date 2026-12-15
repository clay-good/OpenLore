/**
 * The plain-Markdown requirements spec source (change: spec-framework-neutrality, task 9.1).
 *
 * Reads the `*.md` files git tracks that no other spec source owns, and lists the sentences that
 * state a requirement in one of two written forms:
 *
 *  - RFC 2119: the sentence has the whole upper-case word `SHALL`, `MUST` or `SHOULD`.
 *  - EARS: the sentence has an upper-case `WHEN`, `WHILE`, `IF` or `WHERE`, then `the`, then `shall`.
 *
 * A file counts only with 3 or more such sentences; a file with fewer gives no item. Plain
 * Markdown is loose text, so the rule is narrow, and a sentence that does not match it with
 * certainty gives nothing:
 *
 *  - Only paragraphs and list items are read. Headings, tables, block quotes, code blocks, HTML
 *    comments and front matter are not.
 *  - A keyword inside a code span or a quotation (`"MUST"`, `"the system SHALL …"`) is a mention
 *    of the word and does not count. The RFC 2119 sentence that defines the key words does not count.
 *  - A sentence with no lower-case word is a shouted line, not a requirement, and does not count.
 *  - Lower-case "must" and "should" never count.
 *
 * Files in other sources are left to them: the OpenSpec root, `.specify/`, Spec Kit feature files,
 * `_bmad/`, `_bmad-output/`, and the ADR folders. `.openlore/` is OpenLore's own.
 */
import { normalizeAdrPath } from '../services/config-schema.js';
import { OPENSPEC_DIR } from '../../constants.js';
import { trimTrailingSlashes } from '../../utils/misc.js';
import type { OpenLoreConfig } from '../../types/index.js';
import type { SpecItem, SpecSource } from './types.js';
import { ReadBudget, itemsWeight, resolveRoot, type SourceRead } from './bounded-reader.js';
import { atxHeading, cut, listItem, plainText, proseLines, withoutMd } from './markdown-shapes.js';
import { TrackedReader, trackedFiles, type TrackedFiles } from './tracked-files.js';

export const MARKDOWN_REQUIREMENTS_LIMITS = {
  /** The fewest matching sentences that make a file a requirements file. */
  minSentences: 3,
  /** Markdown files read, in path order. */
  files: 2_000,
  /** Bytes of one file. */
  fileBytes: 1024 * 1024,
  /** Bytes of all files read in one call. */
  totalBytes: 16 * 1024 * 1024,
  /** Wall-clock milliseconds for one call. */
  ms: 400,
  /** Sentences kept from one file. */
  itemsPerFile: 200,
  /** Characters of one paragraph that are read; a longer one is cut there. */
  blockChars: 8_000,
  textChars: 400,
} as const;

const RFC_KEYWORDS: readonly string[] = ['SHALL', 'MUST', 'SHOULD'];
const EARS_TRIGGERS: readonly string[] = ['WHEN', 'WHILE', 'IF', 'WHERE'];
/** The words of the RFC 2119 sentence that defines the key words; it states no requirement. */
const RFC_BOILERPLATE = 'are to be interpreted as described in';
/** A period after one of these does not end a sentence. */
const ABBREVIATIONS: ReadonlySet<string> = new Set(['e.g', 'i.e', 'etc', 'vs', 'cf', 'al', 'fig', 'no', 'mr', 'mrs', 'ms', 'dr', 'st', 'approx', 'incl']);

const isWordChar = (c: string | undefined) => c !== undefined && /[A-Za-z0-9_]/.test(c);
const isLower = (c: string | undefined) => c !== undefined && c >= 'a' && c <= 'z';
const QUOTES = '"\'`“”‘’«';

/** Where `word` is in `text` as a whole word, from `from` on; -1 when it is not. */
function wholeWordAt(text: string, word: string, from = 0): number {
  for (let at = text.indexOf(word, from); at !== -1; at = text.indexOf(word, at + 1)) {
    if (!isWordChar(text[at - 1]) && !isWordChar(text[at + word.length])) return at;
  }
  return -1;
}

/**
 * `text` with the content of every code span and every quotation replaced by spaces, so its length
 * is unchanged. Words inside either are quoted, not said: `"The system SHALL validate input"` in
 * a sentence about that text is not a requirement of this file.
 */
function maskQuoted(text: string): string {
  if (!text.includes('`') && !text.includes('"') && !text.includes('“')) return text;
  const out = text.split('');
  const blank = (from: number, to: number) => { for (let k = from; k < to; k++) out[k] = ' '; };
  let i = 0;
  // Marks already searched for and not found: none is further on either, and a file of unclosed
  // marks must not cost a search to the end of the block for each one.
  const absent = new Set<string>();
  while (i < text.length) {
    const c = text[i];
    if (c === '"' || c === '“') {
      // A quotation closes at the next matching mark; an unclosed one is plain text.
      const mark = c === '"' ? '"' : '”';
      const close = absent.has(mark) ? -1 : text.indexOf(mark, i + 1);
      if (close === -1) { absent.add(mark); i++; continue; }
      blank(i + 1, close);
      i = close + 1;
      continue;
    }
    if (c !== '`') { i++; continue; }
    let run = 0;
    while (text[i + run] === '`') run++;
    // The span closes at the next run of the same length; an unclosed run is plain text.
    let close = -1;
    for (let j = i + run; j < text.length; j++) {
      if (text[j] !== '`') continue;
      let r = 0;
      while (text[j + r] === '`') r++;
      if (r === run) { close = j; break; }
      j += r - 1;
    }
    if (close === -1) { i += run; continue; }
    blank(i, close + run);
    i = close + run;
  }
  return out.join('');
}

/** Whether a sentence states a requirement in one of the two forms. Code spans and quotations are not read. */
export function isRequirementSentence(text: string): boolean {
  const sentence = maskQuoted(text);
  // A shouted line has no lower-case word.
  let hasLowerWord = false;
  for (let i = 0; i + 1 < sentence.length; i++) {
    if (isLower(sentence[i]) && isLower(sentence[i + 1])) { hasLowerWord = true; break; }
  }
  if (!hasLowerWord || sentence.includes(RFC_BOILERPLATE)) return false;
  for (const keyword of RFC_KEYWORDS) {
    for (let at = wholeWordAt(sentence, keyword); at !== -1; at = wholeWordAt(sentence, keyword, at + 1)) {
      // Right after a quotation mark the word is named, not used.
      if (!QUOTES.includes(sentence[at - 1] ?? ' ')) return true;
    }
  }
  const lowered = sentence.toLowerCase();
  for (const trigger of EARS_TRIGGERS) {
    for (let at = wholeWordAt(sentence, trigger); at !== -1; at = wholeWordAt(sentence, trigger, at + 1)) {
      if (QUOTES.includes(sentence[at - 1] ?? ' ')) continue;
      const the = wholeWordAt(lowered, 'the', at + trigger.length);
      if (the !== -1 && wholeWordAt(lowered, 'shall', the + 3) !== -1) return true;
      // A later trigger has less text after it: when the first one fails, so do the rest.
      break;
    }
  }
  return false;
}

/** The offsets where the sentences of a block start. `masked` has code spans and quotations blanked. */
function sentenceStarts(masked: string): number[] {
  const starts = [0];
  for (let i = 0; i < masked.length - 1; i++) {
    const c = masked[i];
    if (c !== '.' && c !== '!' && c !== '?') continue;
    if (masked[i + 1] !== ' ') continue;
    let next = i + 1;
    while (masked[next] === ' ') next++;
    if (next >= masked.length || isLower(masked[next])) continue;
    if (c === '.') {
      let w = i;
      while (w > 0 && masked[w - 1] !== ' ') w--;
      const word = masked.slice(w, i);
      // `e.g.`, `Dr.` and a single capital letter (an initial) do not end a sentence.
      if (ABBREVIATIONS.has(word.toLowerCase()) || word.length === 0 || (word.length === 1 && word >= 'A' && word <= 'Z')) continue;
    }
    starts.push(next);
  }
  return starts;
}

interface Block { text: string; lineAt: Array<{ offset: number; line: number }> }

/** The requirement sentences of one Markdown file, each with the line it starts on. */
export function parseMarkdownRequirements(content: string, file: string): SpecItem[] {
  const { lines, start } = proseLines(content);
  const group = `markdown-requirements:${withoutMd(file)}`;
  const items: SpecItem[] = [];
  let matches = 0;
  let block: Block | null = null;
  const flush = () => {
    const b = block;
    block = null;
    if (!b) return;
    const masked = maskQuoted(b.text);
    const starts = sentenceStarts(masked);
    for (const [n, from] of starts.entries()) {
      const to = starts[n + 1] ?? b.text.length;
      if (!isRequirementSentence(masked.slice(from, to))) continue;
      matches++;
      if (items.length >= MARKDOWN_REQUIREMENTS_LIMITS.itemsPerFile) continue;
      let line = b.lineAt[0].line;
      for (const at of b.lineAt) { if (at.offset <= from) line = at.line; else break; }
      const text = cut(plainText(b.text.slice(from, to)), MARKDOWN_REQUIREMENTS_LIMITS.textChars);
      const sameLine = items.filter(i => i.line === line).length;
      items.push({ id: `${group}/L${line}${sameLine ? `#${sameLine + 1}` : ''}`, text, file, line, kind: 'requirement' });
    }
  };
  const append = (text: string, line: number) => {
    block ??= { text: '', lineAt: [] };
    if (block.text.length >= MARKDOWN_REQUIREMENTS_LIMITS.blockChars) return;
    if (block.text) block.text += ' ';
    block.lineAt.push({ offset: block.text.length, line });
    block.text += text.slice(0, MARKDOWN_REQUIREMENTS_LIMITS.blockChars);
  };
  for (let index = start; index < lines.length; index++) {
    const line = lines[index];
    const trimmed = line.trim();
    // A blank line (or a masked code or comment line), a heading, a table row and a block quote
    // each end the paragraph before them, and are not read themselves.
    if (!trimmed || atxHeading(line) || trimmed[0] === '|' || trimmed[0] === '>' || trimmed[0] === '<') { flush(); continue; }
    const item = listItem(line);
    if (item) { flush(); append(item.text, index + 1); continue; }
    // Four spaces with no paragraph open is an indented code block.
    if (!block && (line.startsWith('    ') || line.startsWith('\t'))) continue;
    append(trimmed, index + 1);
  }
  flush();
  return matches >= MARKDOWN_REQUIREMENTS_LIMITS.minSentences ? items : [];
}

/** The folders and files that belong to another spec source. */
function ownedElsewhere(config: OpenLoreConfig | null): (file: string) => boolean {
  const openspec = trimTrailingSlashes((typeof config?.openspecPath === 'string' ? config.openspecPath : OPENSPEC_DIR).replace(/^\.\//, ''));
  const folders = [openspec, '.specify', '_bmad', '_bmad-output', '.openlore', 'docs/adr', 'docs/decisions'];
  const configured: unknown = config?.adrPaths;
  if (Array.isArray(configured)) {
    for (const value of configured.slice(0, 64)) {
      const rel = normalizeAdrPath(value);
      if (rel !== null) folders.push(rel);
    }
  }
  const prefixes = folders.filter(f => f && f !== '.').map(f => `${f.toLowerCase()}/`);
  return (file: string) => {
    const lowered = file.toLowerCase();
    if (prefixes.some(p => lowered.startsWith(p))) return true;
    // `specs/<name>/spec.md` is an OpenSpec or a Spec Kit file, at the root or under `docs/`.
    const parts = lowered.split('/');
    const at = parts[0] === 'docs' ? 1 : 0;
    return parts[at] === 'specs' && parts.length === at + 3 && (parts[at + 2] === 'spec.md' || parts[at + 2] === 'plan.md' || parts[at + 2] === 'tasks.md');
  };
}

/**
 * The requirement sentences of the tracked Markdown files. `tracked` is the caller's file list
 * when it already has one. Never throws for repository content. With no git repository nothing is
 * tracked, and the result is three empty lists.
 */
export async function readMarkdownRequirements(root: string, config: OpenLoreConfig | null, tracked?: TrackedFiles, ms: number = MARKDOWN_REQUIREMENTS_LIMITS.ms): Promise<SourceRead> {
  const result: SourceRead = { paths: [], items: [], notRead: [] };
  const realRoot = await resolveRoot(root);
  if (realRoot === null) return result;
  const listing = tracked ?? await trackedFiles(realRoot);
  if (listing.state === 'not-a-repository') return result;
  if (listing.state === 'unavailable') {
    result.notRead.push({ file: '.', reason: 'the list of tracked files could not be read: Markdown files not searched for requirements' });
    return result;
  }
  const owned = ownedElsewhere(config);
  const budget = new ReadBudget({ files: MARKDOWN_REQUIREMENTS_LIMITS.files, bytes: MARKDOWN_REQUIREMENTS_LIMITS.totalBytes, ms }, 'Markdown files');
  const reader = new TrackedReader(realRoot, budget, MARKDOWN_REQUIREMENTS_LIMITS.fileBytes);
  const byFile: Array<{ file: string; items: SpecItem[] }> = [];
  for (const file of listing.files) {
    if (!file.toLowerCase().endsWith('.md') || owned(file)) continue;
    const items = await reader.read(file, 'markdown-requirements', text => parseMarkdownRequirements(text, file), itemsWeight);
    if (items?.length) byFile.push({ file, items });
  }
  const settled = await reader.settle(byFile);
  for (const { file, items } of settled.kept) {
    result.paths.push(file);
    result.items.push(...items);
  }
  result.notRead.push(...settled.notRead);
  if (listing.partial) result.notRead.push({ file: '.', reason: 'git could not name every tracked file: some Markdown files were not searched' });
  return result;
}

export const markdownRequirementsSource: SpecSource = {
  id: 'markdown-requirements',
  async detect(root, config) {
    return (await readMarkdownRequirements(root, config)).paths;
  },
  async list(root, config) {
    return (await readMarkdownRequirements(root, config)).items;
  },
};
