/**
 * The source files git tracks that the index does not hold, and the sentence a not-found answer
 * says about them (change: index-committed-build-sources).
 *
 * The walk already knew this. It counted its skips by reason and kept no paths, so when a tool was
 * asked about a symbol declared only in such a file the answer was "No function matching
 * \"httpGet\" found in call graph" — which an agent reads as "there is no such function", and acts
 * on. The file existed, git tracked it, and OpenLore had decided not to open it.
 *
 * So the walk keeps the paths, this module persists them beside the call graph, and every answer
 * that can report a symbol as not found reads them back and names the file, the reason, and the
 * setting that would include it. Nothing here is a guess: a path is listed only because the walk
 * skipped it, and a file is only named for a symbol when its text holds that name as a whole
 * identifier.
 */
import { join } from 'node:path';
import {
  ARTIFACT_SKIPPED_SOURCE,
  OPENLORE_ANALYSIS_SUBDIR,
  OPENLORE_DIR,
} from '../../constants.js';
import { readArtifactBounded } from '../../utils/bounded-artifact-read.js';
import { readFileConfined } from '../../utils/path-confinement.js';
import { INCLUDE_SETTING } from '../../utils/skip-directories.js';

/** The artifact's shape. Stamped, so a stale shape is read as "not recorded", never as current. */
export const SKIPPED_SOURCE_SCHEMA_VERSION = 1;

/** One tracked source file the walk did not index. */
export interface SkippedSourceFile {
  /** Repository-relative, POSIX-separated. */
  path: string;
  /** `directory:<name>`, `gitignore`, `pattern`, `file-policy` or `binary`. */
  reason: string;
}

export interface SkippedSourceReport {
  version: number;
  files: SkippedSourceFile[];
  /** How many more the walk dropped at its cap. Absent means none. */
  omitted?: number;
  /**
   * Present when the walk could not read git's file list, so it could not tell committed source
   * under `build/`, `android/` and the other ambiguous folder names from build output. The list is
   * then not evidence of anything, and an answer must say so rather than imply the index is whole.
   */
  trackedListingUnavailable?: string;
}

/** The walk summary fields this module reads. */
interface WalkSkipSummary {
  skippedTrackedSource?: { files: { path: string; reason: string }[]; omitted?: number };
  trackedListingUnavailable?: string;
}

/**
 * The report for one walk, or undefined when there is nothing to disclose: no tracked source was
 * skipped AND git's list was readable. Undefined deletes the artifact, so a repository that stops
 * hiding a folder stops telling agents it is hidden.
 */
export function buildSkippedSourceReport(summary: WalkSkipSummary): SkippedSourceReport | undefined {
  const files = summary.skippedTrackedSource?.files ?? [];
  const omitted = summary.skippedTrackedSource?.omitted ?? 0;
  if (files.length === 0 && summary.trackedListingUnavailable === undefined) return undefined;
  return {
    version: SKIPPED_SOURCE_SCHEMA_VERSION,
    files,
    ...(omitted > 0 ? { omitted } : {}),
    ...(summary.trackedListingUnavailable !== undefined
      ? { trackedListingUnavailable: summary.trackedListingUnavailable }
      : {}),
  };
}

/** A path and a reason are about 80 bytes; the walk's cap is 10,000 of them. */
const SKIPPED_SOURCE_MAX_BYTES = 4 * 1024 * 1024;
const REPORT_TTL_MS = 5_000;
const reportMemo = new Map<string, { at: number; value: SkippedSourceReport | null }>();

/**
 * Read the artifact, or null when there is none.
 *
 * Fail-soft in every branch, like every other `.openlore` disclosure reader: a missing, truncated,
 * hand-edited or hostile file degrades to "not recorded", never to a thrown handler, because this
 * annotates a conclusion and must never be able to take one down. The read is bounded and refuses
 * to follow a symlink or block on a FIFO.
 */
export async function loadSkippedSourceReport(
  absDir: string,
  now: number = Date.now(),
): Promise<SkippedSourceReport | null> {
  const hit = reportMemo.get(absDir);
  if (hit && now - hit.at < REPORT_TTL_MS) return hit.value;
  const value = await readSkippedSourceReport(absDir);
  reportMemo.set(absDir, { at: now, value });
  return value;
}

async function readSkippedSourceReport(absDir: string): Promise<SkippedSourceReport | null> {
  const path = join(absDir, OPENLORE_DIR, OPENLORE_ANALYSIS_SUBDIR, ARTIFACT_SKIPPED_SOURCE);
  try {
    const read = await readArtifactBounded(path, SKIPPED_SOURCE_MAX_BYTES);
    if (!read) return null;
    const parsed = JSON.parse(read.text) as Partial<SkippedSourceReport>;
    if (!parsed || typeof parsed !== 'object') return null;
    // The version is stamped on write, so it is CHECKED on read: otherwise the stamp exists in
    // name only and an older shape is served as current.
    if (parsed.version !== SKIPPED_SOURCE_SCHEMA_VERSION) return null;
    const files = Array.isArray(parsed.files) ? parsed.files.filter(isSkippedFile) : [];
    const omitted = typeof parsed.omitted === 'number' && Number.isInteger(parsed.omitted) && parsed.omitted > 0
      ? parsed.omitted
      : undefined;
    const unavailable = typeof parsed.trackedListingUnavailable === 'string'
      ? parsed.trackedListingUnavailable.slice(0, 300)
      : undefined;
    if (files.length === 0 && unavailable === undefined) return null;
    return {
      version: SKIPPED_SOURCE_SCHEMA_VERSION,
      files,
      ...(omitted !== undefined ? { omitted } : {}),
      ...(unavailable !== undefined ? { trackedListingUnavailable: unavailable } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * A usable record, or dropped. The path must be repository-relative and POSIX-separated and must
 * not climb: it is handed to a confined read, and a `..` or absolute path has no business here
 * whoever wrote the artifact.
 */
function isSkippedFile(value: unknown): value is SkippedSourceFile {
  if (!value || typeof value !== 'object') return false;
  const record = value as Partial<SkippedSourceFile>;
  if (typeof record.path !== 'string' || typeof record.reason !== 'string') return false;
  if (record.path.length === 0 || record.path.length > 1024) return false;
  if (record.path.startsWith('/') || /^[A-Za-z]:/.test(record.path)) return false;
  if (record.path.split('/').some(segment => segment === '..')) return false;
  return record.reason.length > 0 && record.reason.length <= 64;
}

/**
 * The phrase for a skip reason, and the setting that lifts it. `undefined` for a reason no setting
 * can lift — a file the parser cannot read is not included by configuring anything, and offering a
 * setting that would not work is worse than offering none.
 */
export function describeSkipReason(reason: string): { why: string; setting?: string } {
  if (reason === 'binary') {
    return { why: 'it was skipped as binary: its first bytes contain a NUL, so it is not parsed as source' };
  }
  if (reason === 'gitignore') {
    return { why: 'an ignore file (`.gitignore` or `.openlore-ignore`) excludes it', setting: INCLUDE_SETTING };
  }
  if (reason === 'pattern') {
    return { why: 'a configured exclusion (`excludePatterns`) excludes it', setting: INCLUDE_SETTING };
  }
  if (reason === 'file-policy') {
    return { why: 'a `filePolicies` rule excludes it', setting: INCLUDE_SETTING };
  }
  if (reason.startsWith('directory:')) {
    return { why: `it is under \`${reason.slice('directory:'.length)}/\`, a folder the walk skips by name`, setting: INCLUDE_SETTING };
  }
  return { why: `the walk skipped it (${reason})`, setting: INCLUDE_SETTING };
}

// ── the sentence a not-found answer says ────────────────────────────────────────

/** At most this many skipped files are opened for one lookup. */
const LOOKUP_MAX_FILES = 300;
/** At most this many bytes are read from one file. */
const LOOKUP_MAX_FILE_BYTES = 512 * 1024;
/** The whole lookup gives up after this long; a not-found answer must stay quick. */
const LOOKUP_TIME_LIMIT_MS = 1_500;
/** Files named in the sentence; the rest are a count. */
const LOOKUP_FILES_SHOWN = 3;

/** Identifier characters, so a name is only matched whole. */
const IDENTIFIER = /[\w$]/;

/** Does `text` hold `name` as a whole identifier? Returns the 1-based line, or 0. */
function lineOfName(text: string, pattern: RegExp): number {
  pattern.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    const start = match.index;
    const end = start + match[0].length;
    const before = start > 0 ? text[start - 1] : '';
    const after = end < text.length ? text[end] : '';
    if (IDENTIFIER.test(before) || IDENTIFIER.test(after)) continue;
    // One newline count per hit, only for a hit that survived the boundary check.
    let line = 1;
    for (let i = 0; i < start; i++) if (text.charCodeAt(i) === 10) line++;
    return line;
  }
  return 0;
}

/**
 * The sentence to append to a "not found" answer for `names`, or undefined when there is nothing
 * true to say.
 *
 * It names a file only when that file's text holds one of the names as a whole identifier, so the
 * note is evidence, not a reminder that exclusions exist. When git's file list was unavailable the
 * note says that instead: the walk could not tell committed source under the ambiguous folder
 * names from build output, and an answer that stays silent about it implies an index that is whole.
 */
export async function skippedSourceNote(
  absDir: string,
  names: readonly string[],
  now: number = Date.now(),
): Promise<string | undefined> {
  const report = await loadSkippedSourceReport(absDir, now);
  if (!report) return undefined;
  const wanted = [...new Set(names.map(n => n.trim()).filter(n => n.length > 0 && /^[\w$]+$/.test(n)))];
  const hits: { file: SkippedSourceFile; line: number }[] = [];
  if (wanted.length > 0 && report.files.length > 0) {
    const pattern = new RegExp(wanted.map(escapeIdentifier).sort((a, b) => b.length - a.length).join('|'), 'g');
    // From the real clock, not `now`: `now` is the cache key the caller may inject, and a test or
    // a caller that passes a fixed one would otherwise set a deadline already in the past and read
    // no file at all.
    const deadline = Date.now() + LOOKUP_TIME_LIMIT_MS;
    for (const file of report.files.slice(0, LOOKUP_MAX_FILES)) {
      if (Date.now() > deadline) break;
      let text: string;
      try {
        // `rejectSymlinkPath` is deliberately left off: it rejects a symlink ANYWHERE above the
        // file, so a repository under `/var/...` on macOS, or under a symlinked home, would never
        // read a file. Confinement here is the canonical-path check, `O_NOFOLLOW` and the identity
        // re-check inside `readFileConfined`, which a symlinked ancestor does not weaken.
        text = await readFileConfined(absDir, file.path, LOOKUP_MAX_FILE_BYTES);
      } catch {
        continue; // deleted, unreadable, or outside the repository: it proves nothing
      }
      const line = lineOfName(text, pattern);
      if (line > 0) hits.push({ file, line });
    }
  }
  if (hits.length === 0) {
    return report.trackedListingUnavailable !== undefined
      ? `OpenLore could not read git's file list (${report.trackedListingUnavailable}), so source committed under \`build/\`, \`out/\`, \`android/\` and the other folders the walk skips by name is not in the index and cannot be named here.`
      : undefined;
  }
  const shown = hits.slice(0, LOOKUP_FILES_SHOWN);
  const settings = new Set<string>();
  const parts = shown.map(({ file, line }) => {
    const { why, setting } = describeSkipReason(file.reason);
    if (setting) settings.add(setting);
    return `\`${file.path}:${line}\` (${why})`;
  });
  const more = hits.length - shown.length;
  const tail = settings.size > 0
    ? ` Add ${settings.size === 1 ? 'it' : 'them'} to the index with \`${[...settings].join('`, `')}\`.`
    : '';
  return `The name is in ${hits.length === 1 ? 'a source file' : `${hits.length} source files`} git tracks that the index does not hold: `
    + `${parts.join(', ')}${more > 0 ? `, and ${more} more` : ''}.${tail}`;
}

/** Escape a name for the identifier pattern. Names are already `[\w$]+`, so this is belt and braces. */
function escapeIdentifier(name: string): string {
  return name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * A "not found" message with the skipped-source note appended, when there is one.
 *
 * Every tool that can report a symbol as not found calls this instead of returning the bare
 * message, so none of them can say "no such symbol" about a file OpenLore chose not to open.
 */
export async function notFoundMessage(
  absDir: string,
  names: readonly string[],
  message: string,
): Promise<string> {
  const note = await skippedSourceNote(absDir, names);
  return note ? `${message} ${note}` : message;
}
