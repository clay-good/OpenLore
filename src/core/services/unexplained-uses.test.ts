/**
 * The second source for absence answers (change: fix-unproven-absence-verdicts): every occurrence
 * of a name that the call graph does not explain. Real temporary git repositories, so the file
 * list, ignore rules and byte offsets are the ones a user's repository gives.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { execFileSync } from 'node:child_process';
import { findUnexplainedUses, type UseTarget } from './unexplained-uses.js';

let root: string;
const write = (rel: string, text: string | Buffer) => {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
};
const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'ignore' });
const commit = () => { git('add', '-A'); git('-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'x'); };

/** A target whose declaration is `decl` inside `file`, found by its first occurrence. */
function target(file: string, name: string, decl: string, text: string, explainedSites: UseTarget['explainedSites'] = []): UseTarget {
  const start = Buffer.from(text.slice(0, text.indexOf(decl)), 'utf8').length;
  return { id: `${file}::${name}`, name, filePath: file, startIndex: start, endIndex: start + Buffer.byteLength(decl), explainedSites };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'unexplained-uses-'));
  git('init', '-q');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('findUnexplainedUses', () => {
  it('counts a call from a module-level array, with lines and text', async () => {
    const decl = 'function presence(s) { return s; }';
    const text = `${decl}\nexport const RULES = [\n  presence({ id: 1 }),\n  presence({ id: 2 }),\n];\n`;
    write('src/rules.ts', text);
    commit();
    const scan = await findUnexplainedUses(root, [target('src/rules.ts', 'presence', decl, text)]);
    expect(scan.complete).toBe(true);
    expect(scan.uses.get('src/rules.ts::presence')).toEqual({
      count: 2,
      examples: [
        { file: 'src/rules.ts', line: 3, text: 'presence({ id: 1 }),' },
        { file: 'src/rules.ts', line: 4, text: 'presence({ id: 2 }),' },
      ],
    });
  });

  it('finds nothing for a name used only in its declaration, its own body, comments and a plain import', async () => {
    const decl = 'export function walk(n: number): number {\n  return n > 0 ? walk(n - 1) : 0;\n}';
    const text = `/**\n * See {@link walk}.\n */\n${decl}\n// walk is recursive\n`;
    write('src/walk.ts', text);
    write('src/other.ts', "import { walk } from './walk.js';\n");
    write('README.md', 'Call walk(3).\n');
    commit();
    const scan = await findUnexplainedUses(root, [target('src/walk.ts', 'walk', decl, text)]);
    expect(scan).toMatchObject({ complete: true });
    expect(scan.uses.size).toBe(0);
  });

  it('counts the uses that are not calls: renamed and dynamic imports, re-exports, keys, members, strings', async () => {
    const decl = 'export function run() {}';
    const text = `${decl}\n`;
    write('src/run.ts', text);
    write('src/a.ts', "import { run as go } from './run.js';\n");
    write('src/b.ts', "const { run } = await import('./run.js');\n");
    write('src/index.ts', "export { run } from './run.js';\n");
    write('src/c.ts', 'const handlers = { run: () => 1 };\n');
    write('src/d.ts', 'interface Job {\n  run(): void;\n}\n');
    write('config/jobs.yaml', 'handler: run\n');
    write('src/e.ts', 'function run() { return 2; }\n'); // a same-name declaration is still searched
    commit();
    const scan = await findUnexplainedUses(root, [target('src/run.ts', 'run', decl, text)]);
    // Seven planted uses; the `'./run.js'` module paths are file names, not uses.
    expect(scan.uses.get('src/run.ts::run')?.count).toBe(7);
  });

  it('still counts division in code that looks like a path', async () => {
    const decl = 'export function rate() { return 2; }';
    const text = `${decl}\n`;
    write('src/rate.ts', text);
    write('src/use.ts', 'export const half = 10/rate();\n');
    commit();
    const scan = await findUnexplainedUses(root, [target('src/rate.ts', 'rate', decl, text)]);
    expect(scan.uses.get('src/rate.ts::rate')?.count).toBe(1);
  });

  it('removes one occurrence per resolved call site, and keeps the rest', async () => {
    const decl = 'export function f(x: unknown) { return x; }';
    const text = `${decl}\n`;
    write('src/f.ts', text);
    write('src/g.ts', "import { f } from './f.js';\nexport const y = f(f);\n");
    commit();
    const scan = await findUnexplainedUses(root, [target('src/f.ts', 'f', decl, text, [{ file: 'src/g.ts', line: 2 }])]);
    expect(scan.uses.get('src/f.ts::f')).toMatchObject({ count: 1, examples: [{ file: 'src/g.ts', line: 2 }] });
  });

  it('searches untracked files, tracked files the index skips, and files with a NUL byte, but not ignored files', async () => {
    const decl = 'export function helper() {}';
    const text = `${decl}\n`;
    write('src/helper.ts', text);
    write('.gitignore', 'out/\n');
    write('pkg/build/tool.ts', 'helper();\n');
    write('src/binaryish.ts', Buffer.concat([Buffer.from('const s = "\0";\n'), Buffer.from('helper();\n')]));
    commit();
    write('src/new.ts', 'helper();\n'); // untracked, not ignored
    write('out/gen.ts', 'helper();\n'); // ignored
    const scan = await findUnexplainedUses(root, [target('src/helper.ts', 'helper', decl, text)]);
    expect(scan.uses.get('src/helper.ts::helper')?.count).toBe(3);
    const files = new Set(scan.uses.get('src/helper.ts::helper')!.examples.map(e => e.file));
    expect(files).toEqual(new Set(['pkg/build/tool.ts', 'src/binaryish.ts', 'src/new.ts']));
  });

  it('reads Python comments and imports, and counts a renamed import', async () => {
    const decl = 'def public_target(x):\n    return x + 1';
    const text = `${decl}\n`;
    write('lib/core.py', text);
    write('lib/a.py', 'from lib.core import public_target\n# public_target is used below\n');
    write('lib/b.py', 'from lib.core import (\n    public_target as pt,\n)\n');
    commit();
    const scan = await findUnexplainedUses(root, [target('lib/core.py', 'public_target', decl, text)]);
    expect(scan.uses.get('lib/core.py::public_target')).toMatchObject({ count: 1, examples: [{ file: 'lib/b.py', line: 2 }] });
  });

  it('matches whole words only, and handles multi-byte text before the declaration', async () => {
    const decl = 'export function go() {}';
    const text = `// héllo wörld\n${decl}\n`;
    write('src/go.ts', text);
    write('src/x.ts', 'const goal = 1; const ago = 2; const go2 = 3;\n');
    commit();
    const scan = await findUnexplainedUses(root, [target('src/go.ts', 'go', decl, text)]);
    expect(scan.uses.size).toBe(0);
  });

  it('skips a symlink instead of following it', async () => {
    const decl = 'export function only() {}';
    const text = `${decl}\n`;
    write('src/only.ts', text);
    const outside = mkdtempSync(join(tmpdir(), 'unexplained-outside-'));
    writeFileSync(join(outside, 'secret.ts'), 'only();\n');
    symlinkSync(join(outside, 'secret.ts'), join(root, 'src/link.ts'));
    commit();
    try {
      const scan = await findUnexplainedUses(root, [target('src/only.ts', 'only', decl, text)]);
      expect(scan).toMatchObject({ complete: true });
      expect(scan.uses.size).toBe(0);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('is incomplete, with a reason, without git or past a limit', async () => {
    const plain = mkdtempSync(join(tmpdir(), 'unexplained-nogit-'));
    try {
      const t: UseTarget = { id: 'a::f', name: 'f', filePath: 'a.ts', startIndex: 0, endIndex: 1, explainedSites: [] };
      const noGit = await findUnexplainedUses(plain, [t]);
      expect(noGit.complete).toBe(false);
      expect(noGit.reason).toMatch(/git/);
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
    write('a.ts', 'f();\n');
    write('b.ts', 'f();\n');
    commit();
    const t: UseTarget = { id: 'a::f', name: 'f', filePath: 'a.ts', startIndex: 0, endIndex: 0, explainedSites: [] };
    const capped = await findUnexplainedUses(root, [t], { maxFiles: 1 });
    expect(capped).toMatchObject({ complete: false, reason: expect.stringMatching(/over the limit of 1/) });
    const late = await findUnexplainedUses(root, [t], { timeLimitMs: -1 });
    expect(late).toMatchObject({ complete: false, reason: expect.stringMatching(/time limit/) });
  });

  it('answers every target from one pass', async () => {
    write('src/m.ts', 'export function a() {}\nexport function b() {}\nb();\n');
    commit();
    const text = 'export function a() {}\nexport function b() {}\nb();\n';
    const scan = await findUnexplainedUses(root, [
      target('src/m.ts', 'a', 'export function a() {}', text),
      target('src/m.ts', 'b', 'export function b() {}', text),
    ]);
    expect(scan.uses.has('src/m.ts::a')).toBe(false);
    expect(scan.uses.get('src/m.ts::b')?.count).toBe(1);
  });
});
