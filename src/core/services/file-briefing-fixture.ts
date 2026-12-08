/**
 * A small analyzed repository for the first-touch briefing tests (change:
 * add-first-touch-file-briefing). Every line kind of the closed list has a file that shows it:
 *
 * | File                        | What the index holds                                         |
 * |-----------------------------|--------------------------------------------------------------|
 * | `src/config.ts`             | `parseConfig` (4 calling functions in 3 other files), `loadConfig` (1); a same-file helper; an asserting test; an accepted decision and memories |
 * | `src/server.ts`             | the route `GET /orders/:id` served by `getOrder`, which `src/client.ts` calls over HTTP |
 * | `packages/lib/src/util.ts`  | `shared`, used from the `packages/app` package               |
 * | `src/lonely.ts`             | nothing: no caller, no anchor, no route                      |
 */
import { mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { execFileGitSync } from '../../utils/git-exec.js';

const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@e', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@e' };

export const BRIEFING_FIXTURE: Record<string, string> = {
  'package.json': JSON.stringify({ name: 'briefing-fixture', private: true, type: 'module', devDependencies: { vitest: '*', express: '*' } }, null, 2),
  'tsconfig.json': JSON.stringify({ compilerOptions: { module: 'nodenext', strict: true } }, null, 2),
  'src/config.ts': [
    'export function parseConfig(text: string): string {',
    '  return helper(text).trim();',
    '}',
    '',
    'export function loadConfig(path: string): string {',
    '  return parseConfig(path);',
    '}',
    '',
    'function helper(t: string): string {',
    "  return t + ' ';",
    '}',
    '',
  ].join('\n'),
  'src/a.ts': [
    "import { parseConfig } from './config.js';",
    '',
    'export function runA(): string {',
    "  return parseConfig('a');",
    '}',
    '',
    'export function runA2(): string {',
    "  return parseConfig('a2');",
    '}',
    '',
  ].join('\n'),
  'src/b.ts': [
    "import { parseConfig, loadConfig } from './config.js';",
    '',
    'export function runB(): string {',
    "  return parseConfig('b') + loadConfig('b');",
    '}',
    '',
  ].join('\n'),
  'src/c.ts': [
    "import { parseConfig } from './config.js';",
    '',
    'export function runC(): string {',
    "  return parseConfig('c');",
    '}',
    '',
  ].join('\n'),
  'src/config.test.ts': [
    "import { describe, expect, it } from 'vitest';",
    "import { parseConfig } from './config.js';",
    '',
    "describe('parseConfig', () => {",
    "  it('trims', () => {",
    "    expect(parseConfig(' x')).toBe('x');",
    '  });',
    '});',
    '',
  ].join('\n'),
  'src/lonely.ts': [
    'export function lonely(): number {',
    '  return 1;',
    '}',
    '',
  ].join('\n'),
  'src/server.ts': [
    "import express from 'express';",
    '',
    'const app = express();',
    '',
    'export function getOrder(req: { params: { id: string } }, res: { json(v: unknown): void }): void {',
    '  res.json({ id: req.params.id });',
    '}',
    '',
    "app.get('/orders/:id', getOrder);",
    '',
  ].join('\n'),
  'src/client.ts': [
    'export async function fetchOrder(id: string): Promise<unknown> {',
    '  const r = await fetch(`/orders/${id}`);',
    '  return r.json();',
    '}',
    '',
  ].join('\n'),
  // A projected (contract) declaration: its operations become nodes of a non-code language, so a
  // before-edit briefing must say nothing about tests that assert on them.
  'openapi.yaml': [
    'openapi: 3.0.0',
    'info:',
    '  title: orders',
    "  version: '1.0'",
    'paths:',
    '  /orders/{id}:',
    '    get:',
    '      operationId: getOrder',
    '      responses:',
    "        '200':",
    '          description: ok',
    '',
  ].join('\n'),
  'packages/lib/package.json': JSON.stringify({ name: '@fx/lib', private: true, type: 'module' }, null, 2),
  'packages/lib/src/util.ts': [
    'export function shared(n: number): number {',
    '  return n + 1;',
    '}',
    '',
  ].join('\n'),
  'packages/app/package.json': JSON.stringify({ name: '@fx/app', private: true, type: 'module' }, null, 2),
  'packages/app/src/main.ts': [
    "import { shared } from '../../lib/src/util.js';",
    '',
    'export function main(): number {',
    '  return shared(1);',
    '}',
    '',
  ].join('\n'),
};

/** Write the fixture into `dir`, commit it, and build its index. */
export async function buildBriefingFixture(dir: string): Promise<void> {
  // Written a minute before the build, as a real edit is: a file written within seconds of a full
  // build is not taken as read by it (file-briefing.ts MTIME_MARGIN_MS).
  const before = new Date(Date.now() - 60_000);
  for (const [rel, text] of Object.entries(BRIEFING_FIXTURE)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
    utimesSync(join(dir, rel), before, before);
  }
  execFileGitSync('git', ['init', '-q', '-b', 'main'], { cwd: dir, env: GIT_ENV });
  const { openloreInit } = await import('../../api/init.js');
  const { openloreAnalyze } = await import('../../api/analyze.js');
  const { withLoggerOptions } = await import('../../utils/logger.js');
  await withLoggerOptions({ quiet: true }, () => openloreInit({ rootPath: dir }));
  execFileGitSync('git', ['add', '-A'], { cwd: dir, env: GIT_ENV });
  execFileGitSync('git', ['commit', '-qm', 'fixture'], { cwd: dir, env: GIT_ENV });
  await withLoggerOptions({ quiet: true }, () => openloreAnalyze({ rootPath: dir }));
}

/**
 * Remove a fixture, tolerating a handle Windows will not let go of yet: the index's call-graph.db
 * (and its -wal/-shm) clears a beat after the store closes, and Windows refuses to delete a folder
 * with an open handle (EPERM). Deletion is not under test, so it is retried, then left to the OS.
 */
export function removeFixture(dir: string): void {
  // Bounded: a suite removes many fixtures, and a hook has a time limit.
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* handle still open: the OS clears the temp folder */ }
}
