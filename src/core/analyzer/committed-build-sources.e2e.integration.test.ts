/**
 * End-to-end proof that committed source in a folder the walk skips by name is indexed, and that
 * a symbol OpenLore chose not to index is NAMED rather than reported absent
 * (change: index-committed-build-sources).
 *
 * The unit suites drive the walker and the disclosure with hand-built inputs. This file proves the
 * whole path on a real `git init` repository laid out like the measured one — tracked source under
 * `pkg/build`, untracked output beside it — with a real `openlore analyze` index, and each answer
 * reached exactly as an agent reaches it, through `dispatchTool`.
 *
 * Each `it` builds its own throwaway repository, so working-tree state never leaks between them.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { dispatchTool } from '../services/tool-dispatch.js';
import { openloreInit } from '../../api/init.js';
import { openloreAnalyze } from '../../api/analyze.js';
import { ARTIFACT_SKIPPED_SOURCE, OPENLORE_ANALYSIS_REL_PATH, OPENLORE_DIR } from '../../constants.js';
import { loadSkippedSourceReport } from './skipped-source.js';

const repos: string[] = [];
afterEach(async () => {
  await Promise.all(repos.splice(0).map(r => rm(r, { recursive: true, force: true })));
});

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8' });
}

async function write(root: string, rel: string, content: string | Buffer): Promise<void> {
  const path = join(root, rel);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
}

/**
 * The measured repository's shape: a normal `src/`, and a `pkg/build` folder holding BOTH tracked
 * hand-written source and untracked build output. `.gitignore` names the folder, as it does there,
 * so the tracked files are only in git because someone added them on purpose.
 */
async function newRepo(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'openlore-build-sources-'));
  repos.push(root);
  git(root, ['init', '-q', '-b', 'main']);
  git(root, ['config', 'user.name', 'OpenLore Test']);
  git(root, ['config', 'user.email', 'test@openlore.local']);
  git(root, ['config', 'commit.gpgsign', 'false']);
  await write(root, '.gitignore', '.openlore/\nnode_modules/\npkg/build/\n');
  await write(root, 'src/app.ts', [
    'import { httpGet } from "../pkg/build/http";',
    'export function start(): string {',
    '  return httpGet("/health");',
    '}',
    '',
  ].join('\n'));
  await write(root, 'pkg/build/http.ts', [
    'export function httpGet(path: string): string {',
    '  return requestPath(path);',
    '}',
    'function requestPath(path: string): string {',
    '  return path;',
    '}',
    '',
  ].join('\n'));
  // Build output beside it, never added to git.
  await write(root, 'pkg/build/bundle.js', 'function generatedOnly(){return 1}\nmodule.exports={generatedOnly};\n');
  git(root, ['add', '-A', '.gitignore', 'src']);
  git(root, ['add', '-f', 'pkg/build/http.ts']);
  git(root, ['commit', '-q', '-m', 'baseline', '--no-gpg-sign']);
  return root;
}

async function analyze(root: string, options: Record<string, unknown> = {}): Promise<void> {
  await openloreInit({ rootPath: root });
  await openloreAnalyze({ rootPath: root, force: true, ...options });
}

/** Merge into the config `openlore init` wrote, which has required keys a replacement would drop. */
async function setExcludePatterns(root: string, patterns: string[]): Promise<void> {
  await openloreInit({ rootPath: root });
  const path = join(root, OPENLORE_DIR, 'config.json');
  const config = JSON.parse(await readFile(path, 'utf-8')) as { analysis: Record<string, unknown> };
  config.analysis = { ...config.analysis, excludePatterns: patterns };
  await writeFile(path, JSON.stringify(config, null, 2));
}

const call = (name: string, root: string, args: Record<string, unknown> = {}): Promise<unknown> =>
  dispatchTool(name, { directory: root, ...args }, root);

const errorOf = (result: unknown): string => {
  const error = (result as { error?: unknown }).error;
  return typeof error === 'string' ? error : '';
};

describe('committed source under a folder skipped by name', () => {
  it('indexes the tracked file, leaves the untracked output out, and answers about both', async () => {
    const root = await newRepo();
    await analyze(root);

    // The tracked, force-added, name-skipped file is in the graph and reachable as a symbol.
    const impact = await call('analyze_impact', root, { symbol: 'httpGet' }) as Record<string, unknown>;
    expect(errorOf(impact)).toBe('');
    expect(JSON.stringify(impact)).toContain('pkg/build/http.ts');

    // The untracked output beside it is not.
    const generated = await call('analyze_impact', root, { symbol: 'generatedOnly' });
    expect(errorOf(generated)).toContain('generatedOnly');

    // Its call into the rest of the graph is recorded, so the 37 missed call sites are not missed.
    const path = await call('trace_execution_path', root, {
      entryFunction: 'start',
      targetFunction: 'requestPath',
    }) as Record<string, unknown>;
    expect(errorOf(path)).toBe('');
    expect(JSON.stringify(path)).toContain('requestPath');
  }, 180_000);

  it('names the excluded folder and a remedy that works when the operator excluded it', async () => {
    const root = await newRepo();
    await setExcludePatterns(root, ['pkg/build/**']);
    await analyze(root);

    const report = await loadSkippedSourceReport(root, Date.now());
    expect(report?.files).toEqual([{ path: 'pkg/build/http.ts', reason: 'pattern' }]);

    // `requestPath` is declared ONLY in the excluded file and imported nowhere, so no import
    // placeholder stands in for it: every tool genuinely cannot find the symbol, which is the
    // answer this requirement governs. (`httpGet` is imported by `src/app.ts`, so an external
    // placeholder node carries its name and the tools resolve that instead.)
    for (const [tool, args] of [
      ['analyze_impact', { symbol: 'requestPath' }],
      ['get_subgraph', { functionName: 'requestPath' }],
      ['trace_execution_path', { entryFunction: 'requestPath', targetFunction: 'start' }],
      ['find_path', { from: 'requestPath', to: 'start' }],
      ['verify_claim', { kind: 'dead', subject: 'requestPath' }],
    ] as [string, Record<string, unknown>][]) {
      const result = await call(tool, root, args) as Record<string, unknown>;
      const text = `${errorOf(result)} ${typeof result.reason === 'string' ? result.reason : ''}`;
      expect(text, `${tool} should name the file`).toContain('pkg/build/http.ts');
      // The FLAG, not the `includePatterns` key: a repository-authored include lands in the
      // restricted lane, gated on the repository's own ignore files, so for a force-added file in
      // an ignored folder the key matches nothing and the operator watches nothing change.
      expect(text, `${tool} should name a remedy that works`)
        .toContain('openlore analyze --include');
      expect(text, `${tool} should not name the key`).not.toContain('`includePatterns`');
    }
  }, 240_000);

  it('names a tracked source file skipped as binary, and says why', async () => {
    const root = await newRepo();
    await write(root, 'src/weird.ts', Buffer.from('export function nulByte(): number {\0\n  return 1;\n}\n'));
    git(root, ['add', '-f', 'src/weird.ts']);
    git(root, ['commit', '-q', '-m', 'nul byte', '--no-gpg-sign']);
    await analyze(root);

    const report = await loadSkippedSourceReport(root, Date.now());
    expect(report?.files).toEqual([{ path: 'src/weird.ts', reason: 'binary' }]);

    const impact = await call('analyze_impact', root, { symbol: 'nulByte' });
    expect(errorOf(impact)).toContain('src/weird.ts');
    expect(errorOf(impact)).toContain('binary');
    // Nothing can lift it, so no include is offered.
    expect(errorOf(impact)).not.toContain('--include');
  }, 180_000);

  it('names no skipped file when nothing tracked was skipped, and drops a stale name', async () => {
    const root = await newRepo();
    const artifact = join(root, OPENLORE_ANALYSIS_REL_PATH, ARTIFACT_SKIPPED_SOURCE);
    await analyze(root);
    // The artifact exists because git OPENED `pkg/build` here, and that receipt lives in it. What
    // must be empty is the skipped list: nothing tracked was kept out.
    const opened = JSON.parse(await readFile(artifact, 'utf-8'));
    expect(opened.files).toHaveLength(0);
    expect(opened.admittedDirectories).toEqual([{ path: 'pkg/build/', files: 1 }]);

    // Exclude the folder: the file is named, and the folder is no longer reported as opened.
    await setExcludePatterns(root, ['pkg/build/**']);
    await analyze(root);
    const excluded = JSON.parse(await readFile(artifact, 'utf-8'));
    expect(excluded.files).toHaveLength(1);
    expect(excluded.admittedDirectories ?? []).toHaveLength(0);

    // Stop excluding it: the name goes, so no answer keeps citing a file that is now indexed.
    await setExcludePatterns(root, []);
    await analyze(root);
    expect(JSON.parse(await readFile(artifact, 'utf-8')).files).toHaveLength(0);
  }, 300_000);
});
