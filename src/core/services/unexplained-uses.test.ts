/**
 * The second source for absence answers (change: fix-unproven-absence-verdicts): every occurrence
 * of a name that the call graph does not explain. Real temporary git repositories, so the file
 * list, ignore rules and offsets are the ones a user's repository gives. Git runs with no global
 * or system config, so a developer's signing, ignore or maintenance settings cannot change a result.
 */
import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { execFileSync } from 'node:child_process';
import { findUnexplainedUses, type UseTarget } from './unexplained-uses.js';
import { CallGraphBuilder } from '../analyzer/call-graph.js';

// `/dev/null`, not `os.devNull`: Git for Windows reads `/dev/null` as an empty config, the form the
// repository's other git fixtures use on the Windows CI job.
const ENV_KEYS = ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM'] as const;
const saved: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};
beforeAll(() => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  process.env.GIT_CONFIG_GLOBAL = '/dev/null';
  process.env.GIT_CONFIG_SYSTEM = '/dev/null';
});
afterAll(() => {
  for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
});

let root: string;
const write = (rel: string, text: string | Buffer) => {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
};
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: ['ignore', 'ignore', 'pipe'] });
const commitIn = (cwd: string) => {
  git(cwd, 'add', '-A');
  git(cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'maintenance.auto=false',
    '-c', 'gc.auto=0', 'commit', '-qm', 'x');
};
const commit = () => commitIn(root);

/** A target whose declaration is `decl` inside `text`, at its first occurrence (string offsets, as the parser gives them). */
function target(file: string, name: string, decl: string, text: string, explainedSites: UseTarget['explainedSites'] = []): UseTarget {
  const start = text.indexOf(decl);
  return { id: `${file}::${name}`, name, filePath: file, startIndex: start, endIndex: start + decl.length, explainedSites };
}
/** One file holding the declaration, and the count of unexplained uses of its name. */
async function usesOf(file: string, name: string, decl: string, text: string): Promise<number> {
  const scan = await findUnexplainedUses(root, [target(file, name, decl, text)]);
  expect(scan.complete, scan.reason).toBe(true);
  return scan.uses.get(`${file}::${name}`)?.count ?? 0;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'unexplained-uses-'));
  git(root, 'init', '-q');
});
afterEach(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));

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

  it('uses the parser\'s own offsets: non-ASCII text before a function does not move its span', async () => {
    // A comment with multi-byte characters, then a module-level call, then the declaration.
    const text = `// Grüße: ${'é'.repeat(30)}\nboot();\nfunction boot() {\n  return 1;\n}\n`;
    write('a.ts', text);
    commit();
    const graph = await new CallGraphBuilder().build([{ path: 'a.ts', language: 'TypeScript', content: text }]);
    const node = [...graph.nodes.values()].find(n => n.name === 'boot')!;
    const scan = await findUnexplainedUses(root, [{ id: node.id, name: 'boot', filePath: 'a.ts', startIndex: node.startIndex, endIndex: node.endIndex, explainedSites: [] }]);
    expect(scan.uses.get(node.id)).toMatchObject({ count: 1, examples: [{ line: 2, text: 'boot();' }] });
  });

  it('finds nothing for a name used only in its declaration, its own body, comments and a plain import', async () => {
    const decl = 'export function walk(n: number): number {\n  return n > 0 ? walk(n - 1) : 0;\n}';
    const text = `/**\n * See {@link walk}.\n */\n${decl}\n// walk is recursive\n/* walk, again */\n`;
    write('src/walk.ts', text);
    write('src/other.ts', "import { walk } from './walk.js';\n");
    write('README.md', 'Call walk(3).\n');
    commit();
    expect(await usesOf('src/walk.ts', 'walk', decl, text)).toBe(0);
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
    // Seven planted uses; the `'./run.js'` module paths are file names, not uses.
    expect(await usesOf('src/run.ts', 'run', decl, text)).toBe(7);
  });

  it('counts code that starts a line with `*`, and code after a closed `/* */`', async () => {
    const decl = 'int compute(int x) { return x; }';
    const text = `${decl}\nvoid f(int *out) {\n  *out = compute(3);\n}\n`;
    write('a.c', text);
    write('b.ts', 'const y = 2\n  * compute(3);\n/* istanbul ignore next */ compute(4);\n');
    commit();
    expect(await usesOf('a.c', 'compute', decl, text)).toBe(3);
  });

  it('still reads `*` lines of an open doc comment as comment', async () => {
    const decl = 'export function quiet() {}';
    const text = `/**\n * quiet does nothing.\n * @see quiet\n */\n${decl}\n`;
    write('q.ts', text);
    commit();
    expect(await usesOf('q.ts', 'quiet', decl, text)).toBe(0);
  });

  it('still counts division in code that looks like a path, even beside a quote', async () => {
    const decl = 'export function rate() { return 2; }';
    const text = `${decl}\n`;
    write('src/rate.ts', text);
    write('src/use.ts', 'export const half = 10/rate();\nlog("it\'s"); const r = 5/rate(2);\n');
    commit();
    expect(await usesOf('src/rate.ts', 'rate', decl, text)).toBe(2);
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

  it('counts a default export as used: it can be imported under any name', async () => {
    const decl = 'export default function widget() { return 1; }';
    const text = `${decl}\n`;
    write('src/widget.ts', text);
    write('src/page.ts', "import W from './widget.js';\nW();\n");
    commit();
    expect(await usesOf('src/widget.ts', 'widget', decl, text)).toBe(1);
  });

  it('searches untracked files, tracked files the index skips, MDX, and files with a NUL byte, but not ignored files', async () => {
    const decl = 'export function helper() {}';
    const text = `${decl}\n`;
    write('src/helper.ts', text);
    write('.gitignore', 'out/\n');
    write('pkg/build/tool.ts', 'helper();\n');
    write('src/binaryish.ts', Buffer.concat([Buffer.from('const s = "\0";\n'), Buffer.from('helper();\n')]));
    write('docs/page.mdx', "import { helper } from '../src/helper'\n\n{helper()}\n");
    commit();
    write('src/new.ts', 'helper();\n'); // untracked, not ignored
    write('out/gen.ts', 'helper();\n'); // ignored
    const scan = await findUnexplainedUses(root, [target('src/helper.ts', 'helper', decl, text)]);
    // tool.ts, binaryish.ts and new.ts once each; the MDX file twice (its import and its call).
    expect(scan.uses.get('src/helper.ts::helper')?.count).toBe(5);
    // Three examples, the first by file and line, whatever order the files were read in.
    expect(scan.uses.get('src/helper.ts::helper')!.examples.map(e => `${e.file}:${e.line}`))
      .toEqual(['docs/page.mdx:1', 'docs/page.mdx:3', 'pkg/build/tool.ts:1']);
  });

  it('reads Python comments and imports; counts a renamed import, code after `;`, and a package re-export', async () => {
    const decl = 'def public_target(x):\n    return x + 1';
    const text = `${decl}\n`;
    write('lib/core.py', text);
    write('lib/a.py', 'from lib.core import public_target\n# public_target is used below\n');
    write('lib/b.py', 'from lib.core import (\n    public_target as pt,\n)\n');
    write('lib/c.py', 'from lib.core import public_target; public_target(1)\n');
    write('lib/__init__.py', 'from .core import public_target\n');
    commit();
    const scan = await findUnexplainedUses(root, [target('lib/core.py', 'public_target', decl, text)]);
    expect(scan.uses.get('lib/core.py::public_target')?.count).toBe(3);
    const lines = scan.uses.get('lib/core.py::public_target')!.examples.map(e => `${e.file}:${e.line}`).sort();
    expect(lines).toEqual(['lib/__init__.py:1', 'lib/b.py:2', 'lib/c.py:1']);
  });

  it('matches whole words only', async () => {
    const decl = 'export function go() {}';
    const text = `// héllo wörld\n${decl}\n`;
    write('src/go.ts', text);
    write('src/x.ts', 'const goal = 1; const ago = 2; const go2 = 3; const gö = 4;\n');
    commit();
    expect(await usesOf('src/go.ts', 'go', decl, text)).toBe(0);
  });

  it.skipIf(process.platform === 'win32')('does not follow a symlinked file out of the repository', async () => {
    const decl = 'export function only() {}';
    const text = `${decl}\n`;
    write('src/only.ts', text);
    const outside = mkdtempSync(join(tmpdir(), 'unexplained-outside-'));
    writeFileSync(join(outside, 'secret.ts'), 'only();\n');
    symlinkSync(join(outside, 'secret.ts'), join(root, 'src/link.ts'));
    commit();
    try {
      expect(await usesOf('src/only.ts', 'only', decl, text)).toBe(0);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')('is incomplete, not misled, when a tracked folder becomes a symlink out of the repository', async () => {
    const decl = 'export function only() {}';
    const text = `${decl}\n`;
    write('src/only.ts', text);
    write('a/x.ts', 'const z = 1;\n');
    commit();
    const outside = mkdtempSync(join(tmpdir(), 'unexplained-outside-'));
    writeFileSync(join(outside, 'x.ts'), 'only();\n');
    rmSync(join(root, 'a'), { recursive: true, force: true });
    symlinkSync(outside, join(root, 'a'));
    try {
      const scan = await findUnexplainedUses(root, [target('src/only.ts', 'only', decl, text)]);
      expect(scan.complete).toBe(false);
      expect(scan.reason).toMatch(/a\/x\.ts could not be searched \(resolves outside the repository\)/);
      expect(scan.uses.size).toBe(0); // nothing from outside the repository is returned
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('is incomplete when a listed folder holds files git did not list (a nested repository)', async () => {
    const decl = 'export function helper() {}';
    const text = `${decl}\n`;
    write('src/helper.ts', text);
    const nested = join(root, 'vendor/lib');
    mkdirSync(nested, { recursive: true });
    git(nested, 'init', '-q');
    writeFileSync(join(nested, 'lib.ts'), 'helper();\n');
    commitIn(nested);
    commit();
    const scan = await findUnexplainedUses(root, [target('src/helper.ts', 'helper', decl, text)]);
    expect(scan.complete).toBe(false);
    expect(scan.reason).toMatch(/vendor\/lib could not be searched/);
  });

  it('is incomplete, with a reason, without git or past a limit', async () => {
    const plain = mkdtempSync(join(tmpdir(), 'unexplained-nogit-'));
    try {
      const t: UseTarget = { id: 'a::f', name: 'f', filePath: 'a.ts', startIndex: 0, endIndex: 1, explainedSites: [] };
      const noGit = await findUnexplainedUses(plain, [t]);
      expect(noGit.complete).toBe(false);
      expect(noGit.reason).toMatch(/git/);
    } finally {
      rmSync(plain, { recursive: true, force: true, maxRetries: 3 });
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
    const text = 'export function a() {}\nexport function b() {}\nb();\n';
    write('src/m.ts', text);
    commit();
    const scan = await findUnexplainedUses(root, [
      target('src/m.ts', 'a', 'export function a() {}', text),
      target('src/m.ts', 'b', 'export function b() {}', text),
    ]);
    expect(scan.uses.has('src/m.ts::a')).toBe(false);
    expect(scan.uses.get('src/m.ts::b')?.count).toBe(1);
  });

  it('counts a name only as a whole identifier, and names that share a prefix apart', async () => {
    const decl = 'export function run() {}';
    const text = `${decl}\n`;
    write('src/run.ts', text);
    // Inside longer identifiers (a letter, a digit, \`$\`, an astral letter on either side): no use.
    // A longer target name that starts with \`run\` is its own name. Only the last line uses \`run\`.
    write('src/use.ts', 'xrun(); run2(); run$(); $run(); \u{1D465}run(); run\u{1D465}(); runner();\nrun();\n');
    commit();
    const scan = await findUnexplainedUses(root, [
      target('src/run.ts', 'run', decl, text),
      { id: 'src/r.ts::runner', name: 'runner', filePath: 'src/r.ts', startIndex: 0, endIndex: 0, explainedSites: [] },
    ]);
    expect(scan.uses.get('src/run.ts::run')).toMatchObject({ count: 1, examples: [expect.objectContaining({ file: 'src/use.ts', line: 2 })] });
    expect(scan.uses.get('src/r.ts::runner')?.count).toBe(1);
  });
});
