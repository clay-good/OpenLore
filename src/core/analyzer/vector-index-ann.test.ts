/**
 * The HNSW index built above ANN_MIN_ROWS must not change what dense search returns.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { VectorIndex, _resetVectorIndexCachesForTesting, _setAnnMinRowsForTesting } from './vector-index.js';
import type { FunctionNode } from './call-graph.js';
import type { Embedder } from './embedding-service.js';

const DIM = 16;
const ROWS = 400;

/** Deterministic unit vector per text, so both builds and the query see the same embeddings. */
function vectorFor(text: string): number[] {
  const bytes = createHash('sha256').update(text).digest();
  const v = Array.from({ length: DIM }, (_, i) => bytes[i] / 255 - 0.5);
  const norm = Math.hypot(...v);
  return v.map(x => x / norm);
}

const embedder = {
  modelName: 'ann-test',
  embed: async (texts: string[]) => texts.map(vectorFor),
} as unknown as Embedder;

const nodes: FunctionNode[] = Array.from({ length: ROWS }, (_, i) => ({
  id: `src/m${i % 20}.ts::fn${i}`,
  name: `fn${i}`,
  filePath: `src/m${i % 20}.ts`,
  language: 'TypeScript',
  isAsync: false,
  startIndex: 0,
  endIndex: 10,
  fanIn: 1,
  fanOut: 1,
}));

async function listIndexColumns(outputDir: string): Promise<string[]> {
  const { connect } = await import('@lancedb/lancedb');
  const db = await connect(join(outputDir, 'vector-index'));
  const table = await db.openTable('functions');
  return (await table.listIndices()).flatMap(i => i.columns);
}

async function buildAndSearch(outputDir: string, minRows: number): Promise<string[]> {
  const previous = _setAnnMinRowsForTesting(minRows);
  try {
    await VectorIndex.build(outputDir, nodes, [], new Set(), new Set(), embedder);
  } finally {
    _setAnnMinRowsForTesting(previous);
  }
  _resetVectorIndexCachesForTesting();
  const results = await VectorIndex.search(outputDir, 'fn42 handler', embedder, { limit: 10, hybrid: false });
  return results.map(r => r.record.id);
}

describe('VectorIndex ANN index', () => {
  const dirs: string[] = [];
  const fresh = async () => {
    const d = await mkdtemp(join(tmpdir(), 'openlore-ann-'));
    dirs.push(d);
    return d;
  };
  afterEach(async () => {
    _resetVectorIndexCachesForTesting();
    await Promise.all(dirs.splice(0).map(d => rm(d, { recursive: true, force: true })));
  });

  it('builds no vector index below the threshold', async () => {
    const dir = await fresh();
    await buildAndSearch(dir, ROWS + 1);
    expect(await listIndexColumns(dir)).not.toContain('vector');
  });

  it('builds a vector index at the threshold and returns the same top-k as the exact scan', async () => {
    const flatDir = await fresh();
    const annDir = await fresh();
    const flat = await buildAndSearch(flatDir, ROWS + 1);
    const ann = await buildAndSearch(annDir, ROWS);

    expect(await listIndexColumns(annDir)).toContain('vector');
    expect(flat).toHaveLength(10);
    expect(ann).toEqual(flat);
  });
});
