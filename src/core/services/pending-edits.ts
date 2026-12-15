/**
 * The exact content an edit would write, before it is written (change:
 * serve-every-client-from-one-core, tasks 2.1 and 4.1).
 *
 * Two clients, one answer: Claude Code's Write, Edit and MultiEdit inputs ({@link applyPendingEdit})
 * and a Codex `apply_patch` ({@link parseApplyPatch}, {@link applyPatch}) both become a list of
 * {@link PendingFile}. A check grades that list; it never sees which client made it.
 *
 * The rule for both: the content is exact, or it is not assessed. A patch is one unit: when any
 * part of it cannot be applied exactly, the whole patch is not assessed.
 *
 * `apply_patch` is read by the strict subset below. How Codex matches a hunk that is not an exact,
 * unique match (trailing whitespace, a repeated block, an `@@` anchor line, an insertion with no old
 * line, a file with no final newline or with CRLF line ends) is not recorded from a real Codex run
 * (task 1.2), so each of those is not assessed. The subset rests on three statements only: the hunks
 * of a file apply in order, each replaces its context and removed lines as one block, and a block
 * that occurs exactly once in the file is matched there.
 *
 * Patch text and file content are untrusted: sizes are bounded, the parser is one pass with no
 * regular expression, a hunk is placed in linear time, and no path is read here (the caller confines each path to the repository).
 *
 * This module imports no check module (the hook loads it on every edit).
 */

/** A Claude Code edit tool's pending change: Write's content, or Edit/MultiEdit's replacements. */
export interface PendingEdit { content?: string; edits?: Array<{ oldString: string; newString: string; replaceAll: boolean }> }

/** One file of a pending change: its text now and after (null: the file does not exist). */
export interface PendingFile { file: string; current: string | null; next: string | null }

/** The pending content is not known exactly; `notAssessed` says why. */
export interface NotAssessed { notAssessed: string }

export function isNotAssessed(v: unknown): v is NotAssessed {
  return !!v && typeof v === 'object' && typeof (v as NotAssessed).notAssessed === 'string';
}

/**
 * The text a pending edit would produce from `current` (null: the file does not exist), or undefined
 * when it cannot be told exactly — an old string that is absent or (without replace-all) not unique,
 * as the edit tool itself would refuse it.
 */
export function applyPendingEdit(current: string | null, edit: PendingEdit): string | undefined {
  if (edit.content !== undefined) return edit.content;
  if (!edit.edits) return undefined;
  // An Edit with an empty old string creates the file (or fills an empty one).
  if (edit.edits.length === 1 && !edit.edits[0].oldString && (current === null || current === '')) return edit.edits[0].newString;
  if (current === null) return undefined;
  const apply = (start: string): string | undefined => {
    let text = start;
    for (const e of edit.edits!) {
      if (!e.oldString) return undefined;
      // Occurrences as the tool counts them (non-overlapping).
      const parts = text.split(e.oldString);
      if (parts.length < 2 || (!e.replaceAll && parts.length > 2)) return undefined;
      text = parts.join(e.newString);
    }
    return text;
  };
  // The edit tool matches a CRLF file's text with LF line ends.
  return apply(current) ?? (current.includes('\r\n') ? apply(current.replace(/\r\n/g, '\n')) : undefined);
}

/** Patch text read for pending content, in characters. A larger patch is not assessed. */
export const MAX_PATCH_CHARS = 512 * 1024;
/** Files of one patch whose pending content is computed. A larger patch is not assessed. */
export const MAX_PENDING_PATCH_FILES = 20;
/** Hunks of one patch. A patch with more is not assessed. */
export const MAX_PATCH_HUNKS = 128;
/** Characters of one patch path. */
const MAX_PATH_CHARS = 1024;
/** Time the hunks of one patch may take to place, in milliseconds. */
const APPLY_BUDGET_MS = 400;

/** One hunk: the block it replaces (context and removed lines) and the block it writes. */
export interface PatchHunk { old: string[]; next: string[]; endOfFile: boolean }

export type PatchOp =
  | { kind: 'add'; path: string; lines: string[] }
  | { kind: 'delete'; path: string }
  | { kind: 'update'; path: string; moveTo?: string; hunks: PatchHunk[] };

const BEGIN = '*** Begin Patch';
const END = '*** End Patch';
const ADD = '*** Add File: ';
const DELETE = '*** Delete File: ';
const UPDATE = '*** Update File: ';
const MOVE = '*** Move to: ';
const EOF_MARK = '*** End of File';
const BAD_PATH = 'a patch path is absolute, leaves its directory, or is named twice';

const no = (notAssessed: string): NotAssessed => ({ notAssessed });

/**
 * A patch path as written, when it is one this module reads: relative, with no `..` segment, no
 * control character, and no leading or trailing space. Anything else is not assessed.
 */
function patchPath(raw: string): string | undefined {
  if (!raw || raw.length > MAX_PATH_CHARS || raw !== raw.trim()) return undefined;
  for (let i = 0; i < raw.length; i++) if (raw.charCodeAt(i) < 0x20 || raw.charCodeAt(i) === 0x7f) return undefined;
  // Absolute in any spelling: `/x`, `\x`, `C:x`, `~/x`.
  if (raw[0] === '/' || raw[0] === '\\' || raw[0] === '~' || raw[1] === ':') return undefined;
  for (const seg of raw.split(/[\\/]/)) if (seg === '..') return undefined;
  return raw;
}

/**
 * Read an `apply_patch` text into its file operations. Only the strict form is read: `*** Begin
 * Patch` first, `*** End Patch` last, LF line ends, and every hunk opened by a bare `@@`.
 */
export function parseApplyPatch(text: string): { ops: PatchOp[] } | NotAssessed {
  if (text.length > MAX_PATCH_CHARS) return no('the patch is larger than the size this check reads');
  if (text.includes('\r')) return no('the patch has carriage returns, and how they are applied is not recorded');
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  if (lines.length < 2 || lines[0] !== BEGIN || lines[lines.length - 1] !== END) return no('the patch is not in the `*** Begin Patch` … `*** End Patch` form');
  const end = lines.length - 1;
  const ops: PatchOp[] = [];
  const seen = new Set<string>();
  let hunks = 0;
  const claim = (raw: string): string | undefined => {
    const p = patchPath(raw);
    if (p === undefined || seen.has(p)) return undefined;
    seen.add(p);
    return p;
  };
  let i = 1;
  while (i < end) {
    const line = lines[i];
    if (ops.length >= MAX_PENDING_PATCH_FILES) return no(`the patch changes more than ${MAX_PENDING_PATCH_FILES} files`);
    if (line.startsWith(ADD)) {
      const path = claim(line.slice(ADD.length));
      if (!path) return no(BAD_PATH);
      const body: string[] = [];
      for (i++; i < end && lines[i].startsWith('+'); i++) body.push(lines[i].slice(1));
      if (!body.length) return no('an added file has no content line');
      ops.push({ kind: 'add', path, lines: body });
    } else if (line.startsWith(DELETE)) {
      const path = claim(line.slice(DELETE.length));
      if (!path) return no(BAD_PATH);
      ops.push({ kind: 'delete', path });
      i++;
    } else if (line.startsWith(UPDATE)) {
      const path = claim(line.slice(UPDATE.length));
      if (!path) return no(BAD_PATH);
      i++;
      let moveTo: string | undefined;
      if (i < end && lines[i].startsWith(MOVE)) {
        moveTo = claim(lines[i].slice(MOVE.length));
        if (!moveTo) return no(BAD_PATH);
        i++;
      }
      const fileHunks: PatchHunk[] = [];
      while (i < end && !lines[i].startsWith('*** ')) {
        if (lines[i] !== '@@') return no(lines[i].startsWith('@@') ? 'a hunk is placed by an `@@` anchor line, and how it is matched is not recorded' : 'a hunk does not start with `@@`');
        if (++hunks > MAX_PATCH_HUNKS) return no(`the patch has more than ${MAX_PATCH_HUNKS} hunks`);
        const hunk: PatchHunk = { old: [], next: [], endOfFile: false };
        const first = ++i;
        for (; i < end; i++) {
          const l = lines[i];
          const mark = l[0];
          if (mark === ' ') { hunk.old.push(l.slice(1)); hunk.next.push(l.slice(1)); }
          else if (mark === '-') hunk.old.push(l.slice(1));
          else if (mark === '+') hunk.next.push(l.slice(1));
          else break;
        }
        if (i === first) return no('a hunk has no line');
        if (i < end && lines[i] === EOF_MARK) { hunk.endOfFile = true; i++; }
        fileHunks.push(hunk);
      }
      if (!fileHunks.length) return no('an updated file has no hunk');
      ops.push({ kind: 'update', path, ...(moveTo ? { moveTo } : {}), hunks: fileHunks });
    } else {
      return no('the patch has a line this check does not read');
    }
  }
  if (!ops.length) return no('the patch changes no file');
  return { ops };
}

/**
 * Where `pattern` occurs in `text` (both as line ids): the first place, and whether there is a
 * second. Knuth-Morris-Pratt, so the time is linear in both lengths whatever the lines repeat; a
 * plain search is quadratic on a file of near-matches.
 */
function occurrences(text: Int32Array, pattern: readonly number[]): { first: number; repeated: boolean } {
  const m = pattern.length;
  const fail = new Int32Array(m);
  for (let i = 1, k = 0; i < m; i++) {
    while (k > 0 && pattern[i] !== pattern[k]) k = fail[k - 1];
    if (pattern[i] === pattern[k]) k++;
    fail[i] = k;
  }
  let first = -1;
  for (let i = 0, k = 0; i < text.length; i++) {
    while (k > 0 && text[i] !== pattern[k]) k = fail[k - 1];
    if (text[i] === pattern[k]) k++;
    if (k < m) continue;
    if (first >= 0) return { first, repeated: true };
    first = i - m + 1;
    k = fail[k - 1];
  }
  return { first, repeated: false };
}

/**
 * The text an update's hunks produce from `current`. Exact only: the file has LF line ends and a
 * final newline, and each hunk's old block occurs exactly once in it (whole lines, compared exactly),
 * after the hunk before it.
 */
export function applyHunks(current: string, hunks: readonly PatchHunk[], until = Date.now() + APPLY_BUDGET_MS): string | NotAssessed {
  if (current.includes('\r')) return no('the file has carriage returns, and how a patch matches them is not recorded');
  if (!current.endsWith('\n')) return no('the file has no final newline, and what a patch writes there is not recorded');
  const lines = current.split('\n');
  lines.pop();
  // Each distinct line gets a number, so a block is matched by comparing numbers, not text.
  const ids = new Map<string, number>();
  const text = new Int32Array(lines.length);
  // Where each line starts in `current`; one more entry for the end.
  const starts = new Int32Array(lines.length + 1);
  for (let i = 0, at = 0; i < lines.length; i++) {
    let id = ids.get(lines[i]);
    if (id === undefined) { id = ids.size; ids.set(lines[i], id); }
    text[i] = id;
    starts[i] = at;
    at += lines[i].length + 1;
    starts[i + 1] = at;
  }
  const out: string[] = [];
  let cursor = 0;
  for (const h of hunks) {
    if (Date.now() > until) return no('placing the hunks took longer than this check allows');
    if (!h.old.length) return no('a hunk adds lines with no line to place them by');
    // A line the file does not hold has no number: the block cannot match.
    const pattern = h.old.map(l => ids.get(l) ?? -1);
    const { first, repeated } = pattern.includes(-1) ? { first: -1, repeated: false } : occurrences(text, pattern);
    if (first < 0) return no('a hunk does not match the file exactly (stale, or matched only by a looser rule)');
    if (repeated) return no('a hunk matches the file in more than one place');
    if (first < cursor) return no('a hunk matches before the end of the hunk above it');
    if (h.endOfFile && first + pattern.length !== lines.length) return no('a hunk marked end-of-file does not match at the end of the file');
    out.push(current.slice(starts[cursor], starts[first]));
    for (const l of h.next) out.push(l, '\n');
    cursor = first + pattern.length;
  }
  out.push(current.slice(starts[cursor]));
  return out.join('');
}

/**
 * The pending content of every file a patch changes, or why it is not assessed. `resolve` gives a
 * patch path as a confined repository path (undefined: outside the repository); `read` gives a
 * file's text (null: it does not exist) and throws when it cannot be read exactly.
 */
export async function applyPatch(
  ops: readonly PatchOp[],
  resolve: (path: string) => string | undefined,
  read: (file: string) => Promise<string | null>,
): Promise<PendingFile[] | NotAssessed> {
  const out: PendingFile[] = [];
  const files = new Set<string>();
  const target = (path: string): string | undefined => {
    const file = resolve(path);
    // Two spellings of one file (a link, `a/./b`) are one file named twice.
    if (file === undefined || files.has(file)) return undefined;
    files.add(file);
    return file;
  };
  const outside = 'a patch path is outside the repository or names a file twice';
  const until = Date.now() + APPLY_BUDGET_MS;
  for (const op of ops) {
    const file = target(op.path);
    if (file === undefined) return no(outside);
    let current: string | null;
    try { current = await read(file); } catch { return no(`${file} could not be read exactly`); }
    if (op.kind === 'add') {
      if (current !== null) return no(`${file} exists, and what an added file does to it is not recorded`);
      out.push({ file, current: null, next: `${op.lines.join('\n')}\n` });
      continue;
    }
    if (current === null) return no(`${file} does not exist`);
    if (op.kind === 'delete') { out.push({ file, current, next: null }); continue; }
    const next = applyHunks(current, op.hunks, until);
    if (isNotAssessed(next)) return no(`${file}: ${next.notAssessed}`);
    if (op.moveTo === undefined) { out.push({ file, current, next }); continue; }
    const to = target(op.moveTo);
    if (to === undefined) return no(outside);
    let there: string | null;
    try { there = await read(to); } catch { return no(`${to} could not be read exactly`); }
    if (there !== null) return no(`${to} exists, and what a move does to it is not recorded`);
    out.push({ file, current, next: null }, { file: to, current: null, next });
  }
  return out;
}
