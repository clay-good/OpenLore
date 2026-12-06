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
  CONFIGURATION_PRUNED_DIRECTORIES,
  DEPENDENCY_DIRECTORIES,
  NEVER_SOURCE_DIRECTORIES,
  SKIP_DIRECTORY_NAMES,
  TEST_SCAN_SKIP_DIRECTORIES,
  VCS_DIRECTORIES,
  composeSkipDirectories,
  deriveAmbiguousTrackedSource,
  hasAmbiguousSourceSegment,
  isAmbiguousSourceDirectory,
  posixParent,
  skipDirectorySegmentPattern,
} from './skip-directories.js';

const CANONICAL = new Set([
  ...SKIP_DIRECTORY_NAMES,
  ...NEVER_SOURCE_DIRECTORIES,
  ...CONFIGURATION_PRUNED_DIRECTORIES,
  ...TEST_SCAN_SKIP_DIRECTORIES,
  ...VCS_DIRECTORIES,
]);

/**
 * Collections that name two or more of the canonical directory names and are NOT a skip rule, each
 * with the reason. The guard below fails on anything not listed here, so a new scan either uses
 * {@link composeSkipDirectories} or says in one line why its list decides something else — the
 * same discipline `confidence-boundary.ts` applies to disclosure fields.
 */
const NOT_A_SKIP_RULE: Record<string, string> = {
  'src/core/services/generated-file-guard.ts: node_modules, vendor':
    'provenance markers: which edited file is vendored code, not which directory a scan enters',
  'src/core/analyzer/contract/types.ts: node_modules, vendor':
    'provenance markers for a vendored schema; the contract scan has its own tracked-file rule',
  'src/core/analyzer/domain-naming.ts: coverage, dist, node_modules, vendor':
    'path segments that may not become a DOMAIN name; the files are still indexed',
  'src/core/analyzer/domain-naming.ts: bin, build, dist, node_modules, obj, out, target, vendor':
    'path segments that may not become a DOMAIN name; the files are still indexed',
  'src/core/analyzer/iac/deploy-binding.ts: build, dist, out':
    'wording of an unresolved-handler reason, after the lookup already failed; it skips nothing',
};

describe('the shared skip rule', () => {
  it('keeps the ambiguous names apart from the ones no file list overrules', () => {
    for (const name of AMBIGUOUS_SOURCE_DIRECTORIES) {
      expect(isAmbiguousSourceDirectory(name)).toBe(true);
      expect(NEVER_SOURCE_DIRECTORIES.has(name)).toBe(false);
      expect(SKIP_DIRECTORY_NAMES.has(name)).toBe(true);
    }
    for (const name of DEPENDENCY_DIRECTORIES) {
      expect(isAmbiguousSourceDirectory(name)).toBe(false);
      expect(NEVER_SOURCE_DIRECTORIES.has(name)).toBe(true);
    }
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

  // ── the guard: no scan may spell a skip list of its own ───────────────────
  it('is the only place a skip list is spelled out', async () => {
    const root = resolve(import.meta.dirname, '../../..');
    const offenders: string[] = [];
    for await (const absolute of glob('src/**/*.ts', { cwd: root })) {
      const file = relative('', absolute).replace(/\\/g, '/');
      if (file.endsWith('.test.ts') || file.endsWith('skip-directories.ts')) continue;
      const text = await readFile(resolve(root, absolute), 'utf-8');
      for (const group of collections(text)) {
        const named = new Set(group.filter(token => CANONICAL.has(token)));
        if (named.size < 2) continue;
        const claim = `${file}: ${[...named].sort().join(', ')}`;
        if (!(claim in NOT_A_SKIP_RULE)) offenders.push(claim);
      }
    }
    expect(offenders).toEqual([]);
  });
});

/**
 * The directory names each array literal and each regular-expression alternation in the text
 * names: the two shapes a scan uses when it decides on its own which directories to skip. Tokens
 * are compared WHOLE and with any surrounding slashes removed, so an ordinary `out` or `target`
 * identifier is not mistaken for a skip list — only a literal `'out'` or an `|out|` branch is.
 */
function collections(text: string): string[][] {
  const out: string[][] = [];
  for (const match of text.matchAll(/\[[^[\]]{0,800}\]/g)) {
    const tokens = [...match[0].matchAll(/'([^']*)'|"([^"]*)"|`([^`]*)`/g)]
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
