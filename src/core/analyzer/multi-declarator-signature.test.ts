/**
 * One `const a = …, b = …;` statement declares two functions, and tree-sitter captures the WHOLE
 * statement for each declarator (change: parse-clients-and-types-from-syntax, adversarial round).
 */

import { describe, it, expect } from 'vitest';
import { extractFileWithContentHashes } from './call-graph.js';
import { classifySignatureChange } from './public-surface.js';

async function signatures(content: string): Promise<Map<string, string | undefined>> {
  const r = await extractFileWithContentHashes({ path: 'src/t.ts', content, language: 'TypeScript' });
  return new Map((r?.nodes ?? []).map(n => [n.id, n.signature]));
}

describe('a multi-declarator function statement', () => {
  it('gives each declarator its own parameter list, so a removed parameter is a change', async () => {
    // Every declarator stored the FIRST one's text, identical on both sides of the diff, so a
    // removed parameter of `g` was classified as no change at all — silence, where the whole
    // declaration being stored at least differed and was reported unprovable.
    const before = await signatures('export const f = (a: number) => a, g = (b: string, c: string) => b + c;\n');
    const after = await signatures('export const f = (a: number) => a, g = (b: string) => b;\n');
    expect(before.get('src/t.ts::f')).toBe('const f = (a: number)');
    expect(before.get('src/t.ts::g')).toBe('const g = (b: string, c: string)');
    expect(after.get('src/t.ts::g')).toBe('const g = (b: string)');
    expect(after.get('src/t.ts::f')).toBe(before.get('src/t.ts::f'));

    const verdict = classifySignatureChange(before.get('src/t.ts::g')!, after.get('src/t.ts::g')!, 'TypeScript');
    expect(verdict.class).toBe('breaking');
    expect(verdict.ruleCodes).toContain('param-removed');
  });

  it('leaves a single-declarator statement reading its whole declaration', async () => {
    const one = await signatures('export const only = (a: number): number => a + 1;\n');
    expect(one.get('src/t.ts::only')).toBe('const only = (a: number): number');
  });
});
