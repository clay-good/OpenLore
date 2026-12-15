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
 *
 * This module is also the ONLY one that may call a mutating `node:fs` function
 * (`confined-write-guard.test.ts` fails CI otherwise). Every write names the directory it may
 * not leave, so "is this path confined?" is a required argument and not something each writer
 * has to remember. Three advisories in one week were writers that had not remembered.
 */

import {
  appendFileSync,
  closeSync,
  constants,
  linkSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  realpathSync,
  lstatSync,
  readlinkSync,
  renameSync,
  rmSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
  type Stats,
} from 'node:fs';
import {
  appendFile, copyFile, cp, link, lstat, mkdir, mkdtemp, open, realpath, rename, rm, rmdir, stat, unlink, writeFile,
  type FileHandle,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';

/** Upper bound on a symlink chain, so a cycle cannot spin the resolver. */
const MAX_SYMLINK_HOPS = 64;
const MAX_RECOVERY_JOURNAL_BYTES = 4 * 1024;
import { OPENLORE_ANALYSIS_SUBDIR, OPENLORE_DIR, OPENSPEC_DIR } from '../constants.js';
import { noteRepoContentWritten } from '../core/services/provenance-request.js';

function tooManyHops(p: string): Error {
  // Never hand back a path that was not canonicalized: the caller's "is it inside the root?"
  // check would then pass it, on input an attacker chooses the depth of.
  return new Error(`Path escape blocked: exceeded ${MAX_SYMLINK_HOPS} link/ancestor hops resolving "${p}"`);
}

/**
 * Where the kernel would land for `p`, whether or not it exists: the existing part is
 * symlink-resolved and the missing names are appended, so the result holds no symlink.
 *
 * ENOENT means one of two very different things, and conflating them is a confinement hole: either
 * `p` is absent, or `p` IS a symlink whose TARGET is absent — and a plain write follows that link
 * and creates the target. The link text is walked one component at a time from the link's REAL
 * directory, because `..` applies after a link is followed: with `sub -> /outside/dir`, the text
 * `sub/../evil` is `/outside/evil`, while `path.resolve` would call it the in-root `evil`.
 */
function canonicalPath(p: string): string {
  let hops = 0;
  const walk = (cur: string): string => {
    if (++hops > MAX_SYMLINK_HOPS) throw tooManyHops(p);
    try {
      // Native, as `fs/promises` is: the JS version keeps a Windows short name (`RUNNER~1`) and the
      // letter case as given, so two names of one folder would look like two folders.
      return realpathSync.native(cur);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    const parent = dirname(cur);
    if (parent === cur) return cur; // filesystem root
    const realParent = walk(parent);
    let linkText: string | undefined;
    try {
      if (lstatSync(cur).isSymbolicLink()) linkText = readlinkSync(cur);
    } catch { /* genuinely absent */ }
    if (linkText === undefined) return join(realParent, basename(cur));
    const { root } = parse(linkText);
    let at = isAbsolute(linkText) ? resolve(root) : realParent;
    for (const part of linkText.slice(root.length).split(sep === '\\' ? /[\\/]/ : '/')) {
      if (part === '' || part === '.') continue;
      at = part === '..' ? dirname(at) : walk(join(at, part));
    }
    return at;
  };
  return walk(p);
}

/**
 * The canonical (symlink-resolved) path of `p`, or — when `p` does not exist (a
 * write target) — the canonical path of its nearest existing ancestor. Used to
 * confine on the REAL filesystem location rather than the lexical path.
 */
export function realPathOrNearestExisting(p: string): string {
  let cur = canonicalPath(p);
  for (;;) {
    try {
      lstatSync(cur);
      return cur;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      const parent = dirname(cur);
      if (parent === cur) return cur;
      cur = parent;
    }
  }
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
    realRoot = realpathSync.native(absDir);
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

// ── write primitives ────────────────────────────────────────────────────────────────────────────

/**
 * A declared exemption from confinement: a write whose path no repository controls (the user's
 * home configuration, an output file the operator placed elsewhere). `confined-write-guard.test.ts`
 * pins every use, so adding one is a reviewed decision.
 */
export class UnconfinedWrite {
  constructor(readonly reason: string) {}
}

/** The directory a write may not leave, or a declared {@link UnconfinedWrite}. */
export type WriteRoot = string | UnconfinedWrite;

/**
 * The write root for an index/output directory: the repository when the path has the standard
 * `<root>/.openlore/...` layout, `projectRoot` when the directory is inside it, else the directory
 * itself (an operator-chosen `--output`). Read from the path's text, so nothing a repository
 * commits can change the answer.
 */
export function outputWriteRoot(outputDir: string, projectRoot?: string): string {
  const dir = resolve(outputDir);
  return enclosingStateRoot(dir) ?? (projectRoot !== undefined && isInside(resolve(projectRoot), dir) ? resolve(projectRoot) : dir);
}

/** The write root for a file the operator named: the project when it is inside, else no root. */
export function operatorFileWriteRoot(projectRoot: string, filePath: string): WriteRoot {
  const root = resolve(projectRoot);
  return isInside(root, resolve(filePath))
    ? root
    : new UnconfinedWrite('the operator named an output file outside the project');
}

/** The directory that holds the last `.openlore` component of `absPath`, or undefined. */
function enclosingStateRoot(absPath: string): string | undefined {
  const marker = `${sep}${OPENLORE_DIR}`;
  const at = `${absPath}${sep}`.lastIndexOf(`${marker}${sep}`);
  return at === -1 ? undefined : absPath.slice(0, at) || parse(absPath).root;
}

const isInside = (root: string, path: string): boolean =>
  path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);

const hasGitComponent = (path: string): boolean => path.split(sep).some(part => part.toLowerCase() === '.git');

/**
 * The link-free path a mutation must act on, or a `Path escape blocked` error. Callers act on the
 * RETURNED path, never on their own, so what was checked is what is written.
 *
 * `follow` resolves a link at the last component too (a write goes through it, and an in-repository
 * link such as `CLAUDE.md -> AGENTS.md` keeps working); `entry` acts on the directory entry itself
 * (unlink, rename, exclusive create), so only the parents are resolved.
 *
 * Two checks do not depend on the caller passing a good root. A root that is itself inside
 * `.openlore` must also stay in the repository around it, so naming a planted link as the root
 * gains nothing. And a link may not lead into `.git`, where a write becomes configuration or a hook.
 */
function writeTarget(root: WriteRoot, path: string, last: 'follow' | 'entry'): string {
  if (root instanceof UnconfinedWrite) return resolve(path);
  const lexicalRoot = resolve(root);
  const lexical = resolve(path); // against the working directory, as `node:fs` reads a path
  const canonicalRoot = canonicalPath(lexicalRoot);
  const outer = enclosingStateRoot(lexicalRoot);
  if (outer !== undefined && !isInside(canonicalPath(outer), canonicalRoot)) {
    throw new Error(`Path escape blocked: "${root}" canonicalizes outside the project directory`);
  }
  const target = last === 'follow' ? canonicalPath(lexical) : join(canonicalPath(dirname(lexical)), basename(lexical));
  if (!isInside(canonicalRoot, target) || (last === 'entry' && target === canonicalRoot)) {
    throw new Error(`Path escape blocked: "${path}" canonicalizes outside the project directory`);
  }
  if (hasGitComponent(target) && !hasGitComponent(lexical) && !hasGitComponent(canonicalRoot)) {
    throw new Error(`Path escape blocked: "${path}" leads into .git through a symbolic link`);
  }
  return target;
}

type WriteFlag = 'w' | 'wx' | 'a' | 'ax' | 'a+' | 'r+';
const WRITE_FLAGS: Record<WriteFlag, number> = {
  w: constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC,
  wx: constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
  a: constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND,
  ax: constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_EXCL,
  'a+': constants.O_RDWR | constants.O_CREAT | constants.O_APPEND,
  'r+': constants.O_RDWR,
};
const NO_FOLLOW = constants.O_NOFOLLOW ?? 0; // absent on Windows

/** The checked path and flags for an open that can write. */
function writeOpen(root: WriteRoot, path: string, flag: WriteFlag | number): { target: string; flags: number } {
  const flags = typeof flag === 'number' ? flag : WRITE_FLAGS[flag];
  // An exclusive or no-follow open never follows a link at the file itself: keep that refusal.
  const entry = (flags & constants.O_EXCL) !== 0 || (NO_FOLLOW !== 0 && (flags & NO_FOLLOW) !== 0);
  return {
    target: writeTarget(root, path, entry ? 'entry' : 'follow'),
    flags: root instanceof UnconfinedWrite ? flags : flags | NO_FOLLOW,
  };
}

interface WriteOptions { mode?: number; flag?: WriteFlag }

export async function confinedWriteFile(root: WriteRoot, path: string, data: string | Uint8Array, options: WriteOptions = {}): Promise<void> {
  const { target, flags } = writeOpen(root, path, options.flag ?? 'w');
  await writeFile(target, data, { flag: flags as unknown as string, mode: options.mode ?? 0o666 });
}

export function confinedWriteFileSync(root: WriteRoot, path: string, data: string | Uint8Array, options: WriteOptions = {}): void {
  const { target, flags } = writeOpen(root, path, options.flag ?? 'w');
  writeFileSync(target, data, { flag: flags as unknown as string, mode: options.mode ?? 0o666 });
}

export async function confinedAppendFile(root: WriteRoot, path: string, data: string): Promise<void> {
  const { target, flags } = writeOpen(root, path, 'a');
  await appendFile(target, data, { flag: flags as unknown as string });
}

/** Open for writing. Reads use `node:fs` directly. */
export async function confinedOpen(root: WriteRoot, path: string, flag: WriteFlag | number, mode = 0o666): Promise<FileHandle> {
  const { target, flags } = writeOpen(root, path, flag);
  return open(target, flags, mode);
}

export function confinedOpenSync(root: WriteRoot, path: string, flag: WriteFlag | number, mode = 0o666): number {
  const { target, flags } = writeOpen(root, path, flag);
  return openSync(target, flags, mode);
}

/** Write all of `data` to a descriptor that a confined open returned. */
export function writeDescriptorSync(fd: number, data: string): void {
  appendFileSync(fd, data, 'utf-8');
}

interface MkdirOptions { recursive?: boolean; mode?: number }

export async function confinedMkdir(root: WriteRoot, path: string, options: MkdirOptions = {}): Promise<void> {
  // Without `recursive` the caller wants "fail if anything is there", a link included.
  await mkdir(writeTarget(root, path, options.recursive ? 'follow' : 'entry'), options);
}

export function confinedMkdirSync(root: WriteRoot, path: string, options: MkdirOptions = {}): void {
  mkdirSync(writeTarget(root, path, options.recursive ? 'follow' : 'entry'), options);
}

interface RmOptions { recursive?: boolean; force?: boolean; maxRetries?: number; retryDelay?: number }

/** Remove an entry. A link is removed itself; its target is never touched. Refuses the root. */
export async function confinedRm(root: WriteRoot, path: string, options: RmOptions = {}): Promise<void> {
  await rm(writeTarget(root, path, 'entry'), options);
}

export function confinedRmSync(root: WriteRoot, path: string, options: RmOptions = {}): void {
  rmSync(writeTarget(root, path, 'entry'), options);
}

export async function confinedUnlink(root: WriteRoot, path: string): Promise<void> {
  await unlink(writeTarget(root, path, 'entry'));
}

export function confinedUnlinkSync(root: WriteRoot, path: string): void {
  unlinkSync(writeTarget(root, path, 'entry'));
}

export async function confinedRmdir(root: WriteRoot, path: string): Promise<void> {
  await rmdir(writeTarget(root, path, 'entry'));
}

export async function confinedRename(root: WriteRoot, from: string, to: string): Promise<void> {
  await rename(writeTarget(root, from, 'entry'), writeTarget(root, to, 'entry'));
}

export function confinedRenameSync(root: WriteRoot, from: string, to: string): void {
  renameSync(writeTarget(root, from, 'entry'), writeTarget(root, to, 'entry'));
}

export async function confinedLink(root: WriteRoot, existing: string, created: string): Promise<void> {
  await link(writeTarget(root, existing, 'entry'), writeTarget(root, created, 'entry'));
}

export function confinedLinkSync(root: WriteRoot, existing: string, created: string): void {
  linkSync(writeTarget(root, existing, 'entry'), writeTarget(root, created, 'entry'));
}

/** Copy a file to a confined destination. The source is only read; its caller vouches for it. */
export async function confinedCopyFile(root: WriteRoot, source: string, destination: string, mode = 0): Promise<void> {
  const last = (mode & constants.COPYFILE_EXCL) !== 0 ? 'entry' : 'follow';
  await copyFile(source, writeTarget(root, destination, last), mode);
}

/** Copy a directory tree to a confined destination. Links are copied as links, never followed. */
export async function confinedCopyTree(root: WriteRoot, source: string, destination: string): Promise<void> {
  await cp(source, writeTarget(root, destination, 'follow'), { recursive: true });
}

export function confinedUtimesSync(root: WriteRoot, path: string, atime: Date | number, mtime: Date | number): void {
  utimesSync(writeTarget(root, path, 'follow'), atime, mtime);
}

/** A fresh private directory under `parent` (the system temp directory by default). */
export async function makeTempDir(prefix: string, parent?: { root: WriteRoot; dir: string }): Promise<string> {
  return mkdtemp(join(parent ? writeTarget(parent.root, parent.dir, 'follow') : tmpdir(), prefix));
}

export function makeTempDirSync(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

/** Remove a directory that {@link makeTempDir} created in the system temp directory. */
export async function removeTempDir(dir: string, options: RmOptions = {}): Promise<void> {
  await confinedRm(tmpdir(), dir, { recursive: true, force: true, ...options });
}

export function removeTempDirSync(dir: string, options: RmOptions = {}): void {
  confinedRmSync(tmpdir(), dir, { recursive: true, force: true, ...options });
}

/**
 * Check a database before its own engine writes to it: the path does not leave the folder that
 * holds it, and no table in a LanceDB folder (`<name>.lance`) is or holds a symbolic link, because
 * the engine would follow one. OpenLore's own files beside the tables use the confined primitives.
 */
export function assertDatabaseConfined(dbPath: string): void {
  writeTarget(outputWriteRoot(dirname(dbPath)), dbPath, 'follow');
  assertNoLinksBelow(dbPath, name => name.toLowerCase().endsWith('.lance'));
}

function assertNoLinksBelow(dir: string, wanted: (name: string) => boolean = () => true): void {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    if (['ENOENT', 'ENOTDIR'].includes((err as NodeJS.ErrnoException).code ?? '')) return;
    throw err;
  }
  for (const entry of entries) {
    if (!wanted(entry.name)) continue;
    if (entry.isSymbolicLink()) throw new Error(`Path escape blocked: "${join(dir, entry.name)}" is a symbolic link`);
    if (entry.isDirectory()) assertNoLinksBelow(join(dir, entry.name));
  }
}
