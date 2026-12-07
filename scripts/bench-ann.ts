/**
 * bench-ann — measure the HNSW vector index against the exact scan on a REAL index.
 *
 * Reads an existing `vector-index` built by `openlore analyze` with embeddings, copies its table to
 * a temporary directory, and compares the exact (flat) kNN scan with the HNSW index that
 * `VectorIndex.build` creates above ANN_MIN_ROWS, using the same index options and query settings.
 *
 * Query vectors are rows already stored in the index, so no embedding server is needed. Each query
 * row is removed from both result lists before they are compared.
 *
 * The original index is never written. The output is numbers only: no function names, paths, or
 * code, so it can be pasted into an issue for a private repository.
 *
 * Run:  npm run bench:ann -- <project-dir> [--queries 100] [--index <path-to-vector-index-dir>]
 */
import { cpSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ANN_EF_MIN, ANN_REFINE_FACTOR, annIndexOptions } from '../src/core/analyzer/vector-index.js';
import { quietNativeLoggingOnce } from '../src/core/analyzer/lance-logging.js';

const TABLE = 'functions';
/** Fetch sizes: 50 is the hybrid default (limit 10 × 5), 10 is a dense-only `limit: 10`. */
const FETCHES = [10, 50];

function parseArgs(argv: string[]): { indexDir: string; queries: number } {
  let project = '.';
  let indexDir: string | undefined;
  let queries = 100;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--queries') queries = Number(argv[++i]);
    else if (argv[i] === '--index') indexDir = argv[++i];
    else project = argv[i];
  }
  if (!Number.isInteger(queries) || queries < 1) throw new Error('--queries must be a positive integer');
  return { indexDir: resolve(indexDir ?? join(project, '.openlore', 'analysis', 'vector-index')), queries };
}

function percentile(sorted: number[], p: number): number {
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
}

function latency(ms: number[]): string {
  const s = [...ms].sort((a, b) => a - b);
  return `p50 ${percentile(s, 0.5).toFixed(1)} ms, p95 ${percentile(s, 0.95).toFixed(1)} ms`;
}

async function main(): Promise<void> {
  const { indexDir, queries } = parseArgs(process.argv.slice(2));
  const source = join(indexDir, `${TABLE}.lance`);
  if (!existsSync(source)) throw new Error(`No vector index table at ${source}. Run "openlore analyze" with embeddings first.`);

  const work = mkdtempSync(join(tmpdir(), 'openlore-bench-ann-'));
  try {
    console.log('Copying the index table to a temporary directory...');
    cpSync(source, join(work, `${TABLE}.lance`), { recursive: true });

    // Without this, LanceDB logs a deprecation WARN line for every query.
    quietNativeLoggingOnce();
    const { connect } = await import('@lancedb/lancedb');
    const table = await (await connect(work)).openTable(TABLE);
    if (!(await table.schema()).fields.some(f => f.name === 'vector')) {
      throw new Error('The index has no vector column: it was built without embeddings (BM25 only).');
    }
    const rows = await table.countRows('vector IS NOT NULL');
    if (rows < 1000) throw new Error(`Only ${rows} vectors: too few to compare.`);

    // Deterministic, evenly spread sample of stored vectors to use as queries.
    const sample: { id: string; vector: number[] }[] = [];
    const step = Math.floor(rows / queries);
    for (let i = 0; i < queries; i++) {
      const [row] = await table.query().where('vector IS NOT NULL').select(['id', 'vector'])
        .offset(i * step).limit(1).toArray();
      sample.push({ id: String(row.id), vector: Array.from(row.vector as ArrayLike<number>) });
    }
    const dim = sample[0].vector.length;
    console.log(`Rows with vectors: ${rows}, dim ${dim}, queries ${sample.length}`);
    console.log(`Query settings: ef = max(${ANN_EF_MIN}, fetch x ${ANN_REFINE_FACTOR}), refineFactor ${ANN_REFINE_FACTOR}\n`);

    type Run = { ms: number[]; ids: string[][] };
    const run = async (fetch: number, indexed: boolean): Promise<Run> => {
      const result: Run = { ms: [], ids: [] };
      for (const q of sample) {
        let query = table.query().nearestTo(q.vector).distanceType('cosine')
          .ef(Math.max(ANN_EF_MIN, (fetch + 1) * ANN_REFINE_FACTOR)).refineFactor(ANN_REFINE_FACTOR);
        if (!indexed) query = query.bypassVectorIndex();
        const t0 = performance.now();
        const out = await query.select(['id']).limit(fetch + 1).toArray();
        result.ms.push(performance.now() - t0);
        result.ids.push(out.map(r => String(r.id)).filter(id => id !== q.id).slice(0, fetch));
      }
      return result;
    };

    // Warm-up, so the first measured query does not pay file-cache misses.
    await run(10, false);
    const flat = new Map<number, Run>();
    for (const f of FETCHES) flat.set(f, await run(f, false));

    const t0 = performance.now();
    await table.createIndex('vector', await annIndexOptions());
    const buildS = (performance.now() - t0) / 1000;

    console.log(`HNSW index build: ${buildS.toFixed(1)} s\n`);
    for (const f of FETCHES) {
      const ann = await run(f, true);
      const exact = flat.get(f)!;
      let hits = 0;
      let total = 0;
      let identical = 0;
      ann.ids.forEach((ids, i) => {
        const truth = new Set(exact.ids[i]);
        hits += ids.filter(id => truth.has(id)).length;
        total += exact.ids[i].length;
        if (ids.join() === exact.ids[i].join()) identical++;
      });
      console.log(`fetch ${f}:`);
      console.log(`  exact scan : ${latency(exact.ms)}`);
      console.log(`  HNSW index : ${latency(ann.ms)}`);
      console.log(`  recall@${f}  : ${(hits / total).toFixed(4)}  (${identical}/${sample.length} queries with identical ordered results)\n`);
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

main().catch(err => {
  console.error(`bench-ann: ${(err as Error).message}`);
  process.exit(1);
});
