/**
 * The ADR-folder spec source (change: spec-framework-neutrality, task 8.1).
 *
 * Reads architecture decision records, read-only, from `docs/adr`, `docs/decisions` and the folders
 * named in `adrPaths`. Two shapes give a title, a status and the decision text, each with its line:
 *
 *  - Nygard: `# N. Title`, `## Status`, `## Context`, `## Decision`, `## Consequences`.
 *  - MADR: `# Title`, `## Context and Problem Statement`, `## Decision Outcome`; the status is in
 *    the front matter (`status:`) or in a `Status:` line before the first section.
 *
 * Any other markdown file in those folders is listed by its title only.
 *
 * ADR files are untrusted repository content. Every limit here is a refusal with a reason, never a
 * silent skip: a folder or file that is a symbolic link is not followed, a path that leaves the
 * repository is not read, and a file past the size limit, with a NUL byte, or not UTF-8 is named in
 * `notRead`. Folders are read one level deep (ADR tools write a flat folder). Text is parsed line by
 * line with no backtracking pattern, and it is data: nothing in it is run or resolved.
 */
import { constants } from 'node:fs';
import { lstat, open, opendir, realpath } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { structuralMarkdownLines } from '../generator/openspec-compat.js';
import { normalizeAdrPath } from '../services/config-schema.js';
import type { OpenLoreConfig } from '../../types/index.js';
import type { SpecItem, SpecSource } from './types.js';

/** The folders read without configuration. */
const DEFAULT_ADR_FOLDERS: readonly string[] = ['docs/adr', 'docs/decisions'];

export const ADR_LIMITS = {
  /** `adrPaths` entries read; the rest are named in `notRead`. */
  configuredFolders: 32,
  /** Directory entries scanned in one folder; a larger folder is not read at all. */
  folderEntries: 20_000,
  /** ADR files read across all folders, in path order; the rest are counted in `notRead`. */
  files: 1_000,
  /** Bytes of one ADR file. */
  fileBytes: 256 * 1024,
  titleChars: 200,
  statusChars: 120,
  decisionChars: 400,
  /** Lines a front matter block may span before it is read as body text. */
  frontMatterLines: 200,
} as const;

export type AdrShape = 'madr' | 'nygard' | 'other';

export interface AdrRecord {
  /** `adr:<file without .md>`; the path makes it unique when two ADRs share a number. */
  id: string;
  /** Repository-relative, POSIX separators. */
  file: string;
  shape: AdrShape;
  title: string;
  /** 1-based line of the title (line 1 when the title is the file name). */
  titleLine: number;
  /** As written in the ADR; absent when the ADR states none, and for the `other` shape. */
  status?: string;
  statusLine?: number;
  /** The first paragraph of the decision section; absent when it is empty, and for `other`. */
  decision?: string;
  decisionLine?: number;
  /** First line that holds the `mention` token as a whole identifier, when one was asked for. */
  mentionLine?: number;
}

export interface AdrNotRead {
  /** Repository-relative path of the folder or file, or the `adrPaths` index as configured. */
  file: string;
  reason: string;
}

export interface AdrReadResult {
  /** The folders that hold at least one ADR file, repository-relative, in read order. */
  folders: string[];
  /** One record per ADR file read, in path order within each folder. */
  records: AdrRecord[];
  /** Every folder or file that was found and not read, with the reason. */
  notRead: AdrNotRead[];
}

export interface AdrReadOptions {
  /** An identifier to look for in each ADR's full text (whole-token, case-sensitive). */
  mention?: string;
}

const NOT_FOLLOWED = 'symbolic link: not followed';
const ADR_PATH_REFUSED = 'not a folder path inside the repository (absolute, empty, the repository root, or with ".."): ignored';

/** The folders to read: the defaults, then `adrPaths`, each once; bad `adrPaths` values are named. */
function adrFolderCandidates(config: OpenLoreConfig | null): { folders: string[]; notRead: AdrNotRead[] } {
  const folders = [...DEFAULT_ADR_FOLDERS];
  const notRead: AdrNotRead[] = [];
  const configured: unknown = config?.adrPaths;
  if (!Array.isArray(configured)) return { folders, notRead };
  for (const [index, value] of configured.entries()) {
    if (index >= ADR_LIMITS.configuredFolders) {
      notRead.push({ file: 'adrPaths', reason: `more than ${ADR_LIMITS.configuredFolders} entries: ${configured.length - index} not read` });
      break;
    }
    const rel = normalizeAdrPath(value);
    // The value itself is not repeated: it is attacker-chosen text, and the index names it exactly.
    if (rel === null) notRead.push({ file: `adrPaths[${index}]`, reason: ADR_PATH_REFUSED });
    else if (!folders.includes(rel)) folders.push(rel);
  }
  return { folders, notRead };
}

type FolderListing =
  | { state: 'absent' }
  | { state: 'refused'; reason: string }
  | { state: 'listed'; rel: string; dir: string; files: string[]; notRead: AdrNotRead[] };

const lower = (s: string) => s.toLowerCase();

/** Code-unit order: the same on every machine and locale. */
function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Whether a markdown file name is an ADR and not the folder's index or template. */
function isAdrFileName(name: string): boolean {
  const n = lower(name);
  if (!n.endsWith('.md')) return false;
  return n !== 'readme.md' && n !== 'index.md' && !n.includes('template');
}

/** The ADR file names of one folder, sorted. No link is followed on the way to it or inside it. */
async function listAdrFolder(realRoot: string, rel: string): Promise<FolderListing> {
  let current = realRoot;
  for (const part of rel.split('/')) {
    current = join(current, part);
    let st;
    try { st = await lstat(current); } catch { return { state: 'absent' }; }
    if (st.isSymbolicLink()) return { state: 'refused', reason: NOT_FOLLOWED };
    if (!st.isDirectory()) return { state: 'absent' };
  }
  // No component is a link, so the canonical path can differ from the one walked only in how a
  // name is written (letter case or Unicode form on a disk that ignores them), or because a link
  // was swapped in after the walk. The first is read under its true name; anything else is refused.
  let dir: string;
  try { dir = await realpath(current); } catch { return { state: 'absent' }; }
  const sameName = (a: string, b: string) => lower(a.normalize('NFC')) === lower(b.normalize('NFC'));
  if (dir !== current && !(dir.startsWith(realRoot + sep) && sameName(dir, current))) return { state: 'refused', reason: NOT_FOLLOWED };
  const trueRel = dir.slice(realRoot.length + 1).split(sep).join('/');
  const files: string[] = [];
  const notRead: AdrNotRead[] = [];
  let scanned = 0;
  try {
    for await (const entry of await opendir(dir)) {
      if (++scanned > ADR_LIMITS.folderEntries) {
        return { state: 'refused', reason: `more than ${ADR_LIMITS.folderEntries} entries: folder not read` };
      }
      if (!isAdrFileName(entry.name)) continue;
      if (entry.isSymbolicLink()) notRead.push({ file: `${trueRel}/${entry.name}`, reason: NOT_FOLLOWED });
      else if (entry.isFile()) files.push(entry.name);
    }
  } catch {
    return { state: 'refused', reason: 'folder could not be listed' };
  }
  files.sort(compareText);
  return { state: 'listed', rel: trueRel, dir, files, notRead };
}

class AdrReadRefusal extends Error {}

/**
 * The text of one ADR file. `dir` is a canonical folder with no link on its path (see
 * {@link listAdrFolder}), so the only link left to refuse is the file itself: `O_NOFOLLOW` does that
 * at open, on the same descriptor the size check and the read use. `O_NONBLOCK` keeps a FIFO from
 * blocking. At most `fileBytes` are read, whatever the file grows to meanwhile.
 *
 * This is not `readFileConfined`: that guard re-resolves the whole path several times for each
 * file, which costs about 2 ms a file and is paid on every `orient` call.
 */
async function readAdrFile(dir: string, name: string): Promise<string> {
  let handle;
  try {
    handle = await open(join(dir, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    throw new AdrReadRefusal((error as NodeJS.ErrnoException).code === 'ELOOP' ? NOT_FOLLOWED : 'could not be read');
  }
  try {
    const st = await handle.stat();
    if (!st.isFile()) throw new AdrReadRefusal('not a regular file');
    if (st.size > ADR_LIMITS.fileBytes) throw new AdrReadRefusal(`larger than ${ADR_LIMITS.fileBytes} bytes: not read`);
    const bytes = Buffer.alloc(st.size);
    let filled = 0;
    while (filled < bytes.length) {
      const { bytesRead } = await handle.read(bytes, filled, bytes.length - filled, filled);
      if (bytesRead === 0) break;
      filled += bytesRead;
    }
    const content = bytes.subarray(0, filled);
    if (content.includes(0)) throw new AdrReadRefusal('binary content (NUL byte): not read');
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(content);
    } catch {
      throw new AdrReadRefusal('not UTF-8 text');
    }
  } catch (error) {
    if (error instanceof AdrReadRefusal) throw error;
    throw new AdrReadRefusal('could not be read');
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/**
 * Every ADR in the default and configured folders. Never throws for repository content: what
 * cannot be read is in `notRead`. A repository with no ADR folder gives three empty lists.
 */
export async function readAdrFolders(root: string, config: OpenLoreConfig | null, options: AdrReadOptions = {}): Promise<AdrReadResult> {
  const candidates = adrFolderCandidates(config);
  const result: AdrReadResult = { folders: [], records: [], notRead: [...candidates.notRead] };
  let realRoot: string;
  try { realRoot = await realpath(root); } catch { return result; }

  let read = 0;
  let over = 0;
  let firstOver: string | undefined;
  const seen = new Set<string>();
  for (const configured of candidates.folders) {
    const listing = await listAdrFolder(realRoot, configured);
    if (listing.state === 'absent') continue;
    if (listing.state === 'refused') { result.notRead.push({ file: configured, reason: listing.reason }); continue; }
    // Two spellings of one folder (`docs/adr`, `Docs/ADR`) are one folder: read once.
    const { rel, dir } = listing;
    if (seen.has(dir)) continue;
    seen.add(dir);
    if (!listing.files.length && !listing.notRead.length) continue;
    const records: AdrRecord[] = [];
    const notRead = [...listing.notRead];
    for (const name of listing.files) {
      const file = `${rel}/${name}`;
      if (read >= ADR_LIMITS.files) { over++; firstOver ??= file; continue; }
      read++;
      try {
        records.push(parseAdr(await readAdrFile(dir, name), file, options.mention));
      } catch (error) {
        notRead.push({ file, reason: error instanceof AdrReadRefusal ? error.message : 'could not be read' });
      }
    }
    // The folder must still be where it was: text read through a folder that was swapped for a link
    // while it was read is dropped, not served.
    if ((await realpath(dir).catch(() => null)) !== dir) { result.notRead.push({ file: rel, reason: 'changed while it was read' }); continue; }
    result.folders.push(rel);
    result.records.push(...records);
    result.notRead.push(...notRead.sort((a, b) => compareText(a.file, b.file)));
  }
  if (firstOver !== undefined) {
    result.notRead.push({ file: firstOver, reason: `more than ${ADR_LIMITS.files} ADR files: ${over} not read, from this one on` });
  }
  return result;
}

// ── Parsing ──────────────────────────────────────────────────────────────────

/** An ATX heading (`# Title`), read by hand: up to 3 spaces, 1 to 6 `#`, then a space or the end. */
function atxHeading(line: string): { level: number; text: string } | null {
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

function cut(text: string, max: number): string {
  const clean = text.trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

/** The value of `key: value` on one line (key matched without case), or null. Quotes are removed. */
function keyValue(line: string, key: string): string | null {
  let s = line.trim();
  // A list marker and bold marks around the key: `* Status: accepted`, `- **Status:** accepted`.
  if (s.startsWith('* ') || s.startsWith('- ')) s = s.slice(2).trim();
  s = s.replaceAll('**', '');
  if (lower(s.slice(0, key.length + 1)) !== `${key}:`) return null;
  let value = s.slice(key.length + 1).trim();
  const quote = value[0];
  if (value.length >= 2 && (quote === '"' || quote === "'") && value[value.length - 1] === quote) value = value.slice(1, -1).trim();
  return value || null;
}

const isIdentifierChar = (c: string | undefined) => c !== undefined && /[A-Za-z0-9_$]/.test(c);

/** Whether `token` is in `line` with no identifier character on either side. */
function hasWholeToken(line: string, token: string): boolean {
  for (let at = line.indexOf(token); at !== -1; at = line.indexOf(token, at + 1)) {
    if (!isIdentifierChar(line[at - 1]) && !isIdentifierChar(line[at + token.length])) return true;
  }
  return false;
}

interface Located { text: string; line: number }

/** The first paragraph of a section, collected line by line and bounded. */
class FirstParagraph {
  private parts: string[] = [];
  private chars = 0;
  private done = false;
  line = 0;
  add(line: string, lineNumber: number): void {
    if (this.done) return;
    const text = line.trim();
    if (!text) { this.end(); return; }
    if (!this.parts.length) this.line = lineNumber;
    // Bounded: text past the cut is never kept.
    if (this.chars <= ADR_LIMITS.decisionChars) { this.parts.push(text); this.chars += text.length + 1; }
  }
  /** A blank line or a heading closes the paragraph once it has text. */
  end(): void { if (this.parts.length) this.done = true; }
  get located(): Located | undefined {
    return this.parts.length ? { text: cut(this.parts.join(' '), ADR_LIMITS.decisionChars), line: this.line } : undefined;
  }
}

/** `title:` and `status:` of a front matter block (`---` … `---`), and the first body line index. */
function readFrontMatter(lines: string[]): { body: number; title?: Located; status?: Located } {
  if (lines[0]?.trim() !== '---') return { body: 0 };
  const limit = Math.min(lines.length, ADR_LIMITS.frontMatterLines);
  let close = -1;
  for (let i = 1; i < limit; i++) {
    const t = lines[i].trim();
    if (t === '---' || t === '...') { close = i; break; }
  }
  // Unclosed (or longer than the limit): it is body text, not metadata.
  if (close === -1) return { body: 0 };
  let title: Located | undefined;
  let status: Located | undefined;
  for (let i = 1; i < close; i++) {
    const line = lines[i];
    if (line.startsWith(' ') || line.startsWith('\t') || line.startsWith('-')) continue; // nested key or list item
    const t = title ? null : keyValue(line, 'title');
    if (t) title = { text: t, line: i + 1 };
    const s = status ? null : keyValue(line, 'status');
    if (s) status = { text: s, line: i + 1 };
  }
  return { body: close + 1, title, status };
}

/** One ADR file as a record. `file` is repository-relative; the text is data and is never run. */
export function parseAdr(content: string, file: string, mention?: string): AdrRecord {
  const text = content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
  const lines = structuralMarkdownLines(text);
  const withoutExt = file.slice(0, file.length - '.md'.length);
  const record: AdrRecord = { id: `adr:${withoutExt}`, file, shape: 'other', title: withoutExt.slice(withoutExt.lastIndexOf('/') + 1), titleLine: 1 };

  if (mention) {
    // The whole text, fenced code included: a symbol is most often named inside a code block.
    const at = text.split('\n').findIndex(line => hasWholeToken(line, mention));
    if (at !== -1) record.mentionLine = at + 1;
  }

  const front = readFrontMatter(lines);
  // One pass: the title (first level-1 heading), the level-2 sections, a `Status:` line before them.
  let headingTitle: Located | undefined;
  let section: string | null = null;
  let sawSection = false;
  let inlineStatus: Located | undefined;
  let sectionStatus: Located | undefined;
  let nygardDecision: FirstParagraph | undefined;
  let madrOutcome: FirstParagraph | undefined;
  for (let i = front.body; i < lines.length; i++) {
    const line = lines[i];
    const heading = atxHeading(line);
    if (heading) {
      nygardDecision?.end();
      madrOutcome?.end();
      if (heading.level === 1 && !headingTitle && heading.text) headingTitle = { text: heading.text, line: i + 1 };
      if (heading.level === 2) {
        sawSection = true;
        section = lower(heading.text);
        if (section.endsWith(':')) section = section.slice(0, -1).trim();
        if (section === 'decision') nygardDecision ??= new FirstParagraph();
        if (section === 'decision outcome') madrOutcome ??= new FirstParagraph();
      } else if (heading.level === 1) {
        section = null;
      }
      continue;
    }
    if (line.trim() === '') { nygardDecision?.end(); madrOutcome?.end(); continue; }
    if (!sawSection && !inlineStatus) {
      const value = keyValue(line, 'status');
      if (value) inlineStatus = { text: value, line: i + 1 };
    }
    if (section === 'status' && !sectionStatus) sectionStatus = { text: line, line: i + 1 };
    if (section === 'decision') nygardDecision?.add(line, i + 1);
    if (section === 'decision outcome') madrOutcome?.add(line, i + 1);
  }

  const title = headingTitle ?? front.title;
  if (title) { record.title = title.text; record.titleLine = title.line; }
  record.title = cut(record.title, ADR_LIMITS.titleChars);
  record.shape = madrOutcome ? 'madr' : nygardDecision ? 'nygard' : 'other';
  if (record.shape === 'other') return record;

  const status = sectionStatus ?? front.status ?? inlineStatus;
  if (status) { record.status = cut(status.text, ADR_LIMITS.statusChars); record.statusLine = status.line; }
  const decision = (madrOutcome ?? nygardDecision)?.located;
  if (decision) { record.decision = decision.text; record.decisionLine = decision.line; }
  return record;
}

/** The interface items of one record: the title, and the decision text when the ADR has one. */
export function adrSpecItems(record: AdrRecord): SpecItem[] {
  const items: SpecItem[] = [{ id: record.id, text: record.title, file: record.file, line: record.titleLine, kind: 'decision' }];
  if (record.decision !== undefined && record.decisionLine !== undefined) {
    items.push({ id: `${record.id}/decision`, text: record.decision, file: record.file, line: record.decisionLine, kind: 'decision' });
  }
  return items;
}

export const adrSource: SpecSource = {
  id: 'adr',
  async detect(root, config) {
    return (await readAdrFolders(root, config)).folders;
  },
  async list(root, config) {
    return (await readAdrFolders(root, config)).records.flatMap(adrSpecItems);
  },
};
