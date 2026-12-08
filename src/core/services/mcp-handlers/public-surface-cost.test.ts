/**
 * Reading a declaration must not cost the file for every name read.
 *
 * The declaration reader this change added answered three questions per compared symbol by
 * scanning the whole file again: the blanked copy and its depth map, the statement's start, and
 * the set of names the file declares at top level. One file of N exports therefore cost O(N·file)
 * — measured on one file of identical exports, 2,000 declarations went from 1.1 s to 11 s and
 * 5,000 to 65 s, so certifying a repository's own barrel file stalled.
 *
 * This asserts the PROPERTY — cost grows about linearly, not quadratically — the way the
 * extractor budget suite does. Quadrupling the input quadruples a linear scan and multiplies a
 * quadratic one by sixteen, so the ratio separates them on a loaded CI box where an absolute
 * budget flakes.
 */

import { describe, it, expect } from 'vitest';
import { assembleSurfaceDiff } from './public-surface.js';

const ts = (path: string, content: string) => ({ path, content, language: 'TypeScript' }) as never;

async function costOf(n: number): Promise<number> {
  const body = `${Array.from({ length: n }, (_, i) => `export function f${i}(a: string): void {}`).join('\n')}\n`;
  const files = [ts('a.ts', body)] as never;
  const started = Date.now();
  await assembleSurfaceDiff(files, files, new Map() as never);
  return Date.now() - started;
}

describe('the cost of reading one file of many exports', () => {
  it('grows about linearly in the number of declarations', async () => {
    await costOf(200); // warm the parser and the grammars, so neither measurement pays for them
    const small = await costOf(1000);
    const large = await costOf(4000);
    // Four times the input. Linear measured ~6x here (a fixed cost is in both); the quadratic form
    // this guards against measured ~12x. Eight separates them and leaves room for a slow box.
    expect(large / Math.max(small, 1)).toBeLessThan(8);
  }, 300_000);
});
