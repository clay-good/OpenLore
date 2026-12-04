/**
 * The second source for absence in the list answers (change: fix-unproven-absence-verdicts).
 *
 * A function with no caller in the graph can still be used: a table, a registry or another
 * language names it where the extractor drew no edge. `find_dead_code` must not rate it high, and
 * the leaf and low-risk lists must not call it unreachable or safe to change. A name found only in
 * its declaration and a comment stays high. Drives the real handlers over real repositories.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OPENLORE_DIR, OPENLORE_ANALYSIS_SUBDIR, ARTIFACT_LLM_CONTEXT, ARTIFACT_DEPENDENCY_GRAPH } from '../../../constants.js';
import { handleFindDeadCode } from './reachability.js';
import { handleGetLeafFunctions, handleGetLowRiskRefactorCandidates } from './graph.js';
import type { FunctionNode } from '../../analyzer/call-graph.js';

let root: string;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'ol-absence-lists-')); });
afterEach(async () => { await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });

/** A node whose span is its real line range in `text`. */
function node(file: string, name: string, text: string, startLine: number, endLine: number): FunctionNode {
  const lines = text.split('\n');
  const before = (line: number) => lines.slice(0, line - 1).reduce((sum, l) => sum + l.length + 1, 0);
  return {
    id: `${file}::${name}`, name, filePath: file, isAsync: false, language: 'TypeScript',
    startIndex: before(startLine), endIndex: before(endLine) + lines[endLine - 1].length,
    fanIn: 0, fanOut: 0, startLine, endLine,
  };
}

async function setup(files: Record<string, string>, nodes: FunctionNode[], opts: { git?: boolean } = {}): Promise<void> {
  if (opts.git !== false) execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'ignore' });
  for (const [file, text] of Object.entries(files)) {
    await mkdir(join(root, file, '..'), { recursive: true });
    await writeFile(join(root, file), text);
  }
  const dir = join(root, OPENLORE_DIR, OPENLORE_ANALYSIS_SUBDIR);
  await mkdir(dir, { recursive: true });
  const callGraph = { nodes, edges: [], classes: [], inheritanceEdges: [], hubFunctions: [], entryPoints: [], layerViolations: [],
    stats: { totalNodes: nodes.length, totalEdges: 0, avgFanIn: 0, avgFanOut: 0 } };
  await writeFile(join(dir, ARTIFACT_LLM_CONTEXT), JSON.stringify({ callGraph }), 'utf-8');
  // A dependency graph that names no candidate, so the ladder can reach `high`.
  await writeFile(join(dir, ARTIFACT_DEPENDENCY_GRAPH), JSON.stringify({
    nodes: [{ id: 'a', file: { path: 'other/a.ts' } }, { id: 'b', file: { path: 'other/b.ts' } }],
    edges: [{ source: 'a', target: 'b', importedNames: ['SomethingElse'] }],
  }), 'utf-8');
}

const HANDLERS = [
  'export function onOrder(): void {', // 1
  '  return;',                         // 2
  '}',                                 // 3
  'export function unused(): void {',  // 4
  '  // unused does nothing yet',      // 5
  '}',                                 // 6
].join('\n');
// A table the extractor draws no edge for: the use of `onOrder` is real, the graph has no caller.
// A comment elsewhere that names `unused` is not a use.
const TABLE = "import { onOrder } from './handlers';\n// unused is kept for later\nexport const table = { order: onOrder };\n";

async function usedAndUnused(opts: { git?: boolean } = {}): Promise<void> {
  await setup({ 'src/handlers.ts': HANDLERS, 'src/table.ts': TABLE },
    [node('src/handlers.ts', 'onOrder', HANDLERS, 1, 3), node('src/handlers.ts', 'unused', HANDLERS, 4, 6)], opts);
}

type DeadResult = {
  candidateDead: Array<{ name: string; confidence: string; reason: string }>;
  confidenceBoundary: { complete: boolean; knownUnknowable?: Array<{ kind: string; count: number }> };
};
const dead = async () => (await handleFindDeadCode({ directory: root })) as DeadResult;

describe('find_dead_code needs a second source for high confidence', () => {
  it('rates a callerless function with a use the graph does not explain low, and names the use', async () => {
    await usedAndUnused();
    const r = await dead();
    const by = Object.fromEntries(r.candidateDead.map(c => [c.name, c]));
    expect(by.onOrder.confidence).toBe('low');
    expect(by.onOrder.reason).toContain('src/table.ts:3');
    expect(r.confidenceBoundary.complete).toBe(false);
    expect(r.confidenceBoundary.knownUnknowable).toContainEqual(expect.objectContaining({ kind: 'unexplained-uses', count: 1 }));
  });

  it('keeps a function named only in its declaration and a comment high', async () => {
    await usedAndUnused();
    const by = Object.fromEntries((await dead()).candidateDead.map(c => [c.name, c]));
    expect(by.unused.confidence).toBe('high');
  });

  it('does not count another function of the same name as a use', async () => {
    const a = 'export function helper(): void {\n  return;\n}\n';
    const b = 'export function helper(): number {\n  return 1;\n}\n';
    await setup({ 'src/a.ts': a, 'src/b.ts': b },
      [node('src/a.ts', 'helper', a, 1, 3), node('src/b.ts', 'helper', b, 1, 3)]);
    const r = await dead();
    expect(r.candidateDead.filter(c => c.name === 'helper').map(c => c.confidence)).toEqual(['high', 'high']);
  });

  it('rates nothing high when the search cannot run, and says why', async () => {
    await usedAndUnused({ git: false });
    const r = await dead();
    expect(r.candidateDead.filter(c => c.confidence === 'high')).toEqual([]);
    expect(r.candidateDead.find(c => c.name === 'unused')?.reason).toMatch(/could not be ruled out/);
    expect(r.confidenceBoundary.complete).toBe(false);
  });
});

describe('the leaf and low-risk lists need a second source', () => {
  it('does not call a used leaf unreachable or safe to delete', async () => {
    await usedAndUnused();
    const r = await handleGetLeafFunctions(root) as { leaves: Array<{ name: string; refactorAdvice: string }> };
    const by = Object.fromEntries(r.leaves.map(l => [l.name, l.refactorAdvice]));
    expect(by.onOrder).not.toMatch(/unreachable|safe to delete/i);
    expect(by.onOrder).toContain('src/table.ts:3');
    expect(by.unused).toMatch(/safe to delete/);
  });

  it('does not call a used function safe to rename', async () => {
    await usedAndUnused();
    const r = await handleGetLowRiskRefactorCandidates(root) as { candidates: Array<{ name: string; rationale: string }> };
    const by = Object.fromEntries(r.candidates.map(c => [c.name, c.rationale]));
    expect(by.onOrder).not.toMatch(/safe to rename/);
    expect(by.onOrder).toContain('src/table.ts:3');
    expect(by.unused).toMatch(/safe to rename/);
  });

  it('claims neither when the search cannot run', async () => {
    await usedAndUnused({ git: false });
    const leaves = await handleGetLeafFunctions(root) as { leaves: Array<{ refactorAdvice: string }> };
    for (const l of leaves.leaves) expect(l.refactorAdvice).not.toMatch(/safe to delete/);
    const low = await handleGetLowRiskRefactorCandidates(root) as { candidates: Array<{ rationale: string }> };
    for (const c of low.candidates) expect(c.rationale).not.toMatch(/safe to rename/);
  });
});
