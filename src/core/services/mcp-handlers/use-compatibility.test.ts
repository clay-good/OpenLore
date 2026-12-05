/**
 * The hand-back rule's evidence: does each known use fit the new declaration?
 * (change: make-stop-quiet-and-fast, task 2.1.)
 *
 * The end-to-end cases build a real call graph over real file contents, so the verdict is proven
 * against the extractor that the stop hook will actually run, not against a hand-made graph.
 */
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkKnownUses, judgeUses, typeChanged, MAX_USE_FILES, type ChangedExportUses } from './use-compatibility.js';

async function repo(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'ol-usecompat-'));
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
  return root;
}

const change = (over: Partial<ChangedExportUses> = {}): ChangedExportUses => ({
  name: 'greet', file: 'src/api.ts', changeKind: 'signature',
  before: 'export function greet(name: string): string',
  after: 'export function greet(name: string, loud: boolean): string',
  uses: [{ file: 'src/caller.ts', via: 'call' }],
  ...over,
});

describe('typeChanged', () => {
  it('is false when only the parameter list grows', () => {
    expect(typeChanged('function f(a: string): void', 'function f(a: string, b: string): void', 'TypeScript')).toBe(false);
  });

  it('is true when a parameter type changes', () => {
    expect(typeChanged('function f(a: string): void', 'function f(a: number): void', 'TypeScript')).toBe(true);
  });

  it('is true when the return type changes', () => {
    expect(typeChanged('function f(a: string): void', 'function f(a: string): number', 'TypeScript')).toBe(true);
  });

  it('is true when either side is missing or unparsable', () => {
    expect(typeChanged(undefined, 'function f(a: string): void', 'TypeScript')).toBe(true);
    expect(typeChanged('export const f', 'export const g', 'TypeScript')).toBe(true);
  });
});

describe('judgeUses without a graph', () => {
  it('calls every use of a removed export incompatible', () => {
    const v = judgeUses(change({ changeKind: 'removed', uses: [{ file: 'src/a.ts' }, { file: 'src/b.ts' }] }), undefined, new Set());
    expect(v.incompatible.map(u => u.file)).toEqual(['src/a.ts', 'src/b.ts']);
    expect(v.incompatible[0].detail).toContain('removed');
    expect(v.unchecked).toEqual([]);
  });

  it('calls every use of a renamed export incompatible, naming the rename', () => {
    const v = judgeUses(change({ changeKind: 'renamed' }), undefined, new Set());
    expect(v.incompatible[0].detail).toContain('renamed');
  });

  it('calls every use of an unexported symbol incompatible', () => {
    const v = judgeUses(change({ changeKind: 'visibility-reduced' }), undefined, new Set());
    expect(v.incompatible[0].detail).toContain('stopped exporting');
  });

  it('leaves a surviving declaration unchecked when the tree could not be read', () => {
    const v = judgeUses(change(), undefined, new Set());
    expect(v.incompatible).toEqual([]);
    expect(v.unchecked[0].detail).toContain('could not be re-read');
  });

  it('leaves a kind the arity rule does not weigh unchecked, never fitting', () => {
    const v = judgeUses(change({ changeKind: 'added' }), undefined, new Set(['src/caller.ts']));
    expect([v.fits, v.incompatible.length]).toEqual([0, 0]);
    expect(v.unchecked[0].detail).toContain('is not checked against an argument count');
  });

  it('claims nothing about an export with no known use', () => {
    expect(judgeUses(change({ uses: [] }), undefined, new Set())).toEqual({ incompatible: [], unchecked: [], fits: 0 });
  });
});

describe('checkKnownUses over the working tree', () => {
  it('a caller still on the old shape is incompatible, and names its line', async () => {
    const root = await repo({
      'src/api.ts': 'export function greet(name: string, loud: boolean): string {\n  return loud ? name : name;\n}\n',
      'src/caller.ts': "import { greet } from './api.js';\n\nexport function go(): string {\n  return greet('a');\n}\n",
    });
    const v = (await checkKnownUses(root, [change()])).get('src/api.ts::greet')!;
    expect(v.fits).toBe(0);
    expect(v.unchecked).toEqual([]);
    expect(v.incompatible).toHaveLength(1);
    expect(v.incompatible[0].file).toBe('src/caller.ts');
    expect(v.incompatible[0].line).toBe(4);
    expect(v.incompatible[0].detail).toContain('supplies 1 argument(s) to greet, whose new arity is 2');
  });

  it('an updated caller fits, so nothing is incompatible or unchecked', async () => {
    const root = await repo({
      'src/api.ts': 'export function greet(name: string, loud: boolean): string {\n  return loud ? name : name;\n}\n',
      'src/caller.ts': "import { greet } from './api.js';\n\nexport function go(): string {\n  return greet('a', true);\n}\n",
    });
    const v = (await checkKnownUses(root, [change()])).get('src/api.ts::greet')!;
    expect([v.fits, v.incompatible.length, v.unchecked.length]).toEqual([1, 0, 0]);
  });

  it('a spread call is unchecked, never incompatible', async () => {
    const root = await repo({
      'src/api.ts': 'export function greet(name: string, loud: boolean): string {\n  return loud ? name : name;\n}\n',
      'src/caller.ts': "import { greet } from './api.js';\n\nexport function go(args: [string, boolean]): string {\n  return greet(...args);\n}\n",
    });
    const v = (await checkKnownUses(root, [change()])).get('src/api.ts::greet')!;
    expect(v.incompatible).toEqual([]);
    expect(v.unchecked).toHaveLength(1);
    expect(v.unchecked[0].detail).toContain('spread arguments');
  });

  it('a changed parameter type leaves every use unchecked, even where the count fits', async () => {
    const root = await repo({
      'src/api.ts': 'export function greet(name: number): string {\n  return String(name);\n}\n',
      'src/caller.ts': "import { greet } from './api.js';\n\nexport function go(): string {\n  return greet(1);\n}\n",
    });
    const v = (await checkKnownUses(root, [change({
      before: 'export function greet(name: string): string',
      after: 'export function greet(name: number): string',
    })])).get('src/api.ts::greet')!;
    expect([v.fits, v.incompatible.length]).toEqual([0, 0]);
    expect(v.unchecked[0].detail).toContain('type of greet changed');
  });

  it('an optional new parameter has no exact arity, so uses are unchecked', async () => {
    const root = await repo({
      'src/api.ts': 'export function greet(name: string, loud?: boolean): string {\n  return loud ? name : name;\n}\n',
      'src/caller.ts': "import { greet } from './api.js';\n\nexport function go(): string {\n  return greet('a');\n}\n",
    });
    const v = (await checkKnownUses(root, [change({ after: 'export function greet(name: string, loud?: boolean): string' })])).get('src/api.ts::greet')!;
    expect(v.incompatible).toEqual([]);
    expect(v.unchecked[0].detail).toContain('no exact argument count');
  });

  it('a using file with no attributable call is unchecked', async () => {
    const root = await repo({
      'src/api.ts': 'export function greet(name: string, loud: boolean): string {\n  return loud ? name : name;\n}\n',
      'src/caller.ts': "export { greet } from './api.js';\n",
    });
    const v = (await checkKnownUses(root, [change({ uses: [{ file: 'src/caller.ts', via: 'import' }] })])).get('src/api.ts::greet')!;
    expect(v.incompatible).toEqual([]);
    expect(v.unchecked[0].detail).toContain('no call to greet could be attributed');
  });

  it('a using file that is missing is unchecked, not compatible', async () => {
    const root = await repo({
      'src/api.ts': 'export function greet(name: string, loud: boolean): string {\n  return loud ? name : name;\n}\n',
    });
    const v = (await checkKnownUses(root, [change()])).get('src/api.ts::greet')!;
    expect(v.incompatible).toEqual([]);
    expect(v.unchecked[0].detail).toContain('not re-read');
  });

  it('a missing declaration file leaves its uses unchecked', async () => {
    const root = await repo({ 'src/caller.ts': "import { greet } from './api.js';\nexport const x = greet('a');\n" });
    const v = (await checkKnownUses(root, [change()])).get('src/api.ts::greet')!;
    expect(v.incompatible).toEqual([]);
    expect(v.unchecked[0].detail).toContain('could not be read from the working tree');
  });

  it('reads the declaration files first, so a wide use set never crowds one out', async () => {
    const files: Record<string, string> = {
      'src/api.ts': 'export function greet(name: string, loud: boolean): string {\n  return loud ? name : name;\n}\n',
    };
    const uses = Array.from({ length: MAX_USE_FILES + 20 }, (_, i) => `src/c${i}.ts`);
    for (const u of uses) files[u] = `import { greet } from './api.js';\nexport function u${u.replace(/\W/g, '')}(): string { return greet('a'); }\n`;
    const root = await repo(files);
    const v = (await checkKnownUses(root, [change({ uses: uses.map(file => ({ file, via: 'call' })) })])).get('src/api.ts::greet')!;
    // The declaration was read, so the arity is known: the files read are incompatible, the rest
    // are named unchecked — never silently compatible.
    expect(v.incompatible.length).toBeGreaterThan(0);
    expect(v.incompatibleTotal! + v.uncheckedTotal!).toBe(uses.length);
  }, 60_000);

  it('judges several changed exports from one build', async () => {
    const root = await repo({
      'src/api.ts': 'export function greet(name: string, loud: boolean): string {\n  return loud ? name : name;\n}\n',
      'src/other.ts': 'export function wave(a: string, b: string): string {\n  return a + b;\n}\n',
      'src/caller.ts': "import { greet } from './api.js';\nimport { wave } from './other.js';\n\nexport function go(): string {\n  return greet('a', true) + wave('a', 'b');\n}\n",
    });
    const map = await checkKnownUses(root, [
      change(),
      change({ name: 'wave', file: 'src/other.ts', before: 'export function wave(a: string): string', after: 'export function wave(a: string, b: string): string' }),
    ]);
    expect(map.get('src/api.ts::greet')!.fits).toBe(1);
    expect(map.get('src/other.ts::wave')!.fits).toBe(1);
  });
});
