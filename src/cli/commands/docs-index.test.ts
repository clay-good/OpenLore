/**
 * Guard for the documentation index (change: refine-happy-path-and-defaults /
 * DocumentationSingleSourceOfTruth). `docs/README.md` is the task→doc map: it must
 * exist and every doc it points at must resolve, so the index can't rot into broken
 * links as docs are renamed or moved. Mirrors mcp-tool-count-doc.test.ts (reads the
 * real files from the repo root).
 */

import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { CALLGRAPH_LANGUAGES } from '../../core/analyzer/call-graph.js';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const docsDir = join(repoRoot, 'docs');
const indexPath = join(docsDir, 'README.md');

/** Extract markdown link targets `[text](target)` from a doc body. */
function linkTargets(md: string): string[] {
  const targets: string[] = [];
  const re = /\[[^\]]+\]\(([^)]+)\)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(md)) !== null) targets.push(m[1]);
  return targets;
}

describe('documentation index (DocumentationSingleSourceOfTruth)', () => {
  it('docs/README.md exists', () => {
    expect(existsSync(indexPath), 'docs/README.md (the task→doc index) must exist').toBe(true);
  });

  it('every relative doc link in the index resolves to an existing file', () => {
    const md = readFileSync(indexPath, 'utf8');
    const broken: string[] = [];
    for (const target of linkTargets(md)) {
      // Only check in-repo relative links; skip http(s)/anchors-only.
      if (/^https?:\/\//.test(target) || target.startsWith('#')) continue;
      const filePart = target.split('#')[0]; // drop any #anchor
      if (!filePart) continue;
      const abs = resolve(docsDir, filePart);
      if (!existsSync(abs)) broken.push(target);
    }
    expect(broken, `broken doc links in docs/README.md: ${broken.join(', ')}`).toEqual([]);
  });

  it('points at the canonical page for each known overlapping concept', () => {
    const md = readFileSync(indexPath, 'utf8');
    // The canonical sources of truth named in the consolidation.
    for (const canonical of ['install.md', 'language-support.md', 'configuration.md', 'providers.md', 'mcp-tools.md']) {
      expect(md.includes(canonical), `index should reference canonical page ${canonical}`).toBe(true);
    }
  });

  it('the canonical language page names every call-graph-backed language', () => {
    const md = readFileSync(join(docsDir, 'language-support.md'), 'utf8');
    const documented = new Set(
      [...md.matchAll(/^\| ([^|]+?) \|/gm)].map(match => match[1].trim()),
    );
    const missing = [...CALLGRAPH_LANGUAGES].filter(language => !documented.has(language)).sort();

    expect(missing, `language-support.md is missing call-graph-backed rows: ${missing.join(', ')}`).toEqual([]);
  });

  it('has no legacy language page, and no doc links it', () => {
    // change: curate-product-surface. The 4-line redirect is gone; language-support.md is the page.
    expect(existsSync(join(docsDir, 'languages.md'))).toBe(false);
    const linking = markdownFiles(docsDir).filter(file => /\blanguages\.md\b/.test(readFileSync(file, 'utf8')));
    expect(linking.map(toRepoPath)).toEqual([]);
  });

  it('links every docs page from docs/README.md or README.md', () => {
    // `docs/agents/` is read by agents through CLAUDE.md, not by people through the index.
    const linked = new Set<string>();
    for (const source of [indexPath, join(repoRoot, 'README.md')]) {
      for (const target of relativeLinkTargets(readFileSync(source, 'utf8'))) {
        linked.add(resolve(dirname(source), target));
      }
    }
    const unlisted = markdownFiles(docsDir)
      .filter(file => file !== indexPath && !toRepoPath(file).startsWith('docs/agents/'))
      .filter(file => !linked.has(file))
      .map(toRepoPath);
    expect(unlisted, `docs pages no index links: ${unlisted.join(', ')}`).toEqual([]);
  });
});

/** Every `.md` file under a directory, recursively, as absolute paths. */
function markdownFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.md'))
    .map(entry => join(entry.parentPath, entry.name))
    .sort();
}

/** A repo-relative path with forward slashes, so a failure reads the same on Windows. */
function toRepoPath(abs: string): string {
  return relative(repoRoot, abs).split(sep).join('/');
}

/**
 * The file part of every relative link in a Markdown body. Skipped: fenced code and inline
 * code (sample Markdown, not links), `http(s):` / `mailto:` targets (no network), and
 * `#anchor` fragments (only the file is checked).
 */
function relativeLinkTargets(md: string): string[] {
  const prose = md
    .replace(/^[ \t]*(```|~~~)[\s\S]*?^[ \t]*\1[^\n]*$/gm, '')
    .replace(/`[^`\n]*`/g, '');
  const targets: string[] = [];
  for (const raw of linkTargets(prose)) {
    // `[text](path "title")` and `[text](<path with spaces>)`.
    const target = raw.trim().replace(/^<([^>]*)>.*$/, '$1').replace(/\s+["'(].*$/, '');
    if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('#')) continue;
    const filePart = target.split('#')[0];
    if (filePart) targets.push(decodePath(filePart));
  }
  return targets;
}

/** `%20` and the like; a stray `%` is kept as written rather than thrown on. */
function decodePath(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

/** `## [Unreleased]` only: older entries name files that later releases removed. */
function unreleasedSection(changelog: string): string {
  const start = changelog.indexOf('## [Unreleased]');
  if (start === -1) return '';
  const next = changelog.indexOf('\n## [', start + 1);
  return next === -1 ? changelog.slice(start) : changelog.slice(start, next);
}

/** Relative links in one Markdown body that name no file, as `source -> target`. */
function brokenLinks(source: string, md: string): string[] {
  return relativeLinkTargets(md)
    .filter(target => !existsSync(resolve(dirname(source), target)))
    .map(target => `${toRepoPath(source)} -> ${target}`);
}

describe('relative links (change: curate-product-surface / RemovalsNameTheirReplacement)', () => {
  const featureInventory = join(repoRoot, 'src', 'core', 'services', 'feature-inventory.ts');

  it('every relative Markdown link names a file that exists', () => {
    const sources = [
      join(repoRoot, 'README.md'),
      join(repoRoot, 'AGENTS.md'),
      ...markdownFiles(docsDir),
      ...markdownFiles(join(repoRoot, 'examples')).filter(file => file.endsWith(`${sep}README.md`)),
      ...markdownFiles(join(repoRoot, 'skills')),
    ];
    const broken = sources.flatMap(source => brokenLinks(source, readFileSync(source, 'utf8')));
    const changelog = join(repoRoot, 'CHANGELOG.md');
    broken.push(...brokenLinks(changelog, unreleasedSection(readFileSync(changelog, 'utf8'))));
    expect(broken, `broken relative links:\n${broken.join('\n')}`).toEqual([]);
  });

  it('every docs path in the feature inventory names a file that exists', () => {
    const source = readFileSync(featureInventory, 'utf8');
    const paths = [...source.matchAll(/\bdocs:\s*'([^']+)'/g)].map(match => match[1].split('#')[0]);
    expect(paths.length).toBeGreaterThan(0);
    const missing = paths.filter(path => !existsSync(join(repoRoot, path)));
    expect(missing, `feature-inventory.ts names missing docs: ${missing.join(', ')}`).toEqual([]);
  });

  it('reports a made-up link, and ignores code samples, anchors and web links', () => {
    const md = [
      '[gone](docs/no-such-page.md)',
      '[anchor only](#section)',
      '[web](https://example.com/x.md)',
      '[here](docs/README.md#get-started)',
      'inline `[sample](nope.md)`',
      '```markdown',
      '[fenced](also-nope.md)',
      '```',
      '  ```',
      '  [indented fence](nope-3.md)',
      '  ```',
      '[spaced](docs/agentic-workflows/README.md "title")',
    ].join('\n');
    expect(brokenLinks(join(repoRoot, 'README.md'), md)).toEqual(['README.md -> docs/no-such-page.md']);
  });
});

describe('examples read specs through OpenLore (change: spec-framework-neutrality, task 11.3)', () => {
  /** A shell listing of the OpenSpec folder: the check that made an example stop without one. */
  const lsOfSpecFolder = /\bls\b.*openspec\/specs/;

  /** Every file under `dir`, test files left out (they are not shipped). */
  function exampleFiles(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) return exampleFiles(abs);
      return entry.name.endsWith('.test.ts') ? [] : [abs];
    });
  }

  it('no example lists the spec folder with `ls`', () => {
    const files = exampleFiles(join(repoRoot, 'examples'));
    expect(files.length).toBeGreaterThan(20);
    const hits = files.flatMap(file => readFileSync(file, 'utf8').split('\n')
      .map((line, i) => (lsOfSpecFolder.test(line) ? `${toRepoPath(file)}:${i + 1}` : ''))
      .filter(Boolean));
    expect(hits, `ask OpenLore (orient, search_specs, check_spec_drift) instead:\n${hits.join('\n')}`).toEqual([]);
  });

  it('the pattern catches the listings the examples used to have', () => {
    expect(lsOfSpecFolder.test('ls $PROJECT_ROOT/openspec/specs/ 2>/dev/null | wc -l')).toBe(true);
    expect(lsOfSpecFolder.test("    return execSync('ls openspec/specs/', {")).toBe(true);
    expect(lsOfSpecFolder.test('reads `openspec/specs/<domain>/spec.md`')).toBe(false);
    expect(lsOfSpecFolder.test('tools/openspec/specs')).toBe(false);
  });
});

describe('no text names generation as a requirement (change: spec-framework-neutrality, task 12.2)', () => {
  /** "Run openlore generate first", in the quoting styles the sources used. */
  const generateFirst = /\brun:? ['"`]?openlore generate['"`]?(?! +\()|openlore generate['"`]? first|prior ['"`]?openlore generate/i;
  const sources = [
    'src/core/digest/digest-generator.ts', 'src/cli/commands/digest.ts', 'src/cli/commands/verify.ts',
    'src/utils/errors.ts', 'src/utils/progress.ts', 'src/utils/shutdown.ts',
    'src/core/analyzer/spec-vector-index.ts', 'src/cli/commands/mcp.ts',
  ];

  it('the texts named by the task do not', () => {
    const hits = sources.flatMap(file => readFileSync(join(repoRoot, file), 'utf8').split('\n')
      .map((line, i) => (generateFirst.test(line) ? `${file}:${i + 1}` : ''))
      .filter(Boolean));
    expect(hits, hits.join('\n')).toEqual([]);
  });

  it('the pattern catches the texts those files used to have', () => {
    expect(generateFirst.test('No specs found. Run "openlore generate" first.')).toBe(true);
    expect(generateFirst.test("Run 'openlore generate' first if you haven't already.")).toBe(true);
    expect(generateFirst.test("contains no spec.md files — run 'openlore generate', or point openspecPath")).toBe(true);
    expect(generateFirst.test('Requires "openlore analyze --embed" and a prior "openlore generate" run.')).toBe(true);
    expect(generateFirst.test("console.log('   Run: openlore generate');")).toBe(true);
    // An interrupted generation is resumed with the same command: that is not a requirement.
    expect(generateFirst.test("console.log('   Run: openlore generate   (resumes the interrupted generation)');")).toBe(false);
    expect(generateFirst.test('2. openlore generate        # Optional: write OpenSpec-format specs')).toBe(false);
  });
});
