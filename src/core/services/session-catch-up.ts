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
import { DECISIONS_LEDGER_FILE, OPENLORE_DECISIONS_SUBDIR, OPENLORE_DIR } from '../../constants.js';
import { sanitizeForTerminal } from '../../utils/misc.js';
import { gitPathArgs } from '../../utils/git-args.js';
import type { SessionMark } from './hook-session.js';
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
  return `- Changed: ${named.map(c => `${c.tier} ${clean(c.name, 80)} (${clean(c.file, 120)})`).join('; ')}${tail ? `; ${tail}` : ''}.`;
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
async function decisionLine(root: string, ledgerBytes: number | undefined): Promise<string | undefined> {
  if (ledgerBytes === undefined) return undefined;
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
async function memoryLine(root: string, committed: Set<string>, dirty: Set<string>): Promise<string | undefined> {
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
  return `- Remembered facts anchored in files changed since then that now read stale: ${stale.length} (${stale.slice(0, MAX_MEMORIES).join(', ')}${more > 0 ? `, ${more} more` : ''}); check them with recall.`;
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
  // The cut notice is this module's own text: it stays outside the frame.
  const cut = CUT_LINE.test(lines[lines.length - 1]) ? lines[lines.length - 1] : undefined;
  const facts = lines.slice(1, cut ? -1 : undefined);
  const provenance = catchUpProvenance(facts);
  const framed = facts.length ? frameServedContent(facts.join('\n'), provenance.length ? provenance : 'local-unreviewed', 'session-catch-up') : '';
  return [lines[0], framed, cut].filter(Boolean).join('\n');
}

const CUT_LINE = /^- \d+ catch-up line\(s\) cut \(token budget\)\.$/;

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
    if (!check.ok) return [`OpenLore catch-up since the last session: not assessed. HEAD was ${short} at its last hook, and ${check.reason}.`];
    let committed = new Set<string>();
    let dirty = new Set<string>();
    if (check.commits > 0) {
      [committed, dirty] = await Promise.all([changedPaths(root, [base, check.head]), changedPaths(root, ['HEAD'])]);
    }
    const [symbols, decisions, memories, peers] = await Promise.all([
      check.commits > 0 && committed.size ? orNothing(() => symbolLine(root, base, committed, dirty)) : undefined,
      orNothing(() => decisionLine(root, mark.ledgerBytes)),
      check.commits > 0 && committed.size ? orNothing(() => memoryLine(root, committed, dirty)) : undefined,
      orNothing(() => peerLine(root)),
    ]);
    const changes = [symbols, decisions, memories].filter((l): l is string => !!l);
    if (!changes.length) return [];
    // The commit count is as of HEAD now, named so a result printed prompts later stays exact.
    return [`OpenLore catch-up since the last session (HEAD was ${short} at its last hook; ${check.commits} commit(s) since, to ${check.head.slice(0, 12)}):`, ...changes, ...(peers ? [peers] : [])];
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
