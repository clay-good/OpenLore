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
import { bindsWithoutUsing, checkKnownUses, judgeUses, typeChanged, MAX_USE_FILES, type ChangedExportUses } from './use-compatibility.js';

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

  it('a file that re-exports the symbol and never calls it is not a use at all', async () => {
    const root = await repo({
      'src/api.ts': 'export function greet(name: string, loud: boolean): string {\n  return loud ? name : name;\n}\n',
      'src/caller.ts': "export { greet } from './api.js';\n",
    });
    const v = (await checkKnownUses(root, [change({ uses: [{ file: 'src/caller.ts', via: 'import' }] })])).get('src/api.ts::greet')!;
    // A barrel passes no argument, so the new arity cannot break it. Calling it unchecked forced a
    // `decide` hand-back on a change whose every caller was updated (round 2 review).
    expect([v.incompatible, v.unchecked, v.fits]).toEqual([[], [], 0]);
  });

  it('a file that names the symbol in a call it cannot place is unchecked', async () => {
    const root = await repo({
      'src/api.ts': 'export function greet(name: string, loud: boolean): string {\n  return loud ? name : name;\n}\n',
      // The call is there, by name, on an object the resolver cannot follow: an edge to an
      // external node of that name, which is NOT proof that the file passes no argument.
      'src/caller.ts': "export function go(mod: Record<string, (s: string) => string>): string {\n  return mod.greet('x');\n}\n",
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

  it('stops at the byte budget, naming the rest unchecked and never fitting', async () => {
    // One consumer past the per-file cap, and enough bytes to pass the whole-check budget: the
    // uses it could not read must be named, so the stop still holds for them.
    const filler = `\nexport const pad = '${'x'.repeat(300 * 1024)}';\n`;
    const files: Record<string, string> = {
      'src/api.ts': 'export function greet(name: string, loud: boolean): string {\n  return loud ? name : name;\n}\n',
      'src/big.ts': `import { greet } from './api.js';\nexport const b = (): string => greet('a', true);${filler}`,
    };
    const uses = ['src/big.ts'];
    for (let i = 0; i < 8; i++) {
      const f = `src/c${i}.ts`;
      files[f] = `import { greet } from './api.js';\nexport const c${i} = (): string => greet('a', true);${filler}`;
      uses.push(f);
    }
    const root = await repo(files);
    const v = (await checkKnownUses(root, [change({ uses: uses.map(file => ({ file, via: 'call' })) })])).get('src/api.ts::greet')!;
    // Every use is accounted for: the ones read fit, the ones past the budget are named unchecked.
    const total = (v.incompatibleTotal ?? v.incompatible.length) + (v.uncheckedTotal ?? v.unchecked.length) + v.fits;
    expect(total).toBe(uses.length);
    expect((v.uncheckedTotal ?? v.unchecked.length)).toBeGreaterThan(0);
    expect(v.unchecked.some(u => u.detail.includes('not re-read'))).toBe(true);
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

describe('a census is a lower bound (round 2 review)', () => {
  it('a call known only by name, with an arity the new declaration refuses, is unchecked', async () => {
    const root = await repo({
      'src/api.ts': 'export function greet(name: string, loud: boolean): string {\n  return loud ? name : name;\n}\n',
      'src/caller.ts': "import { greet } from './api.js';\n\nexport function go(): string {\n  return greet('a', true);\n}\n",
    });
    // One static caller, updated. A second caller reached the symbol through a dynamic import, so
    // the census never listed it: on `fits` alone the whole break was cleared and never handed back.
    const map = await checkKnownUses(root, [change({
      uses: [{ file: 'src/caller.ts', via: 'call' }],
      nameOnlyCalls: [{ file: 'src/dyn.ts', line: 3, argCount: 1 }],
    })]);
    const v = map.get('src/api.ts::greet')!;
    expect([v.fits, v.incompatible]).toEqual([1, []]);
    expect(v.unchecked).toEqual([{ file: 'src/dyn.ts', line: 3, detail: expect.stringContaining('by name only supplies 1 argument(s)') }]);
  });

  it('a call known only by name whose arity fits says nothing: a same-named call is not evidence', async () => {
    const root = await repo({
      'src/api.ts': 'export function greet(name: string, loud: boolean): string {\n  return loud ? name : name;\n}\n',
      'src/caller.ts': "import { greet } from './api.js';\n\nexport function go(): string {\n  return greet('a', true);\n}\n",
    });
    const map = await checkKnownUses(root, [change({
      uses: [{ file: 'src/caller.ts', via: 'call' }],
      nameOnlyCalls: [{ file: 'src/elsewhere.ts', line: 9, argCount: 2 }, { file: 'src/spread.ts', argCount: 1, argCountLowerBound: true }],
    })]);
    const v = map.get('src/api.ts::greet')!;
    expect([v.fits, v.incompatible, v.unchecked]).toEqual([1, [], []]);
  });
});

describe('a file that only binds the symbol (round 3 review)', () => {
  // Each shape here was PROVEN silent when the graph decided this: no edge of the symbol's name
  // exists, yet the file really does pass arguments to it. A silent one is a real break the stop
  // never mentions, which is the worst thing this change could do.
  const decl = 'export function greet(name: string, loud: boolean): string {\n  return loud ? name : name;\n}\n';
  const shapes: Array<[string, string]> = [
    ['a local alias', "import { greet } from './api.js';\nconst f = greet;\nexport const out = f('x');\n"],
    ['a class field', "import { greet } from './api.js';\nexport class C {\n  g = greet;\n  run(): string { return this.g('x'); }\n}\n"],
    ['a renamed dynamic-import binding', "export async function go(): Promise<string> {\n  const { greet: g } = await import('./api.js');\n  return g('x');\n}\n"],
    ['a file that does not parse', "import { greet } from './api.js';\nexport function go( {\n  return greet('x');\n"],
    ['a call through a value the resolver cannot follow', "import { greet } from './api.js';\nexport function go(m: Record<string, typeof greet>): string {\n  return m.greet('x');\n}\n"],
  ];
  for (const [what, content] of shapes) {
    it(`is a use, not a binding: ${what}`, async () => {
      const root = await repo({ 'src/api.ts': decl, 'src/caller.ts': content });
      const v = (await checkKnownUses(root, [change({ uses: [{ file: 'src/caller.ts', via: 'import' }] })])).get('src/api.ts::greet')!;
      expect(v.incompatible.length + v.unchecked.length, `${what} was dropped: the stop would say nothing`).toBeGreaterThan(0);
    });
  }

  it('names only what the text proves is a binding', () => {
    // A re-export clause, single and multi-line, and a Python import: a binding.
    expect(bindsWithoutUsing("export { greet } from './api.js';\n", 'greet')).toBe(true);
    expect(bindsWithoutUsing("export {\n  greet,\n  other,\n} from './api.js';\n", 'greet')).toBe(true);
    expect(bindsWithoutUsing('from api import greet\n', 'greet')).toBe(true);
    expect(bindsWithoutUsing("import { greet } from './api.js';\n", 'greet')).toBe(true);
    // A name that never appears cannot be used.
    expect(bindsWithoutUsing("export const x = 1;\n", 'greet')).toBe(true);
    // A declaration is not a clause: its body must still be read.
    expect(bindsWithoutUsing("export function go() {\n  return greet('x');\n}\n", 'greet')).toBe(false);
    // A use of the bare name outside any clause, even with no call.
    expect(bindsWithoutUsing("import { greet } from './api.js';\nexport const f = greet;\n", 'greet')).toBe(false);
    // A longer identifier that merely contains the name is not the name.
    expect(bindsWithoutUsing("export const greeting = greeter();\n", 'greet')).toBe(true);
  });
});

describe('a binding statement is proved, not assumed (round 4 review)', () => {
  // Each line here was PROVEN to silence a real break when the rule excused the rest of any line
  // that merely began with `import`. The name must survive the removal of the binding statements.
  const cases: Array<[string, string, boolean]> = [
    // A real binding: the only thing the rule may drop.
    ["export { greet } from './api.js';\n", 'a re-export clause', true],
    ["export {\n  greet,\n  other,\n} from './api.js';\n", 'a multi-line re-export clause', true],
    ["export * from './api.js';\nexport * as api from './api.js';\n", 'a star re-export', true],
    ["import { greet } from './api.js';\n", 'a plain re-import', true],
    ['from api import greet\n', 'a Python import', true],
    ['from api import (\n    greet,\n    other,\n)\n', 'a parenthesised Python import', true],
    // Every one of these is a use.
    ['import os\nf = greet\nprint(os, f("a", "b", "c"))\n', 'a bare import before a local alias', false],
    ['import Foundation\nlet f = greet\nlet out = f("a", "b", "c")\n', 'a Swift import before a local alias', false],
    ["import { greet } from './api.js'; const f = greet; export const out = f('a');\n", 'a statement joined by a semicolon', false],
    ['import{greet}from"./api.js";const f=greet;export const out=f("a");\n', 'a minified module on one line', false],
    ["import { greet } from './api.js';\nimport.meta.env;\nconst f = greet;\nexport const out = f('a');\n", 'import.meta before a local alias', false],
    ["import('./api.js').then(m => m.greet('a'));\n", 'a dynamic import at the start of a line', false],
    ['import os\n# one\n# two\n# three\n# four\n# five\n# six\n# seven\nx = greet("a")\n', 'a call past the old span cap', false],
    // Removing a clause may never reach across a statement into the code beside it.
    ["import a from 'x';\ngreet;\nimport b from 'y';\n", 'a bare use between two imports', false],
    ["import { a } from 'x';\ngreet;\nimport { b } from 'y';\n", 'a bare use between two brace clauses', false],
  ];
  for (const [text, what, binding] of cases) {
    it(`${binding ? 'is a binding' : 'is a use'}: ${what}`, () => {
      expect(bindsWithoutUsing(text, 'greet')).toBe(binding);
    });
  }

  it('is a use end to end: a bare import before a local alias', async () => {
    const root = await repo({
      'src/api.py': 'def greet(name, loud):\n    return name if loud else name\n',
      'src/caller.py': 'import os\nf = greet\nprint(os, f("a", "b", "c"))\n',
    });
    const v = (await checkKnownUses(root, [change({
      name: 'greet', file: 'src/api.py',
      before: 'def greet(name)', after: 'def greet(name, loud)',
      uses: [{ file: 'src/caller.py', via: 'import' }],
    })])).get('src/api.py::greet')!;
    expect(v.incompatible.length + v.unchecked.length, 'the stop would say nothing').toBeGreaterThan(0);
  });
});
