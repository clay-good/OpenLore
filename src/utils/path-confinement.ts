/**
 * Path confinement for values that came from an analyzed repository.
 *
 * OpenLore reads repositories it does not trust (SECURITY.md scopes exactly that),
 * and two of the values it acts on are attacker-authored: `openspecPath` in the
 * committed `.openlore/config.json`, and the layout of `openspec/` itself — a repo
 * can commit a SYMLINK there, and git will check it out. Neither may be allowed to
 * redirect a read or a write outside the project root.
 *
 * These primitives live in a leaf module (no OpenLore imports) because the sites
 * that need them span the MCP handlers, the CLI, the decision syncer and the
 * analyzer; a shared guard that only one face can import is how the drift that
 * motivated this file happened in the first place.
 */

import {
  closeSync,
  constants,
  mkdirSync,
  openSync,
  realpathSync,
  lstatSync,
  readlinkSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  type Stats,
} from 'node:fs';
import { link, lstat, mkdir, open, realpath, rename, stat, unlink } from 'node:fs/promises';
import { basename, dirname, join, parse, relative, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';

/** Upper bound on a symlink chain, so a cycle cannot spin the resolver. */
const MAX_SYMLINK_HOPS = 64;
const MAX_RECOVERY_JOURNAL_BYTES = 4 * 1024;
import { OPENLORE_ANALYSIS_SUBDIR, OPENLORE_DIR, OPENSPEC_DIR } from '../constants.js';
import { noteRepoContentWritten } from '../core/services/provenance-request.js';

/**
 * The canonical (symlink-resolved) path of `p`, or — when `p` does not exist (a
 * write target) — the canonical path of its nearest existing ancestor. Used to
 * confine on the REAL filesystem location rather than the lexical path.
 */
export function realPathOrNearestExisting(p: string): string {
  let cur = p;
  // Bounds a symlink chain (including a cycle) so this can never spin.
  for (let hops = 0; hops < MAX_SYMLINK_HOPS; hops++) {
    try {
      return realpathSync(cur);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;

      // ENOENT means one of two very different things, and conflating them is a
      // confinement hole: either `cur` genuinely does not exist (walk up to the
      // nearest existing ancestor, which is what a write target needs), or `cur`
      // IS a symlink whose TARGET does not exist. In the second case `realpath`
      // fails but `writeFile` still follows the link and creates the file at the
      // target — so a repo committing `openspec/specs/d/spec.md -> ~/.zshenv`
      // would be confined against its in-root PARENT and pass. Resolve the link
      // ourselves and keep confining on where the write would actually land.
      try {
        if (lstatSync(cur).isSymbolicLink()) {
          // Resolve the target against the link's REAL directory, not its lexical
          // one. `readlink` is relative to where the link actually lives, so with
          // `root/self -> .` the path `root/self/M` has lexical dirname `root/self`
          // — and a target of `../evil` then resolves to the in-root `root/evil`
          // while the kernel resolves it from the real dir to `<outside>/evil`.
          // That difference is an escape, and it is in the ALLOW direction.
          const target = resolve(realpathSync(dirname(cur)), readlinkSync(cur));
          if (target !== cur) {
            cur = target;
            continue;
          }
        }
      } catch {
        // lstat (or the parent realpath) failed — `cur` is genuinely absent, or its
        // parent is unresolvable; fall through to the ancestor walk.
      }

      const parent = dirname(cur);
      if (parent === cur) return cur; // reached filesystem root
      cur = parent;
    }
  }
  // Hop budget exhausted. Returning `cur` here would hand back a path that was never
  // canonicalized, and the caller's `startsWith(realRoot)` check would then pass it —
  // fail-open, on input an attacker chooses the depth of. Refuse instead.
  throw new Error(`Path escape blocked: exceeded ${MAX_SYMLINK_HOPS} link/ancestor hops resolving "${p}"`);
}

/**
 * Resolve a user-supplied relative file path against a validated project root and
 * ensure the result stays within that root — by BOTH a lexical check (cheap, blocks
 * `../` traversal) AND a canonical, symlink-resolved check (mcp-security:
 * Symlink-Aware Path Confinement). The canonical check defeats an in-root symlink
 * that points outside the root: confinement is enforced on the real path of the
 * target where it exists, and on the real path of its nearest existing ancestor
 * where it does not (so a not-yet-created write target is confined too).
 */
export function safeJoin(absDir: string, filePath: string): string {
  const resolved = resolve(absDir, filePath);
  if (!resolved.startsWith(absDir + sep) && resolved !== absDir) {
    throw new Error(`Path traversal blocked: "${filePath}" resolves outside project directory`);
  }
  // Canonical (symlink-aware) confinement: compare the target's real location against
  // the root's.
  let realRoot: string;
  try {
    realRoot = realpathSync(absDir);
  } catch (err) {
    // A root that does not exist is a caller error, not an attack — nothing can be
    // inside it, and an embedding host may legitimately pass one (a path it is about
    // to create, or a mocked filesystem). The lexical check above is then the whole
    // answer. Any OTHER failure to resolve the root (EACCES, ELOOP, ENAMETOOLONG) is
    // a condition an attacker can arrange, so it fails closed below.
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return resolved;
    throw new Error(
      `Path escape blocked: project root "${absDir}" could not be canonically resolved (${err instanceof Error ? err.message : String(err)})`,
      { cause: err },
    );
  }

  let realTarget: string;
  try {
    realTarget = realPathOrNearestExisting(resolved);
  } catch (err) {
    // FAIL CLOSED. This used to swallow everything that was not a "Path escape
    // blocked" error and return the lexically-checked path, so a symlink cycle
    // (ELOOP) or an unreadable parent (EACCES) skipped the canonical check entirely
    // and the path was ALLOWED. "We could not verify" is not "it is inside the root".
    if (err instanceof Error && err.message.startsWith('Path escape blocked')) throw err;
    throw new Error(
      `Path escape blocked: "${filePath}" could not be canonically resolved (${err instanceof Error ? err.message : String(err)})`,
      { cause: err },
    );
  }

  if (realTarget !== realRoot && !realTarget.startsWith(realRoot + sep)) {
    throw new Error(`Path escape blocked: "${filePath}" canonicalizes outside the project directory`);
  }
  return resolved;
}

/** `.openlore` directories that many readers join by name without a per-file check. */
const REPO_STATE_DIRS = [OPENLORE_DIR, join(OPENLORE_DIR, OPENLORE_ANALYSIS_SUBDIR), join(OPENLORE_DIR, 'runtime')];

/**
 * Refuse a repository whose `.openlore`, `.openlore/analysis` or `.openlore/runtime` is a
 * committed symlink that leaves the repository. Readers join artifact names onto these
 * directories, so one such link would serve another repository's index as this one's and let
 * the watcher write into it. Throws `Path escape blocked`; an absent directory passes.
 */
export function assertRepoStateDirsConfined(absRoot: string): void {
  const root = resolve(absRoot);
  for (const rel of REPO_STATE_DIRS) safeJoin(root, rel);
}

/**
 * Refuse a state file (the graph store) that a repository has redirected: a symlink at the file
 * itself, or, in the standard `<root>/.openlore/analysis/` layout, a directory link that leaves
 * the root. SQLite follows a link on open and creates a missing target, so this must run before
 * the open. An operator-chosen output directory outside that layout has no root to confine to.
 */
export function assertStateFileNotRedirected(absPath: string): void {
  const target = resolve(absPath);
  let isLink = false;
  try {
    isLink = lstatSync(target).isSymbolicLink();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  if (isLink) throw new Error(`Path escape blocked: "${basename(target)}" is a symbolic link`);
  const analysisDir = dirname(target);
  const stateDir = dirname(analysisDir);
  if (basename(analysisDir) === OPENLORE_ANALYSIS_SUBDIR && basename(stateDir) === OPENLORE_DIR) {
    safeJoin(dirname(stateDir), join(OPENLORE_DIR, OPENLORE_ANALYSIS_SUBDIR));
  }
}

function sameFile(
  left: Pick<Stats, 'dev' | 'ino'>,
  right: Pick<Stats, 'dev' | 'ino'>,
): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

/** Detect actual symlink components without treating Windows short names as links. */
function hasSymlinkComponent(filePath: string): boolean {
  const absolute = resolve(filePath);
  const { root } = parse(absolute);
  let current = root;
  for (const component of absolute.slice(root.length).split(sep).filter(Boolean)) {
    current = join(current, component);
    if (lstatSync(current).isSymbolicLink()) return true;
  }
  return false;
}

/**
 * Read a repository file through one descriptor and disclose its contents only while
 * that descriptor still names the canonically confined file. The repeated identity
 * check closes the `safeJoin` -> `readFile` swap window for artifact-derived paths:
 * replacing the file or one of its parent directories makes the read fail closed.
 */
export async function readFileConfined(
  absDir: string,
  filePath: string,
  maxBytes?: number,
  rejectSymlinkPath = false,
  fatalUtf8 = false,
): Promise<string> {
  return (await readFileConfinedWithStat(absDir, filePath, maxBytes, rejectSymlinkPath, fatalUtf8)).content;
}

export interface ConfinedFileRead {
  content: string;
  /** Metadata captured from the same open descriptor after the read completed. */
  stat: Stats;
}

/**
 * The freshness-aware form of {@link readFileConfined}. Content and metadata come
 * from one descriptor, and neither is returned if that file or its name changes
 * during the read.
 */
export async function readFileConfinedWithStat(
  absDir: string,
  filePath: string,
  maxBytes?: number,
  rejectSymlinkPath = false,
  fatalUtf8 = false,
): Promise<ConfinedFileRead> {
  const lexicalPath = safeJoin(absDir, filePath);
  const canonicalRoot = await realpath(absDir);
  const canonicalPath = await realpath(lexicalPath);
  safeJoin(canonicalRoot, canonicalPath);
  if (rejectSymlinkPath && hasSymlinkComponent(lexicalPath)) {
    throw new Error(`Path escape blocked: symbolic-link path component in "${filePath}"`);
  }

  // `O_NONBLOCK` is what makes the regular-file guard below reachable at all: opening a FIFO with no
  // writer blocks in the kernel forever, on a libuv threadpool thread that never comes back — four
  // of them stall every filesystem operation in the process. The flag has no effect on a regular
  // file, so the honest "not a regular file" refusal still happens one line later.
  const handle = await open(canonicalPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = await handle.stat();
    if (!opened.isFile()) throw new Error(`Confined read requires a regular file: "${filePath}"`);
    if (maxBytes !== undefined && opened.size > maxBytes) {
      throw new Error(`Confined read exceeds byte limit (${maxBytes}): "${filePath}"`);
    }

    const verifyIdentity = async (descriptorStat: Stats): Promise<void> => {
      const currentCanonicalPath = await realpath(canonicalPath);
      safeJoin(canonicalRoot, currentCanonicalPath);
      if (
        rejectSymlinkPath &&
        (currentCanonicalPath !== canonicalPath || hasSymlinkComponent(lexicalPath))
      ) {
        throw new Error(`Confined read target changed during access: "${filePath}"`);
      }
      const current = await stat(currentCanonicalPath);
      if (
        !current.isFile()
        || !sameFile(descriptorStat, current)
        || current.size !== descriptorStat.size
        || current.mtimeMs !== descriptorStat.mtimeMs
        || current.ctimeMs !== descriptorStat.ctimeMs
      ) {
        throw new Error(`Confined read target changed during access: "${filePath}"`);
      }
    };

    await verifyIdentity(opened);
    const bytes = await handle.readFile();
    const afterRead = await handle.stat();
    if (
      !sameFile(opened, afterRead)
      || afterRead.size !== opened.size
      || afterRead.mtimeMs !== opened.mtimeMs
      || afterRead.ctimeMs !== opened.ctimeMs
      || bytes.length !== opened.size
    ) {
      throw new Error(`Confined read target changed during access: "${filePath}"`);
    }
    await verifyIdentity(afterRead);
    return {
      content: fatalUtf8
        ? new TextDecoder('utf-8', { fatal: true }).decode(bytes)
        : bytes.toString('utf-8'),
      stat: afterRead,
    };
  } finally {
    await handle.close();
  }
}

/**
 * True when `absPath` stays inside `absRoot` both lexically and canonically.
 *
 * The predicate form of {@link safeJoin}, for the walkers that enumerate paths
 * themselves (a `readdir` of `openspec/specs`) rather than joining a caller's
 * string: they need to DROP an escaping entry and carry on, not abort the walk.
 */
export function isConfinedPath(absRoot: string, absPath: string): boolean {
  try {
    safeJoin(resolve(absRoot), absPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Recover an interrupted expected-identity publication. Callers must serialize
 * this target with the same advisory lock used for the corresponding write.
 */
export async function recoverConfinedAtomicWriteFile(
  absRoot: string,
  absPath: string,
  recoveryJournalPath: string,
): Promise<void> {
  const lexicalRoot = resolve(absRoot);
  const canonicalRoot = await realpath(lexicalRoot);
  const requested = resolve(absPath);
  const base = requested === canonicalRoot || requested.startsWith(canonicalRoot + sep)
    ? canonicalRoot
    : lexicalRoot;
  const target = safeJoin(base, relative(base, requested));
  // A first publication has no journal and its parent may not exist yet. Open
  // with O_NOFOLLOW and inspect the opened handle so a path swap cannot replace
  // the journal between a separate lstat and open.
  const parent = dirname(target);
  const expectedParent = resolve(canonicalRoot, relative(base, parent));

  let journal: { guard?: unknown };
  let canonicalParent: string;
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(recoveryJournalPath, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  try {
    canonicalParent = await realpath(parent);
    if (canonicalParent !== expectedParent) {
      throw new Error(`Path escape blocked: symbolic-link path component in "${target}"`);
    }
    const info = await handle.stat();
    if (!info.isFile()) throw new Error(`Confined write recovery journal is not a regular file: "${recoveryJournalPath}"`);
    const buffer = Buffer.alloc(MAX_RECOVERY_JOURNAL_BYTES + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > MAX_RECOVERY_JOURNAL_BYTES) {
      throw new Error(`Confined write recovery journal is too large: "${recoveryJournalPath}"`);
    }
    journal = JSON.parse(buffer.subarray(0, bytesRead).toString('utf-8')) as { guard?: unknown };
  } finally {
    await handle.close();
  }

  const prefix = `.${basename(target)}.openlore-cas-backup.`;
  const uuidSuffix = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  if (typeof journal.guard !== 'string'
      || !journal.guard.startsWith(prefix)
      || !uuidSuffix.test(journal.guard.slice(prefix.length))) {
    throw new Error(`Confined write recovery journal is invalid for "${target}"`);
  }
  const guard = resolve(canonicalParent, journal.guard);
  let guardExists = false;
  try { guardExists = (await lstat(guard)).isFile(); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (!guardExists) {
    await unlink(recoveryJournalPath);
    return;
  }

  let targetExists = false;
  try { targetExists = (await lstat(target)).isFile(); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (!targetExists) await link(guard, target);
  await unlink(guard);
  await unlink(recoveryJournalPath);
}

/**
 * Synchronously and atomically replace a file under `absRoot` without following a repository
 * symlink. The target must stay inside the root after symlink resolution (`safeJoin`), and the
 * temp file is a fresh, unpredictable name opened with `O_CREAT|O_EXCL|O_NOFOLLOW`, so a committed
 * link at the temp path or at any parent directory cannot redirect the write. The rename replaces a
 * link at the target itself; it does not follow it. Throws `Path escape blocked` on a refusal.
 * For small sync writers (federation registry, panic state); async callers use
 * `confinedAtomicWriteFile`.
 */
export function confinedAtomicWriteFileSync(absRoot: string, absPath: string, data: string): void {
  const root = resolve(absRoot);
  const target = safeJoin(root, relative(root, resolve(absPath)));
  mkdirSync(dirname(target), { recursive: true });
  // Re-check after mkdir: the parent must still resolve inside the root.
  safeJoin(root, relative(root, dirname(target)));
  const tmp = join(dirname(target), `.${basename(target)}.${process.pid}.${randomUUID()}.tmp`);
  let renamed = false;
  try {
    const fd = openSync(tmp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0), 0o666);
    try {
      writeFileSync(fd, data, 'utf-8');
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, target);
    renamed = true;
  } finally {
    if (!renamed) {
      try { unlinkSync(tmp); } catch { /* temp may not exist */ }
    }
  }
}

/** Atomically replace a repository file without following any repository symlink. */
export async function confinedAtomicWriteFile(
  absRoot: string,
  absPath: string,
  data: string,
  options: {
    mode?: number;
    /** Remove the captured existing file instead of publishing data. Requires the target lock and recovery journal. */
    removeIfUnchanged?: boolean;
    preserveMode?: boolean;
    /** Publish only if the target still has this identity; null means it must remain absent. */
    expectedIdentity?: Pick<Stats, 'dev' | 'ino' | 'size' | 'mtimeMs' | 'ctimeMs' | 'mode'> | null;
    /** Exact bytes read with expectedIdentity, for the decisive post-rename comparison. */
    expectedContent?: string;
    /** Trusted, lock-bound journal used to recover an interrupted guarded publication. */
    recoveryJournalPath?: string;
  } = {},
): Promise<void> {
  if (options.removeIfUnchanged && (!options.expectedIdentity || options.expectedContent === undefined || !options.recoveryJournalPath)) throw new Error('Checked removal requires an existing snapshot and lock-bound recovery journal');
  // Repository content is about to change, so any provenance snapshot this request already read
  // describes a state the repository no longer has. Dropping it here — at one of the two atomic-write
  // funnels, which carry the spec, ADR and index writes a request makes — is what stops a request
  // that writes a spec or an ADR and then asks about it from being told its own fresh, unreviewed
  // bytes are `reviewed-corpus` (change: bound-orient-git-work). Writes that bypass both funnels
  // call this themselves; a write that reaches neither is the disclosed limit. A no-op outside a
  // request scope.
  noteRepoContentWritten();
  try {
    await confinedAtomicWriteFileBody(absRoot, absPath, data, options);
  } finally {
    // AND once the rename has landed: see `atomicWriteFile` for the window the head call alone
    // leaves open.
    noteRepoContentWritten();
  }
}

async function confinedAtomicWriteFileBody(
  absRoot: string,
  absPath: string,
  data: string,
  options: {
    mode?: number;
    /** Remove the captured existing file instead of publishing data. Requires the target lock and recovery journal. */
    removeIfUnchanged?: boolean;
    preserveMode?: boolean;
    /** Publish only if the target still has this identity; null means it must remain absent. */
    expectedIdentity?: Pick<Stats, 'dev' | 'ino' | 'size' | 'mtimeMs' | 'ctimeMs' | 'mode'> | null;
    /** Exact bytes read with expectedIdentity, for the decisive post-rename comparison. */
    expectedContent?: string;
    /** Trusted, lock-bound journal used to recover an interrupted guarded publication. */
    recoveryJournalPath?: string;
  },
): Promise<void> {
  const lexicalRoot = resolve(absRoot);
  const canonicalRoot = await realpath(lexicalRoot);
  const requested = resolve(absPath);
  const base = requested === canonicalRoot || requested.startsWith(canonicalRoot + sep)
    ? canonicalRoot
    : lexicalRoot;
  const target = safeJoin(base, relative(base, requested));
  const parent = dirname(target);
  await mkdir(parent, { recursive: true });

  const expectedParent = resolve(canonicalRoot, relative(base, parent));
  const canonicalParent = await realpath(parent);
  if (canonicalParent !== expectedParent) {
    throw new Error(`Path escape blocked: symbolic-link path component in "${target}"`);
  }

  const assertExpectedIdentity = async (): Promise<Stats | undefined> => {
    let current: Stats | undefined;
    try { current = await lstat(target); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (options.expectedIdentity === undefined) return current;
    if (options.expectedIdentity === null) {
      if (current) throw new Error(`Confined write conflict: target was created after it was read: "${target}"`);
      return current;
    }
    if (!current
        || !current.isFile()
        || !sameFile(options.expectedIdentity, current)
        || current.size !== options.expectedIdentity.size
        || current.mtimeMs !== options.expectedIdentity.mtimeMs
        || current.ctimeMs !== options.expectedIdentity.ctimeMs) {
      throw new Error(`Confined write conflict: target changed after it was read: "${target}"`);
    }
    return current;
  };

  let existingMode: number | undefined;
  try {
    const existing = await assertExpectedIdentity();
    if (!existing) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new Error(`Path escape blocked: write target is not a regular file: "${target}"`);
    }
    existingMode = existing.mode & 0o777;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }

  const mode = options.preserveMode && existingMode !== undefined
    ? existingMode
    : (options.mode ?? 0o666);
  const temp = resolve(canonicalParent, `.${basename(target)}.${process.pid}.${randomUUID()}.tmp`);
  let published = false;
  let recoveryPending = false;
  try {
    const handle = await open(
      temp,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
      mode,
    );
    try {
      await handle.writeFile(data, 'utf-8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (await realpath(parent) !== canonicalParent) {
      throw new Error(`Path escape blocked: write parent changed during publication: "${target}"`);
    }
    if (options.expectedIdentity !== undefined) {
      if (options.expectedIdentity === null) {
        try {
          await link(temp, target); // atomic no-replace publication
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
            throw new Error(`Confined write conflict: target was created after it was read: "${target}"`, { cause: error });
          }
          throw error;
        }
        published = true;
        await unlink(temp).catch(() => {});
        return;
      }

      // POSIX rename has no portable compare-and-swap form. Move the current
      // target to a guarded sibling atomically, verify the captured inode, then
      // publish with hard-link no-replace. A concurrent external create wins;
      // OpenLore never overwrites it. The unique guard avoids colliding with a
      // user file; callers serialize and recover this target with a settings lock.
      const guard = resolve(canonicalParent, `.${basename(target)}.openlore-cas-backup.${randomUUID()}`);
      if (options.recoveryJournalPath) {
        const journalTemp = `${options.recoveryJournalPath}.${process.pid}.${randomUUID()}.tmp`;
        try {
          const journalHandle = await open(
            journalTemp,
            constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
            0o600,
          );
          try {
            await journalHandle.writeFile(JSON.stringify({ guard: basename(guard) }), 'utf-8');
            await journalHandle.sync();
          } finally {
            await journalHandle.close();
          }
          // The lock-bound final pathname is either absent or points at a fully
          // written journal. A crash during the temp write leaves only an inert,
          // uniquely named temp file and cannot poison future recovery.
          await link(journalTemp, options.recoveryJournalPath);
        } finally {
          await unlink(journalTemp).catch(() => {});
        }
      }
      const restoreGuard = async (): Promise<void> => {
        try { await link(guard, target); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        }
        await unlink(guard).catch(() => {});
        recoveryPending = false;
      };
      try {
        await rename(target, guard);
        recoveryPending = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          throw new Error(`Confined write conflict: target changed after it was read: "${target}"`, { cause: error });
        }
        throw error;
      }
      const capturedHandle = await open(guard, constants.O_RDONLY | constants.O_NOFOLLOW);
      let captured: Stats;
      let capturedAfterRead: Stats;
      let capturedContent: string | undefined;
      try {
        captured = await capturedHandle.stat();
        if (options.expectedContent !== undefined) capturedContent = await capturedHandle.readFile('utf-8');
        capturedAfterRead = await capturedHandle.stat();
      } finally {
        await capturedHandle.close();
      }
      if (!captured.isFile()
          || !sameFile(captured, capturedAfterRead)
          || captured.size !== capturedAfterRead.size
          || captured.mtimeMs !== capturedAfterRead.mtimeMs
          || captured.ctimeMs !== capturedAfterRead.ctimeMs
          || captured.mode !== capturedAfterRead.mode
          || !sameFile(options.expectedIdentity, captured)
          || captured.size !== options.expectedIdentity.size
          || captured.mtimeMs !== options.expectedIdentity.mtimeMs
          || captured.mode !== options.expectedIdentity.mode
          || capturedContent !== options.expectedContent) {
        await restoreGuard();
        throw new Error(`Confined write conflict: target changed after it was read: "${target}"`);
      }
      try {
        if (!options.removeIfUnchanged) await link(temp, target); // atomic no-replace; preserves any external writer
      } catch (error) {
        await restoreGuard();
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
          throw new Error(`Confined write conflict: target changed during publication: "${target}"`, { cause: error });
        }
        throw error;
      }
      published = true;
      await unlink(temp).catch(() => {});
      await unlink(guard).catch(() => {});
      recoveryPending = false;
      if (options.recoveryJournalPath) await unlink(options.recoveryJournalPath).catch(() => {});
      return;
    }
    try {
      if ((await lstat(target)).isSymbolicLink()) {
        throw new Error(`Path escape blocked: symbolic-link write target: "${target}"`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    await assertExpectedIdentity();
    // Publish through the already-canonical parent, not the repository-controlled
    // lexical parent that could be swapped for a symlink after validation.
    await rename(temp, resolve(canonicalParent, basename(target)));
    published = true;
  } finally {
    if (!published) await unlink(temp).catch(() => {});
    if (!published && !recoveryPending && options.recoveryJournalPath) {
      await unlink(options.recoveryJournalPath).catch(() => {});
    }
  }
}

/**
 * Resolve the project's openspec directory, confined to the validated root.
 *
 * `config.openspecPath` is read from `.openlore/config.json` — an untrusted on-disk
 * artifact (mcp-security threat model). A poisoned value (`../../etc`, an absolute
 * escape) must not redirect the reads/writes that derive from it (spec/manifest
 * reads, decision ADR reads, decision sync writes) outside the project root. We
 * confine via safeJoin; a value that escapes the root falls back to the default
 * `openspec/` dir — a legitimate in-root path (default or custom) passes through
 * unchanged, so only an escaping value is neutralized.
 */
export function safeOpenspecDir(
  absRoot: string,
  configuredPath: string | undefined,
  onFallback?: (message: string) => void,
): string {
  try {
    return safeJoin(absRoot, configuredPath && configuredPath.length > 0 ? configuredPath : OPENSPEC_DIR);
  } catch {
    // Say so. A monorepo pointing `openspecPath` at `../shared-specs` is a real
    // configuration, and falling back in silence made the decisions gate operate
    // against a nonexistent `./openspec` and write nothing, with no clue why.
    // (Reported through a callback so this module stays a dependency-free leaf.)
    onFallback?.(
      `openspecPath "${configuredPath}" resolves outside the project root — using the default "${OPENSPEC_DIR}" instead.`,
    );
    return safeJoin(absRoot, OPENSPEC_DIR);
  }
}
