/**
 * The one rule that decides which directory names a scan skips
 * (change: index-committed-build-sources).
 *
 * Ten scans in this codebase used to spell their own list of directory names to skip, and the
 * lists disagreed. Two consequences mattered. First, a scan that skipped `build/` by name hid
 * committed source: in a measured repository git tracked 60 source files under `pkg/build`, none
 * of them indexed, so 9 of 150 sampled functions could not be found and 37 call sites were
 * missed. Second, a scan that did NOT skip a name another scan did skip gave two answers about
 * the same tree.
 *
 * So the names live here, in named groups, and every scan composes its set from them with
 * {@link composeSkipDirectories}. `skip-directories.test.ts` fails when a scan spells a list of
 * its own.
 *
 * The load-bearing split is {@link AMBIGUOUS_SOURCE_DIRECTORIES} against every other group: those
 * names USUALLY hold build output and SOMETIMES hold committed source, so a scan with a git file
 * list must enter them for the files git tracks (see {@link isAmbiguousSourceDirectory}). Every
 * other group is a dependency tree, a cache, or a generated output: a tracked file there is not
 * this repository's source, so the name decides on its own.
 */
import { OPENLORE_DIR, OPENSPEC_DIR } from '../constants.js';

/** Dependency trees. Code here belongs to another project. */
export const DEPENDENCY_DIRECTORIES: readonly string[] = ['node_modules', 'vendor'];

/** Version-control metadata. */
export const VCS_DIRECTORIES: readonly string[] = ['.git', '.hg', '.svn'];

/** OpenLore's own working directory. */
export const TOOL_DIRECTORIES: readonly string[] = [OPENLORE_DIR];

/** The spec corpus. Read by the spec readers, never indexed as source. */
export const SPEC_DIRECTORIES: readonly string[] = [OPENSPEC_DIR];

/** Generated output whose directory name is never used for committed source. */
export const GENERATED_OUTPUT_DIRECTORIES: readonly string[] = ['dist', 'storybook-static', 'cdk.out'];

/**
 * Extensions that say a generator wrote the file, wherever it sits: a committed bundle. Code a
 * declaration can be read out of, unlike a lock file or an image — so such a file is NAMEABLE as
 * skipped — but output all the same, so it is read last and kept out of any aggregate that calls
 * records "source files git tracks".
 *
 * Here, not in the walker, because the reader needs the same list: keyed on the folder name alone,
 * 350 committed `static/js/*.min.js` crowded the one hand-written file out of a bounded lookup and
 * were then described to the agent as its own source.
 */
export const GENERATOR_WRITTEN_EXTENSIONS: readonly string[] = [
  '.min.js', '.min.css', '.bundle.js', '.chunk.js',
];

/** Did a generator write this file, by its own name or by the folder it sits in? */
export function isGeneratorWrittenPath(path: string): boolean {
  if (GENERATOR_WRITTEN_EXTENSIONS.some(e => path.endsWith(e))) return true;
  const names = new Set(GENERATED_OUTPUT_DIRECTORIES);
  return path.split('/').slice(0, -1).some(seg => names.has(seg));
}

/** Caches a tool rewrites. */
export const CACHE_DIRECTORIES: readonly string[] = ['__pycache__', 'coverage'];

/** Framework, bundler and editor caches. */
export const FRAMEWORK_CACHE_DIRECTORIES: readonly string[] = [
  '.next', '.nuxt', '.svelte-kit', '.turbo', '.parcel-cache', '.cache', '.vite',
  '.mypy_cache', '.pytest_cache', '.tox', '.ruff_cache', '.gradle', '.idea',
];

/** Python and tool virtual environments. */
export const VIRTUALENV_DIRECTORIES: readonly string[] = ['.venv', 'venv'];

/**
 * Names that usually hold build output and sometimes hold committed source: a generated client
 * under `build/`, a hand-written platform shim under `android/` or `ios/`, a Rust `target/` a
 * project uses for its own crate layout, a committed CLI under `bin/`.
 *
 * A scan that can ask git which files are tracked MUST enter these for the tracked source inside
 * them, and index only those files. A scan with no file list keeps skipping them by name, and says
 * so.
 */
export const AMBIGUOUS_SOURCE_DIRECTORIES: readonly string[] = [
  'build', 'out', 'target', 'bin', 'obj', 'android', 'ios',
];

/** Is this name one a git file list can overrule? */
export function isAmbiguousSourceDirectory(name: string): boolean {
  return AMBIGUOUS_DIRECTORY_SET.has(name);
}
const AMBIGUOUS_DIRECTORY_SET = new Set(AMBIGUOUS_SOURCE_DIRECTORIES);

/**
 * One skip set from the groups a scan needs. Returns a plain `Set` so a scan can keep adding the
 * few names only it knows about (a sizing scan's own output folder, say) without reaching for a
 * literal list of its own.
 */
export function composeSkipDirectories(...groups: readonly Iterable<string>[]): Set<string> {
  const out = new Set<string>();
  for (const group of groups) for (const name of group) out.add(name);
  return out;
}

/**
 * A regular expression that matches any POSIX path lying inside one of `names`, for the two scans
 * that filter a path list rather than walk a tree. Anchored on a segment boundary at both ends, so
 * `rebuild/x.ts` is not read as `build/`.
 */
export function skipDirectorySegmentPattern(names: Iterable<string>): RegExp {
  const alternation = [...names]
    .map(name => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .sort((a, b) => b.length - a.length || (a < b ? -1 : 1))
    .join('|');
  // An EMPTY set matches nothing. Without this, `(?:^|/)(?:)/` matches an absolute path and any
  // path holding a doubled slash, so a scan handed an empty set excluded files rather than none.
  if (alternation.length === 0) return /(?!)/;
  return new RegExp(`(?:^|/)(?:${alternation})/`);
}

/**
 * What one git file list says about the ambiguous folder names: which files inside them a scan may
 * admit, and which directories it must descend to reach them.
 */
export interface AmbiguousTrackedSource {
  /** Tracked source files that lie inside an {@link AMBIGUOUS_SOURCE_DIRECTORIES} folder. */
  files: ReadonlySet<string>;
  /**
   * Every directory on the lineage of those files, the ancestors ABOVE the ambiguous folder
   * included: a `.gitignore` or a skip name higher up would otherwise prune the path before the
   * scan ever reached the folder git told us about.
   */
  openDirs: ReadonlySet<string>;
}

/**
 * Read a git file list into the three sets above. One derivation, shared by the walker and the
 * watcher, so the index and the live updates cannot disagree about which files a `build/` folder
 * contributes.
 *
 * `isSource` decides what counts as source — a tracked `build/report.pdf` is not a reason to walk
 * `build/`, a tracked `build/http.ts` is. Passed in so this module stays a leaf. Paths must be
 * repository-relative and POSIX-separated. Only directory segments count: a FILE named `build`
 * cannot open anything.
 */
export function deriveAmbiguousTrackedSource(
  tracked: Iterable<string>,
  isSource: (path: string) => boolean,
): AmbiguousTrackedSource {
  const files = new Set<string>();
  const openDirs = new Set<string>();
  for (const file of tracked) {
    if (!hasAmbiguousSourceSegment(posixParent(file))) continue;
    if (!isSource(file)) continue;
    files.add(file);
    const segments = file.split('/');
    for (let i = 0; i < segments.length - 1; i++) {
      openDirs.add(segments.slice(0, i + 1).join('/'));
    }
  }
  return { files, openDirs };
}

/**
 * Is any segment of this directory path an ambiguous folder name? The test for "inside a folder
 * that is build output until git says otherwise", which is what bounds the tracked-only rule.
 *
 * It reads the path, not a derived set of directories, because a subdirectory of such a folder
 * that happens to hold no tracked file is still inside it: `pkg/build/stale/old.js` is build
 * output even though nothing on its own lineage is tracked.
 */
export function hasAmbiguousSourceSegment(posixDirPath: string): boolean {
  if (posixDirPath.length === 0 || posixDirPath === '.') return false;
  return posixDirPath.split('/').some(isAmbiguousSourceDirectory);
}

/** The POSIX parent directory of a repository path: `pkg/build/a.ts` -> `pkg/build`, `a.ts` -> ``. */
export function posixParent(posixPath: string): string {
  const cut = posixPath.lastIndexOf('/');
  return cut < 0 ? '' : posixPath.slice(0, cut);
}

/*
 * ---------------------------------------------------------------------------------------------
 * One set per scan.
 *
 * A scan's set is ITS OWN, composed here from the groups above. This module exists so the names
 * live in one place and a scan cannot spell a list of its own — NOT so every scan skips the same
 * tree. A scan's set answers a question only that scan asks: test discovery looks for test files,
 * configuration inspection looks for settings, the sizing scan only has to decide "big or small".
 * Flattening them into one maximal set widens every scan to the union of all of them, and a
 * widened scan reports a tree it never looked at as a tree with nothing in it.
 *
 * So each set below reproduces what that scan skipped before this module existed, and any
 * difference from it is stated with the reason. The ambiguous names are overruled by a git file
 * list ONLY in the two scans that hold one: the walker and the watcher.
 * ---------------------------------------------------------------------------------------------
 */

/**
 * The names that skip a path even when git TRACKS it: a dependency tree, a version-control
 * directory, a cache, a generated output. A tracked file under one of these is not this
 * repository's source whoever committed it, so no file list overrules the name — and naming one
 * in a disclosure would advise the operator to index another project's code.
 *
 * The complement of {@link AMBIGUOUS_SOURCE_DIRECTORIES} over every group above, and it is
 * composed that way rather than listed, so the two cannot drift apart: a name added to a group is
 * either ambiguous or never source, and the compiler cannot tell which, but a reader adding it to
 * a group above will see both sets here.
 *
 * {@link SPEC_DIRECTORIES} belongs here. A spec corpus is prose ABOUT the code and mentions every
 * symbol name in the system, so naming `openspec/specs/x/spec.md` to an agent that could not find
 * a function is a false lead for almost any name — and `includePatterns`, the setting a disclosure
 * would offer for it, would index the prose as source.
 */
export const NEVER_SOURCE_DIRECTORIES: ReadonlySet<string> = composeSkipDirectories(
  DEPENDENCY_DIRECTORIES,
  VCS_DIRECTORIES,
  TOOL_DIRECTORIES,
  SPEC_DIRECTORIES,
  GENERATED_OUTPUT_DIRECTORIES,
  CACHE_DIRECTORIES,
  FRAMEWORK_CACHE_DIRECTORIES,
  VIRTUALENV_DIRECTORIES,
);

/**
 * A committed dependency tree, cache or virtualenv: never this repository's own source, but a
 * place a source FILE really can be, so a tracked path under one is counted in the disclosure
 * even though it is never named. The other never-source groups are left out of that count on
 * purpose: `.git` is not walked, OpenLore's own folder is its output, and a spec corpus is prose
 * about the code, so a count of those would be a standing number that stands for nothing.
 */
export const DEPENDENCY_TREE_DIRECTORIES: ReadonlySet<string> = composeSkipDirectories(
  DEPENDENCY_DIRECTORIES,
  CACHE_DIRECTORIES,
  FRAMEWORK_CACHE_DIRECTORIES,
  VIRTUALENV_DIRECTORIES,
);

/**
 * Every name the file walker skips. The canonical set: a scan that indexes source starts here.
 * The ambiguous names in it are lifted per-folder by the walk's git file list.
 */
export const SKIP_DIRECTORY_NAMES: ReadonlySet<string> = composeSkipDirectories(
  DEPENDENCY_DIRECTORIES,
  GENERATED_OUTPUT_DIRECTORIES,
  CACHE_DIRECTORIES,
  TOOL_DIRECTORIES,
  SPEC_DIRECTORIES,
  AMBIGUOUS_SOURCE_DIRECTORIES,
);

/**
 * What the watcher does not watch. The spec corpus is deliberately absent: the watcher indexes
 * spec files, which the walker does not.
 *
 * `build`, `target` and `obj` are the only ambiguous names here, and the watcher's git file list
 * lifts them per-folder, so an edit to a tracked `pkg/build/http.ts` reaches the index. The other
 * four ambiguous names (`out`, `bin`, `android`, `ios`) are NOT in this set, exactly as before:
 * the file list is read once at startup, so adding them would stop watching a file created under
 * `android/` during the session — a loss the walker's one-shot read does not have.
 */
export const WATCHER_IGNORED_DIRECTORIES: ReadonlySet<string> = composeSkipDirectories(
  VCS_DIRECTORIES,
  TOOL_DIRECTORIES,
  DEPENDENCY_DIRECTORIES,
  CACHE_DIRECTORIES,
  FRAMEWORK_CACHE_DIRECTORIES,
  VIRTUALENV_DIRECTORIES,
  ['dist'],
  ['build', 'target', 'obj'],
);

/**
 * Directory names configuration inspection does not descend (it recommends OpenLore settings for
 * a repository). `build` and `target` stay in: the scan has no file list, and its budget is spent
 * better on a repository's own tree than on a Rust `target/` or a Gradle `build/`, which are the
 * largest trees in those repositories and hold no settings.
 */
export const CONFIGURATION_PRUNED_DIRECTORIES: ReadonlySet<string> = composeSkipDirectories(
  VCS_DIRECTORIES,
  TOOL_DIRECTORIES,
  DEPENDENCY_DIRECTORIES,
  VIRTUALENV_DIRECTORIES,
  ['dist', 'build', 'target'],
  ['__pycache__', 'coverage', '.cache', '.next'],
);

/**
 * Directory names a test-file discovery walk does not descend (`coverage-analyzer.ts`,
 * `test-suggester.ts`).
 *
 * `build` stays in and `android`, `ios`, `out`, `bin`, `target` and `obj` stay out, both as
 * before. This walk has no git file list, so it cannot tell a committed test from a copy of one
 * in build output — and the two errors are not symmetric. Missing a real test reports a covered
 * scenario as uncovered; finding a generated copy of a test reports an uncovered scenario as
 * covered, which is the error an agent acts on. Widening it is its own change, and needs the file
 * list to be safe.
 */
export const TEST_SCAN_SKIP_DIRECTORIES: ReadonlySet<string> = composeSkipDirectories(
  ['node_modules'],
  ['.git'],
  TOOL_DIRECTORIES,
  ['dist', 'build'],
);

/** Directory names the mtime staleness fallback does not walk (`cli/preflight/diff.ts`). */
export const PREFLIGHT_SKIP_DIRECTORIES: ReadonlySet<string> = composeSkipDirectories(
  ['node_modules'],
  ['.git'],
  TOOL_DIRECTORIES,
  ['dist', 'build', 'out', 'coverage'],
);

/**
 * Directory names the auto-init sizing scan does not count. Its answer is only ever "at or above
 * the ceiling?", and a count that is too LOW is the dangerous direction — it lets background
 * auto-init fire on a repository too big for it — so this set is not widened without measuring.
 */
export const SIZING_SKIP_DIRECTORIES: ReadonlySet<string> = composeSkipDirectories(
  ['.git'],
  TOOL_DIRECTORIES,
  DEPENDENCY_DIRECTORIES,
  VIRTUALENV_DIRECTORIES,
  ['dist', 'build', 'out', 'target'],
  ['__pycache__', '.next', '.nuxt', '.cache', 'coverage'],
);

/**
 * Depth-1 directory names nested-manifest project detection does not look in. `android` stays
 * out: a repository whose only manifest is `android/build.gradle` is detected as a JVM project.
 */
export const NESTED_MANIFEST_SKIP_DIRECTORIES: ReadonlySet<string> = composeSkipDirectories(
  DEPENDENCY_DIRECTORIES,
  ['.git'],
  TOOL_DIRECTORIES,
  ['dist', 'build', 'target', 'coverage'],
  ['.venv'],
);

/**
 * Service-contract discovery's two sets: what it skips in an UNTRACKED file, and what it skips
 * even in a tracked one. Both unchanged, and `docs/contracts.md` enumerates them to the user, so
 * widening either one makes that published sentence false.
 */
export const CONTRACT_SKIP_DIRECTORIES: ReadonlySet<string> = composeSkipDirectories(
  DEPENDENCY_DIRECTORIES,
  ['.git'],
  ['dist', 'build'],
);
export const CONTRACT_TRACKED_SKIP_DIRECTORIES: ReadonlySet<string> = composeSkipDirectories(
  ['node_modules'],
);

/**
 * Directory names the IaC and environment declaration scan skips. `build` stays in: that scan's
 * file list is `--cached --others`, tracked AND untracked-not-ignored, so it cannot tell a
 * committed `build/deploy.yaml` from one a build just rendered there.
 */
export const IAC_SCAN_SKIP_DIRECTORIES: ReadonlySet<string> = composeSkipDirectories(
  DEPENDENCY_DIRECTORIES,
  ['.git'],
  TOOL_DIRECTORIES,
  ['dist', 'build'],
);

/**
 * Directory names environment-variable extraction skips. `build` is the one name this change
 * removes from a scan: extraction reads the files the WALKER yielded, so leaving it in would hand
 * back a committed `pkg/build/config.ts` with its environment variables unreported — the same
 * half-indexed answer this change exists to end.
 */
export const ENV_EXTRACTION_SKIP_DIRECTORIES: ReadonlySet<string> = composeSkipDirectories(
  ['node_modules'],
  TOOL_DIRECTORIES,
  ['dist', 'coverage'],
);
