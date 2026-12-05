/**
 * verify_change on a real analyzed repository (change: add-verification-feedback-loop): the folded-in
 * checks and the diff-scoped findings, each proven against the base so a fact already there is not
 * reported, and the working tree left byte-identical.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { execFileGitSync } from '../../../utils/git-exec.js';
import { removeFixture } from '../file-briefing-fixture.js';
import { handleVerifyChange } from './verify-change.js';

const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@e', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@e' };
const git = (root: string, ...args: string[]) => String(execFileGitSync('git', args, { cwd: root, env: GIT_ENV }));
const write = (root: string, rel: string, text: string) => { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), text); };

const SPEC = `openapi: 3.0.3
info: {title: Orders, version: '1'}
servers: [{url: 'https://api.example.com/v1'}]
paths:
  /orders/{id}:
    get:
      parameters: [{name: id, in: path, required: true, schema: {type: string}}]
      responses: {'200': {description: ok}}
    delete:
      parameters: [{name: id, in: path, required: true, schema: {type: string}}]
      responses: {'204': {description: gone}}
`;

/** The base: one of each fact the receipt must NOT report (a base violation, a base cycle). */
const BASE: Record<string, string> = {
  'package.json': JSON.stringify({ name: 'vc-fixture', private: true, type: 'module' }),
  'tsconfig.json': JSON.stringify({ compilerOptions: { module: 'nodenext', strict: true } }),
  'src/pricing.ts': 'export function price(amount: number | string): number {\n  return Number(amount);\n}\n',
  'src/shop.ts': "import { price } from './pricing.js';\n\nexport function total(): number {\n  return price(2);\n}\n",
  'src/db.ts': "export function dbUrl(): string {\n  return process.env.DATABASE_URL ?? '';\n}\n",
  'Dockerfile': 'FROM node:22\nENV DATABASE_URL=postgres://db\n',
  'src/cli/run.ts': 'export function run(): number {\n  return 1;\n}\n',
  'src/core/old.ts': "import { run } from '../cli/run.js';\n\nexport const old = run();\n",
  'src/core/fresh.ts': 'export const fresh = 1;\n',
  'src/a.ts': "import { b } from './b.js';\n\nexport const a = (): number => b();\n",
  'src/b.ts': 'export const b = (): number => 1;\n',
  'src/c.ts': "import { d } from './d.js';\n\nexport const c = (): number => d();\n",
  'src/d.ts': "import { c } from './c.js';\n\nexport const d = (): number => c();\n",
  'api/openapi.yaml': SPEC,
  'src/client.ts': "export const drop = (id: string) => fetch(`/v1/orders/${id}`, { method: 'DELETE' });\n",
};

// Built from parts so this source holds no key-shaped literal.
const KEY = ['gh', 'p_', 'Zq7RtY2vX9mK4pL8nB3cD6fG1hJ5kW0sA2eU'].join('');

type Receipt = {
  error?: string;
  schemaVersion?: number;
  items: Array<{ subject: string; check: string; severity: string; nextAction: string; finding?: { code: string; subject: string }; consumers?: string[] }>;
  findings?: Array<{ code: string; subject: string; message: string }>;
  summary: Record<string, unknown>;
  boundaries: string[];
  checksIncomplete: string[];
  staged?: boolean;
};

let root: string;

/** Hash every file under the root except git's and OpenLore's own state. */
function snapshot(dir: string): string {
  const h = createHash('sha256');
  const walk = (rel: string) => {
    for (const name of readdirSync(join(dir, rel)).sort()) {
      const r = rel ? `${rel}/${name}` : name;
      if (r === '.git' || r === '.openlore') continue;
      const st = statSync(join(dir, r));
      if (st.isDirectory()) walk(r);
      else h.update(r).update('\0').update(readFileSync(join(dir, r))).update('\0');
    }
  };
  walk('');
  return h.digest('hex');
}

beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'olvc-')));
  const before = new Date(Date.now() - 60_000);
  for (const [rel, text] of Object.entries(BASE)) { write(root, rel, text); utimesSync(join(root, rel), before, before); }
  git(root, 'init', '-q', '-b', 'main');
  const { openloreInit } = await import('../../../api/init.js');
  const { openloreAnalyze } = await import('../../../api/analyze.js');
  const { withLoggerOptions } = await import('../../../utils/logger.js');
  await withLoggerOptions({ quiet: true }, () => openloreInit({ rootPath: root }));
  write(root, '.openlore/architecture.json', JSON.stringify({ forbidden: [{ from: 'src/core', to: 'src/cli', reason: 'core must not import cli' }] }));
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'base');
  await withLoggerOptions({ quiet: true }, () => openloreAnalyze({ rootPath: root }));

  // The diff: one fact of each kind.
  write(root, 'src/pricing.ts', 'export function price(amount: number): number {\n  return Number(amount);\n}\n');
  write(root, 'src/db.ts', "export function dbUrl(): string {\n  return process.env.DB_URL ?? '';\n}\n");
  write(root, 'src/core/fresh.ts', "import { run } from '../cli/run.js';\n\nexport const fresh = run();\n");
  write(root, 'src/b.ts', "import { a } from './a.js';\n\nexport const b = (): number => (a ? 1 : 0);\n");
  write(root, 'src/keys.ts', `export const token = '${KEY}';\n`);
  write(root, 'api/openapi.yaml', SPEC.replace(/ {4}delete:\n(?: {6}.*\n)+/, ''));
}, 240_000);

afterAll(() => { if (root) removeFixture(root); });

describe('verify_change folds in every diff check (add-verification-feedback-loop)', () => {
  let r: Receipt;
  let before: string;
  beforeAll(async () => {
    before = snapshot(root);
    r = await handleVerifyChange({ directory: root }) as unknown as Receipt;
  }, 120_000);

  it('returns a versioned receipt with every check run', () => {
    expect(r.error).toBeUndefined();
    expect(r.schemaVersion).toBe(1);
    if (process.env.VC_DUMP) writeFileSync(process.env.VC_DUMP, JSON.stringify(r, null, 1));
    // The fixture has no spec corpus, so spec drift had NO INPUT: that is a true result, not a gap
    // (change: make-stop-quiet-and-fast, task 1.3). Every other check ran to completion.
    expect(r.checksIncomplete).toEqual([]);
    expect((r as unknown as { checksNotApplicable?: string[] }).checksNotApplicable).toEqual(['check_spec_drift']);
  });

  it('1.1 a narrowed export is an item with its rule code and its consumer', () => {
    const item = r.items.find(i => i.check === 'public_surface' && i.subject.includes('price'));
    expect(item, JSON.stringify(r.items, null, 1)).toBeDefined();
    expect(item!.severity).toBe('error');
    expect(item!.subject).toMatch(/exported price \(src\/pricing\.ts\) signature: breaks .*param-type-narrowed/);
    // The calling function and its line, from the index (src/shop.ts is not in the diff), then
    // what the use check made of that use (change: make-stop-quiet-and-fast, task 2.1).
    expect(item!.nextAction).toBe('Used in this repository by src/shop.ts (total, which starts at line 3); consumers outside it are not assessed.'
      + ' 1 known use(s) could not be checked: src/shop.ts a parameter or return type of price changed, which an argument count cannot settle.');
    expect(item!.consumers).toEqual(['src/shop.ts']);
    // A changed parameter type can never be settled by an argument count, so the use is unchecked,
    // and the package is private: the stop hands this back as a `decide`, never as a `fix`.
    const evidence = item as unknown as { useCompatibility: { incompatible: unknown[]; unchecked: Array<{ file: string }>; fits: number }; published: { published: boolean; manifest?: string } };
    expect(evidence.useCompatibility).toEqual({ incompatible: [], unchecked: [{ file: 'src/shop.ts', detail: expect.stringContaining('argument count cannot settle') }], fits: 0 });
    expect(evidence.published).toMatchObject({ published: false, manifest: 'package.json' });
    // One line for the export: structural_diff's re-signed line for it is not repeated.
    expect(r.items.filter(i => i.subject.includes('price')).map(i => i.check)).toEqual(['public_surface']);
  });

  it('1.2 a removed declared operation with an in-repo caller is a contract break', () => {
    const item = r.items.find(i => i.check === 'service_contract');
    expect(item?.finding?.code).toBe('contract-breaking');
    expect(item!.subject).toContain('DELETE /v1/orders/{id}');
    expect(item!.subject).toContain('src/client.ts:1');
  });

  it('1.3 a removed env read still set in a Dockerfile is one item with the Dockerfile line', () => {
    const items = r.items.filter(i => i.check === 'env_declarations');
    expect(items.map(i => i.subject)).toEqual(['env DATABASE_URL is no longer read, but is still set in Dockerfile:2']);
  });

  it('2.1 only the architecture violation the diff adds is reported', () => {
    const arch = r.items.filter(i => i.check === 'architecture');
    expect(arch.map(i => i.finding?.subject)).toEqual(['src/core/fresh.ts → src/cli/run.ts']);
    expect(JSON.stringify(r.items)).not.toContain('src/core/old.ts');
  });

  it('2.2 a pasted key is a secret-added finding with file and line, and the key is in no output', () => {
    const f = r.findings?.filter(x => x.code === 'secret-added') ?? [];
    expect(f.map(x => x.subject)).toEqual(['src/keys.ts']);
    expect(f[0].message).toBe('src/keys.ts:1 adds text that matches the api-key credential pattern (the value is not repeated here).');
    expect(JSON.stringify(r)).not.toContain(KEY);
    expect(JSON.stringify(r)).not.toContain(KEY.slice(4, 20));
  });

  it('2.2 only the new import cycle is reported, a base cycle is not', () => {
    const cycles = r.findings?.filter(x => x.code === 'cycle-introduced').map(x => x.subject);
    expect(cycles).toEqual(['src/a.ts → src/b.ts → src/a.ts']);
  });

  it('3.1 no nextAction is an order', () => {
    const IMPERATIVE = /^(?:review|confirm|avoid|edit|find|regenerate|send|update|write|run|re-check|recheck|create|correct|add|export|use|fix|keep|restore|remove|check|make|re-enable|record|move|rename|delete|ensure|consider|verify)\b/i;
    expect(r.items.length).toBeGreaterThan(5);
    for (const i of r.items) expect(i.nextAction, `${i.check}: ${i.nextAction}`).not.toMatch(IMPERATIVE);
  });

  it('grades without writing: the working tree is byte-identical', () => {
    expect(snapshot(root)).toBe(before);
  });
});

describe('verify_change staged input (task 3.2)', () => {
  it('grades a staged-only change, and refuses when the working tree holds more than the index', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'olvcs-')));
    try {
      write(dir, 'package.json', JSON.stringify({ name: 's', private: true, type: 'module' }));
      write(dir, 'src/x.ts', "export function x(): number {\n  return 1;\n}\n");
      write(dir, 'src/y.ts', "import { x } from './x.js';\n\nexport const y = x();\n");
      git(dir, 'init', '-q', '-b', 'main');
      const { openloreInit } = await import('../../../api/init.js');
      const { openloreAnalyze } = await import('../../../api/analyze.js');
      const { withLoggerOptions } = await import('../../../utils/logger.js');
      await withLoggerOptions({ quiet: true }, () => openloreInit({ rootPath: dir }));
      git(dir, 'add', '-A');
      git(dir, 'commit', '-qm', 'base');
      await withLoggerOptions({ quiet: true }, () => openloreAnalyze({ rootPath: dir }));
      // The index is written under .openlore: keep it out of "beyond the index".
      write(dir, '.git/info/exclude', '.openlore/\n');

      write(dir, 'src/x.ts', "export function x(n: number): number {\n  return n;\n}\n");
      git(dir, 'add', 'src/x.ts');
      const staged = await handleVerifyChange({ directory: dir, staged: true }) as unknown as Receipt;
      expect(staged.error).toBeUndefined();
      expect(staged.staged).toBe(true);
      expect(staged.items.some(i => i.subject.includes('x'))).toBe(true);

      write(dir, 'src/y.ts', "import { x } from './x.js';\n\nexport const y = x(2);\n");
      write(dir, 'notes.txt', 'n\n');
      const refused = await handleVerifyChange({ directory: dir, staged: true }) as unknown as Receipt;
      expect(refused.error).toMatch(/^staged: 2 file\(s\) differ from the index \(unstaged or untracked: src\/y\.ts, notes\.txt\)/);
      expect(refused.items).toBeUndefined();

      // A file git is told not to look at is still beyond the index.
      git(dir, 'checkout', '--', 'src/y.ts');
      execFileGitSync('git', ['clean', '-fq', 'notes.txt'], { cwd: dir, env: GIT_ENV });
      git(dir, 'update-index', '--skip-worktree', 'src/y.ts');
      write(dir, 'src/y.ts', "import { x } from './x.js';\n\nexport const y = x(3);\n");
      const hidden = await handleVerifyChange({ directory: dir, staged: true }) as unknown as Receipt;
      expect(hidden.error).toMatch(/^staged: 1 file\(s\) differ from the index \(unstaged or untracked: src\/y\.ts\)/);
    } finally {
      removeFixture(dir);
    }
  }, 240_000);
});

describe('a move is not a new import edge (review round 1)', () => {
  it('renaming a file that is in a base cycle reports no new cycle and no new violation', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'olvcr-')));
    try {
      write(dir, 'package.json', JSON.stringify({ name: 'r', private: true, type: 'module' }));
      write(dir, 'src/a.ts', "import { c } from './c.js';\n\nexport const a = (): number => c();\n");
      write(dir, 'src/c.ts', "import { a } from './a.js';\n\nexport const c = (): number => (a ? 1 : 0);\n");
      git(dir, 'init', '-q', '-b', 'main');
      const { openloreInit } = await import('../../../api/init.js');
      const { openloreAnalyze } = await import('../../../api/analyze.js');
      const { withLoggerOptions } = await import('../../../utils/logger.js');
      await withLoggerOptions({ quiet: true }, () => openloreInit({ rootPath: dir }));
      git(dir, 'add', '-A');
      git(dir, 'commit', '-qm', 'base');
      await withLoggerOptions({ quiet: true }, () => openloreAnalyze({ rootPath: dir }));
      // a.ts → b.ts (recorded by git), and c.ts follows the move.
      git(dir, 'mv', 'src/a.ts', 'src/b.ts');
      write(dir, 'src/c.ts', "import { a } from './b.js';\n\nexport const c = (): number => (a ? 1 : 0);\n");
      const r = await handleVerifyChange({ directory: dir }) as unknown as Receipt;
      expect(r.error).toBeUndefined();
      expect(r.findings?.filter(f => f.code === 'cycle-introduced') ?? []).toEqual([]);
      expect(r.summary.cyclesIntroduced).toBe(0);
      expect(r.checksIncomplete).not.toContain('import_cycles');
    } finally {
      removeFixture(dir);
    }
  }, 240_000);
});

describe('exact and new, under review round 2', () => {
  /** An analyzed repository; `sub` places the OpenLore root below the repository top. */
  async function analyzed(files: Record<string, string>, sub = ''): Promise<{ top: string; root: string }> {
    const top = realpathSync(mkdtempSync(join(tmpdir(), 'olvc2-')));
    const root = sub ? join(top, sub) : top;
    for (const [rel, text] of Object.entries(files)) write(root, rel, text);
    git(top, 'init', '-q', '-b', 'main');
    const { openloreInit } = await import('../../../api/init.js');
    const { openloreAnalyze } = await import('../../../api/analyze.js');
    const { withLoggerOptions } = await import('../../../utils/logger.js');
    await withLoggerOptions({ quiet: true }, () => openloreInit({ rootPath: root }));
    git(top, 'add', '-A');
    git(top, 'commit', '-qm', 'base');
    await withLoggerOptions({ quiet: true }, () => openloreAnalyze({ rootPath: root }));
    return { top, root };
  }
  const imp = (to: string, name: string) => `import { ${to} } from './${to}.js';\n\nexport const ${name} = (): number => (${to} ? 1 : 0);\n`;
  const cycles = (r: Receipt) => (r.findings ?? []).filter(f => f.code === 'cycle-introduced').map(f => f.subject);
  const PKG = JSON.stringify({ name: 'p', private: true, type: 'module' });

  it('an unchanged importer of a moved file does not import the moved file', async () => {
    const { top } = await analyzed({ 'package.json': PKG, 'src/a.ts': imp('b', 'a'), 'src/b.ts': 'export const b = (): number => 1;\n' });
    try {
      git(top, 'mv', 'src/b.ts', 'src/b2.ts');
      write(top, 'src/b2.ts', imp('a', 'b'));
      const r = await handleVerifyChange({ directory: top }) as unknown as Receipt;
      expect(cycles(r)).toEqual([]);
    } finally { removeFixture(top); }
  }, 240_000);

  it('an index older than the base does not make a cycle the working tree does not have', async () => {
    const { top } = await analyzed({ 'package.json': PKG, 'src/a.ts': imp('b', 'a'), 'src/b.ts': imp('c', 'b'), 'src/c.ts': imp('a', 'c') });
    try {
      // c stops importing a, committed without re-analysis; then a imports c.
      write(top, 'src/c.ts', 'export const c = (): number => 1;\n');
      git(top, 'commit', '-qam', 'c no longer imports a');
      write(top, 'src/a.ts', "import { b } from './b.js';\nimport { c } from './c.js';\n\nexport const a = (): number => (b && c ? 1 : 0);\n");
      const r = await handleVerifyChange({ directory: top }) as unknown as Receipt;
      expect(cycles(r)).toEqual([]);
    } finally { removeFixture(top); }
  }, 240_000);

  it('files that already formed a cycle at the base are not a new cycle; a new one is', async () => {
    const { top } = await analyzed({ 'package.json': PKG, 'src/a.ts': imp('b', 'a'), 'src/b.ts': imp('c', 'b'), 'src/c.ts': imp('a', 'c'), 'src/d.ts': 'export const d = (): number => 1;\n' });
    try {
      // a → c joins files already in one cycle; d → a with a → d is new.
      write(top, 'src/a.ts', "import { b } from './b.js';\nimport { c } from './c.js';\nimport { d } from './d.js';\n\nexport const a = (): number => (b && c && d ? 1 : 0);\n");
      write(top, 'src/d.ts', imp('a', 'd'));
      const r = await handleVerifyChange({ directory: top }) as unknown as Receipt;
      expect(cycles(r)).toEqual(['src/a.ts → src/d.ts → src/a.ts']);
    } finally { removeFixture(top); }
  }, 240_000);

  it('a file the agent created and has not added to git is checked for phantom imports (round 3)', async () => {
    const { top } = await analyzed({ 'package.json': PKG, 'src/a.ts': 'export const a = 1;\n' });
    try {
      write(top, 'src/b.ts', "import { zz } from './gone.js';\n\nexport const b = zz;\n");
      const r = await handleVerifyChange({ directory: top }) as unknown as Receipt;
      expect((r.findings ?? []).filter(f => f.code === 'unresolved-internal-import').map(f => f.subject)).toEqual(['./gone.js']);
    } finally { removeFixture(top); }
  }, 240_000);

  it('below a monorepo root: a moved key is not added, and an import-only edit removes no export', async () => {
    const key = ['gh', 'p_', 'Zq7RtY2vX9mK4pL8nB3cD6fG1hJ5kW0sA2eU'].join('');
    const { top, root } = await analyzed({ 'package.json': PKG, 'src/keys.ts': `export const k = '${key}';\n`, 'src/math.ts': 'export function add(a: number, b: number): number {\n  return a + b;\n}\n', 'src/other.ts': 'export const o = 1;\n' }, 'pkg');
    try {
      // Moved without git (delete + untracked), and an import added above an export.
      renameSync(join(root, 'src/keys.ts'), join(root, 'src/moved.ts'));
      write(root, 'src/math.ts', "import { o } from './other.js';\n\nexport function add(a: number, b: number): number {\n  return a + b + o;\n}\n");
      const r = await handleVerifyChange({ directory: root }) as unknown as Receipt;
      expect(r.error).toBeUndefined();
      expect((r.findings ?? []).filter(f => f.code === 'secret-added')).toEqual([]);
      expect(r.items.filter(i => i.check === 'public_surface' && i.subject.includes('add'))).toEqual([]);
      expect(r.checksIncomplete).not.toContain('import_cycles');
    } finally { removeFixture(top); }
  }, 240_000);
});

describe('exact and new, under review round 3', () => {
  async function analyzed(files: Record<string, string>, sub = ''): Promise<{ top: string; root: string }> {
    const top = realpathSync(mkdtempSync(join(tmpdir(), 'olvc3-')));
    const root = sub ? join(top, sub) : top;
    for (const [rel, text] of Object.entries(files)) write(root, rel, text);
    git(top, 'init', '-q', '-b', 'main');
    const { openloreInit } = await import('../../../api/init.js');
    const { openloreAnalyze } = await import('../../../api/analyze.js');
    const { withLoggerOptions } = await import('../../../utils/logger.js');
    await withLoggerOptions({ quiet: true }, () => openloreInit({ rootPath: root }));
    git(top, 'add', '-A');
    git(top, 'commit', '-qm', 'base');
    await withLoggerOptions({ quiet: true }, () => openloreAnalyze({ rootPath: root }));
    return { top, root };
  }
  const PKG = JSON.stringify({ name: 'p', private: true, type: 'module' });
  const cycles = (r: Receipt) => (r.findings ?? []).filter(f => f.code === 'cycle-introduced').map(f => f.subject);
  const surfaceLine = (r: Receipt, name: string) => r.items.find(i => i.check === 'public_surface' && i.subject.includes(`exported ${name} `));

  it('below a monorepo root, a removed export names the consumer that still calls it', async () => {
    const { top, root } = await analyzed({ 'package.json': PKG, 'src/a.ts': 'export function gone(): number {\n  return 1;\n}\n\nexport const keep = 2;\n', 'src/user.ts': "import { gone } from './a.js';\n\nexport function user(): number {\n  return gone();\n}\n" }, 'packages/app');
    try {
      write(root, 'src/a.ts', 'export const keep = 2;\n');
      const r = await handleVerifyChange({ directory: root }) as unknown as Receipt;
      const item = surfaceLine(r, 'gone');
      expect(item?.nextAction).toBe('Used in this repository by src/user.ts (user, which starts at line 3); consumers outside it are not assessed.'
        + ' 1 known use(s) do not fit the new declaration: src/user.ts uses gone, which this diff removed.');
      // A removed export cannot accept any use of the old name, so the hand-back rule has its proof.
      const evidence = item as unknown as { useCompatibility: { incompatible: Array<{ file: string }>; unchecked: unknown[]; fits: number } };
      expect(evidence.useCompatibility).toEqual({ incompatible: [{ file: 'src/user.ts', detail: expect.stringContaining('this diff removed') }], unchecked: [], fits: 0 });
    } finally { removeFixture(top); }
  }, 240_000);

  it('a consumer the diff also changed is read again, not taken from the index', async () => {
    const { top } = await analyzed({ 'package.json': PKG, 'src/a.ts': 'export function legacy(): number {\n  return 1;\n}\n\nexport const keep = 2;\n', 'src/c.ts': "import { legacy } from './a.js';\n\nexport const c = (): number => legacy();\n" });
    try {
      write(top, 'src/a.ts', 'export const keep = 2;\n');
      write(top, 'src/c.ts', 'export const c = (): number => 1;\n');
      const r = await handleVerifyChange({ directory: top }) as unknown as Receipt;
      expect(surfaceLine(r, 'legacy')?.nextAction).toBe('No file in this repository uses it; consumers outside it are not assessed.');
    } finally { removeFixture(top); }
  }, 240_000);

  it('an import that does not run at load time closes no cycle: dynamic, inline type, TYPE_CHECKING, function-local', async () => {
    const { top } = await analyzed({
      'package.json': PKG,
      'src/a.ts': "import { b } from './b.js';\n\nexport const a = (): number => b();\n", 'src/b.ts': 'export const b = (): number => 1;\n',
      'src/t.ts': "import { u } from './u.js';\n\nexport type T = { n: number };\nexport const t = u;\n", 'src/u.ts': 'export const u = 1;\n',
      'app/__init__.py': '', 'app/x.py': 'from app.y import Y\n\nclass X(Y):\n    pass\n', 'app/y.py': 'class Y:\n    pass\n',
    });
    try {
      write(top, 'src/b.ts', "export const b = async (): Promise<number> => {\n  const { a } = await import('./a.js');\n  return a ? 1 : 0;\n};\n");
      write(top, 'src/u.ts', "import { type T } from './t.js';\n\nexport const u: T | number = 1;\n");
      write(top, 'app/y.py', 'from typing import TYPE_CHECKING\nif TYPE_CHECKING:\n    from app.x import X\n\n\nclass Y:\n    def make(self):\n        from app.x import X\n        return X\n');
      const r = await handleVerifyChange({ directory: top }) as unknown as Receipt;
      expect(cycles(r)).toEqual([]);
    } finally { removeFixture(top); }
  }, 240_000);

  it('a changed file whose imports are not resolved to files makes the import checks incomplete, never clean', async () => {
    const { top } = await analyzed({
      'package.json': PKG, 'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@/*': ['src/*'] } } }),
      'go.mod': 'module m\n\ngo 1.22\n', 'pkg/a/a.go': 'package a\n\nfunc A() int { return 1 }\n', 'src/x.ts': 'export const x = 1;\n',
    });
    try {
      write(top, 'pkg/a/a.go', 'package a\n\nimport "m/pkg/b"\n\nfunc A() int { return b.B() }\n');
      write(top, 'src/x.ts', "import { y } from '@/y';\n\nexport const x = y;\n");
      const r = await handleVerifyChange({ directory: top }) as unknown as Receipt;
      expect(r.checksIncomplete).toEqual(expect.arrayContaining(['import_cycles']));
      expect(r.summary.cyclesIntroduced).toBeNull();
    } finally { removeFixture(top); }
  }, 240_000);

  it('an index older than the base still sees a cycle through a file added after it was built', async () => {
    const { top } = await analyzed({ 'package.json': PKG, 'src/q.ts': 'export const q = 1;\n' });
    try {
      // p.ts lands on main after the index was built, so the diff does not change it.
      write(top, 'src/p.ts', "import { q } from './q.js';\n\nexport const p = q;\n");
      git(top, 'add', '-A');
      git(top, 'commit', '-qm', 'p');
      write(top, 'src/q.ts', "import { p } from './p.js';\n\nexport const q = p ? 1 : 0;\n");
      const r = await handleVerifyChange({ directory: top }) as unknown as Receipt;
      expect(cycles(r)).toEqual(['src/p.ts → src/q.ts → src/p.ts']);
    } finally { removeFixture(top); }
  }, 240_000);

  it('an import TypeScript erases (only interfaces or types) closes no cycle; CommonJS exports are not assessed (round 4)', async () => {
    const { top } = await analyzed({
      'package.json': PKG,
      'src/a.ts': 'export const a = (): number => 1;\n',
      'src/b.ts': "import { a } from './a.js';\n\nexport interface Bar { n: number }\nexport const b = a;\n",
      'lib/users.js': 'function findUser() { return 1; }\nmodule.exports = { findUser };\n',
    });
    try {
      write(top, 'src/a.ts', "import { Bar } from './b.js';\n\nexport const a = (): number => { const x: Bar = { n: 1 }; return x.n; };\n");
      write(top, 'lib/users.js', 'function getUser() { return 1; }\nmodule.exports = { getUser };\n');
      const r = await handleVerifyChange({ directory: top }) as unknown as Receipt;
      expect(cycles(r)).toEqual([]);
      expect(r.checksIncomplete).toContain('public_surface');
      expect(r.summary.exportsBreaking).toBeNull();
    } finally { removeFixture(top); }
  }, 240_000);

  it('a deadline already passed returns the receipt at once, every folded check named incomplete', async () => {
    const { top } = await analyzed({ 'package.json': PKG, 'src/a.ts': 'export const a = 1;\n' });
    try {
      write(top, 'src/a.ts', 'export const a = 2;\n');
      const r = await handleVerifyChange({ directory: top, deadline: Date.now() }) as unknown as Receipt;
      expect(r.error).toBeUndefined();
      expect(r.checksIncomplete).toEqual(expect.arrayContaining(['structural_diff', 'public_surface', 'service_contract', 'import_cycles', 'secret_added']));
    } finally { removeFixture(top); }
  }, 240_000);
});
