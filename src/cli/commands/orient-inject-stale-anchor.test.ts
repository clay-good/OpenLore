/**
 * Trust bar (ROADMAP "Fix first"): a backticked name that does not resolve reads as "no such code".
 * That holds only while the index is current; a stale index says so instead of staying silent.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const state = vi.hoisted(() => ({ stale: undefined as undefined | { indexCommit: string; filesChangedSince: number; detail: string } }));
vi.mock('../../core/services/mcp-handlers/orient.js', () => ({
  handleOrient: vi.fn(async () => ({ relevantFunctions: [{ name: 'somethingElse', filePath: 'src/x.ts' }], relevantFiles: ['src/x.ts'], callPaths: [] })),
}));
vi.mock('../../core/services/mcp-handlers/confidence-boundary.js', async (orig) => ({
  ...(await orig() as object),
  computeStaleness: vi.fn(async () => state.stale),
}));

import { buildInjection, staleAnchorLine } from './orient-inject.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ol-stale-anchor-'));
  mkdirSync(join(dir, '.openlore', 'analysis'), { recursive: true });
  writeFileSync(join(dir, '.openlore', 'analysis', 'llm-context.json'), '{}');
});
afterEach(() => { state.stale = undefined; rmSync(dir, { recursive: true, force: true }); });

describe('an unresolved name against a stale index', () => {
  it('is said to be possibly new, naming the staleness', async () => {
    state.stale = { indexCommit: 'abc1234', filesChangedSince: 3, detail: '3 source files changed since abc1234' };
    const out = await buildInjection(dir, 'fix `newHelper` please', undefined, undefined, false);
    expect(out).toBe(staleAnchorLine(['newHelper'], '3 source files changed since abc1234'));
    expect(out).toContain('`newHelper` did not resolve, but the index is behind the working tree (3 source files changed since abc1234)');
  });

  it('stays silent while the index is current', async () => {
    expect(await buildInjection(dir, 'fix `newHelper` please', undefined, undefined, false)).toBe('');
  });

  it('keeps a name on one line', () => {
    expect(staleAnchorLine(['a\nb', 'c', 'd', 'e'], 'x\ny')).toBe('[OpenLore] `a b`, `c`, `d` and 1 more did not resolve, but the index is behind the working tree (x y): the code may exist. Search for it, or run `openlore analyze`.');
  });
});
