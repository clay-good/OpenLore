/**
 * The one shared skip rule, and the guard that keeps it the only one
 * (change: index-committed-build-sources).
 */
import { describe, it, expect } from 'vitest';
import { readFile } from 'node:fs/promises';
import { relative, resolve } from 'node:path';
import { glob } from 'node:fs/promises';
import {
  AMBIGUOUS_SOURCE_DIRECTORIES,
  CACHE_DIRECTORIES,
  CONFIGURATION_PRUNED_DIRECTORIES,
  CONTRACT_SKIP_DIRECTORIES,
  CONTRACT_TRACKED_SKIP_DIRECTORIES,
  DEPENDENCY_DIRECTORIES,
  ENV_EXTRACTION_SKIP_DIRECTORIES,
  IAC_SCAN_SKIP_DIRECTORIES,
  NESTED_MANIFEST_SKIP_DIRECTORIES,
  PREFLIGHT_SKIP_DIRECTORIES,
  SIZING_SKIP_DIRECTORIES,
  FRAMEWORK_CACHE_DIRECTORIES,
  GENERATED_OUTPUT_DIRECTORIES,
  SKIP_DIRECTORY_NAMES,
  NEVER_SOURCE_DIRECTORIES,
  TEST_SCAN_SKIP_DIRECTORIES,
  VCS_DIRECTORIES,
  VIRTUALENV_DIRECTORIES,
  WATCHER_IGNORED_DIRECTORIES,
  composeSkipDirectories,
  deriveAmbiguousTrackedSource,
  hasAmbiguousSourceSegment,
  isAmbiguousSourceDirectory,
  posixParent,
  skipDirectorySegmentPattern,
} from './skip-directories.js';

/** Every name any group or any scan's set holds: what the guard below looks for. */
const CANONICAL = new Set([
  ...SKIP_DIRECTORY_NAMES,
  ...WATCHER_IGNORED_DIRECTORIES,
  ...CONFIGURATION_PRUNED_DIRECTORIES,
  ...TEST_SCAN_SKIP_DIRECTORIES,
  ...DEPENDENCY_DIRECTORIES,
  ...VCS_DIRECTORIES,
  ...GENERATED_OUTPUT_DIRECTORIES,
  ...CACHE_DIRECTORIES,
  ...FRAMEWORK_CACHE_DIRECTORIES,
  ...VIRTUALENV_DIRECTORIES,
  ...AMBIGUOUS_SOURCE_DIRECTORIES,
]);

/**
 * Collections that name two or more of the canonical directory names and are NOT a skip rule, each
 * with the reason. The guard below fails on anything not listed here, so a new scan either uses
 * {@link composeSkipDirectories} or says in one line why its list decides something else — the
 * same discipline `confidence-boundary.ts` applies to disclosure fields.
 */
const NOT_A_SKIP_RULE: Record<string, { why: string; times: number }> = {
  'src/core/services/generated-file-guard.ts: node_modules, vendor': {
    why: 'provenance markers: which edited file is vendored code, not which directory a scan enters',
    times: 1,
  },
  'src/core/analyzer/contract/types.ts: node_modules, vendor': {
    why: 'provenance markers for a vendored schema; the contract scan has its own tracked-file rule',
    times: 1,
  },
  'src/core/analyzer/domain-naming.ts: coverage, dist, node_modules, vendor': {
    why: 'path segments that may not become a DOMAIN name; the files are still indexed',
    times: 1,
  },
  'src/core/analyzer/domain-naming.ts: bin, build, dist, node_modules, obj, out, target, vendor': {
    why: 'path segments that may not become a DOMAIN name; the files are still indexed',
    times: 1,
  },
  'src/core/analyzer/entry-point-adapters.ts: build, coverage': {
    why: "Deno's own subcommand names, matched against a task script: `deno coverage` is a command",
    times: 1,
  },
  'src/cli/commands/view-files.ts: .git, .openlore': {
    why: 'directories the viewer never serves a file from (they hold tokens and git state); no scan uses it',
    times: 1,
  },
};

describe('the shared skip rule', () => {
  it('keeps the ambiguous names apart from the ones no file list overrules', () => {
    for (const name of AMBIGUOUS_SOURCE_DIRECTORIES) {
      expect(isAmbiguousSourceDirectory(name)).toBe(true);
      expect(SKIP_DIRECTORY_NAMES.has(name)).toBe(true);
    }
    for (const group of [DEPENDENCY_DIRECTORIES, VCS_DIRECTORIES, GENERATED_OUTPUT_DIRECTORIES,
      CACHE_DIRECTORIES, FRAMEWORK_CACHE_DIRECTORIES, VIRTUALENV_DIRECTORIES]) {
      for (const name of group) expect(isAmbiguousSourceDirectory(name)).toBe(false);
    }
  });

  it('gives the watcher the three ambiguous names its one-shot file list can vouch for', () => {
    // Set membership ONLY. The watcher's decision is `isIgnoredRelPath`, which applies the
    // walk's ambiguous-name rule on top of this set, so the four names absent here are ignored
    // all the same — asserting their absence under a title about what the watcher watches was
    // true of the set and false of the watcher. `mcp-watcher.test.ts` pins the behaviour.
    for (const name of ['build', 'target', 'obj']) {
      expect(WATCHER_IGNORED_DIRECTORIES.has(name)).toBe(true);
    }
    for (const name of ['out', 'bin', 'android', 'ios']) {
      expect(WATCHER_IGNORED_DIRECTORIES.has(name)).toBe(false);
    }
    // The watcher indexes spec files; the walker does not.
    expect(WATCHER_IGNORED_DIRECTORIES.has('openspec')).toBe(false);
    expect(SKIP_DIRECTORY_NAMES.has('openspec')).toBe(true);
  });

  it('keeps every scan that has no git file list skipping exactly what it skipped before', () => {
    // A scan's set answers a question only that scan asks. Flattening them into one maximal set
    // widens every scan to the union of all of them, and a widened scan reports a tree it never
    // looked at as a tree with nothing in it. These are the sets as they stood before the shared
    // rule existed; a change to one of them is a change to that scan's findings.
    expect([...TEST_SCAN_SKIP_DIRECTORIES].sort())
      .toEqual(['.git', '.openlore', 'build', 'dist', 'node_modules']);
    expect([...CONFIGURATION_PRUNED_DIRECTORIES].sort())
      .toEqual(['.cache', '.git', '.hg', '.next', '.openlore', '.svn', '.venv', '__pycache__',
        'build', 'coverage', 'dist', 'node_modules', 'target', 'vendor', 'venv']);
    // The other seven, which this test's own title claimed and did not check: deleting
    // `['dist','build','out','target']` from the sizing set — so auto-init's size estimate counts
    // every build-output file and can fire on a repository too big for it — left all 67 tests of
    // this file and `cold-start-bootstrap.test.ts` green.
    expect([...PREFLIGHT_SKIP_DIRECTORIES].sort())
      .toEqual(['.git', '.openlore', 'build', 'coverage', 'dist', 'node_modules', 'out']);
    expect([...SIZING_SKIP_DIRECTORIES].sort())
      .toEqual(['.cache', '.git', '.next', '.nuxt', '.openlore', '.venv', '__pycache__', 'build',
        'coverage', 'dist', 'node_modules', 'out', 'target', 'vendor', 'venv']);
    expect([...NESTED_MANIFEST_SKIP_DIRECTORIES].sort())
      .toEqual(['.git', '.openlore', '.venv', 'build', 'coverage', 'dist', 'node_modules',
        'target', 'vendor']);
    expect([...CONTRACT_SKIP_DIRECTORIES].sort())
      .toEqual(['.git', 'build', 'dist', 'node_modules', 'vendor']);
    expect([...CONTRACT_TRACKED_SKIP_DIRECTORIES].sort()).toEqual(['node_modules']);
    expect([...IAC_SCAN_SKIP_DIRECTORIES].sort())
      .toEqual(['.git', '.openlore', 'build', 'dist', 'node_modules', 'vendor']);
    // The one deliberate change: `build` is out, because this scan matches the RELATIVE path and
    // a declaration under a committed `build/` is a declaration.
    expect([...ENV_EXTRACTION_SKIP_DIRECTORIES].sort())
      .toEqual(['.openlore', 'coverage', 'dist', 'node_modules']);
    expect([...WATCHER_IGNORED_DIRECTORIES].sort())
      .toEqual(['.cache', '.git', '.gradle', '.hg', '.idea', '.mypy_cache', '.next', '.nuxt',
        '.openlore', '.parcel-cache', '.pytest_cache', '.ruff_cache', '.svelte-kit', '.svn',
        '.tox', '.turbo', '.venv', '.vite', '__pycache__', 'build', 'coverage', 'dist',
        'node_modules', 'obj', 'target', 'vendor', 'venv']);
  });

  it('matches a skipped folder on a segment boundary, never inside a longer name', () => {
    const pattern = skipDirectorySegmentPattern(['build', 'cdk.out']);
    expect(pattern.test('pkg/build/a.ts')).toBe(true);
    expect(pattern.test('build/a.ts')).toBe(true);
    expect(pattern.test('cdk.out/a.ts')).toBe(true);
    expect(pattern.test('rebuild/a.ts')).toBe(false);
    expect(pattern.test('src/buildings/a.ts')).toBe(false);
    // The literal dot of `cdk.out` is escaped, so it is not a wildcard.
    expect(pattern.test('cdkXout/a.ts')).toBe(false);
  });

  it('matches nothing when the set is empty', () => {
    // An empty alternation makes `(?:^|/)(?:)/`, which matches an absolute path and any path
    // holding a doubled slash — so a scan handed an empty set excluded files instead of none.
    const pattern = skipDirectorySegmentPattern([]);
    expect(pattern.test('/abs/a.ts')).toBe(false);
    expect(pattern.test('pkg//a.ts')).toBe(false);
  });

  it('composes one set out of several groups', () => {
    expect([...composeSkipDirectories(['a', 'b'], new Set(['b', 'c']))].sort()).toEqual(['a', 'b', 'c']);
  });

  describe('deriveAmbiguousTrackedSource', () => {
    const isSource = (p: string) => p.endsWith('.ts');

    it('opens the folder git tracks source in, and every directory above it', () => {
      const derived = deriveAmbiguousTrackedSource(['pkg/build/http.ts', 'src/main.ts'], isSource);

      expect([...derived.files]).toEqual(['pkg/build/http.ts']);
      expect([...derived.openDirs].sort()).toEqual(['pkg', 'pkg/build']);
    });

    it('does not open a folder whose only tracked files are not source', () => {
      const derived = deriveAmbiguousTrackedSource(['out/report.pdf'], isSource);

      expect(derived.files.size).toBe(0);
      expect(derived.openDirs.size).toBe(0);
    });

    it('ignores a FILE named like an ambiguous folder', () => {
      const derived = deriveAmbiguousTrackedSource(['scripts/build', 'build'], isSource);

      expect(derived.files.size).toBe(0);
      expect(derived.openDirs.size).toBe(0);
    });

    it('opens every directory down to the tracked file, so the walk can reach it', () => {
      const derived = deriveAmbiguousTrackedSource(['a/build/deep/x.ts'], isSource);

      expect([...derived.openDirs].sort()).toEqual(['a', 'a/build', 'a/build/deep']);
    });

    it('reads the folder from the path, so a subfolder with no tracked file is still inside it', () => {
      expect(hasAmbiguousSourceSegment('pkg/build/stale')).toBe(true);
      expect(hasAmbiguousSourceSegment('pkg/build')).toBe(true);
      expect(hasAmbiguousSourceSegment('pkg/src')).toBe(false);
      expect(hasAmbiguousSourceSegment('')).toBe(false);
      expect(hasAmbiguousSourceSegment('.')).toBe(false);
      // A FILE named `build` is not a folder: the caller passes the parent directory.
      expect(hasAmbiguousSourceSegment(posixParent('scripts/build'))).toBe(false);
    });
  });

  // The claim `NEVER_SOURCE_DIRECTORIES` makes in its own docstring. Checked, because it was
  // false: the spec corpus was in neither set, so every tracked `openspec/specs/*.md` was named
  // to agents as source the index was missing, with `includePatterns` offered as the fix.
  it('never calls a name both ambiguous and never-source', () => {
    // `NEVER_SOURCE_DIRECTORIES` is COMPOSED from the groups, so "their union is every group" is
    // true by construction and proves nothing (adding `src` to a group passes it). What carries
    // information is disjointness, the names that must be on each side, and that no group holds
    // an ordinary source folder name — the mistake that composition cannot catch.
    for (const name of AMBIGUOUS_SOURCE_DIRECTORIES) {
      expect(NEVER_SOURCE_DIRECTORIES.has(name)).toBe(false);
      expect(isAmbiguousSourceDirectory(name)).toBe(true);
    }
    // The one the docstring's false complement claim hid: a spec corpus is prose about the code.
    for (const name of ['openspec', 'node_modules', 'vendor', '.git', 'dist', '.openlore']) {
      expect(NEVER_SOURCE_DIRECTORIES.has(name), `${name} must never count as source`).toBe(true);
    }
    // A name no skip list may ever hold, in any group: these ARE where source lives.
    for (const name of ['src', 'lib', 'app', 'source', 'sources', 'main']) {
      expect(NEVER_SOURCE_DIRECTORIES.has(name), `${name} must not be skipped`).toBe(false);
      expect(SKIP_DIRECTORY_NAMES.has(name), `${name} must not be skipped`).toBe(false);
      expect(WATCHER_IGNORED_DIRECTORIES.has(name), `${name} must not be skipped`).toBe(false);
    }
  });

  // ── the guard: no scan may spell a skip list of its own ───────────────────
  //
  // What it sees: an ARRAY LITERAL or a REGULAR-EXPRESSION ALTERNATION, under `src/`, naming two
  // or more of the canonical names. That covers every skip list in this codebase today and the
  // shape a new one is written in. What it does NOT see, and does not claim to: a chain of
  // `includes()` calls, a `split()` on one string, a list of a single name, or a list outside
  // `src/`. It is a guard against drift, not a proof of absence — the same bar
  // `confidence-boundary.ts`'s registry sets.
  it('is the only array or pattern under src/ that names two of these directories', async () => {
    const root = resolve(import.meta.dirname, '../..');
    const offenders: string[] = [];
    const seen = new Map<string, number>();
    for await (const absolute of glob('src/**/*.ts', { cwd: root })) {
      // Resolved against the glob's own root, never the process working directory: vitest can be
      // run from anywhere, and a claim key built from the wrong base matches nothing.
      const file = relative(root, resolve(root, absolute)).replace(/\\/g, '/');
      if (file.endsWith('.test.ts') || file === 'src/utils/skip-directories.ts') continue;
      const text = stripComments(await readFile(resolve(root, absolute), 'utf-8'));
      for (const group of collections(text)) {
        const named = new Set(group.filter(token => CANONICAL.has(token)));
        if (named.size < 2) continue;
        const claim = `${file}: ${[...named].sort().join(', ')}`;
        seen.set(claim, (seen.get(claim) ?? 0) + 1);
      }
    }
    // COUNTED, not merely looked up. The key is `file: names`, so a second, genuine skip list
    // added to an already-registered file — the same names, a different purpose — would have been
    // admitted for free by a bare `claim in NOT_A_SKIP_RULE`. A registered claim covers exactly
    // the number of occurrences it says it does.
    for (const [claim, times] of seen) {
      const registered = NOT_A_SKIP_RULE[claim];
      if (registered === undefined) offenders.push(claim);
      else if (registered.times !== times) {
        offenders.push(`${claim} (registered ${registered.times}x, found ${times}x)`);
      }
    }
    // And a registration that no longer matches anything is removed, so the file cannot
    // accumulate permissions for lists that are gone.
    for (const claim of Object.keys(NOT_A_SKIP_RULE)) {
      if (!seen.has(claim)) offenders.push(`${claim} (registered, no longer present)`);
    }
    expect(offenders).toEqual([]);
  });
});

/**
 * The source with its comments removed. A comment that writes `` `build/` `` in prose is not a
 * skip rule, and this file's own explanations of the rule would otherwise be read as one.
 *
 * A `//` preceded by `:` is left alone, because that is a URL inside a string and truncating the
 * line there would hide any real skip list that follows it on the same line — losing a token is
 * precisely how this guard fails, so "crude but it can only lose a token" was not good enough.
 */
function stripComments(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .split('\n')
    .map(line => {
      for (let at = line.indexOf('//'); at >= 0; at = line.indexOf('//', at + 1)) {
        if (at > 0 && line[at - 1] === ':') continue;
        return line.slice(0, at);
      }
      return line;
    })
    .join('\n');
}

/**
 * The directory names each array literal and each regular-expression alternation in the text
 * names: the two shapes a scan uses when it decides on its own which directories to skip. Tokens
 * are compared WHOLE and with any surrounding slashes removed, so an ordinary `out` or `target`
 * identifier is not mistaken for a skip list — only a literal `'out'` or an `|out|` branch is.
 */
function collections(text: string): string[][] {
  const out: string[][] = [];
  // A BALANCED scan rather than a bracket-to-bracket regex: the regex it replaces
  // (`/\[[^[\]]{0,800}\]/`) could see neither a NESTED array (`[['dist'], ['build']]`) nor a list
  // longer than its 800-character window, and both are genuine skip rules it admitted. Capped at
  // 8000 characters so a whole file is never one collection.
  //
  // Arrays only. Extending it to `{` object literals was tried and reverted: a function body is
  // an object-brace region too, so it flagged a path join of `node_modules/npm/bin`, a list of
  // Deno subcommands and this module's own prose, and a registry of noise is worse than a guard
  // with a stated blind spot.
  for (let i = 0; i < text.length; i++) {
    const open = text[i];
    if (open !== '[') continue;
    const close = ']';
    let depth = 0;
    let end = -1;
    for (let j = i; j < text.length && j - i < 8000; j++) {
      if (text[j] === open) depth++;
      else if (text[j] === close && --depth === 0) { end = j; break; }
    }
    if (end < 0) continue;
    const region = text.slice(i, end + 1);
    // Non-overlapping, outermost first: an array nested in an object literal would otherwise be
    // counted twice — once in its own region and once in the enclosing one — and the occurrence
    // count below would be wrong about a list that appears only once.
    i = end;
    const tokens = [...region.matchAll(/'([^']*)'|"([^"]*)"|`([^`]*)`/g)]
      .map(m => m[1] ?? m[2] ?? m[3] ?? '');
    if (tokens.length > 0) out.push(tokens.map(trimSlashes));
  }
  // Only real regular-expression literals, not every parenthesis with a `|` in it: an `a || b`
  // expression and a comment are not skip rules.
  for (const literal of text.matchAll(/\/(?:[^/\\\n[]|\\.|\[(?:[^\]\\]|\\.)*\])+\/[gimsuy]*/g)) {
    for (const group of literal[0].matchAll(/\((?:\?:)?([^()]{0,800}\|[^()]{0,800})\)/g)) {
      out.push(group[1].split('|').map(branch => trimSlashes(branch.replace(/\\/g, '').trim())));
    }
  }
  return out;
}

const trimSlashes = (token: string): string => token.replace(/^\/+/, '').replace(/\/+$/, '');
