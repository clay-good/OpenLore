import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { execFileGitSync } from '../../../utils/git-exec.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assembleSurfaceDiff, breakDiscriminator, exportedNames, maskNonCode, maskPython, computeCertifyPublicSurface, publicSurfaceFindings, reExportSpecifiers, resolveModulePath } from './public-surface.js';
import { getChangedFiles } from '../../drift/git-diff.js';
import { FINDING_CODE_REGISTRY, resolveEnforcementClass } from './enforcement-policy.js';
import { BREAKING_SURFACE_RULE_CODES } from '../../analyzer/public-surface.js';
import { readCachedContext } from './utils.js';
import { findCrossRepoConsumersBatch } from '../../federation/resolver.js';
import { writeAcceptedBreakages } from './public-surface-baseline.js';
import {
  DECISIONS_PENDING_FILE,
  OPENLORE_DECISIONS_SUBDIR,
  OPENLORE_DIR,
  PUBLIC_SURFACE_BASELINE_REL_PATH,
} from '../../../constants.js';

// Mock only the two utils the handler reads; the pure assembleSurfaceDiff core below
// does not touch them, so the existing suite is unaffected. git-diff is imported
// dynamically inside the handler, so vi.mock still intercepts it.
vi.mock('./utils.js', () => ({
  validateDirectory: vi.fn(async (d: string) => d),
  readCachedContext: vi.fn(async () => ({ callGraph: { nodes: [] } })),
}));
vi.mock('../../drift/git-diff.js', () => ({
  validateGitRef: vi.fn(() => {}),
  getChangedFiles: vi.fn(async () => ({ files: [], resolvedBase: 'main' })),
  getRepoPrefix: vi.fn(async () => ''),
  resolveBaseRefDisclosed: vi.fn(async (_d: string, requested: string) => ({
    requested,
    resolved: 'main',
    fellBack: requested === 'bogus-ref',
  })),
}));

// Federation is opt-in: inactive unless the caller asks, and then one sibling repo is consulted.
vi.mock('../../federation/resolver.js', () => ({
  resolveFederationScope: vi.fn((_dir: string, opts: { federation?: boolean }) =>
    opts.federation
      ? { active: true, repos: [{ name: 'sibling', path: '/sibling' }], unknownNames: [] }
      : { active: false, repos: [], unknownNames: [] }),
  findCrossRepoConsumersBatch: vi.fn(async (_scope: unknown, symbols: string[]) => ({
    bySymbol: new Map(symbols.map((s) => [s, [] as unknown[]])),
    truncated: 0,
    truncatedBySymbol: new Map(),
    coverage: { reposConsulted: [{ name: 'sibling' }], reposSkipped: [], caveats: ['matched by symbol name'] },
  })),
}));

type File = { path: string; content: string; language: string };
const ts = (path: string, content: string): File => ({ path, content, language: 'TypeScript' });
const noRename = new Map<string, string>();

/** Find the change for a symbol by name. */
function change(result: Awaited<ReturnType<typeof assembleSurfaceDiff>>, name: string) {
  return result.changes.find((c) => c.name === name);
}

const py = (path: string, content: string): File => ({ path, content, language: 'Python' });

describe('the non-code mask is the one for the file\'s language (issue #889)', () => {
  // `blankLiterals` is the JAVASCRIPT blanker. Three of its constructs have no Python counterpart
  // and none is line-bounded, so running it on Python erased real code and every declaration below
  // the opener vanished — and "not in the mask" reads identically to "not in the file".
  //
  // Each case below is an ordinary Python comment. Nothing about the code changes.
  const SWALLOWERS: Array<[string, string]> = [
    // A backtick opens a template literal that runs to the END OF THE FILE.
    ['an unpaired backtick in a comment', '# use `run to start\n'],
    // `/*` opens a block comment with the same reach. Any comment naming a glob has one.
    ['a glob in a comment', '# scans src/* for inputs\n'],
    // A backslash at a comment's end continues an apostrophe-opened string onto the next line.
    ['a trailing backslash after an apostrophe', "# don't \\\n"],
  ];

  for (const [label, comment] of SWALLOWERS) {
    it(`keeps every export past ${label}`, () => {
      const source = `${comment}def run(a, b):\n    return a\n\ndef helper(c):\n    return c\n`;
      expect([...exportedNames(source, 'Python')].sort()).toEqual(['helper', 'run']);
    });
  }

  it('reports a Python parameter removal that a glob comment used to hide', async () => {
    // The end-to-end false verdict: a removed REQUIRED parameter on a public function read as
    // "no change to the public surface", bump `patch`, because of the comment alone.
    const base = [py('mod.py', '# scans src/* for inputs\ndef run(a, b):\n    return a + b\n')];
    const head = [py('mod.py', '# scans src/* for inputs\ndef run(a):\n    return a\n')];
    const r = await assembleSurfaceDiff(base, head, noRename);
    expect(r.overall).toBe('breaking');
    expect(change(r, 'run')?.ruleCodes).toContain('param-removed');
  });

  it('dispatches by language, and leaves JavaScript on the JavaScript blanker', () => {
    // The dispatch must go BOTH ways. A `#` is not a comment in TypeScript (it is a private
    // field) and a backtick there IS a template literal, so handing JavaScript the Python mask
    // would be the mirror defect.
    const source = 'const s = `one ${two} three`;\nexport function keep(): void {}\n';
    const js = maskNonCode(source, 'JavaScript');
    // The JavaScript blanker erases the template literal's body; Python's mask has no such
    // construct and keeps it, which is exactly why the two cannot be swapped.
    expect(js).not.toContain('one');
    expect(maskNonCode(source, 'TypeScript')).toBe(js);
    expect(maskNonCode(source, 'Python')).toContain('one ${two} three');
    expect(maskNonCode(source, undefined)).toBe(js);
    expect([...exportedNames(source, 'TypeScript')]).toEqual(['keep']);
    // Length is preserved on both sides: every reader locates the raw text by these offsets.
    expect(js).toHaveLength(source.length);
    expect(maskPython(source)).toHaveLength(source.length);
  });
});

describe('assembleSurfaceDiff — breaking-change classification over file contents', () => {
  it('removed export → breaking', async () => {
    const base = [ts('a.ts', 'export function foo(a: number): void {}\nexport function bar(): void {}\n')];
    const head = [ts('a.ts', 'export function bar(): void {}\n')];
    const r = await assembleSurfaceDiff(base, head, noRename);
    const c = change(r, 'foo');
    expect(c?.class).toBe('breaking');
    expect(c?.changeKind).toBe('removed');
    expect(r.overall).toBe('breaking');
  });

  it('added required parameter → breaking', async () => {
    const base = [ts('a.ts', 'export function foo(a: number): void {}\n')];
    const head = [ts('a.ts', 'export function foo(a: number, b: string): void {}\n')];
    const c = change(await assembleSurfaceDiff(base, head, noRename), 'foo');
    expect(c?.class).toBe('breaking');
    expect(c?.reasons.join(' ')).toMatch(/required parameter \d+ \("b"\) was added/);
  });

  it('added trailing optional parameter → non-breaking', async () => {
    const base = [ts('a.ts', 'export function foo(a: number): void {}\n')];
    const head = [ts('a.ts', 'export function foo(a: number, b?: string): void {}\n')];
    const c = change(await assembleSurfaceDiff(base, head, noRename), 'foo');
    expect(c?.class).toBe('non-breaking');
  });

  // By position (change: parse-clients-and-types-from-syntax): a caller only reads the result, so
  // WIDENING a return type is the break; narrowing one is safe for every caller.
  it('widened return type → breaking', async () => {
    const base = [ts('a.ts', 'export function foo(): string { return ""; }\n')];
    const head = [ts('a.ts', 'export function foo(): string | number { return 1; }\n')];
    const c = change(await assembleSurfaceDiff(base, head, noRename), 'foo');
    expect(c?.class).toBe('breaking');
    expect(c?.ruleCodes).toEqual(['return-type-widened']);
    expect(c?.reasons.join(' ')).toMatch(/return type widened/);
  });

  it('narrowed return type on a function → non-breaking', async () => {
    const base = [ts('a.ts', 'export function foo(): string | number { return 1; }\n')];
    const head = [ts('a.ts', 'export function foo(): string { return ""; }\n')];
    const c = change(await assembleSurfaceDiff(base, head, noRename), 'foo');
    expect(c?.class).toBe('non-breaking');
  });

  // The whole path from file contents to the verdict, not only the classifier: an object type
  // inside a generic return type used to be STORED cut (`Promise<`), so a type-only edit raised
  // `signature-unprovable` on a change that was not even in the type.
  it('reads an object type inside a generic return type whole', async () => {
    const base = [ts('a.ts', 'export async function foo(): Promise<unknown> { return 1; }\n')];
    const head = [ts('a.ts', 'export async function foo(): Promise<{ total: number }> { return { total: 1 }; }\n')];
    const c = change(await assembleSurfaceDiff(base, head, noRename), 'foo');
    expect(c?.class).toBe('non-breaking');
    expect(c?.after).toBe('async function foo(): Promise<{ total: number }>');
  });

  it('a destructured parameter is stored whole', async () => {
    const base = [ts('a.ts', 'export function foo({ a }: Opts): void {}\n')];
    const head = [ts('a.ts', 'export function foo({ a, b }: Opts): void {}\n')];
    const c = change(await assembleSurfaceDiff(base, head, noRename), 'foo');
    expect(c?.after).toBe('function foo({ a, b }: Opts): void');
  });

  it('new export added → non-breaking', async () => {
    const base = [ts('a.ts', 'export function foo(): void {}\n')];
    const head = [ts('a.ts', 'export function foo(): void {}\nexport function baz(): void {}\n')];
    const r = await assembleSurfaceDiff(base, head, noRename);
    const c = change(r, 'baz');
    expect(c?.class).toBe('non-breaking');
    expect(c?.changeKind).toBe('added');
    expect(r.overall).toBe('non-breaking');
  });

  it('untyped signature change → potentially-breaking (never silently safe)', async () => {
    const base = [{ path: 'a.js', content: 'export function foo(a) { return a; }\n', language: 'JavaScript' }];
    const head = [{ path: 'a.js', content: 'export function foo(a, b) { return a + b; }\n', language: 'JavaScript' }];
    // adding a 2nd untyped positional param with no default is a required add → breaking,
    // but a type-only ambiguity stays potentially-breaking. Verify the typed-loss case instead:
    const baseT = [ts('a.ts', 'export function foo(a: number): void {}\n')];
    const headT = [ts('a.ts', 'export function foo(a): void {}\n')];
    const c = change(await assembleSurfaceDiff(baseT, headT, noRename), 'foo');
    expect(c?.class).toBe('potentially-breaking');
    // the untyped-required-add is still detected structurally:
    const c2 = change(await assembleSurfaceDiff(base, head, noRename), 'foo');
    expect(c2?.class).toBe('breaking');
  });

  it('renamed export → reported as a rename (not remove+add) via continuity', async () => {
    const body = 'export function computeTax(income: number): number {\n  const rate = 0.2;\n  return income * rate;\n}\n';
    const base = [ts('a.ts', body)];
    const head = [ts('a.ts', body.replace(/computeTax/g, 'calculateTax'))];
    const r = await assembleSurfaceDiff(base, head, noRename);
    const renamed = r.changes.find((c) => c.changeKind === 'renamed');
    expect(renamed).toBeTruthy();
    expect(renamed?.name).toBe('computeTax');
    expect(renamed?.rename?.to).toBe('calculateTax');
    expect(renamed?.class).toBe('breaking');
    // it is NOT double-counted as a removal + addition:
    expect(r.changes.filter((c) => c.changeKind === 'removed').length).toBe(0);
    expect(r.changes.filter((c) => c.changeKind === 'added').length).toBe(0);
  });

  it('names the in-repo consumers a breaking change affects (stub edge store)', async () => {
    const base = [ts('a.ts', 'export function foo(a: number): void {}\n')];
    const head = [ts('a.ts', 'export function foo(a: number, b: string): void {}\n')];
    const edgeStore = {
      getCallers: (id: string) =>
        id === 'a.ts::foo' ? [{ callerId: 'b.ts::useFoo' }, { callerId: 'c.ts::alsoFoo' }] : [],
    };
    const r = await assembleSurfaceDiff(base, head, noRename, edgeStore);
    const breaking = r.breaking.find((c) => c.name === 'foo');
    expect(breaking?.consumers.map((x) => x.name).sort()).toEqual(['alsoFoo', 'useFoo']);
    expect(breaking?.consumers.every((x) => x.file && x.id)).toBe(true);
  });

  it('removed ALIASED export (export { impl as pub }) → breaking removal (regression: not silently no-change)', async () => {
    const base = [ts('a.ts', 'function impl(a: number): void {}\nexport { impl as publicName };\n')];
    const head = [ts('a.ts', 'function impl(a: number): void {}\n')];
    const r = await assembleSurfaceDiff(base, head, noRename);
    const c = change(r, 'publicName');
    expect(c?.class).toBe('breaking');
    expect(c?.changeKind).toBe('removed');
    expect(r.overall).toBe('breaking');
  });

  it('removed exported CONST → breaking removal', async () => {
    const base = [ts('a.ts', 'export const VERSION = "1.0";\nexport function f(): void {}\n')];
    const head = [ts('a.ts', 'export function f(): void {}\n')];
    const c = change(await assembleSurfaceDiff(base, head, noRename), 'VERSION');
    expect(c?.class).toBe('breaking');
    expect(c?.changeKind).toBe('removed');
  });

  it('removed exported GENERATOR → breaking removal (no function node, recovered at name level)', async () => {
    const base = [ts('a.ts', 'export function* gen(): Generator<number> { yield 1; }\nexport function keep(): void {}\n')];
    const head = [ts('a.ts', 'export function keep(): void {}\n')];
    const c = change(await assembleSurfaceDiff(base, head, noRename), 'gen');
    expect(c?.class).toBe('breaking');
    expect(c?.changeKind).toBe('removed');
  });

  it('does NOT double-count a removed function export (node pass + name pass)', async () => {
    const base = [ts('a.ts', 'export function foo(a: number): void {}\nexport function bar(): void {}\n')];
    const head = [ts('a.ts', 'export function bar(): void {}\n')];
    const r = await assembleSurfaceDiff(base, head, noRename);
    expect(r.changes.filter((c) => c.name === 'foo')).toHaveLength(1);
    expect(r.changes.filter((c) => c.name === 'foo')[0].changeKind).toBe('removed');
  });

  it('a renamed export is not also reported as a name-level removal/addition', async () => {
    const body = 'export function computeTax(income: number): number {\n  const rate = 0.2;\n  return income * rate;\n}\n';
    const base = [ts('a.ts', body)];
    const head = [ts('a.ts', body.replace(/computeTax/g, 'calculateTax'))];
    const r = await assembleSurfaceDiff(base, head, noRename);
    expect(r.changes.filter((c) => c.changeKind === 'removed')).toHaveLength(0);
    expect(r.changes.filter((c) => c.changeKind === 'added')).toHaveLength(0);
    expect(r.changes.filter((c) => c.changeKind === 'renamed')).toHaveLength(1);
  });

  it('an unchanged contract produces no change entry', async () => {
    const src = 'export function foo(a: number): void {}\nexport function bar(): void {}\n';
    const r = await assembleSurfaceDiff([ts('a.ts', src)], [ts('a.ts', src)], noRename);
    expect(r.changes).toEqual([]);
    expect(r.overall).toBe('non-breaking');
  });

  it('does not treat an `export function` inside a STRING LITERAL as a real export (phantom guard)', async () => {
    const base = [ts('a.ts', 'export function real(): void {}\nconst tmpl = "export function fake(a: number): void {}";\n')];
    const head = [ts('a.ts', 'export function real(): void {}\n')]; // removed the string-bearing const only
    const r = await assembleSurfaceDiff(base, head, noRename);
    // `fake` lives only inside a string; removing it must NOT register as a breaking export removal.
    expect(r.changes.find((c) => c.name === 'fake')).toBeUndefined();
    expect(r.overall).toBe('non-breaking');
  });

  it('a string containing `//` does NOT swallow a following real export (regression: literal scan, not regex pipeline)', async () => {
    // The `//` inside the URL string previously read as a line comment, ate the closing quote, and
    // cascaded into blanking the real `alpha` export — a false non-breaking.
    const base = [ts('a.ts', 'const url = "http://example.com/x"; // doc\nexport function alpha(p: number): void {}\nexport function beta(): void {}\n')];
    const head = [ts('a.ts', 'const url = "http://example.com/x"; // doc\nexport function alpha(p: number, q: string): void {}\nexport function beta(): void {}\n')];
    const c = change(await assembleSurfaceDiff(base, head, noRename), 'alpha');
    expect(c?.class).toBe('breaking'); // added required param must still be seen
    expect(c?.reasons.join(' ')).toMatch(/required parameter \d+ \("q"\) was added/);
  });

  it('a removed-but-still-defined export → visibility-reduced (public → private), breaking', async () => {
    const base = [ts('a.ts', 'export function api(a: number): void {}\n')];
    const head = [ts('a.ts', 'function api(a: number): void {}\n')]; // still defined, no longer exported
    const r = await assembleSurfaceDiff(base, head, noRename);
    const c = change(r, 'api');
    expect(c?.class).toBe('breaking');
    expect(c?.changeKind).toBe('visibility-reduced');
    expect(c?.reasons.join(' ')).toMatch(/visibility reduced/);
  });

  it('a genuinely deleted export stays `removed`, not visibility-reduced', async () => {
    const base = [ts('a.ts', 'export function api(a: number): void {}\nexport function keep(): void {}\n')];
    const head = [ts('a.ts', 'export function keep(): void {}\n')];
    expect(change(await assembleSurfaceDiff(base, head, noRename), 'api')?.changeKind).toBe('removed');
  });

  it('a renamed export counts only callers of the OLD name (a caller already on the new name is fine)', async () => {
    const body = 'export function computeTax(income: number): number {\n  const rate = 0.2;\n  return income * rate;\n}\n';
    const base = [ts('a.ts', body)];
    const head = [ts('a.ts', body.replace(/computeTax/g, 'calculateTax'))];
    const importers = (): Array<{ file: string; via: 'import' }> => [{ file: 'b.ts', via: 'import' }];
    // Index built at HEAD: a migrated caller resolves to the NEW id and is not broken; an unmigrated
    // one in an importing file is an unresolved call to the old name.
    const headIndex = {
      getCallers: (id: string) => (id === 'a.ts::calculateTax' ? [{ callerId: 'c.ts::migrated' }] : []),
      getExternalConsumers: (name: string) => (name === 'computeTax' ? [{ callerId: 'b.ts::useIt' }] : []),
    };
    const rHead = await assembleSurfaceDiff(base, head, noRename, headIndex, 0, importers);
    expect(rHead.breaking.find((c) => c.changeKind === 'renamed')?.consumers.map((x) => [x.name, x.via])).toEqual([['useIt', 'unresolved-call']]);
    // Index built at base: the OLD id resolves.
    const baseIndex = { getCallers: (id: string) => (id === 'a.ts::computeTax' ? [{ callerId: 'b.ts::useIt' }] : []) };
    const rBase = await assembleSurfaceDiff(base, head, noRename, baseIndex);
    expect(rBase.breaking.find((c) => c.changeKind === 'renamed')?.consumers.map((x) => x.name)).toEqual(['useIt']);
  });

  it('a visibility reduction counts only consumers in other files', async () => {
    const base = [ts('m.ts', 'export function deepMerge(a: number): number { return a; }\nexport function use(): number { return deepMerge(1); }\n')];
    const head = [ts('m.ts', 'function deepMerge(a: number): number { return a; }\nexport function use(): number { return deepMerge(1); }\n')];
    const index = { getCallers: (id: string) => (id === 'm.ts::deepMerge' ? [{ callerId: 'm.ts::use' }, { callerId: 'm.ts::deepMerge' }] : []) };
    const same = await assembleSurfaceDiff(base, head, noRename, index);
    expect(same.breaking[0]).toMatchObject({ changeKind: 'visibility-reduced', breakingClass: 'breaking-unconsumed-in-index', consumers: [] });
    const withOther = await assembleSurfaceDiff(base, head, noRename, { getCallers: (id: string) => [...index.getCallers(id), { callerId: 'x.ts::outside' }] });
    expect(withOther.breaking[0].consumers.map((c) => c.id)).toEqual(['x.ts::outside']);
  });

  it('a removed export counts unresolved callers in its own file', async () => {
    const base = [ts('m.ts', 'export function gone(): void {}\nexport function user(): void { gone(); }\n')];
    const head = [ts('m.ts', 'export function user(): void { gone(); }\n')];
    const index = { getCallers: () => [], getExternalConsumers: (n: string) => (n === 'gone' ? [{ callerId: 'm.ts::user' }] : []) };
    const r = await assembleSurfaceDiff(base, head, noRename, index, 0, () => []);
    expect(r.breaking[0]).toMatchObject({ breakingClass: 'breaking-consumed', consumers: [{ id: 'm.ts::user', via: 'unresolved-call' }] });
  });

  it('a regex literal containing a quote does NOT swallow a following real export (regex-aware scan)', async () => {
    // `/can't/` — the apostrophe must not open string mode and blank the export below it.
    const base = [ts('a.ts', "const re = /can't/;\nexport function below(a: number): void {}\n")];
    const head = [ts('a.ts', "const re = /can't/;\nexport function below(a: number, b: string): void {}\n")];
    const c = change(await assembleSurfaceDiff(base, head, noRename), 'below');
    expect(c?.class).toBe('breaking');
    expect(c?.reasons.join(' ')).toMatch(/required parameter \d+ \("b"\) was added/);
  });

  it('an `export function` INSIDE a regex literal is not a phantom export', async () => {
    const src = 'const re = /export function ghost\\(z\\)/;\nexport function real(): void {}\n';
    const r = await assembleSurfaceDiff([ts('a.ts', src)], [ts('a.ts', src)], noRename);
    expect(r.changes.find((c) => c.name === 'ghost')).toBeUndefined();
  });

  it('a division operator is not mistaken for a regex (no false blanking of the line)', async () => {
    const base = [ts('a.ts', 'const half = 10 / 2; export function vis(a: number): void {}\n')];
    const head = [ts('a.ts', 'const half = 10 / 2; export function vis(a: number, b: string): void {}\n')];
    expect(change(await assembleSurfaceDiff(base, head, noRename), 'vis')?.class).toBe('breaking');
  });

  it('a re-export barrel does NOT double-count a definition-site change (isReExport filtered)', async () => {
    const base = [
      ts('util.ts', 'export function clamp(x: number): number { return x; }\n'),
      ts('index.ts', 'export { clamp } from "./util.js";\n'),
    ];
    const head = [
      ts('util.ts', 'export function keep(): void {}\n'), // clamp removed at the definition
      ts('index.ts', 'export { keep } from "./util.js";\n'),
    ];
    const r = await assembleSurfaceDiff(base, head, noRename);
    // Exactly one removal of `clamp`, at the definition site — not a phantom second one at the barrel.
    expect(r.changes.filter((c) => c.name === 'clamp')).toHaveLength(1);
    expect(r.changes.find((c) => c.name === 'clamp')?.file).toBe('util.ts');
  });

  it('a removed `export const enum` is reported under its real name, not "enum"', async () => {
    const base = [ts('a.ts', 'export const enum Direction { Up, Down }\nexport function f(): void {}\n')];
    const head = [ts('a.ts', 'export function f(): void {}\n')];
    const r = await assembleSurfaceDiff(base, head, noRename);
    expect(r.changes.find((c) => c.name === 'Direction')?.changeKind).toBe('removed');
    expect(r.changes.find((c) => c.name === 'enum')).toBeUndefined();
  });

  it('is deterministic — byte-identical verdict across runs', async () => {
    const base = [ts('a.ts', 'export function foo(a: number): void {}\nexport function gone(): void {}\n')];
    const head = [ts('a.ts', 'export function foo(a: number, b: string): void {}\n')];
    const r1 = await assembleSurfaceDiff(base, head, noRename);
    const r2 = await assembleSurfaceDiff(base, head, noRename);
    expect(JSON.stringify(r1)).toBe(JSON.stringify(r2));
  });

  it('discloses unindexed/external consumers as a known-unknowable boundary when breaking', async () => {
    const base = [ts('a.ts', 'export function foo(): void {}\n')];
    const head = [ts('a.ts', '\n')];
    const r = await assembleSurfaceDiff(base, head, noRename);
    expect(r.extraCrossings.length).toBe(1);
    expect(r.extraCrossings[0].kind).toBe('unindexed-repo');
  });
});

describe('surface mode — one entry per name, and never complete over a language it cannot read', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'openlore-surfacelist-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  const writeDepGraph = async (nodes: unknown[]): Promise<void> => {
    await mkdir(join(dir, OPENLORE_DIR, 'analysis'), { recursive: true });
    await writeFile(join(dir, OPENLORE_DIR, 'analysis', 'dependency-graph.json'), JSON.stringify({ nodes, edges: [] }));
  };

  it('lists an overloaded name once, not once per written head', async () => {
    // The join from export name to signature is many-to-one. Three `export function pick` heads
    // pushed three identical entries, all carrying the implementation's signature, so `total`
    // reported one symbol as three.
    vi.mocked(readCachedContext).mockResolvedValue({
      callGraph: { nodes: [{ filePath: 'api.ts', name: 'pick', signature: 'function pick(a: unknown): unknown' }] },
    } as never);
    await writeDepGraph([{ file: { path: 'api.ts' }, exports: [{ name: 'pick', kind: 'function' }, { name: 'pick', kind: 'function' }, { name: 'pick', kind: 'function' }] }]);
    const r = (await computeCertifyPublicSurface({ directory: dir })) as { mode: string; total: number; surface: unknown[] };
    expect(r.mode).toBe('surface');
    expect(r.total).toBe(1);
    expect(r.surface).toHaveLength(1);
  });

  it('is not complete when a code file holds exports it does not list', async () => {
    // A Go, C++ or Lua file contributes no exports because none are looked for. `complete: true`
    // beside that tells an agent the list is the whole surface and not to look further. The reason
    // says "does not list": Java and Kotlin exports ARE read by the parser and still not listed,
    // so "does not read" would be a false statement about half the cases.
    vi.mocked(readCachedContext).mockResolvedValue({ callGraph: { nodes: [] } } as never);
    await writeDepGraph([
      { file: { path: 'api.ts' }, exports: [{ name: 'handle', kind: 'function' }] },
      { file: { path: 'go/server.go' }, exports: [] },
    ]);
    const r = (await computeCertifyPublicSurface({ directory: dir })) as { total: number; confidenceBoundary: { complete: boolean; incompleteBecause?: Array<{ detail: string }> } };
    expect(r.total).toBe(1);
    expect(r.confidenceBoundary.complete).toBe(false);
    expect(JSON.stringify(r.confidenceBoundary.incompleteBecause)).toMatch(/does not list/);
  });

  it('is complete when every source file is in a language whose exports are read', async () => {
    vi.mocked(readCachedContext).mockResolvedValue({ callGraph: { nodes: [] } } as never);
    await writeDepGraph([{ file: { path: 'api.ts' }, exports: [{ name: 'handle', kind: 'function' }] }]);
    const r = (await computeCertifyPublicSurface({ directory: dir })) as { confidenceBoundary: { complete: boolean } };
    expect(r.confidenceBoundary.complete).toBe(true);
  });
});

describe('handleCertifyPublicSurface — base-ref is fatal on non-resolution (fix-cli-conclusion-honesty)', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'openlore-certbase-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  it('a typo\'d --base cannot produce a clean certificate — it errors, no verdict', async () => {
    const r = (await computeCertifyPublicSurface({ directory: dir, baseRef: 'bogus-ref' })) as Record<string, unknown>;
    expect(r.error).toMatch(/base ref "bogus-ref" did not resolve/i);
    expect(r.error).toMatch(/refusing to certify/i);
    expect(r.mode).toBeUndefined(); // no diff verdict was produced
  });

  it('--allow-base-fallback opts back into the disclosed fallback (verdict against main, disclosed)', async () => {
    const r = (await computeCertifyPublicSurface({ directory: dir, baseRef: 'bogus-ref', allowBaseFallback: true })) as Record<string, unknown>;
    expect(r.error).toBeUndefined();
    expect(r.mode).toBe('diff');
    expect(r.baseRefFallback).toEqual({ requested: 'bogus-ref', resolved: 'main' });
  });

  it('withholds the bump when a changed code file is in a language the classifier does not read', async () => {
    vi.mocked(getChangedFiles).mockResolvedValueOnce({ files: [{ path: 'pkg/a.go', status: 'modified' }], resolvedBase: 'main' } as never);
    const r = (await computeCertifyPublicSurface({ directory: dir, baseRef: 'HEAD' })) as Record<string, unknown>;
    expect(r.mode).toBe('diff');
    expect(r.suggestedBump).toBeNull();
    expect(r.suggestedBumpWithheld).toMatch(/1 changed code file\(s\) are in a language whose signatures are not classified/);
    // …and does not call the answer non-breaking, or complete. An exported Go function's arity
    // change left `overall: 'non-breaking'` — a green check — beside a bump withheld for exactly
    // that reason, and `confidenceBoundary.complete: true` told the agent not to look further.
    expect(r.overall).toBe('potentially-breaking');
    const boundary = r.confidenceBoundary as { complete: boolean; incompleteBecause?: unknown[] };
    expect(boundary.complete).toBe(false);
    expect(JSON.stringify(boundary.incompleteBecause ?? [])).toMatch(/No version bump is suggested/);
  });

  it.each([
    [{ path: 'src/Button.vue', status: 'modified' }],
    [{ path: 'pkg/api.pyi', status: 'modified' }],
    [{ path: 'pkg/_speedups.pyx', status: 'modified' }],
    [{ path: 'scripts/release.sh', status: 'modified' }],
    [{ path: 'lib.txt', oldPath: 'lib.go', status: 'renamed' }],
  ])('withholds the bump for an unclassified code file: %o', async (file) => {
    vi.mocked(getChangedFiles).mockResolvedValueOnce({ files: [file], resolvedBase: 'main' } as never);
    const r = (await computeCertifyPublicSurface({ directory: dir, baseRef: 'HEAD' })) as Record<string, unknown>;
    expect(r.suggestedBump).toBeNull();
  });

  it.each([
    [{ path: 'pkg/a_test.go', status: 'modified' }],
    [{ path: 'infra/main.tf', status: 'modified' }],
    [{ path: 'infra/main.bicep', status: 'modified' }],
    [{ path: 'package.json', status: 'modified' }],
  ])('does not withhold the bump for a test, infrastructure, or config file: %o', async (file) => {
    vi.mocked(getChangedFiles).mockResolvedValueOnce({ files: [file], resolvedBase: 'main' } as never);
    const r = (await computeCertifyPublicSurface({ directory: dir, baseRef: 'HEAD' })) as Record<string, unknown>;
    expect(r.suggestedBump).toBe('patch');
  });

  it('counts an untracked code file in an unclassified language', async () => {
    execFileGitSync('git', ['init', '-q', dir]);
    await writeFile(join(dir, 'new.go'), 'package x\nfunc New() {}\n');
    const r = (await computeCertifyPublicSurface({ directory: dir, baseRef: 'HEAD' })) as Record<string, unknown>;
    expect(r.suggestedBump).toBeNull();
    expect(r.suggestedBumpWithheld).toMatch(/1 changed code file/);
  });

  it('a docs-only change still gets a patch bump (non-code files do not withhold it)', async () => {
    vi.mocked(getChangedFiles).mockResolvedValueOnce({ files: [{ path: 'README.md', status: 'modified' }], resolvedBase: 'main' } as never);
    const r = (await computeCertifyPublicSurface({ directory: dir, baseRef: 'HEAD' })) as Record<string, unknown>;
    expect(r.suggestedBump).toBe('patch');
  });

  it('a resolvable --base produces a verdict with no fallback disclosure', async () => {
    const r = (await computeCertifyPublicSurface({ directory: dir, baseRef: 'HEAD' })) as Record<string, unknown>;
    expect(r.error).toBeUndefined();
    expect(r.mode).toBe('diff');
    expect(r.baseRefFallback).toBeUndefined();
  });
});

describe('rule codes, suggested bump, and findings (refine-public-surface-certification)', () => {
  it('attaches a rule code to each change kind', async () => {
    const base = [ts('a.ts', 'export function gone(): void {}\nexport function hidden(): void {}\nexport function keep(a: string | number): void {}\n')];
    const head = [ts('a.ts', 'function hidden(): void {}\nexport function keep(a: string): void {}\nexport function fresh(): void {}\n')];
    const r = await assembleSurfaceDiff(base, head, noRename);
    expect(change(r, 'gone')?.ruleCodes).toEqual(['export-removed']);
    expect(change(r, 'hidden')?.ruleCodes).toEqual(['export-visibility-reduced']);
    expect(change(r, 'keep')?.ruleCodes).toEqual(['param-type-narrowed']);
    expect(change(r, 'fresh')?.ruleCodes).toEqual(['export-added']);
    expect(r.suggestedBump).toBe('major');
  });

  it('suggests minor for an additive diff, and withholds the bump when compatibility is unproven', async () => {
    const additive = await assembleSurfaceDiff([ts('a.ts', 'export function a(): void {}\n')], [ts('a.ts', 'export function a(): void {}\nexport function b(): void {}\n')], noRename);
    expect(additive.suggestedBump).toBe('minor');
    expect(additive.findings).toEqual([]);
    const unproven = await assembleSurfaceDiff([ts('a.ts', 'export function a(x: string): void {}\n')], [ts('a.ts', 'export function a(x): void {}\nexport function b(): void {}\n')], noRename);
    expect(unproven.overall).toBe('potentially-breaking');
    expect(unproven.suggestedBump).toBeNull();
    expect(unproven.suggestedBumpWithheld).toMatch(/1 change\(s\) could not be proven compatible/);
    expect(unproven.findings.map((f) => [f.code, f.severity])).toEqual([['signature-unprovable', 'warning']]);
    const go = await assembleSurfaceDiff([{ path: 'a.go', content: 'package a\nfunc Gone() {}\n', language: 'Go' }], [{ path: 'a.go', content: 'package a\n', language: 'Go' }], noRename);
    expect(go.suggestedBump).toBeNull();
    expect(go.suggestedBumpWithheld).toMatch(/no signature-classifiable language/);
  });

  it('calls nothing non-breaking when a compared signature was stored only up to a cut', async () => {
    // Both sides of an over-long declaration are cut at the SAME offset, so they compare equal
    // and the symbol reports no change. Reading that as `non-breaking` — with a suggested bump —
    // turned the shortened mark, which exists to stop a reader comparing a cut, into a clean bill
    // of health for a parameter removed past it.
    const params = Array.from({ length: 90 }, (_, i) => `param${i}: string`).join(', ');
    const base = [ts('a.ts', `export function big(${params}, lastParam: number): string { return ''; }\n`)];
    const head = [ts('a.ts', `export function big(${params}): string { return ''; }\n`)];
    const r = await assembleSurfaceDiff(base, head, noRename);
    expect(r.overall).toBe('potentially-breaking');
    expect(r.suggestedBump).toBeNull();
    expect(r.suggestedBumpWithheld).toMatch(/stored only up to a cut/);
    expect(JSON.stringify(r.disclosures)).toMatch(/stored only up to a cut/);
  });

  it('classifies a changed interface member, naming the rule', async () => {
    // Members never reached the classifier (`buildSurface` kept top-level functions only), so a
    // removed required parameter on an exported interface member compared as NOTHING AT ALL and
    // the verdict read `non-breaking` with a suggested `patch` — the worst answer this tool can
    // give. #874 made it a disclosed gap; issue #879 classifies it, so the rule code now carries
    // the verdict and the gap is gone rather than merely named.
    const base = [ts('api.ts', 'export interface Repo { find(id: string, scope: string): string; }\n')];
    const head = [ts('api.ts', 'export interface Repo { find(id: string): string; }\n')];
    const r = await assembleSurfaceDiff(base, head, noRename);
    expect(r.overall).toBe('breaking');
    expect(r.suggestedBump).toBe('major');
    const found = r.changes.find((c) => c.name === 'Repo.find');
    // Qualified by its owner: `find` alone does not say which interface lost the parameter.
    expect(found?.class).toBe('breaking');
    expect(found?.ruleCodes).toEqual(['param-removed']);
    expect(found?.before).toBe('find(id: string, scope: string): string;');
    expect(found?.after).toBe('find(id: string): string;');
    // Classified is not a gap: counting it here too would withhold the bump over a change the
    // answer just stated, and the member pass is the only reader that counted it.
    expect(r.summary.notAssessed).toBe(0);
    expect(r.summary.notAssessedBreakdown.memberDeclarations).toBe(0);
    // And it is not ALSO disclosed as an unassessed in-place declaration change. Two entries for
    // one edit — one naming the rule, one saying nothing was assessed — would contradict.
    expect(r.changes.filter((c) => c.name === 'Repo')).toEqual([]);
  });

  it('keeps the in-place gap when a classified member does not explain the whole declaration', async () => {
    // The suppression above is residual-based: take the classified member declarations out of both
    // sides, and only identical remaining text proves the member pass explained everything. A
    // property is not a declaration the graph holds, so its change must still be disclosed.
    const base = [ts('api.ts', 'export interface R { find(id: string, scope: string): string; limit: number; }\n')];
    const head = [ts('api.ts', 'export interface R { find(id: string): string; limit: string; }\n')];
    const r = await assembleSurfaceDiff(base, head, noRename);
    expect(r.changes.find((c) => c.name === 'R.find')?.ruleCodes).toEqual(['param-removed']);
    expect(r.changes.find((c) => c.name === 'R')?.ruleCodes).toEqual(['signature-unprovable']);
  });

  it('classifies a changed abstract member', async () => {
    const base = [ts('api.ts', 'export abstract class Base { abstract run(cmd: string, flags: string[]): void; }\n')];
    const head = [ts('api.ts', 'export abstract class Base { abstract run(cmd: string): void; }\n')];
    const r = await assembleSurfaceDiff(base, head, noRename);
    expect(r.changes.find((c) => c.name === 'Base.run')?.ruleCodes).toEqual(['param-removed']);
    expect(r.suggestedBump).toBe('major');
  });

  it('classifies a CONCRETE class member by what its owner is (issue #882)', async () => {
    // A removed parameter breaks the method's CALLERS whatever owns it.
    const removed = await assembleSurfaceDiff(
      [ts('api.ts', 'export class C { go(a: string, b: number): void {} }\n')],
      [ts('api.ts', 'export class C { go(a: string): void {} }\n')], noRename);
    expect(removed.changes.find((c) => c.name === 'C.go')?.ruleCodes).toEqual(['param-removed']);
    expect(removed.suggestedBump).toBe('major');

    // A NARROWED RETURN is the case #882 is about. `isImplementableDeclaration` read any body-less
    // keyword-less declaration as one an implementer must match, so this was `breaking` with
    // `return-type-narrowed` — an `error`-severity enforceable code — blocking a release over an
    // edit no implementer can break on. It is not provably safe either: the class can be
    // subclassed, and an override must still return an assignable type.
    const narrowed = await assembleSurfaceDiff(
      [ts('api.ts', 'export class C { go(): string | number { return 1; } }\n')],
      [ts('api.ts', 'export class C { go(): string { return ""; } }\n')], noRename);
    const change = narrowed.changes.find((c) => c.name === 'C.go');
    expect(change?.class).toBe('potentially-breaking');
    // NOT `return-type-narrowed`: that code asserts an implementer must match, which is the claim
    // that is false here, and an operator gating on it would block the release this unblocks.
    expect(change?.ruleCodes).toEqual(['signature-unprovable']);
    expect(change?.reasons.join(' ')).toMatch(/no implementer must match it, but a subclass/);
  });

  it('keeps a narrowed return breaking on an interface and abstract member', async () => {
    // The other side of the same rule: where an implementer IS forced to match, both directions
    // break, and #882 must not have widened its way out of that.
    for (const [before, after] of [
      ['export interface I { get(): string | number; }\n', 'export interface I { get(): string; }\n'],
      ['export abstract class B { abstract get(): string | number; }\n', 'export abstract class B { abstract get(): string; }\n'],
    ] as const) {
      const r = await assembleSurfaceDiff([ts('api.ts', before)], [ts('api.ts', after)], noRename);
      const c = r.changes.find((x) => x.name.endsWith('.get'));
      expect(c?.class, before).toBe('breaking');
      expect(c?.ruleCodes, before).toEqual(['return-type-narrowed']);
    }
  });

  it('leaves a top-level function\'s narrowed return non-breaking', async () => {
    // Unchanged, and the control for the rule: a function has no implementer and no override, so
    // narrowing its return is safe. The owner kind is not passed for one, so nothing here moved.
    const r = await assembleSurfaceDiff(
      [ts('api.ts', 'export function f(): string | number { return 1; }\n')],
      [ts('api.ts', 'export function f(): string { return ""; }\n')], noRename);
    expect(r.changes.find((c) => c.name === 'f')?.class).toBe('non-breaking');
    expect(r.suggestedBump).toBe('patch');
  });

  it('counts an ADDED or REMOVED member rather than classifying it', async () => {
    // There is no pair to compare, and no rule code in the closed set says "a member went away".
    const base = [ts('api.ts', 'export interface R { find(id: string): string; }\n')];
    const head = [ts('api.ts', 'export interface R { find(id: string): string; extra(): void; }\n')];
    const r = await assembleSurfaceDiff(base, head, noRename);
    expect(r.summary.notAssessedBreakdown.memberDeclarations).toBe(1);
    expect(r.suggestedBump).toBeNull();
  });

  it('counts a member of an owner exported only through a barrel', async () => {
    // `exportedNames` drops a re-export on purpose, so `export { Client } from './c.js'` left the
    // owner in NO file's export set — and reading that as "private" dropped every member of a
    // barrel-exported class, which is how this repository exports its own. The owner test must
    // prove a class PRIVATE, never prove it exported.
    const barrel = ts('index.ts', "export { Client } from './c.js';\n");
    const base = [ts('c.ts', 'class Client { send(url: string, body: string): void { void url; void body; } }\nexport const make = (): Client => new Client();\n'), barrel];
    const head = [ts('c.ts', 'class Client { send(url: string): void { void url; } }\nexport const make = (): Client => new Client();\n'), barrel];
    const r = await assembleSurfaceDiff(base, head, noRename);
    // The member is now CLASSIFIED (#879/#882), which is a stronger proof it was not dropped as
    // private than the count was: the rule names the removed parameter.
    expect(r.changes.find((c) => c.name === 'Client.send')?.ruleCodes).toEqual(['param-removed']);
    expect(r.overall).toBe('breaking');
  });

  it('reads past formatting without erasing a literal type or a method named private', async () => {
    // The normalizer ran over raw text, so `'( a'` and `'(a'`, and `'x,)'` and `'x)'`, normalized
    // to one string: two different literal types compared equal. And `private` is not reserved in
    // a member position, so `private(a, b)` is a METHOD NAMED private, which the modifier test
    // skipped.
    const cases: Array<[string, string]> = [
      ["export class C { fmt(t: '( a'): void {} }\n", "export class C { fmt(t: '(a'): void {} }\n"],
      ["export class C { fmt(t: 'x,)'): void {} }\n", "export class C { fmt(t: 'x)'): void {} }\n"],
      ['export class C { private(a: string, b: string): void {} }\n', 'export class C { private(a: string): void {} }\n'],
    ];
    for (const [before, after] of cases) {
      const r = await assembleSurfaceDiff([ts('a.ts', before)], [ts('a.ts', after)], noRename);
      // The member is classified now, so the proof the difference was not normalized away is a
      // reported change for it rather than a count.
      const member = r.changes.filter((c) => c.name.startsWith('C.'));
      expect(member.length, `${before} → ${after}`).toBe(1);
      expect(r.suggestedBump, `${before} → ${after}`).not.toBe('patch');
    }
  });

  it('counts no member gap for a private member, an unexported owner, or reformatting', async () => {
    // Counting every member of every class withheld the verdict and the bump for the whole
    // repository's public surface on most real TypeScript diffs — a gap nobody can act on. The
    // comparison is also TEXT, so a reflowed parameter list or prettier's trailing comma read as a
    // changed declaration while `review` on the same tree said the edits were formatting only.
    const cases: Array<[string, string]> = [
      // A private member of an exported class.
      ['export class C { private go(a: number) { return a; } }\n',
        'export class C { private go(a: number) { return a; } private extra() { return 1; } }\n'],
      // Any member of a class the file does not export.
      ['class Helper { go(a: number) { return a; } }\n',
        'class Helper { go(a: number, b: number) { return a + b; } }\n'],
      // Formatting only, on a public member of an exported class.
      ['export class C { send(path: string, body: string) { return path + body; } }\n',
        'export class C {\n  send(\n    path: string,\n    body: string,\n  ) { return path + body; }\n}\n'],
    ];
    for (const [before, after] of cases) {
      const base = [ts('api.ts', `${before}export function f(a: string): void {}\n`)];
      const head = [ts('api.ts', `${after}export function f(a: string, b?: number): void {}\n`)];
      const r = await assembleSurfaceDiff(base, head, noRename);
      expect(r.summary.notAssessed).toBe(0);
      expect(r.overall).toBe('non-breaking');
      expect(r.suggestedBump).toBe('patch');
    }
  });

  it('names every reason the bump is withheld, not only the first', async () => {
    // An if/else chain named the language gap and left the member gap to a caveat further down,
    // so the one line a reader acts on under-reported why the bump was withheld.
    // An ADDED member, which has no pair to compare and so is counted rather than classified,
    // leaving two reasons to join: the unread files and the member gap.
    const base = [ts('api.ts', 'export interface Repo { find(id: string): string; }\n')];
    const head = [ts('api.ts', 'export interface Repo { find(id: string): string; extra(): void; }\n')];
    const r = await assembleSurfaceDiff(base, head, noRename, undefined, 2);
    expect(r.suggestedBumpWithheld).toMatch(/signatures are not classified/);
    expect(r.suggestedBumpWithheld).toMatch(/member method declaration\(s\) were compared but not classified/);
    expect(r.summary.notAssessedBreakdown).toMatchObject({ codeFiles: 2, signatures: 0 });
    expect(r.summary.notAssessedBreakdown.memberDeclarations).toBeGreaterThan(0);
  });

  it('counts no member gap when no member declaration changed', async () => {
    const base = [ts('api.ts', 'export interface Repo { find(id: string): string; }\nexport function f(a: string): void {}\n')];
    const head = [ts('api.ts', 'export interface Repo { find(id: string): string; }\nexport function f(a: string, b?: number): void {}\n')];
    const r = await assembleSurfaceDiff(base, head, noRename);
    expect(r.summary.notAssessed).toBe(0);
    expect(r.overall).toBe('non-breaking');
    expect(r.suggestedBump).toBe('patch');
  });

  it('says a property is not a declaration it holds, rather than counting it', async () => {
    // The soundness note claimed a change to a class, interface or abstract MEMBER was counted and
    // disclosed. Only a member METHOD is a declaration in the graph: an interface property, a class
    // field and an enum member are not, so a change to one is counted nowhere — and a note saying
    // it was counted turned a silent gap into a stated one that is false.
    for (const [before, after] of [
      ['export interface Repo { id: string; }\n', 'export interface Repo { id: number; }\n'],
      ['export class C { id = 1; }\n', 'export class C { id = \'one\'; }\n'],
      ['export enum E { A = 1 }\n', 'export enum E { A = 2 }\n'],
    ] as Array<[string, string]>) {
      const r = await assembleSurfaceDiff([ts('api.ts', before)], [ts('api.ts', after)], noRename);
      expect(r.summary.notAssessedBreakdown.memberDeclarations ?? 0).toBe(0);
      expect(r.soundness.members).toMatch(/property, field or enum member is not a declaration the graph holds/);
    }
  });

  it('emits one registered finding per breaking rule code, gateable per rule', async () => {
    const base = [ts('a.ts', 'export function gone(): void {}\nexport function keep(a: string | number): void {}\n')];
    const head = [ts('a.ts', 'export function keep(a: string): void {}\n')];
    const r = await assembleSurfaceDiff(base, head, noRename);
    expect(r.findings.map((f) => [f.code, f.subject])).toEqual([['export-removed', 'a.ts::gone'], ['param-type-narrowed', 'a.ts::keep']]);
    for (const f of r.findings) {
      expect(FINDING_CODE_REGISTRY[f.code]?.source).toBe('public-surface');
      expect(f.remediation).toContain(f.subject);
    }
    const policy = { 'export-removed': 'blocking' as const };
    const classes = Object.fromEntries(r.findings.map((f) => [f.code, resolveEnforcementClass(f.code, policy)]));
    expect(classes).toEqual({ 'export-removed': 'blocking', 'param-type-narrowed': 'advisory' });
  });

  it('keeps a subject containing $ patterns intact in the remediation', () => {
    const [finding] = publicSurfaceFindings([{ changeKind: 'removed', class: 'breaking', name: 'loader', file: 'app/routes/$$id.$&.tsx', kind: 'function', reasons: [], ruleCodes: ['export-removed'] }]);
    expect(finding.subject).toBe('app/routes/$$id.$&.tsx::loader');
    expect(finding.remediation).toContain('app/routes/$$id.$&.tsx::loader');
    expect(finding.message).toBe('removed of exported "loader" breaks rule export-removed');
  });

  it('registers every rule code that is a finding, as advisory, and pins a finding exactly', () => {
    for (const code of [...BREAKING_SURFACE_RULE_CODES, 'signature-unprovable']) {
      expect(FINDING_CODE_REGISTRY[code]).toMatchObject({ defaultClass: 'advisory', source: 'public-surface' });
    }
    expect(FINDING_CODE_REGISTRY['export-added']).toBeUndefined();
    expect(publicSurfaceFindings([{ changeKind: 'signature', class: 'potentially-breaking', name: 'x', file: 'a.ts', kind: 'function', reasons: [], ruleCodes: ['signature-unprovable'] }])).toEqual([{
      code: 'signature-unprovable',
      severity: 'warning',
      source: 'public-surface',
      subject: 'a.ts::x',
      // A change this pass could not prove states no before and no after, so the discriminator is
      // the code that withheld the verdict: an acceptance of it covers no proven break.
      discriminator: 'not assessed: signature-unprovable',
      message: 'signature of exported "x" triggers rule signature-unprovable',
      remediation: 'Unprovable signature change: a.ts::x; restore the type annotations so compatibility can be classified, or review consumers by hand.',
      location: { path: 'a.ts' },
    }]);
  });

  it('carries export-renamed on a rename, name-level export codes, and parameter codes through the handler', async () => {
    const renameBase = [ts('a.ts', 'export function oldName(x: number): number { const y = x * 2; return y + 1; }\n')];
    const renameHead = [ts('a.ts', 'export function newName(x: number): number { const y = x * 2; return y + 1; }\n')];
    const renamed = await assembleSurfaceDiff(renameBase, renameHead, noRename);
    const rename = renamed.changes.find((c) => c.changeKind === 'renamed');
    expect(rename?.ruleCodes).toEqual(['export-renamed']);
    expect(renamed.findings.map((f) => f.code)).toEqual(['export-renamed']);
    // A rename into another file points the finding at the file that exists after the change.
    const moved = await assembleSurfaceDiff(
      [ts('old.ts', 'export function computeTax(x: number): number { const y = x * 2; return y + 1; }\n')],
      [ts('new.ts', 'export function calcTax(x: number): number { const y = x * 2; return y + 1; }\n')],
      new Map([['old.ts', 'new.ts']]),
    );
    const movedFinding = moved.findings.find((f) => f.code === 'export-renamed');
    expect(movedFinding?.location).toEqual({ path: 'new.ts' });

    const consts = await assembleSurfaceDiff([ts('c.ts', 'export const GONE = 1;\n')], [ts('c.ts', 'export const FRESH = 2;\n')], noRename);
    expect(change(consts, 'GONE')?.ruleCodes).toEqual(['export-removed']);
    expect(change(consts, 'FRESH')?.ruleCodes).toEqual(['export-added']);

    const params = await assembleSurfaceDiff(
      [ts('p.ts', 'export function f(a: number, b?: string, c: boolean): void {}\n')],
      [ts('p.ts', 'export function f(a: number, b: string): void {}\n')],
      noRename,
    );
    // Codes follow parameter order: `b` became required (position 2), then `c` was removed (position 3).
    expect(change(params, 'f')?.ruleCodes).toEqual(['param-became-required', 'param-removed']);
    const added = await assembleSurfaceDiff([ts('q.ts', 'export function g(a: number): void {}\n')], [ts('q.ts', 'export function g(a: number, b: string): void {}\n')], noRename);
    expect(added.findings.map((f) => f.code)).toEqual(['param-required-added']);
  });

  it('a change that is both breaking and unprovable emits an error and a warning finding', async () => {
    const r = await assembleSurfaceDiff(
      [ts('m.ts', 'export function m(a: string, b: number): void {}\n')],
      [ts('m.ts', 'export function m(a): void {}\n')],
      noRename,
    );
    expect(r.findings.map((f) => [f.code, f.severity])).toEqual([['signature-unprovable', 'warning'], ['param-removed', 'error']]);
    expect(r.suggestedBump).toBe('major');
  });

  it('does not claim sibling repositories are checked', async () => {
    const r = await assembleSurfaceDiff([ts('a.ts', 'export function gone(): void {}\n')], [ts('a.ts', '\n')], noRename);
    const detail = r.extraCrossings.map((c) => c.detail).join(' ');
    expect(detail).not.toMatch(/sibling repos are also checked/i);
    expect(detail).toMatch(/in-repo only\. Pass federation to also check indexed sibling repos/);
  });
});


describe('consumer-weighted breaking verdicts (add-public-surface-acceptance-baseline)', () => {
  const stubStore = (callers: Record<string, string[]>) => ({
    getCallers: (id: string) => (callers[id] ?? []).map((callerId) => ({ callerId })),
  });

  it('a consumed break names its consumers', async () => {
    const r = await assembleSurfaceDiff(
      [ts('a.ts', 'export function gone(): void {}\n')],
      [ts('a.ts', '\n')],
      noRename,
      stubStore({ 'a.ts::gone': ['x.ts::one', 'y.ts::two', 'z.ts::three'] }),
    );
    expect(r.breaking).toHaveLength(1);
    expect(r.breaking[0].breakingClass).toBe('breaking-consumed');
    expect(r.breaking[0].consumerCount).toBe(3);
    expect(r.breaking[0].consumers.map((c) => c.name)).toEqual(['one', 'two', 'three']);
    expect(r.summary).toMatchObject({ breaking: 1, breakingConsumed: 1, breakingUnconsumedInIndex: 0 });
    expect(r.breaking[0].class).toBe('breaking'); // the class and bump are unchanged by the split
    expect(r.suggestedBump).toBe('major');
  });

  it('zero indexed consumers is not "safe"', async () => {
    const r = await assembleSurfaceDiff([ts('a.ts', 'export function gone(): void {}\n')], [ts('a.ts', '\n')], noRename, stubStore({}));
    expect(r.breaking[0]).toMatchObject({ breakingClass: 'breaking-unconsumed-in-index', consumerCount: 0, consumers: [] });
    expect(r.summary).toMatchObject({ breakingConsumed: 0, breakingUnconsumedInIndex: 1 });
    expect(r.extraCrossings).toHaveLength(1);
    expect(r.extraCrossings[0].detail).toMatch(/zero listed consumers does not mean no consumer exists/);
  });

  it('counts consumers beyond the listing cap', async () => {
    const many = Array.from({ length: 30 }, (_, i) => `c${String(i).padStart(2, '0')}.ts::f`);
    const r = await assembleSurfaceDiff([ts('a.ts', 'export function gone(): void {}\n')], [ts('a.ts', '\n')], noRename, stubStore({ 'a.ts::gone': many }));
    expect(r.breaking[0].consumers).toHaveLength(25);
    expect(r.breaking[0].consumersTruncated).toBe(5);
    expect(r.breaking[0].consumerCount).toBe(30);
  });
});

describe('certify_public_surface diff mode: federation census and accepted baseline (handler)', () => {
  let dir: string;
  const A_BASE = 'export function parseLegacy(s: string): string { return s; }\nexport function keep(): void {}\nexport function other(): void {}\n';
  const A_HEAD = 'export function keep(): void {}\n';

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'openlore-certaccept-'));
    execFileGitSync('git', ['init', '-q', '-b', 'main', dir]);
    execFileGitSync('git', ['-C', dir, 'config', 'user.email', 't@example.com']);
    execFileGitSync('git', ['-C', dir, 'config', 'user.name', 't']);
    execFileGitSync('git', ['-C', dir, 'config', 'commit.gpgsign', 'false']);
    await writeFile(join(dir, 'a.ts'), A_BASE);
    execFileGitSync('git', ['-C', dir, 'add', 'a.ts']);
    execFileGitSync('git', ['-C', dir, 'commit', '-q', '-m', 'base']);
    await writeFile(join(dir, 'a.ts'), A_HEAD);
    await mkdir(join(dir, OPENLORE_DIR), { recursive: true });
    vi.mocked(getChangedFiles).mockResolvedValue({ files: [{ path: 'a.ts', status: 'modified' }], resolvedBase: 'main' } as never);
  });
  afterEach(async () => {
    vi.mocked(getChangedFiles).mockReset();
    vi.mocked(getChangedFiles).mockResolvedValue({ files: [], resolvedBase: 'main' } as never);
    await rm(dir, { recursive: true, force: true });
  });

  type Diff = {
    summary: Record<string, number>;
    breaking: Array<{
      name: string;
      breakingClass: string;
      consumerCount?: number;
      consumers?: Array<{ id: string; via: string }>;
      crossRepoConsumers?: Array<{ repo: string; name: string }>;
      crossRepoConsumersTruncated?: number;
    }>;
    findings: Array<{ code: string; subject: string }>;
    consumerCensus: { scope: string; reposConsulted?: string[] };
    baseline?: { error?: string; accepted: Array<{ subject: string; justification: string }>; stale: Array<{ subject: string; supersededBy?: string; reason: string }>; unmatched: unknown[] };
    confidenceBoundary: { knownUnknowable?: Array<{ detail: string }> };
  };
  const run = async (extra: Record<string, unknown> = {}): Promise<Diff> =>
    (await computeCertifyPublicSurface({ directory: dir, baseRef: 'main', ...extra })) as Diff;
  const legacyFinding = (r: Diff) => r.findings.filter((f) => f.subject === 'a.ts::parseLegacy') as never;
  const decisionStore = async (decisions: Array<{ id: string; status?: string; supersedes?: string }>): Promise<void> => {
    const d = join(dir, OPENLORE_DIR, OPENLORE_DECISIONS_SUBDIR);
    await mkdir(d, { recursive: true });
    const full = decisions.map((x) => ({
      status: 'approved', title: `decision ${x.id}`, rationale: 'r', consequences: 'c', proposedRequirement: null,
      affectedDomains: [], affectedFiles: [], syncedToSpecs: [], sessionId: 's', recordedAt: '2026-06-01T00:00:00Z',
      contentOrigin: 'agent-recorded', confidence: 'high', ...x,
    }));
    await writeFile(join(d, DECISIONS_PENDING_FILE), JSON.stringify({ version: '1', sessionId: 's', updatedAt: '2026-06-01T00:00:00Z', decisions: full }, null, 2));
  };

  it('without a baseline or federation: in-repo census, every break is a finding, no baseline block', async () => {
    const r = await run();
    expect(r.consumerCensus).toMatchObject({ scope: 'in-repo', importEvidence: 'unavailable' });
    expect((r.consumerCensus as { inRepoCaveat?: string }).inRepoCaveat).toMatch(/resolved calls only/);
    expect(r.baseline).toBeUndefined();
    expect(r.findings.map((f) => f.subject).sort()).toEqual(['a.ts::other', 'a.ts::parseLegacy']);
    expect(r.summary).toMatchObject({ breaking: 2, breakingConsumed: 0, breakingUnconsumedInIndex: 2, accepted: 0 });
    expect(r.confidenceBoundary.knownUnknowable?.map((k) => k.detail).join(' ')).toMatch(/Pass federation/);
  });

  it('federation widens the census honestly', async () => {
    vi.mocked(findCrossRepoConsumersBatch).mockImplementationOnce(async (_scope, symbols) => ({
      bySymbol: new Map(symbols.map((s) => [s, s === 'parseLegacy'
        ? [{ repo: 'sibling', repoPath: '/sibling', caller: { id: 'app.ts::main', name: 'main', file: 'app.ts' }, symbol: s }]
        : []])),
      truncated: 0,
      truncatedBySymbol: new Map(),
      coverage: { reposConsulted: [{ name: 'sibling' }], reposSkipped: [], caveats: [] },
    }) as never);
    const r = await run({ federation: true });
    const legacy = r.breaking.find((b) => b.name === 'parseLegacy')!;
    expect(legacy.breakingClass).toBe('breaking-consumed');
    expect(legacy.crossRepoConsumers).toEqual([{ repo: 'sibling', name: 'main', file: 'app.ts' }]);
    expect(r.breaking.find((b) => b.name === 'other')!.breakingClass).toBe('breaking-unconsumed-in-index');
    expect(r.consumerCensus).toMatchObject({ scope: 'federation', reposConsulted: ['sibling'] });
    expect(r.confidenceBoundary.knownUnknowable?.map((k) => k.detail).join(' ')).toMatch(/Federated sibling repos were checked by symbol name/);

    const without = await run();
    expect(without.breaking.find((b) => b.name === 'parseLegacy')!.breakingClass).toBe('breaking-unconsumed-in-index');
  });

  it('an accepted break is listed as accepted, leaves findings, and a new break still reports', async () => {
    await writeAcceptedBreakages(dir, legacyFinding(await run()), 'legacy parser retired in v3');
    const r = await run();
    expect(r.findings.map((f) => f.subject)).toEqual(['a.ts::other']);
    expect(r.baseline?.accepted).toEqual([{ code: 'export-removed', subject: 'a.ts::parseLegacy', discriminator: 'was (s:string)=>string', justification: 'legacy parser retired in v3' }]);
    expect(r.summary).toMatchObject({ breaking: 2, accepted: 1 });
    // The verdict still describes the diff honestly: the accepted break is still breaking.
    expect(r.breaking.map((b) => b.name).sort()).toEqual(['other', 'parseLegacy']);
  });

  it('a superseded decision anchor expires the acceptance, citing the live superseder', async () => {
    await decisionStore([{ id: 'a1b2c3d4' }]);
    await writeAcceptedBreakages(dir, legacyFinding(await run()), 'retired', 'a1b2c3d4');
    expect((await run()).baseline?.accepted).toHaveLength(1);

    await decisionStore([{ id: 'a1b2c3d4' }, { id: 'b2c3d4e5', supersedes: 'a1b2c3d4' }]);
    const r = await run();
    expect(r.baseline?.accepted).toEqual([]);
    expect(r.baseline?.stale).toHaveLength(1);
    expect(r.baseline?.stale[0]).toMatchObject({ subject: 'a.ts::parseLegacy', supersededBy: 'b2c3d4e5' });
    expect(r.findings.map((f) => f.subject)).toContain('a.ts::parseLegacy');
  });

  it('an unrecorded decision anchor is not honored', async () => {
    await writeAcceptedBreakages(dir, legacyFinding(await run()), 'retired', 'deadbeef');
    const r = await run();
    expect(r.baseline?.stale[0].reason).toMatch(/No decision "deadbeef" is recorded/);
    expect(r.findings.map((f) => f.subject)).toContain('a.ts::parseLegacy');
  });

  it('a corrupt baseline honors nothing and says why', async () => {
    await writeFile(join(dir, PUBLIC_SURFACE_BASELINE_REL_PATH), '# OpenLore accepted public-surface breakages v1\n["accept","export-removed","a.ts::parseLegacy","",""]\n');
    const r = await run();
    expect(r.baseline?.error).toMatch(/no acceptance honored/);
    expect(r.findings.map((f) => f.subject).sort()).toEqual(['a.ts::other', 'a.ts::parseLegacy']);
  });

  it('lists entries that no longer match any finding', async () => {
    await writeAcceptedBreakages(dir, [{ code: 'param-removed', severity: 'error', source: 'public-surface', subject: 'a.ts::fixed', message: 'm' }], 'old');
    const r = await run();
    expect(r.baseline?.unmatched).toEqual([{ code: 'param-removed', subject: 'a.ts::fixed' }]);
  });

  it('the census reads the edge store the analysis provides', async () => {
    vi.mocked(readCachedContext).mockResolvedValueOnce({
      callGraph: { nodes: [] },
      edgeStore: { getCallers: (id: string) => (id === 'a.ts::parseLegacy' ? [{ callerId: 'b.ts::use' }] : []) },
    } as never);
    const r = await run();
    expect(r.breaking.find((b) => b.name === 'parseLegacy')!.breakingClass).toBe('breaking-consumed');
    expect(r.summary).toMatchObject({ breakingConsumed: 1, breakingUnconsumedInIndex: 1 });
  });

  const depGraph = async (
    edges: Array<{ source: string; target: string; importedNames: string[]; importedSourceNames?: string[] | null }>,
    nodes: Array<{ file: { path: string }; exports?: unknown[] }> = [],
  ): Promise<void> => {
    const real = await realpath(dir);
    await mkdir(join(dir, OPENLORE_DIR, 'analysis'), { recursive: true });
    await writeFile(join(dir, OPENLORE_DIR, 'analysis', 'dependency-graph.json'), JSON.stringify({
      nodes, edges: edges.map((e) => ({
        source: join(real, e.source), target: join(real, e.target), importedNames: e.importedNames,
        ...(e.importedSourceNames === null ? {} : { importedSourceNames: e.importedSourceNames ?? e.importedNames }),
      })),
    }));
  };

  it('an index built after the edit still finds the callers of a removed export, but only in files that import it', async () => {
    await depGraph([{ source: 'b.ts', target: 'a.ts', importedNames: ['parseLegacy'] }]);
    vi.mocked(readCachedContext).mockResolvedValueOnce({
      callGraph: { nodes: [] },
      edgeStore: {
        getCallers: () => [],
        getExternalConsumers: (name: string) => (name === 'parseLegacy' ? [{ callerId: 'b.ts::use' }, { callerId: 'z.ts::unrelated' }] : []),
      },
    } as never);
    const r = await run();
    const legacy = r.breaking.find((b) => b.name === 'parseLegacy')!;
    expect(legacy.breakingClass).toBe('breaking-consumed');
    expect(legacy.consumers).toEqual([{ id: 'b.ts::use', name: 'use', file: 'b.ts', via: 'unresolved-call' }]);
    expect(r.breaking.find((b) => b.name === 'other')!.breakingClass).toBe('breaking-unconsumed-in-index');
  });

  it('a removed const that another file imports is consumed', async () => {
    execFileGitSync('git', ['-C', dir, 'checkout', '-q', 'main']);
    await writeFile(join(dir, 'a.ts'), `${A_BASE}export const LIMIT = 10;\n`);
    execFileGitSync('git', ['-C', dir, 'commit', '-q', '-am', 'const']);
    await writeFile(join(dir, 'a.ts'), A_HEAD);
    await depGraph([{ source: 'c.ts', target: 'a.ts', importedNames: ['LIMIT'] }]);
    const r = await run();
    const limit = r.breaking.find((b) => b.name === 'LIMIT')!;
    expect(limit.breakingClass).toBe('breaking-consumed');
    expect(limit.consumers).toEqual([{ id: 'c.ts', name: 'c.ts', file: 'c.ts', via: 'import' }]);
  });

  it('federation with no sibling repo consulted does not claim siblings were checked', async () => {
    vi.mocked(findCrossRepoConsumersBatch).mockImplementationOnce(async (_scope, symbols) => ({
      bySymbol: new Map(symbols.map((sym) => [sym, []])),
      truncated: 0,
      truncatedBySymbol: new Map(),
      coverage: { reposConsulted: [], reposSkipped: [{ name: 'sibling', state: 'unindexed', reason: 'no index' }], caveats: [] },
    }) as never);
    const r = await run({ federation: true });
    const detail = r.confidenceBoundary.knownUnknowable?.map((k) => k.detail).join(' ') ?? '';
    expect(detail).toMatch(/no sibling repo was consulted/);
    expect(detail).not.toMatch(/were checked by symbol name/);
  });

  it('attributes capped cross-repo consumers to their own symbol', async () => {
    vi.mocked(findCrossRepoConsumersBatch).mockImplementationOnce(async (_scope, symbols) => ({
      bySymbol: new Map(symbols.map((sym) => [sym, [{ repo: 'sibling', repoPath: '/s', caller: { id: `x.ts::${sym}User`, name: `${sym}User`, file: 'x.ts' }, symbol: sym }]])),
      truncated: 40,
      truncatedBySymbol: new Map([['parseLegacy', 40]]),
      coverage: { reposConsulted: [{ name: 'sibling' }], reposSkipped: [], caveats: [] },
    }) as never);
    const r = await run({ federation: true });
    expect(r.breaking.find((b) => b.name === 'parseLegacy')).toMatchObject({ consumerCount: 41, crossRepoConsumersTruncated: 40 });
    expect(r.breaking.find((b) => b.name === 'other')!.consumerCount).toBe(1);
  });

  it('accepting one narrowing does not hide a later narrowing of the same symbol', async () => {
    execFileGitSync('git', ['-C', dir, 'checkout', '-q', 'main']);
    await writeFile(join(dir, 'a.ts'), 'export function foo(a: string | number, b: string | number): void {}\n');
    execFileGitSync('git', ['-C', dir, 'commit', '-q', '-am', 'foo']);
    await writeFile(join(dir, 'a.ts'), 'export function foo(a: string, b: string | number): void {}\n');
    const first = await run();
    expect(first.findings.map((f) => f.code)).toEqual(['param-type-narrowed']);
    await writeAcceptedBreakages(dir, first.findings as never, 'narrow a on purpose');
    expect((await run()).findings).toEqual([]);

    await writeFile(join(dir, 'a.ts'), 'export function foo(a: string, b: string): void {}\n');
    const second = await run();
    expect(second.findings.map((f) => f.code)).toEqual(['param-type-narrowed']);
    expect(second.baseline?.unmatched).toHaveLength(1);
  });

  it('reads imports by the name they bind FROM the module: aliases, namespaces, defaults, barrels, decoys', async () => {
    await depGraph([
      { source: 'alias.ts', target: 'a.ts', importedNames: ['p'], importedSourceNames: ['parseLegacy'] },
      { source: 'ns.ts', target: 'a.ts', importedNames: ['A'], importedSourceNames: null },
      { source: 'decoy.ts', target: 'a.ts', importedNames: ['other'], importedSourceNames: ['keep'] },
      { source: 'app.ts', target: 'index.ts', importedNames: ['parseLegacy'] },
    ], [
      // The analyzer records a re-export on the barrel's node, not as an edge.
      { file: { path: 'a.ts' } },
      { file: { path: 'index.ts' }, exports: [{ name: 'parseLegacy', isReExport: true, reExportSource: './a.js' }] },
    ]);
    const r = await run();
    const legacy = r.breaking.find((b) => b.name === 'parseLegacy')!;
    expect(legacy.consumers).toEqual([
      { id: 'alias.ts', name: 'alias.ts', file: 'alias.ts', via: 'import' },
      { id: 'app.ts', name: 'app.ts', file: 'app.ts', via: 'import' },
      { id: 'index.ts', name: 'index.ts', file: 'index.ts', via: 'import' },
      { id: 'ns.ts', name: 'ns.ts', file: 'ns.ts', via: 'module-import' },
    ]);
    // `import { keep as other }` does not bind `other`; only the namespace import may.
    expect(r.breaking.find((b) => b.name === 'other')!.consumers).toEqual([{ id: 'ns.ts', name: 'ns.ts', file: 'ns.ts', via: 'module-import' }]);
  });

  it('counts a Python import of the module itself as a module import', async () => {
    await mkdir(join(dir, 'pkg'), { recursive: true });
    await writeFile(join(dir, 'pkg', 'util.py'), 'def tokenize(s: str) -> str:\n    return s\n\ndef keep(s: str) -> str:\n    return s\n');
    execFileGitSync('git', ['-C', dir, 'add', 'pkg/util.py']);
    execFileGitSync('git', ['-C', dir, 'commit', '-q', '-m', 'py']);
    await writeFile(join(dir, 'pkg', 'util.py'), 'def keep(s: str) -> str:\n    return s\n');
    vi.mocked(getChangedFiles).mockResolvedValue({ files: [{ path: 'pkg/util.py', status: 'modified' }], resolvedBase: 'main' } as never);
    await depGraph([
      { source: 'main.py', target: 'pkg/util.py', importedNames: ['util'] },
      { source: 'm2.py', target: 'pkg/util.py', importedNames: ['tk'], importedSourceNames: ['tokenize'] },
      { source: 'other.py', target: 'pkg/util.py', importedNames: ['keep'] },
    ]);
    const r = await run();
    expect(r.breaking.find((b) => b.name === 'tokenize')!.consumers).toEqual([
      { id: 'm2.py', name: 'm2.py', file: 'm2.py', via: 'import' },
      { id: 'main.py', name: 'main.py', file: 'main.py', via: 'module-import' },
    ]);
  });

  it('reports the cross-repo consumers found but not listed, over every name', async () => {
    vi.mocked(findCrossRepoConsumersBatch).mockImplementationOnce(async (_scope, symbols) => ({
      bySymbol: new Map(symbols.map((sym) => [sym, Array.from({ length: sym === 'parseLegacy' ? 30 : 0 }, (_, i) => ({
        repo: 'sibling', repoPath: '/s', caller: { id: `x${i}.ts::f`, name: 'f', file: `x${i}.ts` }, symbol: sym,
      }))])),
      truncated: 10,
      truncatedBySymbol: new Map([['parseLegacy', 10]]),
      coverage: { reposConsulted: [{ name: 'sibling' }], reposSkipped: [], caveats: [] },
    }) as never);
    const r = await run({ federation: true });
    expect((r.consumerCensus as { truncated?: number }).truncated).toBe(15);
    expect(r.breaking.find((b) => b.name === 'parseLegacy')).toMatchObject({ consumerCount: 40, crossRepoConsumersTruncated: 15 });
  });

  it('still reads the import census when the checkout moved after the index was built', async () => {
    const elsewhere = '/somewhere/else/repo';
    await mkdir(join(dir, OPENLORE_DIR, 'analysis'), { recursive: true });
    await writeFile(join(dir, OPENLORE_DIR, 'analysis', 'dependency-graph.json'), JSON.stringify({
      nodes: [{ id: `${elsewhere}/a.ts`, file: { path: 'a.ts', absolutePath: `${elsewhere}/a.ts` } }],
      edges: [{ source: `${elsewhere}/use.ts`, target: `${elsewhere}/a.ts`, importedNames: ['parseLegacy'], importedSourceNames: ['parseLegacy'] }],
    }));
    const r = await run();
    expect(r.breaking.find((b) => b.name === 'parseLegacy')!.consumers).toEqual([{ id: 'use.ts', name: 'use.ts', file: 'use.ts', via: 'import' }]);
  });

  it('counts `from . import mod` as a whole-module import of the submodule', async () => {
    await mkdir(join(dir, 'pkg'), { recursive: true });
    await writeFile(join(dir, 'pkg', 'types.py'), 'class BoolParamType:\n    pass\n\ndef keep() -> None:\n    pass\n');
    execFileGitSync('git', ['-C', dir, 'add', 'pkg/types.py']);
    execFileGitSync('git', ['-C', dir, 'commit', '-q', '-m', 'py']);
    await writeFile(join(dir, 'pkg', 'types.py'), 'def keep() -> None:\n    pass\n');
    vi.mocked(getChangedFiles).mockResolvedValue({ files: [{ path: 'pkg/types.py', status: 'modified' }], resolvedBase: 'main' } as never);
    await depGraph([{ source: 'pkg/core.py', target: 'pkg/__init__.py', importedNames: ['types'] }], [
      { file: { path: 'pkg/__init__.py' } }, { file: { path: 'pkg/types.py' } }, { file: { path: 'pkg/core.py' } },
    ]);
    const r = await run();
    expect(r.breaking.find((b) => b.name === 'BoolParamType')!.consumers).toEqual([{ id: 'pkg/core.py', name: 'pkg/core.py', file: 'pkg/core.py', via: 'module-import' }]);
    expect(r.consumerCensus).toMatchObject({ importEvidence: 'dependency-graph' });
  });

  it('follows an `export *` barrel', async () => {
    await depGraph([{ source: 'app.ts', target: 'lib/index.ts', importedNames: ['other'] }], [
      { file: { path: 'a.ts' } },
      { file: { path: 'lib/index.ts' }, exports: [{ name: '*', isReExport: true, reExportSource: '../a' }] },
    ]);
    const r = await run();
    // `export *` binds nothing itself: only the file importing through it is a consumer.
    expect(r.breaking.find((b) => b.name === 'other')!.consumers?.map((c) => [c.id, c.via])).toEqual([['app.ts', 'import']]);
  });

  it('counts consumers keyed by the old path when the defining file was renamed', async () => {
    execFileGitSync('git', ['-C', dir, 'mv', 'a.ts', 'b.ts']);
    await writeFile(join(dir, 'b.ts'), A_HEAD);
    vi.mocked(getChangedFiles).mockResolvedValue({ files: [{ path: 'b.ts', oldPath: 'a.ts', status: 'renamed' }], resolvedBase: 'main' } as never);
    await depGraph([{ source: 'use.ts', target: 'a.ts', importedNames: ['other'] }]);
    vi.mocked(readCachedContext).mockResolvedValueOnce({
      callGraph: { nodes: [] },
      edgeStore: { getCallers: (id: string) => (id === 'a.ts::parseLegacy' ? [{ callerId: 'x.ts::call' }] : []) },
    } as never);
    const r = await run();
    expect(r.breaking.find((b) => b.name === 'parseLegacy')!.consumers?.map((c) => c.id)).toEqual(['x.ts::call']);
    expect(r.breaking.find((b) => b.name === 'other')!.consumers?.map((c) => c.id)).toEqual(['use.ts']);
  });
});

describe('break discriminators (add-public-surface-acceptance-baseline)', () => {
  const sig = (before: string, after: string, file = 'a.js') =>
    breakDiscriminator({ changeKind: 'signature', class: 'breaking', name: 'f', file, kind: 'function', before, after, reasons: [], ruleCodes: [] });

  it('distinguishes two changes in text the parser did not read', () => {
    // Text past the parameter list is not in the canonical form, so two DIFFERENT curried breaks
    // produced one discriminator — and accepting one silenced the other.
    const a = sig('const f = (a: number) => (b: number) => (c: number)', 'const f = (a: number) => (b: number)', 'a.ts');
    const b = sig('const f = (a: number) => (b: number) => (c: number)', 'const f = (a: number) => (b: string) => (c: number)', 'a.ts');
    expect(a).not.toBe(b);
  });

  it('keeps parameter names, so different untyped breaks differ', () => {
    expect(sig('function f(a, b)', 'function f(a)')).not.toBe(sig('function f(a, b)', 'function f(b)'));
    expect(sig('def f(a, *args)', 'def f(a)', 'a.py')).not.toBe(sig('def f(a, b)', 'def f(a)', 'a.py'));
  });

  it('ignores formatting and comments', () => {
    const plain = sig('function f(a: string | number, b?: number): number', 'function f(a: string, b?: number): number', 'a.ts');
    expect(sig('function f(a: string | number, b?: number): number', 'function f(\n  a: string /* opt */,\n  b?: number,\n): number', 'a.ts')).toBe(plain);
  });

  it('pins a name-level removal to its base declaration, so a different declaration removed later differs', async () => {
    const r1 = await assembleSurfaceDiff([ts('a.ts', 'export const LIMIT = 10;\n')], [ts('a.ts', '\n')], noRename);
    const r2 = await assembleSurfaceDiff([ts('a.ts', 'export const LIMIT: number = computeLimit();\n')], [ts('a.ts', '\n')], noRename);
    // The initializer is a value, not the contract, and stays out of the committed baseline.
    expect(r1.findings[0].discriminator).toBe('was export const LIMIT');
    expect(r2.findings[0].discriminator).not.toBe(r1.findings[0].discriminator);
  });
});

describe('name-only call sites past the cap (round 3 review)', () => {
  const base = (file: string, name: string, consumers: string[]) => ([{
    name, file, changeKind: 'signature' as const, class: 'breaking' as const,
    consumers: consumers.map((f) => ({ id: `${f}::use`, name: 'use', file: f, via: 'call' as const })),
  }] as never);

  it('drops a censused or declaring file BEFORE the cap, so a refusing site is still weighed', async () => {
    const { nameOnlyCallSites } = await import('./public-surface.js');
    // 25 sites in the file the census already lists, then the one site that matters. Counting the
    // censused ones against the cap threw the last one away and nothing disclosed it.
    const rows = [
      ...Array.from({ length: 25 }, () => ({ callerId: 'b.ts::use' })),
      { callerId: 'a.ts::self' },
      { callerId: 'zzz.ts::dyn', line: 7, argCount: 1 },
    ];
    const map = nameOnlyCallSites(base('a.ts', 'greet', ['b.ts']), '', { getCallers: () => [], getExternalConsumers: () => rows });
    expect(map.get('a.ts::greet')).toEqual({ sites: [{ file: 'zzz.ts', line: 7, argCount: 1 }], truncated: 0 });
  });

  it('counts what it could not keep, so a verdict never reads as if it weighed them all', async () => {
    const { nameOnlyCallSites } = await import('./public-surface.js');
    const rows = Array.from({ length: 30 }, (_, i) => ({ callerId: `f${i}.ts::use`, argCount: 1 }));
    const got = nameOnlyCallSites(base('a.ts', 'greet', []), '', { getCallers: () => [], getExternalConsumers: () => rows }).get('a.ts::greet')!;
    expect([got.sites.length, got.truncated]).toEqual([25, 5]);
  });
});

describe('a definition that moves behind a re-export (e2e loop 12b finding 2)', () => {
  it('calls a move non-breaking when the same module path still exports the name', async () => {
    // The symbol left `a.ts` for `b.ts` and `a.ts` re-exports it, so every consumer import still
    // resolves to the same name with the same signature. Reading the move as a rename certified
    // it `breaking` with a `major` bump — a false PROVEN verdict about a change that broke nobody.
    const base = [ts('a.ts', 'export function repoPath(x: string): string { return x + "/r"; }\n')];
    const head = [
      ts('a.ts', "import { repoPath } from './b.js';\nexport { repoPath };\n"),
      ts('b.ts', 'export function repoPath(x: string): string { return x + "/r"; }\n'),
    ];
    const r = await assembleSurfaceDiff(base, head, noRename);
    expect(r.overall).toBe('non-breaking');
    expect(r.summary.breaking).toBe(0);
    expect(JSON.stringify(r.changes)).toMatch(/still exported from the same module path/);
  });

  it('follows `export *` where its target is in the analyzed set, and withholds where it is not', async () => {
    const F = 'export function repoPath(x: string): string { return x + "/r"; }\n';
    const base = [ts('a.ts', F)];
    // The star's target is here, so the question IS answerable by looking: answer it.
    const seen = await assembleSurfaceDiff(base, [ts('a.ts', "export * from './b.js';\n"), ts('b.ts', F)], noRename);
    expect([seen.overall, seen.suggestedBump]).toEqual(['non-breaking', 'patch']);
    // The target is outside the set, so neither presence nor absence is proven: withheld.
    const unseen = await assembleSurfaceDiff(base, [ts('a.ts', "export * from 'some-package';\n")], noRename);
    expect(unseen.overall).toBe('potentially-breaking');
    expect(unseen.suggestedBump).toBeNull();
    expect(unseen.summary.breaking).toBe(0);
    // A star whose target IS in the set and does not hold the name is the removal it is.
    const gone = await assembleSurfaceDiff(base, [ts('a.ts', "export * from './b.js';\n"), ts('b.ts', 'export function other(): void {}\n')], noRename);
    expect(gone.summary.breaking).toBe(1);
  });

  it('credits a re-export only for the module it names', async () => {
    // Crediting the NAME alone read `export { x } from './b.js'` as served because an unrelated
    // file happened to declare an `x` — a false `non-breaking` on a real removal.
    const F = 'export function x(p: number): number { return p; }\n';
    const r = await assembleSurfaceDiff(
      [ts('a.ts', F)],
      [ts('a.ts', "export { x } from './b.js';\n"), ts('b.ts', 'export function other(): void {}\n'), ts('z.ts', F)],
      noRename,
    );
    expect(r.summary.breaking).toBe(1);
  });

  it('follows a chain of barrels, and withholds on a cycle', async () => {
    const F = 'export function x(p: number): number { return p; }\n';
    const chain = await assembleSurfaceDiff(
      [ts('a.ts', F)],
      [ts('a.ts', "export { x } from './b.js';\n"), ts('b.ts', "export { x } from './c.js';\n"), ts('c.ts', F)],
      noRename,
    );
    expect([chain.overall, chain.suggestedBump]).toEqual(['non-breaking', 'patch']);
    const cycle = await assembleSurfaceDiff(
      [ts('a.ts', F)],
      [ts('a.ts', "export { x } from './b.js';\n"), ts('b.ts', "export { x } from './a.js';\n")],
      noRename,
    );
    expect(cycle.overall).toBe('potentially-breaking');
  });

  it('still calls a real removal breaking', async () => {
    const base = [ts('a.ts', 'export function repoPath(x: string): string { return x + "/r"; }\n')];
    const head = [ts('a.ts', 'export function other(x: string): string { return x; }\n')];
    const r = await assembleSurfaceDiff(base, head, noRename);
    expect(r.summary.breaking).toBe(1);
    expect(r.suggestedBump).toBe('major');
  });
});

describe('a re-export is not proof that nothing changed (adversarial round 13)', () => {
  const F = 'export function x(p: number): number { return p * 2; }\n';

  it('classifies the contract of the definition the re-export now names', async () => {
    // The move guard asked only "does this path still export the name?" and then skipped the
    // symbol. A definition that moved AND lost a required parameter was dropped from the diff
    // entirely, and its new definition reported as a plain addition: `non-breaking`, bump
    // `minor`, no disclosure. `origin/main` called the same change breaking.
    const r = await assembleSurfaceDiff(
      [ts('a.ts', F)],
      [ts('a.ts', "export { x } from './b.js';\n"), ts('b.ts', 'export function x(): number { return 2; }\n')],
      noRename,
    );
    expect(r.overall).toBe('breaking');
    expect(r.suggestedBump).toBe('major');
    expect(JSON.stringify(r.changes)).toMatch(/param-removed/);
    // and the moved definition is not ALSO reported as a new export
    expect(r.changes.filter((c) => c.name === 'x')).toHaveLength(1);
  });

  it('does not credit a re-export whose target does not hold the name', async () => {
    const r = await assembleSurfaceDiff(
      [ts('a.ts', F)],
      [ts('a.ts', "export { x } from './b.js';\n"), ts('b.ts', 'export function other(): number { return 1; }\n')],
      noRename,
    );
    expect(r.summary.breaking).toBe(1);
  });

  it('does not credit a re-export of a module that does not exist', async () => {
    const base = [ts('a.ts', F)];
    const head = [ts('a.ts', "export { x } from './nope.js';\n")];
    // Told what the repository holds, the reader can PROVE the module is not there.
    const r = await assembleSurfaceDiff(base, head, noRename, undefined, 0, undefined, '', [], () => true);
    expect(r.summary.breaking).toBe(1);
    expect(r.suggestedBump).toBe('major');
    // Not told, it can only say it did not read the module — withheld, never green (round 15:
    // calling an unread file "absent" reported a definition moved into an untouched module as
    // removed).
    const blind = await assembleSurfaceDiff(base, head, noRename);
    expect(blind.summary.breaking).toBe(0);
    expect(blind.summary.potentiallyBreaking).toBe(1);
    expect(blind.suggestedBump).toBeNull();
  });

  it('withholds for a re-export from a package it does not read', async () => {
    const r = await assembleSurfaceDiff([ts('a.ts', F)], [ts('a.ts', "export { x } from 'lodash';\n")], noRename);
    expect(r.overall).toBe('potentially-breaking');
    expect(r.suggestedBump).toBeNull();
  });

  it('reads an alias that keeps the public name as a move, not a rename', async () => {
    // `export { nx as x } from './b.js'` still serves `x`; the definition behind it is called
    // something else, which no consumer wrote. Gating on the definition's name called it breaking.
    const r = await assembleSurfaceDiff(
      [ts('a.ts', F)],
      [ts('a.ts', "export { nx as x } from './b.js';\n"), ts('b.ts', 'export function nx(p: number): number { return p * 2; }\n')],
      noRename,
    );
    expect(r.overall).toBe('non-breaking');
    expect(r.summary.breaking).toBe(0);
  });

  it('does not read a re-export written inside a string literal', async () => {
    // Every other reader in this file blanks literals first; the re-export loop did not, so a
    // scaffolding template silenced a real removal.
    const r = await assembleSurfaceDiff(
      [ts('a.ts', F)],
      [ts('a.ts', 'export const tpl = "export { x } from \'./b.js\';";\n')],
      noRename,
    );
    expect(r.summary.breaking).toBe(1);
  });

  it('still reports a name the file now declares as something else', async () => {
    const r = await assembleSurfaceDiff([ts('a.ts', F)], [ts('a.ts', 'const x = 1;\nexport { x };\n')], noRename);
    expect(r.summary.breaking).toBe(1);
  });

  it('reads a pass-through export of an imported binding as a move', async () => {
    const r = await assembleSurfaceDiff(
      [ts('a.ts', F)],
      [ts('a.ts', "import { x } from './b.js';\nexport { x };\n"), ts('b.ts', F)],
      noRename,
    );
    expect(r.overall).toBe('non-breaking');
    expect(r.suggestedBump).toBe('patch');
  });

  it('covers a non-function symbol moved behind a barrel, once', async () => {
    // The name-level pass reads `exportedNames`, which drops re-exports on purpose, so a moved
    // class, const or type read `breaking` with a `major` bump while every import still resolved.
    for (const [before, after] of [
      ['export const LIMIT = 10;\n', "export { LIMIT } from './b.js';\n"],
      ['export type Opts = { a: string };\n', "export type { Opts } from './b.js';\n"],
    ] as Array<[string, string]>) {
      const r = await assembleSurfaceDiff([ts('a.ts', before)], [ts('a.ts', after), ts('b.ts', before)], noRename);
      expect(r.summary.breaking).toBe(0);
      expect(r.suggestedBump).toBe('patch'); // not `minor`: nothing was added
    }
  });
});

describe('the move rule under verification (adversarial round 14)', () => {
  const F = 'export function x(a: number): void {}\n';

  it('does not call a changed non-function declaration safe because the name is served', async () => {
    // The name-level pass asserted `non-breaking` with a green bump in the same sentence that
    // admitted it had not compared the declaration, so `type T = (a: number) => void` becoming
    // `type T = string` behind a barrel read as safe. It compares the declaration TEXT now.
    const changed = await assembleSurfaceDiff(
      [ts('a.ts', 'export type T = (a: number) => void;\n')],
      [ts('a.ts', "export type { T } from './b.js';\n"), ts('b.ts', 'export type T = string;\n')],
      noRename,
    );
    expect(changed.overall).toBe('potentially-breaking');
    expect(changed.suggestedBump).toBeNull();
    const same = await assembleSurfaceDiff(
      [ts('a.ts', 'export type T = (a: number) => void;\n')],
      [ts('a.ts', "export type { T } from './b.js';\n"), ts('b.ts', 'export type T = (a: number) => void;\n')],
      noRename,
    );
    expect([same.overall, same.suggestedBump]).toEqual(['non-breaking', 'patch']);
  });

  it('keeps a line continuation\'s newline, so statements below it are still read', async () => {
    // `blankLiterals` emitted two spaces for a `\`-newline, dropping a line from the blanked copy.
    // The re-export reader compares the raw and blanked parses by LINE, so every re-export under
    // such a string vanished and a plain move was certified breaking.
    const r = await assembleSurfaceDiff(
      [ts('a.ts', F)],
      [ts('a.ts', "export const banner = 'one\\\ntwo';\nexport { x } from './b.js';\n"), ts('b.ts', F)],
      noRename,
    );
    // Pinned whole: `breaking === 0` alone would pass on a withheld verdict too. `minor` is the
    // new `banner` export this fixture also adds.
    expect([r.overall, r.suggestedBump]).toEqual(['non-breaking', 'minor']);
    expect(change(r, 'x')?.reasons.join(' ')).toMatch(/definition moved to b\.ts/);
  });

  it('reads only a top-level declaration as the one that governs a name', async () => {
    // A loop variable called `helper` inside another function was read as the file's declaration
    // of `helper`, so a legitimate pass-through export was certified breaking.
    const r = await assembleSurfaceDiff(
      [ts('a.ts', 'export function helper(a: number): void {}\n')],
      [
        ts('a.ts', "import { helper } from './b.js';\nexport { helper };\nexport function run(): void { for (const helper of []) { void helper; } }\n"),
        ts('b.ts', 'export function helper(a: number): void {}\n'),
      ],
      noRename,
    );
    // `minor` is the new `run` export this fixture also adds.
    expect([r.overall, r.suggestedBump]).toEqual(['non-breaking', 'minor']);
  });

  it('names the cause when it cannot read where the name is served from', async () => {
    // One sentence blamed "a package this reader does not read" for a relative specifier, for an
    // `export *`, and for an ambiguity alike — three different facts, two of them untrue.
    const ambiguous = await assembleSurfaceDiff(
      [ts('a.ts', F)],
      [ts('a.ts', "export { x } from './b.js';\n"), ts('b.ts', F), ts('c.ts', F)],
      noRename,
    );
    expect(JSON.stringify(ambiguous.changes)).toMatch(/ambiguous/);
    const pkg = await assembleSurfaceDiff(
      [ts('a.ts', F)],
      [ts('a.ts', "export { x } from 'some-package';\n"), ts('c.ts', 'export function x(): void {}\n')],
      noRename,
    );
    expect(pkg.overall).toBe('potentially-breaking'); // not classified against c.ts's unrelated `x`
    expect(JSON.stringify(pkg.changes)).toMatch(/package some-package/);
  });

  it('still reports a genuinely new export of a name that moved at another path', async () => {
    // Suppressing the move's duplicate "added" entry by bare NAME hid a real new export of the
    // same name elsewhere.
    const r = await assembleSurfaceDiff(
      [ts('a.ts', 'export const W = 1;\n')],
      [ts('a.ts', "export { W } from './b.js';\n"), ts('b.ts', 'export const W = 1;\n'), ts('d.ts', 'export const W = 42;\n')],
      noRename,
    );
    expect(r.changes.map((c) => `${c.file}::${c.name}`).sort()).toEqual(['a.ts::W', 'd.ts::W']);
    expect(r.suggestedBump).toBe('minor');
  });
});

// Adversarial round 15. Every case below was WRONG before the fixes in this block landed: four of
// them returned a green verdict (or a false `breaking`) on a change the compiler rejects, and the
// fifth blamed the wrong cause for a withhold.
describe('the move rule under verification (adversarial round 15)', () => {
  it('withholds on a moved MULTI-LINE declaration instead of calling one line "the same declaration"', async () => {
    const base = [
      ts('a.ts', 'export interface Conf {\n  a: number;\n  b: string;\n}\n'),
      ts('index.ts', "export { Conf } from './a.js';\n"),
    ];
    const head = [
      ts('a.ts', "export { Conf } from './b.js';\n"),
      ts('b.ts', 'export interface Conf {\n  a: number;\n  b: number;\n}\n'),
      ts('index.ts', "export { Conf } from './a.js';\n"),
    ];
    const c = change(await assembleSurfaceDiff(base, head, noRename), 'Conf');
    expect(c?.class).toBe('potentially-breaking');
    expect(c?.reasons.join(' ')).toMatch(/spans more than the line this pass compares/);
    expect(c?.reasons.join(' ')).not.toMatch(/with the same declaration/);
  });

  it('reads EVERY `export *` in a barrel, not only the last one', async () => {
    const base = [ts('a.ts', 'export function x(a: number): string { return String(a); }\n')];
    // The serving star is the FIRST clause: with both stars stored under one `'*'` key the second
    // overwrote it, and the name read as gone from the surface — a false `breaking`.
    const head = [
      ts('a.ts', "export * from './p.js';\nexport * from './q.js';\n"),
      ts('p.ts', 'export function x(a: number): string { return String(a); }\n'),
      ts('q.ts', 'export function other(): void {}\n'),
    ];
    const c = change(await assembleSurfaceDiff(base, head, noRename), 'x');
    expect(c?.class).toBe('non-breaking');
    expect(c?.reasons.join(' ')).toMatch(/definition moved to p\.ts/);
  });

  it('a nested binding at column zero is not a top-level declaration', async () => {
    const base = [ts('a.ts', 'export function x(a: number): string { return String(a); }\n')];
    const head = [
      // `const x` at COLUMN ZERO, inside a block: legal shadowing, and not the file's declaration
      // of `x`. Anchoring the declares-itself test to column zero read it as one.
      ts('a.ts', "import { x } from './b.js';\nexport { x };\nexport function run(): void {\nif (globalThis) {\nconst x = 1;\nvoid x;\n}\n}\n"),
      ts('b.ts', 'export function x(a: number): string { return String(a); }\n'),
    ];
    const c = change(await assembleSurfaceDiff(base, head, noRename), 'x');
    expect(c?.class).toBe('non-breaking');
    expect(c?.reasons.join(' ')).toMatch(/definition moved to b\.ts/);
  });

  it('names a cycle as a cycle, not as a file outside the analyzed set', async () => {
    const base = [ts('a.ts', 'export function x(a: number): string { return String(a); }\n')];
    const head = [
      ts('a.ts', "export * from './b.js';\n"),
      ts('b.ts', "export * from './a.js';\n"),
    ];
    const c = change(await assembleSurfaceDiff(base, head, noRename), 'x');
    expect(c?.class).toBe('potentially-breaking');
    expect(c?.reasons.join(' ')).toMatch(/returns to a file it has already passed through/);
  });

  it('reads a re-export target that is NOT in the compared set, and still classifies it', async () => {
    // The de-duplication every repository does: two copies of a definition collapse into the one
    // that was already there. Only the copy that became a re-export CHANGED, so the module holding
    // the survivor is not in the diff at all — and "this reader did not read it" was reported as
    // "the name left the surface".
    const base = [ts('a.ts', 'export function x(a: number): string { return String(a); }\n')];
    const head = [ts('a.ts', "export { x } from './b.js';\n")];
    const sameContract = [ts('b.ts', 'export function x(a: number): string { return String(a); }\n')];
    const wider = [ts('b.ts', 'export function x(a: number, b: string): string { return a + b; }\n')];

    const green = change(await assembleSurfaceDiff(base, head, noRename, undefined, 0, undefined, '', sameContract), 'x');
    expect(green?.class).toBe('non-breaking');
    expect(green?.reasons.join(' ')).toMatch(/definition moved to b\.ts/);

    // Reading the target is not a licence to bless it: the same shape with a required parameter
    // added is still breaking.
    const broken = change(await assembleSurfaceDiff(base, head, noRename, undefined, 0, undefined, '', wider), 'x');
    expect(broken?.class).toBe('breaking');
    expect(broken?.reasons.join(' ')).toMatch(/required parameter \d+ \("b"\) was added/);

    // With no context file to read, the verdict is withheld — never green, never `breaking`.
    const blind = change(await assembleSurfaceDiff(base, head, noRename), 'x');
    expect(blind?.class).toBe('potentially-breaking');
  });

  it('a context file read for lookup is not itself reported as a change', async () => {
    const base = [ts('a.ts', 'export function x(a: number): string { return String(a); }\n')];
    const head = [ts('a.ts', "export { x } from './b.js';\n")];
    const context = [ts('b.ts', 'export function x(a: number): string { return String(a); }\nexport function helper(): void {}\n')];
    const r = await assembleSurfaceDiff(base, head, noRename, undefined, 0, undefined, '', context);
    expect(r.changes.map((c) => c.name)).toEqual(['x']);
    expect(change(r, 'helper')).toBeUndefined();
  });

  it('states that a type annotation is compared as text, so type identity is not assessed', async () => {
    const base = [ts('a.ts', 'export function x(a: Arg): void {}\n')];
    const head = [ts('a.ts', 'export function x(a: Arg): void {}\n')];
    const r = await assembleSurfaceDiff(base, head, noRename);
    expect(r.soundness.types).toMatch(/type identity is not assessed/);
  });
});

// Adversarial round 16. Four of these returned a verdict that was PROVEN and wrong (a green
// `patch`, or a `major` over a tree that compiles); the rest stated a cause the reader never found.
describe('the move rule under verification (adversarial round 16)', () => {
  const F = 'export function x(a: number): string { return String(a); }\n';

  it('does not promote one line to "the same declaration" when the construct is not closed on it', async () => {
    // Allman brace: `export interface Conf` is balanced, short and ends in no hanging character,
    // so it was compared as the whole declaration while the members sat on the lines below.
    const base = [ts('a.ts', 'export interface Conf\n{\n  a: number;\n  b: string;\n}\n')];
    const head = [
      ts('a.ts', "export { Conf } from './b.js';\n"),
      ts('b.ts', 'export interface Conf\n{\n  a: number;\n}\n'),
    ];
    const c = change(await assembleSurfaceDiff(base, head, noRename), 'Conf');
    expect(c?.class).toBe('potentially-breaking');
    expect(c?.reasons.join(' ')).not.toMatch(/with the same declaration/);
  });

  it('compares an un-annotated const by its INITIALIZER, which is the only contract it has', async () => {
    const base = [ts('a.ts', 'export const limits = [1, 2, 3];\n')];
    const changed = [
      ts('a.ts', "export { limits } from './b.js';\n"),
      ts('b.ts', 'export const limits = 3;\n'),
    ];
    const c = change(await assembleSurfaceDiff(base, changed, noRename), 'limits');
    expect(c?.class).toBe('potentially-breaking');
    expect(c?.reasons.join(' ')).not.toMatch(/with the same declaration/);
    // And it is not withheld when the initializer really is the same.
    const same = [
      ts('a.ts', "export { limits } from './b.js';\n"),
      ts('b.ts', 'export const limits = [1, 2, 3];\n'),
    ];
    expect(change(await assembleSurfaceDiff(base, same, noRename), 'limits')?.class).toBe('non-breaking');
  });

  it('reads a moved non-function declaration out of a module outside the compared set', async () => {
    // The lookup searched the compared files only, so a type de-duplicated into an untouched module
    // was reported as spanning more than one line — of a declaration 25 characters long.
    const base = [ts('a.ts', 'export type Id = string;\n')];
    const head = [ts('a.ts', "export { Id } from './b.js';\n")];
    const context = [ts('b.ts', 'export type Id = string;\n')];
    const c = change(await assembleSurfaceDiff(base, head, noRename, undefined, 0, undefined, '', context), 'Id');
    expect(c?.class).toBe('non-breaking');
    expect(c?.reasons.join(' ')).toMatch(/with the same declaration/);
  });

  it('names the cause at the hop that stopped the answer, not at the first hop', async () => {
    const base = [ts('a.ts', F)];
    const head = [ts('a.ts', "export { x } from './b.js';\n")];
    // The chain ends in a package three hops along: the reason must name the package.
    const viaPackage = change(await assembleSurfaceDiff(base, head, noRename, undefined, 0, undefined, '', [
      ts('b.ts', "export { x } from './c.js';\n"),
      ts('c.ts', "export { x } from 'some-pkg';\n"),
    ]), 'x');
    expect(viaPackage?.reasons.join(' ')).toMatch(/package some-pkg/);
    // Two definitions of the name among the files read: ambiguous, and counted over the context too.
    const ambiguous = change(await assembleSurfaceDiff(base, head, noRename, undefined, 0, undefined, '', [
      ts('b.ts', 'export function x(a: number): string { return String(a); }\nexport const y = 1;\n'),
      ts('c.ts', 'export function x(a: number): string { return String(a); }\n'),
    ]), 'x');
    expect(ambiguous?.reasons.join(' ')).toMatch(/are exported as "x", so which one .* is ambiguous/);
  });

  it('a module is provably gone only when the caller says it is nowhere, not when git does not list it', async () => {
    const base = [ts('a.ts', F)];
    const head = [ts('a.ts', "export { x } from './gen/impl.js';\n")];
    // Generated code is on disk and in the repository while absent from `git ls-files`: calling it
    // missing certified `major` over a tree that still compiles.
    const onDisk = await assembleSurfaceDiff(base, head, noRename, undefined, 0, undefined, '', [], () => false);
    expect(onDisk.summary.breaking).toBe(0);
    const nowhere = await assembleSurfaceDiff(base, head, noRename, undefined, 0, undefined, '', [], () => true);
    expect(nowhere.summary.breaking).toBe(1);
  });

  it('keeps a real re-export specifier that shares a file with a string that looks like one', () => {
    // Pairing the raw and blanked matches by COUNT let one literal discard every real specifier.
    expect(reExportSpecifiers("export { a } from './real.js';\nconst t = \"export { z } from './fake.js'\";\n"))
      .toEqual(['./real.js']);
    expect(reExportSpecifiers("export * from './p.js';\nexport type { T } from './q.js';\n"))
      .toEqual(['./p.js', './q.js']);
  });

  it('does not let a duplicate body in a module read for lookup hide a rename', async () => {
    const base = [ts('a.ts', 'export function x(a: number): string { return String(a); }\n')];
    const head = [ts('a.ts', 'export function renamedX(a: number): string { return String(a); }\n')];
    const context = [ts('dup.ts', 'export function alsoX(a: number): string { return String(a); }\n')];
    const r = await assembleSurfaceDiff(base, head, noRename, undefined, 0, undefined, '', context);
    expect(r.changes.map((c) => c.changeKind)).toContain('renamed');
  });

  it('does not report a moved declaration as changed because a comment above it changed', async () => {
    const base = [ts('a.ts', 'export type Id = string; // v1\n')];
    const head = [
      ts('a.ts', "export { Id } from './b.js';\n"),
      ts('b.ts', 'export type Id = string; // v2\n'),
    ];
    expect(change(await assembleSurfaceDiff(base, head, noRename), 'Id')?.class).toBe('non-breaking');
  });

  it('proves the removal when `export *` names a module that is nowhere', async () => {
    // Only the NAMED form honoured "this path is nowhere", so a dangling star withheld instead.
    const base = [ts('a.ts', F)];
    const head = [ts('a.ts', "export * from './gone.js';\n")];
    const r = await assembleSurfaceDiff(base, head, noRename, undefined, 0, undefined, '', [], () => true);
    expect(r.summary.breaking).toBe(1);
    expect(r.suggestedBump).toBe('major');
    // And a star whose target is simply unread is still withheld, not called gone.
    const unread = await assembleSurfaceDiff(base, head, noRename, undefined, 0, undefined, '', [], () => false);
    expect(unread.summary.breaking).toBe(0);
  });

  it('resolves a relative specifier without climbing out of the root', () => {
    expect(resolveModulePath('pkg/src/a.ts', '../../../a.js', new Set(['a.ts']))).toBeUndefined();
    expect(resolveModulePath('pkg/src/a.ts', './b.js', new Set(['pkg/src/b.ts']))).toBe('pkg/src/b.ts');
    expect(resolveModulePath('a.ts', 'some-pkg', new Set(['some-pkg.ts']))).toBeUndefined();
  });
});

// Adversarial round 17. Two of these were green on a tree the compiler rejects; the rest withheld a
// verdict that was there to prove, or named a cause the reader had not found.
describe('the move rule under verification (adversarial round 17)', () => {
  const F = 'export function x(a: number): string { return String(a); }\n';

  it('does not compare the FIRST of two merged interface blocks as the declaration', async () => {
    // TypeScript merges `interface` blocks. The first block is identical on both sides while the
    // second — holding a required member — is gone, and one `{…}`-closed line read as proof.
    const base = [ts('a.ts', 'export interface Opts { a: string }\nexport interface Opts { b: string }\n')];
    const head = [
      ts('a.ts', "export { Opts } from './b.js';\n"),
      ts('b.ts', 'export interface Opts { a: string }\n'),
    ];
    const c = change(await assembleSurfaceDiff(base, head, noRename), 'Opts');
    expect(c?.class).toBe('potentially-breaking');
    expect(c?.reasons.join(' ')).not.toMatch(/with the same declaration/);
  });

  it('does not accept an `export { X };` list line as X\'s declaration', async () => {
    const base = [ts('a.ts', 'interface Opts { a: string; b: string }\nexport { Opts };\n')];
    const head = [
      ts('a.ts', "export { Opts } from './b.js';\n"),
      ts('b.ts', 'interface Opts { a: string }\nexport { Opts };\n'),
    ];
    const c = change(await assembleSurfaceDiff(base, head, noRename), 'Opts');
    expect(c?.class).toBe('potentially-breaking');
    expect(c?.reasons.join(' ')).not.toMatch(/with the same declaration/);
  });

  it('proves an identical declaration that omits its semicolon, or holds a regex literal', async () => {
    // Requiring a terminating `;` withheld every moved const and type in a repository that omits
    // them, and cutting a regex literal as if it were a comment withheld the rest.
    for (const decl of ['export const N = 1', 'export type N = string', 'export const N = /\\//;', 'export const N = 1; const module = 2;']) {
      const r = await assembleSurfaceDiff(
        [ts('a.ts', `${decl}\n`)],
        [ts('a.ts', "export { N } from './b.js';\n"), ts('b.ts', `${decl}\n`)],
        noRename,
      );
      expect([decl, change(r, 'N')?.class]).toEqual([decl, 'non-breaking']);
    }
  });

  it('still withholds where the declaration really does continue on the next line', async () => {
    const base = [ts('a.ts', 'export type U = A\n  | B;\n')];
    const head = [
      ts('a.ts', "export { U } from './b.js';\n"),
      ts('b.ts', 'export type U = A\n  | C;\n'),
    ];
    expect(change(await assembleSurfaceDiff(base, head, noRename), 'U')?.class).toBe('potentially-breaking');
  });

  it('does not call a diamond a cycle, and names the file the walk stopped at', async () => {
    // `seen` was keyed on the file alone, so a barrel re-entered under another local name read as
    // a cycle — and the sentence named the file that declares the name.
    const base = [ts('a.ts', F)];
    const head = [
      ts('a.ts', "export { x } from './b.js';\n"),
      ts('b.ts', "export { y as x } from './c.js';\n"),
      ts('c.ts', "export { y } from 'some-pkg';\n"),
    ];
    const c = change(await assembleSurfaceDiff(base, head, noRename), 'x');
    expect(c?.reasons.join(' ')).toMatch(/package some-pkg/);
    expect(c?.reasons.join(' ')).not.toMatch(/already passed through/);
  });
});

// Adversarial round 18. The first two were green on trees the compiler rejects; the third dropped a
// disclosure the reader had already earned.
describe('the move rule under verification (adversarial round 18)', () => {
  it('does not prove a declaration whose statement continues past the line', async () => {
    // A BLOCKLIST of continuation tokens blessed every shape it had not thought of. These four
    // continue on the next line and none of them starts with one of those tokens.
    const cases: Array<[string, string]> = [
      ['export type N = (x: number) =>\n  number;\n', 'export type N = (x: number) =>\n  string;\n'],
      ['export const N = `\n  alpha\n`;\n', 'export const N = `\n  beta\n`;\n'],
      ["export const N = 'a'\n  + 'b';\n", "export const N = 'a'\n  + 'c';\n"],
      ['export const N = foo\n  (1);\n', 'export const N = foo\n  (2);\n'],
    ];
    for (const [before, after] of cases) {
      const r = await assembleSurfaceDiff(
        [ts('a.ts', before)],
        [ts('a.ts', "export { N } from './b.js';\n"), ts('b.ts', after)],
        noRename,
      );
      expect([before, change(r, 'N')?.class]).toEqual([before, 'potentially-breaking']);
      expect(change(r, 'N')?.reasons.join(' ')).not.toMatch(/with the same declaration/);
    }
  });

  it('still proves an identical declaration whose next line cannot continue it', async () => {
    const decl = "export const N = 'a'\nexport const other = 2;\n";
    const r = await assembleSurfaceDiff(
      [ts('a.ts', decl)],
      [ts('a.ts', "export { N, other } from './b.js';\n"), ts('b.ts', decl)],
      noRename,
    );
    expect(change(r, 'N')?.class).toBe('non-breaking');
  });

  it('does not classify a move of an OVERLOAD set by its one stored signature', async () => {
    const base = [ts('a.ts', 'export function N(a: string): string;\nexport function N(a: number): number;\nexport function N(a: unknown): unknown { return a; }\n')];
    const head = [
      ts('a.ts', "export { N } from './b.js';\n"),
      ts('b.ts', 'export function N(a: number): number;\nexport function N(a: unknown): unknown { return a; }\n'),
    ];
    const c = change(await assembleSurfaceDiff(base, head, noRename), 'N');
    expect(c?.class).toBe('potentially-breaking');
    expect(c?.reasons.join(' ')).toMatch(/declared more than once \(an overload set, or merged declaration blocks\)/);
  });
});

// Adversarial round 19. Three severity-1 shapes: a continued statement proven equal through the
// allowlist's comment markers, an overload set invented out of a function-local, and an overload
// set changed IN PLACE that the answer did not mention at all.
describe('the move rule under verification (adversarial round 19)', () => {
  it('does not read a comment marker, or a `*` inside a template, as the end of a statement', async () => {
    const cases: Array<[string, string]> = [
      ['export const N = `one\n  * two` as const;\n', 'export const N = `one\n  * three` as const;\n'],
      ['export const N = 2\n  * 3;\n', 'export const N = 2\n  * 4;\n'],
      ['export const N = 2\n/* c */ * 3;\n', 'export const N = 2\n/* c */ * 4;\n'],
      ["export const N = await\n  import('./x.js');\n", "export const N = await\n  import('./y.js');\n"],
    ];
    for (const [before, after] of cases) {
      const r = await assembleSurfaceDiff(
        [ts('a.ts', before)],
        [ts('a.ts', "export { N } from './b.js';\n"), ts('b.ts', after)],
        noRename,
      );
      expect([before, change(r, 'N')?.class]).toEqual([before, 'potentially-breaking']);
      expect(change(r, 'N')?.reasons.join(' ')).not.toMatch(/with the same declaration/);
    }
  });

  it('does not call a function-scoped local of the same name an overload set', async () => {
    // Counting every line that mentions the name threw away a proven `breaking`, its `major` bump
    // and its rule code, and said the name was declared more than once, which was untrue.
    const local = 'function helper(): number { const N = 1; return N; }\n';
    const r = await assembleSurfaceDiff(
      [ts('a.ts', `export function N(a: number): void {}\n${local}`)],
      [ts('a.ts', "export { N } from './b.js';\n"), ts('b.ts', `export function N(a: number, b: string): void {}\n${local}`)],
      noRename,
    );
    const c = change(r, 'N');
    expect(c?.class).toBe('breaking');
    expect(c?.ruleCodes).toContain('param-required-added');
    expect(r.suggestedBump).toBe('major');
  });

  it('counts a generator overload, which is spelled `function*`', async () => {
    const base = [ts('a.ts', 'export function N(a: string): Generator<string>;\nexport function* N(a: unknown): Generator<unknown> { yield a; }\n')];
    const head = [
      ts('a.ts', "export { N } from './b.js';\n"),
      ts('b.ts', 'export function* N(a: unknown): Generator<unknown> { yield a; }\n'),
    ];
    const c = change(await assembleSurfaceDiff(base, head, noRename), 'N');
    expect(c?.class).toBe('potentially-breaking');
    expect(c?.reasons.join(' ')).toMatch(/declared more than once/);
  });

  it('reports an overload set that changed IN PLACE, with no move anywhere', async () => {
    const r = await assembleSurfaceDiff(
      [ts('a.ts', 'export function N(a: string): string;\nexport function N(a: number): number;\nexport function N(a: unknown): unknown { return a; }\n')],
      [ts('a.ts', 'export function N(a: number): number;\nexport function N(a: unknown): unknown { return a; }\n')],
      noRename,
    );
    const c = change(r, 'N');
    expect(c?.class).toBe('potentially-breaking');
    expect(r.suggestedBump).toBeNull();
    // And an overload set nobody touched says nothing at all.
    const same = 'export function N(a: string): string;\nexport function N(a: number): number;\nexport function N(a: unknown): unknown { return a; }\nexport const other = 1;\n';
    const quiet = await assembleSurfaceDiff([ts('a.ts', same)], [ts('a.ts', same.replace('other = 1', 'other = 2'))], noRename);
    expect(change(quiet, 'N')).toBeUndefined();
  });
});

describe('the overload rule under verification (adversarial round 20)', () => {
  // A regex literal after a keyword: read as division, its `{` left every later offset at depth
  // >= 1, no declaration read as top level, and the overload rule did not fire at all.
  const KEYWORD_REGEX = 'function hasBrace(s: string): boolean {\n  return /{/.test(s);\n}\n';
  // A stray closer at top level: the scan cannot balance it, so NO offset's nesting is proven.
  const UNBALANCED = 'const text = "a";\nif (text) { void text; }\n} // a closer with nothing open\n';
  const SET = 'export function N(a: string): string;\nexport function N(a: number): number;\nexport function N(a: unknown): unknown { return String(a); }\n';

  it('reads a regex literal that follows a keyword, so the overload rule still fires', async () => {
    const inPlace = await assembleSurfaceDiff(
      [ts('a.ts', KEYWORD_REGEX + SET)],
      [ts('a.ts', KEYWORD_REGEX + SET.replace('export function N(a: string): string;\n', ''))],
      noRename,
    );
    expect([inPlace.overall, change(inPlace, 'N')?.class]).toEqual(['potentially-breaking', 'potentially-breaking']);
    expect(change(inPlace, 'N')?.reasons.join(' ')).toMatch(/declared more than once/);
    const moved = await assembleSurfaceDiff(
      [ts('a.ts', KEYWORD_REGEX + SET)],
      [ts('a.ts', "export { N } from './b.js';\n"), ts('b.ts', KEYWORD_REGEX + SET.replace('export function N(a: string): string;\n', ''))],
      noRename,
    );
    expect(change(moved, 'N')?.class).toBe('potentially-breaking');
    expect(moved.suggestedBump).toBeNull();
  });

  it('does not read a scan it could not balance as "nothing is declared more than once"', async () => {
    const r = await assembleSurfaceDiff(
      [ts('a.ts', UNBALANCED + SET)],
      [ts('a.ts', UNBALANCED + SET.replace('export function N(a: string): string;\n', ''))],
      noRename,
    );
    expect([r.overall, change(r, 'N')?.class]).toEqual(['potentially-breaking', 'potentially-breaking']);
    expect(change(r, 'N')?.reasons.join(' ')).toMatch(/could not read that file's declarations/);
    expect(r.disclosures.join(' ')).toMatch(/whether each is an overload set is not assessed/);
  });

  it('says nothing about a symbol nobody touched in a file it could not balance', async () => {
    // The withholds are gated on the name's declarations having changed: an untouched symbol whose
    // definitions this reader cannot tell apart flipped the whole verdict and withheld the bump for
    // a file edited somewhere else entirely.
    const inner = 'function wrap(): void {\n  function run(a: number): void { void a; }\n  run(1);\n}\n';
    const base = `${UNBALANCED}export function run(a: string): void { void a; }\n${inner}export function other(x: number): void { void x; }\n`;
    const r = await assembleSurfaceDiff(
      [ts('a.ts', base)],
      [ts('a.ts', base.replace('other(x: number)', 'other(x: number, y?: string)'))],
      noRename,
    );
    expect(change(r, 'run')).toBeUndefined();
    expect([r.overall, r.suggestedBump, change(r, 'other')?.class]).toEqual(['non-breaking', 'patch', 'non-breaking']);
  });

  it('says so when a file is past the size this pass scans, instead of passing it', async () => {
    const pad = `${'// '.repeat(12)}\n`.repeat(60_000); // ~2.1 MB of comment
    const r = await assembleSurfaceDiff(
      [ts('a.ts', pad + SET)],
      [ts('a.ts', pad + SET.replace('export function N(a: string): string;\n', ''))],
      noRename,
    );
    expect(change(r, 'N')?.class).toBe('potentially-breaking');
    expect(change(r, 'N')?.reasons.join(' ')).toMatch(/past the size this pass scans/);
    expect(r.disclosures.join(' ')).toMatch(/could not read/);
  });

  it('does not read the identifier `functionName` as a declaration of `Name`', async () => {
    const other = 'export const functionName = "Name";\n';
    const r = await assembleSurfaceDiff(
      [ts('a.ts', `export function Name(a: string): void {}\n${other}`)],
      [ts('a.ts', `export function Name(a: string, b: number): void {}\n${other}`)],
      noRename,
    );
    const c = change(r, 'Name');
    expect(c?.class).toBe('breaking');
    expect(c?.ruleCodes).toContain('param-required-added');
    expect(r.suggestedBump).toBe('major');
  });

  it('does not let a brace inside a string literal close a declaration that spans more lines', async () => {
    const r = await assembleSurfaceDiff(
      [ts('a.ts', "export type Conf = { k: '}'\n};\n")],
      [ts('a.ts', "export { Conf } from './b.js';\n"), ts('b.ts', "export type Conf = { k: '}'\n} & { extra: number };\n")],
      noRename,
    );
    expect(change(r, 'Conf')?.reasons.join(' ')).not.toMatch(/with the same declaration/);
    expect(change(r, 'Conf')?.class).toBe('potentially-breaking');
  });

  it('withholds when a declaration of ANOTHER meaning under the name changed', async () => {
    // Grouping the declarations rescued the companion-type idiom, but comparing only groups with
    // two members compared nothing at all when each meaning had one: a changed type alias, a
    // changed callable interface and a changed one-line namespace beside an untouched value each
    // read as "no change to the public surface" on a tree tsc rejects.
    const cases: Array<[string, string]> = [
      [
        'export const run = (a: string): void => { void a; };\nexport type run = { keep: number; drop: string };\n',
        'export const run = (a: string): void => { void a; };\nexport type run = { keep: number };\n',
      ],
      [
        'export function run(a: string): void { void a; }\nexport interface run { extra: number; keep: string }\n',
        'export function run(a: string): void { void a; }\nexport interface run { extra: number }\n',
      ],
      [
        'export function run(a: string): void { void a; }\nexport namespace run { export const v: number = 1; }\n',
        'export function run(a: string): void { void a; }\nexport namespace run { export const v = "x"; }\n',
      ],
    ];
    for (const [before, after] of cases) {
      const r = await assembleSurfaceDiff([ts('a.ts', before)], [ts('a.ts', after)], noRename);
      expect([before, change(r, 'run')?.class, r.suggestedBump]).toEqual([before, 'potentially-breaking', null]);
    }
  });

  it('is not an overload set when each meaning is declared once', async () => {
    // The companion-type idiom and the static-property idiom are everyday TypeScript, and each has
    // exactly ONE value declaration — the one the compared signature describes.
    const cases: Array<[string, string]> = [
      ['export const run = (a: string): void => {};\nexport type run = typeof run;\n', 'export const run = (a: string, b: number): void => {};\nexport type run = typeof run;\n'],
      ['export function run(a: string): void {}\nexport namespace run { export const v = 1; }\n', 'export function run(a: string, b: number): void {}\nexport namespace run { export const v = 1; }\n'],
    ];
    for (const [before, after] of cases) {
      const r = await assembleSurfaceDiff([ts('a.ts', before)], [ts('a.ts', after)], noRename);
      expect([before, change(r, 'run')?.class, r.suggestedBump]).toEqual([before, 'breaking', 'major']);
    }
  });
  it('compares the TOP-LEVEL definition, not a function-scoped one of the same name', async () => {
    // Both definitions keyed to `a.ts::run` and the last one won, so a widened PUBLIC signature
    // read as no change at all, and a widened PRIVATE one read as `breaking` for the surface.
    const inner = 'function wrap(): void {\n  function run(a: number): void {}\n  run(1);\n}\n';
    const pub = await assembleSurfaceDiff(
      [ts('a.ts', `export function run(a: string): void {}\n${inner}`)],
      [ts('a.ts', `export function run(a: string, b: number): void {}\n${inner}`)],
      noRename,
    );
    expect([pub.overall, pub.suggestedBump, change(pub, 'run')?.ruleCodes]).toEqual(['breaking', 'major', ['param-required-added']]);
    const priv = await assembleSurfaceDiff(
      [ts('a.ts', `export function run(a: string): void {}\n${inner}`)],
      [ts('a.ts', `export function run(a: string): void {}\n${inner.replace('run(a: number)', 'run(a: number, c: string)').replace('run(1)', 'run(1, "x")')}`)],
      noRename,
    );
    expect([priv.overall, priv.changes.length]).toEqual(['non-breaking', 0]);
  });

  it('withholds when which definition the export names cannot be proven', async () => {
    const inner = 'function wrap(): void {\n  function run(a: number): void {}\n  run(1);\n}\n';
    const r = await assembleSurfaceDiff(
      [ts('a.ts', `${UNBALANCED}export function run(a: string): void {}\n${inner}`)],
      [ts('a.ts', `${UNBALANCED}export function run(a: string, b: number): void {}\n${inner}`)],
      noRename,
    );
    expect(change(r, 'run')?.class).toBe('potentially-breaking');
    expect(change(r, 'run')?.reasons.join(' ')).toMatch(/cannot prove which one the export names/);
    expect(change(r, 'run')?.before).toBeUndefined();
    expect(r.suggestedBump).toBeNull();
  });
  it('drops a consumer the index names but whose file no longer writes the name', async () => {
    // The index is built at a past commit: it named a test file that does not mention the symbol
    // at all as broken by its removal, which is a false statement of fact.
    const base = [ts('a.ts', 'export function gone(): void {}\n')];
    const head = [ts('a.ts', 'export const other = 1;\n')];
    const index = { getCallers: (id: string) => (id === 'a.ts::gone' ? [{ callerId: 'c.ts::uses' }] : []) };
    const text = new Map([['c.ts', 'export function uses(): void {}\n'], ['d.ts', 'export function uses(): void { gone(); }\n']]);
    const writes = (file: string, name: string): boolean => (text.get(file) ?? '').includes(name);
    const dropped = await assembleSurfaceDiff(base, head, noRename, index, 0, undefined, '', [], undefined, writes);
    expect(dropped.breaking[0]?.consumers).toEqual([]);
    // And a file that does write it stays listed.
    const kept = await assembleSurfaceDiff(
      base, head, noRename,
      { getCallers: (id: string) => (id === 'a.ts::gone' ? [{ callerId: 'd.ts::uses' }] : []) },
      0, undefined, '', [], undefined, writes,
    );
    expect(kept.breaking[0]?.consumers.map((c) => c.file)).toEqual(['d.ts']);
  });
});

describe('the declaration rule under verification (adversarial round 22)', () => {
  it('reads a property spelled like a keyword as division, so the export after it survives', async () => {
    // Read as a keyword, `o.of /` opened a regex that ate the rest of the line: the export after
    // it vanished from the surface and was certified removed, with a `major` bump.
    const lines = [
      'const x = (o as Rec).of / 2; export const Y = 1; // ratio',
      'const q = it.return / 2; export const Y = 1; // p',
      'const d = reg.delete / n; export const Y = 1; /* note */',
    ];
    for (const line of lines) {
      const head = `type Rec = Record<string, number>;\nconst o: Rec = {};\nconst it = { return: 2 };\nconst reg = { delete: 4 };\nconst n = 2;\nexport function keep(): void {}\n${line}\n`;
      const base = head.replace(`${line}\n`, 'export const Y = 1;\n');
      const r = await assembleSurfaceDiff([ts('a.ts', base)], [ts('a.ts', head)], noRename);
      expect([line, change(r, 'Y'), r.overall]).toEqual([line, undefined, 'non-breaking']);
    }
  });

  it('does not read a comment as code because a division looked like a regex', async () => {
    // The regex close landed on the first `/` of `//`, so the rest of the comment — its braces and
    // all — was emitted as code, and one trailing comment turned a provable break into "not assessed".
    const tail = 'function wrap(): void {\n  function run(a: number): void { void a; }\n  run(1);\n}\n';
    const lead = 'export function share(r: { of: number; total: number }): number {\n  return r.of / r.total; /* shape note: r is { of, total\n   */\n}\n';
    const r = await assembleSurfaceDiff(
      [ts('a.ts', `${lead}export function run(a: string): void { void a; }\n${tail}`)],
      [ts('a.ts', `${lead}export function run(a: string, b: number): void { void a; void b; }\n${tail}`)],
      noRename,
    );
    expect([change(r, 'run')?.class, change(r, 'run')?.ruleCodes, r.suggestedBump]).toEqual(['breaking', ['param-required-added'], 'major']);
  });

  it('counts declarations per meaning even where the brace scan did not balance', async () => {
    // A value declaration beside a type declaration cannot be an overload set however they nest,
    // so an untrusted scan is no reason to withhold a provable break.
    const UNBALANCED_22 = 'const text = "a";\nif (text) { void text; }\n} // a closer with nothing open\n';
    const base = `${UNBALANCED_22}export function run(a: string): void { void a; }\ntype run = string;\n`;
    const r = await assembleSurfaceDiff(
      [ts('a.ts', base)],
      [ts('a.ts', base.replace('run(a: string): void { void a; }', 'run(a: string, b: number): void { void a; void b; }'))],
      noRename,
    );
    expect([change(r, 'run')?.class, r.suggestedBump]).toEqual(['breaking', 'major']);
  });

  it('says nothing about a module-private declaration under the same name', async () => {
    // A private sibling is not on the public surface, so changing it withheld the whole
    // repository's bump for a change nobody can import.
    const base = 'export function run(a: string): void { void a; }\ntype run = { keep: number; drop: string };\nexport const other = 1;\n';
    const r = await assembleSurfaceDiff(
      [ts('a.ts', base)],
      [ts('a.ts', base.replace('{ keep: number; drop: string }', '{ keep: number }').replace('other = 1', 'other = 2'))],
      noRename,
    );
    expect(change(r, 'run')).toBeUndefined();
    expect(r.suggestedBump).toBe('patch');
  });

  it('reads a wrapped overload head whole, so a widened return type below it is seen', async () => {
    // Every declaration LINE matched, and the widened return type sat on the line below.
    const base = 'export function N(\n  a: string\n): string;\nexport function N(\n  a: number\n): number;\nexport function N(a: unknown): unknown { return String(a); }\n';
    const r = await assembleSurfaceDiff(
      [ts('a.ts', base)],
      [ts('a.ts', base.replace('): string;', '): string | null;'))],
      noRename,
    );
    // The wrapped head is read whole, and since #913 the set is CLASSIFIED head by head rather
    // than disclosed: widening a return type breaks every consumer that reads the result, so the
    // proof that the head was read whole is now the verdict itself.
    expect(change(r, 'N')?.class).toBe('breaking');
    expect(change(r, 'N')?.reasons.join(' ')).toMatch(/overload 1: return type widened/);
    expect(change(r, 'N')?.ruleCodes).toEqual(['return-type-widened']);
    expect(r.suggestedBump).toBe('major');
    // And the same set with nothing touched says nothing at all.
    const quiet = await assembleSurfaceDiff(
      [ts('a.ts', `${base}export const other = 1;\n`)],
      [ts('a.ts', `${base}export const other = 2;\n`)],
      noRename,
    );
    expect(change(quiet, 'N')).toBeUndefined();
  });

  it('says nothing about an identical merged namespace, however many lines it spans', async () => {
    // `export declare class X` beside `export declare namespace X` is the shape of whole published
    // SDKs: vetoing every declaration that opens a body made each of them permanently not assessed.
    const merged = 'export function go(a: string): void { void a; }\nexport namespace go {\n  export const version = \'1\';\n}\n';
    const quiet = await assembleSurfaceDiff(
      [ts('a.ts', `${merged}export const other = 1;\n`)],
      [ts('a.ts', `${merged}export const other = 2;\n`)],
      noRename,
    );
    expect([change(quiet, 'go'), quiet.suggestedBump]).toEqual([undefined, 'patch']);
    // A required parameter added to the function is still proven breaking beside it.
    const broke = await assembleSurfaceDiff(
      [ts('a.ts', merged)],
      [ts('a.ts', merged.replace('go(a: string)', 'go(a: string, b: number)'))],
      noRename,
    );
    expect([change(broke, 'go')?.class, broke.suggestedBump]).toEqual(['breaking', 'major']);
    // And a change INSIDE the merged namespace is not assessed, not reported as nothing.
    const sibling = await assembleSurfaceDiff(
      [ts('a.ts', merged)],
      [ts('a.ts', merged.replace("version = '1'", 'version = 1'))],
      noRename,
    );
    expect(change(sibling, 'go')?.class).toBe('potentially-breaking');
  });

  it('reads an export list as exporting every meaning of the name', async () => {
    // `export { run };` exports the type too, so the type's own line saying no `export` is not
    // proof that a member dropped from it is private.
    const base = 'function run(a: string): void { void a; }\ntype run = { keep: number; drop: string };\nexport { run };\nexport const other = 1;\n';
    const r = await assembleSurfaceDiff(
      [ts('a.ts', base)],
      [ts('a.ts', base.replace('{ keep: number; drop: string }', '{ keep: number }').replace('other = 1', 'other = 2'))],
      noRename,
    );
    expect(change(r, 'run')?.class).toBe('potentially-breaking');
    expect(r.suggestedBump).toBeNull();
  });

  it('does not read `export … from` on the line as exporting what follows it', async () => {
    const base = "export { helper } from './b.js'; type run = { keep: number; drop: string };\nexport function run(a: string): void { void a; }\n";
    const r = await assembleSurfaceDiff(
      [ts('a.ts', base), ts('b.ts', 'export const helper = 1;\n')],
      [ts('a.ts', base.replace('{ keep: number; drop: string }', '{ keep: number }')), ts('b.ts', 'export const helper = 1;\n')],
      noRename,
    );
    expect(change(r, 'run')).toBeUndefined();
  });

  it('does not blank the rest of the file when a regex closes into a comment', async () => {
    // Refusing a close that opens a comment left `/a/*2` with none, and the `/*` then blanked to
    // end of file: every export on both sides vanished and a required parameter read as nothing.
    const base = 'export const n = /a/*2;\nexport function run(a: string): void { void a; }\nexport const tail = 1;\n';
    const r = await assembleSurfaceDiff(
      [ts('a.ts', base)],
      [ts('a.ts', base.replace('run(a: string)', 'run(a: string, b: number)'))],
      noRename,
    );
    expect([change(r, 'run')?.class, r.suggestedBump]).toEqual(['breaking', 'major']);
  });

  it('withholds a member dropped from a multi-line sibling, and names the right cause', async () => {
    const base = 'export function run(a: string): void { void a; }\nexport interface run {\n  extra: number;\n  keep: string;\n}\n';
    const r = await assembleSurfaceDiff(
      [ts('a.ts', base)],
      [ts('a.ts', base.replace('  keep: string;\n', ''))],
      noRename,
    );
    const c = change(r, 'run');
    expect(c?.class).toBe('potentially-breaking');
    expect(c?.reasons.join(' ')).not.toMatch(/an overload set, or merged declaration blocks/);
    expect([c?.before, c?.after]).toEqual([undefined, undefined]);
  });

  it('names a changed sibling as a sibling, not as an overload set', async () => {
    const base = 'export function run(a: string): void { void a; }\nexport type run = { keep: number; drop: string };\n';
    const r = await assembleSurfaceDiff(
      [ts('a.ts', base)],
      [ts('a.ts', base.replace('{ keep: number; drop: string }', '{ keep: number }'))],
      noRename,
    );
    expect(change(r, 'run')?.reasons.join(' ')).toMatch(/another declaration under this name/);
    expect(change(r, 'run')?.class).toBe('potentially-breaking');
  });
});

describe('the declaration span under verification (adversarial round 24)', () => {
  it('reads the declaration from the STATEMENT, not from the start of its line', async () => {
    // A `;` earlier on the line ended the span before the declaration began, so the text read
    // stopped short of the name, matched on both sides, and proved a changed overload unchanged.
    const base = "export const a = 1; export function N(\n  x: string\n): string;\nexport function N(\n  x: number\n): number;\nexport function N(x: unknown): unknown { return String(x); }\n";
    const r = await assembleSurfaceDiff(
      [ts('a.ts', base)],
      [ts('a.ts', base.replace('x: string', "x: 'lit'"))],
      noRename,
    );
    expect([change(r, 'N')?.class, r.suggestedBump]).toEqual(['potentially-breaking', null]);
    // Same cause, a member dropped from an interface whose line begins after a `;`.
    const iface = 'export const z = 0; export interface Opts {\n  a: string;\n  b: string;\n}\nexport function Opts(): void {}\n';
    const dropped = await assembleSurfaceDiff(
      [ts('a.ts', iface)],
      [ts('a.ts', iface.replace('  b: string;\n', ''))],
      noRename,
    );
    expect([change(dropped, 'Opts')?.class, dropped.suggestedBump]).toEqual(['potentially-breaking', null]);
  });

  it('ends a declaration at its closed body, not at the statement below it', async () => {
    // A function or namespace body needs no semicolon, so reading on swallowed the next statement:
    // editing an unrelated `register(N);` was reported as a changed declaration of `N`.
    const base = 'export function N(a: string): void;\nexport function N(a: unknown): void { void a; }\nregister(N);\nexport const other = 1;\ndeclare function register(x: unknown, y?: number): void;\n';
    const r = await assembleSurfaceDiff(
      [ts('a.ts', base)],
      [ts('a.ts', base.replace('register(N);', 'register(N, 1);'))],
      noRename,
    );
    expect([change(r, 'N'), r.overall, r.suggestedBump]).toEqual([undefined, 'non-breaking', 'patch']);
    // The same shape with a namespace sibling instead of an overload set.
    const ns = 'export function run(a: string): void { void a; }\nexport namespace run {\n  export const v = 1;\n}\nlogger.info("hi");\nexport const other = 1;\ndeclare const logger: { info(m: string): void };\n';
    const quiet = await assembleSurfaceDiff(
      [ts('a.ts', ns)],
      [ts('a.ts', ns.replace('"hi"', '"bye"'))],
      noRename,
    );
    expect([change(quiet, 'run'), quiet.suggestedBump]).toEqual([undefined, 'patch']);
  });

  it('states no before or after on a verdict it could not prove', async () => {
    const base = 'export function N(a: string): string;\nexport function N(a: number): number;\nexport function N(a: unknown): unknown { return String(a); }\n';
    const r = await assembleSurfaceDiff(
      [ts('a.ts', base)],
      [ts('a.ts', base.replace('export function N(a: string): string;\n', ''))],
      noRename,
    );
    const c = change(r, 'N');
    expect(c?.class).toBe('potentially-breaking');
    expect([c?.before, c?.after]).toEqual([undefined, undefined]);
  });
});

describe('what follows a closed body (adversarial round 25)', () => {
  it('reads a declaration that provably continues past its body', async () => {
    // `}` ends a body, not always the statement: `| null`, `as const` and `.bind(null)` carry it on.
    // Stopping at the brace hid the tail, so an edit to it compared equal and was proven unchanged.
    const base = 'export function Opts(): void {}\nexport type Opts = {\n  a: string;\n}\n  | null;\n';
    const r = await assembleSurfaceDiff(
      [ts('a.ts', base)],
      [ts('a.ts', base.replace('| null', '| undefined'))],
      noRename,
    );
    expect(change(r, 'Opts')?.class).toBe('potentially-breaking');
    expect(change(r, 'Opts')?.reasons.join(' ')).toMatch(/another declaration under this name/);
    // The same tail, untouched: nothing to say.
    const quiet = await assembleSurfaceDiff(
      [ts('a.ts', base)],
      [ts('a.ts', base.replace('export function Opts(): void {}', 'export function Opts(): void { void 0; }'))],
      noRename,
    );
    expect([change(quiet, 'Opts'), quiet.suggestedBump]).toEqual([undefined, 'patch']);
  });

  it('ends the declaration where the next line could begin a statement', async () => {
    // A line opening with `(`, `[` or `-` could be a statement of its own, so it is read as one:
    // an IIFE or a `[…].forEach(…)` under a body is not part of the declaration above it.
    const base = 'export function N(a: string): void;\nexport function N(a: unknown): void { void a; }\n[1, 2].forEach((n) => register(N, n));\nexport const other = 1;\ndeclare function register(x: unknown, n?: number): void;\n';
    const r = await assembleSurfaceDiff(
      [ts('a.ts', base)],
      [ts('a.ts', base.replace('[1, 2]', '[1, 2, 3]'))],
      noRename,
    );
    expect([change(r, 'N'), r.overall, r.suggestedBump]).toEqual([undefined, 'non-breaking', 'patch']);
  });
});

describe('the declaration, clipped to its own characters (adversarial round 26)', () => {
  it('does not read a neighbour that shares the declaration\'s line', async () => {
    // Reading whole lines pulled in whatever else sat on the first or last one, so editing the
    // NEIGHBOUR read as a change to this name and withheld the bump over a provable change.
    const base = 'export function A(): void {}\nexport type A = 1; export type B = 2;\n';
    const r = await assembleSurfaceDiff(
      [ts('a.ts', base)],
      [ts('a.ts', base.replace('type B = 2', 'type B = 3'))],
      noRename,
    );
    // `A` is silent, which is this test's subject. `B` is NOT: the neighbour edited here is itself
    // an exported type alias whose body changed, and since issue #885 that is reported rather than
    // passed over — so the bump is withheld for `B`, and naming it is what proves `A` is not the
    // one reported. (It read `patch` while nothing at all was said about `B`.)
    expect(change(r, 'A')).toBeUndefined();
    expect(r.changes.map((c) => c.name)).toEqual(['B']);
    expect(r.suggestedBump).toBeNull();
    // The same shape with a function body ahead of the declaration on its line.
    const body = 'export function C(): void {}\nfunction helper(): number { return 1; } export type C = 1;\n';
    const quiet = await assembleSurfaceDiff(
      [ts('a.ts', body)],
      [ts('a.ts', body.replace('return 1', 'return 2'))],
      noRename,
    );
    expect([change(quiet, 'C'), quiet.suggestedBump]).toEqual([undefined, 'patch']);
    // And the declaration itself still speaks: its own tail changing is reported.
    const real = await assembleSurfaceDiff(
      [ts('a.ts', base)],
      [ts('a.ts', base.replace('type A = 1', 'type A = 2'))],
      noRename,
    );
    expect(change(real, 'A')?.class).toBe('potentially-breaking');
  });
});

describe('a brace at depth zero is not always a body (adversarial round 26)', () => {
  it('reads an overload head whose generic constraint closes on its own line', async () => {
    // `}` closes a type literal in a constraint as often as a body. Ending the declaration there
    // compared two identical heads and reported `non-breaking` for a head that gained a parameter
    // — `tsc` fails on the consumer. Only a token that cannot begin a statement proves it runs on.
    const base = 'export function N<T extends {\n  a: string\n}\n>(x: T): void;\nexport function N(x: unknown): void { void x; }\n';
    const r = await assembleSurfaceDiff(
      [ts('a.ts', base)],
      [ts('a.ts', base.replace('>(x: T): void;', '>(x: T, y: number): void;'))],
      noRename,
    );
    // Since #913 this is classified, not disclosed — and it lands on the verdict this test's own
    // comment already named: `tsc` fails on the consumer, so it is breaking.
    expect([change(r, 'N')?.class, r.suggestedBump]).toEqual(['breaking', 'major']);
    expect(change(r, 'N')?.ruleCodes).toEqual(['param-required-added']);
    // The same brace in an interface's constraint, with a member made optional below it.
    const iface = 'export interface Opts<T extends {\n  id: string\n}\n> {\n  v: T;\n}\nexport function Opts(): void {}\n';
    const opt = await assembleSurfaceDiff(
      [ts('a.ts', iface)],
      [ts('a.ts', iface.replace('  v: T;', '  v?: T;'))],
      noRename,
    );
    expect([change(opt, 'Opts')?.class, opt.suggestedBump]).toEqual(['potentially-breaking', null]);
  });

  it('states no before on an unprovable verdict after a move, either', async () => {
    // The in-place branch dropped the pair; the move paths printed `before` unconditionally — the
    // signature of the definition this reader could not single out, stated as proven fact.
    const set = 'export function N(a: string): string;\nexport function N(a: number): number;\nexport function N(a: unknown): unknown { return String(a); }\n';
    const r = await assembleSurfaceDiff(
      [ts('a.ts', set)],
      [ts('a.ts', "export { N } from './b.js';\n"), ts('b.ts', set.replace('export function N(a: number): number;\n', ''))],
      noRename,
    );
    const c = change(r, 'N');
    expect(c?.ruleCodes).toEqual(['signature-unprovable']);
    expect([c?.before, c?.after]).toEqual([undefined, undefined]);
  });
});

describe('an export written on the line above (adversarial round 27)', () => {
  it('reads a declaration whose `export` is not on its own line', async () => {
    // The statement's own text was searched for `export`, so `export\n  type N = 1;` counted as
    // module-private, its change was skipped as a private sibling, and the pass said non-breaking.
    const base = 'export function N(a: string): void;\nexport function N(a: unknown): void { void a; }\nexport\n  type N = 1;\n';
    const r = await assembleSurfaceDiff(
      [ts('a.ts', base)],
      [ts('a.ts', base.replace('type N = 1', 'type N = 2'))],
      noRename,
    );
    expect([change(r, 'N')?.class, r.suggestedBump]).toEqual(['potentially-breaking', null]);
    // A declaration that is genuinely module-private is still private: the word must be code, and
    // the `export` of an earlier statement is not this one's.
    const priv = 'export function P(a: string): void;\nexport function P(a: unknown): void { void a; }\nexport const unrelated = 1;\ntype P = 1;\n';
    const quiet = await assembleSurfaceDiff(
      [ts('a.ts', priv)],
      [ts('a.ts', priv.replace('type P = 1', 'type P = 2'))],
      noRename,
    );
    expect([change(quiet, 'P'), quiet.suggestedBump]).toEqual([undefined, 'patch']);
  });
});

describe('a Python overload set (adversarial round 28)', () => {
  const py = (path: string, content: string): File => ({ path, content, language: 'Python' });

  it('does not let one signature speak for several `def`s of a name', async () => {
    // The declaration reader was TypeScript-only, so a dropped `@overload` stub compared equal and
    // Python got the verdict this change exists to remove: `non-breaking` for a changed contract.
    const base = 'from typing import overload\n\n@overload\ndef n(a: str) -> str: ...\n@overload\ndef n(a: int) -> int: ...\ndef n(a):\n    return a\n';
    const r = await assembleSurfaceDiff(
      [py('a.py', base)],
      [py('a.py', base.replace('@overload\ndef n(a: int) -> int: ...\n', ''))],
      noRename,
    );
    expect([change(r, 'n')?.class, r.suggestedBump]).toEqual(['potentially-breaking', null]);
    expect(change(r, 'n')?.reasons.join(' ')).toMatch(/declared more than once/);
  });

  it('stays silent on a single `def`, a nested namesake and a `def` written in a docstring', async () => {
    const cases: Array<[string, string]> = [
      ['def n(a: str) -> str:\n    return a\n\nOTHER = 1\n', 'OTHER = 2'],
      ['def n(a: str) -> str:\n    def n(b):\n        return b\n    return n(a)\n', 'return str(b)'],
      ['def n(a: int) -> float:\n    """Example:\n    def n(x): ...\n    """\n    return a / 2 / 1\n', 'return a / 3 / 1'],
    ];
    for (const [base, edit] of cases) {
      const head = base.replace(/OTHER = 1|return b|return a \/ 2 \/ 1/, edit);
      const r = await assembleSurfaceDiff([py('a.py', base)], [py('a.py', head)], noRename);
      expect([change(r, 'n'), r.suggestedBump]).toEqual([undefined, 'patch']);
    }
  });

  it('masks a Python comment and string without reading a `/` as a regex', async () => {
    // The JS blanker read `a / b / c` as a regex literal and erased the code between the slashes.
    // The `#` that opens a comment is kept, so a reader can tell it from a `#` in a string; its
    // body and the string's are erased.
    expect(maskPython('x = a / b / c  # note\ny = "q"\n')).toBe('x = a / b / c  #     \ny =    \n');
    // A `def` inside a docstring is not a declaration, and the mask keeps every offset and line
    // break, which is what the span offsets are read against.
    for (const src of ['s = """\ndef n(x): ...\n"""\n', "t = 'un\\'terminated\nu = 2\n", 'v = f"{a}" # c\n']) {
      expect(maskPython(src).length).toBe(src.length);
      expect(maskPython(src).split('\n').length).toBe(src.split('\n').length);
    }
    expect(maskPython('s = """\ndef n(x): ...\n"""\n')).not.toMatch(/def/);
  });
});

describe('what an unprovable move states, and what continues a body (adversarial round 29)', () => {
  it('states no pair for a declaration it did not read whole, on the move path too', async () => {
    // It stated the first LINE of each side: two identical truncated prefixes beside a reason
    // saying nothing was compared, and one acceptance discriminator for every change to the name.
    const verdicts = [];
    for (const t of ['number', 'boolean']) {
      const r = await assembleSurfaceDiff(
        [ts('a.ts', 'export type T = {\n  a: string;\n};\n')],
        [ts('a.ts', "export type { T } from './b.js';\n"), ts('b.ts', `export type T = {\n  a: ${t};\n};\n`)],
        noRename,
      );
      const c = change(r, 'T')!;
      expect([c.class, c.before, c.after]).toEqual(['potentially-breaking', undefined, undefined]);
      verdicts.push(breakDiscriminator(c));
    }
    // Both read "not assessed": an acceptance pins that the symbol is not assessed, which is what
    // the operator accepted, and never matches a proven break.
    expect(verdicts).toEqual(['not assessed: signature-unprovable', 'not assessed: signature-unprovable']);
  });

  it('reads `satisfies(N);` under a body as the call it is', async () => {
    // `as` and `satisfies` are contextual keywords, so a module-level call to a function with that
    // name was read as a continuation of the declaration above it and the bump was withheld.
    const base = 'export function N(a: string): void;\nexport function N(a: unknown): void { void a; }\nsatisfies(N);\ndeclare function satisfies(x: unknown, y?: number): void;\n';
    const r = await assembleSurfaceDiff(
      [ts('a.ts', base)],
      [ts('a.ts', base.replace('satisfies(N);', 'satisfies(N, 1);'))],
      noRename,
    );
    expect([change(r, 'N'), r.overall, r.suggestedBump]).toEqual([undefined, 'non-breaking', 'patch']);
    // `as const` and a union tail still carry a declaration on.
    const tail = 'export function C(): void {}\nexport type C = {\n  a: 1;\n}\n  | null;\n';
    const carried = await assembleSurfaceDiff(
      [ts('a.ts', tail)],
      [ts('a.ts', tail.replace('| null', '| undefined'))],
      noRename,
    );
    expect(change(carried, 'C')?.class).toBe('potentially-breaking');
  });
});

describe('what the readers still could not see (adversarial round 30)', () => {
  const py = (path: string, content: string): File => ({ path, content, language: 'Python' });

  it('reads an `async def` overload set', async () => {
    // The pattern had no `async`, so the name matched nothing, one declaration was assumed, and a
    // dropped stub reported `non-breaking` — mypy fails the consumer on the head.
    const base = 'from typing import overload\n\n@overload\nasync def run(a: int) -> None: ...\n@overload\nasync def run(a: str) -> None: ...\nasync def run(a) -> None:\n    return None\n';
    const r = await assembleSurfaceDiff(
      [py('a.py', base)],
      [py('a.py', base.replace('@overload\nasync def run(a: str) -> None: ...\n', ''))],
      noRename,
    );
    expect([change(r, 'run')?.class, r.suggestedBump]).toEqual(['potentially-breaking', null]);
  });

  it('cuts a Python comment where the mask says one begins, not at every `#`', async () => {
    // `a: str = "#"` truncated the declaration on both sides, so a required keyword-only parameter
    // added after it compared equal.
    const base = 'from typing import overload\n\n@overload\ndef run(a: int) -> None: ...\n@overload\ndef run(a: str = "#") -> None: ...\ndef run(a=None, **kw) -> None:\n    return None\n';
    const r = await assembleSurfaceDiff(
      [py('a.py', base)],
      [py('a.py', base.replace('def run(a: str = "#") -> None: ...', 'def run(a: str = "#", *, b: int) -> None: ...'))],
      noRename,
    );
    expect([change(r, 'run')?.class, r.suggestedBump]).toEqual(['potentially-breaking', null]);
    // A real comment INSIDE the head — the only place the cut can be reached — is still a comment:
    // editing only that says nothing, while a parameter added beside it is caught.
    const commented = 'from typing import overload\n\n@overload\ndef run(\n    a: int,  # the first\n) -> None: ...\n@overload\ndef run(a: str) -> None: ...\ndef run(a) -> None:\n    return None\n';
    const caught = await assembleSurfaceDiff(
      [py('a.py', commented)],
      [py('a.py', commented.replace('a: int,  # the first', 'a: int, b: int,  # the first'))],
      noRename,
    );
    expect([change(caught, 'run')?.class, caught.suggestedBump]).toEqual(['potentially-breaking', null]);
    const quiet = await assembleSurfaceDiff(
      [py('a.py', commented)],
      [py('a.py', commented.replace('# the first', '# the very first one'))],
      noRename,
    );
    expect([change(quiet, 'run'), quiet.suggestedBump]).toEqual([undefined, 'patch']);
  });

  it('finds an `export` above the keyword past a long comment, and not in `o.export`', async () => {
    // The word was looked for in a 32-character window, which a comment between the two words
    // pushed it out of; and the check did not ask that the word begin a statement, so a property
    // access named `export` marked the next declaration exported and withheld a provable bump.
    const far = 'export const run = (a: number): void => {};\nexport\n// a comment that is definitely longer than thirty-two characters\ntype run = (a: number) => void;\n';
    const r = await assembleSurfaceDiff(
      [ts('a.ts', far)],
      [ts('a.ts', far.replace('type run = (a: number)', 'type run = (a: string)'))],
      noRename,
    );
    expect([change(r, 'run')?.class, r.suggestedBump]).toEqual(['potentially-breaking', null]);
    const prop = 'declare const o: { export: number };\nexport function P(a: string): void;\nexport function P(a: unknown): void { void a; }\no.export\ntype P = 1;\n';
    const quiet = await assembleSurfaceDiff(
      [ts('a.ts', prop)],
      [ts('a.ts', prop.replace('type P = 1;', 'type P = 2;'))],
      noRename,
    );
    expect([change(quiet, 'P'), quiet.suggestedBump]).toEqual([undefined, 'patch']);
  });
});

describe('a dot is not always a property (adversarial round 31)', () => {
  it('reads an `export` above a statement that ends in a trailing-dot number', async () => {
    // The disqualifier asked only whether the code above ended with `.`, and `const x = 3.` does:
    // the keyword was thrown away, the declaration it exports read as module-private, and a
    // contract change under it reported `non-breaking` — tsc rejects the consumer on that head.
    const base = 'export const run = (a: number): void => {};\nconst x = 3.\nexport\ntype run = (a: number) => void;\nexport const keep = x;\n';
    const r = await assembleSurfaceDiff(
      [ts('a.ts', base)],
      [ts('a.ts', base.replace('type run = (a: number)', 'type run = (a: string)'))],
      noRename,
    );
    expect([change(r, 'run')?.class, r.suggestedBump]).toEqual(['potentially-breaking', null]);
  });

  it('asks that the digits BEGIN the literal, so a receiver ending in one is still a property', async () => {
    // `obj2.` and `0.1.` end with a digit before the dot but are property accesses: read as
    // numbers, the `export` below them marked a module-private declaration as exported and
    // withheld a bump over a change no consumer can see.
    const shapes: Array<[string, 'exported' | 'private']> = [
      ['const x = 3.', 'exported'],
      ['const x = 1_0.', 'exported'],
      ['const v = obj2.', 'private'],
      ['const v = 0.1.', 'private'],
      ['const v = 0x1.', 'private'],
      ['const v = 1e3.', 'private'],
      // `_1` is an IDENTIFIER: a run of `[0-9_]` that starts with `_` is no literal (round 33).
      ['const v = _1.', 'private'],
    ];
    for (const [above, expected] of shapes) {
      const base = `export const run = (a: number): void => {};\nconst obj2 = { export: 1 };\nconst _1 = obj2;\n${above}\nexport\ntype run = (a: number) => void;\nexport const keep = 1;\n`;
      const r = await assembleSurfaceDiff(
        [ts('a.ts', base)],
        [ts('a.ts', base.replace('type run = (a: number)', 'type run = (a: string)'))],
        noRename,
      );
      expect([above, r.suggestedBump]).toEqual([above, expected === 'exported' ? null : 'patch']);
    }
  });
});

describe('a keyword can end a statement and begin the next (adversarial round 33)', () => {
  it('reads the declaration under a line that ends in a declaration keyword', async () => {
    // Collecting every declaration in ONE pass captures a generic name, and the scan resumed past
    // it: `as const` ends in `const`, `obj.type` in `type`, so the NEXT line's `function` was read
    // as the name of a declaration called `const` and the real head was swallowed. The pattern it
    // replaced was built from the compared name, so it was re-anchored at every offset and had no
    // such hole. A changed overload head under such a line reported `non-breaking` + `patch`;
    // tsc rejects the consumer (TS2345).
    for (const above of [
      'export const cfg = { a: 1 } as const',
      'export const cfg = 1 as const',
      'const t = obj.type',
      'const t = obj.class',
      'const t = obj.interface',
      'const t = obj.enum',
      'const t = obj.namespace',
    ]) {
      const mk = (t: string) => `const obj = { type: 1, class: 1, interface: 1, enum: 1, namespace: 1 };\n${above}\nfunction parse(input: ${t}): string;\nfunction parse(input: unknown): unknown { return input; }\nexport { parse };\n`;
      const r = await assembleSurfaceDiff([ts('api.ts', mk('string'))], [ts('api.ts', mk('number'))], noRename);
      expect([above, change(r, 'parse')?.class, r.suggestedBump]).toEqual([above, 'potentially-breaking', null]);
    }
  });

  it('does not read a trailing keyword as declaring the next line\'s first word', async () => {
    // The other direction of the same hole (adversarial round 34). `export const cfg = 1 as const`
    // ends in a keyword, so a bare call below it — no semicolon above, so the statement start is
    // the line start — matched as `const parse`: a PHANTOM second declaration of a name declared
    // once. The bump was withheld over an unchanged contract, with the reason "the name is declared
    // more than once", which is false on its face. tsc proves the two trees' contracts identical.
    const mk = (arg: string) => `export const cfg = 1 as const\nparse('${arg}');\nexport function parse(a: string): string { return a; }\n`;
    const r = await assembleSurfaceDiff([ts('a.ts', mk('x'))], [ts('a.ts', mk('yy'))], noRename);
    expect([r.overall, r.suggestedBump, r.changes.length]).toEqual(['non-breaking', 'patch', 0]);
  });
});

describe('a cached scan belongs to the text it was read from (adversarial round 33)', () => {
  it('re-reads a file object whose content was replaced between calls', async () => {
    // Each file is scanned once and the scan kept against the file OBJECT, so nothing hashes a
    // megabyte of source to find it. A caller that hands the same object back with new `content`
    // would otherwise be answered from the old text: here the second call drops an overload head,
    // and the stale scan reported `non-breaking` with a green `patch`.
    const base = { path: 'api.ts', content: 'export function run(a: string): void;\nexport function run(a: unknown): void {}\n', language: 'TypeScript' };
    const head = { path: 'api.ts', content: base.content, language: 'TypeScript' };
    const first = await assembleSurfaceDiff([base] as never, [head] as never, noRename);
    expect(first.overall).toBe('non-breaking');
    head.content = 'export function run(a: unknown): void {}\n';
    const second = await assembleSurfaceDiff([base] as never, [head] as never, noRename);
    expect(second.overall).not.toBe('non-breaking');
  });
});

describe('an aliased local export is on the compared surface (issue #887)', () => {
  // `function run(){} export { run as other };` declares the symbol privately and exports it under
  // another name. `buildSurface` kept a graph node only when the file's export set held the NODE's
  // name; that set holds `other` while the node is named `run`, so the symbol sat on NEITHER side.
  const ts = (content: string): unknown => ({ path: 'a.ts', content, language: 'TypeScript' });
  const noRename = new Map();
  const diff = async (before: string, after: string): ReturnType<typeof assembleSurfaceDiff> =>
    assembleSurfaceDiff([ts(before)] as never, [ts(after)] as never, noRename);

  it('compares the signature of a symbol exported only under an alias', async () => {
    // The headline false verdict: a REQUIRED PARAMETER REMOVED reported as no change at all.
    const r = await diff(
      'function run(a: string, b: number): void {}\nexport { run as other };\n',
      'function run(a: string): void {}\nexport { run as other };\n',
    );
    expect(r.overall).toBe('breaking');
    expect(r.suggestedBump).toBe('major');
    expect(r.changes.map(c => c.name)).toEqual(['other']);
    expect(r.changes[0].ruleCodes).toContain('param-removed');
  });

  it('reports a renamed public name as a rename, not as a removal', async () => {
    // Before the fix this was `export-removed`: the symbol was absent from the surface, so the
    // membership pass saw the old public name vanish and had no body to match it against the new
    // one. The verdict was breaking either way, but the MECHANISM was wrong and an agent could
    // not derive "this is a rename" from it.
    const r = await diff(
      'function run(a: string): void {}\nexport { run as other };\n',
      'function run(a: string): void {}\nexport { run as renamed };\n',
    );
    expect(r.changes.map(c => c.changeKind)).toEqual(['renamed']);
    expect(r.changes[0].ruleCodes).toContain('export-renamed');
  });

  it('compares every public name one local is served under', async () => {
    // `export { run as a1, run as b1 }` is legal, and both names are public entry points. Picking
    // one would leave the other on no side of the comparison — the same gap, narrowed.
    const r = await diff(
      'function run(a: string, b: number): void {}\nexport { run as a1, run as b1 };\n',
      'function run(a: string): void {}\nexport { run as a1, run as b1 };\n',
    );
    expect(r.changes.map(c => c.name).sort()).toEqual(['a1', 'b1']);
    for (const c of r.changes) expect(c.ruleCodes).toContain('param-removed');
  });

  it('compares both names when the own name is exported directly as well', async () => {
    const r = await diff(
      'export function run(a: string, b: number): void {}\nexport { run as other };\n',
      'export function run(a: string): void {}\nexport { run as other };\n',
    );
    expect(r.changes.map(c => c.name).sort()).toEqual(['other', 'run']);
  });

  it('does not read a re-export clause as a local one', async () => {
    // `export { nx as x } from './b.js'` is governed at its DEFINITION site, and the re-export path
    // already resolves its alias. Reading it here too would key a surface entry under a name this
    // file does not declare. Both the single-line and the multi-line spelling are excluded: the
    // `from` test is bounded to the `}`'s own line, which is where `from` is written in both.
    for (const content of [
      "export { nx as x } from './b.js';\n",
      "export {\n  nx as x,\n} from './b.js';\n",
    ]) {
      const r = await diff(content, content.replace('nx as x', 'nx as y'));
      expect(r.changes.filter(c => c.name === 'x' || c.name === 'y'), content).toEqual([]);
    }
  });

  it('still compares a plain export list, and still ignores `as default`', async () => {
    // The plain list is the regression guard: `export { run }` must be unchanged by this.
    const plain = await diff(
      'function run(a: string, b: number): void {}\nexport { run };\n',
      'function run(a: string): void {}\nexport { run };\n',
    );
    expect(plain.changes.map(c => c.name)).toEqual(['run']);
    expect(plain.changes[0].ruleCodes).toContain('param-removed');
    // `as default` is not a named export, and is skipped on every other path here too.
    expect([...exportedNames('function run(a: string): void {}\nexport { run as default };\n', 'TypeScript')]).toEqual([]);
  });
});

describe('an in-place change to a non-function export is not silent (issue #885)', () => {
  // The signature pass compares function nodes; the two membership passes compare a name that
  // APPEARED or DISAPPEARED. A declaration that stayed in the same file and changed its text was
  // compared by none of them, so the answer was `non-breaking`, the line "no change to the public
  // surface", `suggestedBump: patch` — and zero entries, zero counts, zero disclosures.
  //
  // That is the worst class of error by the north-star bar: proven and false. An agent told
  // `non-breaking` stops looking.
  const ts2 = (content: string): unknown => ({ path: 'a.ts', content, language: 'TypeScript' });
  const noRename2 = new Map();
  const diff = async (before: string, after: string): ReturnType<typeof assembleSurfaceDiff> =>
    assembleSurfaceDiff([ts2(before)] as never, [ts2(after)] as never, noRename2);

  it('discloses each shape the issue reports, and withholds the bump', async () => {
    const shapes: Array<[string, string, string]> = [
      // tsc on a consumer of each: TS2345, TS2322, TS2345 respectively.
      ['interface gains a required member', 'export interface Opt { a: string }\n', 'export interface Opt { a: string; b: number }\n'],
      ['interface property type changes', 'export interface Shape { kind: string; size: number }\n', 'export interface Shape { kind: string; size: string }\n'],
      ['exported const annotation changes', 'export const LIMIT: number = 1;\n', 'export const LIMIT: string = "1";\n'],
      ['type alias narrows', "export type Kind = 'a' | 'b';\n", "export type Kind = 'a';\n"],
      ['enum loses a member', 'export enum E { A = 1, B = 2 }\n', 'export enum E { A = 1 }\n'],
    ];
    for (const [label, before, after] of shapes) {
      const r = await diff(before, after);
      expect(r.overall, label).toBe('potentially-breaking');
      expect(r.suggestedBump, label).toBeNull();
      expect(r.changes.length, label).toBe(1);
      expect(r.changes[0].ruleCodes, label).toEqual(['signature-unprovable']);
      // The two texts are stated, so an agent can read what changed rather than be told nothing did.
      expect(r.changes[0].before, label).toBeDefined();
      expect(r.changes[0].after, label).toBeDefined();
      expect(r.changes[0].before, label).not.toBe(r.changes[0].after);
    }
  });

  it('stays silent where there is nothing new to say', async () => {
    // "Nothing new means nothing said": each of these changed the FILE but not any exported
    // declaration's contract, and a gap nobody can act on is the noise the north star forbids.
    const quiet: Array<[string, string, string]> = [
      ['a comment on the declaration', 'export const L: number = 1; // v1\n', 'export const L: number = 1; // v2\n'],
      ['reformatting', 'export const L: number = 1;\n', 'export const L:   number   =   1;\n'],
      ['a module-private declaration', 'export interface A { x: string }\ninterface B { y: string }\n', 'export interface A { x: string }\ninterface B { y: number }\n'],
      ['a function body', 'export function f(a: string): void { const x = 1; }\n', 'export function f(a: string): void { const x = 2; }\n'],
      // A variable's INITIALIZER is its value, not its contract — the same line `declarationLine`
      // draws for the move path. Comparing it withheld the bump for a version bump, and, where a
      // statement ends by ASI rather than a semicolon, read an unrelated call below it as part of
      // the const.
      ['an exported const value', 'export const other = 1;\n', 'export const other = 2;\n'],
      ['a call below an ASI-terminated const', "export const cfg = 1 as const\nparse('x');\nexport function parse(a: string): string { return a; }\n", "export const cfg = 1 as const\nparse('yy');\nexport function parse(a: string): string { return a; }\n"],
    ];
    for (const [label, before, after] of quiet) {
      const r = await diff(before, after);
      expect(r.changes.filter((c) => c.ruleCodes.includes('signature-unprovable')), label).toEqual([]);
      expect(r.suggestedBump, label).toBe('patch');
    }
  });

  it('leaves a class to the member pass, so a `#private` body is not a surface change', async () => {
    // A class's declaration span is its WHOLE BODY, so comparing it as text reported every private
    // edit. Its public members have their own comparison; its FIELDS are still not compared, which
    // is issue #879's work and is stated rather than silently claimed.
    const priv = await diff(
      'export class C {\n  #h(): number { return 1; }\n  pub(): number { return this.#h(); }\n}\n',
      'export class C {\n  #h(): number { return 2; }\n  pub(): number { return this.#h(); }\n}\n',
    );
    expect(priv.changes).toEqual([]);
    expect(priv.suggestedBump).toBe('patch');
    // A public MEMBER signature change is still reported, by the pass that owns it — now as a
    // classified change rather than a count (#879/#882).
    const pub = await diff(
      'export class C {\n  pub(a: string): void {}\n}\n',
      'export class C {\n  pub(a: number): void {}\n}\n',
    );
    expect(pub.overall).toBe('potentially-breaking');
    expect(pub.changes.find((c) => c.name === 'C.pub')).toBeDefined();
  });
});

describe("a changed getter is disclosed, not silently dropped (issue #875)", () => {
  const file = (path: string, language: string, content: string): unknown => ({ path, content, language });
  const diff = async (path: string, language: string, before: string, after: string): ReturnType<typeof assembleSurfaceDiff> =>
    assembleSurfaceDiff([file(path, language, before)] as never, [file(path, language, after)] as never, new Map());

  const ts = (getter: string): string =>
    `export class Both {\n  private n = 0;\n  get w(): ${getter} { return this.n as any; }\n  set w(x: number) { this.n = x as any; }\n}\n`;

  it('discloses a changed getter the same way it discloses a changed setter', async () => {
    // `memberSigs` keyed by `${file}::${class}.${name}`, so a property's two accessors collapsed
    // and only the LAST survived. Changing the other read as no change at all: the issue's run
    // certified ✅ NON-BREAKING with a `patch` bump and zero findings, though `get w(): number`
    // becoming `get w(): string` breaks every consumer of `b.w`.
    //
    // The member pass does not CLASSIFY members (that is #879); it discloses them as not assessed.
    // A changed setter or ordinary method was always disclosed that way. Only the lost accessor
    // got silence, which is the one outcome "nothing new means nothing said" does not permit —
    // a positive conclusion beside a gap nobody names.
    // Since #879/#882 the member is CLASSIFIED rather than counted, so the disclosure is the
    // reported change itself. Each accessor reports under its own name: they share `w`, so without
    // the keyword both halves would read as one symbol.
    const getterChanged = await diff('o.ts', 'TypeScript', ts('number'), ts('string'));
    expect(getterChanged.changes.map((c) => c.name)).toContain('Both.get w');
    expect(getterChanged.suggestedBump).toBeNull();

    // The control: changing the setter instead, which was never lost, reads the same. The point is
    // that the two halves are now EQUALLY visible, not that the getter is special.
    const setterChanged = await diff('o.ts', 'TypeScript', ts('number'),
      ts('number').replace('set w(x: number)', 'set w(x: string)'));
    expect(setterChanged.changes.map((c) => c.name)).toContain('Both.set w');
    expect(setterChanged.suggestedBump).toBeNull();
  });

  it('discloses a changed Python @property getter', async () => {
    const py = (t: string): string =>
      `class Holder:\n    @property\n    def value(self) -> ${t}:\n        return 1\n    @value.setter\n    def value(self, n: int) -> None:\n        pass\n`;
    const r = await diff('c.py', 'Python', py('int'), py('str'));
    expect(r.changes.map((c) => c.name)).toContain('Holder.get value');
    expect(r.suggestedBump).toBeNull();
  });

  it('still says nothing when neither accessor changed', async () => {
    // The other half of the bar: a disclosure that fires on an unchanged pair would be noise.
    const r = await diff('o.ts', 'TypeScript', ts('number'), ts('number'));
    expect(r.summary.notAssessedBreakdown.memberDeclarations).toBe(0);
    expect(r.changes).toEqual([]);
    expect(r.suggestedBump).toBe('patch');
  });
});

describe('an overload set is classified head by head (issue #913)', () => {
  // The graph holds ONE signature per name, so the set used to be DISCLOSED rather than assessed:
  // `potentially-breaking` / `signature-unprovable` / "this pass compares one signature, so the
  // change is not assessed". That is the honest fallback, not a false verdict — so this change
  // turns a RECALL gap into a verdict, exactly as #879 did for interface and abstract members.
  //
  // The heads are read from the file here, not from the graph, so no new graph node is needed.
  // Bodiless heads are deliberately NOT emitted as nodes: a graph node is the unit of CALLABLE
  // code and a head has no body, so N nodes for one callable would multiply the targets that
  // every fan-in count, reachability walk and coverage answer sees.

  it('classifies the head that lost a parameter, and names which head it was', async () => {
    const base = 'export function pick(a: string, b: number): string;\n'
      + 'export function pick(a: number, b: number): number;\n'
      + 'export function pick(a: any, b: number): any { return a; }\n';
    const head = 'export function pick(a: string): string;\n'
      + 'export function pick(a: number, b: number): number;\n'
      + 'export function pick(a: any, b?: number): any { return a; }\n';
    const r = await assembleSurfaceDiff([ts('a.ts', base)], [ts('a.ts', head)], noRename);
    expect(change(r, 'pick')?.class).toBe('breaking');
    expect(change(r, 'pick')?.ruleCodes).toEqual(['param-removed']);
    expect(change(r, 'pick')?.reasons.join(' ')).toBe('overload 1: parameter 2 ("b") was removed');
    expect(r.suggestedBump).toBe('major');
  });

  it('says NOTHING when only the implementation signature changed', async () => {
    // TypeScript forbids calling the implementation signature, so it is not part of what any
    // consumer can rely on. Classifying it would report a break nobody can observe — tightening
    // an implementation's `any` to `unknown` is invisible to every caller.
    const heads = 'export function pick(a: string): string;\nexport function pick(a: number): number;\n';
    const r = await assembleSurfaceDiff(
      [ts('a.ts', `${heads}export function pick(a: any): any { return a; }\n`)],
      [ts('a.ts', `${heads}export function pick(a: unknown): unknown { return a; }\n`)],
      noRename,
    );
    expect(change(r, 'pick')).toBeUndefined();
  });

  it('keeps the disclosure when a head was ADDED or REMOVED', async () => {
    // Removing a head is very likely breaking, but proving it needs to know that no REMAINING
    // head accepts the calls that resolved to the lost one, and comparing text cannot show that.
    // A guess either way would be the one error class the north star rules out, so the honest
    // disclosure stands rather than a verdict this reader cannot support.
    const three = 'export function pick(a: string): string;\n'
      + 'export function pick(a: number): number;\n'
      + 'export function pick(a: any): any { return a; }\n';
    const two = 'export function pick(a: string): string;\n'
      + 'export function pick(a: any): any { return a; }\n';
    const removed = await assembleSurfaceDiff([ts('a.ts', three)], [ts('a.ts', two)], noRename);
    expect(removed.suggestedBump).toBeNull();
    expect([change(removed, 'pick')?.class, change(removed, 'pick')?.ruleCodes])
      .toEqual(['potentially-breaking', ['signature-unprovable']]);

    const added = await assembleSurfaceDiff([ts('a.ts', two)], [ts('a.ts', three)], noRename);
    expect(change(added, 'pick')?.ruleCodes).toEqual(['signature-unprovable']);
  });

  it('keeps the disclosure when a MERGED declaration of another meaning changed', async () => {
    // A merged `namespace`/`interface` block under the same name is not a function signature, and
    // these rules do not describe one. Reaching for them here would classify a change by a rule
    // that does not apply to it.
    const fn = 'export function go(a: string): void;\nexport function go(a: unknown): void { void a; }\n';
    const r = await assembleSurfaceDiff(
      [ts('a.ts', `${fn}export namespace go {\n  export const version = '1';\n}\n`)],
      [ts('a.ts', `${fn}export namespace go {\n  export const version = '2';\n}\n`)],
      noRename,
    );
    expect(change(r, 'go')?.ruleCodes).toEqual(['signature-unprovable']);
  });

  it('says nothing about an overload set nobody touched', async () => {
    const set = 'export function pick(a: string): string;\n'
      + 'export function pick(a: number): number;\n'
      + 'export function pick(a: any): any { return a; }\n';
    const r = await assembleSurfaceDiff(
      [ts('a.ts', `${set}export const other = 1;\n`)],
      [ts('a.ts', `${set}export const other = 2;\n`)],
      noRename,
    );
    expect([change(r, 'pick'), r.suggestedBump]).toEqual([undefined, 'patch']);
  });

  it('reports the WORST head when several changed', async () => {
    const base = 'export function pick(a: string, b: number): string;\n'
      + 'export function pick(a: number): number;\n'
      + 'export function pick(a: any, b?: number): any { return a; }\n';
    const head = 'export function pick(a: string, b?: number): string;\n'
      + 'export function pick(a: number, b: number): number;\n'
      + 'export function pick(a: any, b?: number): any { return a; }\n';
    const r = await assembleSurfaceDiff([ts('a.ts', base)], [ts('a.ts', head)], noRename);
    // Head 1 relaxed a parameter (safe); head 2 gained a required one (breaking). The set is as
    // broken as its worst head.
    expect(change(r, 'pick')?.class).toBe('breaking');
    expect(change(r, 'pick')?.reasons.join(' ')).toMatch(/overload 2/);
  });

  it('keeps the disclosure for a head past the span cap', async () => {
    // Not this branch's doing, and pinned because that is what makes the branch safe:
    // `overloadSkew` answers `unreadable` rather than `differ` for a declaration it read only as
    // far as its span cap, so a head-by-head comparison of two FRAGMENTS is never reached.
    const long = `export function pick(\n  a: '${'x'.repeat(21_000)}',\n): string;\n`;
    const rest = 'export function pick(a: number): number;\n'
      + 'export function pick(a: any): any { return a; }\n';
    const r = await assembleSurfaceDiff(
      [ts('a.ts', long + rest)],
      [ts('a.ts', long.replace('): string;', ', b: number): string;') + rest)],
      noRename,
    );
    expect(change(r, 'pick')?.ruleCodes).toEqual(['signature-unprovable']);
    expect(change(r, 'pick')?.reasons.join(' ')).toMatch(/could not read that file's declarations whole/);
  });

  it('keeps the disclosure for an unbalanced file, as it already did', async () => {
    // The other half of the same guarantee: an unbalanced brace also makes `overloadSkew` answer
    // `unreadable`, so nothing untrusted reaches head-by-head comparison either.
    const base = 'export function pick(a: string): string;\n'
      + 'export function pick(a: any): any { return a; }\n'
      + 'const broken = "{";\nfunction unbalanced() {\n';
    const r = await assembleSurfaceDiff(
      [ts('a.ts', base)],
      [ts('a.ts', base.replace('(a: string): string;', '(a: string, b: number): string;'))],
      noRename,
    );
    expect(change(r, 'pick')?.ruleCodes).toEqual(['signature-unprovable']);
  });
});

describe('rename.nameOnlyAtDeclaration (accuracy follow-up, review rounds 1 and 3)', () => {
  const rate = [ts('fast.ts', 'export function rate(x: number) { return x; }\n'), ts('slow.ts', 'export function rate(x: number) { return x * 100; }\n')];

  it('is false for a move to another file: the body may bind its free names to other imports', async () => {
    const fn = 'export function total(x: number): number {\n  return rate(x) * 2;\n}\n';
    const r = await assembleSurfaceDiff([ts('a.ts', "import { rate } from './fast.js';\n" + fn), ...rate], [ts('a.ts', 'export const keep = 1;\n'), ts('b.ts', "import { rate } from './slow.js';\n" + fn), ...rate], new Map());
    const moved = r.changes.find(c => c.name === 'total' && c.rename);
    expect(moved?.rename?.nameOnlyAtDeclaration).toBe(false);
  });

  it('is true only when the new name appears once in a same-file rename', async () => {
    const plain = await assembleSurfaceDiff([ts('a.ts', 'export function add(x: number) { return x + 1; }\n')], [ts('a.ts', 'export function sum(x: number) { return x + 1; }\n')], new Map());
    expect(plain.changes.find(c => c.name === 'add')?.rename?.nameOnlyAtDeclaration).toBe(true);
    const api = 'declare const api: Record<string, (x: number) => number>;\n';
    const used = await assembleSurfaceDiff([ts('a.ts', api + 'export function add(x: number) { return api.add(x); }\n')], [ts('a.ts', api + 'export function sum(x: number) { return api.sum(x); }\n')], new Map());
    const c = used.changes.find(x => x.name === 'add');
    if (c?.rename) expect(c.rename.nameOnlyAtDeclaration).toBe(false);
    else expect(c?.changeKind).toBe('removed');
  });
});
