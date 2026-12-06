import { FilePolicyResolver } from '../configuration/policy.js';
import type { FilePolicies } from '../configuration/types.js';
/**
 * FileWalker Service
 *
 * Traverses the codebase intelligently, filtering noise and respecting ignore patterns.
 * Collects metadata about each file for significance scoring and analysis.
 *
 * The walker is where the substrate's honesty starts: every directory entry it does not analyze
 * is accounted for under a named skip reason or a truncation receipt, `includePatterns` override
 * every exclusion layer (down to directory pruning), and nested `.gitignore` files are honored
 * with git's subtree scoping — so a corpus is never silently smaller than it claims to be
 * (change: harden-walker-corpus-boundary).
 */

import { open, opendir, readdir, readFile, realpath, stat, type FileHandle } from 'node:fs/promises';
import { join, relative, basename, extname, dirname, resolve, sep } from 'node:path';
import ignoreModule from 'ignore';
import { isConfinedPath } from '../../utils/path-confinement.js';
import { DEFAULT_MAX_FILES } from '../../constants.js';
import {
  NEVER_SOURCE_DIRECTORIES,
  DEPENDENCY_TREE_DIRECTORIES,
  GENERATED_OUTPUT_DIRECTORIES,
  GENERATOR_WRITTEN_EXTENSIONS,
  isGeneratorWrittenPath,
  SKIP_DIRECTORY_NAMES,
  deriveAmbiguousTrackedSource,
  hasAmbiguousSourceSegment,
  isAmbiguousSourceDirectory,
  posixParent,
} from '../../utils/skip-directories.js';
// `ignore` ships as CJS with `module.exports = ignore` plus a self-referencing
// `.default`, and which of the two an interop path hands back varies. The runtime
// unwrap is kept exactly as it was — v7 only dropped `.default` from its published
// types, so the cast restores the type while leaving resolution behaviour identical.
// This decides which files get analyzed, so it is deliberately not "simplified".
const ignore =
  (ignoreModule as typeof ignoreModule & { default?: typeof ignoreModule }).default ?? ignoreModule;
type Ignore = ReturnType<typeof ignore>;
import type { FileMetadata, FileWalkerResult } from '../../types/index.js';

/**
 * The `ignore` package matches POSIX-separated paths only. `path.relative()` yields
 * backslash separators on Windows, so every relative path handed to `ig.ignores()` must be
 * normalized first — otherwise gitignore/exclude/include matching silently no-ops there
 * (nothing excluded, or everything walked). This is the concrete site the
 * `fix-windows-invocation-surface` change names.
 */
export function toPosixPath(p: string): string {
  return p.replace(/\\/g, '/');
}

/** Convert an OS-native relative path into a stable repository key without rewriting POSIX names. */
export function toRepositoryPath(p: string, nativeSeparator = sep): string {
  return nativeSeparator === '\\' ? toPosixPath(p) : p;
}

/**
 * The glob-free leading directory of an include pattern — the deepest ancestor a walk must
 * descend into to ever reach a file the pattern can match. `vendor/mylib/**` → `vendor/mylib`,
 * `src/**\/*.ts` → `src`, a bare `foo.ts` → `foo.ts`. Returned POSIX-normalized.
 */
export function includePatternPrefix(pattern: string): string {
  const normalized = toPosixPath(pattern).replace(/^\.\//, '').replace(/^\//, '');
  const literal: string[] = [];
  for (const seg of normalized.split('/')) {
    if (seg.length === 0) continue;
    if (/[*?[\]{}!]/.test(seg)) break;
    literal.push(seg);
  }
  return literal.join('/');
}

/**
 * One normal form for a repository path, so a key from git's index and a key from the filesystem
 * compare equal. Composed (NFC) because that is what git stores on macOS by default.
 */
export function normalizeRepositoryKey(posixPath: string): string {
  return posixPath.normalize('NFC');
}

/**
 * Is this a file the walk would index? The test behind "git tracks source in this folder": a
 * tracked `build/report.pdf` is not a reason to walk `build/`, a tracked `build/http.ts` is.
 * Exported so the watcher asks the same question the walk did.
 *
 * It is the walk's OWN rule — the built-in deny lists, negated — and not "is this a language the
 * call-graph parser knows". Asking the narrower question dropped exactly the content these
 * folders hold: Objective-C `.m` and `.mm` under `ios/`, `.gradle`, `.xml` and `.pro` under
 * `android/`, and the `.proto` and `.graphql` schemas this repository ships readers for. Worse, a
 * folder whose tracked content was only those types was never opened at all, and the files were
 * absent from the disclosure too — the silent hole this change exists to close.
 */
export function isIndexableSourcePath(path: string): boolean {
  const name = path.slice(path.lastIndexOf('/') + 1);
  if (SKIP_FILENAMES.has(name)) return false;
  for (const ext of SKIP_EXTENSIONS) if (name.endsWith(ext)) return false;
  return true;
}

/**
 * Classify a filesystem error hit while listing/reading an entry into a named skip reason. A
 * permission-denied directory drops a whole subtree, which is a very different disclosure from a
 * transient read error — lumping both under a bare `error` read like an ordinary hiccup.
 */
function directorySkipReason(e: unknown): SkipReason {
  const code = (e as { code?: string } | null)?.code;
  return code === 'EACCES' || code === 'EPERM' ? 'error:permission' : 'error:read';
}

/** The generated-output names, as a set: the one never-source group a disclosure may still name. */
const GENERATED_OUTPUT_NAMES: ReadonlySet<string> = new Set(GENERATED_OUTPUT_DIRECTORIES);

/** A `.gitignore` found in a subdirectory, scoped (git semantics) to its own subtree. */
interface NestedIgnore {
  /** POSIX repo-relative path of the directory that owns the `.gitignore`. */
  baseDir: string;
  ig: Ignore;
}

/**
 * Options for the FileWalker
 */
export interface FileWalkerOptions {
  filePolicies?: FilePolicies;
  /** Maximum number of files to process */
  maxFiles?: number;
  /** Additional glob patterns to include */
  includePatterns?: string[];
  /** Repo-authored includes that cannot override .gitignore/.openlore-ignore. */
  restrictedIncludePatterns?: string[];
  /** Additional glob patterns to exclude */
  excludePatterns?: string[];
  /** Paths that cannot be force-included (generated analysis/spec output). */
  protectedExcludePatterns?: string[];
  /** Hard traversal depth bound; exceeding it fails closed. */
  maxDepth?: number;
  /** Hard entry examination bound, checked before directory entries are retained or sorted. */
  maxEntries?: number;
  /** Case collisions in git's index examined in one walk; the rest are counted, not dropped. */
  maxFoldCollisions?: number;
  /** Progress callback for UI updates */
  onProgress?: (progress: FileWalkerProgress) => void;
  /** AbortController signal for cancellation */
  signal?: AbortSignal;
  /** Maximum concurrent file reads */
  concurrency?: number;
}

/**
 * Progress information during file walking
 */
export interface FileWalkerProgress {
  filesFound: number;
  directoriesScanned: number;
  currentPath: string;
}

/**
 * Built-in directories skipped by name. Composed from the one shared rule
 * (`skip-directories.ts`) so the ten scans in this codebase cannot disagree about a tree.
 *
 * {@link AMBIGUOUS_SOURCE_DIRECTORIES} is the group a git file list overrules: when git tracks
 * source inside such a folder, the walk enters it and indexes the tracked files only (change:
 * index-committed-build-sources).
 */
const SKIP_DIRECTORIES = SKIP_DIRECTORY_NAMES;

/**
 * Hidden directories (dot-prefixed) we DO want to traverse — they hold
 * analysis-relevant config (CI workflows, etc.).
 */
const ALLOW_DOT_DIRECTORIES = new Set([
  '.github',
  '.gitlab',
  '.circleci',
  '.azure',
]);

/**
 * Directories to skip only when not at root level
 */
const SKIP_DIRECTORIES_NOT_ROOT = new Set([
  'deps',
  'packages',
]);

/**
 * File extensions to always skip (binary/generated files)
 */
/**
 * May this tracked path be NAMED as skipped source? Wider than `isIndexableSourcePath`, which
 * answers "would the walk index it": a committed bundle is not indexed and is still code a
 * declaration can be read out of.
 *
 * ONE function for both recorder lanes — the per-file call and the pruned-subtree scan. The first
 * had the bundle rule and the second did not, so `out/vendor.min.js` inside an OPENED folder was
 * named while the same file under a pruned `dist/` or `build/sub/` was named by nothing: the same
 * generator signal with two outcomes, which is the hole that rule was added to close. Two lanes
 * disagreeing about one file is how this change's bugs have arrived four times now.
 */
function isNameableTrackedSource(key: string): boolean {
  return isIndexableSourcePath(key) || GENERATOR_WRITTEN_EXTENSIONS.some(e => key.endsWith(e));
}
const SKIP_EXTENSIONS = new Set([
  // Lock files
  '.lock',
  '.lockb',
  // Minified/bundled
  '.min.js',
  '.min.css',
  '.bundle.js',
  '.chunk.js',
  // Source maps
  '.map',
  // Images
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.svg',
  '.ico',
  '.webp',
  '.bmp',
  // Fonts
  '.woff',
  '.woff2',
  '.ttf',
  '.eot',
  '.otf',
  // Media
  '.mp3',
  '.mp4',
  '.wav',
  '.avi',
  '.mov',
  '.webm',
  // Documents
  '.pdf',
  '.doc',
  '.docx',
  '.xls',
  '.xlsx',
  // Archives
  '.zip',
  '.tar',
  '.gz',
  '.rar',
  '.7z',
  // Compiled, packaged and linked output. These live in exactly the folders this walk now
  // enters on git's word (`build/`, `target/`, `android/`, `ios/`), so without them a committed
  // `gradle-wrapper.jar` or `Assets.car` opened its folder, was read to the 10 MB ceiling to
  // discover the NUL byte, and was then named to an agent as "a source file git tracks".
  '.jar',
  '.aar',
  '.war',
  '.ear',
  '.apk',
  '.aab',
  '.ipa',
  '.dex',
  '.car',
  '.nib',
  '.dylib',
  '.wasm',
  '.jks',
  '.keystore',
  '.pyc',
  '.pyo',
  '.class',
  '.o',
  '.so',
  '.dll',
  '.exe',
  // Binary data stores and model weights (issue #504). No extractor reads them, and a
  // vector store or dataset can hold gigabytes, enough to trip the fingerprint byte
  // budget. `*.lance` also matches a LanceDB dataset directory. includePatterns can
  // still force any of these back in.
  '.lance',
  '.parquet',
  '.arrow',
  '.feather',
  '.orc',
  '.avro',
  '.npy',
  '.npz',
  '.pkl',
  '.pickle',
  '.h5',
  '.hdf5',
  '.sqlite',
  '.sqlite3',
  '.onnx',
  '.safetensors',
  '.pt',
  '.pth',
  '.ckpt',
]);

/**
 * Specific filenames to always skip
 */
const SKIP_FILENAMES = new Set([
  // A linked worktree's and a submodule's `.git` is a FILE holding a gitdir pointer, and the
  // directory rules are directory-only, so it entered the corpus as a source file. It is also
  // tracked in no repository, so it can neither open a folder nor be disclosed.
  '.git',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  '.DS_Store',
  'Thumbs.db',
]);

/**
 * Entry point file name patterns (without extension)
 */
const ENTRY_POINT_NAMES = new Set([
  'index',
  'main',
  'app',
  'server',
  'cli',
  'entry',
]);

/**
 * Configuration file name patterns
 */
const CONFIG_PATTERNS = [
  /^\..*rc$/,
  /^\..*rc\.js$/,
  /^\..*rc\.json$/,
  /^\..*rc\.yaml$/,
  /^\..*rc\.yml$/,
  /config\./,
  /\.config\./,
  /settings\./,
  /^tsconfig.*\.json$/,
  /^package\.json$/,
  /^pyproject\.toml$/,
  /^Cargo\.toml$/,
  /^go\.mod$/,
  /^Gemfile$/,
  /^composer\.json$/,
];

/**
 * Test file/directory patterns.
 *
 * NOTE: deliberately distinct from the shared call-graph predicate in
 * ../analyzer/test-file.ts. This classifier sets FileMetadata.isTest, which feeds
 * the repository map / significance scorer (a different view), and is intentionally
 * broader — it excludes whole test/spec DIRECTORIES and any extension. The shared
 * predicate is per-language and precise for graph-node classification. Do not merge
 * them: narrowing this one would let directory-convention test code back into the
 * repo map, and broadening the shared one would over-classify graph nodes.
 */
const TEST_DIR_PATTERNS = [
  /\/test\//,
  /\/tests\//,
  /\/__tests__\//,
  /\/spec\//,
  /\/specs\//,
  /^test\//,
  /^tests\//,
  /^__tests__\//,
  /^spec\//,
  /^specs\//,
];

const TEST_FILE_PATTERNS = [
  /\.test\.[^.]+$/,
  /\.spec\.[^.]+$/,
  /_test\.[^.]+$/,
  /_spec\.[^.]+$/,
  /^test_.*\.[^.]+$/,
  /^spec_.*\.[^.]+$/,
];

/** Maximum file size to read for line counting / shebang detection (10 MB). */
const MAX_READ_SIZE = 10_000_000;

/**
 * How many directory entries the walk may examine PAST the `maxFiles` cap while confirming a
 * truncation before it gives up and conservatively declares the corpus partial. Precise detection
 * (a truncation is real iff a genuinely admissible file is denied) means walking until the next
 * admissible file; in a realistic oversized repo source files are dense, so that file appears
 * almost immediately. This bound caps the pathological case — the cap filling right before a large
 * trailing subtree of only-skipped files — so the walk never re-scans the whole repository just to
 * label it. Generous enough that a real sibling overflow is always found precisely; small enough
 * that the fallback scan stays well under a tenth of a second.
 */
const POST_CAP_PROBE_LIMIT = 10_000;
const DEFAULT_MAX_WALK_DEPTH = 100;

/**
 * How long the one `git ls-files` of a walk may take. Past it the walk has no file list, which is
 * the pre-git behaviour: the ambiguous folder names decide alone, and the summary says the list was
 * unavailable rather than letting "nothing tracked" read like "nothing there".
 */
const TRACKED_LISTING_TIMEOUT_MS = 20_000;

/**
 * How many bytes of file list a walk will take. A `-z` name averages about 40 bytes, so this is
 * roughly 400,000 tracked files — larger than any repository this tool can analyze within its
 * other budgets. Past it git is killed and the walk proceeds with no list, which is a disclosed
 * degradation; the point of the ceiling is that the buffer, its string copy and the derived sets
 * cannot grow without one.
 */
export const TRACKED_LISTING_MAX_BYTES = 16 * 1024 * 1024;


/**
 * How many skipped tracked source files the walk keeps, with the count it dropped. A path and a
 * reason is about 80 bytes, so the cap is a few hundred kilobytes in the worst case — enough to
 * name the folder for any realistic repository, bounded for the one that commits a dependency tree.
 */
const MAX_SKIPPED_TRACKED_SOURCE = 10_000;
/**
 * The share of those records a GENERATOR may hold. Committed bundles are unbounded in a repository
 * that ships its build, and they must not spend the budget the repository's own source needs.
 */
const MAX_SKIPPED_GENERATOR_WRITTEN = 2_000;

/**
 * Why the walk did not index a file. A CLOSED vocabulary: the disclosure reader turns each of
 * these into the sentence an agent reads, and the action that reaches the file, so a reason it
 * does not know is a reason it cannot explain. `directory:<name>` carries the folder name.
 */
export type SkipReason =
  | 'pattern'
  | 'protected-pattern'
  | 'openlore-ignore'
  | 'gitignore'
  | 'generated'
  /**
   * git tracks a path that is not a readable regular file on disk now: a pipe, a socket or a
   * device, reached directly or through a symbolic link. Its own code, because the `symlink:`
   * sentence ("reached through a symbolic link the walk does not follow") is false of it.
   */
  | 'not-a-regular-file'
  /**
   * git tracks a file whose PARENT path is not a directory OpenLore can enter: a pipe, a socket,
   * a device, a regular file or a broken link where a directory used to be. Its own code, and not
   * the entry's, because the file at this path is not itself the pipe — the sentence for
   * `not-a-regular-file` would name the wrong thing about it, and the remedy is to restore the
   * directory, not the file.
   */
  | 'ancestor-not-a-directory'
  /**
   * git spells this file, or a folder above it, with different case than the disk does, which
   * only a case-insensitive filesystem allows (`git status` is clean, because git sees the file
   * as present). The disk spelling is the one the walk built its paths from, so the path git
   * tracks matched nothing — and its own reason, because the include remedy every other reason offers is
   * matched against the disk spelling and so is a no-op for the path this record names.
   */
  | 'case-differs-on-disk'
  /**
   * git's INDEX holds two spellings of this path that differ only in case, and this filesystem
   * holds ONE file for both names. The walk indexed the file it found; whatever was committed
   * under this spelling is other content, and it is in no file the walk can open.
   *
   * Its own code, and not `case-differs-on-disk`: there git and the disk disagree about one
   * file's name and a rename settles it, while here git has two files and the checkout can hold
   * only one. A record for the case where both spellings hold the SAME blob would be a standing
   * falsehood, so the blobs are compared before one is written.
   */
  | 'case-collides-in-index'
  /**
   * Kept out on a signal the GENERATOR wrote: a source map committed beside the file, or a
   * minified name. Its own code, because `generated` says a built-in rule matched the file's own
   * name or a folder above it, and for these files no such rule matched — the cause is a
   * DIFFERENT file tracked beside this one. Reported as `generated` the agent was told a rule
   * matched `levels.ts`, which is the kind of falsehood this vocabulary exists to stop.
   */
  | 'generator-signal'
  | 'file-policy'
  | 'binary'
  | 'untracked'
  | `directory:${string}`
  /** The link could not be resolved, left the repository, or was already visited. */
  | `symlink:${string}`
  /** The directory could not be listed: `error:permission` or `error:read`. */
  | `error:${string}`;

/** A tracked source file the walk did not index, and why. */
export interface SkippedTrackedSourceFile {
  /** Repository-relative, POSIX-separated. */
  path: string;
  /** The skip reason, from the closed vocabulary {@link SkipReason}. */
  reason: SkipReason;
}

/**
 * Why a walk has no git file list. A CODE, not a sentence, and never a value read from the
 * repository: the sentence an agent is shown is written where the disclosure is written, and git's
 * stderr or a committed filename interpolated into it would put repository-authored text —
 * newlines included — inside an agent-facing answer.
 */
export type TrackedListingFailure = 'unavailable' | 'partial' | 'not-a-repository';

/**
 * Is this tracked file something a GENERATOR wrote, by its own statement?
 *
 * Two signals, and only two: a source map committed beside the file, which nothing but a
 * generator writes, and a minified name. Both are per file and neither can collide with another
 * file in the repository.
 *
 * It was twice more than this, and both attempts were worse than the problem. A `tsconfig`
 * `outDir` is a FOLDER-wide declaration, and it reverted the whole feature for the repositories
 * this change exists for: `outDir: "build"` beside a hand-written `build/deploy.ts` closed the
 * folder by name again. A basename twin rule — `build/utils.js` excluded wherever a tracked
 * `utils.ts` existed anywhere — then hid hand-written source on a bare filename collision — `bin/cli.js` killed by an unrelated
 * `src/cli.ts` — while still missing every content-hashed bundle and every plain-JavaScript
 * project, so it produced the insertion-point false lead it was written to stop.
 *
 * The lesson is the north star's: a filename cannot tell compiled output from hand-written
 * source, and a guess that hides a committed file is the silent wrong answer this change exists
 * to remove. Committed output that carries no generator signal is therefore INDEXED, and the
 * walk's receipt names the folder it came from so an operator can exclude it in one flag. That is
 * a visible, reversible cost; a hidden file is not.
 */
function isGeneratorWritten(key: string, tracked: ReadonlySet<string>): boolean {
  return tracked.has(`${key}.map`) || /\.min\.[^./]+$/.test(key);
}

/**
 * May this tracked file open a build-named folder, and be indexed from inside one?
 *
 * EXPORTED because the watcher has to ask the identical question. It asked
 * `isIndexableSourcePath` alone, so editing a committed bundle made the live lane insert a
 * compiled twin that the next `analyze` removes — the graph an agent sees depending on whether a
 * watcher happened to touch the file, which is the disagreement the spec forbids.
 */
export function isAdmissibleTrackedSource(key: string, tracked: ReadonlySet<string>): boolean {
  return isIndexableSourcePath(key) && !isGeneratorWritten(key, tracked);
}

/**
 * The DEEPEST build-named folder a repository path sits under and that git opened, or null.
 *
 * Deepest, because that is the folder an operator would act on, and the one whose count is about
 * this file. The ordinary Android layout has two:
 * `android/app/src/main/java/Main.java` is hand-written and `android/build/generated/R.java` is
 * output. Naming only the outermost told the operator to `--exclude android`, which deletes the
 * hand-written Android source this feature exists to add.
 */
/**
 * Does this filesystem fold case? Asked of one real path at a time, and answered only when the
 * answer is certain:
 *
 * - the path itself is not on disk — no answer, try another (a sparse checkout, a deleted-but-
 *   tracked file and a dangling link all say nothing about the filesystem, and must not spend the
 *   budget either: 32 absent paths at the head of the list once turned every fold lane off on a
 *   folding filesystem, which put this change's headline shape back in neither lane);
 * - the flipped spelling is NOT on disk while the path is — it does not fold;
 * - both resolve to one inode AND the flipped spelling is not its own entry in the parent — it
 *   folds. The second half matters: a hard link, or a bind-mounted alias, gives one inode under
 *   two names with no folding at all, and reading that as folding ran three lanes whose shape
 *   cannot exist there;
 * - two different inodes — two files, so it does not fold.
 *
 * `.git` is asked first: every repository has it (a file in a linked worktree, a directory
 * otherwise), so the question is usually settled in three syscalls and needs no tracked file.
 */
async function foldsCase(root: string, trackedSource: readonly string[]): Promise<boolean> {
  const direct = await foldsAt(root, '.git');
  if (direct !== null) return direct;
  let tried = 0;
  for (const file of trackedSource) {
    if (tried >= PROBE_CANDIDATES) break;
    const answer = await foldsAt(root, file);
    if (answer !== null) return answer;
    tried++;
  }
  return false;
}

/** The question asked of one path: true folds, false does not, null says nothing. */
async function foldsAt(root: string, repositoryPath: string): Promise<boolean | null> {
  const at = repositoryPath.lastIndexOf('/');
  const name = repositoryPath.slice(at + 1);
  const flipped = name === name.toLowerCase() ? name.toUpperCase() : name.toLowerCase();
  // A name with no letters answers nothing, and costs nothing to pass over.
  if (flipped === name) return null;
  const dir = repositoryPath.slice(0, at + 1);
  let self: Awaited<ReturnType<typeof stat>>;
  try {
    self = await stat(join(root, repositoryPath));
  } catch {
    return null;
  }
  let twin: Awaited<ReturnType<typeof stat>>;
  try {
    twin = await stat(join(root, `${dir}${flipped}`));
  } catch {
    // The path is there and the other spelling is not: that IS the answer, not a gap.
    return false;
  }
  if (self.dev !== twin.dev || self.ino !== twin.ino) return false;
  try {
    return !(await readdir(join(root, dir))).includes(flipped);
  } catch {
    return null;
  }
}
/**
 * The bytes the WALK read at each of these paths, as a git blob, or absent when that could not be
 * established. Asked only for the handful of paths that collide by case, so this costs nothing in
 * a repository without a collision.
 *
 * The index entry is used only where it really is those bytes: a regular-file entry (mode
 * `100644` or `100755`) that git calls clean and carries no flag suspending its own comparison. A
 * committed SYMLINK's entry is the link text, not the content the walk indexed through it, and a
 * path marked `assume-unchanged` or `skip-worktree` is one git stops comparing — in each case the
 * entry was somebody else's bytes, and comparing against it reported a file as missing whose
 * content was in the graph.
 *
 * Everything else is hashed, in chunks, the way git would hash it at its own path: a bare
 * `git hash-object -- a b c` applies each path's own filters, so a repository with `core.autocrlf`
 * or a clean filter is handled without a spawn per file. One spawn per file cost 15 s on 600
 * dirty collisions against 0.6 s without them — the shape of the probe regression round 14 fixed.
 */
async function bytesWalkedAt(
  root: string,
  paths: readonly string[],
  signal: AbortSignal,
): Promise<{ walked: Map<string, string>; committed: Map<string, string> } | null> {
  if (signal.aborted) return null;
  try {
    const [{ execFileGit }, { gitPathArgs }] = await Promise.all([
      import('../../utils/git-exec.js'),
      import('../../utils/git-args.js'),
    ]);
    const run = async (args: string[]): Promise<string> => {
      const { stdout } = await execFileGit('git', args, {
        cwd: root,
        encoding: 'buffer',
        maxBuffer: 4 * 1024 * 1024,
        timeout: TRACKED_LISTING_TIMEOUT_MS,
      });
      return stdout.toString('utf8');
    };
    /** Blob of each path in git's index, stage 0 only, with the mode it is stored under. */
    const committed = new Map<string, string>();
    const regular = new Set<string>();
    const settled = new Set<string>();
    for (let at = 0; at < paths.length; at += GIT_PATHSPEC_CHUNK) {
      const chunk = paths.slice(at, at + GIT_PATHSPEC_CHUNK);
      for (const record of (await run(gitPathArgs('ls-files', '-s', '-z', '--', ...chunk))).split('\0')) {
        // `<mode> <blob> <stage>\t<path>`, one per entry.
        const tab = record.indexOf('\t');
        if (tab < 0) continue;
        const fields = record.slice(0, tab).split(' ');
        // STAGE 0 only. A conflicted path has entries at stages 1, 2 and 3 and no stage-0 entry;
        // keeping the last of them put an arbitrary side of the merge in the map, and which side
        // won decided whether a real gap was disclosed.
        if (fields.length < 3 || fields[2] !== '0') continue;
        const key = normalizeRepositoryKey(record.slice(tab + 1));
        committed.set(key, fields[1]);
        if (fields[0] === '100644' || fields[0] === '100755') regular.add(key);
        settled.add(key);
      }
      // `--relative`. `ls-files` prints paths relative to the CWD and `diff-files` relative to
      // the repository ROOT, so with a walk rooted at a subdirectory every delete below missed:
      // a modified file stayed settled and its index entry was read as the bytes on disk — the
      // very substitution this function exists to avoid. A dirty file is still `H` in
      // `ls-files -v`, so this is the only signal that a path differs from the work tree.
      for (const name of (await run(gitPathArgs('diff-files', '-z', '--name-only', '--relative', '--', ...chunk))).split('\0')) {
        if (name.length > 0) settled.delete(normalizeRepositoryKey(name));
      }
      // `H` is tracked and compared; every other letter — `h` (assume-unchanged), `S`/`s`
      // (skip-worktree), `M` (conflicted) — means git is not comparing this path to the disk, so
      // its entry vouches for nothing.
      for (const record of (await run(gitPathArgs('ls-files', '-v', '-z', '--', ...chunk))).split('\0')) {
        if (record.length < 2) continue;
        if (record[0] !== 'H') settled.delete(normalizeRepositoryKey(record.slice(2)));
      }
    }
    const walked = new Map<string, string>();
    const toHash: string[] = [];
    for (const path of paths) {
      const blob = committed.get(path);
      if (blob !== undefined && regular.has(path) && settled.has(path)) walked.set(path, blob);
      else toHash.push(path);
    }
    for (let at = 0; at < toHash.length; at += GIT_PATHSPEC_CHUNK) {
      const chunk = toHash.slice(at, at + GIT_PATHSPEC_CHUNK);
      // Order is the argv's order, one hash per line; a path git cannot hash (gone, a pipe) makes
      // it exit non-zero, and the whole chunk then falls through to "not established".
      const lines = (await run(['hash-object', '--', ...chunk])).split('\n').filter(l => l.length > 0);
      if (lines.length !== chunk.length) continue;
      for (let i = 0; i < chunk.length; i++) {
        if (/^[0-9a-f]{40,64}$/.test(lines[i])) walked.set(chunk[i], lines[i]);
      }
    }
    return { walked, committed };
  } catch {
    return null;
  }
}

/** Paths per `git` spawn, so many collisions cannot build an argv the system refuses. */
const GIT_PATHSPEC_CHUNK = 256;
/**
 * Case collisions examined in one walk. A repository has none; one that has them has a handful.
 * Past this they are COUNTED in the omitted total, so the answer still says they exist.
 */
const MAX_FOLD_COLLISIONS = 1_000;

/** Paths whose own absence left the question open before the probe gives up. */
const PROBE_CANDIDATES = 32;

function deepestOpenedFolder(repositoryPath: string, opened: ReadonlySet<string>): string | null {
  const segments = repositoryPath.split('/');
  let found: string | null = null;
  for (let i = 0; i < segments.length - 1; i++) {
    if (!isAmbiguousSourceDirectory(segments[i])) continue;
    const prefix = segments.slice(0, i + 1).join('/');
    if (opened.has(normalizeRepositoryKey(prefix))) found = prefix;
  }
  return found;
}

/**
 * Is there a `.git` entry at `root` or above it? A directory in an ordinary checkout, a FILE in a
 * linked worktree or a submodule. Walked upward because a walk may be rooted at a subdirectory of
 * the repository. Bounded by the filesystem root, and any read error reads as "not found": this
 * only ever decides which of two disclosures to write.
 */
async function hasGitEntryAtOrAbove(root: string): Promise<boolean> {
  let dir = resolve(root);
  for (;;) {
    try {
      await stat(join(dir, '.git'));
      return true;
    } catch {
      // Keep climbing.
    }
    const up = dirname(dir);
    if (up === dir) return false;
    dir = up;
  }
}

/**
 * Does a submodule's whole subtree sit on disk with no file of it in the list?
 *
 * `git ls-files --recurse-submodules` EXITS 0 and silently omits a submodule whose gitdir is
 * missing or was never initialized, so the retry below never runs and the list looks whole. Every
 * committed file under such a path would then be pruned as `untracked` — which is false, and
 * exactly the silent hole this change exists to close. The list is reported as partial instead,
 * which says it was used and may be short.
 *
 * Only `path =` entries of `.gitmodules` are read, bounded, and only to compare against the keys
 * already in hand; nothing from the file reaches an agent-facing sentence.
 */
async function submoduleSubtreeMissing(root: string, files: ReadonlySet<string>): Promise<boolean> {
  let text: string;
  try {
    const found = await stat(join(root, '.gitmodules'));
    if (!found.isFile() || found.size > 256 * 1024) return false;
    text = await readFile(join(root, '.gitmodules'), 'utf8');
  } catch {
    return false;
  }
  const prefixes = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*path\s*=\s*(.+?)\s*$/.exec(line);
    if (!match) continue;
    const rel = toPosixPath(match[1]).replace(/^\/+/, '').replace(/\/+$/, '');
    // An absolute or climbing entry names nothing under this root, so it answers nothing here.
    if (rel.length === 0 || rel.split('/').includes('..')) continue;
    prefixes.add(normalizeRepositoryKey(rel));
  }
  for (const prefix of prefixes) {
    const withSlash = `${prefix}/`;
    let listed = false;
    for (const key of files) {
      if (key.startsWith(withSlash)) { listed = true; break; }
    }
    if (listed) continue;
    try {
      const entries = await readdir(join(root, ...prefix.split('/')));
      // An empty directory is an uninitialized submodule with nothing in it to miss.
      if (entries.length > 0) return true;
    } catch {
      // Not on disk: there is no subtree here to be missing from the list.
    }
  }
  return false;
}

/**
 * The files git tracks under the walk root, repository-relative and POSIX-separated, or the reason
 * the list could not be read. `git ls-files` run inside a subdirectory already reports paths
 * relative to it, which is the same key `toRepositoryPath(relative(root, …))` builds, and `-z`
 * emits them unquoted, so no path is lost to escaping.
 *
 * One process per walk. Only `--cached` is asked for: an untracked file in one of these folders is
 * build output until someone adds it.
 *
 * `--recurse-submodules` because a superproject lists a submodule as a single gitlink path and
 * never its contents: without it a committed `mod/build/s.ts` was missed and the walk reported a
 * complete corpus. Retried without the flag if git rejects it, so an old git loses submodule
 * coverage rather than the whole feature.
 */
export async function listTrackedFiles(
  root: string,
  signal: AbortSignal,
  maxBytes: number = TRACKED_LISTING_MAX_BYTES,
): Promise<{ files: Set<string>; partial: boolean } | { reason: TrackedListingFailure }> {
  // Checked before spawning: an already-cancelled walk should not start a process and then wait
  // out its timeout.
  if (signal.aborted) return { reason: 'unavailable' };
  // Imported here, not at the top: this module is a leaf that nearly every other one pulls in,
  // and a static `node:child_process` edge from it would reach far beyond the one walk that
  // needs git.
  const [{ execFileGit }, { gitPathArgs }] = await Promise.all([
    import('../../utils/git-exec.js'),
    import('../../utils/git-args.js'),
  ]);
  // The argv arrives already wrapped in `gitPathArgs`, at the call sites below rather than here:
  // `git-args.test.ts` reads the spawn's own argv, and a reader should see the same thing it does.
  const run = async (args: string[]): Promise<{ files: Set<string>; dropped: number }> => {
    const { stdout } = await execFileGit('git', args, {
      cwd: root,
      encoding: 'buffer',
      maxBuffer: maxBytes,
      timeout: TRACKED_LISTING_TIMEOUT_MS,
    });
    const files = new Set<string>();
    let dropped = 0;
    for (const name of stdout.toString('utf8').split('\0')) {
      // A name that did not survive the UTF-8 decode cannot be compared with a walked path, so it
      // vouches for nothing. Dropped on its own rather than refusing the whole list: one such
      // file would otherwise turn the feature off for the entire repository. Its folder stays
      // closed, exactly as before this change, and nothing is claimed about it.
      if (name.length === 0) continue;
      // A name that did not survive the UTF-8 decode cannot be compared with a walked path, so it
      // vouches for nothing. Dropped on its own rather than refusing the whole list: one such
      // file would otherwise turn the feature off for the entire repository. COUNTED, because a
      // sibling tracked file can still open that folder, and the undecodable one would then be
      // dropped as `untracked` — which is false. A counted drop makes the list partial, and the
      // answer says so.
      if (name.includes('\uFFFD')) { dropped++; continue; }
      files.add(normalizeRepositoryKey(name));
    }
    return { files, dropped };
  };
  try {
    const full = await run(gitPathArgs('ls-files', '-z', '--cached', '--recurse-submodules'));
    return {
      files: full.files,
      partial: full.dropped > 0 || (await submoduleSubtreeMissing(root, full.files)),
    };
  } catch {
    try {
      // The retry drops `--recurse-submodules`, so every submodule's contents are missing from
      // this list. Marked partial: a committed `mod/build/s.ts` is pruned as untracked, and
      // treating a list that is missing a whole subtree as complete is the silent hole this
      // change exists to close.
      const plain = await run(gitPathArgs('ls-files', '-z', '--cached'));
      return { files: plain.files, partial: true };
    } catch (e) {
      // NOT the same as a read failure, and not disclosed. There is nothing committed here, so
      // nothing the folder names could be overruling and nothing hidden from an agent: the name
      // rule is simply the only rule, exactly as it was before this change. An extracted
      // tarball, a vendored copy or an unpacked package would otherwise carry "OpenLore could
      // not read git's list of tracked files" on every answer it ever gives.
      // Decided on what is ON DISK, never on git's stderr. git's prose is translated, so a
      // classifier reading it works only where the locale is English; worse, `fatal: not a git
      // repository: (null)` is also what a linked worktree whose gitdir has been pruned says —
      // a work tree with committed source physically present, which would then be walked by
      // name alone with nothing disclosed. A `.git` entry here or above means a repository IS
      // present and something else went wrong, which is a read failure and is disclosed.
      void e;
      return { reason: (await hasGitEntryAtOrAbove(root)) ? 'unavailable' : 'not-a-repository' };
    }
  }
}

/**
 * Check if a file has a shebang line
 */
async function hasShebang(filePath: string): Promise<boolean> {
  try {
    const s = await stat(filePath);
    if (s.size > MAX_READ_SIZE) return false;
    const content = await readFile(filePath, { encoding: 'utf-8', flag: 'r' });
    return content.startsWith('#!');
  } catch {
    return false;
  }
}

/** {@link countLines}'s answer for a file whose head carries a NUL byte: binary content, not source. */
const BINARY_FILE = -2;
/** Bytes inspected for a NUL. Git's own binary heuristic looks at the first 8,000. */
const BINARY_PROBE_BYTES = 8000;

/**
 * Count lines in a file. Returns -1 for files larger than MAX_READ_SIZE, and {@link BINARY_FILE}
 * for a file with a NUL byte in its head — a video segment named `.ts`, a binary blob with a source
 * extension. Such a file is not source; parsing it built a single ERROR node with hundreds of
 * thousands of children that stalled analysis for minutes (found dogfooding mdn/dom-examples).
 */
async function countLines(filePath: string): Promise<number> {
  // One descriptor for both the size check and the bytes. `stat` then `readFile` described two
  // possibly DIFFERENT files: the analyzed repository controls this path, so a file that grew (or
  // was replaced) between the two calls passed the ceiling and was then read whole anyway. The
  // fstat and the read here cannot disagree, and the read stops at the size that was admitted.
  let handle: FileHandle | undefined;
  try {
    handle = await open(filePath, 'r');
    const size = (await handle.stat()).size;
    if (size > MAX_READ_SIZE) return -1;
    const buffer = Buffer.allocUnsafe(size);
    let total = 0;
    while (total < buffer.length) {
      const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total);
      if (bytesRead === 0) break; // truncated under us: count what the admitted size held
      total += bytesRead;
    }
    if (buffer.subarray(0, Math.min(total, BINARY_PROBE_BYTES)).includes(0)) return BINARY_FILE;
    return buffer.subarray(0, total).toString('utf-8').split('\n').length;
  } catch {
    return 0;
  } finally {
    await handle?.close().catch(() => {});
  }
}

/**
 * Check if file path matches test patterns
 */
function isTestFile(relativePath: string, fileName: string): boolean {
  // Check directory patterns
  for (const pattern of TEST_DIR_PATTERNS) {
    if (pattern.test(relativePath)) {
      return true;
    }
  }

  // Check file name patterns
  for (const pattern of TEST_FILE_PATTERNS) {
    if (pattern.test(fileName)) {
      return true;
    }
  }

  return false;
}

/**
 * Check if file is a configuration file
 */
function isConfigFile(fileName: string): boolean {
  for (const pattern of CONFIG_PATTERNS) {
    if (pattern.test(fileName)) {
      return true;
    }
  }
  return false;
}

/**
 * Check if file is likely generated
 */
function isGeneratedFile(fileName: string, relativePath: string): boolean {
  // Check common generated file patterns
  if (fileName.endsWith('.d.ts')) return true;
  if (fileName.endsWith('.generated.ts')) return true;
  if (fileName.endsWith('.generated.js')) return true;
  if (relativePath.includes('/generated/')) return true;
  if (relativePath.includes('/__generated__/')) return true;

  return false;
}

/**
 * Check if file might be an entry point
 */
async function isEntryPoint(
  fileName: string,
  relativePath: string,
  absolutePath: string,
  depth: number
): Promise<boolean> {
  const nameWithoutExt = basename(fileName, extname(fileName));

  // Check if name matches entry point patterns
  if (ENTRY_POINT_NAMES.has(nameWithoutExt.toLowerCase())) {
    return true;
  }

  // Files in src/, lib/, bin/ at depth 1 might be entry points. Note: `bin` is in
  // SKIP_DIRECTORIES, so a file under `bin/` only reaches this classifier when the user's
  // `includePatterns` override descends into it (see matchesIncludeLineage) — the branch is
  // reachable exactly on that path, not dead.
  if (depth === 1) {
    const dir = dirname(relativePath);
    if (['src', 'lib', 'bin'].includes(dir)) {
      return true;
    }
  }

  // Check for shebang
  if (await hasShebang(absolutePath)) {
    return true;
  }

  return false;
}

/**
 * Load and combine ignore patterns
 */
async function loadIgnorePatterns(rootPath: string): Promise<Ignore> {
  const ig = ignore();

  // Add built-in patterns for directories
  for (const dir of SKIP_DIRECTORIES) {
    ig.add(`${dir}/`);
  }

  // Add built-in patterns for files
  for (const ext of SKIP_EXTENSIONS) {
    ig.add(`*${ext}`);
  }

  for (const filename of SKIP_FILENAMES) {
    ig.add(filename);
  }

  // Load .gitignore
  try {
    const gitignorePath = join(rootPath, '.gitignore');
    const gitignoreContent = await readFile(gitignorePath, 'utf-8');
    ig.add(gitignoreContent);
  } catch {
    // .gitignore not found, continue without it
  }

  // Load .openlore-ignore (optional)
  try {
    const openloreIgnorePath = join(rootPath, '.openlore-ignore');
    const openloreIgnoreContent = await readFile(openloreIgnorePath, 'utf-8');
    ig.add(openloreIgnoreContent);
  } catch {
    // .openlore-ignore not found, continue without it
  }

  return ig;
}

/**
 * The built-in file rules: generated and binary content the walk never indexes, wherever it is.
 * Their own matcher so a file they reject can be reported as generated, rather than as excluded by
 * a setting the operator never wrote.
 */
function loadGeneratedFilePatterns(): Ignore {
  const ig = ignore();
  for (const ext of SKIP_EXTENSIONS) ig.add(`*${ext}`);
  for (const filename of SKIP_FILENAMES) ig.add(filename);
  return ig;
}

/** One ignore file, or an empty matcher when it is absent. */
async function loadIgnoreFile(rootPath: string, name: string): Promise<Ignore> {
  const ig = ignore();
  try {
    ig.add(await readFile(join(rootPath, name), 'utf-8'));
  } catch {
    // Optional ignore file.
  }
  return ig;
}

/** Ignore files are an operator boundary that repo-authored includes cannot cross. */
async function loadRepositoryIgnorePatterns(rootPath: string): Promise<Ignore> {
  const ig = ignore();
  for (const name of ['.gitignore', '.openlore-ignore']) {
    try {
      ig.add(await readFile(join(rootPath, name), 'utf-8'));
    } catch {
      // Optional ignore file.
    }
  }
  return ig;
}

/**
 * FileWalker class for traversing codebases
 */
export class FileWalker {
  private rootPath: string;
  private options: Required<FileWalkerOptions>;
  private ig: Ignore | null = null;
  /** Separate ignore instance used to check if a file matches includePatterns. */
  private igInclude: Ignore | null = null;
  private igRestrictedInclude: Ignore | null = null;
  /**
   * The exclusion layers, apart, so a skipped file can be reported with the layer that actually
   * rejected it. `this.ig` is their union and still decides directory pruning; a FILE is tested
   * against these in order, because "why was this not indexed?" has one true answer and
   * `excludePatterns` is the wrong one to give for a `.gitignore` match or a minified bundle.
   *
   * It is also what makes the tracked-source rule exact: `git add -f` is the author overruling
   * their own `.gitignore`, so that ONE layer is lifted for a tracked file inside an ambiguous
   * folder. `.openlore-ignore` is the operator's boundary, not the author's, and the built-in
   * generated-file rules are neither, so both still decide.
   */
  private igGitignore: Ignore | null = null;
  private igOpenloreIgnore: Ignore | null = null;
  private igGeneratedFile: Ignore | null = null;
  private igOperatorExclude: Ignore | null = null;
  private igOperatorNegation: Ignore | null = null;
  private igRepositoryIgnore: Ignore | null = null;
  /**
   * Glob-free directory prefixes of the include patterns. A directory on the lineage of any
   * of these must be descended even when a built-in skip / gitignore / excludePatterns rule
   * would otherwise prune it, so the documented "includePatterns override all exclusions"
   * contract holds at directory granularity, not only at file granularity.
   */
  private includePrefixes: string[] = [];
  /**
   * True when an include pattern begins with a glob segment (`**\/*.ts`, `*.ts`) and therefore
   * has no glob-free directory prefix to anchor on. Such a pattern can match a file at ANY depth,
   * so every directory is on its lineage — no directory may be pruned, or the override is a
   * silent no-op inside pruned trees.
   */
  private includeMatchesAnyDir = false;
  private restrictedIncludePrefixes: string[] = [];
  private restrictedIncludeMatchesAnyDir = false;
  /**
   * Where the walk stopped when it hit `maxFiles`, if it did. Non-null means the corpus is a
   * truncated prefix of the repository, and the walk summary must say so rather than present
   * a partial corpus as complete.
   */
  private truncatedAtPath: string | null = null;
  /**
   * Set once truncation is confirmed (an admissible file was denied because the cap was full).
   * Unwinds the recursion promptly instead of scanning the rest of the tree.
   */
  private stopWalk = false;
  /** Entries examined past the `maxFiles` cap while probing for an overflow file (see the bound). */
  private postCapEntriesExamined = 0;
  private files: FileMetadata[] = [];
  /**
   * Every file git tracks under the root, or null when there is no git list (no repository, a
   * timeout, an undecodable name). Null means the ambiguous folder names decide alone.
   */
  private trackedFiles: ReadonlySet<string> | null = null;
  /** Why {@link trackedFiles} is null, when it is. Disclosed in the summary. */
  private trackedListingReason: TrackedListingFailure | null = null;
  /** Build-named folders the walk OPENED on git's word, and how many files came from them. */
  private admittedDirectories = new Map<string, number>();
  /**
   * Did the walk meet a folder with one of the overrulable names at all — pruned by the name, or
   * entered because git vouched for it? The gate for a PARTIAL list: the names missing from it
   * are the ones that would have opened such a folder, or that live inside one the walk entered
   * and were then dropped as untracked. Gating that on "was pruned" hid the gap in the one place
   * it bites: a folder the list opened, whose own missing sibling is then called untracked.
   */
  /** Tracked SOURCE files, sorted, for the prefix lookup a skipped directory needs. */
  private trackedSourceSorted: string[] = [];
  /**
   * Every tracked path, sorted, so the walk can ask "does git track ANYTHING under here" as well
   * as "does git track source under here". The two answers name different reasons for one prune.
   */
  private trackedAllSorted: string[] = [];
  /**
   * The tracked source files that lie inside an {@link AMBIGUOUS_SOURCE_DIRECTORIES} folder: the
   * exact set the walk admits there, and the only files whose `.gitignore` match it overrides
   * (someone force-added them on purpose).
   */
  private trackedAmbiguousSource: ReadonlySet<string> = new Set();
  /** Every directory on the lineage of a {@link trackedAmbiguousSource} file: the walk must descend it. */
  private ambiguousOpenDirs: ReadonlySet<string> = new Set();
  private skippedTrackedSource: SkippedTrackedSourceFile[] = [];
  private skippedTrackedSourceOmitted = 0;
  /**
   * Case collisions past the examination cap. Its OWN count: folded into the skipped-source total
   * it asserted a skip that was never established — 1,001 collisions that all hold the same
   * content under both names, where nothing is missing, were reported as a source file git tracks
   * that the answer did not examine.
   */
  private foldCollisionsNotExamined = 0;
  /** Tracked source under a committed dependency tree, cache or virtualenv: counted, never named. */
  private dependencyTreeNotNamed = 0;
  /**
   * Does this filesystem fold case? Probed once per walk, because the one shape the case retry
   * exists for — git's spelling of a folder differing from the disk's, with a clean `git status` —
   * can only happen where it does.
   */
  private caseInsensitiveFs = false;
  /** `trackedSourceSorted`, lowercased and sorted by the lowercased key, for the case retry. */
  private trackedSourceLowerSorted: [string, string][] = [];
  /** Paths already recorded: one file, one record, whichever lane reaches it first. */
  private skippedTrackedSourceSeen = new Set<string>();
  /** Records held by the repository's own source, and by a generator: separate budgets. */
  private skippedOwnSource = 0;
  private skippedGeneratorWritten = 0;
  /** Generator-written records past their budget, said apart from the repository's own. */
  private skippedGeneratorWrittenOmitted = 0;
  private skippedCount = 0;
  private skippedReasons: Record<string, number> = {};
  private directoriesScanned = 0;
  private entriesExamined = 0;
  private fatalBudgetError: Error | null = null;
  /**
   * Counters keyed by file extension and by directory path. Both keys come from the
   * scanned repository, so a file whose extension or directory is literally `__proto__`
   * (or `constructor`) must never reach `Object.prototype`. A `Map` has no such sink;
   * it is materialized to a plain object for the public summary at the walk boundary.
   */
  private extensionCounts = new Map<string, number>();
  private directoryCounts = new Map<string, number>();

  constructor(rootPath: string, options: FileWalkerOptions = {}) {
    this.rootPath = rootPath;
    this.explicitPolicies = options.filePolicies;
    this.options = {
      filePolicies: options.filePolicies ?? {rules:[]},
      maxFiles: options.maxFiles ?? DEFAULT_MAX_FILES,
      includePatterns: options.includePatterns ?? [],
      restrictedIncludePatterns: options.restrictedIncludePatterns ?? [],
      excludePatterns: options.excludePatterns ?? [],
      protectedExcludePatterns: options.protectedExcludePatterns ?? [],
      maxDepth: options.maxDepth ?? DEFAULT_MAX_WALK_DEPTH,
      maxEntries: options.maxEntries ?? Math.min(1_000_000, Math.max(100_000, (options.maxFiles ?? DEFAULT_MAX_FILES) * 20)),
      maxFoldCollisions: options.maxFoldCollisions ?? MAX_FOLD_COLLISIONS,
      onProgress: options.onProgress ?? (() => {}),
      signal: options.signal ?? new AbortController().signal,
      concurrency: options.concurrency ?? 10,
    };
  }

  /** Real paths of directories already walked — stops a symlink cycle from walking forever. */
  private policy: FilePolicyResolver | undefined;
  private readonly explicitPolicies: FilePolicies | undefined;
  /**
   * Real path of every directory the walk has entered, to the REPOSITORY path it entered it by.
   * The second value is what makes `symlink:already-visited` answerable: the content of a
   * directory met twice is in the corpus under the FIRST path only, and the file-level rules were
   * re-evaluated against that path — a file-level `.gitignore` rule can reject it there while git
   * force-added it under the real path. So the walk must ask whether each file really arrived,
   * not assume it did.
   */
  private readonly visitedRealDirs = new Map<string, string>();

  /** The root, resolved, so confinement compares like with like when the root itself is a link. */
  private realRootPath = '';

  /** How many followed symlinks (dir or file) entered the corpus — disclosed in the summary. */
  private symlinkFollowedCount = 0;

  /** Record a skipped directory entry under a named reason. */
  private recordSkip(reason: SkipReason): void {
    this.skippedCount++;
    this.skippedReasons[reason] = (this.skippedReasons[reason] ?? 0) + 1;
  }

  /**
   * Derive, from one git file list, which ambiguous-named folders hold committed source and which
   * files inside them the walk may admit.
   *
   * A folder qualifies on a tracked file the walk would index ({@link isIndexableSourcePath}). A
   * tracked `build/report.pdf` is not a reason to walk `build/`; a tracked `build/http.ts` is.
   * Only directory segments count: a FILE named `build` cannot open anything.
   */
  private indexTrackedSource(listed: ReadonlySet<string>): void {
    // git reports the bytes in its index; `opendir` reports the bytes on disk. On macOS those
    // differ for any name with an accent — the index holds NFC (`core.precomposeunicode`), the
    // disk may hold NFD — so a tracked `build/café.ts` compared unequal to itself: it was
    // dropped, and the reason given was `untracked`, which is false. One normal form on both
    // sides, chosen once here, is the whole fix.
    const files = new Set<string>();
    for (const file of listed) files.add(normalizeRepositoryKey(file));
    this.trackedFiles = files;
    // The question is not "would the walk index this name" but "is this folder's content this
    // repository's SOURCE". Committing compiled output is ordinary — `outDir: "build"` for GitHub
    // Pages, a `bin/` of transpiled JS — and admitting it put a second `httpGet` in the graph
    // beside `src/httpGet.ts`, ranked it FIRST in `orient`, and offered it as the insertion point
    // with "no internal callers, add your feature here". A compiled twin is not a second
    // implementation to choose between: it is the same code, and naming it sends the agent to
    // edit a file the next build overwrites.
    // What may OPEN a folder named like build output, and be indexed from inside it: tracked
    // source a generator did not write. The disclosure lane below stays wider on purpose — it
    // names everything the walk would index — because a file missing from BOTH lanes is a
    // committed file an agent cannot find and cannot be told about.
    const derived = deriveAmbiguousTrackedSource(
      files,
      // The EXPORTED predicate, not a copy of its body: the watcher calls the same function, and
      // an inlined twin here is how the two lanes came to disagree about one file three times.
      (key: string) => isAdmissibleTrackedSource(key, files),
    );
    this.trackedAmbiguousSource = derived.files;
    this.ambiguousOpenDirs = derived.openDirs;
    const byPath = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
    this.trackedSourceSorted = [...files].filter(isNameableTrackedSource).sort(byPath);
    this.trackedSourceLowerSorted = this.trackedSourceSorted
      .map((f): [string, string] => [f.toLowerCase(), f])
      .sort((a, b) => byPath(a[0], b[0]));
    this.trackedAllSorted = [...files].sort(byPath);
  }

  /**
   * Name a tracked source file the walk did not index, so a later "not found" answer can say which
   * file holds the symbol and why it is absent — instead of "no function matching", which reads as
   * "no such function". Bounded; past the cap only the dropped count is kept.
   */
  private recordSkippedTrackedSource(posixPath: string, reason: SkipReason): void {
    if (this.trackedFiles === null) return;
    const key = normalizeRepositoryKey(posixPath);
    if (!this.trackedFiles.has(key)) {
      this.recordCaseFoldedTrackedSource(key);
      return;
    }
    // The SHARED predicate, not a copy of its body: the pruned-subtree lane filters its own array
    // with the same function, and the two disagreeing about one file is this change's oldest bug.
    if (!isNameableTrackedSource(key)) return;
    // A file with no extension that turned out to hold NUL bytes is a committed executable, not a
    // source file the operator would want indexed — `bin/tool`, a shipped `gradlew` wrapper
    // binary. Only a file whose name carries an extension can be named as source skipped for
    // being binary, which is the case the disclosure exists for: a `.ts` or `.proto` the walk
    // refused because something wrote a NUL into it.
    if (reason === 'binary' && !/\.[^./]+$/.test(key)) return;
    // A committed dependency tree, cache or generated output is not this repository's source, so
    // naming it would advise the operator to index someone else's code: a Go repository that
    // commits `vendor/` or a repository that commits `node_modules/` would otherwise fill the
    // whole disclosure, and a name that merely collides would be answered with its path.
    // Folders whose contents are never this repository's own source. Two groups, each a false
    // claim if named: a committed dependency tree or cache (naming it advises the operator to
    // index someone else's code, and a Go repository that commits `vendor/` would fill the whole
    // disclosure), and the spec corpus, whose prose mentions every symbol name in the system, so
    // a not-found answer would cite `openspec/specs/x/spec.md` for almost any name.
    //
    // A pruned DOT-directory is deliberately not a third group. It looks like noise (`.vscode/`,
    // `.changeset/`), and suppressing it was tried — but `.config/`, `.scripts/` and `.ci/` hold
    // hand-written code in real repositories, `includePatterns` IS the remedy for them, and
    // suppressing the class reopened exactly the silent hole this change exists to close. The
    // lookup only names a file whose text contains the symbol, so a `settings.json` that does
    // not mention it is never cited anyway.
    // The generated-output names are the one group NOT suppressed here. `dist/` is the most
    // common layout for committed build output in a JavaScript repository, and a hand-written
    // file in one is exactly the case this change exists for: the walk does not OPEN `dist/`
    // (its name is not one git may overrule), but refusing to name it left an agent asking about
    // the only declaration of a symbol with a bare "no such symbol" — the silence, one folder
    // name over. The sentence it gets is true and its remedy works.
    for (const seg of key.split('/').slice(0, -1)) {
      if (NEVER_SOURCE_DIRECTORIES.has(seg) && !GENERATED_OUTPUT_NAMES.has(seg)) {
        // COUNTED, though never named. Dropped outright, a repository that commits `vendor/`,
        // `node_modules/` or a `coverage/` tree wrote no artifact at all, and every not-found
        // answer in it then read as a whole index. The count says the index is not whole without
        // interpolating a path, which is what naming these would get wrong: the remedy for a
        // dependency tree is not to index it.
        if (DEPENDENCY_TREE_DIRECTORIES.has(seg)) this.dependencyTreeNotNamed++;
        return;
      }
    }
    // One record per path. Two lanes can reach one file — a case-only folder mismatch records it
    // from the pruned folder while its own rules record it again — and the artifact then counted
    // one file twice in every aggregate built from it.
    if (this.skippedTrackedSourceSeen.has(key)) return;
    // Marked seen BEFORE the budget check, so a path that reaches the recorder twice while over
    // budget raises the omitted count once. Counting it twice made the sentence about what was
    // not looked at larger than the number of files it stood for.
    this.skippedTrackedSourceSeen.add(key);
    // Two budgets, not one. A repository that commits a built `dist/` has thousands of bundles and
    // one hand-written file, and with a single cap the bundles filled all 10,000 records while the
    // file the whole change exists to name got none: measured at 10,050 committed bundles, the
    // force-added source file was absent from the record and the answer about it was an aggregate.
    // A generator-written record is output; it may not displace the repository's own source.
    const generatorWritten = isGeneratorWrittenPath(key);
    const used = generatorWritten ? this.skippedGeneratorWritten : this.skippedOwnSource;
    const budget = generatorWritten
      ? MAX_SKIPPED_GENERATOR_WRITTEN
      : MAX_SKIPPED_TRACKED_SOURCE - MAX_SKIPPED_GENERATOR_WRITTEN;
    if (used >= budget) {
      // Counted in its OWN lane. One counter said "1,000 further source files git tracks were not
      // looked at" of a thousand committed bundles — the inversion the two budgets exist to stop,
      // moved from the records into the sentence about them.
      if (generatorWritten) this.skippedGeneratorWrittenOmitted++;
      else this.skippedTrackedSourceOmitted++;
      return;
    }
    if (generatorWritten) this.skippedGeneratorWritten++; else this.skippedOwnSource++;
    // One normal form in the artifact, git's: a path recorded from the file loop came from the
    // disk and a path recorded from a pruned subtree came from git's index, and the two spellings
    // of one accented name would otherwise both appear.
    this.skippedTrackedSource.push({ path: key, reason });
  }

  /** Count a pruned subtree's skip and name the tracked source inside it, in one call. */
  private recordSkipUnder(posixDir: string, reason: SkipReason): void {
    this.recordSkip(reason);
    this.recordSkippedTrackedSourceUnder(posixDir, reason);
  }

  /**
   * Name every tracked source file under a directory the walk is about to prune. The whole subtree
   * disappears at once, so the files inside it are never visited one by one.
   *
   * Binary search over the sorted tracked-source list: a skipped `node_modules` in a repository
   * that commits its dependencies costs a lookup, not a scan.
   */
  private recordSkippedTrackedSourceUnder(posixDir: string, reason: SkipReason): void {
    if (this.trackedFiles === null || this.trackedSourceSorted.length === 0) return;
    // Normalized, because `trackedSourceSorted` holds git's NFC keys and this prefix comes from
    // the disk, where macOS may hold the same name decomposed. Unnormalized, a tracked
    // `café/.hidden/x.ts` under a pruned subtree was silently never named.
    const dir = normalizeRepositoryKey(posixDir);
    const prefix = dir === '' || dir === '.' ? '' : `${dir}/`;
    let low = 0;
    let high = this.trackedSourceSorted.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (this.trackedSourceSorted[mid] < prefix) low = mid + 1; else high = mid;
    }
    let named = 0;
    for (let i = low; i < this.trackedSourceSorted.length; i++) {
      const file = this.trackedSourceSorted[i];
      if (!file.startsWith(prefix)) break;
      this.recordSkippedTrackedSource(file, reason);
      named++;
    }
    if (named > 0 || prefix === '') return;
    // Only where the shape can exist. Without this probe the retry ran for EVERY pruned directory
    // that holds no tracked source — `node_modules/`, `coverage/`, an untracked `dist/` — and each
    // firing was an O(n) scan with an allocation per tracked path. Measured on a 1,500-package
    // monorepo shape: 42 s with it, 2.7 s without, and it found nothing in any of them.
    if (!this.caseInsensitiveFs) return;
    // Two tracked paths folding to one key is NOT only a case-sensitive filesystem's sibling
    // pair — git's index holds both spellings whatever the filesystem — but which of them the walk
    // met is then unknown, so neither is named from here. The pair where one spelling IS indexed
    // is `recordFoldCollisionsInIndex`, which can tell them apart.
    // Case, which `normalizeRepositoryKey` does not touch — it normalizes Unicode form only. On a
    // case-insensitive filesystem the index may spell a directory `Build/` while the disk spells
    // it `build/`, with `git status` clean, because git sees the file as present. The disk name is
    // what pruned the folder and what this prefix is built from, so the exact scan above names
    // nothing and a committed source file is in NEITHER lane.
    //
    // Disclosure only: what gets indexed is unchanged. The path named is git's spelling, which
    // opens on such a filesystem, so the text hit and the `--include` remedy both work. On a
    // case-sensitive filesystem the shape cannot arise and this scan finds nothing.
    // Its OWN reason, not the caller's. The remedy for the caller's reason does not work here:
    // the include pattern is matched against the path the walk built from the DISK, so
    // `--include Build/hand.ts` — the path this record names, and the only one git tracks —
    // matches no files, while `--include build/hand.ts` indexes it. A record whose one action is
    // a no-op is the defect rounds 9, 10 and 14 each closed somewhere else.
    // Binary search, on an array lowercased once per walk: the same shape as the exact lane above,
    // because a scan of every tracked path per pruned directory was 95% of the walk.
    const lowerPrefix = prefix.toLowerCase();
    let lo = 0;
    let hi = this.trackedSourceLowerSorted.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.trackedSourceLowerSorted[mid][0] < lowerPrefix) lo = mid + 1; else hi = mid;
    }
    for (let i = lo; i < this.trackedSourceLowerSorted.length; i++) {
      const [lower, file] = this.trackedSourceLowerSorted[i];
      if (!lower.startsWith(lowerPrefix)) break;
      // Not a file the walk already indexed. On a case-SENSITIVE filesystem two sibling folders
      // differing only in case coexist, so a lowercase prefix match may be a file under the OTHER
      // folder — indexed, with git and the disk agreeing about it — and naming it said OpenLore
      // could not find a file that is in the graph, with an action that is a no-op. The probe
      // above makes that unreachable; this is the second lock on the same door.
      if (this.files.some(f => normalizeRepositoryKey(f.path) === file)) continue;
      this.recordSkippedTrackedSource(file, 'case-differs-on-disk');
    }
  }

  /**
   * Two spellings in git's index, one file in the work tree. A repository authored where case
   * matters can hold `src/Thing.ts` and `src/thing.ts` as two different files; checked out where
   * case folds, only one of them is on disk. The walk indexes that one, never meets the other,
   * and no skip fires for it — so the content committed under the second spelling is absent from
   * the index with nothing said about it. That is a whole file's content, not a duplicate name.
   *
   * What a record means, exactly: the bytes git has for THIS path are not the bytes the walk
   * indexed. So the comparison is against the bytes on disk — the only thing the walk ever read —
   * and not against the sibling spelling's index entry. Comparing index to index named the wrong
   * path whenever the one work-tree file held the other spelling's content (any dirty work tree,
   * a half-resolved collision, an editor save): the answer then said a file was missing whose
   * content was in the graph, and sent the agent to `git show` for bytes it already had.
   *
   * Where git cannot answer — a conflicted path, a failed spawn — the record is written: an
   * unexamined gap is worse than a redundant sentence.
   */
  private async recordFoldCollisionsInIndex(): Promise<void> {
    if (!this.caseInsensitiveFs || this.trackedFiles === null) return;
    const indexedByFold = new Map<string, string>();
    for (const file of this.files) {
      const key = normalizeRepositoryKey(file.path);
      indexedByFold.set(key.toLowerCase(), key);
    }
    /**
     * Skipped paths by fold, so a pair whose ONE work-tree file was itself skipped is not read as
     * no pair at all. With nothing indexed for the fold key the loop used to `continue`: the
     * other spelling is tracked source, its content is in no file the walk opened, and the only
     * sentence the agent got named the other path — with a remedy that, applied, still never
     * surfaces this one.
     */
    const skippedByFold = new Map<string, string>();
    for (const key of this.skippedTrackedSourceSeen) skippedByFold.set(key.toLowerCase(), key);
    const pairs: [string, string][] = [];
    const unindexed: string[] = [];
    let beyondCap = 0;
    for (const tracked of this.trackedSourceSorted) {
      const indexed = indexedByFold.get(tracked.toLowerCase());
      if (indexed === undefined) {
        const skipped = skippedByFold.get(tracked.toLowerCase());
        // No bytes to compare against: nothing was indexed for this fold at all, so whatever git
        // holds under this spelling is in no file the walk read.
        if (skipped !== undefined && skipped !== tracked) unindexed.push(tracked);
        continue;
      }
      if (indexed === tracked) continue;
      // The disk spelling must be tracked TOO, or this is not a pair: a case-only rename on a
      // folding checkout (git tracks `src/Thing.ts`, the dirent is `src/thing.ts`, one index
      // entry) formed a pair against the file's own indexed self, and once the file was edited
      // the answer said "git tracks another path that differs from this one only in case" of a
      // repository that holds no such path — a false finding on every answer until the edit was
      // committed. That shape has its own reason, `case-differs-on-disk`.
      if (!this.trackedFiles.has(indexed)) continue;
      // COUNTED past the cap, not dropped. Breaking out of the loop put the collisions past it in
      // neither lane with nothing said, and a repository whose first 64 collisions are harmless
      // (the same blob under both names) spent the whole budget before reaching the one that was
      // not — the budget-starvation shape the walk's own probe was fixed for.
      if (pairs.length >= this.options.maxFoldCollisions) { beyondCap++; continue; }
      pairs.push([tracked, indexed]);
    }
    // Counted first: a walk that examined NO pair still has collisions to account for, and
    // returning before this said nothing about them.
    this.foldCollisionsNotExamined += beyondCap;
    for (const tracked of unindexed) this.recordSkippedTrackedSource(tracked, 'case-collides-in-index');
    if (pairs.length === 0) return;
    const git = await bytesWalkedAt(this.rootPath, [...new Set(pairs.flat())], this.options.signal);
    for (const [tracked, indexed] of pairs) {
      const onDisk = git?.walked.get(indexed);
      const committed = git?.committed.get(tracked);
      // The bytes git has for this path ARE the bytes the walk read, so nothing is missing.
      if (onDisk !== undefined && committed !== undefined && committed === onDisk) continue;
      this.recordSkippedTrackedSource(tracked, 'case-collides-in-index');
    }
  }

  /**
   * The same spelling difference as the pruned-folder retry, one level down: the case differs in
   * the FILE's own basename, inside a folder the walk OPENED. There is no lane for it at all —
   * the walk builds `build/hand.ts` from the disk, git tracks `build/Hand.ts`, so the tracked
   * lookup misses: the `.gitignore` line is not lifted (the file is not indexed) and the record
   * is refused at the same check. The pruned-folder retry cannot see it either, because the
   * folder was opened and so never scanned. That is the bare "no such symbol" this change exists
   * to remove, on this change's own headline shape, and it is how a case-only rename on a
   * case-folding checkout ordinarily ends up.
   *
   * Disclosure only, as at the folder level: what gets indexed is unchanged. The path named is
   * git's spelling, so the text lookup and the remedy both act on a path that opens.
   */
  private recordCaseFoldedTrackedSource(key: string): void {
    if (!this.caseInsensitiveFs) return;
    const lower = key.toLowerCase();
    let lo = 0;
    let hi = this.trackedSourceLowerSorted.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.trackedSourceLowerSorted[mid][0] < lower) lo = mid + 1; else hi = mid;
    }
    if (this.trackedSourceLowerSorted[lo]?.[0] !== lower) return;
    // Exactly one tracked path, or none is named. Two paths folding to one key is a sibling pair
    // that only a case-SENSITIVE filesystem can hold, and there either could be the file on disk:
    // naming one would be a statement about a file the walk never looked at.
    if (this.trackedSourceLowerSorted[lo + 1]?.[0] === lower) return;
    const file = this.trackedSourceLowerSorted[lo][1];
    if (file === key) return;
    // Not a file already in the graph: the same second lock the folder-level retry carries.
    if (this.files.some(f => normalizeRepositoryKey(f.path) === file)) return;
    this.recordSkippedTrackedSource(file, 'case-differs-on-disk');
  }

  /**
   * One directory, two repository paths. The walk indexed this directory's files under
   * `firstVisitedAs` and is meeting it again as `posixDir`; the file-level rules ran against the
   * first path, where a `.gitignore` line may match a name git force-added under this one. Each
   * tracked file here whose counterpart under the first path is NOT in the corpus is named, and
   * the rest are not, because for them nothing is missing.
   */
  private recordTrackedSourceMissedUnderAlias(posixDir: string, firstVisitedAs: string): void {
    if (this.trackedFiles === null || this.trackedSourceSorted.length === 0) return;
    const dir = normalizeRepositoryKey(posixDir);
    const prefix = dir === '' || dir === '.' ? '' : `${dir}/`;
    const first = normalizeRepositoryKey(firstVisitedAs);
    // Built here rather than kept current: a directory met twice is rare, and a parallel set of
    // every indexed path would be one more thing to keep in step with `this.files`.
    const indexed = new Set(this.files.map(f => normalizeRepositoryKey(f.path)));
    for (const file of this.trackedSourceSorted) {
      if (!file.startsWith(prefix)) continue;
      const suffix = file.slice(prefix.length);
      const alias = first === '' || first === '.' ? suffix : `${first}/${suffix}`;
      if (!indexed.has(alias)) this.recordSkippedTrackedSource(file, 'symlink:already-visited');
    }
  }

  /**
   * Does git track any file at all under this directory? Asked when a subtree inside an opened
   * ambiguous folder is pruned: tracked content that the walk would never index anywhere is
   * `generated`, and only a subtree git knows nothing about is `untracked`.
   */
  private tracksAnythingUnder(posixDir: string): boolean {
    if (this.trackedAllSorted.length === 0) return false;
    const dir = normalizeRepositoryKey(posixDir);
    const prefix = dir === '' || dir === '.' ? '' : `${dir}/`;
    let low = 0;
    let high = this.trackedAllSorted.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (this.trackedAllSorted[mid] < prefix) low = mid + 1; else high = mid;
    }
    return low < this.trackedAllSorted.length && this.trackedAllSorted[low].startsWith(prefix);
  }

  /**
   * Record where the walk hit the `maxFiles` cap. Only the first stop location wins.
   *
   * Three sites reach it, and they do not mean the same thing. One is the point where a file that
   * passed every skip check cannot be added because the corpus is full: there an analyzable file
   * really was dropped. The other two are budgets running out past a full corpus — the post-cap
   * probe and the entry budget — where nothing was denied and nothing past that point was looked
   * at. Those two set `truncatedUnassessed`, because a complete corpus can reach them (a trailing
   * run of empty directories is enough) and must not be called partial.
   */
  /**
   * The cap was reached, but no admissible file was ever DENIED: a probe or entry budget ran out
   * first. Whether anything lies past that point was not assessed, and the two must not share one
   * sentence — "the index holds only part of this repository" is false of a repository whose every
   * file is indexed, which a trailing run of empty directories is enough to produce.
   */
  private truncatedUnassessed = false;

  private markTruncated(atPath: string): void {
    if (this.truncatedAtPath === null) {
      this.truncatedAtPath = atPath.length > 0 ? toRepositoryPath(atPath) : '.';
    }
  }

  /**
   * Count one entry examined past a full corpus and, if the probe budget is spent, conservatively
   * declare truncation and arm the unwind. Returns true when the caller should stop. A no-op (and
   * false) while the corpus is not yet full — the probe only runs past the cap. Reaching the budget
   * without an admissible file means a large trailing all-skipped subtree: continuing would re-scan
   * the repository the cap exists to bound, and a corpus with that much beyond it is honestly partial.
   */
  private probePastCap(atPath: string): boolean {
    if (this.files.length < this.options.maxFiles) return false;
    this.postCapEntriesExamined++;
    if (this.postCapEntriesExamined > POST_CAP_PROBE_LIMIT) {
      if (this.truncatedAtPath === null) this.truncatedUnassessed = true;
      this.markTruncated(atPath);
      this.stopWalk = true;
      return true;
    }
    return false;
  }

  /**
   * Is `relativeDir` on the lineage of an include pattern — i.e. it either contains (is an
   * ancestor of) or lies under a directory an include pattern targets? Such a directory must
   * be descended regardless of any exclusion layer, or the include is a silent no-op because
   * its directory was pruned before any file inside it was ever tested.
   */
  private matchesIncludeLineage(relativeDir: string): boolean {
    // A glob-leading include pattern (`**/*.ts`, `*.ts`) can match at any depth, so no directory
    // may be pruned — every one is on its lineage.
    if (this.includeMatchesAnyDir) return true;
    if (this.includePrefixes.length === 0) return false;
    const dir = toRepositoryPath(relativeDir);
    if (dir === '' || dir === '.') return true;
    for (const prefix of this.includePrefixes) {
      if (dir === prefix || dir.startsWith(prefix + '/') || prefix.startsWith(dir + '/')) {
        return true;
      }
    }
    return false;
  }

  private matchesRestrictedIncludeLineage(relativeDir: string): boolean {
    if (this.restrictedIncludeMatchesAnyDir) return true;
    if (this.restrictedIncludePrefixes.length === 0) return false;
    const dir = toRepositoryPath(relativeDir);
    if (dir === '' || dir === '.') return true;
    return this.restrictedIncludePrefixes.some(prefix =>
      dir === prefix || dir.startsWith(prefix + '/') || prefix.startsWith(dir + '/'));
  }

  /**
   * Does any active nested `.gitignore` exclude this POSIX path? Each scope only governs its
   * own subtree (git semantics), so a pattern in `packages/app/.gitignore` never leaks to
   * `packages/lib/`. The directory holding a `.gitignore` is never excluded by its own file.
   *
   * BOUNDARY (deliberate): the root and nested `.gitignore` files are evaluated as INDEPENDENT
   * subtree filters (ignored if the root `this.ig` OR any scope says so), not as one git-style
   * depth-ordered chain. So a deeper `!important.log` that re-includes what a shallower `*.log`
   * excluded is NOT honored — the walker errs toward over-exclusion (a smaller, never a wrongly
   * larger, corpus). Same-file negation works (delegated to the `ignore` package). Full
   * cross-file negation precedence is a separate, larger change (it must not resurrect the
   * builtin skip dirs); see the follow-up task.
   */
  private isIgnoredByNested(posixRelPath: string, nested: NestedIgnore[]): boolean {
    for (const scope of nested) {
      const base = scope.baseDir;
      let sub: string;
      if (base === '' || base === '.') {
        sub = posixRelPath;
      } else if (posixRelPath === base || posixRelPath === base + '/') {
        continue;
      } else if (posixRelPath.startsWith(base + '/')) {
        sub = posixRelPath.slice(base.length + 1);
      } else {
        continue;
      }
      if (sub.length > 0 && scope.ig.ignores(sub)) return true;
    }
    return false;
  }

  /** Read a directory's own `.gitignore` (if any) into a subtree-scoped matcher. */
  private async loadDirectoryGitignore(
    dirPath: string,
    relativeDirPath: string,
  ): Promise<NestedIgnore | null> {
    try {
      const content = await readFile(join(dirPath, '.gitignore'), 'utf-8');
      const ig = ignore();
      ig.add(content);
      return { baseDir: toRepositoryPath(relativeDirPath), ig };
    } catch {
      return null;
    }
  }

  /**
   * Why this directory is skipped, or null to descend it.
   *
   * It returns the REASON, not a bare boolean, because the reason is what a later answer quotes:
   * a folder the operator excluded is skipped by `pattern`, and reporting that as
   * `directory:<name>` would tell the agent to lift a built-in rule it cannot lift, instead of the
   * setting it owns.
   */
  private shouldSkipDirectory(
    dirName: string,
    depth: number,
    relativeDir?: string,
    trackedOpen = false,
  ): SkipReason | null {
    // Check exclude patterns first: the operator's own rule is the honest reason when both it and
    // a built-in name apply.
    if (relativeDir) {
      for (const pattern of this.options.excludePatterns) {
        const normalized = toPosixPath(pattern).replace(/\/\*\*$/, '').replace(/\/$/, '');
        const posixDirPath = toRepositoryPath(relativeDir);
        if (posixDirPath === normalized || posixDirPath.startsWith(normalized + '/')) {
          return 'pattern';
        }
      }
    }

    // Always skip these directories — unless the name is one git can overrule and git told us it
    // holds committed source. The name is the ONLY layer the file list lifts: the dot-directory
    // rule, the not-at-root names and `excludePatterns` above all still decide.
    if (SKIP_DIRECTORIES.has(dirName) && !(trackedOpen && isAmbiguousSourceDirectory(dirName))) {
      // Noted so the "no git file list" disclosure can only be said where it is true.
      return `directory:${dirName}`;
    }

    // Skip hidden directories (dot-prefixed) — never contain analyzable source code.
    // Allow-list a few that hold CI/config metadata we DO want to detect.
    if (dirName.startsWith('.') && !ALLOW_DOT_DIRECTORIES.has(dirName)) {
      return `directory:${dirName}`;
    }

    // Skip these only when not at root
    if (depth > 0 && SKIP_DIRECTORIES_NOT_ROOT.has(dirName)) {
      return `directory:${dirName}`;
    }

    return null;
  }

  /**
   * Check if we should skip a file. `posixPath` is the caller's already-normalized relative path
   * (avoids re-running `toPosixPath` per file on the walk's hot path).
   */
  private shouldSkipFile(posixPath: string, trackedAdmitted = false): SkipReason | null {
    for (const pattern of this.options.protectedExcludePatterns) {
      const normalized = toPosixPath(pattern).replace(/\/\*\*$/, '').replace(/\/$/, '');
      if (posixPath === normalized || posixPath.startsWith(normalized + '/')) {
        return 'protected-pattern';
      }
    }
    // includePatterns override all exclusions — check first
    if (this.igInclude && this.igInclude.ignores(posixPath)) {
      return null;
    }
    if (
      this.igRestrictedInclude?.ignores(posixPath)
      && !this.igRepositoryIgnore?.ignores(posixPath)
    ) {
      return null;
    }

    // The operator's own rule first: it is the honest answer whenever it applies, and the only
    // one of these layers an operator reading the answer can act on directly.
    if (this.igOperatorExclude?.ignores(posixPath)) return 'pattern';
    for (const pattern of this.options.excludePatterns) {
      const normalized = toPosixPath(pattern).replace(/\/\*\*$/, '').replace(/\/$/, '');
      if (posixPath === normalized || posixPath.startsWith(normalized + '/')) {
        return 'pattern';
      }
    }

    // The operator's boundary, which a repository author cannot cross — so not lifted for a
    // tracked file either.
    if (this.igOpenloreIgnore?.ignores(posixPath)) return 'openlore-ignore';

    // A built-in skipped folder somewhere above the file. Load-bearing: `includePatterns` force
    // the DIRECTORY open, so without this test every other file in a pruned tree walks in behind
    // the one that was asked for. Lifted for a tracked file inside a folder the git list opened,
    // because the name is exactly what the list overrules.
    if (!trackedAdmitted) {
      const segments = posixPath.split('/');
      for (let i = 0; i < segments.length - 1; i++) {
        if (SKIP_DIRECTORIES.has(segments[i])) return `directory:${segments[i]}`;
      }
    }

    // A `!`-prefixed `excludePatterns` entry. The layers are independent matchers now, where the
    // old single ordered `ignore` instance let a later negation re-include what an earlier
    // pattern had rejected — so `excludePatterns: ['!keep.log']` beside a `*.log` line in
    // `.gitignore` admitted `keep.log`, and without this it no longer would.
    //
    // Where it sits is the whole point. `excludePatterns` reaches the walk through the TRUSTED
    // lane and a repository's own `.openlore/config.json` is merged into it, so every layer a
    // committed file could abuse is tested FIRST: the operator's own `excludePatterns` and
    // `.openlore-ignore` above, and the built-in directory deny list immediately above this, so
    // `['!**/*']` cannot pull a file out of `node_modules/` or `.git/`. What is left below it is
    // the repository's own `.gitignore` and the generated-file rules — the repository
    // re-including its own ignored file, which is what the setting is for.
    //
    // A FILE-level rule only: a `.gitignore`d directory is pruned before any file inside it is
    // tested, so `['!gen/**']` does not reach `gen/keep.ts`. An entry that matched nothing is
    // reported, below, with the unmatched include patterns.
    if (this.igOperatorNegation?.ignores(posixPath)) return null;

    // The one layer `git add -f` overrules, and only for a tracked file inside a folder the git
    // list opened.
    if (!trackedAdmitted && this.igGitignore?.ignores(posixPath)) return 'gitignore';

    // Generated or binary content the walk never indexes anywhere. Last, because it is the least
    // actionable: no setting includes a lock file or a minified bundle.
    if (this.igGeneratedFile?.ignores(posixPath)) return 'generated';

    return null;
  }

  /**
   * Which exclusion layer prunes this directory, or null. `shouldSkipDirectory`'s own
   * `excludePatterns` loop is a literal prefix match, so a glob pattern reaches here; the layers
   * are tested in the same order and for the same reason as in {@link shouldSkipFile}.
   */
  private directoryIgnoreLayer(posixSubPath: string, trackedOpen = false): SkipReason | null {
    const asDir = posixSubPath + '/';
    if (this.igOperatorExclude?.ignores(asDir)) return 'pattern';
    if (this.igOpenloreIgnore?.ignores(asDir)) return 'openlore-ignore';
    // `.gitignore` is the one layer a folder git vouched for lifts — `build/` in `.gitignore`
    // beside force-added source is the normal shape of a committed build folder, and honouring it
    // here would prune the subtree before any file was tested. The operator's own layers above
    // are NOT lifted, which is also what keeps the walk out of an opened folder's million
    // untracked entries when the operator said `excludePatterns: ['**/build']`.
    if (trackedOpen) return null;
    if (this.igGitignore?.ignores(asDir)) return 'gitignore';
    // A directory whose own NAME matches a generated-file rule (`out.min.js/`). Rare, and it was
    // pruned before this change through the same union, so it is kept.
    if (this.igGeneratedFile?.ignores(asDir)) return 'generated';
    return null;
  }

  /**
   * Walk a directory recursively
   */
  private async walkDirectory(
    dirPath: string,
    depth: number,
    nestedIgnores: NestedIgnore[] = [],
  ): Promise<void> {
    // Check for cancellation, or an already-confirmed truncation unwinding the recursion.
    if (this.options.signal.aborted || this.stopWalk) {
      return;
    }
    if (depth > this.options.maxDepth) {
      this.fatalBudgetError = new Error(`Repository walk depth budget exceeded (${this.options.maxDepth}) at ${toRepositoryPath(relative(this.rootPath, dirPath))}`);
      this.stopWalk = true;
      return;
    }

    this.directoriesScanned++;

    const relativeDirPath = relative(this.rootPath, dirPath);

    // Report progress
    this.options.onProgress({
      filesFound: this.files.length,
      directoriesScanned: this.directoriesScanned,
      currentPath: relativeDirPath || '.',
    });

    // The repository root's `.gitignore` is folded into `this.ig`; a nested one is added below,
    // scoped to this subtree so its patterns apply only where they live (git semantics).
    let activeNested = nestedIgnores;

    try {
      const dir = await opendir(dirPath);

      const entries: { name: string; isDirectory: boolean; isFile: boolean; isSymlink: boolean }[] =
        [];
      let hasGitignore = false;

      for await (const entry of dir) {
        this.entriesExamined++;
        if (this.entriesExamined > this.options.maxEntries) {
          if (this.files.length >= this.options.maxFiles) {
            // The entry budget, not a denied file: same unassessed answer as the probe's.
            if (this.truncatedAtPath === null) this.truncatedUnassessed = true;
            this.markTruncated(relativeDirPath);
          } else {
            this.fatalBudgetError = new Error(`Repository walk entry budget exceeded (${this.options.maxEntries})`);
          }
          this.stopWalk = true;
          break;
        }
        // A `Dirent` does NOT follow symlinks, so a symlink reports false for BOTH `isDirectory`
        // and `isFile` — it fell out of both lists below and was dropped with no `recordSkip` at
        // all. A repository laid out as `src -> packages/app/src` (pnpm and lerna workspaces, or
        // any shared checkout) was therefore analyzed as though `src` did not exist, and reported
        // success: "Files analyzed: 5", a green `doctor`, and `orient` confidently answering about
        // functions it had never opened. That is the failure this project's honesty contract
        // exists to prevent — a path we could not look at, served as a path with nothing in it.
        //
        // Resolve the link and classify it by its TARGET. Escapes and loops are handled below;
        // neither was previously possible only because nothing was followed.
        const isSymlink = entry.isSymbolicLink();
        /** This entry's repository-relative path, for a record written before the loops below. */
        const entryRepositoryPath = (): string =>
          toRepositoryPath(join(relativeDirPath, entry.name));
        let isDirectory = entry.isDirectory();
        let isFile = entry.isFile();
        if (!isDirectory && !isFile && isSymlink) {
          try {
            const target = await stat(join(dirPath, entry.name));
            isDirectory = target.isDirectory();
            isFile = target.isFile();
          } catch {
            // Broken link, or a target we may not stat. Disclosed, not silently dropped.
            //
            // NAMED here, which is where a link to a FILE really lands: a symlink dirent reports
            // `DT_LNK`, so `entry.isFile()` is false and this `stat` decides. A dangling link
            // therefore never reaches the file loop's own symlink branches, which is why the
            // record added for them was dead for the very case it documented.
            this.recordSkip('symlink:unresolvable');
            // BOTH lanes of the record, because this entry may be the path git tracks as a
            // DIRECTORY. A dangling link where a directory used to be never reaches the
            // directory loop, so `…Under` — the only call that names a pruned SUBTREE — was
            // never made and every tracked file beneath it was in neither lane. For a real
            // file `…Under` names nothing extra: it prefix-matches on `<path>/`.
            this.recordSkippedTrackedSource(entryRepositoryPath(), 'symlink:unresolvable');
            this.recordSkippedTrackedSourceUnder(entryRepositoryPath(), 'ancestor-not-a-directory');
            continue;
          }
        }
        // A pipe, socket or device — reached DIRECTLY as well as through a link. Under the
        // `isSymlink` gate this covered only the link case, so a tracked `src/pipe.ts` replaced
        // on disk by a FIFO fell past both lists below and was dropped with no record of any
        // kind: not in the index, not in the disclosure, not even in the per-reason skip counts.
        // Tracked source replaced on disk by a pipe is a committed file an agent cannot find,
        // which is the silence this change exists to remove.
        if (!isDirectory && !isFile) {
          this.recordSkip('not-a-regular-file');
          this.recordSkippedTrackedSource(entryRepositoryPath(), 'not-a-regular-file');
          // And the subtree: a path git tracks as a directory, replaced on disk by a pipe, left
          // its whole tracked subtree in neither lane while the per-reason count said one file.
          this.recordSkippedTrackedSourceUnder(entryRepositoryPath(), 'ancestor-not-a-directory');
          continue;
        }
        // A path git tracks as a DIRECTORY may be a regular file on disk, or a link to one. Then
        // `isFile` is true, the entry goes to the file loop below, and that loop never names a
        // SUBTREE — so everything git tracks beneath it was in neither lane, which is the very
        // case the two calls above were added for. For an ordinary file this is a no-op: the
        // prefix searched is `<path>/`, and a file has no children.
        if (isFile) {
          this.recordSkippedTrackedSourceUnder(entryRepositoryPath(), 'ancestor-not-a-directory');
        }
        if (isFile && entry.name === '.gitignore') hasGitignore = true;
        entries.push({ name: entry.name, isDirectory, isFile, isSymlink });
      }

      entries.sort((left, right) => left.name.localeCompare(right.name));

      // Load this directory's own `.gitignore` ONLY when the listing we just built actually
      // contains one. Probing `readFile('.gitignore')` in every directory was one doomed ENOENT
      // syscall per directory across the whole tree; the `opendir` above already told us whether
      // the file exists, so reuse that instead of asking the filesystem twice.
      if (depth > 0 && hasGitignore) {
        const local = await this.loadDirectoryGitignore(dirPath, relativeDirPath);
        if (local) activeNested = [...nestedIgnores, local];
      }

      // Process directories first, then files
      const directories = entries.filter((e) => e.isDirectory);
      const files = entries.filter((e) => e.isFile);

      // Process subdirectories
      for (const entry of directories) {
        if (this.options.signal.aborted || this.stopWalk) break;
        // Past a full corpus, bound how far we descend probing for an overflow file.
        if (this.probePastCap(relativeDirPath)) break;

        const subPath = join(dirPath, entry.name);
        const relativeSubPath = relative(this.rootPath, subPath);
        const posixSubPath = toRepositoryPath(relativeSubPath);

        // includePatterns override EVERY exclusion layer, including directory pruning: a
        // directory on the lineage of an include pattern is descended even when a built-in
        // skip dir, gitignore, or excludePatterns rule would prune it — otherwise the include
        // is a silent no-op because its directory vanished before any file was tested. The
        // file-level check (shouldSkipFile) still admits only the files that actually match.
        const protectedExclude = this.options.protectedExcludePatterns.some(pattern => {
          const normalized = toPosixPath(pattern).replace(/\/\*\*$/, '').replace(/\/$/, '');
          return posixSubPath === normalized || posixSubPath.startsWith(normalized + '/');
        });
        if (protectedExclude) {
          this.recordSkip('protected-pattern');
          this.recordSkippedTrackedSourceUnder(posixSubPath, 'protected-pattern');
          continue;
        }
        // git tracks source under this path, inside a folder whose NAME would prune it.
        const trackedOpen = this.ambiguousOpenDirs.has(normalizeRepositoryKey(posixSubPath));
        const trustedForceInclude = this.matchesIncludeLineage(relativeSubPath);
        const restrictedForceInclude = this.matchesRestrictedIncludeLineage(relativeSubPath)
          && !this.igRepositoryIgnore?.ignores(posixSubPath + '/')
          && !this.isIgnoredByNested(posixSubPath + '/', activeNested);
        const forceInclude = trustedForceInclude || restrictedForceInclude;

        if (!forceInclude) {
          const directorySkip = this.shouldSkipDirectory(entry.name, depth, relativeSubPath, trackedOpen);
          if (directorySkip) {
            this.recordSkip(directorySkip);
            this.recordSkippedTrackedSourceUnder(posixSubPath, directorySkip);
            continue;
          }

          // The ignore layers are skipped for a folder git vouched for: a `build/` line in
          // `.gitignore` is the normal case for a folder that also holds force-added source, and
          // honouring it here would prune the subtree before any file was tested.
          // Inside a folder the git list opened, descend only the subdirectories that lead to a
          // tracked file. Every other subtree is the build output the folder name promised: its
          // files are rejected one by one below anyway, so walking it buys nothing and spends the
          // entry budget — a repository that does not gitignore its `out/` can hold a million
          // entries there, and the walk would either exceed the budget or brand a complete corpus
          // truncated. Nothing is hidden by this: there is no tracked source under it to name.
          if (!trackedOpen && this.trackedFiles !== null && hasAmbiguousSourceSegment(posixSubPath)) {
            // `generated` when git DOES track content here and none of it is a file the walk
            // would index anywhere — a `build/sub/package-lock.json`. Calling that subtree
            // "untracked output" is false about a directory whose contents git tracks, and the
            // file-level branch below already draws exactly this distinction.
            this.recordSkip(this.tracksAnythingUnder(posixSubPath) ? 'generated' : 'untracked');
            // "Nothing is hidden by this" was true only before the generator-signal rule existed.
            // A subtree whose ONLY tracked source carries a generator signal is never opened, so
            // without this line its files are named nowhere and the answer about one of them is
            // the bare "no such symbol" this change exists to remove — one directory deeper than
            // the file branch above, which is why nine rounds did not see it. Only files the walk
            // indexes elsewhere are in `trackedSourceSorted`, so nothing else is named.
            this.recordSkippedTrackedSourceUnder(posixSubPath, 'generator-signal');
            continue;
          }

          // By LAYER, not through `this.ig`, which is their union: a directory excluded by a
          // glob `excludePattern` or by `.openlore-ignore` was reported as a `.gitignore` match,
          // so the operator was sent to look for a rule they had not written. The file-level test
          // already answers this precisely; this is the same question about a subtree. Asked for
          // an opened folder too, where it tests only the layers git's word does not lift.
          const ignoreLayer = this.directoryIgnoreLayer(posixSubPath, trackedOpen);
          if (ignoreLayer) {
            this.recordSkipUnder(posixSubPath, ignoreLayer);
            continue;
          }

          if (!trackedOpen) {
            // Check against nested `.gitignore` scopes active for this subtree
            if (this.isIgnoredByNested(posixSubPath + '/', activeNested)) {
              this.recordSkip('gitignore');
              this.recordSkippedTrackedSourceUnder(posixSubPath, 'gitignore');
              continue;
            }
          }
        }

        if (this.policy && !this.policy.admitted(posixSubPath,'index',true,true) && !this.policy.mayIncludeDescendant(posixSubPath)) {
          this.recordSkip('file-policy');
          this.recordSkippedTrackedSourceUnder(posixSubPath, 'file-policy');
          continue;
        }

        // Following symlinks makes two hazards reachable that could not occur while they were
        // being dropped, so both are handled HERE rather than left to chance.
        //
        //  - A link may point outside the repository (`node_modules/x -> /usr/lib/...`). Indexing
        //    that would put files the user never checked in into their graph.
        //  - A link may point at an ancestor (`d/up -> ../..`), which walks forever.
        //
        // The real path answers both: confinement is checked against it, and a directory already
        // visited under its real path is not walked twice. A hard-link cycle is impossible for
        // directories, so real-path identity is sufficient.
        let realSubPath: string;
        try {
          realSubPath = await realpath(subPath);
        } catch {
          this.recordSkipUnder(posixSubPath, 'symlink:unresolvable');
          continue;
        }
        if (!isConfinedPath(this.realRootPath, realSubPath)) {
          this.recordSkipUnder(posixSubPath, 'symlink:outside-root');
          continue;
        }
        const firstVisitedAs = this.visitedRealDirs.get(realSubPath);
        if (firstVisitedAs !== undefined) {
          // Counted always; named only for the files that did NOT arrive under the first path.
          // Naming them all said OpenLore could not read a file it had just read, on every
          // unfound name in the repository. Naming none of them lost the file that the first
          // path's own rules rejected: neither indexed nor nameable.
          this.recordSkip('symlink:already-visited');
          this.recordTrackedSourceMissedUnderAlias(posixSubPath, firstVisitedAs);
          continue;
        }
        this.visitedRealDirs.set(realSubPath, posixSubPath);

        // A directory reached THROUGH a symlink is now being analyzed rather than dropped. The
        // corpus is correct, but the walk summary must be able to explain why files under a link
        // appear — disclose the followed link, distinct from the skipped-link reasons above.
        if (entry.isSymlink) this.symlinkFollowedCount++;

        await this.walkDirectory(subPath, depth + 1, activeNested);
        if (this.stopWalk) break;
      }

      // Process files sequentially. The `maxFiles` cap is enforced AFTER the skip checks so the
      // truncation receipt fires only when a genuinely ADMISSIBLE file is denied — never on a
      // trailing empty/skipped entry, which would brand a complete corpus as partial.
      for (const entry of files) {
        if (this.options.signal.aborted || this.stopWalk) break;
        // Past a full corpus, bound how many skipped files we scan probing for an overflow file.
        if (this.probePastCap(relativeDirPath)) break;

        const filePath = join(dirPath, entry.name);
        const relativePath = relative(this.rootPath, filePath);
        const posixPath = toRepositoryPath(relativePath);

        // A nested `.gitignore` excludes its own subtree's files — unless an include pattern
        // overrides it, keeping includePatterns supreme over every exclusion layer.
        const includedByTrustedPattern = this.igInclude?.ignores(posixPath) ?? false;
        // A repo-authored include, which `shouldSkipFile` honours unless an ignore FILE excludes
        // the path. Consulted here too: without it the same `restrictedIncludePatterns` config
        // became a no-op inside an ambiguous folder the moment the repository had a `.git`.
        const includedByRestrictedPattern = (this.igRestrictedInclude?.ignores(posixPath) ?? false)
          && !(this.igRepositoryIgnore?.ignores(posixPath) ?? false);
        // Tracked source inside a folder the git list opened. Not a force-include: the operator's
        // exclusions, the file policy and the file cap all still apply below.
        const trackedAdmitted = this.trackedAmbiguousSource.has(normalizeRepositoryKey(posixPath));

        // Inside an ambiguous folder the walk only entered because git vouched for it, every other
        // file is the build output the folder name promised — including one in a subdirectory of
        // that folder with no tracked file of its own. Decided on the path, not on a set of
        // directories derived from the tracked files, so `pkg/build/stale/old.js` cannot slip in
        // behind a tracked `pkg/build/http.ts`.
        //
        // The built-in `build/` ignore pattern would also drop these files, so this check is not
        // the only thing keeping them out. It is here for two reasons: it names the real reason
        // (`untracked`, not `pattern`, which would point the operator at a setting they did not
        // write), and it makes "only the tracked files" a property of this rule rather than a
        // side effect of `loadIgnorePatterns` happening to list the same folder names.
        //
        // Only with a git list: without one the folder was pruned by name, and anything inside it
        // was reached through `includePatterns`, whose own rule decides below.
        if (
          this.trackedFiles !== null
          && !includedByTrustedPattern
          && !includedByRestrictedPattern
          && !trackedAdmitted
          && hasAmbiguousSourceSegment(posixParent(posixPath))
        ) {
          // `generated` says the file is tracked but is one the walk never indexes anywhere — a
          // lock file, a bundle, a binary. Saying `non-source` about a committed `.m` or `.proto`
          // was a falsehood; those are now admitted, and this branch no longer reaches them.
          const tracked = this.trackedFiles.has(normalizeRepositoryKey(posixPath));
          this.recordSkip(tracked ? 'generated' : 'untracked');
          // A rule that keeps a committed file out needs a safety net here too. Only the CLOSED
          // folder path writes a record, so without this line a generator signal inside an OPEN
          // folder put the file in neither lane: out of the index and unnameable in the answer.
          if (tracked) {
            // `generator-signal` only when the file IS one the walk indexes elsewhere: that is
            // the generator-signal rule rejecting it. A tracked lock file or archive here was
            // never source anywhere, and `recordSkippedTrackedSource` drops it in any case.
            this.recordSkippedTrackedSource(
              posixPath,
              isIndexableSourcePath(normalizeRepositoryKey(posixPath)) ? 'generator-signal' : 'generated',
            );
          } else {
            // `tracked` was asked with the key the walk built from the DISK, and git may spell
            // this same file with different case. Then this branch calls a committed source file
            // untracked, declines it, and writes no record: NEITHER lane, inside a folder the
            // walk opened, which is this change's own headline shape.
            this.recordCaseFoldedTrackedSource(normalizeRepositoryKey(posixPath));
          }
          continue;
        }

        if (!includedByTrustedPattern && !trackedAdmitted && this.isIgnoredByNested(posixPath, activeNested)) {
          this.recordSkip('gitignore');
          this.recordSkippedTrackedSource(posixPath, 'gitignore');
          continue;
        }

        // The layer that actually rejected it, so the disclosure names a cause that is true and a
        // setting that would work. Reporting every one of these as `pattern` told the operator
        // their `excludePatterns` excluded a file their `.gitignore` did.
        const fileSkip = this.shouldSkipFile(posixPath, trackedAdmitted)
          ?? (this.policy && !this.policy.admitted(posixPath, 'index', true) ? 'file-policy' : null);
        if (fileSkip) {
          this.recordSkip(fileSkip);
          this.recordSkippedTrackedSource(posixPath, fileSkip);
          continue;
        }

        // A symlinked FILE gets the SAME canonical confinement check the directory branch above
        // applies. It did not, and the asymmetry mattered: `src/x.ts -> /Users/victim/secrets.ts`
        // entered the corpus with no skip reason at all, so a host file the user never checked in
        // was handed to the extractors and the text index. (The fingerprinter re-checks and aborts
        // the whole analysis, which turned the same repo into a denial of service.) Confinement is
        // decided on the real path, exactly as for a directory, and the omission is DISCLOSED
        // under the existing symlink skip reasons rather than being silently smaller.
        if (entry.isSymlink) {
          let realFilePath: string;
          try {
            realFilePath = await realpath(filePath);
          } catch {
            // Named, as all three directory-loop symlink branches already are. Without this a
            // tracked `src/linked.ts` was in neither lane, and `describeSkipReason`'s `symlink:`
            // sentence — "read that file directly, or index its real path instead of the link" —
            // was unreachable for a FILE, which is the only shape that has a real path to index.
            this.recordSkip('symlink:unresolvable');
            this.recordSkippedTrackedSource(posixPath, 'symlink:unresolvable');
            continue;
          }
          if (!isConfinedPath(this.realRootPath, realFilePath)) {
            this.recordSkip('symlink:outside-root');
            this.recordSkippedTrackedSource(posixPath, 'symlink:outside-root');
            continue;
          }
        }

        // This file WOULD be analyzed — but the corpus is already full. That is a real
        // truncation: record where it happened and unwind. (The walk keeps scanning past the cap
        // only until this first admissible-but-denied file, so a genuinely oversized repo stops
        // promptly while an exact-fit repo is never mislabeled.)
        if (this.files.length >= this.options.maxFiles) {
          this.markTruncated(relativeDirPath);
          this.stopWalk = true;
          break;
        }

        // Count a followed symlinked file only once it ACTUALLY entered the corpus — processFile
        // swallows a stat/read failure, so incrementing before it would disclose a "followed" link
        // that was never analyzed.
        const added = await this.processFile(filePath, relativePath, entry.name, depth);
        if (added && entry.isSymlink) this.symlinkFollowedCount++;
      }
    } catch (e) {
      // Could not list the directory (permission denied, or a transient read error). Disclose
      // WHICH, so a permission-pruned subtree is not read as an ordinary hiccup — and name the
      // tracked source inside it, because a permission-denied subtree drops the whole thing.
      this.recordSkipUnder(toRepositoryPath(relative(this.rootPath, dirPath)), directorySkipReason(e));
    }
  }

  /**
   * Process a single file and collect metadata. Returns true when the file was added to the
   * corpus, false when a stat/read failure dropped it (recorded under a skip reason).
   */
  private async processFile(
    absolutePath: string,
    relativePath: string,
    fileName: string,
    depth: number
  ): Promise<boolean> {
    try {
      const fileStat = await stat(absolutePath);
      const extension = extname(fileName);
      const repositoryPath = toRepositoryPath(relativePath);
      const directory = dirname(repositoryPath);
      const lines = await countLines(absolutePath);
      if (lines === BINARY_FILE) {
        this.recordSkip('binary');
        this.recordSkippedTrackedSource(repositoryPath, 'binary');
        return false;
      }

      const metadata: FileMetadata = {
        path: repositoryPath,
        absolutePath,
        name: fileName,
        extension,
        size: fileStat.size,
        lines,
        depth,
        directory: directory === '.' ? '' : directory,
        isEntryPoint: await isEntryPoint(fileName, repositoryPath, absolutePath, depth),
        isConfig: isConfigFile(fileName),
        isTest: isTestFile(repositoryPath, fileName),
        isGenerated: isGeneratedFile(fileName, repositoryPath),
      };

      this.files.push(metadata);
      // Counted for the admit-direction receipt: a file indexed from inside a folder whose NAME
      // would have pruned it, which is the one thing this feature changes about a walk that
      // succeeds.
      // Only a folder GIT opened. Counting every ambiguous-named path put the line on a walk
      // where this feature changed nothing — a `build/` with nothing tracked in it, forced in by
      // `includePatterns` — and both halves were then false: git tracks nothing there, and
      // `--exclude` cannot reverse an include, so an operator following the advice saw no change.
      const opened = deepestOpenedFolder(repositoryPath, this.ambiguousOpenDirs);
      if (opened !== null) {
        this.admittedDirectories.set(opened, (this.admittedDirectories.get(opened) ?? 0) + 1);
      }

      // Update counts
      const ext = extension || '(no extension)';
      this.extensionCounts.set(ext, (this.extensionCounts.get(ext) ?? 0) + 1);

      const dir = directory === '' || directory === '.' ? '(root)' : directory;
      this.directoryCounts.set(dir, (this.directoryCounts.get(dir) ?? 0) + 1);
      return true;
    } catch (e) {
      this.recordSkip(directorySkipReason(e));
      return false;
    }
  }

  /**
   * Walk the codebase and collect file metadata
   */
  async walk(): Promise<FileWalkerResult> {
    // Resolve the root once. Confinement must compare real path against real path, or a repository
    // whose own root is reached through a symlink would judge every one of its directories to be
    // outside itself.
    this.realRootPath = await realpath(this.rootPath).catch(() => this.rootPath);
    this.visitedRealDirs.clear();
    this.visitedRealDirs.set(this.realRootPath, '');
    // Reset every accumulator so a re-used instance re-walks cleanly rather than double-counting.
    this.files = [];
    this.skippedCount = 0;
    this.skippedReasons = {};
    this.directoriesScanned = 0;
    this.entriesExamined = 0;
    this.fatalBudgetError = null;
    this.extensionCounts = new Map();
    this.directoryCounts = new Map();
    this.stopWalk = false;
    this.truncatedAtPath = null;
    // Reset with it, not left standing: a re-used walker carried the previous walk's "nothing was
    // denied" into one where a real file was, and the answer then told an agent the index was
    // whole in the direction that matters.
    this.truncatedUnassessed = false;
    this.postCapEntriesExamined = 0;
    this.symlinkFollowedCount = 0;
    this.includePrefixes = [];
    this.includeMatchesAnyDir = false;
    this.restrictedIncludePrefixes = [];
    this.restrictedIncludeMatchesAnyDir = false;
    this.trackedFiles = null;
    this.trackedListingReason = null;
    this.admittedDirectories = new Map();
    this.trackedSourceSorted = [];
    this.trackedAllSorted = [];
    this.trackedAmbiguousSource = new Set();
    this.ambiguousOpenDirs = new Set();
    this.skippedTrackedSource = [];
    this.skippedTrackedSourceOmitted = 0;
    this.foldCollisionsNotExamined = 0;
    this.dependencyTreeNotNamed = 0;
    this.skippedTrackedSourceSeen.clear();
    this.skippedOwnSource = 0;
    this.skippedGeneratorWritten = 0;
    this.skippedGeneratorWrittenOmitted = 0;

    // One `git ls-files` per walk, before any directory is pruned. Without it the ambiguous folder
    // names decide alone — the behaviour before this change — and the summary says so.
    const listed = await listTrackedFiles(this.rootPath, this.options.signal);
    if ('reason' in listed) {
      this.trackedListingReason = listed.reason;
    } else {
      // A partial list is still used — the names in it are real, and the folders they open hold
      // real source. It is only not evidence that a folder is EMPTY, which is what the disclosure
      // says.
      if (listed.partial) this.trackedListingReason = 'partial';
      this.indexTrackedSource(listed.files);
    }
    this.caseInsensitiveFs = await foldsCase(this.rootPath, this.trackedSourceSorted);

    // Only when rules exist. Protected patterns are enforced by the checks above, which match
    // case-sensitively; the rule matcher is veto-only and must not re-interpret them.
    this.policy = this.explicitPolicies?.rules.length ? new FilePolicyResolver(this.explicitPolicies) : undefined;
    // Load ignore patterns
    this.ig = await loadIgnorePatterns(this.rootPath);
    this.igRepositoryIgnore = await loadRepositoryIgnorePatterns(this.rootPath);

    // Add user-specified exclude patterns
    this.igGitignore = await loadIgnoreFile(this.rootPath, '.gitignore');
    this.igOpenloreIgnore = await loadIgnoreFile(this.rootPath, '.openlore-ignore');
    this.igGeneratedFile = loadGeneratedFilePatterns();
    this.igOperatorExclude = this.options.excludePatterns.length > 0 ? ignore() : null;
    // The `!` entries, collected separately and with the `!` stripped, so they can be asked as a
    // plain question ("did the operator ask to keep this?"). An `ignore` instance answers only
    // "is this ignored", and a negation inside it merely cancels its own earlier patterns — which
    // is no use once each layer is its own instance.
    const negations = this.options.excludePatterns
      .filter(pattern => pattern.startsWith('!'))
      .map(pattern => pattern.slice(1))
      .filter(pattern => pattern.trim().length > 0);
    this.igOperatorNegation = negations.length > 0 ? ignore().add(negations) : null;
    for (const pattern of this.options.excludePatterns) {
      this.ig.add(pattern);
      this.igOperatorExclude?.add(pattern);
    }

    // includePatterns override gitignore/excludePatterns at file level.
    // Add them as negated patterns so this.ig lets them through, and
    // build a separate igInclude instance for the direct excludePatterns check.
    if (this.options.includePatterns.length > 0) {
      this.igInclude = ignore();
      for (const pattern of this.options.includePatterns) {
        this.ig.add('!' + pattern);
        this.igInclude.add(pattern);
      }
      // Glob-free directory lineage of each include pattern, so directory pruning can honor
      // the "includePatterns override all exclusions" contract before pruning a directory.
      this.includePrefixes = this.options.includePatterns
        .map(includePatternPrefix)
        .filter((p) => p.length > 0);
      // An UNANCHORED pattern with no glob-free prefix (it starts with a glob, e.g. `**/*.ts` or
      // `*.ts`) can match a file at any depth, so it must force every directory open. An anchored
      // pattern (`/*.ts`) is root-relative: its lineage is captured by its prefix (empty here means
      // "root only", and root is always descended), so it must NOT force the whole tree open.
      this.includeMatchesAnyDir = this.options.includePatterns.some((p) => {
        const t = p.trim();
        return t.length > 0 && !t.startsWith('/') && includePatternPrefix(t) === '';
      });
    }
    if (this.options.restrictedIncludePatterns.length > 0) {
      this.igRestrictedInclude = ignore().add(this.options.restrictedIncludePatterns);
      this.restrictedIncludePrefixes = this.options.restrictedIncludePatterns
        .map(includePatternPrefix)
        .filter((p) => p.length > 0);
      this.restrictedIncludeMatchesAnyDir = this.options.restrictedIncludePatterns.some((p) => {
        const t = p.trim();
        return t.length > 0 && !t.startsWith('/') && includePatternPrefix(t) === '';
      });
    }

    // Start walking from root
    await this.walkDirectory(this.rootPath, 0);
    if (this.fatalBudgetError) throw this.fatalBudgetError;

    // An include pattern that matched NOTHING is a silent config no-op — the user asked to force
    // something in and it wasn't there (a typo, a wrong path). Surface it so the config failure is
    // visible rather than silently doing nothing. Checked against the admitted corpus; each
    // pattern gets its own matcher once, tested over the (usually scoped) file set.
    let includePatternsUnmatched: string[] | undefined;
    const allIncludePatterns = [
      ...this.options.includePatterns,
      ...this.options.restrictedIncludePatterns,
      // A `!` entry in `excludePatterns` is an include, so it belongs in the same disclosure: it
      // is a FILE-level rule, so an operator who writes `!gen/keep.ts` for a file inside a
      // `.gitignore`d directory gets nothing, because the directory was pruned before the file
      // was tested. That was silent — exactly the config no-op this receipt exists to surface.
      ...this.options.excludePatterns
        .filter(pattern => pattern.startsWith('!'))
        .map(pattern => pattern.slice(1))
        .filter(pattern => pattern.trim().length > 0),
    ];
    if (allIncludePatterns.length > 0 && !this.truncatedAtPath) {
      const admitted = this.files.map((f) => f.path);
      const unmatched = allIncludePatterns.filter((pat) => {
        if (pat.trim().length === 0) return false;
        const matcher = ignore().add(pat);
        return !admitted.some((p) => matcher.ignores(p));
      });
      if (unmatched.length > 0) includePatternsUnmatched = unmatched;
    }

    await this.recordFoldCollisionsInIndex();
    // Order must not decide what the answer says. The lane-local checks ask whether a file is
    // indexed YET, and directory entries are walked in collation order, so a record could be
    // written before the file it names was admitted — the answer then told an agent a file in the
    // graph was missing, with an action that does nothing. Asked once, at the end, against the
    // corpus the walk actually built: a path the index holds is never a path the index does not.
    const indexedKeys = new Set(this.files.map(f => normalizeRepositoryKey(f.path)));
    const skippedTrackedSourceFiles = this.skippedTrackedSource.filter(r => !indexedKeys.has(r.path));
    return {
      files: this.files,
      summary: {
        totalFiles: this.files.length,
        totalDirectories: this.directoriesScanned,
        byExtension: Object.fromEntries(this.extensionCounts),
        byDirectory: Object.fromEntries(this.directoryCounts),
        skippedCount: this.skippedCount,
        skippedReasons: this.skippedReasons,
        // Followed symlinks entered the corpus (a symlinked `src/`, a vendored file). The spec
        // requires the followed count be disclosed so a corpus reachable only through a link is
        // explainable from the summary alone, not just the SKIPPED links. Absent means none.
        ...(this.symlinkFollowedCount > 0 ? { symlinkFollowed: this.symlinkFollowedCount } : {}),
        // Include patterns the user set that matched no admitted file — a visible config no-op.
        ...(includePatternsUnmatched ? { includePatternsUnmatched } : {}),
        // Tracked source files the walk did not index, so a "not found" answer can name the file
        // and the reason instead of reading as "no such symbol". Absent means none were skipped.
        // The COUNTS are disclosure too. Gated on there being a named file, a walk that named
        // none and counted some said nothing at all: the collisions past the examination cap, and
        // the records past the budget, were then in neither lane with no number for them either.
        ...(skippedTrackedSourceFiles.length > 0
          || this.skippedTrackedSourceOmitted > 0
          || this.skippedGeneratorWrittenOmitted > 0
          || this.foldCollisionsNotExamined > 0
          || this.dependencyTreeNotNamed > 0
          ? {
            skippedTrackedSource: {
              files: [...skippedTrackedSourceFiles].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
              ...(this.skippedTrackedSourceOmitted > 0 ? { omitted: this.skippedTrackedSourceOmitted } : {}),
              ...(this.foldCollisionsNotExamined > 0
                ? { collisionsNotExamined: this.foldCollisionsNotExamined }
                : {}),
              ...(this.dependencyTreeNotNamed > 0
                ? { dependencyTreeNotNamed: this.dependencyTreeNotNamed }
                : {}),
              ...(this.skippedGeneratorWrittenOmitted > 0
                ? { omittedGeneratorWritten: this.skippedGeneratorWrittenOmitted }
                : {}),
            },
          }
          : {}),
        // A PARTIAL list is disclosed whatever else the walk met. `partial` is evidence about
        // the WHOLE record, not only about ambiguous folders: a name missing from the list is a
        // name `recordSkippedTrackedSourceUnder` cannot write, so a committed source file can be
        // pruned and never named under ANY folder the walk closed — a `gitignore`d `gen/` with
        // one undecodable filename in it needs no `build/` anywhere. Gating this on having met
        // an ambiguous folder put that file back behind a silence.
        //
        // That argument is STRONGEST with no list at all: then every name is missing, and
        // `recordSkippedTrackedSource` returns at `trackedFiles === null`, so a force-added
        // source file is in neither lane with no disclosure of any kind. Both codes mean a
        // repository IS present and its file list could not be read in full; a directory that
        // holds no repository is `not-a-repository`, which is decided from disk and stays
        // silent, so neither code is a standing false lead in an extracted tarball.
        ...(this.trackedListingReason === 'partial' || this.trackedListingReason === 'unavailable'
          ? { trackedListingUnavailable: this.trackedListingReason }
          : {}),
        // A partial corpus must announce itself: hitting `maxFiles` leaves the graph a truncated
        // prefix of the repository, which every downstream tool would otherwise present as the
        // whole repo. Absent means the walk completed within the cap.
        ...(this.admittedDirectories.size > 0
          ? {
              trackedSourceAdmitted: {
                directories: [...this.admittedDirectories]
                  .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
                  .map(([path, files]) => ({ path: `${path}/`, files })),
              },
            }
          : {}),
        ...(this.truncatedAtPath !== null
          ? {
            truncated: {
              limit: this.options.maxFiles,
              atPath: this.truncatedAtPath,
              ...(this.truncatedUnassessed ? { assessed: false as const } : {}),
            },
          }
          : {}),
      },
      rootPath: this.rootPath,
      timestamp: new Date().toISOString(),
    };
  }
}

/**
 * Convenience function to walk a directory
 */
export async function walkDirectory(
  rootPath: string,
  options?: FileWalkerOptions
): Promise<FileWalkerResult> {
  const walker = new FileWalker(rootPath, options);
  return walker.walk();
}
