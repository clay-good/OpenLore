/**
 * Resolve a printed log line or error message to the code that emits it (change:
 * add-log-anchor-conclusions).
 *
 * A template matches a line when every constant part of the template appears in the line, in
 * order. Candidates are ranked by their total constant length (the more of the line the template
 * pins down, the stronger the match). A template whose constant text is shorter than
 * {@link MIN_TEMPLATE_CONSTANT_CHARS} is never matched: "failed" alone would match half of any log.
 *
 * Before a candidate is stated it is re-checked against the file on disk: every part is a verbatim
 * substring of the source (`log-template-extractor.ts`), so the parts must still appear, in order,
 * on the recorded lines. A file edited since `analyze` that no longer holds them is not stated.
 *
 * Local and deterministic: nothing is tailed, stored, or sent; the input is the text the caller
 * already holds (a failed command's output, a prompt).
 */

import { join } from 'node:path';
import { ARTIFACT_LOG_TEMPLATES, OPENLORE_ANALYSIS_REL_PATH } from '../../constants.js';
import { readArtifactBounded } from '../../utils/bounded-artifact-read.js';
import { sanitizeForTerminal } from '../../utils/misc.js';
import { LOG_TEMPLATE_SCHEMA_VERSION, contentHashOf, type LogTemplateRecord, type LogTemplateReport } from '../analyzer/log-template-extractor.js';

/** The fewest constant characters (whitespace excluded) a template needs to be matched at all. */
export const MIN_TEMPLATE_CONSTANT_CHARS = 12;
/** Lines of input read: the last ones, where a failure is printed. */
export const MAX_INPUT_LINES = 200;
/** Characters of one input line read; the rest of the line is not matched. */
export const MAX_LINE_CHARS = 2000;
/** The most tied origins stated for one line; with more, nothing is stated. */
export const MAX_TIED_ORIGINS = 3;

/** One template as matched, with where it lives. */
export interface LogOriginCandidate extends LogTemplateRecord {
  file: string;
  /** The hash of the file text the record was extracted from. */
  contentHash: string;
  /** Total constant characters, whitespace excluded: the rank. */
  score: number;
}

/** How one input line resolved. */
export interface LineResolution {
  /** The input line as matched (bounded, control sequences removed). */
  text: string;
  /** Every matching template, strongest first (ties in file/line order). */
  candidates: LogOriginCandidate[];
  /** The strongest candidates: one origin, or a tie. */
  best: LogOriginCandidate[];
}

/** The template index as loaded. */
export type LogTemplateIndex =
  | { status: 'ok'; templates: LogOriginCandidate[]; unmatchable: number; underFloor: number; truncatedFiles: string[]; filesScanned: Record<string, number>; languages: string[] }
  | { status: 'absent' }
  | { status: 'unreadable'; reason: string };

/** Constant characters of a template, whitespace excluded. */
function constantLength(parts: readonly string[]): number {
  let n = 0;
  for (const p of parts) n += p.replace(/\s+/g, '').length;
  return n;
}

/** Whether every part appears in `text`, in order (earliest-first containment is exact for this). */
export function containsInOrder(text: string, parts: readonly string[]): boolean {
  let pos = 0;
  for (const p of parts) {
    const i = text.indexOf(p, pos);
    if (i < 0) return false;
    pos = i + p.length;
  }
  return true;
}

/**
 * A line that is source text, not output: a template's own source holds every part in order too
 * (a code frame, a grep hit, a `cat`), and it is not a printed message.
 */
const SOURCE_LINE_RE = new RegExp([
  '\\$\\{',
  '\\bthrow\\s+(?:new\\s+)?[A-Za-z_$][\\w$.]*\\(',
  '\\braise\\s+[A-Za-z_][\\w.]*\\(',
  // A logger call as written, on a console, logger, or log receiver (`this._logger`, `auditLogger`, `self._log`).
  '(?:^|[^A-Za-z0-9_$])[_$]*(?:console|logger|logging|log|winston|pino|bunyan|consola|signale|loglevel|[A-Za-z0-9]*Logger)\\s*\\.\\s*[a-z]+\\(',
].join('|'));

/** The lines of `text` that are matched: the last {@link MAX_INPUT_LINES}, bounded, once each. */
export function inputLines(text: string): string[] {
  const all = text.split(/\r?\n|\r/);
  const tail = all.slice(Math.max(0, all.length - MAX_INPUT_LINES));
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of tail) {
    // Terminal escape sequences (colored test output) and control characters are not printed text.
    // Trailing whitespace only: a part may begin with the indentation the message itself prints.
    const line = sanitizeForTerminal(raw.slice(0, MAX_LINE_CHARS * 2)).slice(0, MAX_LINE_CHARS).trimEnd();
    if (!line.trim() || seen.has(line) || SOURCE_LINE_RE.test(line)) continue;
    seen.add(line);
    out.push(line);
  }
  return out;
}

function byRank(a: LogOriginCandidate, b: LogOriginCandidate): number {
  return b.score - a.score || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0) || a.line - b.line;
}

const WORD_RE = /[A-Za-z0-9_]+/g;

/**
 * The whole words inside a template's parts that are safe index keys: each has a non-word
 * character (or another character of the part) on both sides INSIDE its part, so it is a whole word
 * of any line that contains the part, and a line that lacks it as a word cannot match. A word at a
 * part's edge may be glued to an interpolated value at run time, so it is never a key.
 */
export function templateKeys(parts: readonly string[]): string[] {
  const out = new Set<string>();
  for (const p of parts) {
    WORD_RE.lastIndex = 0;
    for (let m = WORD_RE.exec(p); m; m = WORD_RE.exec(p)) {
      if (m.index === 0 || m.index + m[0].length === p.length) continue;
      out.add(m[0]);
    }
  }
  return [...out];
}

interface TemplateLookup { byWord: Map<string, LogOriginCandidate[]>; unkeyed: LogOriginCandidate[] }
const lookups = new WeakMap<readonly LogOriginCandidate[], TemplateLookup>();

/**
 * Index each template under its RAREST key (fewest templates share it), so a line checks only the
 * templates that share a whole word with it; a template with no key is checked against every line.
 */
function lookupFor(templates: readonly LogOriginCandidate[]): TemplateLookup {
  let l = lookups.get(templates);
  if (l) return l;
  const keys = templates.map(t => templateKeys(t.parts));
  const freq = new Map<string, number>();
  for (const ks of keys) for (const k of ks) freq.set(k, (freq.get(k) ?? 0) + 1);
  l = { byWord: new Map(), unkeyed: [] };
  templates.forEach((t, i) => {
    let key: string | undefined;
    for (const k of keys[i]) if (key === undefined || freq.get(k)! < freq.get(key)! || (freq.get(k) === freq.get(key) && k < key)) key = k;
    if (key === undefined) { l!.unkeyed.push(t); return; }
    const list = l!.byWord.get(key);
    if (list) list.push(t); else l!.byWord.set(key, [t]);
  });
  lookups.set(templates, l);
  return l;
}

/** Every template that matches `line`, strongest first, and the strongest group. */
export function matchLine(line: string, templates: readonly LogOriginCandidate[]): LineResolution {
  const { byWord, unkeyed } = lookupFor(templates);
  const pool = new Set<LogOriginCandidate>(unkeyed);
  for (const w of new Set(line.match(WORD_RE) ?? [])) for (const t of byWord.get(w) ?? []) pool.add(t);
  const candidates: LogOriginCandidate[] = [];
  for (const t of pool) {
    // The longest part first: most templates fail on it, and it is one `includes`.
    if (!line.includes(t.parts[longestIndex(t.parts)])) continue;
    if (containsInOrder(line, t.parts)) candidates.push(t);
  }
  candidates.sort(byRank);
  const top = candidates[0]?.score;
  return { text: line, candidates, best: candidates.filter(c => c.score === top) };
}

function longestIndex(parts: readonly string[]): number {
  let best = 0;
  for (let i = 1; i < parts.length; i++) if (parts[i].length > parts[best].length) best = i;
  return best;
}

/** Match every line of `text`; only lines with at least one candidate are returned. */
export function resolveLogLines(text: string, templates: readonly LogOriginCandidate[]): LineResolution[] {
  if (!templates.length) return [];
  const out: LineResolution[] = [];
  for (const line of inputLines(text)) {
    const r = matchLine(line, templates);
    if (r.candidates.length) out.push(r);
  }
  return out;
}

/** Flatten a report into matchable templates; under-floor templates are counted, not kept. */
export function indexReport(report: LogTemplateReport): Extract<LogTemplateIndex, { status: 'ok' }> {
  const templates: LogOriginCandidate[] = [];
  let unmatchable = 0;
  let underFloor = 0;
  const truncatedFiles: string[] = [];
  for (const f of report.files) {
    unmatchable += f.unmatchable;
    if (f.truncated) truncatedFiles.push(f.file);
    for (const r of f.records) {
      const score = constantLength(r.parts);
      if (score < MIN_TEMPLATE_CONSTANT_CHARS) { underFloor++; continue; }
      templates.push({ ...r, file: f.file, contentHash: f.contentHash, score });
    }
  }
  return { status: 'ok', templates, unmatchable, underFloor, truncatedFiles, filesScanned: report.filesScanned, languages: report.languages };
}

function isReport(v: unknown): v is LogTemplateReport {
  const r = v as LogTemplateReport;
  return !!r && typeof r === 'object' && r.version === LOG_TEMPLATE_SCHEMA_VERSION && Array.isArray(r.files)
    && Array.isArray(r.languages) && !!r.filesScanned && typeof r.filesScanned === 'object'
    && r.files.every(f => f && typeof f.file === 'string' && typeof f.contentHash === 'string' && Array.isArray(f.records) && typeof f.unmatchable === 'number'
      && f.records.every(x => x && Array.isArray(x.parts) && x.parts.length > 0 && x.parts.every(p => typeof p === 'string' && p.length > 0)
        && Number.isInteger(x.line) && Number.isInteger(x.endLine) && x.endLine >= x.line && x.line >= 1
        && (x.kind === 'log' || x.kind === 'throw') && typeof x.via === 'string'
        && (x.symbol === undefined || typeof x.symbol === 'string')));
}

/** Load the template index `openlore analyze` wrote under `root`. Never throws. */
export async function loadLogTemplateIndex(root: string): Promise<LogTemplateIndex> {
  const path = join(root, OPENLORE_ANALYSIS_REL_PATH, ARTIFACT_LOG_TEMPLATES);
  let read;
  try {
    read = await readArtifactBounded(path);
  } catch (error) {
    return { status: 'unreadable', reason: error instanceof Error ? error.message : String(error) };
  }
  if (!read) {
    const { existsSync } = await import('node:fs');
    return existsSync(path) ? { status: 'unreadable', reason: `${ARTIFACT_LOG_TEMPLATES} could not be read` } : { status: 'absent' };
  }
  try {
    const parsed = JSON.parse(read.text) as unknown;
    if (!isReport(parsed)) return { status: 'unreadable', reason: `${ARTIFACT_LOG_TEMPLATES} is not in the shape this OpenLore writes` };
    return indexReport(parsed);
  } catch {
    return { status: 'unreadable', reason: `${ARTIFACT_LOG_TEMPLATES} is not valid JSON` };
  }
}

/** Largest source file read to re-check a candidate. */
const MAX_SOURCE_BYTES = 2 * 1024 * 1024;

/**
 * Whether the file on disk is the text the candidate was extracted from (same hash), and its parts
 * appear, in order, on the recorded lines. Then the lines, the enclosing symbol, and the callee are
 * exactly as recorded. False for a file that changed since it was indexed, is gone, or cannot be read
 * inside `root`.
 */
export async function confirmOnDisk(root: string, c: Pick<LogOriginCandidate, 'file' | 'line' | 'endLine' | 'parts' | 'contentHash'>): Promise<boolean> {
  try {
    const { readFileConfined } = await import('../../utils/path-confinement.js');
    const { realpath } = await import('node:fs/promises');
    // A link inside the repository is refused; one above it (macOS `/var` → `/private/var`) is not.
    const text = await readFileConfined(await realpath(root), c.file, MAX_SOURCE_BYTES, true);
    if (!c.contentHash || contentHashOf(text) !== c.contentHash) return false;
    const lines = text.split(/\r?\n/);
    if (c.endLine > lines.length) return false;
    return containsInOrder(lines.slice(c.line - 1, c.endLine).join('\n'), c.parts);
  } catch {
    return false;
  }
}

/** A candidate as one line of text: `file:line in symbol (via)`. */
export function describeOrigin(c: LogOriginCandidate): string {
  // One line, whatever the index holds: a newline in a name must not start a line of its own.
  const one = (t: string) => {
    const flat = sanitizeForTerminal(t.replace(/\s+/g, ' ')).trim();
    return flat.length > 120 ? `${flat.slice(0, 119)}…` : flat;
  };
  return `${one(c.file)}:${c.line}${c.symbol ? ` in ${one(c.symbol)}` : ''} (${one(c.via)})`;
}

/** The matched constant parts, quoted, bounded. */
export function describeParts(parts: readonly string[], maxChars = 160): string {
  const quoted = parts.map(p => JSON.stringify(p));
  let out = '';
  for (const q of quoted) {
    if (out && out.length + q.length + 2 > maxChars) return `${out}, …`;
    out = out ? `${out}, ${q}` : q;
  }
  return out;
}

/** A resolved origin set for one line, re-checked on disk. */
export interface StatedOrigin {
  text: string;
  /** One origin, or up to {@link MAX_TIED_ORIGINS} tied ones; every one confirmed on disk. */
  origins: LogOriginCandidate[];
  /** Matching templates weaker than the stated ones. */
  weaker: number;
}

/**
 * The origins to state for `text`: per line, the strongest group when it has at most
 * {@link MAX_TIED_ORIGINS} members and every member still holds on disk; a line with a larger tie,
 * or one whose strongest candidate no longer holds, states nothing. At most `maxLines` lines.
 */
export async function statedOrigins(root: string, text: string, templates: readonly LogOriginCandidate[], maxLines = 3): Promise<StatedOrigin[]> {
  const out: StatedOrigin[] = [];
  const stated = new Set<string>();
  for (const r of resolveLogLines(text, templates)) {
    if (out.length >= maxLines) break;
    if (r.best.length > MAX_TIED_ORIGINS) continue;
    const key = r.best.map(c => `${c.file}:${c.line}`).join('|');
    if (stated.has(key)) continue; // two printed lines of one template: stated once
    const held = await Promise.all(r.best.map(c => confirmOnDisk(root, c)));
    if (held.some(h => !h)) continue;
    stated.add(key);
    out.push({ text: r.text, origins: r.best, weaker: r.candidates.length - r.best.length });
  }
  return out;
}

/** One stated origin set as text, with its identity parts, for a hook moment. */
export interface OriginStatement {
  /** `file:line`, or several joined by `|` for a tie: the identity's subject. */
  subject: string;
  text: string;
  /** The files it names (evidence yield). */
  files: string[];
  proof: { path: string; discriminator: string };
}

/**
 * The origins of the log lines in `text`, as statements (shared by the after-tools and
 * prompt-submitted moments, so one origin has one identity in a session). Never throws; an absent
 * or unreadable index states nothing.
 */
export async function originStatements(root: string, text: string): Promise<OriginStatement[]> {
  try {
    const index = await loadLogTemplateIndex(root);
    if (index.status !== 'ok') return [];
    const { redactSecretString } = await import('./secret-redaction.js');
    return (await statedOrigins(root, text, index.templates)).map(s => {
      // Tied templates have the same constant length, not always the same parts: each names its own.
      const sameParts = s.origins.every(o => JSON.stringify(o.parts) === JSON.stringify(s.origins[0].parts));
      const parts = (o: LogOriginCandidate) => redactSecretString(describeParts(o.parts));
      const where = s.origins.map(o => sameParts ? describeOrigin(o) : `${describeOrigin(o)} with parts ${parts(o)}`).join('; ');
      // Redacted whole, then cut: a cut first could leave part of a credential that no longer
      // looks like one.
      const whole = redactSecretString(s.text.trim());
      const printed = whole.length > 100 ? `${whole.slice(0, 99)}…` : whole;
      const head = s.origins.length === 1
        ? `Printed line "${printed}" matches the message template at ${where}`
        : `Printed line "${printed}" matches ${s.origins.length} tied message templates: ${where}`;
      const weaker = s.weaker ? `; ${s.weaker} weaker template(s) also match` : '';
      return {
        subject: s.origins.map(o => `${o.file}:${o.line}`).join('|'),
        text: `${head}${sameParts ? `; constant parts matched: ${parts(s.origins[0])}` : ''}${weaker}.`,
        files: [...new Set(s.origins.map(o => o.file))],
        proof: { path: s.origins[0].file, discriminator: `line ${s.origins[0].line}` },
      };
    });
  } catch {
    return [];
  }
}
