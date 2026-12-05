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
import { join } from 'node:path';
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

/** The hash of a file that is there but could not be read: a path whose content is unknown. */
const UNREADABLE = 'unreadable';
/** The hash of a path git lists as dirty that is not in the working tree (a deletion). */
const ABSENT = 'absent';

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
}

/**
 * OpenLore's own bookkeeping, which it writes on every hook. A repository that does not ignore
 * `.openlore/` would otherwise see this hook's own session record as the agent's change, and no
 * stop would ever be quiet.
 */
function isOwnBookkeeping(path: string): boolean {
  return path === OPENLORE_DIR || path.startsWith(`${OPENLORE_DIR}/`);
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
async function hashFile(root: string, path: string): Promise<string> {
  try {
    const st = lstatSync(join(root, path));
    if (!st.isFile()) return ABSENT;
    if (st.size > MAX_HASH_BYTES) return `size:${st.size}:${Math.floor(st.mtimeMs)}`;
  } catch {
    return ABSENT;
  }
  const text = await readFileConfined(root, path, MAX_HASH_BYTES).catch(() => undefined);
  return text === undefined ? UNREADABLE : createHash('sha256').update(text).digest('hex');
}

/**
 * The content hash of each file git reports as dirty (tracked changes, staged changes, and
 * untracked files that are not ignored). `undefined` when git cannot be asked or the tree holds
 * more than {@link MAX_DIRTY_FILES} dirty paths: an incomplete snapshot would make an untouched
 * file look like this session's edit.
 */
export async function dirtySnapshot(root: string): Promise<DirtyRecord | undefined> {
  let paths: string[];
  try {
    const { stdout } = await execFileGit('git', ['status', '--porcelain=v1', '-z', '--untracked-files=all'], { cwd: root, maxBuffer: 64 * 1024 * 1024 });
    paths = [...new Set(porcelainPaths(String(stdout)))].filter(p => !isOwnBookkeeping(p));
  } catch {
    return undefined;
  }
  if (paths.length > MAX_DIRTY_FILES) return undefined;
  const out: DirtyRecord = {};
  for (const path of paths.sort()) out[path] = await hashFile(root, path);
  return out;
}

/** Repository-relative paths the commits in `range` touched; `undefined` when git cannot say. */
async function committedFiles(root: string, range: string): Promise<string[] | undefined> {
  try {
    const { stdout } = await execFileGit('git', gitPathArgs('diff', '-z', '--name-only', '--no-ext-diff', range), { cwd: root, maxBuffer: 64 * 1024 * 1024 });
    return String(stdout).split('\0').filter(Boolean);
  } catch {
    return undefined;
  }
}

/** How many commits `range` holds; `undefined` when git cannot say. */
async function commitCount(root: string, range: string): Promise<number | undefined> {
  try {
    const { stdout } = await execFileGit('git', ['rev-list', '--count', range], { cwd: root });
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
  for (const [path, hash] of Object.entries(now)) if (atStart[path] !== hash) files.add(path);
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
      for (const f of (await committedFiles(root, `${startHead}..${head}`)) ?? []) if (!isOwnBookkeeping(f)) files.add(f);
    }
  }
  const others = otherSessionsSince(root, opts.sessionId, opts.startedAt ?? 0);
  return { files: [...files].sort(), commits, ...(others ? { otherSessions: others } : {}) };
}

async function currentCommit(root: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFileGit('git', ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], { cwd: root });
    const sha = String(stdout).trim();
    return /^[0-9a-f]{40,64}$/.test(sha) ? sha : undefined;
  } catch {
    return undefined;
  }
}
