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
import { OPENLORE_DIR, OPENSPEC_DIR } from '../../constants.js';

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

/** The setting that forces a skipped path back into the index, whatever skipped it. */
export const INCLUDE_SETTING = 'includePatterns';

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

/**
 * The names that skip a path even when git TRACKS it: a dependency tree, a version-control
 * directory, a cache, a generated output. A tracked file under one of these is not this
 * repository's source whoever committed it, so no file list overrules the name.
 *
 * The complement of {@link AMBIGUOUS_SOURCE_DIRECTORIES} over every group here: a scan with a git
 * file list uses this set for a tracked path and the wider set for an untracked one.
 */
export const NEVER_SOURCE_DIRECTORIES: ReadonlySet<string> = composeSkipDirectories(
  DEPENDENCY_DIRECTORIES,
  VCS_DIRECTORIES,
  TOOL_DIRECTORIES,
  GENERATED_OUTPUT_DIRECTORIES,
  CACHE_DIRECTORIES,
  FRAMEWORK_CACHE_DIRECTORIES,
  VIRTUALENV_DIRECTORIES,
);

/**
 * Directory names configuration inspection does not descend (it recommends OpenLore settings for a
 * repository). The ambiguous names are kept IN: a mobile repository keeps real configuration under
 * `android/` and `ios/`, and a committed `build/` can hold a tool config, so pruning them would
 * hide the settings this scan exists to find.
 */
export const CONFIGURATION_PRUNED_DIRECTORIES: ReadonlySet<string> = composeSkipDirectories(
  DEPENDENCY_DIRECTORIES,
  VCS_DIRECTORIES,
  TOOL_DIRECTORIES,
  GENERATED_OUTPUT_DIRECTORIES,
  CACHE_DIRECTORIES,
  FRAMEWORK_CACHE_DIRECTORIES,
  VIRTUALENV_DIRECTORIES,
);

/**
 * Directory names a test-file discovery walk does not descend. Its own name because two scans
 * share it (`coverage-analyzer.ts`, `test-suggester.ts`) and neither has a git file list, so the
 * ambiguous names decide alone there.
 */
export const TEST_SCAN_SKIP_DIRECTORIES: ReadonlySet<string> = composeSkipDirectories(
  DEPENDENCY_DIRECTORIES,
  VCS_DIRECTORIES,
  TOOL_DIRECTORIES,
  GENERATED_OUTPUT_DIRECTORIES,
  CACHE_DIRECTORIES,
  AMBIGUOUS_SOURCE_DIRECTORIES,
);

/**
 * Every name the file walker skips. The canonical set: a scan that indexes source starts here.
 */
export const SKIP_DIRECTORY_NAMES: ReadonlySet<string> = composeSkipDirectories(
  DEPENDENCY_DIRECTORIES,
  GENERATED_OUTPUT_DIRECTORIES,
  CACHE_DIRECTORIES,
  TOOL_DIRECTORIES,
  SPEC_DIRECTORIES,
  AMBIGUOUS_SOURCE_DIRECTORIES,
);
