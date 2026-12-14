import { describe, expect, it } from 'vitest';
import ts from 'typescript';
import { declaredNamePosition, rootCompilerOptions } from './ts-oracle.js';

const sf = (text: string) => ts.createSourceFile('a.ts', text, ts.ScriptTarget.Latest, true);
/** The span from the first `from` to the end of the text. */
const span = (text: string, name: string, from: string) => ({ name, startIndex: text.indexOf(from), endIndex: text.length });

describe('declaredNamePosition', () => {
  it('finds the declared name, not an earlier parameter of the same name (round 1 review)', () => {
    // The span starts at the arrow, after the name: a text match finds the parameter first.
    const text = 'const run = (run: number) => run;';
    expect(declaredNamePosition(sf(text), span(text, 'run', '('))).toBe(6);
    const decorated = '@log(run) function run() {}';
    expect(declaredNamePosition(sf(decorated), span(decorated, 'run', '@log'))).toBe(decorated.indexOf('run()'));
  });
  it('finds a method, an accessor, a property and an object member', () => {
    const text = 'class K { get size() { return 1; } add = () => 0; m() { const o = { f() {} }; } }';
    expect(declaredNamePosition(sf(text), span(text, 'size', 'get size'))).toBe(text.indexOf('size'));
    expect(declaredNamePosition(sf(text), span(text, 'add', 'add ='))).toBe(text.indexOf('add'));
    expect(declaredNamePosition(sf(text), span(text, 'f', 'f()'))).toBe(text.indexOf('f()'));
  });
  it('finds the variable an arrow is assigned to, when the span starts at the arrow', () => {
    const text = 'export const square = (x: number) => x * x;';
    expect(declaredNamePosition(sf(text), span(text, 'square', '(x'))).toBe(text.indexOf('square'));
  });
  it('is -1 when the name is only used, not declared, in the span', () => {
    const text = 'function a() { return b(); }';
    expect(declaredNamePosition(sf(text), span(text, 'b', 'function'))).toBe(-1);
  });
});

describe('rootCompilerOptions', () => {
  it('refuses a root tsconfig that only lists project references (round 2 review)', async () => {
    const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const dir = mkdtempSync(join(tmpdir(), 'olts-'));
    try {
      writeFileSync(join(dir, 'tsconfig.json'), '{"files": [], "references": [{"path": "./tsconfig.app.json"}]}');
      expect(() => rootCompilerOptions(dir)).toThrow(/project references/);
      writeFileSync(join(dir, 'tsconfig.json'), '{"compilerOptions": {"strict": true}}');
      expect(rootCompilerOptions(dir).strict).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
