/**
 * Changed parameter lists and the call sites they break (change: add-call-site-usage-profile).
 *
 * Each case is a real git repository: the index is built over the committed files, then the
 * working tree is edited, as it is when an agent calls `blast_radius` before it stops.
 */

import { afterAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { callProfileFixture, type CallProfileFixture } from '../../analyzer/fixtures/call-profile-fixture.js';
import { MAX_BREAKS_LISTED, signatureChangesFor } from './call-profile.js';

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', args, {
    cwd, stdio: 'ignore',
    env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
  });
}

/** Commit `files`, index them, then write `edits` to the working tree. */
async function repo(files: Record<string, string>, edits: Record<string, string>): Promise<CallProfileFixture> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'signature-change-')));
  roots.push(root);
  git(root, 'init', '-q');
  const fx = await callProfileFixture(files, root);
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'base');
  for (const [path, content] of Object.entries(edits)) writeFileSync(join(root, path), content);
  return fx;
}

const ctx = (fx: CallProfileFixture) => ({ edgeStore: fx.source, callGraph: fx.graph }) as never;
const seed = (fx: CallProfileFixture, file: string, name: string) => fx.nodes.find(n => n.id === fx.id(file, name))!;

const caller = (bodies: string[]): string =>
  "import { load } from './api.js';\n" + bodies.map((b, i) => `export function c${i}(id: string, rest: [string]) {\n${b}\n}\n`).join('');
const plain = (n: number): string[] => Array.from({ length: n }, () => '  return load(id);');

const BEFORE = 'export function load(id: string) {\n  return id;\n}\n';
const REQUIRED = 'export function load(id: string, tenant: string) {\n  return id + tenant;\n}\n';

describe('signatureChangesFor', () => {
  it('an added required parameter yields the profile and the call sites it breaks', async () => {
    // 14 call sites: 13 pass one argument, 1 passes a spread.
    const fx = await repo(
      { 'src/api.ts': BEFORE, 'src/use.ts': caller([...plain(13), '  return load(...rest);']) },
      { 'src/api.ts': REQUIRED },
    );
    const { changes, note } = await signatureChangesFor(fx.root, 'HEAD', [seed(fx, 'src/api.ts', 'load')], ctx(fx));
    expect(note).toBeUndefined();
    expect(changes).toHaveLength(1);
    const [change] = changes;
    expect(change).toMatchObject({
      symbol: 'load',
      file: 'src/api.ts',
      before: { names: ['id'], required: 1, total: 1 },
      after: { names: ['id', 'tenant'], required: 2, total: 2 },
    });
    // The spread site is not countable for argument number, and is not called a break.
    expect(change.callProfile).toMatchObject({ sites: 14, argCounts: { 1: 13 }, uncountable: 1, resultUse: { returned: 14 } });
    expect(change.callers.fits).toBe(0);
    expect(change.callers.unchecked).toBe(1);
    expect(change.callers.breaksTotal).toBe(13);
    expect(change.callers.breaks).toHaveLength(MAX_BREAKS_LISTED);
    expect(change.callers.breaks[0]).toEqual({ file: 'src/use.ts', line: 3, detail: 'passes 1 argument(s); the new parameter list takes 2' });
    expect(change.callers.reason).toBeUndefined();
  });

  it('a body-only edit yields nothing', async () => {
    const fx = await repo(
      { 'src/api.ts': BEFORE, 'src/use.ts': caller(plain(14)) },
      { 'src/api.ts': 'export function load(id: string) {\n  return id.trim();\n}\n' },
    );
    expect(await signatureChangesFor(fx.root, 'HEAD', [seed(fx, 'src/api.ts', 'load')], ctx(fx))).toEqual({ changes: [] });
  });

  it('a function with one caller gets the break, and no profile below the floor', async () => {
    const fx = await repo({ 'src/api.ts': BEFORE, 'src/use.ts': caller(plain(1)) }, { 'src/api.ts': REQUIRED });
    const { changes } = await signatureChangesFor(fx.root, 'HEAD', [seed(fx, 'src/api.ts', 'load')], ctx(fx));
    expect(changes[0].callProfile).toBeUndefined();
    expect(changes[0].callers).toEqual({
      breaks: [{ file: 'src/use.ts', line: 3, detail: 'passes 1 argument(s); the new parameter list takes 2' }],
      fits: 0,
      unchecked: 0,
    });
  });

  it('counts a call site that fits the new list, and never calls an updated caller a break', async () => {
    const fx = await repo(
      { 'src/api.ts': 'export function load(id: string, tenant: string) {\n  return id + tenant;\n}\n', 'src/use.ts': caller(['  return load(id, id);']), 'src/other.ts': caller(['  return load(id, id);']) },
      // The parameter is renamed: the count every caller passes still fits. One caller is edited too.
      { 'src/api.ts': 'export function load(id: string, org: string) {\n  return id + org;\n}\n', 'src/other.ts': caller(['  return load(id, id + id);']) },
    );
    const { changes } = await signatureChangesFor(fx.root, 'HEAD', [seed(fx, 'src/api.ts', 'load')], ctx(fx));
    expect(changes[0]).toMatchObject({ before: { names: ['id', 'tenant'] }, after: { names: ['id', 'org'] } });
    // `src/other.ts` changed since the index was built: its site is not read, so it is unchecked.
    expect(changes[0].callers).toEqual({ breaks: [], fits: 1, unchecked: 1 });
  });

  it.each([
    ['an optional parameter', 'export function load(id: string, tenant?: string) {\n  return id + tenant;\n}\n'],
    ['a defaulted parameter', "export function load(id: string, tenant = 'a') {\n  return id + tenant;\n}\n"],
    ['a rest parameter', 'export function load(id: string, ...more: string[]) {\n  return id + more.length;\n}\n'],
    ['an overload', 'export function load(id: string): string;\nexport function load(id: string, tenant: string): string;\nexport function load(id: string, tenant?: string) {\n  return id + tenant;\n}\n'],
  ])('%s proves no break: the call sites are unchecked, with the reason', async (_label, after) => {
    const fx = await repo({ 'src/api.ts': BEFORE, 'src/use.ts': caller(plain(3)) }, { 'src/api.ts': after });
    const { changes } = await signatureChangesFor(fx.root, 'HEAD', [seed(fx, 'src/api.ts', 'load')], ctx(fx));
    expect(changes).toHaveLength(1);
    expect(changes[0].callers.breaks).toEqual([]);
    expect(changes[0].callers.fits).toBe(0);
    expect(changes[0].callers.unchecked).toBe(3);
    expect(changes[0].callers.reason).toMatch(/no exact argument count/);
  });

  it('checks Python call sites the same way, and leaves `*args` unchecked', async () => {
    const py = (bodies: string[]) => 'from .api import load\n\n' + bodies.map((b, i) => `def c${i}(x, rest):\n${b}\n\n`).join('');
    const fx = await repo(
      { 'pkg/__init__.py': '', 'pkg/api.py': 'def load(x):\n    return x\n', 'pkg/use.py': py(['    return load(x)', '    return load(*rest)']) },
      { 'pkg/api.py': 'def load(x, y):\n    return x + y\n' },
    );
    const { changes } = await signatureChangesFor(fx.root, 'HEAD', [seed(fx, 'pkg/api.py', 'load')], ctx(fx));
    expect(changes[0]).toMatchObject({ before: { names: ['x'], required: 1, total: 1 }, after: { names: ['x', 'y'], required: 2, total: 2 } });
    expect(changes[0].callers).toEqual({
      breaks: [{ file: 'pkg/use.py', line: 4, detail: 'passes 1 argument(s); the new parameter list takes 2' }],
      fits: 0,
      unchecked: 1,
    });
  });

  it('a decorated Python function states no count a caller must pass: no call site is a break', async () => {
    const use = 'from .api import load\n\ndef c(x):\n    return load(x)\n';
    const fx = await repo(
      { 'pkg/__init__.py': '', 'pkg/api.py': 'def load(x):\n    return x\n', 'pkg/use.py': use },
      // `@inject` may supply `db`: the call that passes one argument can still be right.
      { 'pkg/api.py': '@inject\ndef load(x, db):\n    return x\n' },
    );
    const { changes } = await signatureChangesFor(fx.root, 'HEAD', [seed(fx, 'pkg/api.py', 'load')], ctx(fx));
    expect(changes[0].callers).toMatchObject({ breaks: [], fits: 0, unchecked: 1 });
    expect(changes[0].callers.reason).toMatch(/Python decorator/);
  });

  it('a JavaScript caller of a TypeScript function is unchecked: nothing holds it to the count', async () => {
    const fx = await repo(
      { 'src/api.ts': BEFORE, 'src/use.js': "import { load } from './api.js';\nexport function c(id) {\n  return load(id);\n}\n", 'src/use.ts': caller(plain(1)) },
      { 'src/api.ts': REQUIRED },
    );
    const { changes } = await signatureChangesFor(fx.root, 'HEAD', [seed(fx, 'src/api.ts', 'load')], ctx(fx));
    expect(changes[0].callers.breaks.map(b => b.file)).toEqual(['src/use.ts']);
    expect(changes[0].callers.unchecked).toBe(1);
  });

  it('JavaScript declares no argument count: the change is named, no call site is called a break', async () => {
    const fx = await repo(
      { 'src/api.js': 'export function load(id) {\n  return id;\n}\n', 'src/use.js': "import { load } from './api.js';\nexport function c(id) {\n  return load(id);\n}\n" },
      { 'src/api.js': 'export function load(id, tenant) {\n  return id + tenant;\n}\n' },
    );
    const { changes } = await signatureChangesFor(fx.root, 'HEAD', [seed(fx, 'src/api.js', 'load')], ctx(fx));
    expect(changes[0]).toMatchObject({ before: { names: ['id'] }, after: { names: ['id', 'tenant'] } });
    expect(changes[0].before.required).toBeUndefined();
    expect(changes[0].callers).toMatchObject({ breaks: [], fits: 0, unchecked: 1 });
    expect(changes[0].callers.reason).toMatch(/JavaScript/);
  });

  it('says nothing for a function nothing calls, a new file, or a language it does not read', async () => {
    const fx = await repo(
      { 'src/api.ts': BEFORE + 'export function lonely(a: string) {\n  return a;\n}\n', 'src/use.ts': caller(plain(2)), 'main.go': 'package main\n\nfunc load(a string) string { return a }\n\nfunc run() string { return load("x") }\n' },
      {
        'src/api.ts': BEFORE + 'export function lonely(a: string, b: string) {\n  return a + b;\n}\n',
        'main.go': 'package main\n\nfunc load(a string, b string) string { return a + b }\n\nfunc run() string { return load("x") }\n',
      },
    );
    const goLoad = fx.nodes.find(n => n.filePath === 'main.go' && n.name === 'load')!;
    expect(goLoad).toBeDefined();
    const result = await signatureChangesFor(fx.root, 'HEAD', [seed(fx, 'src/api.ts', 'lonely'), seed(fx, 'src/api.ts', 'load'), goLoad], ctx(fx));
    expect(result).toEqual({ changes: [] });
  });

  it('returns nothing without an edge store, and a note when the base cannot be read', async () => {
    const fx = await repo({ 'src/api.ts': BEFORE, 'src/use.ts': caller(plain(2)) }, { 'src/api.ts': REQUIRED });
    expect(await signatureChangesFor(fx.root, 'HEAD', [seed(fx, 'src/api.ts', 'load')], { callGraph: fx.graph } as never)).toEqual({ changes: [] });
    // A base that does not exist: nothing is compared, and the gap is said rather than read as "new file".
    expect(await signatureChangesFor(fx.root, 'no-such-ref', [seed(fx, 'src/api.ts', 'load')], ctx(fx))).toEqual({
      changes: [],
      note: 'Parameter-list changes could not be assessed: the base revision could not be read.',
    });
  });
});
