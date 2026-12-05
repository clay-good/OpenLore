/**
 * What THIS session changed (change: make-stop-quiet-and-fast, task 1.1).
 *
 * The stop used to compare the working tree with the session's start COMMIT, so a file that was
 * already dirty before the agent arrived looked like the agent's own work, and every stop re-read
 * and re-reported it. The session's first hook now records the content hash of each dirty file
 * instead, and the stop calls a file this session's own when its content differs from that record,
 * or when a commit since the start touched it.
 *
 * Content hashes, not tool calls: an edit made with `sed -i`, a `git apply`, or a generator counts
 * exactly like an edit through the harness's own tools. A file dirty before the session and
 * untouched in it does not count, and neither does one the session reverted to its recorded state.
 *
 * Nothing here decides what to report: it answers "did this session change anything, and what".
 * A failure returns `undefined` — not an empty set — so a caller never reads an unanswerable
 * question as "nothing changed".
 */

import { createHash } from 'node:crypto';
import { readdirSync, lstatSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { OPENLORE_DIR } from '../../constants.js';
import { readFileConfined } from '../../utils/path-confinement.js';
import { execFileGit } from '../../utils/git-exec.js';
import { gitPathArgs } from '../../utils/git-args.js';

/** The content hash of each file dirty at a moment, by repository-relative path. */
export type DirtyRecord = Record<string, string>;

/** Paths hashed in one snapshot; past it the snapshot is incomplete and decides nothing. */
export const MAX_DIRTY_FILES = 2000;
/** Bytes read per file when hashing; a larger file is hashed by its size and mtime instead. */
const MAX_HASH_BYTES = 4 * 1024 * 1024;

/**
 * Bytes read across one whole snapshot. Past it the remaining paths are recorded as unknown, which
 * counts them as changed: a tree of a few hundred large dirty files must not cost the stop seconds
 * (round 1 review).
 */
const MAX_SNAPSHOT_BYTES = 32 * 1024 * 1024;

/** Time one git call in here may take: a cold or network-mounted tree must not stall a hook. */
const GIT_MS = 5_000;

/** The hash of a file that is there but could not be read: a path whose content is unknown. */
const UNREADABLE = 'unreadable';
/** The hash of a path git lists as dirty that is not in the working tree (a deletion). */
const ABSENT = 'absent';
/**
 * The hash of a submodule pointer. It is a stable value, so the path compares equal to itself and
 * a dirty submodule is not reported as a change at every stop. Whether the submodule's own
 * contents moved is a question about another repository, which this record does not answer.
 */
const GITLINK = 'gitlink';

/** What this session changed. */
export interface SessionChanges {
  /** Repository-relative paths whose content differs from the session's start record. */
  files: string[];
  /** Commits made since the session started. */
  commits: number;
  /**
   * Another session wrote a hook record in this worktree while this one ran, so an edit cannot be
   * attributed to one of them. Its edits count as this session's changes.
   */
  otherSessions?: number;
  /**
   * Files that were already dirty when the session started and whose content has not moved since.
   * These are the ONLY files whose findings are not this session's business: a file the session
   * never touched but that was clean at the start can still hold a finding its change caused
   * (a deleted module's importer, a call site of a changed schema), so it is never in this set.
   */
  preexisting: string[];
}

/**
 * OpenLore's own bookkeeping, which it writes on every hook. A repository that does not ignore
 * `.openlore/` would otherwise see this hook's own session record as the agent's change, and no
 * stop would ever be quiet.
 */
function isOwnBookkeeping(path: string): boolean {
  // git reports paths from the REPOSITORY root, which may sit above the project root, so the
  // directory can appear with a prefix (`packages/app/.openlore/…`). Any segment matches.
  return path === OPENLORE_DIR || path.startsWith(`${OPENLORE_DIR}/`)
    || path.includes(`/${OPENLORE_DIR}/`) || path.endsWith(`/${OPENLORE_DIR}`);
}

/** A git-reported path; `-z` porcelain gives a rename as `XY new\0old`. */
function porcelainPaths(stdout: string): string[] {
  const out: string[] = [];
  const records = stdout.split('\0');
  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    if (record.length < 4) continue;
    const xy = record.slice(0, 2);
    out.push(record.slice(3));
    // A rename or copy carries its source path in the NEXT NUL-separated field, which is a bare
    // path and would otherwise be read as a malformed record (or, worse, be skipped silently).
    if (xy.includes('R') || xy.includes('C')) {
      const from = records[++i];
      if (from) out.push(from);
    }
  }
  return out;
}

/** A stable hash of one file's content; its size and mtime when it is too large to read. */
async function hashFile(root: string, path: string, budget?: { left: number }): Promise<string> {
  let size: number;
  let mtime: number;
  try {
    const st = lstatSync(join(root, path));
    // A directory git lists as dirty is a submodule pointer (a gitlink), not content this record
    // can hash. Recording it as absent made it differ from itself at every stop, so no session in
    // a repository with a dirty submodule ever had a quiet stop (round 3 review).
    if (st.isDirectory()) return GITLINK;
    if (!st.isFile()) return ABSENT;
    size = st.size;
    mtime = Math.floor(st.mtimeMs);
    if (st.size > MAX_HASH_BYTES) return `size:${size}:${mtime}`;
  } catch {
    return ABSENT;
  }
  // Past the snapshot's read budget nothing more is read. UNREADABLE is the honest answer: it
  // never compares equal to anything, so those paths count as changed.
  if (budget && budget.left <= 0) return UNREADABLE;
  if (budget) budget.left -= size;
  const text = await readFileConfined(root, path, MAX_HASH_BYTES).catch(() => undefined);
  // The size is part of the hash: the read decodes as text, so two different byte strings of the
  // same length could otherwise decode to the same string and read as unchanged.
  return text === undefined ? UNREADABLE : createHash('sha256').update(`${size}\0`).update(text).digest('hex');
}

/**
 * The repository's own root. `git status --porcelain` always reports paths relative to it, never
 * to the directory git ran in, so in a monorepo analyzed at `packages/app` every reported path
 * carries the `packages/app/` prefix and must be resolved against this directory. Resolving them
 * against the project root instead made every dirty path read as absent, so no file was ever
 * pre-existing, no stop was ever quiet, and somebody else's change was handed back as the
 * agent's (round 2 review).
 */
async function repositoryRoot(root: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFileGit('git', ['rev-parse', '--show-toplevel'], { cwd: root, timeout: GIT_MS });
    // git prints a POSIX path even on Windows (`D:/a/repo`). `resolve` makes it the platform's own
    // spelling, which path confinement and `join` both need: without it every read was refused and
    // every dirty path read as unreadable, so nothing was ever pre-existing on Windows.
    const top = String(stdout).trim();
    return top ? resolve(top) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The content hash of each file git reports as dirty (tracked changes, staged changes, and
 * untracked files that are not ignored). `undefined` when git cannot be asked or the tree holds
 * more than {@link MAX_DIRTY_FILES} dirty paths: an incomplete snapshot would make an untouched
 * file look like this session's edit.
 *
 * Both the keys and the hashes are the repository's, not the project's: a caller that compares a
 * record against a project-relative path must strip the project's prefix itself.
 */
export async function dirtySnapshot(root: string): Promise<DirtyRecord | undefined> {
  const repo = await repositoryRoot(root);
  // Not a git work tree, or git could not be asked: nothing can be attributed.
  if (!repo) return undefined;
  let paths: string[];
  try {
    const { stdout } = await execFileGit('git', ['status', '--porcelain=v1', '-z', '--untracked-files=all'], { cwd: root, maxBuffer: 64 * 1024 * 1024, timeout: GIT_MS });
    paths = [...new Set(porcelainPaths(String(stdout)))].filter(p => !isOwnBookkeeping(p));
  } catch {
    return undefined;
  }
  if (paths.length > MAX_DIRTY_FILES) return undefined;
  const out: DirtyRecord = {};
  const budget = { left: MAX_SNAPSHOT_BYTES };
  for (const path of paths.sort()) out[path] = await hashFile(repo, path, budget);
  return out;
}

/** Repository-relative paths the commits in `range` touched; `undefined` when git cannot say. */
async function committedFiles(root: string, range: string): Promise<string[] | undefined> {
  try {
    const { stdout } = await execFileGit('git', gitPathArgs('diff', '-z', '--name-only', '--no-ext-diff', range), { cwd: root, maxBuffer: 64 * 1024 * 1024, timeout: GIT_MS });
    return String(stdout).split('\0').filter(Boolean);
  } catch {
    return undefined;
  }
}

/** How many commits `range` holds; `undefined` when git cannot say. */
async function commitCount(root: string, range: string): Promise<number | undefined> {
  try {
    const { stdout } = await execFileGit('git', ['rev-list', '--count', range], { cwd: root, timeout: GIT_MS });
    const n = Number(String(stdout).trim());
    return Number.isSafeInteger(n) && n >= 0 ? n : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Other sessions that wrote a hook record in this worktree since `since`. Their edits cannot be
 * told from this session's, so they are disclosed rather than attributed.
 */
export function otherSessionsSince(root: string, sessionId: string | undefined, since: number): number {
  const dir = join(root, OPENLORE_DIR, 'session-ledger', 'hook-delivered');
  const own = sessionId ? `${createHash('sha256').update(sessionId).digest('hex').slice(0, 24)}.json` : '';
  try {
    return readdirSync(dir).filter(name => {
      if (name === own || !/^[0-9a-f]{24}\.json$/.test(name)) return false;
      try { return lstatSync(join(dir, name)).mtimeMs >= since; } catch { return false; }
    }).length;
  } catch {
    return 0;
  }
}

/**
 * What this session changed, against the record its first hook took.
 *
 * `atStart` is that record; `undefined` (a session whose first hook could not take one) means
 * nothing can be attributed, so the answer is `undefined`. `startHead` is the commit the session
 * started from, for the commits it made since.
 */
export async function sessionChanges(
  root: string,
  atStart: DirtyRecord | undefined,
  startHead?: string,
  opts: { sessionId?: string; startedAt?: number } = {},
): Promise<SessionChanges | undefined> {
  if (!atStart) return undefined;
  const now = await dirtySnapshot(root);
  if (!now) return undefined;
  const files = new Set<string>();
  // An unknown on either side (unreadable, or a path that is not a file in the working tree) is
  // NOT a hash: two unknowns are no proof the content is the same, so the path counts as changed.
  const unknown = (h: string | undefined) => h === UNREADABLE || h === ABSENT;
  for (const [path, hash] of Object.entries(now)) {
    if (unknown(hash) || unknown(atStart[path]) || atStart[path] !== hash) files.add(path);
  }
  // A path dirty at the start that git no longer reports: it was committed or reverted. Either way
  // its content is no longer what the record holds, so it is this session's change.
  for (const path of Object.keys(atStart)) if (!(path in now) && !isOwnBookkeeping(path)) files.add(path);

  let commits = 0;
  if (startHead) {
    const head = await currentCommit(root);
    if (head && head !== startHead) {
      const n = await commitCount(root, `${startHead}..${head}`);
      // A HEAD that moved in a way git cannot count (a reset to an unrelated commit) is still a
      // move: the files are read below, and the count is left at the one commit we can prove.
      commits = n ?? 1;
      const committed = await committedFiles(root, `${startHead}..${head}`);
      // git could not list what those commits touched (an unborn start commit, a reset to an
      // unrelated history, a transient failure). Those files are then NOT KNOWN, and an empty list
      // would read as "no file changed": the whole answer is withheld instead.
      if (committed === undefined) return undefined;
      for (const f of committed) if (!isOwnBookkeeping(f)) files.add(f);
    }
  }
  const preexisting = Object.keys(atStart).filter(p => !files.has(p) && p in now).sort();
  const others = otherSessionsSince(root, opts.sessionId, opts.startedAt ?? 0);
  return { files: [...files].sort(), commits, preexisting, ...(others ? { otherSessions: others } : {}) };
}

async function currentCommit(root: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFileGit('git', ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], { cwd: root, timeout: GIT_MS });
    const sha = String(stdout).trim();
    return /^[0-9a-f]{40,64}$/.test(sha) ? sha : undefined;
  } catch {
    return undefined;
  }
}
