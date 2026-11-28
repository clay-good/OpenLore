/**
 * Spec 13.1 — watch-mode performance regression tests.
 *
 * These cover the freshness/coalescing guarantees without needing a real
 * chokidar watcher, an EdgeStore (call-graph.db), or a LanceDB vector index:
 *   • G1 — primeContextCache makes the next read a HIT (no cold re-parse of
 *          llm-context.json).
 *   • G2 — a burst of N events coalesces to exactly ONE flush / persistence.
 *   • G3 — a batch ≥ BULK_THRESHOLD is reported as a single coalesced refresh.
 *   • G5 — the watcher emits ≤ 1 summary line per batch by default.
 *   • G6 — signatures reflect a just-saved symbol after the flush, on disk.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { McpWatcher } from './mcp-watcher.js';
import {
  REQUIRED_ANALYSIS_ARTIFACTS,
  publishGeneration,
  readCurrentGeneration,
} from '../runtime/analysis-generation.js';
import {
  readCachedContext,
  primeContextCache,
  _resetContextCacheForTesting,
} from './mcp-handlers/utils.js';

let root: string;
let analysisDir: string;
let contextPath: string;

async function writeContext(signatures: unknown[] = []): Promise<void> {
  await writeFile(contextPath, JSON.stringify({ signatures, callGraph: null }, null, 2), 'utf-8');
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'ol-watch-'));
  analysisDir = join(root, '.openlore', 'analysis');
  await mkdir(analysisDir, { recursive: true });
  contextPath = join(analysisDir, 'llm-context.json');
  _resetContextCacheForTesting();
});

afterEach(async () => {
  _resetContextCacheForTesting();
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

/**
 * Windows filesystem work inside a parallel vitest run is several times slower than Linux;
 * the debounced flush genuinely needs longer there. Budgeting for it is not papering over a
 * race - the assertion still fails if the flush never lands.
 */
const UNTIL_BUDGET_MS = process.platform === 'win32' ? 20_000 : 5_000;

/**
 * Wait until `done()` reports the debounced flush has landed.
 *
 * THROWS on timeout. It used to return silently, so a flush that never landed surfaced as a
 * baffling assertion about the CONTENT ("expected undefined to be defined") rather than as
 * the timeout it was - the caller went on to assert against whatever stale snapshot it had.
 * That cost a full investigation to diagnose on Windows, where the timeout actually fires.
 * A test that gives up must say so.
 */
async function until(done: () => boolean | Promise<boolean>, budget = UNTIL_BUDGET_MS): Promise<void> {
  const deadline = Date.now() + budget;
  while (Date.now() < deadline) {
    if (await done()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`until(): condition was still false after ${budget}ms (the flush never landed)`);
}

describe('McpWatcher — Spec 13.1 freshness', () => {
  it('G6: a save patches the just-changed signature into llm-context.json on disk', async () => {
    await writeContext([]);
    await readCachedContext(root); // pre-warm

    const fooAbs = join(root, 'foo.ts');
    await writeFile(fooAbs, 'export function alpha() { return 1; }\n', 'utf-8');

    const watcher = new McpWatcher({ rootPath: root, embed: false });
    await watcher.handleChange(fooAbs);

    const onDisk = JSON.parse(await readFile(contextPath, 'utf-8')) as { signatures: Array<{ path: string; entries: Array<{ name: string }> }> };
    const fooEntry = onDisk.signatures.find((s) => s.path === 'foo.ts');
    expect(fooEntry).toBeDefined();
    expect(fooEntry!.entries.some((e) => e.name === 'alpha')).toBe(true);
  });

  it('G6: a save preserves existing signatures (reads ground truth from disk, not a stale cache)', async () => {
    // Seed an existing entry, then pre-poison the shared read cache with an
    // EMPTY context for this directory. A writer that patched the cached object
    // would drop src/existing.ts; reading disk ground truth preserves it.
    await writeContext([{ path: 'src/existing.ts', entries: [{ name: 'existingFn', signature: '', docstring: '', line: 1, kind: 'function' }] }]);
    await primeContextCache(root, { signatures: [] } as never);

    const fooAbs = join(root, 'src', 'newmod.ts');
    await mkdir(join(root, 'src'), { recursive: true });
    await writeFile(fooAbs, 'export function newFn() { return 42; }\n', 'utf-8');

    const watcher = new McpWatcher({ rootPath: root, embed: false });
    await watcher.handleChange(fooAbs);

    const onDisk = JSON.parse(await readFile(contextPath, 'utf-8')) as { signatures: Array<{ path: string }> };
    const paths = onDisk.signatures.map((s) => s.path);
    expect(paths).toContain('src/existing.ts');
    expect(paths).toContain('src/newmod.ts');
  });

  it('republishes the generation manifest after an incremental rewrite', async () => {
    // The watcher rewrites the SAME artifacts a full analyze publishes. Leaving the
    // manifest untouched would keep the old generation id on new content, so a
    // multi-artifact reader would validate an identity that never moved and label a
    // mixed read `ok`.
    await writeContext([]);
    for (const name of ['repo-structure.json', 'dependency-graph.json', 'fingerprint.json']) {
      await writeFile(join(analysisDir, name), JSON.stringify({ seeded: true }), 'utf-8');
    }
    const before = await publishGeneration(analysisDir, [...REQUIRED_ANALYSIS_ARTIFACTS]);
    expect(before).not.toBeNull();

    const fooAbs = join(root, 'foo.ts');
    await writeFile(fooAbs, 'export function alpha() { return 1; }\n', 'utf-8');
    await new McpWatcher({ rootPath: root, embed: false }).handleChange(fooAbs);

    const after = await readCurrentGeneration(analysisDir, [...REQUIRED_ANALYSIS_ARTIFACTS]);
    expect(after?.compatibility).toBe('manifest');
    expect(after?.generationId).not.toBe(before!.generationId);
    // The republished manifest describes the content that is actually on disk now.
    const contextRecord = after?.artifacts.find(a => a.path === 'llm-context.json');
    const digest = createHash('sha256').update(await readFile(contextPath)).digest('hex');
    expect(contextRecord?.sha256).toBe(digest);
  });

  it('G1: primeContextCache makes the next read a HIT — it returns the in-memory object, not what is on disk', async () => {
    await writeContext([{ path: 'orig.ts', entries: [] }]);
    const cold = await readCachedContext(root);
    expect(cold).not.toBeNull();

    // Prime the cache with a DIFFERENT object WITHOUT touching the file → the
    // on-disk mtime is unchanged, so the entry stays valid. A subsequent read
    // that hit the cache returns the primed object; a read that went to disk
    // would return the original on-disk signatures instead.
    await primeContextCache(root, { signatures: [{ path: 'patched.ts', entries: [{ name: 'beta', signature: '', docstring: '', line: 1, kind: 'function' }] }] } as never);

    const after = await readCachedContext(root);
    const sigs = (after as { signatures: Array<{ path: string }> }).signatures;
    expect(sigs.some((s) => s.path === 'patched.ts')).toBe(true);
    expect(sigs.some((s) => s.path === 'orig.ts')).toBe(false);

    const onDisk = JSON.parse(await readFile(contextPath, 'utf-8')) as { signatures: Array<{ path: string }> };
    expect(onDisk.signatures.some((s) => s.path === 'orig.ts')).toBe(true);
  });

  it('G2/G5: a burst of N change events coalesces to exactly ONE flush + ONE summary line', async () => {
    await writeContext([]);
    const files = ['a.ts', 'b.ts', 'c.ts', 'd.ts'];
    for (const f of files) {
      await writeFile(join(root, f), `export function fn_${f.replace('.ts', '')}() {}\n`, 'utf-8');
    }

    const summaries: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array): boolean => {
      const s = chunk.toString();
      if (/\[mcp-watcher\] (updated|coalesced)/.test(s)) summaries.push(s);
      return true;
    });

    const watcher = new McpWatcher({ rootPath: root, embed: false, debounceMs: 30, maxBatchMs: 1000 });
    for (const f of files) (watcher as unknown as { enqueue(p: string): void }).enqueue(join(root, f));

    await until(() => summaries.length > 0);
    await watcher.stop();

    expect(summaries.length).toBe(1);
    expect(summaries[0]).toContain('updated 4 files');

    const ctx = await readCachedContext(root);
    const paths = new Set((ctx as { signatures: Array<{ path: string }> }).signatures.map((s) => s.path));
    for (const f of files) expect(paths.has(f)).toBe(true);
  });

  it("G1: the watcher's flush primes the cache so the next read is a HIT (same object), not a cold re-parse", async () => {
    // Root-cause #2 (Spec 13.1): the watcher's write used to bump llm-context.json's
    // mtime and force the NEXT tool call to re-parse the whole file cold. The other
    // G1 test proves primeContextCache→hit when called directly; this proves the
    // WATCHER's own flush path (enqueue → flush → handleBatch → persistContext)
    // hands the patched context to the read cache, and that the next readCachedContext
    // returns that exact object — reference identity ⇒ no disk re-parse.
    await writeContext([]);
    await readCachedContext(root); // cold-prime the cache at the original mtime

    const fooAbs = join(root, 'svc.ts');
    await writeFile(fooAbs, 'export function after() {}\n', 'utf-8');

    const utils = await import('./mcp-handlers/utils.js');
    const primeSpy = vi.spyOn(utils, 'primeContextCache');

    const watcher = new McpWatcher({ rootPath: root, embed: false, debounceMs: 20, maxBatchMs: 1000 });
    (watcher as unknown as { enqueue(p: string): void }).enqueue(fooAbs);
    await until(() => primeSpy.mock.calls.length > 0);
    await watcher.stop();

    // The flush handed the patched context to the read cache exactly once.
    expect(primeSpy).toHaveBeenCalledTimes(1);
    const primed = primeSpy.mock.calls[0][1] as { signatures: Array<{ path: string; entries: Array<{ name: string }> }> };
    expect(primed.signatures.find((s) => s.path === 'svc.ts')?.entries.some((e) => e.name === 'after')).toBe(true);

    // The next tool-call read is served from that primed object — a cold re-parse
    // would return a different object reference.
    const afterRead = await readCachedContext(root);
    expect(afterRead).toBe(primed);
  });

  it('G3: a batch above BULK_THRESHOLD switches to one disclosed full rebuild', async () => {
    await writeContext([]);
    const files = ['x.ts', 'y.ts', 'z.ts'];
    for (const f of files) await writeFile(join(root, f), `export const ${f.replace('.ts', '')} = 1;\n`, 'utf-8');

    const summaries: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array): boolean => {
      const s = chunk.toString();
      if (/\[mcp-watcher\] bulk fallback/.test(s)) summaries.push(s);
      return true;
    });

    const watcher = new McpWatcher({
      rootPath: root,
      embed: false,
      debounceMs: 30,
      bulkThreshold: 2,
      onGraphStale: () => {},
    });
    for (const f of files) (watcher as unknown as { enqueue(p: string): void }).enqueue(join(root, f));
    await until(() => summaries.length > 0);
    await watcher.stop();

    expect(summaries.length).toBe(1);
    expect(summaries[0]).toContain('marked 3 file(s) stale and scheduled one full rebuild');
  });

  it('clears the hard batch timer when a VCS settle window starts', async () => {
    await writeContext([]);
    const watcher = new McpWatcher({ rootPath: root, embed: false });
    const internals = watcher as unknown as {
      enqueue(path: string): void;
      onVcsEvent(): void;
      maxBatchTimer?: ReturnType<typeof setTimeout>;
    };
    internals.enqueue(join(root, 'branch.ts'));
    expect(internals.maxBatchTimer).toBeDefined();
    internals.onVcsEvent();
    expect(internals.maxBatchTimer).toBeUndefined();
    internals.enqueue(join(root, 'later-checkout-event.ts'));
    expect(internals.maxBatchTimer).toBeUndefined();
    await watcher.stop();
  });

  it('releases the retained context when the embed lane drains', async () => {
    const watcher = new McpWatcher({ rootPath: root, outputPath: analysisDir, embed: true });
    const internals = watcher as unknown as {
      scheduleEmbed(context: unknown, files: Array<{ rel: string; content: string }>, nodes: unknown[]): void;
      runEmbedLane(): Promise<void>;
      lastEmbedContext?: unknown;
      embedFiles: Map<string, string>;
    };
    internals.scheduleEmbed({ callGraph: null }, [{ rel: 'a.ts', content: 'export const a = 1;' }], []);
    expect(internals.lastEmbedContext).toBeDefined();
    await internals.runEmbedLane();
    expect(internals.embedFiles.size).toBe(0);
    expect(internals.lastEmbedContext).toBeUndefined();
    await watcher.stop();
  });

  it('releases source strings after downstream lanes consume the batch', async () => {
    await writeFile(contextPath, JSON.stringify({ signatures: [], callGraph: { nodes: [], edges: [] } }), 'utf-8');
    const sourcePath = join(root, 'large-batch-member.ts');
    await writeFile(sourcePath, `export const payload = '${'x'.repeat(32_000)}';\n`, 'utf-8');
    const watcher = new McpWatcher({ rootPath: root, outputPath: analysisDir, embed: true });
    const internals = watcher as unknown as {
      handleBatch(paths: string[]): Promise<void>;
      scheduleEmbed(context: unknown, files: Array<{ rel: string; content: string }>, nodes: unknown[]): void;
    };
    let captured: Array<{ rel: string; content: string }> = [];
    vi.spyOn(internals, 'scheduleEmbed').mockImplementation((_context, files) => { captured = files; });

    await internals.handleBatch([sourcePath]);

    expect(captured).toHaveLength(1);
    expect(captured[0].content).toBe('');
    await watcher.stop();
  });

  it('the watcher-path flush persists the patched context to disk (freshness survives a process restart)', async () => {
    await writeContext([]);
    const fooAbs = join(root, 'foo.ts');
    await writeFile(fooAbs, 'export function delta() {}\n', 'utf-8');

    const watcher = new McpWatcher({ rootPath: root, embed: false, debounceMs: 20, maxBatchMs: 1000 });
    (watcher as unknown as { enqueue(p: string): void }).enqueue(fooAbs);
    // Read ONCE: assert against the exact snapshot the wait approved, not a later re-read.
    let published = '';
    await until(async () => {
      try {
        published = await readFile(contextPath, 'utf-8');
        return published.includes('delta');
      } catch { return false; }
    });

    const onDisk = JSON.parse(published) as { signatures: Array<{ path: string; entries: Array<{ name: string }> }> };
    const foo = onDisk.signatures.find((s) => s.path === 'foo.ts');
    expect(foo).toBeDefined();
    expect(foo!.entries.some((e) => e.name === 'delta')).toBe(true);

    await watcher.stop();
  });

  it('stop waits for an in-flight flush and rejects later file events', async () => {
    await writeContext([]);
    const fooAbs = join(root, 'shutdown.ts');
    await writeFile(fooAbs, 'export function beforeStop() {}\n', 'utf-8');

    const watcher = new McpWatcher({ rootPath: root, embed: false, debounceMs: 1 });
    const internals = watcher as unknown as {
      enqueue(path: string): void;
      handleBatch(paths: string[], opts?: { syncFlush?: boolean }): Promise<void>;
      pending: Set<string>;
    };
    const originalHandleBatch = internals.handleBatch.bind(watcher);
    let enterFlush!: () => void;
    let releaseFlush!: () => void;
    const flushEntered = new Promise<void>((resolve) => { enterFlush = resolve; });
    const flushGate = new Promise<void>((resolve) => { releaseFlush = resolve; });
    vi.spyOn(internals, 'handleBatch').mockImplementation(async (...args) => {
      enterFlush();
      await flushGate;
      await originalHandleBatch(...args);
    });

    internals.enqueue(fooAbs);
    await flushEntered;

    let stopped = false;
    const stopPromise = watcher.stop().then(() => { stopped = true; });
    await Promise.resolve();
    expect(stopped).toBe(false);

    releaseFlush();
    await stopPromise;
    expect(stopped).toBe(true);
    expect(await readFile(contextPath, 'utf-8')).toContain('beforeStop');

    internals.enqueue(join(root, 'after-stop.ts'));
    expect(internals.pending.size).toBe(0);
  });

  it('drains an over-threshold shutdown batch instead of discarding it', async () => {
    await writeFile(contextPath, JSON.stringify({ signatures: [], callGraph: { nodes: [], edges: [] } }), 'utf-8');
    const paths = ['shutdown-a.ts', 'shutdown-b.ts', 'shutdown-c.ts'].map(name => join(root, name));
    await Promise.all(paths.map((path, index) =>
      writeFile(path, `export function shutdown${index}() {}\n`, 'utf-8')));
    const watcher = new McpWatcher({ rootPath: root, embed: true, bulkThreshold: 2 });
    const internals = watcher as unknown as {
      pending: Set<string>;
      updateVectors(context: unknown, files: Array<{ rel: string; content: string }>, nodes: unknown[]): Promise<void>;
    };
    const vectorUpdate = vi.spyOn(internals, 'updateVectors').mockResolvedValue(undefined);
    for (const path of paths) internals.pending.add(path);

    await watcher.stop();

    const context = JSON.parse(await readFile(contextPath, 'utf-8')) as {
      signatures: Array<{ path: string }>;
    };
    expect(context.signatures.map(signature => signature.path).sort()).toEqual([
      'shutdown-a.ts',
      'shutdown-b.ts',
      'shutdown-c.ts',
    ]);
    expect(vectorUpdate).toHaveBeenCalledTimes(1);
    expect(vectorUpdate.mock.calls[0][1]).toHaveLength(3);
  });
});

// ── Early cutoff (change: add-incremental-early-cutoff) ─────────────────────────────────────────
//
// Seeded by the REAL `openlore analyze` path, so the stored digests are the CLI's, and compared
// with a second real `analyze --force` over the edited tree, so "equal to a full rebuild" is
// checked against the actual oracle rather than a hand-written expectation.

const MATH_TS = [
  '/** Small arithmetic used across the fixture. */',
  'export function add(a: number, b: number): number {',
  '  if (a > b) { return a + b; }',
  '  return b + a;',
  '}',
  '',
  'export function scale(n: number): number {',
  '  return add(n, n);',
  '}',
  '',
].join('\n');

const CUTOFF_FIXTURE: Record<string, string> = {
  'src/core/math.ts': MATH_TS,
  'src/core/report.ts': "import { scale } from './math.js';\nexport class Report {\n  render(n: number): number { return scale(n) + 1; }\n}\n",
  'src/other.ts': "import { add } from './core/math.js';\nexport function twice(n: number): number { return add(n, 2); }\n",
  'src/app.ts': "import { Report } from './core/report.js';\nexport function main(): number { return new Report().render(2); }\n",
};

/** The edits the convergence check runs: two that must cut off, two that must not. */
const CUTOFF_EDITS: Array<{ kind: string; edit: (s: string) => string; cutsOff: boolean }> = [
  {
    kind: 'comment-only',
    edit: s => '// Header comment block\n// added at the top of the file.\n\n' +
      s.replace('  return b + a;', '  // the larger operand goes last\n  return b + a; // commutes'),
    cutsOff: true,
  },
  {
    kind: 'format-only',
    edit: s => s.replace(/^( +)/gm, m => m + m).replace('export function scale', '\n\nexport function scale'),
    cutsOff: true,
  },
  { kind: 'signature', edit: s => s.replace('scale(n: number)', 'scale(n: number, k = 1)'), cutsOff: false },
  { kind: 'body', edit: s => s.replace('  return b + a;', '  return scale(b) + a;'), cutsOff: false },
];

async function plantCutoffFixture(dir: string): Promise<void> {
  for (const [rel, content] of Object.entries(CUTOFF_FIXTURE)) {
    await mkdir(join(dir, rel, '..'), { recursive: true });
    await writeFile(join(dir, rel), content, 'utf-8');
  }
}

async function analyzeInto(dir: string, out: string, force: boolean): Promise<void> {
  const { runAnalysis } = await import('../../cli/commands/analyze.js');
  await runAnalysis(dir, out, { maxFiles: 200, include: [], exclude: [], reExtract: force });
}

/**
 * Every row of every graph table, in a fixed order. Nothing is projected away: an equality here is
 * equality of the stored graph, line numbers and metrics included.
 */
async function dumpGraph(out: string): Promise<Record<string, unknown[]>> {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(join(out, 'call-graph.db'), { readOnly: true });
  try {
    const all = (sql: string): unknown[] => db.prepare(sql).all().map(row => ({ ...(row as object) }));
    return {
      nodes: all('SELECT * FROM nodes ORDER BY id'),
      edges: all('SELECT * FROM edges ORDER BY caller_id, callee_id, callee_name, line, kind, confidence'),
      // The synthetic `external` class lists its members in insertion order, which every watcher
      // update (full path or cutoff alike) leaves different from a fresh build: a set compare.
      classes: all('SELECT * FROM classes ORDER BY id').map(row => {
        const c = row as { id: string; method_ids: string };
        return c.id === 'external' ? { ...c, method_ids: JSON.stringify((JSON.parse(c.method_ids) as string[]).sort()) } : c;
      }),
      inheritance: all('SELECT * FROM inheritance_edges ORDER BY parent_id, child_id, kind'),
      cfg: all('SELECT * FROM cfg_overlay ORDER BY function_id'),
      stale: all('SELECT file_path FROM stale_files ORDER BY file_path'),
      hashes: all('SELECT file_path, content_hash FROM file_hashes ORDER BY file_path'),
    };
  } finally {
    db.close();
  }
}

describe('McpWatcher — early cutoff at the fact digest', () => {
  let out: string;
  beforeEach(async () => {
    out = join(root, '.openlore', 'analysis');
    await plantCutoffFixture(root);
    await analyzeInto(root, out, true);
  });

  it('analyze stores a digest for every source file, from the same function the watcher uses', async () => {
    const { EdgeStore } = await import('./edge-store.js');
    const { computeFactDigest } = await import('../analyzer/fact-digest.js');
    const store = EdgeStore.open(EdgeStore.dbPath(out));
    try {
      for (const [rel, content] of Object.entries(CUTOFF_FIXTURE)) {
        const stored = store.getFactDigest(rel);
        expect(stored, rel).toMatch(/^[0-9a-f]{64}$/);
        expect(stored).toBe(await computeFactDigest({ path: rel, content, language: 'TypeScript' }));
      }
    } finally {
      store.close();
    }
  });

  it('a comment-only edit re-indexes only the edited file and marks no file stale, even with every caller gone from disk', async () => {
    // A caller the watcher tried to parse would be unreadable and marked stale. Removing them from
    // disk (but not from the index) proves the cutoff path never reads one.
    await rm(join(root, 'src', 'core', 'report.ts'));
    await rm(join(root, 'src', 'other.ts'));
    const before = await dumpGraph(out);
    await writeFile(join(root, 'src/core/math.ts'), CUTOFF_EDITS[0].edit(MATH_TS), 'utf-8');

    const watcher = new McpWatcher({ rootPath: root, embed: false });
    const result = await watcher.applyRepositoryDelta(['src/core/math.ts'], []);

    expect(watcher.cutoffFileCount).toBe(1);
    expect(result.closureFiles).toEqual(['src/core/math.ts']);
    expect(result.staleFiles).toEqual([]);
    const after = await dumpGraph(out);
    // The callers' edges into math.ts are untouched rows.
    const intoMath = (g: Record<string, unknown[]>) => (g.edges as Array<{ callee_file: string; caller_file: string }>)
      .filter(e => e.callee_file === 'src/core/math.ts' && e.caller_file !== 'src/core/math.ts');
    expect(intoMath(after)).toEqual(intoMath(before));
    expect(intoMath(after).length).toBeGreaterThan(0);
  });

  it('a signature edit still takes the full path: callers are re-resolved, and a missing caller is marked stale', async () => {
    await rm(join(root, 'src', 'other.ts'));
    await writeFile(join(root, 'src/core/math.ts'), CUTOFF_EDITS[2].edit(MATH_TS), 'utf-8');

    const watcher = new McpWatcher({ rootPath: root, embed: false });
    const result = await watcher.applyRepositoryDelta(['src/core/math.ts'], []);

    expect(watcher.cutoffFileCount).toBe(0);
    expect(result.closureFiles).toContain('src/core/report.ts');
    expect(result.staleFiles).toEqual(['src/other.ts']);
  });

  it('after a comment block is inserted at the top, every symbol\'s stored line range matches the current source', async () => {
    const edited = '/*\n * A long header\n * comment block.\n */\n\n\n' + MATH_TS;
    await writeFile(join(root, 'src/core/math.ts'), edited, 'utf-8');
    const watcher = new McpWatcher({ rootPath: root, embed: false });
    await watcher.applyRepositoryDelta(['src/core/math.ts'], []);
    expect(watcher.cutoffFileCount).toBe(1);

    const { EdgeStore } = await import('./edge-store.js');
    const store = EdgeStore.open(EdgeStore.dbPath(out));
    try {
      // The store keeps byte ranges; a symbol's line range is read from them against the source.
      const lines = edited.split('\n');
      const lineAt = (offset: number): number => edited.slice(0, offset).split('\n').length;
      const nodes = store.getNodesForFile('src/core/math.ts');
      expect(nodes.map(n => n.name).sort()).toEqual(['add', 'scale']);
      for (const n of nodes) {
        const start = lineAt(n.startIndex);
        const end = lineAt(n.endIndex);
        // Each symbol moved down by the six inserted lines: its declaration is on its start line,
        // its closing brace on its end line, and the range covers exactly its text.
        expect(start, n.name).toBe(MATH_TS.split('\n').findIndex(l => l.includes(`function ${n.name}(`)) + 1 + 6);
        expect(lines[start - 1], n.name).toContain(`function ${n.name}(`);
        expect(lines[end - 1].trim(), n.name).toBe('}');
        expect(edited.slice(n.startIndex, n.endIndex)).toMatch(new RegExp(`^function ${n.name}\\([^]*\\}$`));
      }
    } finally {
      store.close();
    }
  });

  for (const { kind, edit, cutsOff } of CUTOFF_EDITS) {
    it(`converges with analyze --force after a ${kind} edit (cutoff: ${cutsOff})`, async () => {
      await writeFile(join(root, 'src/core/math.ts'), edit(MATH_TS), 'utf-8');
      const watcher = new McpWatcher({ rootPath: root, embed: false });
      await watcher.applyRepositoryDelta(['src/core/math.ts'], []);
      expect(watcher.cutoffFileCount).toBe(cutsOff ? 1 : 0);

      const oracle = await mkdtemp(join(tmpdir(), 'ol-cutoff-oracle-'));
      try {
        await analyzeInto(root, oracle, true);
        const actual = await dumpGraph(out);
        const expected = await dumpGraph(oracle);
        expect((actual.nodes as unknown[]).length).toBeGreaterThan(0);
        expect(actual).toEqual(expected);
      } finally {
        await rm(oracle, { recursive: true, force: true });
      }
    });
  }
});

// ── Early cutoff: the cases review proved unsafe (change: add-incremental-early-cutoff) ─────────
//
// Each case is an edit the fact digest alone could not see through: a raw-text route reader with
// an anchor or a fixed window, an override edge that stores the other file's line, a caller shared
// by two members of one batch. Each must take the full path and converge with `analyze --force`.
describe('McpWatcher — early cutoff refuses what the digest cannot vouch for', () => {
  const CLIENT = "export async function loadUsers(): Promise<unknown> { return fetch('/api/users'); }\n";
  const cases: Array<{
    name: string;
    files: Record<string, string>;
    edits: Record<string, (s: string) => string>;
  }> = [
    {
      name: 'Next.js route file, export indented (the route reader is anchored at column 0)',
      files: {
        'app/api/users/route.ts': "export async function GET(req: Request): Promise<Response> { return new Response('[]'); }\n",
        'src/client.ts': CLIENT,
      },
      edits: { 'app/api/users/route.ts': s => '  ' + s },
    },
    {
      name: 'NestJS controller, long comment between decorator and handler (the reader reads a 200-char window)',
      files: {
        'src/users.controller.ts': "import { Controller, Get } from '@nestjs/common';\n@Controller('api')\nexport class UsersController {\n  @Get('users')\n  listUsers(): string[] { return []; }\n}\n",
        'src/client.ts': CLIENT,
      },
      edits: { 'src/users.controller.ts': s => s.replace("  @Get('users')\n", `  @Get('users')\n  // ${'x'.repeat(220)}\n`) },
    },
    {
      name: 'FastAPI view, blank lines inside a multi-line decorator (the reader looks 10 lines ahead)',
      files: {
        'app/views.py': 'from fastapi import FastAPI\napp = FastAPI()\n\n@app.get(\n    "/api/users",\n    summary="list",\n)\ndef list_users():\n    return []\n',
        'src/client.ts': CLIENT,
      },
      edits: { 'app/views.py': s => s.replace('    "/api/users",\n', '    "/api/users",\n\n\n\n\n\n\n\n') },
    },
    {
      name: 'derived class re-indented (an override edge stores the overriding method\'s line in the base file)',
      files: {
        'src/base.ts': 'export class Base {\n  greet(): string { return "base"; }\n}\n',
        'src/derived.ts': "import { Base } from './base.js';\nexport class Derived extends Base {\n  greet(): string { return 'derived'; }\n}\n",
        'src/use.ts': "import { Derived } from './derived.js';\nexport function hi(): string { return new Derived().greet(); }\n",
      },
      edits: { 'src/derived.ts': s => '// moved down\n\n\n' + s.replace(/^( +)/gm, m => m + m) },
    },
    {
      name: 'one batch: an earlier member adds a symbol a later comment-only member calls (deferred to it)',
      files: {
        'src/a.ts': 'export function base(): number { return 1; }\n',
        'src/b.ts': 'export function useIt(): number { return newFn(); }\n',
      },
      edits: {
        'src/a.ts': s => s + 'export function newFn(): number { return 2; }\n',
        'src/b.ts': s => '// a comment\n\n' + s,
      },
    },
    {
      name: 'one batch: a signature edit and a comment edit to two files sharing a caller',
      files: {
        'src/core/math.ts': 'export function add(a: number, b: number): number { return a + b; }\n',
        'src/core/util.ts': 'export function clamp(n: number): number { return n < 0 ? 0 : n; }\n',
        'src/other.ts': "import { add } from './core/math.js';\nimport { clamp } from './core/util.js';\nexport function twice(n: number): number { return clamp(add(n, 2)); }\n",
      },
      edits: {
        'src/core/math.ts': s => s.replace('b: number)', 'b: number, c = 0)'),
        'src/core/util.ts': s => '// a comment\n' + s,
      },
    },
  ];

  for (const c of cases) {
    it(`${c.name}: no cutoff, and the graph equals analyze --force`, async () => {
      const repo = await mkdtemp(join(tmpdir(), 'ol-cutoff-refuse-'));
      const oracle = await mkdtemp(join(tmpdir(), 'ol-cutoff-refuse-oracle-'));
      try {
        for (const [rel, content] of Object.entries(c.files)) {
          await mkdir(join(repo, rel, '..'), { recursive: true });
          await writeFile(join(repo, rel), content, 'utf-8');
        }
        const out = join(repo, '.openlore', 'analysis');
        await analyzeInto(repo, out, true);
        for (const [rel, edit] of Object.entries(c.edits)) {
          await writeFile(join(repo, rel), edit(c.files[rel]), 'utf-8');
        }
        const watcher = new McpWatcher({ rootPath: repo, embed: false });
        await watcher.applyRepositoryDelta(Object.keys(c.edits), []);

        // The graph first: with the refusal removed, these cases leave a wrong graph (each was
        // shown to), so the failure names the hazard rather than just the counter.
        await analyzeInto(repo, oracle, true);
        const actual = await dumpGraph(out);
        const expected = await dumpGraph(oracle);
        expect((actual.edges as unknown[]).length).toBeGreaterThan(0);
        expect(actual).toEqual(expected);
        expect(watcher.cutoffFileCount).toBe(0);
      } finally {
        await rm(repo, { recursive: true, force: true });
        await rm(oracle, { recursive: true, force: true });
      }
    });
  }
});

// ── Early cutoff: the short path keeps every relation (change: add-incremental-early-cutoff) ────
//
// Found by review: rebuilding a cut-off file's own records from a build of that file ALONE lost
// context the full path has (its callers): a parent class another file imports, a Java/Go import
// whose target is also a caller. The short path now moves positions only. These cases cut off and
// must still equal `analyze --force`.
describe('McpWatcher — early cutoff moves positions and keeps every relation', () => {
  const cases: Array<{ name: string; files: Record<string, string>; edit: [string, (s: string) => string] }> = [
    {
      name: 'TS: a parent class resolved through another file\'s import, two classes of that name',
      files: {
        'src/d1/base.ts': 'export class Base {\n  greet(): string { return "1"; }\n}\n',
        'src/d2/base.ts': 'export class Base {\n  greet(): string { return "2"; }\n}\n',
        'src/c/derived.ts': "import { Base } from '../d1/base.js';\nimport { hi } from '../use.js';\nexport class Derived extends Base {\n  greet(): string { return hi(this); }\n}\n",
        'src/use.ts': "import type { Base } from './d1/base.js';\nexport function hi(b: Base): string { return b.greet(); }\n",
      },
      edit: ['src/use.ts', s => '// a comment at the top\n\n' + s],
    },
    {
      name: 'Java: an import whose target is also a caller, with a second class of that name',
      files: {
        'src/com/ex/Util.java': 'package com.ex;\n\npublic class Util {\n  public static int add(int a) { return App.run(a); }\n}\n',
        'src/com/other/Util.java': 'package com.other;\n\npublic class Util {\n  public static int add(int a) { return a; }\n}\n',
        'src/com/ex/App.java': 'package com.ex;\n\nimport com.ex.Util;\n\npublic class App {\n  public static int run(int a) { return a; }\n  public static int go(int a) {\n    return Util.add(a);\n  }\n}\n',
      },
      edit: ['src/com/ex/App.java', s => s.replace('  public static int go(int a) {', '  // go adds one\n  public static int go(int a) {')],
    },
    {
      name: 'Go: a call into a package whose file calls back, with a second function of that name',
      files: {
        'go.mod': 'module example.com/m\n\ngo 1.21\n',
        'app/app.go': 'package app\n\nimport "example.com/m/lib"\n\nfunc Run() int { return 1 }\n\nfunc Go() int {\n\treturn lib.Add(1)\n}\n',
        'lib/lib.go': 'package lib\n\nimport "example.com/m/app"\n\nfunc Add(n int) int { return n + app.Run() }\n',
        'other/other.go': 'package other\n\nfunc Add(n int) int { return n }\n',
      },
      edit: ['app/app.go', s => s.replace('\treturn lib.Add(1)', '\t// one more\n\n\treturn lib.Add(1)')],
    },
  ];

  for (const c of cases) {
    it(`${c.name}: cuts off and equals analyze --force`, async () => {
      const repo = await mkdtemp(join(tmpdir(), 'ol-cutoff-keep-'));
      const oracle = await mkdtemp(join(tmpdir(), 'ol-cutoff-keep-oracle-'));
      try {
        for (const [rel, content] of Object.entries(c.files)) {
          await mkdir(join(repo, rel, '..'), { recursive: true });
          await writeFile(join(repo, rel), content, 'utf-8');
        }
        const out = join(repo, '.openlore', 'analysis');
        await analyzeInto(repo, out, true);
        const [rel, edit] = c.edit;
        await writeFile(join(repo, rel), edit(c.files[rel]), 'utf-8');
        const watcher = new McpWatcher({ rootPath: repo, embed: false });
        await watcher.applyRepositoryDelta([rel], []);
        expect(watcher.cutoffFileCount).toBe(1);

        await analyzeInto(repo, oracle, true);
        const actual = await dumpGraph(out);
        const expected = await dumpGraph(oracle);
        expect((actual.edges as unknown[]).length).toBeGreaterThan(0);
        expect(actual).toEqual(expected);
      } finally {
        await rm(repo, { recursive: true, force: true });
        await rm(oracle, { recursive: true, force: true });
      }
    });
  }
});

// ── Early cutoff: the rest of the pipeline sees the stored file (change: add-incremental-early-cutoff)
describe('McpWatcher — after a cutoff, verdicts and vectors match the full path', () => {
  const A = 'export function target(): number { return 1; }\n';
  const B = "import { target } from './a.js';\nexport function one(): number { return target(); }\nexport function two(): number { return target() + target(); }\n";

  async function run(forceFullPath: boolean): Promise<{ cutoffs: number; verdictFiles: string[]; fanIn: number | undefined }> {
    const repo = await mkdtemp(join(tmpdir(), 'ol-cutoff-pipe-'));
    try {
      await mkdir(join(repo, 'src'), { recursive: true });
      await writeFile(join(repo, 'src/a.ts'), A, 'utf-8');
      await writeFile(join(repo, 'src/b.ts'), B, 'utf-8');
      const out = join(repo, '.openlore', 'analysis');
      await analyzeInto(repo, out, true);
      await writeFile(join(repo, 'src/a.ts'), '// a comment\n\n' + A, 'utf-8');
      const watcher = new McpWatcher({ rootPath: repo, embed: true });
      const internals = watcher as unknown as {
        updateVectors(context: unknown, files: unknown[], nodes: Array<{ id: string; fanIn: number }>): Promise<void>;
        handleBatch(paths: string[], opts: Record<string, unknown>): Promise<void>;
      };
      const vectors = vi.spyOn(internals, 'updateVectors').mockResolvedValue(undefined);
      await internals.handleBatch([join(repo, 'src/a.ts')], {
        syncFlush: true, recordSpecChanges: false, ...(forceFullPath ? { forceFiles: new Set(['src/a.ts']) } : {}),
      });
      const { readEditVerdictStore } = await import('./edit-verdict.js');
      const verdicts = await readEditVerdictStore(out);
      const nodes = vectors.mock.calls[0]?.[2] ?? [];
      return {
        cutoffs: watcher.cutoffFileCount,
        verdictFiles: (verdicts?.entries ?? []).map(e => (e as { file: string }).file).sort(),
        fanIn: nodes.find(n => n.id === 'src/a.ts::target')?.fanIn,
      };
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  }

  it('the cut-off file keeps its edit verdict and its real fan-in, as on the full path', async () => {
    const cut = await run(false);
    const full = await run(true);
    expect(cut.cutoffs).toBe(1);
    expect(full.cutoffs).toBe(0);
    expect(full.verdictFiles).toEqual(['src/a.ts']);
    expect(cut.verdictFiles).toEqual(full.verdictFiles);
    expect(full.fanIn).toBe(2); // one() and two(): the callers outside the file
    expect(cut.fanIn).toBe(full.fanIn);
  });
});

// ── Early cutoff: writers that change a file's records without rebuilding it (round-4 review) ───
describe('McpWatcher — a digest never vouches for records rebuilt from other bytes', () => {
  async function plant(files: Record<string, string>): Promise<{ repo: string; out: string }> {
    const repo = await mkdtemp(join(tmpdir(), 'ol-cutoff-writers-'));
    for (const [rel, content] of Object.entries(files)) {
      await mkdir(join(repo, rel, '..'), { recursive: true });
      await writeFile(join(repo, rel), content, 'utf-8');
    }
    const out = join(repo, '.openlore', 'analysis');
    await analyzeInto(repo, out, true);
    return { repo, out };
  }
  async function expectOracle(repo: string, out: string, ignore: string[] = []): Promise<void> {
    const oracle = await mkdtemp(join(tmpdir(), 'ol-cutoff-writers-oracle-'));
    try {
      await analyzeInto(repo, oracle, true);
      const actual = await dumpGraph(out);
      const expected = await dumpGraph(oracle);
      for (const table of ignore) { delete actual[table]; delete expected[table]; }
      expect((actual.nodes as unknown[]).length).toBeGreaterThan(0);
      expect(actual).toEqual(expected);
    } finally {
      await rm(oracle, { recursive: true, force: true });
    }
  }

  it('a caller re-parsed by another file\'s closure from newer, unprocessed text does not cut off later', async () => {
    const A = "import { foo, bar } from './b.js';\nexport function run(): number {\n  return foo() + bar();\n}\n";
    const B = 'export function foo(): number { return 1; }\nexport function bar(): number { return 2; }\n';
    const { repo, out } = await plant({ 'src/a.ts': A, 'src/b.ts': B });
    try {
      // a.ts changes on disk (a call removed) but is not processed; b.ts's closure re-parses it.
      await writeFile(join(repo, 'src/a.ts'), A.replace('foo() + bar()', 'foo()'), 'utf-8');
      await writeFile(join(repo, 'src/b.ts'), B.replace('return 1', 'return 3'), 'utf-8');
      await new McpWatcher({ rootPath: repo, embed: false }).applyRepositoryDelta(['src/b.ts'], []);
      // a.ts goes back to its indexed text plus a comment: equal digest, but its edges are E1's.
      await writeFile(join(repo, 'src/a.ts'), '// header\n' + A, 'utf-8');
      const watcher = new McpWatcher({ rootPath: repo, embed: false });
      await watcher.applyRepositoryDelta(['src/a.ts'], []);
      await expectOracle(repo, out);
      expect(watcher.cutoffFileCount).toBe(0);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  it('a deletion on the watch lane leaves the callers it orphaned to the full path', async () => {
    const A = "import { foo } from './b.js';\nexport function run(): number {\n  return foo();\n}\n";
    const { repo, out } = await plant({ 'src/a.ts': A, 'src/b.ts': 'export function foo(): number { return 1; }\n' });
    try {
      await rm(join(repo, 'src/b.ts'));
      await writeFile(join(repo, 'src/a.ts'), '// note\n' + A, 'utf-8');
      const watcher = new McpWatcher({ rootPath: repo, embed: false });
      await (watcher as unknown as {
        flushBatchWithBusyRetry(batch: string[], deletions: string[], opts: { syncFlush?: boolean }): Promise<void>;
      }).flushBatchWithBusyRetry([join(repo, 'src/a.ts')], [join(repo, 'src/b.ts')], { syncFlush: true });
      // The watch-lane deletion has always kept the deleted file's `file_hashes` row; every graph
      // table must still match.
      await expectOracle(repo, out, ['hashes']);
      expect(watcher.cutoffFileCount).toBe(0);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  for (const [variant, step1] of [
    ['a rename', async (repo: string) => {
      await writeFile(join(repo, 'pkg/a.py'), 'def foo_a():\n    return 1\n', 'utf-8');
      await new McpWatcher({ rootPath: repo, embed: false }).applyRepositoryDelta(['pkg/a.py'], []);
    }],
    ['a watch-lane deletion', async (repo: string) => {
      await rm(join(repo, 'pkg/a.py'));
      const w = new McpWatcher({ rootPath: repo, embed: false });
      await (w as unknown as { flushBatchWithBusyRetry(b: string[], d: string[], o: { syncFlush?: boolean }): Promise<void> })
        .flushBatchWithBusyRetry([], [join(repo, 'pkg/a.py')], { syncFlush: true });
    }],
  ] as const) {
    it(`a bare call that ${variant} made unique is bound on the caller's next comment edit`, async () => {
      // Two definitions make `foo()` in c.py ambiguous: no edge. Removing one makes it unique, but
      // no closure finds c.py (it had no edge). Its next edit must re-resolve, not cut off.
      const { repo, out } = await plant({
        'pkg/a.py': 'def foo():\n    return 1\n',
        'pkg/d.py': 'def foo():\n    return 2\n',
        'pkg/c.py': 'def c():\n    return foo()\n',
      });
      try {
        await step1(repo);
        await writeFile(join(repo, 'pkg/c.py'), '# a comment\ndef c():\n    return foo()\n', 'utf-8');
        const watcher = new McpWatcher({ rootPath: repo, embed: false });
        await watcher.applyRepositoryDelta(['pkg/c.py'], []);
        await expectOracle(repo, out, ['hashes']);
        expect(watcher.cutoffFileCount).toBe(0);
      } finally {
        await rm(repo, { recursive: true, force: true });
      }
    });
  }

  it('a route file never cuts off, even with no client yet (the route readers decide, not an edge)', async () => {
    const ROUTE = "export async function GET(req: Request): Promise<Response> { return new Response('[]'); }\n";
    const { repo } = await plant({ 'app/api/users/route.ts': ROUTE, 'src/other.ts': 'export function o(): number { return 1; }\n' });
    try {
      await writeFile(join(repo, 'app/api/users/route.ts'), '// a comment\n' + ROUTE, 'utf-8');
      const watcher = new McpWatcher({ rootPath: repo, embed: false });
      await watcher.applyRepositoryDelta(['app/api/users/route.ts'], []);
      expect(watcher.cutoffFileCount).toBe(0);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  it('a stale file never cuts off: the full path converges its edges and clears it', async () => {
    const A = "import { foo } from './b.js';\nexport function run(): number { return foo(); }\n";
    const { repo, out } = await plant({ 'src/a.ts': A, 'src/b.ts': 'export function foo(): number { return 1; }\n' });
    try {
      const { EdgeStore } = await import('./edge-store.js');
      const store = EdgeStore.open(EdgeStore.dbPath(out));
      try { store.markFilesStale(['src/a.ts'], Date.now()); } finally { store.close(); }
      await writeFile(join(repo, 'src/a.ts'), '// a comment\n' + A, 'utf-8');
      const watcher = new McpWatcher({ rootPath: repo, embed: false });
      const result = await watcher.applyRepositoryDelta(['src/a.ts'], []);
      expect(watcher.cutoffFileCount).toBe(0);
      expect(result.staleFiles).toEqual([]);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  it('a file with an edge to a projected (IaC) node never cuts off, even when the edge stays in the file', async () => {
    const { readFile: read } = await import('node:fs/promises');
    const app = await read(join(__dirname, '../analyzer/iac/fixtures/cross-domain/app.ts'), 'utf-8');
    const stack = await read(join(__dirname, '../analyzer/iac/fixtures/pulumi/index.ts'), 'utf-8');
    const { repo } = await plant({ 'infra/a-app.ts': app, 'infra/b-stack.ts': stack });
    try {
      await writeFile(join(repo, 'infra/a-app.ts'), '// one\n// two\n' + app, 'utf-8');
      const watcher = new McpWatcher({ rootPath: repo, embed: false });
      await watcher.applyRepositoryDelta(['infra/a-app.ts'], []);
      expect(watcher.cutoffFileCount).toBe(0);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });
});
