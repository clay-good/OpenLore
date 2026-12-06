/**
 * Tests for McpWatcher — handleChange / handleBatch (unit, no real FS watcher).
 *
 * Spec 13.1 reshaped the watcher: a single coalescing queue (enqueue → flush →
 * handleBatch) replaces the per-file timer map, and the vector update goes
 * through VectorIndex.updateFiles (row-level) on a decoupled lane rather than
 * reEmbed → VectorIndex.build. These tests track the new surface; the
 * freshness/coalescing guarantees themselves live in
 * mcp-watcher-incremental.test.ts.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, writeFile, readFile, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import type { LLMContext } from '../analyzer/artifact-generator.js';
import type { SerializedCallGraph } from '../analyzer/call-graph.js';
import { EdgeStore } from './edge-store.js';
import { SpecIndexLockTimeoutError } from '../analyzer/spec-vector-index.js';

/**
 * An absolute fixture root ON THIS PLATFORM.
 *
 * A POSIX literal such as '/tmp/proj' is NOT an absolute Windows path, so safeJoin's
 * lexical containment check (resolved.startsWith(absDir + sep)) can never hold there:
 * resolve() turns the child into a drive-rooted path while the root keeps its leading
 * slash, so every watcher construction throws "Path traversal blocked". Same class as
 * the mock-safeJoin fix in 513b12dc.
 *
 * resolve() is a no-op on POSIX and yields a drive-rooted path on win32, so these tests
 * assert identical behaviour on both platforms rather than being skipped on one.
 */
const FIXTURE_ROOT = resolve('/tmp/proj');
import type { CallEdge } from '../analyzer/call-graph.js';
import { _resetContextCacheForTesting } from './mcp-handlers/utils.js';

// ── chokidar mock (prevents real FS watcher from opening) ────────────────────

vi.mock('chokidar', () => ({
  default: {
    watch: vi.fn(() => {
      const handlers = new Map<string, ((...args: unknown[]) => void)[]>();
      const watcher = {
        on: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
          if (!handlers.has(event)) handlers.set(event, []);
          handlers.get(event)!.push(handler);
          // Fire 'ready' synchronously so start() resolves in tests
          if (event === 'ready') handler();
          return watcher;
        }),
        close: vi.fn().mockResolvedValue(undefined),
      };
      return watcher;
    }),
  },
}));

// ── Fixtures ──────────────────────────────────────────────────────────────────

function makeContext(overrides: Partial<LLMContext> = {}): LLMContext {
  return {
    phase1_survey: { purpose: '', files: [], totalTokens: 0 },
    phase2_deep:   { purpose: '', files: [], totalTokens: 0 },
    phase3_validation: { purpose: '', files: [], totalTokens: 0 },
    signatures: [],
    ...overrides,
  };
}

function makeCallGraph(): SerializedCallGraph {
  return {
    nodes: [], edges: [], classes: [], inheritanceEdges: [],
    hubFunctions: [], entryPoints: [], layerViolations: [],
    stats: { totalNodes: 0, totalEdges: 0, avgFanIn: 0, avgFanOut: 0 },
  };
}

async function setupProject(ctx: LLMContext): Promise<{ rootPath: string; outputPath: string; contextPath: string }> {
  const rootPath = await mkdtemp(join(tmpdir(), 'mcp-watcher-test-'));
  const outputPath = join(rootPath, '.openlore', 'analysis');
  await mkdir(outputPath, { recursive: true });
  const contextPath = join(outputPath, 'llm-context.json');
  await writeFile(contextPath, JSON.stringify(ctx, null, 2), 'utf-8');
  return { rootPath, outputPath, contextPath };
}

beforeEach(() => {
  _resetContextCacheForTesting();
});

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('McpWatcher.handleChange', () => {
  let stderrSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });

  afterEach(() => {
    stderrSpy.mockRestore();
    _resetContextCacheForTesting();
  });

  it('updates signatures for a changed TypeScript file', async () => {
    const ctx = makeContext();
    const { rootPath, outputPath, contextPath } = await setupProject(ctx);

    await mkdir(join(rootPath, 'src'), { recursive: true });
    const srcFile = join(rootPath, 'src', 'auth.ts');
    await writeFile(srcFile, 'export function login(user: string): boolean { return true; }', 'utf-8');

    const { McpWatcher } = await import('./mcp-watcher.js');
    const watcher = new McpWatcher({ rootPath, outputPath });
    await watcher.handleChange(srcFile);

    const updated = JSON.parse(await readFile(contextPath, 'utf-8')) as LLMContext;
    const entry = updated.signatures?.find(s => s.path === 'src/auth.ts');
    expect(entry).toBeDefined();
    expect(entry!.path).toBe('src/auth.ts');
    expect(entry!.language).toBe('TypeScript');
  });

  it('records spec-index staleness when a spec file changes', async () => {
    const { rootPath, outputPath } = await setupProject(makeContext());
    const specDir = join(rootPath, 'openspec', 'specs', 'auth');
    await mkdir(specDir, { recursive: true });
    const specFile = join(specDir, 'spec.md');
    await writeFile(specFile, '# Auth\n\n## Purpose\n\nAuthentication.\n', 'utf8');
    const { SpecVectorIndex } = await import('../analyzer/spec-vector-index.js');
    await SpecVectorIndex.build(outputPath, join(rootPath, 'openspec', 'specs'), null);

    const { McpWatcher } = await import('./mcp-watcher.js');
    await new McpWatcher({ rootPath, outputPath }).handleChange(specFile);

    expect(await SpecVectorIndex.freshness(outputPath)).toMatchObject({
      changedFileCount: 1,
      changedFiles: ['openspec/specs/auth/spec.md'],
    });
  });

  it('tracks the configured spec root and indexed ADRs, but ignores change deltas', async () => {
    const { rootPath, outputPath } = await setupProject(makeContext());
    const openspecRoot = join(rootPath, 'docs', 'spec-root');
    const specsDir = join(openspecRoot, 'specs', 'auth');
    const decisionsDir = join(openspecRoot, 'decisions');
    const changeDir = join(openspecRoot, 'changes', 'draft', 'specs', 'auth');
    await mkdir(specsDir, { recursive: true });
    await mkdir(decisionsDir, { recursive: true });
    await mkdir(changeDir, { recursive: true });
    const specFile = join(specsDir, 'spec.md');
    const adrFile = join(decisionsDir, 'adr-0001-cache.md');
    const deltaFile = join(changeDir, 'spec.md');
    await writeFile(specFile, '# Auth\n\n## Purpose\n\nAuthentication.\n', 'utf8');
    await writeFile(adrFile, '# ADR-0001: Cache policy\n\nUse a bounded cache.\n', 'utf8');
    await writeFile(deltaFile, '# Draft delta\n', 'utf8');
    const { SpecVectorIndex } = await import('../analyzer/spec-vector-index.js');
    await SpecVectorIndex.build(outputPath, join(openspecRoot, 'specs'), null, undefined, decisionsDir);

    const { McpWatcher } = await import('./mcp-watcher.js');
    const watcher = new McpWatcher({
      rootPath,
      outputPath,
      openspecPath: 'docs/spec-root',
    });
    await watcher.handleChange(specFile);
    await watcher.handleChange(adrFile);
    await watcher.handleChange(deltaFile);

    expect(await SpecVectorIndex.freshness(outputPath)).toMatchObject({
      changedFileCount: 2,
      changedFiles: [
        'docs/spec-root/decisions/adr-0001-cache.md',
        'docs/spec-root/specs/auth/spec.md',
      ],
    });
  });

  it('records spec changes before a mixed batch takes the bulk fallback', async () => {
    const { rootPath, outputPath } = await setupProject(makeContext());
    const specDir = join(rootPath, 'openspec', 'specs', 'auth');
    const srcDir = join(rootPath, 'src');
    await mkdir(specDir, { recursive: true });
    await mkdir(srcDir, { recursive: true });
    const specFile = join(specDir, 'spec.md');
    const srcFile = join(srcDir, 'auth.ts');
    await writeFile(specFile, '# Auth\n\n## Purpose\n\nAuthentication.\n', 'utf8');
    await writeFile(srcFile, 'export function auth() {}\n', 'utf8');
    const { SpecVectorIndex } = await import('../analyzer/spec-vector-index.js');
    await SpecVectorIndex.build(outputPath, join(rootPath, 'openspec', 'specs'), null);

    const { McpWatcher } = await import('./mcp-watcher.js');
    const watcher = new McpWatcher({
      rootPath,
      outputPath,
      bulkThreshold: 1,
      onGraphStale: () => {},
    });
    await (watcher as unknown as {
      flushBatchWithBusyRetry(batch: string[], deletions: string[]): Promise<void>;
    }).flushBatchWithBusyRetry([srcFile, specFile], []);

    expect(await SpecVectorIndex.freshness(outputPath)).toMatchObject({
      changedFileCount: 1,
      changedFiles: ['openspec/specs/auth/spec.md'],
    });
  });

  it('fires onBatchFlushed with changed paths on a real change, not on a no-op', async () => {
    const ctx = makeContext();
    const { rootPath, outputPath } = await setupProject(ctx);

    const flushed: string[][] = [];
    const { McpWatcher } = await import('./mcp-watcher.js');
    const watcher = new McpWatcher({
      rootPath,
      outputPath,
      onBatchFlushed: (paths) => flushed.push(paths),
    });

    // Real source change → callback fires with the abs path.
    const srcFile = join(rootPath, 'svc.ts');
    await writeFile(srcFile, 'export function go() { return 1; }', 'utf-8');
    await watcher.handleChange(srcFile);
    expect(flushed).toHaveLength(1);
    expect(flushed[0]).toContain(srcFile);

    // A test file is a no-op (skipped before any work) → callback must NOT fire.
    const testFile = join(rootPath, 'svc.test.ts');
    await writeFile(testFile, 'export function t() {}', 'utf-8');
    await watcher.handleChange(testFile);
    expect(flushed).toHaveLength(1);
  });

  it('does not touch callGraph when patching signatures', async () => {
    const cg = makeCallGraph();
    const ctx = makeContext({ callGraph: cg });
    const { rootPath, outputPath, contextPath } = await setupProject(ctx);

    const srcFile = join(rootPath, 'index.ts');
    await writeFile(srcFile, 'export function foo() {}', 'utf-8');

    const { McpWatcher } = await import('./mcp-watcher.js');
    const watcher = new McpWatcher({ rootPath, outputPath });
    await watcher.handleChange(srcFile);

    const updated = JSON.parse(await readFile(contextPath, 'utf-8')) as LLMContext;
    expect(updated.callGraph).toEqual(cg);
  });

  it('preserves non-empty callGraph edges when patching signatures', async () => {
    const cg = makeCallGraph();
    cg.edges = [
      { callerId: 'src/a.ts::foo', calleeId: 'src/b.ts::bar', calleeName: 'bar', confidence: 'name_only' },
    ];
    cg.stats.totalEdges = 1;
    const ctx = makeContext({ callGraph: cg });
    const { rootPath, outputPath, contextPath } = await setupProject(ctx);

    // Change a file unrelated to the edge above
    const srcFile = join(rootPath, 'other.ts');
    await writeFile(srcFile, 'export function baz() {}', 'utf-8');

    const { McpWatcher } = await import('./mcp-watcher.js');
    const watcher = new McpWatcher({ rootPath, outputPath });
    await watcher.handleChange(srcFile);

    const updated = JSON.parse(await readFile(contextPath, 'utf-8')) as LLMContext;
    expect(updated.callGraph?.edges).toHaveLength(1);
    expect(updated.callGraph?.edges?.[0].callerId).toBe('src/a.ts::foo');
    expect(updated.callGraph?.edges?.[0].calleeId).toBe('src/b.ts::bar');
    expect(updated.callGraph?.edges?.[0].calleeName).toBe('bar');
  });

  it('updates signatures when call-graph.db is absent (backward compat)', async () => {
    // No call-graph.db present — SQLite edge store not yet initialized.
    // Signature updates must still work regardless of DB presence.
    const ctx = makeContext();
    const { rootPath, outputPath, contextPath } = await setupProject(ctx);

    await mkdir(join(rootPath, 'src'), { recursive: true });
    const srcFile = join(rootPath, 'src', 'service.ts');
    await writeFile(srcFile, 'export function doWork() { return 1; }', 'utf-8');

    const { McpWatcher } = await import('./mcp-watcher.js');
    const watcher = new McpWatcher({ rootPath, outputPath });
    await watcher.handleChange(srcFile);

    const updated = JSON.parse(await readFile(contextPath, 'utf-8')) as LLMContext;
    expect(updated.signatures?.some(s => s.path === 'src/service.ts')).toBe(true);
  });

  it('replaces an existing signature entry for the same file', async () => {
    const ctx = makeContext({
      signatures: [{ path: 'src/foo.ts', language: 'TypeScript', entries: [] }],
    });
    const { rootPath, outputPath, contextPath } = await setupProject(ctx);

    await mkdir(join(rootPath, 'src'), { recursive: true });
    const srcFile = join(rootPath, 'src', 'foo.ts');
    await writeFile(srcFile, 'export function bar() {}', 'utf-8');

    const { McpWatcher } = await import('./mcp-watcher.js');
    const watcher = new McpWatcher({ rootPath, outputPath });
    await watcher.handleChange(srcFile);

    const updated = JSON.parse(await readFile(contextPath, 'utf-8')) as LLMContext;
    const entries = updated.signatures?.filter(s => s.path === 'src/foo.ts');
    expect(entries).toHaveLength(1);   // no duplicate
  });

  it('inserts a new entry when the file was not previously indexed', async () => {
    const ctx = makeContext({
      signatures: [{ path: 'src/other.ts', language: 'TypeScript', entries: [] }],
    });
    const { rootPath, outputPath, contextPath } = await setupProject(ctx);

    const srcFile = join(rootPath, 'new.ts');
    await writeFile(srcFile, 'export function baz() {}', 'utf-8');

    const { McpWatcher } = await import('./mcp-watcher.js');
    const watcher = new McpWatcher({ rootPath, outputPath });
    await watcher.handleChange(srcFile);

    const updated = JSON.parse(await readFile(contextPath, 'utf-8')) as LLMContext;
    expect(updated.signatures?.some(s => s.path === 'new.ts')).toBe(true);
    expect(updated.signatures?.some(s => s.path === 'src/other.ts')).toBe(true);
  });

  it('skips test files and does not write llm-context.json', async () => {
    const ctx = makeContext();
    const { rootPath, outputPath, contextPath } = await setupProject(ctx);
    const before = await readFile(contextPath, 'utf-8');

    const testFile = join(rootPath, 'auth.test.ts');
    await writeFile(testFile, 'it("test", () => {})', 'utf-8');

    const { McpWatcher } = await import('./mcp-watcher.js');
    const watcher = new McpWatcher({ rootPath, outputPath });
    await watcher.handleChange(testFile);

    const after = await readFile(contextPath, 'utf-8');
    expect(after).toBe(before);   // unchanged
  });

  it('skips files with unknown language', async () => {
    const ctx = makeContext();
    const { rootPath, outputPath, contextPath } = await setupProject(ctx);
    const before = await readFile(contextPath, 'utf-8');

    const txtFile = join(rootPath, 'notes.txt');
    await writeFile(txtFile, 'some text', 'utf-8');

    const { McpWatcher } = await import('./mcp-watcher.js');
    const watcher = new McpWatcher({ rootPath, outputPath });
    await watcher.handleChange(txtFile);

    const after = await readFile(contextPath, 'utf-8');
    expect(after).toBe(before);
  });

  it('skips a GitHub Actions workflow file change (IaC is analyze-time only)', async () => {
    // A `.github/workflows/*.yml` edit must be a no-op for the incremental watcher —
    // detectLanguage returns 'unknown' for it, so it never reaches the call-graph /
    // node-deletion path (the proposal's safety claim; same posture as all IaC YAML).
    const ctx = makeContext();
    const { rootPath, outputPath, contextPath } = await setupProject(ctx);
    const before = await readFile(contextPath, 'utf-8');

    const wfDir = join(rootPath, '.github', 'workflows');
    await mkdir(wfDir, { recursive: true });
    const wfFile = join(wfDir, 'ci.yml');
    await writeFile(wfFile, 'name: CI\non: push\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n', 'utf-8');

    const { McpWatcher } = await import('./mcp-watcher.js');
    const watcher = new McpWatcher({ rootPath, outputPath });
    await expect(watcher.handleChange(wfFile)).resolves.not.toThrow();

    const after = await readFile(contextPath, 'utf-8');
    expect(after).toBe(before);   // unchanged — workflow file skipped
  });

  it('warns to stderr and does not throw when llm-context.json is missing', async () => {
    const rootPath = await mkdtemp(join(tmpdir(), 'mcp-watcher-missing-'));
    const outputPath = join(rootPath, '.openlore', 'analysis');
    // Do NOT create outputPath — simulate analyze never having been run

    const srcFile = join(rootPath, 'foo.ts');
    await writeFile(srcFile, 'export function x() {}', 'utf-8');

    const { McpWatcher } = await import('./mcp-watcher.js');
    const watcher = new McpWatcher({ rootPath, outputPath });
    await expect(watcher.handleChange(srcFile)).resolves.not.toThrow();
    expect(stderrSpy).toHaveBeenCalledWith(expect.stringContaining('run analyze first'));
  });

  it('warns to stderr and does not throw when llm-context.json is corrupted', async () => {
    const rootPath = await mkdtemp(join(tmpdir(), 'mcp-watcher-corrupt-'));
    const outputPath = join(rootPath, '.openlore', 'analysis');
    await mkdir(outputPath, { recursive: true });
    await writeFile(join(outputPath, 'llm-context.json'), '{ invalid json !!!', 'utf-8');

    const srcFile = join(rootPath, 'foo.ts');
    await writeFile(srcFile, 'export function x() {}', 'utf-8');

    const { McpWatcher } = await import('./mcp-watcher.js');
    const watcher = new McpWatcher({ rootPath, outputPath });
    await expect(watcher.handleChange(srcFile)).resolves.not.toThrow();
    expect(stderrSpy).toHaveBeenCalledWith(expect.stringContaining('run analyze first'));
  });

  // ── SQLite edge update path ───────────────────────────────────────────────────

  it('updates edges in call-graph.db when DB is present and content changed', async () => {
    const ctx = makeContext();
    const { rootPath, outputPath } = await setupProject(ctx);

    // Seed the DB with a stale edge from src/a.ts to src/b.ts (relative paths — DB convention)
    const store = EdgeStore.open(EdgeStore.dbPath(outputPath));
    const staleEdge: CallEdge = {
      callerId: 'src/a.ts::foo',
      calleeId: 'src/b.ts::bar',
      calleeName: 'bar',
      confidence: 'name_only',
    };
    store.insertEdges([staleEdge]);
    store.close();

    await mkdir(join(rootPath, 'src'), { recursive: true });
    const srcFile = join(rootPath, 'src', 'a.ts');
    // New content: foo no longer exists, only baz
    await writeFile(srcFile, 'export function baz() {}', 'utf-8');

    const { McpWatcher } = await import('./mcp-watcher.js');
    const watcher = new McpWatcher({ rootPath, outputPath });
    await watcher.handleChange(srcFile);

    // Stale edge (foo → bar) should be gone since we deleted edges for src/a.ts
    const store2 = EdgeStore.open(EdgeStore.dbPath(outputPath));
    const { outgoing } = store2.getEdgesForFile('src/a.ts');
    store2.close();
    // baz() doesn't call anything → 0 outgoing edges; stale edge was removed
    expect(outgoing.filter(e => e.calleeName === 'bar')).toHaveLength(0);
  });

  it('recomputes the CFG/def-use overlay on a file edit, matching a fresh build (spec: incrementality)', async () => {
    const ctx = makeContext();
    const { rootPath, outputPath } = await setupProject(ctx);
    await mkdir(join(rootPath, 'src'), { recursive: true });
    const rel = 'src/calc.ts';
    const srcFile = join(rootPath, rel);

    const { CallGraphBuilder } = await import('../analyzer/call-graph.js');
    // Seed the DB with the v1 overlay + node + file hash so the watcher sees a real change.
    const v1 = 'export function calc(a: number) {\n  let x = a;\n  return x;\n}';
    await writeFile(srcFile, v1, 'utf-8');
    const buildOverlay = async (content: string) => {
      const r = await new CallGraphBuilder().build([{ path: rel, content, language: 'TypeScript' }]);
      return { nodes: Array.from(r.nodes.values()), cfgs: r.cfgs! };
    };
    const { createHash } = await import('node:crypto');
    const store = EdgeStore.open(EdgeStore.dbPath(outputPath));
    const b1 = await buildOverlay(v1);
    store.insertNodes(b1.nodes);
    store.insertCfgs([...b1.cfgs].map(([id, cfg]) => ({ functionId: id, filePath: rel, cfg })));
    store.setFileHash(rel, createHash('sha256').update(v1).digest('hex'));
    store.close();

    // Edit the file: add a reassignment so the overlay genuinely changes.
    const v2 = 'export function calc(a: number) {\n  let x = a;\n  x = x + 1;\n  return x;\n}';
    await writeFile(srcFile, v2, 'utf-8');

    const { McpWatcher } = await import('./mcp-watcher.js');
    await new McpWatcher({ rootPath, outputPath }).handleChange(srcFile);

    // The persisted overlay must equal a fresh full build of v2 (intra-procedural
    // ⇒ incremental == full), and must NOT be the stale v1.
    const expected = await buildOverlay(v2);
    const store2 = EdgeStore.open(EdgeStore.dbPath(outputPath));
    const stored = store2.getCfg('src/calc.ts::calc');
    store2.close();
    expect(stored).toBeTruthy();
    expect(stored).toEqual(expected.cfgs.get('src/calc.ts::calc'));
    // v1 had `return x` depend on def@2; v2 must now depend on the x=x+1 def@3.
    const toReturn = stored!.defUse.filter(e => e.variable === 'x' && e.useLine === 4);
    expect(toReturn.every(e => e.defLine === 3)).toBe(true);
  });

  it('a C# edit refreshes (does NOT wipe) its nodes/overlay — watcher graph-lang coverage', async () => {
    // C# (.cs) matches SOURCE_EXTENSIONS, so the watcher must also graph it,
    // otherwise editing a .cs file made buildGraphSubset return empty and the
    // swap wiped the file's nodes + overlay (graph-coverage regression).
    const ctx = makeContext();
    const { rootPath, outputPath } = await setupProject(ctx);
    await mkdir(join(rootPath, 'src'), { recursive: true });
    const rel = 'src/A.cs';
    const srcFile = join(rootPath, rel);
    const { CallGraphBuilder } = await import('../analyzer/call-graph.js');
    const { createHash } = await import('node:crypto');
    const v1 = 'class A { int f(int a){ int x=a; return x; } }';
    await writeFile(srcFile, v1, 'utf-8');
    const r = await new CallGraphBuilder().build([{ path: rel, content: v1, language: 'C#' }]);
    const store = EdgeStore.open(EdgeStore.dbPath(outputPath));
    store.insertNodes(Array.from(r.nodes.values()));
    store.insertCfgs([...r.cfgs!].map(([id, cfg]) => ({ functionId: id, filePath: rel, cfg })));
    store.setFileHash(rel, createHash('sha256').update(v1).digest('hex'));
    store.close();

    await writeFile(srcFile, 'class A { int f(int a){ int x=a; x=x+1; return x; } }', 'utf-8');
    const { McpWatcher } = await import('./mcp-watcher.js');
    await new McpWatcher({ rootPath, outputPath }).handleChange(srcFile);

    const store2 = EdgeStore.open(EdgeStore.dbPath(outputPath));
    const nodes = store2.getNodesForFile(rel);
    const overlay = store2.getCfg('src/A.cs::A.f');
    store2.close();
    expect(nodes.length).toBe(1);   // node preserved, not wiped
    expect(overlay).toBeTruthy();   // overlay refreshed, not wiped
  });

  it('skips re-index when file content is unchanged (hash cache hit)', async () => {
    const ctx = makeContext();
    const { rootPath, outputPath, contextPath } = await setupProject(ctx);

    await mkdir(join(rootPath, 'src'), { recursive: true });
    const srcFile = join(rootPath, 'src', 'stable.ts');
    const content = 'export function stable() {}';
    await writeFile(srcFile, content, 'utf-8');

    // Seed hash cache with the same content (relative path — DB convention)
    const store = EdgeStore.open(EdgeStore.dbPath(outputPath));
    const { createHash } = await import('node:crypto');
    store.setFileHash('src/stable.ts', createHash('sha256').update(content).digest('hex'));
    store.close();

    const before = await readFile(contextPath, 'utf-8');

    const { McpWatcher } = await import('./mcp-watcher.js');
    const watcher = new McpWatcher({ rootPath, outputPath });
    await watcher.handleChange(srcFile);

    // llm-context.json must not be written: the only changed file was a no-op
    // autosave (hash hit), so the batch has nothing to persist.
    const after = await readFile(contextPath, 'utf-8');
    expect(after).toBe(before);
  });
});

// ── Vector update path (updateVectors → VectorIndex.updateFiles) ────────────────

describe('McpWatcher vector update (Spec 13.1 — row-level updateFiles)', () => {
  let stderrSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });

  afterEach(() => {
    stderrSpy.mockRestore();
    vi.restoreAllMocks();
    vi.resetModules();
    _resetContextCacheForTesting();
  });

  it('calls VectorIndex.updateFiles with a null embedder when no embedding service is available (BM25 refresh)', async () => {
    const cg = makeCallGraph();
    const ctx = makeContext({ callGraph: cg });
    const { rootPath, outputPath } = await setupProject(ctx);

    await mkdir(join(outputPath, 'vector-index'), { recursive: true });
    await writeFile(join(outputPath, 'vector-index', '.keep'), '', 'utf-8');

    const mockUpdate = vi.fn().mockResolvedValue({ embedded: 0, reused: 0, total: 1, hasEmbeddings: false });
    vi.doMock('../analyzer/vector-index.js', () => ({
      VectorIndex: { exists: vi.fn().mockReturnValue(true), updateFiles: mockUpdate },
    }));
    vi.doMock('../analyzer/embedding-service.js', () => ({
      EmbeddingService: {
        fromEnv: vi.fn().mockImplementation(() => { throw new Error('no EMBED_BASE_URL'); }),
        fromConfig: vi.fn().mockReturnValue(null),
      },
    }));
    vi.doMock('./config-manager.js', () => ({
      readOpenLoreConfig: vi.fn().mockResolvedValue(null),
    }));

    const srcFile = join(rootPath, 'index.ts');
    await writeFile(srcFile, 'export function foo() {}', 'utf-8');

    const { McpWatcher } = await import('./mcp-watcher.js');
    const watcher = new McpWatcher({ rootPath, outputPath });
    await watcher.handleChange(srcFile);

    expect(mockUpdate).toHaveBeenCalledWith(
      outputPath,
      expect.any(Array),   // changed nodes (empty here — no edge store)
      expect.any(Set),     // changed file paths
      expect.any(Array),   // signatures
      expect.any(Set),     // hub ids
      expect.any(Set),     // entry ids
      null,                // embedder unavailable → BM25 refresh
      expect.any(Map),     // file contents
    );
  });

  it('calls VectorIndex.updateFiles with the embedder when one is available', async () => {
    const cg = makeCallGraph();
    const ctx = makeContext({ callGraph: cg });
    const { rootPath, outputPath } = await setupProject(ctx);

    await mkdir(join(outputPath, 'vector-index'), { recursive: true });
    await writeFile(join(outputPath, 'vector-index', '.keep'), '', 'utf-8');

    const mockUpdate = vi.fn().mockResolvedValue({ embedded: 3, reused: 1, total: 4, hasEmbeddings: true });
    const mockEmbedSvc = {};

    vi.doMock('../analyzer/vector-index.js', () => ({
      VectorIndex: { exists: vi.fn().mockReturnValue(true), updateFiles: mockUpdate },
    }));
    vi.doMock('../analyzer/embedding-service.js', () => ({
      EmbeddingService: {
        fromEnv: vi.fn().mockReturnValue(mockEmbedSvc),
        fromConfig: vi.fn(),
      },
    }));
    vi.doMock('./config-manager.js', () => ({
      readOpenLoreConfig: vi.fn().mockResolvedValue(null),
    }));

    const srcFile = join(rootPath, 'index.ts');
    await writeFile(srcFile, 'export function foo() {}', 'utf-8');

    const { McpWatcher } = await import('./mcp-watcher.js');
    const watcher = new McpWatcher({ rootPath, outputPath });
    await watcher.handleChange(srcFile);

    expect(mockUpdate).toHaveBeenCalledWith(
      outputPath,
      expect.any(Array),
      expect.any(Set),
      expect.any(Array),
      expect.any(Set),
      expect.any(Set),
      mockEmbedSvc,
      expect.any(Map),
    );
  });

  it('logs an embed error and does not throw when VectorIndex.updateFiles throws', async () => {
    const cg = makeCallGraph();
    const ctx = makeContext({ callGraph: cg });
    const { rootPath, outputPath } = await setupProject(ctx);

    await mkdir(join(outputPath, 'vector-index'), { recursive: true });
    await writeFile(join(outputPath, 'vector-index', '.keep'), '', 'utf-8');

    vi.doMock('../analyzer/vector-index.js', () => ({
      VectorIndex: {
        exists: vi.fn().mockReturnValue(true),
        updateFiles: vi.fn().mockRejectedValue(new Error('LanceDB connection failed')),
      },
    }));
    vi.doMock('../analyzer/embedding-service.js', () => ({
      EmbeddingService: {
        fromEnv: vi.fn().mockReturnValue({}),
        fromConfig: vi.fn(),
      },
    }));
    vi.doMock('./config-manager.js', () => ({
      readOpenLoreConfig: vi.fn().mockResolvedValue(null),
    }));

    const srcFile = join(rootPath, 'index.ts');
    await writeFile(srcFile, 'export function foo() {}', 'utf-8');

    const { McpWatcher } = await import('./mcp-watcher.js');
    const watcher = new McpWatcher({ rootPath, outputPath });
    await expect(watcher.handleChange(srcFile)).resolves.not.toThrow();
    expect(stderrSpy).toHaveBeenCalledWith(
      expect.stringContaining('embed error'),
    );
  });
});

// ── Coalescing queue (Spec 13.1) ───────────────────────────────────────────────

describe('McpWatcher coalescing queue', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('coalesces rapid changes to the same file into a single batch flush', async () => {
    const { McpWatcher } = await import('./mcp-watcher.js');
    const watcher = new McpWatcher({ rootPath: FIXTURE_ROOT, debounceMs: 200, embed: false });
     
    const spy = vi.spyOn(watcher as any, 'handleBatch').mockResolvedValue(undefined);
    const enqueue = (watcher as unknown as { enqueue(p: string): void }).enqueue.bind(watcher);

    for (let i = 0; i < 5; i++) enqueue(join(FIXTURE_ROOT, 'src', 'foo.ts'));

    await vi.runAllTimersAsync();
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('coalesces changes across DIFFERENT files into ONE batch (G2)', async () => {
    const { McpWatcher } = await import('./mcp-watcher.js');
    const watcher = new McpWatcher({ rootPath: FIXTURE_ROOT, debounceMs: 200, embed: false });
     
    const spy = vi.spyOn(watcher as any, 'handleBatch').mockResolvedValue(undefined);
    const enqueue = (watcher as unknown as { enqueue(p: string): void }).enqueue.bind(watcher);

    enqueue(join(FIXTURE_ROOT, 'src', 'a.ts'));
    enqueue(join(FIXTURE_ROOT, 'src', 'b.ts'));

    await vi.runAllTimersAsync();
    // One flush carrying both paths — not one flush per file.
    expect(spy).toHaveBeenCalledTimes(1);
    const batch = spy.mock.calls[0][0] as string[];
    expect(new Set(batch)).toEqual(new Set([join(FIXTURE_ROOT, 'src', 'a.ts'), join(FIXTURE_ROOT, 'src', 'b.ts')]));
  });

  it('processes changes that arrive while a flush is in flight (no drop, single-flight)', async () => {
    const { McpWatcher } = await import('./mcp-watcher.js');
    const watcher = new McpWatcher({ rootPath: FIXTURE_ROOT, debounceMs: 100, embed: false });

    let resolveFirst!: () => void;
    const firstCall = new Promise<void>(r => { resolveFirst = r; });
    let calls = 0;
     
    vi.spyOn(watcher as any, 'handleBatch').mockImplementation(async () => {
      calls++;
      if (calls === 1) await firstCall;
    });
    const enqueue = (watcher as unknown as { enqueue(p: string): void }).enqueue.bind(watcher);

    enqueue(join(FIXTURE_ROOT, 'src', 'a.ts'));
    await vi.advanceTimersByTimeAsync(100);
    expect(calls).toBe(1); // first flush running, blocked

    // New change arrives while busy — accumulates in pending, not dropped.
    enqueue(join(FIXTURE_ROOT, 'src', 'b.ts'));
    await vi.advanceTimersByTimeAsync(100);
    expect(calls).toBe(1); // still single-flight

    resolveFirst();
    await vi.advanceTimersByTimeAsync(200);
    expect(calls).toBe(2); // pending 'b.ts' flushed after the first finished
  });

  it('retries SQLITE_BUSY, then defers the batch without dropping it', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const { McpWatcher } = await import('./mcp-watcher.js');
    const watcher = new McpWatcher({ rootPath: FIXTURE_ROOT, debounceMs: 100, embed: false });

    let calls = 0;
    const handleBatch = vi.spyOn(watcher as any, 'handleBatch').mockImplementation(async () => {
      calls++;
      if (calls <= 4) throw new Error('SQLITE_BUSY: database is locked');
    });
    const enqueue = (watcher as unknown as { enqueue(p: string): void }).enqueue.bind(watcher);

    enqueue(join(FIXTURE_ROOT, 'src', 'contended.ts'));
    await vi.runAllTimersAsync();

    expect(handleBatch).toHaveBeenCalledTimes(5);
    expect(handleBatch.mock.calls[4][0]).toEqual([join(FIXTURE_ROOT, 'src', 'contended.ts')]);
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining('deferred 1 change(s)'));
    stderr.mockRestore();
  });

  it('defers a batch when the spec-index lock times out', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const { McpWatcher } = await import('./mcp-watcher.js');
    const watcher = new McpWatcher({ rootPath: FIXTURE_ROOT, debounceMs: 100, embed: false });
    const specFile = join(FIXTURE_ROOT, 'openspec', 'specs', 'auth', 'spec.md');
    vi.spyOn(watcher as any, 'recordSpecIndexChanges')
      .mockRejectedValue(new SpecIndexLockTimeoutError(30_000));

    await (watcher as unknown as {
      flushBatchWithBusyRetry(batch: string[], deletions: string[]): Promise<void>;
    }).flushBatchWithBusyRetry([specFile], []);

    expect((watcher as unknown as { pending: Set<string> }).pending.has(specFile)).toBe(true);
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining('deferred 1 change(s)'));
    stderr.mockRestore();
  });
});

describe('McpWatcher SQLite contention', () => {
  it('retries after a real write lock outlives busy_timeout', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const ctx = makeContext({ callGraph: makeCallGraph() });
    const { rootPath, outputPath } = await setupProject(ctx);
    const srcFile = join(rootPath, 'contended.ts');
    await writeFile(srcFile, 'export function contended() { return 1; }', 'utf-8');
    EdgeStore.openForAnalyze(EdgeStore.dbPath(outputPath)).close();

    const childScript = `
      import { DatabaseSync } from 'node:sqlite';
      const db = new DatabaseSync(process.argv[1]);
      db.exec('BEGIN IMMEDIATE');
      process.stdout.write('locked\\n');
      setTimeout(() => { db.exec('ROLLBACK'); db.close(); }, 5500);
    `;
    const child = spawn(process.execPath, ['--input-type=module', '-e', childScript, EdgeStore.dbPath(outputPath)], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    await new Promise<void>((resolve, reject) => {
      child.once('error', reject);
      child.stdout.once('data', () => resolve());
      child.stderr.once('data', (chunk) => reject(new Error(String(chunk))));
    });

    try {
      const { McpWatcher } = await import('./mcp-watcher.js');
      const watcher = new McpWatcher({ rootPath, outputPath, embed: false });
      await (watcher as unknown as {
        flushBatchWithBusyRetry(batch: string[], deletions: string[]): Promise<void>;
      }).flushBatchWithBusyRetry([srcFile], []);

      const store = EdgeStore.open(EdgeStore.dbPath(outputPath));
      try {
        expect(store.getFileHash('contended.ts')).not.toBeNull();
      } finally {
        store.close();
      }
      expect(stderr).not.toHaveBeenCalledWith(expect.stringContaining('deferred 1 change(s)'));
    } finally {
      if (child.exitCode === null) child.kill('SIGTERM');
      stderr.mockRestore();
    }
  }, 15_000);
});

// ── start / stop ──────────────────────────────────────────────────────────────

describe('McpWatcher start/stop', () => {
  it('starts without throwing and stop resolves', async () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const { McpWatcher } = await import('./mcp-watcher.js');
    const watcher = new McpWatcher({ rootPath: FIXTURE_ROOT });
    await expect(watcher.start()).resolves.not.toThrow();
    await expect(watcher.stop()).resolves.not.toThrow();
  });

  it('discloses a batch that remains contended during shutdown', async () => {
    vi.useFakeTimers();
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const { McpWatcher } = await import('./mcp-watcher.js');
      const watcher = new McpWatcher({ rootPath: FIXTURE_ROOT, embed: false });
      vi.spyOn(watcher as any, 'handleBatch').mockRejectedValue(new Error('SQLITE_LOCKED: database table is locked'));
      (watcher as unknown as { enqueue(path: string): void }).enqueue(join(FIXTURE_ROOT, 'src', 'a.ts'));

      const stopped = watcher.stop();
      await vi.runAllTimersAsync();
      await stopped;

      expect(stderr).toHaveBeenCalledWith(expect.stringContaining('stopped with 1 change(s)'));
      expect(stderr).toHaveBeenCalledWith(expect.stringContaining('run analyze to reconcile'));
    } finally {
      stderr.mockRestore();
      vi.useRealTimers();
    }
  });
});

describe('isIgnoredRelPath — build/dependency dirs are never watched (EMFILE guard)', () => {
  // These dirs can hold hundreds of thousands of files; watching them recursively
  // EMFILEs on the first tool call. Regression guard for the proxilion (Rust,
  // 75GB target/) first-run failure. Paths are RELATIVE to the watch root.
  const ignored = [
    'target',                                   // the dir itself must match
    'target/debug/build/foo.rs',                // Rust
    'node_modules/pkg/index.js',                // JS deps
    'dist/bundle.js',                           // JS build
    'build/output.js',
    '.next/server/page.js',                     // Next.js
    'coverage/lcov.info',
    '.venv/lib/python3.12/site.py',             // Python venv
    '__pycache__/mod.cpython-312.pyc',
    '.mypy_cache/x.json',
    'vendor/golang.org/x/net/http.go',          // Go vendored
    '.gradle/caches/x.jar',                      // JVM
    'obj/Debug/app.dll',                        // .NET
    '.git/objects/ab/cdef',                     // VCS
    '.openlore/analysis/llm-context.json',
    'crates/proxy/target/debug/x.rs',           // nested target/ deep in the tree
  ];

  const watched = [
    'src/main.rs',
    'crates/proxy/src/forwarder/siem.rs',
    'src/index.ts',
    'lib/handler.py',
    'pkg/server.go',
    'src/my-target-helper.rs',                  // 'target' as a substring, not a segment
    'src/build-config.ts',                      // 'build' as a substring, not a segment
  ];

  it('ignores known build/dependency/cache/VCS directories (incl. the dir itself + nested)', async () => {
    const { isIgnoredRelPath } = await import('./mcp-watcher.js');
    for (const p of ignored) {
      expect(isIgnoredRelPath(p), `${p} should be ignored`).toBe(true);
    }
  });

  it('still watches genuine source files (no substring false-positives)', async () => {
    const { isIgnoredRelPath } = await import('./mcp-watcher.js');
    for (const p of watched) {
      expect(isIgnoredRelPath(p), `${p} should be watched`).toBe(false);
    }
    // The watch root itself ('' or '.') must not be ignored.
    expect(isIgnoredRelPath('')).toBe(false);
    expect(isIgnoredRelPath('.')).toBe(false);
  });

  it('does not watch an untracked file under a build-named folder the walk prunes', async () => {
    // The two lanes must not disagree about one file. Of the ambiguous names only `build`,
    // `target` and `obj` are on the watcher's own deny list, so an untracked `out/bundle.ts`,
    // `android/gen.js`, `ios/x.m` or `bin/tool.py` was watched and indexed LIVE while the walk
    // pruned it as untracked — the index then held a file no analyze would ever produce.
    const { isIgnoredRelPath } = await import('./mcp-watcher.js');
    // The AMBIGUOUS names only. `gen/`, which the walk prunes by name whatever git says, is a
    // different and pre-existing asymmetry: the watcher's deny list is startup-only by design.
    for (const p of ['out/bundle.ts', 'android/gen.js', 'ios/x.m', 'bin/tool.py']) {
      expect(isIgnoredRelPath(p), `${p} should not be watched`).toBe(true);
    }
    // And still watched when git vouched for it, which is the whole point of the change.
    const tracked = { files: new Set(['out/bundle.ts']), openDirs: new Set(['out']) };
    expect(isIgnoredRelPath('out/bundle.ts', tracked)).toBe(false);
    expect(isIgnoredRelPath('out/other.ts', tracked)).toBe(true);
  });

  it('ignores test-file suffixes', async () => {
    const { isIgnoredRelPath } = await import('./mcp-watcher.js');
    expect(isIgnoredRelPath('src/foo.test.ts')).toBe(true);
    expect(isIgnoredRelPath('src/foo.spec.js')).toBe(true);
  });

  it('handles windows-style separators', async () => {
    const { isIgnoredRelPath } = await import('./mcp-watcher.js');
    expect(isIgnoredRelPath('target\\debug\\x.rs')).toBe(true);
    expect(isIgnoredRelPath('src\\main.rs')).toBe(false);
  });

  // change: index-committed-build-sources
  describe('a folder git tracks source in', () => {
    const tracked = {
      files: new Set(['pkg/build/http.ts']),
      openDirs: new Set(['pkg', 'pkg/build']),
    };

    it('watches the tracked file and the folders above it', async () => {
      const { isIgnoredRelPath } = await import('./mcp-watcher.js');
      expect(isIgnoredRelPath('pkg/build', tracked)).toBe(false);
      expect(isIgnoredRelPath('pkg/build/http.ts', tracked)).toBe(false);
      expect(isIgnoredRelPath('pkg/build/', tracked)).toBe(false);
      expect(isIgnoredRelPath('pkg\\build\\http.ts', tracked)).toBe(false);
    });

    it('does not watch the untracked files beside it', async () => {
      const { isIgnoredRelPath } = await import('./mcp-watcher.js');
      expect(isIgnoredRelPath('pkg/build/out.js', tracked)).toBe(true);
      expect(isIgnoredRelPath('pkg/build/nested', tracked)).toBe(true);
    });

    it('still never watches a dependency tree, whatever git tracks', async () => {
      const { isIgnoredRelPath } = await import('./mcp-watcher.js');
      const vendored = {
        files: new Set(['node_modules/build/x.ts']),
        openDirs: new Set(['node_modules', 'node_modules/build']),
      };
      expect(isIgnoredRelPath('node_modules/build/x.ts', vendored)).toBe(true);
    });

    it('keeps the name rule when git could not be asked', async () => {
      const { isIgnoredRelPath } = await import('./mcp-watcher.js');
      expect(isIgnoredRelPath('pkg/build/http.ts')).toBe(true);
    });

    // The walk normalizes git's keys to NFC and so must this lane, or the index and the live
    // lane disagree about one file: on macOS git holds `café` composed while the disk hands
    // chokidar the decomposed spelling, so the tracked file was indexed and never watched.
    // Asserted on the spellings themselves rather than on a file on disk, so it is a real test
    // on Linux CI too, where the filesystem preserves whatever bytes were written.
    it('matches git\'s composed key against a decomposed path', async () => {
      const { isIgnoredRelPath } = await import('./mcp-watcher.js');
      const composed = 'pkg/build/caf\u00e9.ts';
      const decomposed = 'pkg/build/cafe\u0301.ts';
      expect(composed).not.toBe(decomposed);
      const accented = {
        files: new Set([composed]),
        openDirs: new Set(['pkg', 'pkg/build']),
      };
      expect(isIgnoredRelPath(composed, accented)).toBe(false);
      expect(isIgnoredRelPath(decomposed, accented)).toBe(false);
    });
  });

  // The load-bearing half: the gitignore bypass and the git listing itself. The cases above all
  // hand `isIgnoredRelPath` a literal, so deleting either of these from the watcher left them
  // green. change: index-committed-build-sources
  describe('the git listing the watcher loads', () => {
    const git = async (cwd: string, ...args: string[]): Promise<void> => {
      await new Promise<void>((done, fail) => {
        const child = spawn('git', args, { cwd, stdio: 'ignore' });
        child.on('error', fail);
        child.on('exit', code => code === 0 ? done() : fail(new Error(`git ${args[0]} exited ${code}`)));
      });
    };

    it('reads what git tracks, with the walk\'s own rule', async () => {
      const root = await mkdtemp(join(tmpdir(), 'ol-watch-git-'));
      await git(root, 'init', '-b', 'main');
      await git(root, 'config', 'user.email', 't@example.com');
      await git(root, 'config', 'user.name', 'T');
      await mkdir(join(root, 'pkg', 'build'), { recursive: true });
      await writeFile(join(root, '.gitignore'), 'pkg/build/\n');
      await writeFile(join(root, 'pkg', 'build', 'http.ts'), 'export const a = 1;\n');
      await writeFile(join(root, 'pkg', 'build', 'bundle.min.js'), 'var a=1\n');
      await writeFile(join(root, 'pkg', 'build', 'app.js'), 'var b=2\n');
      await writeFile(join(root, 'pkg', 'build', 'app.js.map'), '{"version":3}\n');
      await writeFile(join(root, 'pkg', 'main.ts'), 'export const b = 2;\n');
      await git(
        root, 'add', '-f', 'pkg/build/http.ts', 'pkg/build/bundle.min.js', 'pkg/build/app.js',
        'pkg/build/app.js.map', 'pkg/main.ts', '.gitignore',
      );

      const { loadTrackedAmbiguousSourceForTesting, isIgnoredRelPath } = await import('./mcp-watcher.js');
      const tracked = await loadTrackedAmbiguousSourceForTesting(root);
      expect(tracked).toBeDefined();
      // The force-added source is watched even though `.gitignore` names its folder…
      expect(isIgnoredRelPath('pkg/build/http.ts', tracked)).toBe(false);
      // …the minified bundle beside it is not source by the walk's own rule, so it neither
      // opens the folder on its own nor is watched…
      expect(tracked!.files.has('pkg/build/bundle.min.js')).toBe(false);
      // …and nor is the file whose source map git tracks beside it: the walk reads the same
      // signal, so watching it would insert a compiled twin the next `analyze` removes.
      expect(tracked!.files.has('pkg/build/app.js')).toBe(false);
      expect(isIgnoredRelPath('pkg/build/app.js', tracked)).toBe(true);
      // …and an untracked file in the opened folder is still build output.
      expect(isIgnoredRelPath('pkg/build/later.js', tracked)).toBe(true);

      // The whole decision, not one clause of it. `isIgnoredRelPath` admitting the file proved
      // nothing on its own: the watcher's predicate also asks the watch policy, which re-read the
      // same `.gitignore` and refused — so the vouch changed nothing in the one case it exists
      // for, and every edit to a file `analyze` had indexed was dropped by the live lane.
      const { ConfigurationWatchPolicy } = await import('../configuration/watch-policy.js');
      const { FilePolicyResolver } = await import('../configuration/policy.js');
      const policy = new ConfigurationWatchPolicy(root, new FilePolicyResolver({ rules: [] }), []);
      const { vouchedByGitForTesting } = await import('./mcp-watcher.js');
      for (const path of ['pkg/build', 'pkg/build/http.ts']) {
        const vouched = vouchedByGitForTesting(path, tracked);
        expect(vouched).toBe(true);
        expect(policy.admitted(path, path === 'pkg/build', vouched)).toBe(true);
      }
      // The operator's own exclusion still decides: the vouch lifts the repository's ignore
      // files, nothing else.
      const excluded = new ConfigurationWatchPolicy(root, new FilePolicyResolver({ rules: [] }), ['pkg/build/**']);
      expect(excluded.admitted('pkg/build/http.ts', false, true)).toBe(false);

      // And `.openlore-ignore` still decides. The vouch is the author saying a `.gitignore` rule
      // does not describe this file; it says nothing about the OPERATOR's own boundary, which
      // outranks `git add -f` in the walk — so lifting it here would have the watcher live-index
      // a path the walk refuses with reason `openlore-ignore`, the lane divergence inverted.
      await writeFile(join(root, '.openlore-ignore'), 'pkg/build/\n');
      const refused = new ConfigurationWatchPolicy(root, new FilePolicyResolver({ rules: [] }), []);
      expect(refused.admitted('pkg/build/http.ts', false, true)).toBe(false);
      // The repository's own ignore file is still lifted by the vouch.
      await rm(join(root, '.openlore-ignore'));
      const lifted = new ConfigurationWatchPolicy(root, new FilePolicyResolver({ rules: [] }), []);
      expect(lifted.admitted('pkg/build/http.ts', false, true)).toBe(true);
    });

    it('is passed to every decision the live lane makes', async () => {
      // A STRUCTURAL guard, because the two real call sites cannot be reached from a unit test:
      // one is inside the chokidar `ignored` predicate, the other inside `countSourceFiles`'s
      // recursive walk. Dropping the tracked set from both deletes the whole feature from the
      // live lane — a committed `build/*.ts` is neither watched nor counted — and every test in
      // this file stayed green, because they all call `isIgnoredRelPath` directly.
      //
      // So the claim this pins is narrow and checkable: no call that decides what to WATCH may
      // ask the question without the git list. The one call deliberately without it is the
      // nested-gitignore scope loader, which runs before the list is read.
      const root = resolve(import.meta.dirname, '../..');
      const text = await readFile(resolve(root, 'core/services/mcp-watcher.ts'), 'utf-8');
      // A BALANCED argument scan, so wrapping the first argument (`isIgnoredRelPath(norm(rel),
      // tracked)`) does not break the guard with a nonsense diagnosis.
      const calls: string[] = [];
      const call = 'isIgnoredRelPath(';
      for (let at = text.indexOf(call); at >= 0; at = text.indexOf(call, at + 1)) {
        let depth = 0;
        for (let j = at + call.length - 1; j < text.length; j++) {
          if (text[j] === '(') depth++;
          else if (text[j] === ')' && --depth === 0) {
            calls.push(text.slice(at + call.length, j).trim());
            break;
          }
        }
      }
      // The definition's own signature, by its parameter name.
      const live = calls.filter(args => !args.startsWith('relPath:'));
      expect(live.length).toBeGreaterThanOrEqual(3);

      // The second argument must be one of the NAMES that hold the git list, not merely
      // something called `tracked…`: a local `const trackedNone = undefined` passed at both
      // walk sites deletes the whole feature from the live lane, and a name-shaped check
      // admitted it.
      const HOLDS_THE_LIST = /,\s*(?:this\.trackedAmbiguous|trackedAmbiguous|tracked)\s*$/;
      const withoutList = live.filter(args => !HOLDS_THE_LIST.test(args));
      // Exactly one call decides anything without the list: `loadGitignoreScopes`' own walk,
      // which runs before the list is read and only chooses which nested `.gitignore` files to
      // LOAD. Identified by the function it is in rather than by its local variable's name, so
      // renaming that variable does not fail this for the wrong reason.
      expect(withoutList.length).toBe(1);
      const scopes = text.slice(text.indexOf('async function loadGitignoreScopes'));
      expect(scopes.slice(0, scopes.indexOf('\nasync function')))
        .toContain(`isIgnoredRelPath(${withoutList[0]})`);

      // The WATCH POLICY has to be asked the same way. The guard above watched one function and
      // the vouch was threaded into two call sites and not the third — `watched()`, the gate every
      // `change` and `add` event passes through — so chokidar delivered the event for a committed
      // build folder and it was discarded there: the file `analyze` indexed, never live-updated.
      const policyCalls: string[] = [];
      for (const marker of ['watchPolicy.admitted(', 'watchPolicy?.admitted(']) {
        for (let at = text.indexOf(marker); at >= 0; at = text.indexOf(marker, at + 1)) {
          let depth = 0;
          for (let j = at + marker.length - 1; j < text.length; j++) {
            if (text[j] === '(') depth++;
            else if (text[j] === ')' && --depth === 0) {
              policyCalls.push(text.slice(at + marker.length, j).trim());
              break;
            }
          }
        }
      }
      expect(policyCalls.length).toBeGreaterThanOrEqual(3);
      expect(policyCalls.filter(args => !/vouched/i.test(args))).toEqual([]);
    });

    it('gives nothing when the directory is not a git work tree', async () => {
      const root = await mkdtemp(join(tmpdir(), 'ol-watch-nogit-'));
      const { loadTrackedAmbiguousSourceForTesting } = await import('./mcp-watcher.js');
      // Guarded, not assumed: if TMPDIR itself sits inside a work tree, `git ls-files` succeeds
      // and this case is about something else entirely.
      const inWorkTree = await new Promise<boolean>(done => {
        const child = spawn('git', ['rev-parse', '--git-dir'], { cwd: root, stdio: 'ignore' });
        child.on('error', () => done(false));
        child.on('exit', code => done(code === 0));
      });
      if (inWorkTree) return;
      expect(await loadTrackedAmbiguousSourceForTesting(root)).toBeUndefined();
    });
  });
});

describe('McpWatcher — real chokidar prunes build dirs (does not FD-storm target/)', () => {
  // The real EMFILE fix: chokidar must PRUNE an ignored directory subtree, not
  // descend into it and open FDs for every file before pruning. Uses the real
  // chokidar (not the module mock above) via a fresh dynamic import in an
  // isolated module registry.
  it('watches source but never opens target/ children', async () => {
    const { mkdtemp: mkdtempReal, writeFile: writeFileReal, mkdir: mkdirReal, realpath: realpathReal } = await import('node:fs/promises');
    const { tmpdir: tmpdirReal } = await import('node:os');
    const { join: pjoin } = await import('node:path');

    // realpath, because this test drives chokidar DIRECTLY rather than through McpWatcher, so
    // the watcher's own root resolution does not cover it. On a Windows volume with 8.3 names
    // the temp dir is a short path, and watching one aborts the process inside libuv
    // (src\win\fs-event.c:72) - taking the whole vitest worker with it, not just this test.
    const root = await realpathReal(await mkdtempReal(pjoin(tmpdirReal(), 'mcp-prune-')));
    await mkdirReal(pjoin(root, 'src'), { recursive: true });
    await mkdirReal(pjoin(root, 'target', 'debug', 'deps'), { recursive: true });
    await writeFileReal(pjoin(root, 'src', 'main.rs'), 'fn main() {}');
    for (let i = 0; i < 40; i++) {
      await writeFileReal(pjoin(root, 'target', 'debug', 'deps', `f${i}.rs`), '// gen');
    }

    // Use the real chokidar + the real ignore predicate, not the vi.mock.
    const chokidarMod = await vi.importActual<typeof import('chokidar')>('chokidar');
    const chokidar = chokidarMod.default;
    const { isIgnoredRelPath } = await import('./mcp-watcher.js');
    const { relative: prel, sep } = await import('node:path');

    const seen: string[] = [];
    const w = chokidar.watch(root, {
      ignored: (p: string) => isIgnoredRelPath(prel(root, p)),
      ignoreInitial: false,
      persistent: true,
    });
    w.on('add', (p: string) => seen.push(p));
    await new Promise<void>((res) => w.on('ready', () => res()));
    await w.close();

    expect(seen.some((p) => p.endsWith('main.rs'))).toBe(true);
    expect(seen.some((p) => p.includes(`${sep}target${sep}`))).toBe(false);
  });
});
