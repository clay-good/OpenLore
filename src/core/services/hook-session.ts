/**
 * The per-session hook record and the moment list, shared by `openlore hook` and the
 * prompt-submitted moment (`openlore orient --inject`) (change: hook-reliability, task 3.1).
 *
 * Moved unchanged from `src/cli/commands/hook.ts`: the record of what each harness session has
 * already been told, and the commit it started from.
 */
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';
import { atomicWriteFile } from '../decisions/atomic-store.js';
import { DECISIONS_LEDGER_FILE, OPENLORE_DECISIONS_SUBDIR, OPENLORE_DIR } from '../../constants.js';
import { PROVEN_NEUTRAL_CHECK } from './mcp-handlers/check-coverage.js';
import { confinedMkdirSync, confinedOpenSync, confinedUnlinkSync } from '../../utils/path-confinement.js';

/** The moments `openlore hook <moment>` serves. */
export const HOOK_MOMENTS = ['after-read', 'before-edit', 'after-tools', 'before-stop', 'after-compact', 'before-subagent', 'subagent-start'] as const;
export type HookMoment = typeof HOOK_MOMENTS[number];

/** Every agent-loop moment: the prompt-submitted moment (`openlore orient --inject`) and the hook moments. */
export const LOOP_MOMENTS = ['prompt-submitted', ...HOOK_MOMENTS] as const;
export type LoopMoment = typeof LOOP_MOMENTS[number];

const MAX_DELIVERED = 2000;

export function deliveredDir(root: string): string {
  return join(root, OPENLORE_DIR, 'session-ledger', 'hook-delivered');
}

/** File names `deliveredPath` produces, and the atomic writer's temp files for them. */
const RECORD_NAME = /^(?:[0-9a-f]{24}\.json|\.[0-9a-f]{24}\.json\.tmp-\d+-\d+|\.[0-9a-f]{24}\.lock|\.[0-9a-f]{24}\.[0-9a-f]{16}\.claim|\.last-session\.json\.tmp-\d+-\d+|\.[0-9a-f]{24}\.catch-up\.(?:json|start)|\.\.[0-9a-f]{24}\.catch-up\.json\.tmp-\d+-\d+)$/;

/**
 * Where the newest session last wrote its record (change: add-session-catch-up-briefing): kept
 * beside the records and never pruned, so a session after a long gap still has a base.
 */
export const LAST_SESSION_FILE = 'last-session.json';

/**
 * True when `.openlore`, `session-ledger` and `hook-delivered` under `root` are each absent or a
 * real directory, never a symlink. An absent component is plain: the atomic writer creates it.
 */
export function recordDirIsPlain(root: string): boolean {
  return plainDirs(root, [OPENLORE_DIR, 'session-ledger', 'hook-delivered']);
}

/**
 * True when each directory `parts` names under `root` (in order) is absent or a real directory,
 * never a symlink: a repository can commit one, and a write through it lands outside the repository.
 */
export function plainDirs(root: string, parts: readonly string[]): boolean {
  let dir = root;
  for (const part of parts) {
    dir = join(dir, part);
    try {
      const st = lstatSync(dir);
      if (st.isSymbolicLink() || !st.isDirectory()) return false;
    } catch {
      return true;
    }
  }
  return true;
}

export function deliveredPath(root: string, sessionId: string): string {
  const id = createHash('sha256').update(sessionId).digest('hex').slice(0, 24);
  return join(deliveredDir(root), `${id}.json`);
}

/** Who a finding was shown to: the agent (hook context) or the user (the before-stop receipt). */
export type Audience = 'agent' | 'user';

/** One shown finding in the session record (change: hook-reliability, design section 3). */
export interface ShownFinding {
  code: string;
  subject: string;
  /** The moment that first showed it, and when. */
  moment: string;
  shownAt: string;
  audiences: Audience[];
  /** The check that produced it and the root-relative file it concerns, when known. */
  check?: string;
  file?: string;
  /**
   * What happened to it (design section 4): `fixed` when the same check ran again on its file after
   * an agent edit and did not report it; `open` when the last stop receipt still reported it.
   * Unset is not assessed. `decided` is joined from decisions when `openlore status` runs.
   */
  state?: FindingState;
  /**
   * When the before-stop hook last handed it back to the agent (change:
   * add-verification-feedback-loop, group 4). Unset: never handed back.
   */
  handedBackAt?: string;
}

export type FindingState = 'fixed' | 'open';

/**
 * The proof a finding rests on. With a cited line, its whitespace-normalized text is the proof and
 * the line NUMBER is left out, so lines added above it do not make it new. Without one, the
 * source's discriminator is (a run time, a return count, a kind).
 */
export interface FindingProof { path?: string; lineText?: string; discriminator?: string }

/**
 * A finding's identity: `sha256(code \0 subject \0 proofHash)`, and its printed id, the first 8
 * hex characters (`f:1a2b3c4d`). One finding has one identity at every moment.
 */
export function findingIdentity(code: string, subject: string, proof: FindingProof = {}): { identity: string; id: string } {
  const proofText = proof.lineText !== undefined
    ? `${proof.path ?? ''}\0line\0${proof.lineText.replace(/\s+/g, ' ').trim()}`
    : `${proof.path ?? ''}\0disc\0${proof.discriminator ?? ''}`;
  const proofHash = createHash('sha256').update(proofText).digest('hex');
  const identity = createHash('sha256').update(`${code}\0${subject}\0${proofHash}`).digest('hex');
  return { identity, id: identity.slice(0, 8) };
}

/**
 * Per harness session: the facts already delivered (`keys`, still written so an older CLI reads
 * the record), the findings shown with their identity, and the commit the session started from.
 */
export interface SessionRecord {
  keys: Set<string>; findings: Record<string, ShownFinding>; startHead?: string; pushed?: Record<string, PushedLine>;
  /** When the session's first hook wrote this record (change: add-first-touch-file-briefing). */
  startedAt?: string;
  /** Root-relative files given their first-touch briefing this session, oldest first. */
  briefed?: string[];
  /** Files whose asserting-tests line (the edit moment's own line) was stated this session. */
  testsStated?: string[];
  /** Whether the last stop was held by the hand-back (change: add-verification-feedback-loop). */
  lastStop?: 'held' | 'free';
  /** Not stored: this writer set `lastStop` (only a stop does); any other writer keeps the record's. */
  lastStopSet?: boolean;
  /**
   * The content hash of each file dirty when this session's FIRST hook ran, by repository-relative
   * path (change: make-stop-quiet-and-fast). The stop calls a file this session's own when its
   * content differs from this record. An empty object is a real record (the tree was clean);
   * `undefined` means no record was taken, and then nothing can be attributed to this session.
   */
  dirtyAtStart?: Record<string, string>;
}

/**
 * Paths kept in a record's `dirtyAtStart`. Past it the record is dropped, and the session
 * attributes nothing: a half record would make an untouched file look like this session's edit.
 */
const MAX_DIRTY_AT_START = 2000;

/**
 * A record's `dirtyAtStart` as written, or undefined when there is none or it is not a flat map of
 * path to hash. An EMPTY object is kept: it says the tree was clean, which is a real answer.
 */
function readDirtyAtStart(v: unknown): Record<string, string> | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const entries = Object.entries(v as Record<string, unknown>);
  if (entries.length > MAX_DIRTY_AT_START) return undefined;
  const out: Record<string, string> = {};
  for (const [path, hash] of entries) {
    if (typeof path !== 'string' || !path || path.length > MAX_BRIEFED_CHARS) return undefined;
    if (typeof hash !== 'string' || hash.length > 128) return undefined;
    out[path] = hash;
  }
  return out;
}

/** Files kept in a record's `briefed` list; past it the oldest are dropped (and may be briefed again). */
const MAX_BRIEFED = 2000;

/** Longest briefed path kept: longer than any real repository path, short enough to bound a record. */
const MAX_BRIEFED_CHARS = 4096;

/** A record's briefed list, as written (no path rewriting: `wasBriefed` compares exact paths). */
function briefedList(v: unknown): string[] {
  return (Array.isArray(v) ? v : []).filter((x): x is string => typeof x === 'string' && x.length > 0 && x.length <= MAX_BRIEFED_CHARS).slice(-MAX_BRIEFED);
}

/** Whether `file` (root-relative) had its first-touch briefing in this session. */
export function wasBriefed(rec: SessionRecord, file: string): boolean {
  return rec.briefed?.includes(file) === true;
}

/** Record that `file` had its first-touch briefing (shown or empty); `tests`: its edit-moment tests line too. */
export function markBriefed(rec: SessionRecord, file: string, part: 'briefing' | 'tests' = 'briefing'): void {
  const list = part === 'tests' ? (rec.testsStated ??= []) : (rec.briefed ??= []);
  if (!list.includes(file)) list.push(file);
}

/** Whether the edit-moment tests line for `file` was stated this session. */
export function testsStated(rec: SessionRecord, file: string): boolean {
  return rec.testsStated?.includes(file) === true;
}

/**
 * A small regular file's text, or undefined: a FIFO, a device, a file over `maxBytes`, or (unless
 * `followLink`) a symlink as the last component is not read. Hooks run on every read, in repositories that may be hostile:
 * a committed `config.json -> /dev/zero` must not hang one.
 */
export function readSmallRegularFile(path: string, maxBytes: number, opts: { followLink?: boolean } = {}): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0) | (opts.followLink ? 0 : (fsConstants.O_NOFOLLOW ?? 0)));
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes) return undefined;
    const buf = Buffer.alloc(st.size);
    let read = 0;
    while (read < st.size) {
      const n = readSync(fd, buf, read, st.size - read, read);
      if (n === 0) break;
      read += n;
    }
    return buf.subarray(0, read).toString('utf-8');
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch { /* closed */ }
  }
}

/**
 * A settings or config file's JSON object, or undefined: absent, unreadable, not an object, or not a
 * small regular file. Links are followed (`~/.claude` is often a dotfiles link); a FIFO or a device
 * is refused without blocking, so a hostile repository cannot hang `status`, `doctor`, or a hook.
 */
export function readSettingsJson(path: string): Record<string, unknown> | undefined {
  const text = readSmallRegularFile(path, MAX_CONFIG_BYTES, { followLink: true });
  if (text === undefined) return undefined;
  try {
    const v = JSON.parse(text) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** Largest `.openlore/config.json` the off switch reads. */
const MAX_CONFIG_BYTES = 1024 * 1024;

/** Whether `hooks.<moment>` is turned off in `.openlore/config.json` (an unreadable config is "on"). */
export function momentDisabled(root: string, moment: string): boolean {
  try {
    // A config may be a link (a shared or managed config, as every other reader allows); the
    // regular-file and size checks still refuse a FIFO or a device it points to.
    const text = readSmallRegularFile(join(root, OPENLORE_DIR, 'config.json'), MAX_CONFIG_BYTES, { followLink: true });
    if (text === undefined) return false;
    const cfg = JSON.parse(text) as { hooks?: Record<string, unknown> };
    return cfg?.hooks?.[moment] === false;
  } catch {
    return false;
  }
}

const MAX_FINDINGS = 2000;

/**
 * The kinds of pushed lines whose use is measured (change: add-pushed-evidence-yield). A closed
 * list: a line that names no file, symbol, or test path is not recorded, because nothing could
 * show that it was followed.
 */
export const PUSHED_KINDS = [
  // The prompt briefing (prompt-submitted).
  'briefing-function', 'briefing-files', 'call-profile',
  // Edit facts (before-edit, after-tools).
  'generated-file', 'pending-reference', 'phantom-reference', 'check-weakening', 'background-change', 'edit-loop', 'peer-change',
  // The stop receipt (before-stop).
  'test-evidence', 'public-surface', 'service-contract', 'test-runs',
  // The handoff briefing (after-compact).
  'handoff-touched', 'handoff-tests',
  // The first-touch briefing (after-read, before-edit): caller files, and asserting test files.
  'first-touch-callers', 'first-touch-tests',
  // The emitter of a printed log line (after-tools, a failed shell command; prompt-submitted).
  'log-origin',
] as const;
export type PushedKind = typeof PUSHED_KINDS[number];

/** What a pushed line names: root-relative files, symbols (name and file), and test paths. Never its text. */
export interface PushedRefs { files?: readonly string[]; symbols?: ReadonlyArray<{ name: string; file: string }>; tests?: readonly string[] }

/** How a line was followed: the agent read or edited a file it names, ran a command holding a test path it names, or was served a symbol it names. */
export type UseKind = 'read' | 'edit' | 'command' | 'tool';

/** One pushed line: its moment, kind, references, when it was pushed, and when it was first followed. */
export interface PushedLine {
  moment: LoopMoment; kind: PushedKind; at: string;
  files: string[]; symbols: Array<{ name: string; file: string }>; tests: string[];
  usedAt?: string; usedBy?: UseKind;
  /**
   * Pushed (or stated again) before an edit of a file it names, at the before-edit moment: that edit
   * was decided before the line was shown, so it does not follow the line. Armed then, cleared when
   * that edit lands or the next edit call starts without the line; the later event wins a merge.
   */
  wait?: { armedAt: string; clearedAt?: string };
}

/** Whether the line waits for the edit it was pushed before. */
export const awaitsEdit = (l: PushedLine): boolean => !!l.wait && !l.wait.clearedAt;

/** Arm the line's wait for its own edit. Returns whether it changed. */
export function armWait(l: PushedLine, at = new Date()): boolean {
  if (awaitsEdit(l)) return false;
  l.wait = { armedAt: at.toISOString() };
  return true;
}

function clearWait(l: PushedLine, at = new Date()): boolean {
  if (!awaitsEdit(l)) return false;
  l.wait = { ...l.wait!, clearedAt: at.toISOString() };
  return true;
}

const waitTime = (w: PushedLine['wait']) => (w ? Math.max(Date.parse(w.armedAt), w.clearedAt ? Date.parse(w.clearedAt) : 0) : 0);

/** A later event of the same session that can follow a line. */
export type UseEvent =
  // `before` (a read): only lines pushed before this time; a parallel read's new briefing was not seen.
  | { kind: 'read' | 'edit'; files: readonly string[]; before?: number }
  | { kind: 'command'; text: string; root?: string; cwd?: string }
  | { kind: 'tool'; served: ReadonlyArray<{ name: string; file: string; servedAt: string }> };

const MAX_PUSHED = 2000;
const MAX_REFS = 20;
const MAX_REF_CHARS = 512;
const PUSHED_ID = /^[0-9a-f]{16}$/;

const refPath = (p: string) => p.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
const refList = (xs: unknown, max = MAX_REFS): string[] => (Array.isArray(xs) ? xs : [])
  .filter((x): x is string => typeof x === 'string' && x.length > 0 && x.length <= MAX_REF_CHARS).map(refPath).slice(0, max);
const symbolList = (xs: unknown): Array<{ name: string; file: string }> => (Array.isArray(xs) ? xs : [])
  .filter((x): x is { name: string; file: string } => !!x && typeof x === 'object'
    && typeof (x as { name?: unknown }).name === 'string' && typeof (x as { file?: unknown }).file === 'string'
    && !!(x as { name: string }).name && !!(x as { file: string }).file
    && (x as { name: string }).name.length <= MAX_REF_CHARS && (x as { file: string }).file.length <= MAX_REF_CHARS)
  .map(x => ({ name: x.name, file: refPath(x.file) })).slice(0, MAX_REFS);

/**
 * Record that a line of `kind` was printed at `moment`, with what it names (never its text). A line
 * that names nothing is not recorded. Returns whether it was.
 */
export function markPushed(rec: SessionRecord, moment: LoopMoment, kind: PushedKind, refs: PushedRefs, at = new Date()): PushedLine | undefined {
  const files = [...new Set(refList(refs.files))];
  const symbols = symbolList(refs.symbols);
  const tests = [...new Set(refList(refs.tests))];
  if (!files.length && !symbols.length && !tests.length) return undefined;
  rec.pushed ??= {};
  const line: PushedLine = { moment, kind, at: at.toISOString(), files, symbols, tests };
  rec.pushed[randomBytes(8).toString('hex')] = line;
  return line;
}

/**
 * A new edit tool call on `files` started: a before-edit line still waiting for its own edit of one
 * of them never saw that edit land (the call was denied), so the next edit is a later one.
 */
export function releaseAwaitedEdits(rec: SessionRecord, files: readonly string[], at = new Date()): number {
  let changed = 0;
  for (const l of Object.values(rec.pushed ?? {})) if (l.files.some(f => files.includes(f)) && clearWait(l, at)) changed++;
  return changed;
}

/**
 * The before-edit moment stated `kind` about `files` again (or would have, but it was already
 * shown): the session's unused before-edit lines of that kind naming exactly those files wait for
 * this call's edit too. Returns how many changed.
 */
export function rearmWaits(rec: SessionRecord, kind: PushedKind, files: readonly string[], at = new Date()): number {
  const want = [...new Set(files.map(refPath))].sort().join('\0');
  let changed = 0;
  for (const l of Object.values(rec.pushed ?? {})) {
    if (l.moment !== 'before-edit' || l.kind !== kind || l.usedAt || [...l.files].sort().join('\0') !== want) continue;
    if (armWait(l, at)) changed++;
  }
  return changed;
}

/**
 * Whether `text` holds the root-relative `path` as a whole path: bare, after `./`, or after the
 * root's own absolute path, and not inside a longer name on either side. `\\` reads as `/`.
 */
export function commandNamesPath(text: string, path: string, root?: string, cwd?: string): boolean {
  return namesPath(text.replace(/\\/g, '/'), path, root, cwd);
}

/** Command text read for test paths: test commands are short; a long heredoc is cut here. */
const MAX_COMMAND_CHARS = 64 * 1024;
/**
 * A command that runs (part of itself) from another directory than the one it starts in. Wide on
 * purpose: a match only turns off bare-path matching (a missed use, never a false one).
 */
const CHANGES_DIRECTORY = /(?:^|[\s;&|(`"'])(?:cd|pushd|popd|chdir)(?:[\s;&|)"'`]|$)|\s-C|\s(?:-F|--filter|--prefix|--root|--dir|--cwd|--cd|--chdir|--workspace|-w)(?:[\s=]|$)|\byarn\s+workspace\s/;
/** A leading `cd <dir> &&` (or `;`): the rest runs from `<dir>`. */
const LEADING_CD = /^\s*cd\s+("[^"$`\\]*"|'[^']*'|[^\s;&|"'$`~(){}]+)\s*(?:&&|;)\s*/;

/** Time one command event may spend looking for test paths. */
const COMMAND_SCAN_MS = 200;
/** Occurrences of one path read in a command: a real command names a test a few times at most. */
const MAX_OCCURRENCES = 64;

/** {@link commandNamesPath} over text already read with `/` for `\\`. */
function namesPath(t: string, path: string, root?: string, cwd?: string): boolean {
  const slash = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '');
  const bound = (s: string, i: number) => i <= 0 || !/[\w./~@-]/.test(s[i - 1]);
  const whole = (s: string, p: string, i: number) => !/[\w./-]/.test(s[i + p.length] ?? '');
  // A bare or `./` path is read from the directory the command runs in: the hook's working
  // directory, moved by leading `cd <dir> &&` steps. Any other change of directory (a later `cd`,
  // `pushd`, `-C`, `--prefix`, a quoted `cd` in `sh -c`) means only the absolute path counts.
  let rest = t;
  let dir = cwd ?? root;
  for (let m = LEADING_CD.exec(rest); m && dir !== undefined; m = LEADING_CD.exec(rest)) {
    const target = m[1].replace(/^(["'])(.*)\1$/, '$2');
    dir = /^(?:\/|[A-Za-z]:\/)/.test(target) ? posix.normalize(target) : posix.normalize(posix.join(slash(dir), target));
    rest = rest.slice(m[0].length);
  }
  let bare: string | undefined;
  if (root && dir !== undefined && !CHANGES_DIRECTORY.test(rest)) {
    const r = slash(root);
    const d = slash(dir);
    bare = d === r ? path : d.startsWith(`${r}/`) && path.startsWith(`${d.slice(r.length + 1)}/`) ? path.slice(d.length - r.length) : undefined;
  } else if (!root && !CHANGES_DIRECTORY.test(t)) {
    bare = path;
  }
  if (bare) {
    for (let i = rest.indexOf(bare), n = 0; i >= 0 && n < MAX_OCCURRENCES; i = rest.indexOf(bare, i + 1), n++) {
      if (!whole(rest, bare, i)) continue;
      if (bound(rest, i) || (i >= 2 && rest.startsWith('./', i - 2) && bound(rest, i - 2))) return true;
    }
  }
  if (root) {
    // A Windows path is matched without case (`c:\\repo` is `C:\\repo`).
    const fold = /^[A-Za-z]:\//.test(slash(root));
    const hay = fold ? t.toLowerCase() : t;
    const abs = `${slash(root)}/${path}`;
    const needle = fold ? abs.toLowerCase() : abs;
    for (let i = hay.indexOf(needle), n = 0; i >= 0 && n < MAX_OCCURRENCES; i = hay.indexOf(needle, i + 1), n++) if (whole(hay, needle, i) && bound(hay, i)) return true;
  }
  return false;
}

/**
 * Mark the lines `event` follows as used: a read or edit of a file a line names, a command whose
 * text holds a test path a line names, or a symbol a line names served by an OpenLore tool after the
 * line was pushed. A line counts once, at its first use. Returns how many lines it changed (marked
 * used, or its wait cleared by the edit it waited for), so the caller knows to write the record.
 */
export function markUsed(rec: SessionRecord, event: UseEvent, at = new Date()): number {
  let marked = 0;
  // Read once per event, not once per line; each distinct test path is looked for once, within a
  // time budget (past it, a path counts as not named: a missed use, never a false one).
  const commandText = event.kind === 'command' ? event.text.slice(0, MAX_COMMAND_CHARS).replace(/\\/g, '/') : undefined;
  const named = new Map<string, boolean>();
  const deadline = Date.now() + COMMAND_SCAN_MS;
  const names = (t: string): boolean => {
    let hit = named.get(t);
    if (hit === undefined) { hit = Date.now() < deadline && namesPath(commandText!, t, event.kind === 'command' ? event.root : undefined, event.kind === 'command' ? event.cwd : undefined); named.set(t, hit); }
    return hit;
  };
  for (const line of Object.values(rec.pushed ?? {})) {
    if (line.usedAt) continue;
    let usedAt: string | undefined;
    if (event.kind === 'read' || event.kind === 'edit') {
      if (!line.files.some(f => event.files.includes(f))) continue;
      if (event.before !== undefined && !(Date.parse(line.at) < event.before)) continue;
      // The edit the line was pushed before landed: it does not follow the line.
      if (event.kind === 'edit' && awaitsEdit(line)) { clearWait(line, at); marked++; continue; }
      usedAt = at.toISOString();
    } else if (event.kind === 'command') {
      if (line.tests.some(names)) usedAt = at.toISOString();
    } else if (event.kind === 'tool') {
      const pushedAt = Date.parse(line.at);
      const served = event.served;
      const hit = served.find(s => Date.parse(s.servedAt) >= pushedAt && line.symbols.some(y => y.name === s.name && y.file === refPath(s.file)));
      if (hit) usedAt = new Date(Date.parse(hit.servedAt)).toISOString();
    }
    if (usedAt) { line.usedAt = usedAt; line.usedBy = event.kind; marked++; }
  }
  return marked;
}

/** The earliest push time of a line not yet used that names a symbol, or undefined. */
export function oldestUnusedSymbolLine(rec: SessionRecord): number | undefined {
  let oldest: number | undefined;
  for (const l of Object.values(rec.pushed ?? {})) {
    if (l.usedAt || !l.symbols.length) continue;
    const t = Date.parse(l.at);
    if (Number.isFinite(t) && (oldest === undefined || t < oldest)) oldest = t;
  }
  return oldest;
}

function readPushed(v: unknown): Record<string, PushedLine> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
  const out: Record<string, PushedLine> = {};
  // The writer keeps the newest MAX_PUSHED at the end; a larger record was not written here.
  for (const [id, l] of Object.entries(v as Record<string, unknown>).slice(-MAX_PUSHED)) {
    if (!PUSHED_ID.test(id) || !l || typeof l !== 'object') continue;
    const r = l as Record<string, unknown>;
    if (!(LOOP_MOMENTS as readonly unknown[]).includes(r.moment) || !(PUSHED_KINDS as readonly unknown[]).includes(r.kind)) continue;
    if (typeof r.at !== 'string' || !Number.isFinite(Date.parse(r.at))) continue;
    const line: PushedLine = { moment: r.moment as LoopMoment, kind: r.kind as PushedKind, at: r.at, files: refList(r.files), symbols: symbolList(r.symbols), tests: refList(r.tests) };
    if (!line.files.length && !line.symbols.length && !line.tests.length) continue;
    const w = r.wait as { armedAt?: unknown; clearedAt?: unknown } | undefined;
    if (w && typeof w === 'object' && typeof w.armedAt === 'string' && Number.isFinite(Date.parse(w.armedAt))) {
      line.wait = { armedAt: w.armedAt, ...(typeof w.clearedAt === 'string' && Number.isFinite(Date.parse(w.clearedAt)) ? { clearedAt: w.clearedAt } : {}) };
    }
    if (typeof r.usedAt === 'string' && Number.isFinite(Date.parse(r.usedAt)) && ['read', 'edit', 'command', 'tool'].includes(r.usedBy as string)) {
      line.usedAt = r.usedAt;
      line.usedBy = r.usedBy as UseKind;
    }
    out[id] = line;
  }
  return out;
}

function readFindings(v: unknown): Record<string, ShownFinding> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
  const out: Record<string, ShownFinding> = {};
  for (const [identity, f] of Object.entries(v as Record<string, unknown>)) {
    if (!/^[0-9a-f]{64}$/.test(identity) || !f || typeof f !== 'object') continue;
    const r = f as Record<string, unknown>;
    const audiences = Array.isArray(r.audiences) ? r.audiences.filter((a): a is Audience => a === 'agent' || a === 'user') : [];
    if (typeof r.code !== 'string' || typeof r.subject !== 'string' || !audiences.length) continue;
    out[identity] = {
      code: r.code, subject: r.subject, moment: String(r.moment ?? ''), shownAt: String(r.shownAt ?? ''), audiences,
      ...(typeof r.check === 'string' ? { check: r.check } : {}),
      ...(typeof r.file === 'string' ? { file: r.file } : {}),
      ...(r.state === 'fixed' || r.state === 'open' ? { state: r.state } : {}),
      ...(typeof r.handedBackAt === 'string' && Number.isFinite(Date.parse(r.handedBackAt)) ? { handedBackAt: r.handedBackAt } : {}),
    };
  }
  return out;
}

/**
 * Windows: a read that races a sibling's atomic replace of the record, or the create of a lock a
 * sibling just removed, fails for a moment with one of these.
 */
const READ_CONTENTION_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

/**
 * The record's text, or undefined when there is none. A read that races a sibling's replace
 * (Windows) is retried for a short while; past that it throws, so a caller never takes a record it
 * could not read for an empty one.
 */
function readRecordText(path: string): string | undefined {
  for (let attempt = 0; ; attempt++) {
    try {
      return readFileSync(path, 'utf-8');
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return undefined;
      if (attempt >= 20 || !READ_CONTENTION_CODES.has(code ?? '')) throw e;
      try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10); } catch { /* no wait: retry at once */ }
    }
  }
}

export function readSession(root: string, sessionId: string | undefined): SessionRecord {
  if (!sessionId) return { keys: new Set(), findings: {} };
  try {
    return readSessionOrThrow(root, sessionId);
  } catch {
    return { keys: new Set(), findings: {} };
  }
}

/** The session record; an empty one when there is none; throws when the record is there but cannot be read. */
function readSessionOrThrow(root: string, sessionId: string): SessionRecord {
  const text = readRecordText(deliveredPath(root, sessionId));
  if (text === undefined) return { keys: new Set(), findings: {} };
  let v: { keys?: unknown; startHead?: unknown; findings?: unknown } | unknown[];
  // A record that does not parse is replaced at the next write (fail-open, as before).
  try { v = JSON.parse(text) as { keys?: unknown; startHead?: unknown; findings?: unknown } | unknown[]; } catch { return { keys: new Set(), findings: {} }; }
  // Fail-open on an older or foreign shape.
  const keys = Array.isArray(v) ? v : Array.isArray((v as { keys?: unknown }).keys) ? (v as { keys: unknown[] }).keys : [];
  const head = Array.isArray(v) ? undefined : (v as { startHead?: unknown }).startHead;
  const pushed = Array.isArray(v) ? {} : readPushed((v as { pushed?: unknown }).pushed);
  const startedAt = Array.isArray(v) ? undefined : (v as { startedAt?: unknown }).startedAt;
  const briefed = Array.isArray(v) ? [] : briefedList((v as { briefed?: unknown }).briefed);
  const tested = Array.isArray(v) ? [] : briefedList((v as { testsStated?: unknown }).testsStated);
  const dirty = Array.isArray(v) ? undefined : readDirtyAtStart((v as { dirtyAtStart?: unknown }).dirtyAtStart);
  return {
    keys: new Set(keys.filter((x): x is string => typeof x === 'string')),
    findings: Array.isArray(v) ? {} : readFindings((v as { findings?: unknown }).findings),
    ...(typeof head === 'string' && /^[0-9a-f]{40,64}$/.test(head) ? { startHead: head } : {}),
    ...(Object.keys(pushed).length ? { pushed } : {}),
    ...(typeof startedAt === 'string' && Number.isFinite(Date.parse(startedAt)) ? { startedAt } : {}),
    ...(briefed.length ? { briefed } : {}),
    ...(tested.length ? { testsStated: tested } : {}),
    ...(!Array.isArray(v) && ((v as { lastStop?: unknown }).lastStop === 'held' || (v as { lastStop?: unknown }).lastStop === 'free') ? { lastStop: (v as { lastStop: 'held' | 'free' }).lastStop } : {}),
    ...(dirty ? { dirtyAtStart: dirty } : {}),
  };
}

/**
 * Whether this finding was already shown to `audience` in the session. A finding marked fixed that
 * is reported again counts as not shown: it came back.
 */
export function wasShown(rec: SessionRecord, identity: string, audience: Audience): boolean {
  const f = rec.findings[identity];
  return f?.audiences.includes(audience) === true && f.state !== 'fixed';
}

/** Record that a finding was shown to `audience` at `moment` (a fixed finding that came back is open again). */
export function markShown(rec: SessionRecord, identity: string, f: { code: string; subject: string; check?: string; file?: string }, moment: string, audience: Audience): void {
  const prior = rec.findings[identity];
  if (prior) {
    if (!prior.audiences.includes(audience)) prior.audiences.push(audience);
    if (prior.state === 'fixed') delete prior.state;
    return;
  }
  rec.findings[identity] = {
    code: f.code, subject: f.subject, moment, shownAt: new Date().toISOString(), audiences: [audience],
    ...(f.check ? { check: f.check } : {}), ...(f.file ? { file: f.file } : {}),
  };
}

/**
 * Whether this finding was handed back to the agent at a stop in this session and has not been
 * fixed since. A finding that came back after it was marked fixed is new again (the `wasShown` rule).
 */
export function wasHandedBack(rec: SessionRecord, identity: string): boolean {
  const f = rec.findings[identity];
  return !!f?.handedBackAt && f.state !== 'fixed';
}

/** Record that a stop handed this finding back to the agent (it is shown to the agent, and open). */
export function markHandedBack(rec: SessionRecord, identity: string, f: { code: string; subject: string; check?: string; file?: string }, at = new Date()): void {
  markShown(rec, identity, f, 'before-stop', 'agent');
  const shown = rec.findings[identity];
  shown.handedBackAt = at.toISOString();
  shown.state = 'open';
}

/**
 * At a stop whose receipt ran every check in `settled` to completion: a finding handed back before,
 * produced by one of those checks, and no longer reported is fixed. A check that did not finish
 * proves nothing, so its findings keep their state.
 */
export function markSettledAtStop(rec: SessionRecord, settled: ReadonlySet<string>, reported: ReadonlySet<string>, off: ReadonlySet<string> = new Set(), unread: ReadonlySet<string> = new Set()): number {
  let n = 0;
  for (const [identity, f] of Object.entries(rec.findings)) {
    // A code the policy turned off is still found, just not shown: not fixed. Nor is a finding in a
    // file the check could not read this time.
    if (off.has(f.code) || (f.file !== undefined && unread.has(f.file))) continue;
    if (f.handedBackAt && f.state !== 'fixed' && f.check && settled.has(f.check) && !reported.has(identity)) { f.state = 'fixed'; n++; }
  }
  return n;
}

/** What became of a handed-back finding: fixed, decided (a decision cites its id `f:1a2b3c4d`), or still open. */
export type HandBackOutcome = 'fixed' | 'decided' | 'open';

export function handBackOutcome(identity: string, f: ShownFinding, decisionText: string): HandBackOutcome | undefined {
  if (!f.handedBackAt) return undefined;
  if (f.state === 'fixed') return 'fixed';
  if (decisionText.includes(`f:${identity.slice(0, 8)}`)) return 'decided';
  return 'open';
}

/**
 * After `check` ran to completion on `files` (root-relative) following an agent edit: every finding
 * it showed earlier on one of those files that it did not report now (`reported` identities) is
 * fixed. A check that failed or timed out must not call this: it proves nothing.
 */
export function markFixed(rec: SessionRecord, check: string, files: readonly string[], reported: ReadonlySet<string>): void {
  for (const [identity, f] of Object.entries(rec.findings)) {
    if (f.check === check && f.file !== undefined && files.includes(f.file) && !reported.has(identity)) f.state = 'fixed';
  }
}

/**
 * Whether any finding in this session is still open: handed back or shown and not fixed since. A
 * stop with no change AND nothing open has nothing to say (change: make-stop-quiet-and-fast).
 */
export function hasOpenFindings(rec: SessionRecord): boolean {
  return Object.values(rec.findings).some(f => f.state === 'open');
}

/**
 * A line that states a proven fact about the change, not a fault (change:
 * add-behavior-neutral-change-verdict). Nothing fixes it and no check settles it, so it is never
 * open and `openlore status` does not count it as a finding.
 */
export function isStatement(code: string): boolean {
  return code === PROVEN_NEUTRAL_CHECK;
}

/** The stop receipt still reports these: they are open (unless fixed later). */
export function markOpen(rec: SessionRecord, reported: ReadonlySet<string>): void {
  for (const identity of reported) {
    const f = rec.findings[identity];
    if (f && f.state !== 'fixed' && !isStatement(f.code)) f.state = 'open';
  }
}

/**
 * Drop records untouched for a week. Called after the record lock is released: it reads the
 * directory and stats each entry, so inside the lock it would make every sibling of a parallel
 * batch wait for work that has nothing to do with the record being written.
 */
function pruneOldRecords(root: string): void {
  const cutoff = Date.now() - 7 * 24 * 3600 * 1000;
  try {
    for (const n of readdirSync(deliveredDir(root))) {
      // Only the records this module writes are pruned, never another file that sits there.
      if (!RECORD_NAME.test(n)) continue;
      try { if (lstatSync(join(deliveredDir(root), n)).mtimeMs < cutoff) confinedUnlinkSync(root, join(deliveredDir(root), n)); } catch { /* raced */ }
    }
  } catch { /* no directory yet, or not readable: nothing to prune */ }
}

/**
 * Write the session record, merged with what a concurrent hook of the same session wrote meanwhile
 * (the harness runs matching hooks in parallel). Records untouched for a week are removed.
 */
export async function writeSession(root: string, sessionId: string | undefined, rec: SessionRecord): Promise<void> {
  if (!sessionId) return;
  // A repository can commit `.openlore/session-ledger/hook-delivered` (or a parent) as a symlink.
  // Writing and pruning through it would create and DELETE files outside the repository, so a
  // symlinked component means no record at all (dedupe is best-effort).
  if (!recordDirIsPlain(root)) return;
  // Asked before the lock: a git spawn while holding it would serialize a parallel batch of hooks.
  const head = await currentHead(root);
  // The harness runs hooks in parallel (a batch of reads): the read-merge-write is serialized per
  // record, or a writer drops what a sibling wrote between its read and its rename. Bounded: past
  // the wait it writes anyway (best-effort dedupe, as before).
  const release = await takeRecordLock(root, join(deliveredDir(root), `.${deliveredPath(root, sessionId).slice(-29, -5)}.lock`));
  // A sibling held the lock for the whole budget. Writing now would drop what it merged, so this
  // hook drops its own update instead and says nothing it has not already said.
  if (release === null) { pruneOldRecords(root); return; }
  try {
    // A record that is there but cannot be read is not merged as empty: that write would drop
    // everything the siblings wrote. This hook's own update is lost instead (best-effort).
    const now = readSessionOrThrow(root, sessionId);
    const keys = [...new Set([...now.keys, ...rec.keys])].slice(-MAX_DELIVERED);
    const findings: Record<string, ShownFinding> = { ...now.findings };
    for (const [identity, f] of Object.entries(rec.findings)) {
      const prior = findings[identity];
      // This hook read the record when it started, so its view of the finding (state included) is
      // the newer one; the audiences are the union. A state a parallel hook set meanwhile can be
      // lost, which reads as not assessed, never as a false "fixed".
      // A hand-back a parallel hook recorded is kept: this hook may have read the record before it.
      const handedBackAt = [f.handedBackAt, prior?.handedBackAt].filter((x): x is string => !!x).sort().at(-1);
      findings[identity] = prior ? { ...f, audiences: [...new Set([...prior.audiences, ...f.audiences])], ...(handedBackAt ? { handedBackAt } : {}) } : f;
    }
    const kept = Object.entries(findings).slice(-MAX_FINDINGS);
    // Pushed lines: the union; a line either hook saw followed is used, at its first use.
    const pushed: Record<string, PushedLine> = { ...now.pushed };
    for (const [id, l] of Object.entries(rec.pushed ?? {})) {
      const prior = pushed[id];
      const used = [prior, l].filter((x): x is PushedLine => !!x?.usedAt).sort((a, b) => a.usedAt!.localeCompare(b.usedAt!))[0];
      // The wait: the copy whose last arm or clear is later.
      const wait = prior && waitTime(prior.wait) > waitTime(l.wait) ? prior.wait : l.wait;
      const merged: PushedLine = { ...l, ...(used ? { usedAt: used.usedAt, usedBy: used.usedBy } : {}) };
      if (wait) merged.wait = wait; else delete merged.wait;
      pushed[id] = merged;
    }
    const pushedKept = Object.entries(pushed).slice(-MAX_PUSHED);
    // Briefed files: the union, in first-briefed order (the older record's first).
    const briefed = [...new Set([...(now.briefed ?? []), ...(rec.briefed ?? [])])].slice(-MAX_BRIEFED);
    const tested = [...new Set([...(now.testsStated ?? []), ...(rec.testsStated ?? [])])].slice(-MAX_BRIEFED);
    await atomicWriteFile(root, deliveredPath(root, sessionId), JSON.stringify({
      startHead: now.startHead ?? rec.startHead, keys, findings: Object.fromEntries(kept),
      ...(pushedKept.length ? { pushed: Object.fromEntries(pushedKept) } : {}),
      startedAt: now.startedAt ?? rec.startedAt ?? new Date().toISOString(),
      ...(briefed.length ? { briefed } : {}),
      ...(tested.length ? { testsStated: tested } : {}),
      ...((rec.lastStopSet ? rec.lastStop : now.lastStop) ? { lastStop: rec.lastStopSet ? rec.lastStop : now.lastStop } : {}),
      // The FIRST record of the session's dirty files wins: a later hook must never overwrite the
      // start state with the tree as it stands after the agent's own edits.
      ...(now.dirtyAtStart ?? rec.dirtyAtStart ? { dirtyAtStart: now.dirtyAtStart ?? rec.dirtyAtStart } : {}),
    }));
    await writeLastSession(root, sessionId, head);
  } catch { /* dedupe is best-effort: at worst a fact is said twice */ } finally {
    release();
  }
  // Pruning is OUTSIDE the lock. It touches only OTHER records — week-old ones — so it needs no
  // exclusion against a sibling writing THIS record, and it already tolerates losing a race to
  // another pruner. Inside, it made the critical section proportional to the number of records in
  // the directory (one `readdir` plus an `lstat` each) for work unrelated to the record being
  // written, and every sibling of a parallel batch waited behind it. Measured at 17 ms for 2,000
  // records on macOS, so this is margin rather than the cause of any observed failure: the
  // directory in the hook suite holds about 20.
  pruneOldRecords(root);
}

/**
 * One session's place at its last write: the session id (hashed, as the record's file name is),
 * the commit HEAD named, and the size of the append-only decision ledger.
 */
export interface SessionMark {
  session: string; head?: string; ledgerBytes?: number;
  /** Hash of the ledger's first line: the cursor points into this file only while it is the same. */
  ledgerId?: string;
}

/** What `last-session.json` holds: the newest writer, and the different session before it. */
interface LastSessionFile { last: SessionMark; prior?: SessionMark }

const COMMIT_RE = /^[0-9a-f]{40,64}$/;
const SESSION_HASH_RE = /^[0-9a-f]{24}$/;

function sessionHash(sessionId: string): string {
  return createHash('sha256').update(sessionId).digest('hex').slice(0, 24);
}

function readMark(v: unknown): SessionMark | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const m = v as { session?: unknown; head?: unknown; ledgerBytes?: unknown; ledgerId?: unknown };
  if (typeof m.session !== 'string' || !SESSION_HASH_RE.test(m.session)) return undefined;
  return {
    session: m.session,
    ...(typeof m.head === 'string' && COMMIT_RE.test(m.head) ? { head: m.head } : {}),
    ...(typeof m.ledgerBytes === 'number' && Number.isSafeInteger(m.ledgerBytes) && m.ledgerBytes >= 0 ? { ledgerBytes: m.ledgerBytes } : {}),
    ...(typeof m.ledgerId === 'string' && /^[0-9a-f]{16}$/.test(m.ledgerId) ? { ledgerId: m.ledgerId } : {}),
  };
}

function readLastSessionFile(root: string): LastSessionFile | undefined {
  if (!recordDirIsPlain(root)) return undefined;
  const raw = readSmallRegularFile(join(deliveredDir(root), LAST_SESSION_FILE), 4096);
  if (raw === undefined) return undefined;
  try {
    const v = JSON.parse(raw) as { last?: unknown; prior?: unknown };
    const last = readMark(v?.last);
    if (!last) return undefined;
    const prior = readMark(v.prior);
    return { last, ...(prior && prior.session !== last.session ? { prior } : {}) };
  } catch {
    return undefined;
  }
}

/** The commit HEAD names, or undefined (no git, no commit yet). */
export async function currentHead(root: string): Promise<string | undefined> {
  try {
    const { execFileGit } = await import('../../utils/git-exec.js');
    const sha = String((await execFileGit('git', ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], { cwd: root })).stdout).trim();
    return COMMIT_RE.test(sha) ? sha : undefined;
  } catch {
    return undefined;
  }
}

/** The decision ledger's size in bytes: a cursor into an append-only file. Absent file: 0. */
export function ledgerSize(root: string): number | undefined {
  try {
    const st = lstatSync(join(root, OPENLORE_DIR, OPENLORE_DECISIONS_SUBDIR, DECISIONS_LEDGER_FILE));
    return st.isFile() ? st.size : undefined;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? 0 : undefined;
  }
}

/**
 * The identity of the ledger file: a hash of its first line (read from at most its first 4 KB).
 * Undefined for an empty or absent ledger, or one whose first line is longer than that.
 */
export function ledgerIdentity(root: string): string | undefined {
  const path = join(root, OPENLORE_DIR, OPENLORE_DECISIONS_SUBDIR, DECISIONS_LEDGER_FILE);
  let fd: number | undefined;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0) | (fsConstants.O_NOFOLLOW ?? 0));
    if (!fstatSync(fd).isFile()) return undefined;
    const buf = Buffer.alloc(4096);
    const n = readSync(fd, buf, 0, buf.length, 0);
    const end = buf.subarray(0, n).indexOf(0x0a);
    if (end <= 0) return undefined;
    return createHash('sha256').update(buf.subarray(0, end)).digest('hex').slice(0, 16);
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch { /* closed */ }
  }
}

/**
 * Record this session as the newest writer. The different session the file named before is kept as
 * `prior`, so a session whose first write came from another moment still finds the session before
 * it. Best-effort: a failed write leaves the older mark.
 */
async function writeLastSession(root: string, sessionId: string, head: string | undefined): Promise<void> {
  const session = sessionHash(sessionId);
  const ledgerBytes = ledgerSize(root);
  const ledgerId = ledgerBytes ? ledgerIdentity(root) : undefined;
  const before = readLastSessionFile(root);
  const prior = before ? (before.last.session === session ? before.prior : before.last) : undefined;
  const last: SessionMark = { session, ...(head ? { head } : {}), ...(ledgerBytes !== undefined ? { ledgerBytes } : {}), ...(ledgerId ? { ledgerId } : {}) };
  await atomicWriteFile(root, join(deliveredDir(root), LAST_SESSION_FILE), JSON.stringify({ last, ...(prior ? { prior } : {}) }));
}

/**
 * Where the session before `sessionId` last wrote its record: the newest mark of a different
 * session in `last-session.json`, or undefined (no other session, or an unreadable file).
 */
export function previousSessionMark(root: string, sessionId: string | undefined): SessionMark | undefined {
  if (!sessionId) return undefined;
  const file = readLastSessionFile(root);
  if (!file) return undefined;
  const me = sessionHash(sessionId);
  return file.last.session !== me ? file.last : file.prior;
}

/** The head where the session before `sessionId` last wrote its record, or undefined. */
export function previousSessionHead(root: string, sessionId: string | undefined): string | undefined {
  return previousSessionMark(root, sessionId)?.head;
}

/**
 * How long a hook waits for a sibling's write of the same session record.
 *
 * One hold is a read, an in-memory merge and two small writes — a few ms, and no longer
 * proportional to the number of records in the directory now that pruning sits outside the lock.
 * The wait still has to cover a WHOLE parallel batch queueing on one record: the harness runs a
 * batch of reads as parallel hook processes, so the last of N waits behind N-1 holds, on a runner
 * where process scheduling, not the write, is the slow part. 1 s left no margin for that on
 * Windows and the overflow is silent data loss (see the unlocked fallback below), so the bound is
 * generous rather than tight: a hook that waits a second longer costs latency, while one that
 * writes unlocked costs a sibling's facts.
 */
const RECORD_LOCK_WAIT_MS = 5_000;
/**
 * A lock this old is a dead writer's (a hook killed mid-write leaves it).
 *
 * It MUST stay well above the longest plausible hold, because a takeover puts a second writer on
 * the record and reintroduces exactly the lost update the lock prevents — the lock's mtime is set
 * at creation and never refreshed, so a slow holder cannot defend itself. At 2 s a Windows hold
 * that overran would be taken over while still live; a few ms of real work leaves a wide margin
 * here.
 */
const RECORD_LOCK_STALE_MS = 15_000;

/**
 * Take the record's lock: an exclusive-create file, waited for at most {@link RECORD_LOCK_WAIT_MS},
 * taken over when older than {@link RECORD_LOCK_STALE_MS}. No fsync and no namespace gate, so a
 * hook never waits past the bound. Returns the release, or `null` when the lock could not be taken.
 *
 * `null` is NOT the same as the release that does nothing, which is why the two are distinguished
 * now. A caller that cannot take the lock must not write: a read-merge-write without exclusion is
 * the lost-update case the lock exists to prevent — two hooks read the same record, both merge
 * their own view onto it, and the second rename drops everything the first had just merged. That is
 * the known shape of `a batch of parallel reads keeps every briefed file and every pushed line`
 * failing with 1 or 2 of 7 files kept. Giving up on OUR OWN update instead loses one file's
 * briefing, which is the documented best-effort degradation (the same answer this function's caller
 * already gives for a record it cannot read); writing unlocked loses every sibling's.
 *
 * A lock that cannot be CREATED at all (a read-only or missing directory) still yields a working
 * no-op release, because there is no sibling to race in that case either.
 */
async function takeRecordLock(root: string, path: string): Promise<(() => void) | null> {
  const deadline = Date.now() + RECORD_LOCK_WAIT_MS;
  try { confinedMkdirSync(root, dirname(path), { recursive: true }); } catch { return () => undefined; }
  for (;;) {
    try {
      const fd = confinedOpenSync(root, path, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | (fsConstants.O_NOFOLLOW ?? 0), 0o600);
      closeSync(fd);
      const mine = statSync(path).mtimeMs;
      return () => {
        // Only our own lock: one a waiter took over as stale is not removed.
        try { if (statSync(path).mtimeMs === mine) confinedUnlinkSync(root, path); } catch { /* gone */ }
      };
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? '';
      // Windows: a lock a sibling just removed is "delete pending" for a moment, and creating it
      // fails with EPERM/EACCES/EBUSY. That is a busy lock, not a lock that cannot be taken.
      // The lock cannot be created here at all (a read-only or non-directory path, a symlink
      // refused by O_NOFOLLOW): no sibling is holding it, so there is nothing to serialize against.
      if (code !== 'EEXIST' && !READ_CONTENTION_CODES.has(code)) return () => undefined;
      // Out of budget while a sibling HOLDS it. Unlike the case above there really is a racer, so
      // this is the one that must not write: see this function's note on lost updates.
      if (Date.now() >= deadline) return null;
      try {
        if (Date.now() - lstatSync(path).mtimeMs > RECORD_LOCK_STALE_MS) { confinedUnlinkSync(root, path); continue; }
      } catch { /* gone or delete pending: wait, then try again */ }
      await new Promise(r => setTimeout(r, 5)); // a few ms: the holder's write is that short
    }
  }
}

/** A claim older than this is a dead hook's (a first touch finishes within its 3 s limit). */
const CLAIM_STALE_MS = 10_000;

/**
 * Claim the first touch of `file` in this session, so one of several parallel reads of it (a batch
 * that reads one file in chunks) states the briefing: an exclusive-create file beside the record.
 * Returns the release, or undefined when another hook holds a live claim (it states the briefing).
 * Where no claim can be made (a symlinked record folder, an unwritable one) the touch goes ahead.
 */
export function claimFirstTouch(root: string, sessionId: string, file: string): (() => void) | undefined {
  if (!recordDirIsPlain(root)) return () => undefined;
  const id = deliveredPath(root, sessionId).slice(-29, -5);
  const path = join(deliveredDir(root), `.${id}.${createHash('sha256').update(file).digest('hex').slice(0, 16)}.claim`);
  try { confinedMkdirSync(root, deliveredDir(root), { recursive: true }); } catch { return () => undefined; }
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      closeSync(confinedOpenSync(root, path, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | (fsConstants.O_NOFOLLOW ?? 0), 0o600));
      const mine = statSync(path).mtimeMs;
      return () => { try { if (statSync(path).mtimeMs === mine) confinedUnlinkSync(root, path); } catch { /* gone */ } };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') return () => undefined;
      try {
        if (Date.now() - lstatSync(path).mtimeMs <= CLAIM_STALE_MS) return undefined;
        confinedUnlinkSync(root, path);
      } catch { /* raced: try once more */ }
    }
  }
  return undefined;
}

/** Pushed and used lines of one moment and kind (change: add-pushed-evidence-yield). */
export interface EvidenceYield { moment: LoopMoment; kind: PushedKind; pushed: number; used: number }

const YIELD_WINDOW_MS = 7 * 24 * 3600 * 1000;
/** Larger than any record this module writes at its caps (about 21 MB): a larger one is skipped. */
const MAX_RECORD_BYTES = 32 * 1024 * 1024;

/**
 * Pushed and used lines per moment and kind over the session records of the last 7 days (the
 * records kept), in moment order. Lines pushed before the window are left out. Read-only.
 */
export function readEvidenceYield(root: string, now = Date.now(), skip: ReadonlySet<string> = new Set()): EvidenceYield[] {
  const counts = new Map<string, EvidenceYield>();
  // Records reached through a symlinked folder are not this repository's (as the writer refuses).
  if (!recordDirIsPlain(root)) return [];
  let names: string[];
  try { names = readdirSync(deliveredDir(root)).filter(n => /^[0-9a-f]{24}\.json$/.test(n) && !skip.has(n)); } catch { return []; }
  // Never follow a link, and never wait on a FIFO a local process left there.
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
  for (const n of names) {
    try {
      // One descriptor for the checks and the read: no check-then-use on the path.
      const fd = openSync(join(deliveredDir(root), n), flags);
      let text: string;
      try {
        const st = fstatSync(fd);
        if (!st.isFile() || st.size > MAX_RECORD_BYTES || now - st.mtimeMs > YIELD_WINDOW_MS) continue;
        text = readFileSync(fd, 'utf8');
      } finally {
        closeSync(fd);
      }
      for (const l of Object.values(readPushed((JSON.parse(text) as { pushed?: unknown })?.pushed))) {
        const at = Date.parse(l.at);
        if (now - at > YIELD_WINDOW_MS || at > now + 60_000) continue;
        const key = `${l.moment}\0${l.kind}`;
        const c = counts.get(key) ?? { moment: l.moment, kind: l.kind, pushed: 0, used: 0 };
        c.pushed++;
        if (l.usedAt) c.used++;
        counts.set(key, c);
      }
    } catch { /* an unreadable record counts nothing */ }
  }
  return [...counts.values()].sort((a, b) => LOOP_MOMENTS.indexOf(a.moment) - LOOP_MOMENTS.indexOf(b.moment) || PUSHED_KINDS.indexOf(a.kind) - PUSHED_KINDS.indexOf(b.kind));
}
