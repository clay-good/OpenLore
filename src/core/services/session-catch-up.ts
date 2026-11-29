/**
 * What changed since the previous session, for the first prompt of a session (change:
 * add-session-catch-up-briefing).
 *
 * At most 6 lines, and silent unless one of them states a notable fact: a changed symbol in the
 * `surprising-change`, `hub-change`, or `chokepoint-change` tier, a decision recorded or rejected,
 * or a remembered fact that went stale. Live peers are added to a catch-up that has one of those,
 * never printed alone: a peer is a standing fact, not a change. The base is the commit where the
 * previous session last wrote its record (`last-session.json`); the decision cursor is the size of
 * the append-only decision ledger at that write. Never wall-clock time. Local git only, no LLM.
 *
 * Exact or silent: a base that is not an ancestor of HEAD gets one "not assessed" line with the
 * reason and nothing else; any other failure says nothing.
 */
import { closeSync, constants as fsConstants, fstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { ARTIFACT_FINGERPRINT, DECISIONS_LEDGER_FILE, OPENLORE_ANALYSIS_REL_PATH, OPENLORE_DECISIONS_SUBDIR, OPENLORE_DIR } from '../../constants.js';
import { sanitizeForTerminal } from '../../utils/misc.js';
import { gitPathArgs } from '../../utils/git-args.js';
import { detectLanguage } from '../analyzer/language-detection.js';
import { ledgerIdentity, readSmallRegularFile, type SessionMark } from './hook-session.js';
import { frameServedContent, type ServedContentProvenance } from './served-content.js';

/** The tiers a catch-up names; every other changed symbol is only counted. */
const NOTABLE_TIERS = new Set(['surprising-change', 'hub-change', 'chokepoint-change']);
const MAX_SYMBOLS = 3;
const MAX_DECISIONS = 3;
const MAX_MEMORIES = 2;
const MAX_BRANCHES = 3;
/** The briefing's own cap: every changed symbol up to it is ranked, so the counts below are exact up to it. */
const MAX_BRIEFED = 200;
/** Largest ledger tail read (a session's worth of transitions is a few KB). */
const MAX_LEDGER_TAIL = 1024 * 1024;
const COMMIT_RE = /^[0-9a-f]{40,64}$/;

/** At most this many lines are printed (the header, four fact lines, and a cut notice). */
export const MAX_CATCH_UP_LINES = 6;

/** Printable text from repository or peer data: one line, no control characters, bounded. */
function clean(text: string, max: number): string {
  const one = sanitizeForTerminal(text).trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

async function git(root: string, args: string[]): Promise<string> {
  const { execFileGit } = await import('../../utils/git-exec.js');
  return String((await execFileGit('git', args, { cwd: root, maxBuffer: 16 * 1024 * 1024 })).stdout);
}

/** Exit code of a git command (0 ok), or undefined when git could not run at all. */
async function gitStatus(root: string, args: string[]): Promise<number | undefined> {
  try {
    await git(root, args);
    return 0;
  } catch (e) {
    const code = (e as { code?: unknown }).code;
    return typeof code === 'number' ? code : undefined;
  }
}

/** Root-relative paths of a `git diff --name-only --relative` (NUL-separated). */
async function changedPaths(root: string, args: string[]): Promise<Set<string>> {
  const out = await git(root, gitPathArgs('diff', '--name-only', '--relative', '-z', '--no-renames', ...args));
  return new Set(out.split('\0').filter(Boolean));
}

/** Where the base stands against HEAD: usable, or the reason it is not assessed. */
type BaseCheck = { ok: true; head: string; commits: number } | { ok: false; reason: string } | undefined;

async function checkBase(root: string, base: string): Promise<BaseCheck> {
  let head: string;
  try { head = (await git(root, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'])).trim(); } catch { return undefined; }
  if (!COMMIT_RE.test(head)) return undefined;
  if (head === base) return { ok: true, head, commits: 0 };
  if (await gitStatus(root, ['cat-file', '-e', `${base}^{commit}`]) !== 0) {
    return { ok: false, reason: 'that commit is not in this clone (a shallow clone, or history rewritten and pruned)' };
  }
  const ancestor = await gitStatus(root, ['merge-base', '--is-ancestor', base, head]);
  if (ancestor === 1) return { ok: false, reason: 'that commit is not an ancestor of HEAD (a rebase, a reset, or another branch)' };
  if (ancestor !== 0) return undefined;
  const commits = Number((await git(root, ['rev-list', '--count', `${base}..${head}`])).trim());
  return Number.isSafeInteger(commits) ? { ok: true, head, commits } : undefined;
}

/** A briefed change, as `handleBriefingSince` returns it. */
interface Briefed { id: string; name: string; file: string; tier: string }

/**
 * The symbol line: up to 3 notable symbols the briefing's symbol changed-set proved changed or
 * added, in files the commits since the base changed and the working tree does not (an uncommitted
 * edit is not in the range), and how many other proven changes there are. A file the changed-set
 * judged only as a whole (a module-level edit, a cap) proves no symbol changed: it is left out.
 */
async function symbolLine(root: string, base: string, committed: Set<string>, dirty: Set<string>): Promise<string | undefined> {
  const { handleBriefingSince } = await import('./mcp-handlers/briefing-since.js');
  let set: import('./symbol-changed-set.js').SymbolChangedSet | undefined;
  const r = await handleBriefingSince({ directory: root, baseRef: base, maxResults: MAX_BRIEFED, onChangedSet: s => { set = s; } }) as {
    error?: string; baseRef?: string; baseRefFallback?: unknown; briefing?: Briefed[];
    truncation?: { omitted?: number; omittedByTier?: Record<string, number> };
  };
  // The briefing must have diffed against this base, not a fallback it chose.
  if (r.error || r.baseRefFallback || r.baseRef !== base || !Array.isArray(r.briefing) || !set) return undefined;
  const changedSet = set;
  const proven = (c: Briefed): boolean => {
    const change = changedSet.byFile.get(c.file);
    return change?.granularity === 'symbol' && (change.changed.includes(c.id) || change.appeared.includes(c.id));
  };
  const inRange = r.briefing.filter(c => committed.has(c.file) && !dirty.has(c.file) && proven(c));
  const notable = inRange.filter(c => NOTABLE_TIERS.has(c.tier));
  if (notable.length === 0) return undefined;
  const named = notable.slice(0, MAX_SYMBOLS);
  // Past the briefing's list cap more changes exist that were not checked here: say "at least".
  const omitted = r.truncation?.omittedByTier ?? {};
  const notableCapped = [...NOTABLE_TIERS].some(t => (omitted[t] ?? 0) > 0);
  const capped = (r.truncation?.omitted ?? 0) > 0;
  const moreNotable = notable.length - named.length;
  const others = inRange.length - notable.length;
  const tail = [
    moreNotable > 0 ? `${notableCapped ? 'at least ' : ''}${moreNotable} more in these tiers` : notableCapped ? 'more in these tiers past the list cap' : '',
    others > 0 ? `${capped ? 'at least ' : ''}${others} other changed symbol(s)` : capped ? 'more changed symbols past the list cap' : '',
  ].filter(Boolean).join(', ');
  // A rename or move the changed-set matched is said as one: its body may be the same.
  const movedFrom = new Map(changedSet.carried.map(p => [p.to, p.from.split('::')[0]]));
  const where = (c: Briefed) => {
    const from = movedFrom.get(c.id);
    return from && from !== c.file ? `${clean(c.file, 120)}, moved from ${clean(from, 120)}` : clean(c.file, 120);
  };
  return `- Changed: ${named.map(c => `${c.tier} ${clean(c.name, 80)} (${where(c)})`).join('; ')}${tail ? `; ${tail}` : ''}.`;
}

interface LedgerLine { id: string; title: string; from: string | null; to: string }

/** The decision ledger entries appended after byte `offset`, or undefined when it cannot be read as such. */
function ledgerSince(root: string, offset: number): LedgerLine[] | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(join(root, OPENLORE_DIR, OPENLORE_DECISIONS_SUBDIR, DECISIONS_LEDGER_FILE), fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0) | (fsConstants.O_NOFOLLOW ?? 0));
    const st = fstatSync(fd);
    // Smaller than the cursor: the file was replaced, so the cursor does not point into it.
    if (!st.isFile() || st.size < offset || st.size - offset > MAX_LEDGER_TAIL) return undefined;
    const buf = Buffer.alloc(st.size - offset);
    let read = 0;
    while (read < buf.length) {
      const n = readSync(fd, buf, read, buf.length - read, offset + read);
      if (n === 0) break;
      read += n;
    }
    const text = buf.subarray(0, read).toString('utf-8');
    // The cursor sits at a line boundary of an append-only file; anything else is not this file.
    if (offset > 0 && text.length > 0 && !/^[{\n]/.test(text)) return undefined;
    const out: LedgerLine[] = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const v = JSON.parse(line) as Partial<LedgerLine>;
        if (typeof v?.id === 'string' && /^[0-9a-f]{8}$/.test(v.id) && typeof v.to === 'string') {
          out.push({ id: v.id, title: typeof v.title === 'string' ? v.title : '', from: typeof v.from === 'string' ? v.from : null, to: v.to });
        }
      } catch { /* a torn line */ }
    }
    return out;
  } catch (e) {
    // No ledger yet, and none at the cursor either: nothing was recorded.
    return (e as NodeJS.ErrnoException).code === 'ENOENT' && offset === 0 ? [] : undefined;
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch { /* closed */ }
  }
}

/** The decision line: decisions recorded or rejected after the ledger cursor. */
async function decisionLine(root: string, mark: SessionMark): Promise<string | undefined> {
  const ledgerBytes = mark.ledgerBytes;
  if (ledgerBytes === undefined) return undefined;
  // A cursor into a ledger that was replaced since (and grew past it) would read old lines as new.
  if (ledgerBytes > 0 && (!mark.ledgerId || ledgerIdentity(root) !== mark.ledgerId)) return undefined;
  const entries = ledgerSince(root, ledgerBytes);
  if (!entries?.length) return undefined;
  // What a new decision supersedes is in the store, not the ledger line.
  let supersedes = new Map<string, string>();
  if (entries.some(e => e.from === null)) {
    try {
      const { loadDecisionStore } = await import('../decisions/store.js');
      const store = await loadDecisionStore(root, { readOnly: true });
      supersedes = new Map(store.decisions.filter(d => typeof d.supersedes === 'string' && /^[0-9a-f]{8}$/.test(d.supersedes)).map(d => [d.id, d.supersedes!]));
    } catch { /* unreadable store: no supersession is named */ }
  }
  const items: string[] = [];
  const seen = new Set<string>();
  for (const e of entries) {
    const kind = e.from === null ? 'recorded' : e.to === 'rejected' ? 'rejected' : undefined;
    if (!kind || seen.has(`${kind}:${e.id}`)) continue;
    seen.add(`${kind}:${e.id}`);
    // What the record says, not a verdict: a draft can name the decision it means to supersede.
    const sup = kind === 'recorded' && supersedes.has(e.id) ? ` (its record names it as superseding ${supersedes.get(e.id)})` : '';
    items.push(`${kind} ${e.id} ${JSON.stringify(clean(e.title, 80))}${sup}`);
  }
  if (!items.length) return undefined;
  const more = items.length - MAX_DECISIONS;
  return `- Decisions: ${items.slice(0, MAX_DECISIONS).join('; ')}${more > 0 ? `; ${more} more` : ''}.`;
}

/** The memory line: remembered facts anchored in a file the commits changed that now read drifted or orphaned. */
async function memoryLine(root: string, committed: Set<string>, dirty: Set<string>, head: string): Promise<string | undefined> {
  const [{ loadMemoryStore }, { AnchorContext }, { memoryFreshness, isStaleRegionOnly }, { isWellFormedMemory }] = await Promise.all([
    import('../decisions/memory-store.js'),
    import('../decisions/anchor-adapter.js'),
    import('../decisions/anchor.js'),
    import('./mcp-handlers/memory-triggers.js'),
  ]);
  let notes;
  try {
    notes = (await loadMemoryStore(root, { readOnly: true })).memories.filter(isWellFormedMemory)
      .filter(m => !m.invalidatedAt && m.anchors.some(a => committed.has(a.filePath))
        // An uncommitted edit to any of its anchors could be what made it stale: not in the range.
        && !m.anchors.some(a => dirty.has(a.filePath)));
  } catch { return undefined; }
  if (!notes.length) return undefined;
  const ctx = AnchorContext.open(root);
  if (!ctx) return undefined;
  const stale: string[] = [];
  try {
    const view = ctx.freshnessView();
    for (const m of notes) {
      const f = memoryFreshness(m.anchors, view);
      if (f.freshness === 'fresh' || isStaleRegionOnly(f.verdicts)) continue;
      const symbol = m.anchors.find(a => a.symbolName)?.symbolName;
      stale.push(`${m.id}${symbol ? ` ${clean(symbol, 60)}` : ''} (${f.freshness})`);
    }
  } finally {
    ctx.close();
  }
  if (!stale.length) return undefined;
  const more = stale.length - MAX_MEMORIES;
  return `- Remembered facts anchored in files changed since then that read stale at ${head.slice(0, 12)}: ${stale.length} (${stale.slice(0, MAX_MEMORIES).join(', ')}${more > 0 ? `, ${more} more` : ''}); check them with recall.`;
}

/** The peer line: live board entries of other worktrees of this clone. */
async function peerLine(root: string): Promise<string | undefined> {
  const { readBoard } = await import('./footprint-board.js');
  const board = await readBoard(root);
  if (!board.live.length) return undefined;
  let mine = new Set<string>();
  try {
    const top = (await git(root, ['rev-parse', '--show-toplevel'])).trim();
    mine = new Set([top, realpathSync(top)]);
  } catch { return undefined; }
  const peers = board.live.filter(l => !mine.has(l.entry.worktree) && !mine.has(safeRealpath(l.entry.worktree)));
  if (!peers.length) return undefined;
  const branches = [...new Set(peers.map(p => clean(p.entry.branch, 60) || '(detached)'))].sort();
  const more = branches.length - MAX_BRANCHES;
  return `- Live peers on the board: ${peers.length} (${branches.slice(0, MAX_BRANCHES).join(', ')}${more > 0 ? `, ${more} more` : ''}).`;
}

function safeRealpath(p: string): string {
  try { return realpathSync(p); } catch { return p; }
}

/** The provenance of each fact line, from the prefixes this module writes. */
export function catchUpProvenance(lines: readonly string[]): ServedContentProvenance[] {
  const out = new Set<ServedContentProvenance>();
  for (const l of lines) {
    if (l.startsWith('- Changed:')) out.add('source-derived');
    else if (l.startsWith('- Decisions:') || l.startsWith('- Remembered facts')) out.add('local-unreviewed');
    else if (l.startsWith('- Live peers')) out.add('foreign-actor');
  }
  return [...out];
}

/**
 * The block as printed: the header, then the fact lines framed as untrusted data (they carry
 * repository and peer text: symbol names, decision titles, branch names). A lone not-assessed
 * line carries no such text.
 */
export function renderCatchUpBlock(lines: readonly string[]): string {
  if (lines.length <= 1) return lines.join('\n');
  // This module's own lines (the cut notice, a not-assessed line) carry no repository text: they
  // stay outside the frame, after it.
  const own = lines.slice(1).filter(l => OWN_LINES.some(re => re.test(l)));
  const facts = lines.slice(1).filter(l => !own.includes(l));
  const provenance = catchUpProvenance(facts);
  const framed = facts.length ? frameServedContent(facts.join('\n'), provenance.length ? provenance : 'local-unreviewed', 'session-catch-up') : '';
  return [lines[0], framed, ...own].filter(Boolean).join('\n');
}

/** The reasons the symbol line can be not assessed: fixed shapes, holding only commit hex and counts. */
const NOT_ASSESSED_REASONS = {
  unrecorded: 'the commit the index was built at is not recorded (`openlore analyze` records it)',
  otherCommit: (c: string) => `the index was built at ${c.slice(0, 12)}, not at HEAD (\`openlore analyze\` rebuilds it)`,
  workingTree: (n: number) => `${n} source path(s) in the working tree differ from HEAD, and the index is built from the working tree`,
  notMatching: 'the index does not match the working tree (`openlore analyze` rebuilds it)',
  unrecordedContent: 'the index does not record the content it was built from (`openlore analyze` records it)',
  unchecked: 'whether the index holds HEAD could not be checked',
} as const;

const OWN_LINES = [
  /^- \d+ catch-up line\(s\) cut \(token budget\)\.$/,
  /^- Changed symbols: not assessed; the commit the index was built at is not recorded \(`openlore analyze` records it\)\.$/,
  /^- Changed symbols: not assessed; the index was built at [0-9a-f]{12}, not at HEAD \(`openlore analyze` rebuilds it\)\.$/,
  /^- Changed symbols: not assessed; \d+ source path\(s\) in the working tree differ from HEAD, and the index is built from the working tree\.$/,
  /^- Changed symbols: not assessed; the index does not match the working tree \(`openlore analyze` rebuilds it\)\.$/,
  /^- Changed symbols: not assessed; the index does not record the content it was built from \(`openlore analyze` records it\)\.$/,
  /^- Changed symbols: not assessed; whether the index holds HEAD could not be checked\.$/,
];

/** The commit the index was last fully built at; undefined when unreadable or not recorded. */
function indexBuildCommit(root: string): string | undefined {
  const raw = readSmallRegularFile(join(root, OPENLORE_ANALYSIS_REL_PATH, ARTIFACT_FINGERPRINT), 256 * 1024);
  if (raw === undefined) return undefined;
  try {
    const v = JSON.parse(raw) as { commit?: unknown };
    return typeof v.commit === 'string' && COMMIT_RE.test(v.commit) ? v.commit : undefined;
  } catch { return undefined; }
}

/** A path the analyzer parses as code (a README, a lockfile, or a config file is not one). */
const isSource = (path: string): boolean => detectLanguage(path) !== 'unknown';

/**
 * Why the index cannot state tiers, fan-in, and memory verdicts for this range, or undefined when
 * it holds exactly HEAD: built at HEAD, its content fingerprint matches the working tree, and no
 * source path in the working tree (tracked or untracked) differs from HEAD. The analyzer and the
 * watcher index the working tree, so all three are needed.
 */
async function indexNotAtHead(root: string, head: string, dirty: Set<string>): Promise<string | undefined> {
  const commit = indexBuildCommit(root);
  if (!commit) return NOT_ASSESSED_REASONS.unrecorded;
  if (commit !== head) return NOT_ASSESSED_REASONS.otherCommit(commit);
  // The analyzer skips what `.gitignore` files ignore, not `.git/info/exclude` or a global
  // excludes file: list untracked paths by the same rule.
  const untracked = (await git(root, gitPathArgs('ls-files', '--others', '--exclude-per-directory=.gitignore', '-z'))).split('\0').filter(Boolean);
  const differing = [...dirty, ...untracked].filter(isSource).length;
  if (differing) return NOT_ASSESSED_REASONS.workingTree(differing);
  const { openloreIndexState } = await import('../../api/index-state.js');
  const state = await openloreIndexState({ rootPath: root });
  if (state.matchesWorkingTree) return undefined;
  return state.reason === 'fingerprint-mismatch' ? NOT_ASSESSED_REASONS.notMatching : NOT_ASSESSED_REASONS.unrecordedContent;
}

/**
 * The catch-up as printed now: the worker's lines plus the live peers read at this moment (the
 * board changes while a result waits). Peers are added only to a catch-up that has a change.
 */
export async function withLivePeers(root: string, lines: readonly string[]): Promise<string[]> {
  if (lines.length >= MAX_CATCH_UP_LINES) return [...lines];
  // Beside a fact only: a header with only this module's own lines has none.
  if (!lines.slice(1).some(l => !OWN_LINES.some(re => re.test(l)))) return [...lines];
  const peers = await orNothing(() => peerLine(root));
  return peers ? [...lines, peers] : [...lines];
}

/** One part that fails is left out; it never fails the catch-up. */
async function orNothing(work: () => Promise<string | undefined>): Promise<string | undefined> {
  try { return await work(); } catch { return undefined; }
}

/**
 * The catch-up since `mark` (the previous session's last write): at most 6 lines, or none. Never
 * throws.
 */
export async function renderCatchUp(root: string, mark: SessionMark | undefined): Promise<string[]> {
  try {
    if (!mark?.head || !COMMIT_RE.test(mark.head)) return [];
    const base = mark.head;
    const short = base.slice(0, 12);
    const check = await checkBase(root, base);
    if (!check) return [];
    if (!check.ok) {
      // The decision cursor is a ledger offset, not a commit: it stays exact without the base.
      const decisions = await orNothing(() => decisionLine(root, mark));
      return [`OpenLore catch-up since the last session: commits not assessed. HEAD was ${short} at its last hook, and ${check.reason}.`, ...(decisions ? [decisions] : [])];
    }
    let committed = new Set<string>();
    let dirty = new Set<string>();
    if (check.commits > 0) {
      [committed, dirty] = await Promise.all([changedPaths(root, [base, check.head]), changedPaths(root, ['HEAD'])]);
    }
    // Tiers, fan-in, and memory verdicts come from the index: only an index built at this HEAD, from
    // a clean tree, states them as facts about this range.
    // Only a range that changed source code can have changed symbols to name or assess.
    const ranged = check.commits > 0 && [...committed].some(isSource);
    // A check that fails says so; it never drops the other lines.
    const notAtHead = ranged ? await indexNotAtHead(root, check.head, dirty).catch(() => NOT_ASSESSED_REASONS.unchecked) : undefined;
    const [symbols, decisions, memories] = await Promise.all([
      !ranged ? undefined : !notAtHead ? orNothing(() => symbolLine(root, base, committed, dirty))
        : Promise.resolve(`- Changed symbols: not assessed; ${notAtHead}.`),
      orNothing(() => decisionLine(root, mark)),
      ranged && !notAtHead ? orNothing(() => memoryLine(root, committed, dirty, check.head)) : undefined,
    ]);
    const changes = [symbols, decisions, memories].filter((l): l is string => !!l);
    if (!changes.length) return [];
    // The commit count is as of HEAD now, named so a result printed prompts later stays exact.
    return [`OpenLore catch-up since the last session (HEAD was ${short} at its last hook; ${check.commits} commit(s) since, to ${check.head.slice(0, 12)}):`, ...changes];
  } catch {
    return [];
  }
}

/**
 * Fit the catch-up into `budget` (a predicate on the lines kept): drop fact lines from the end,
 * and say how many were cut. Returns [] when not even the header and the cut notice fit.
 */
export function fitCatchUp(lines: readonly string[], fits: (lines: string[]) => boolean): string[] {
  if (!lines.length || fits([...lines])) return [...lines];
  for (let keep = lines.length - 1; keep >= 1; keep--) {
    const cut = lines.length - keep;
    const out = [...lines.slice(0, keep), `- ${cut} catch-up line(s) cut (token budget).`];
    if (fits(out)) return out;
  }
  return [];
}
