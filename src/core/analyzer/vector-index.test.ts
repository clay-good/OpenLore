import { FilePolicyResolver } from '../configuration/policy.js';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VectorIndex, _resetVectorIndexCachesForTesting } from './vector-index.js';
import type { FunctionNode } from './call-graph.js';
import type { FileSignatureMap } from './signature-extractor.js';
import type { EmbeddingService } from './embedding-service.js';
import { semanticAnswerBytes } from './derived-artifact-equivalence.js';

// ============================================================================
// FIXTURES
// ============================================================================

function makeNode(overrides: Partial<FunctionNode> = {}): FunctionNode {
  return {
    id: 'src/auth.ts::authenticate',
    name: 'authenticate',
    filePath: 'src/auth.ts',
    language: 'TypeScript',
    isAsync: true,
    startIndex: 0,
    endIndex: 100,
    fanIn: 3,
    fanOut: 2,
    ...overrides,
  };
}

const SAMPLE_NODES: FunctionNode[] = [
  makeNode({
    id: 'src/auth.ts::authenticate',
    name: 'authenticate',
    filePath: 'src/auth.ts',
    fanIn: 5,
    fanOut: 2,
  }),
  makeNode({
    id: 'src/users.ts::getUser',
    name: 'getUser',
    filePath: 'src/users.ts',
    fanIn: 2,
    fanOut: 1,
  }),
  makeNode({
    id: 'src/db.ts::connect',
    name: 'connect',
    filePath: 'src/db.ts',
    language: 'TypeScript',
    fanIn: 10,
    fanOut: 0,
  }),
];

const SAMPLE_SIGNATURES: FileSignatureMap[] = [
  {
    path: 'src/auth.ts',
    language: 'TypeScript',
    entries: [
      {
        kind: 'function',
        name: 'authenticate',
        signature: 'async function authenticate(token: string): Promise<User>',
        docstring: 'Authenticate a user via JWT token',
      },
    ],
  },
  {
    path: 'src/users.ts',
    language: 'TypeScript',
    entries: [
      {
        kind: 'function',
        name: 'getUser',
        signature: 'async function getUser(id: string): Promise<User | null>',
        docstring: 'Fetch a user by ID',
      },
    ],
  },
];

// ============================================================================
// MOCK EMBEDDING SERVICE
// ============================================================================

const DIM = 8;

function makeVector(seed: number): number[] {
  return Array.from({ length: DIM }, (_, i) => ((seed + i) % 10) * 0.1);
}

function makeMockEmbedSvc(
  strategy: 'fixed' | 'query-similarity' = 'fixed'
): EmbeddingService {
  let callCount = 0;
  return {
    embed: vi.fn().mockImplementation(async (texts: string[]) => {
      if (strategy === 'query-similarity') {
        // Make the first text's vector similar to a "query about authentication"
        return texts.map((t, i) => {
          const seed = t.toLowerCase().includes('auth') ? 0 : (callCount + i + 5) % 10;
          callCount++;
          return makeVector(seed);
        });
      }
      return texts.map((_, i) => makeVector(callCount + i));
    }),
  } as unknown as EmbeddingService;
}

// ============================================================================
// TESTS
// ============================================================================

describe('VectorIndex', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'openlore-vector-test-'));
  });

  // Clean up after each test
  // (not strictly needed since tests use unique tmpDirs, but good practice)

  describe('exists()', () => {
    it('returns false when no index has been built', () => {
      expect(VectorIndex.exists(tmpDir)).toBe(false);
    });

    it('returns true after build()', async () => {
      const embedSvc = makeMockEmbedSvc();
      await VectorIndex.build(
        tmpDir,
        SAMPLE_NODES,
        SAMPLE_SIGNATURES,
        new Set(['src/auth.ts::authenticate']),
        new Set(),
        embedSvc
      );
      expect(VectorIndex.exists(tmpDir)).toBe(true);
    });
  });

  describe('build()', () => {
    it('creates the vector-index folder', async () => {
      const embedSvc = makeMockEmbedSvc();
      await VectorIndex.build(tmpDir, SAMPLE_NODES, SAMPLE_SIGNATURES, new Set(), new Set(), embedSvc);
      expect(VectorIndex.exists(tmpDir)).toBe(true);
    });

    it('calls embed once with all texts concatenated', async () => {
      const embedSvc = makeMockEmbedSvc();
      await VectorIndex.build(tmpDir, SAMPLE_NODES, SAMPLE_SIGNATURES, new Set(), new Set(), embedSvc);
      expect(embedSvc.embed).toHaveBeenCalledTimes(1);
      const texts = (embedSvc.embed as ReturnType<typeof vi.fn>).mock.calls[0][0] as string[];
      expect(texts).toHaveLength(SAMPLE_NODES.length);
    });

    it('builds a searchable signature-only index when grammar extraction produced no nodes', async () => {
      const result = await VectorIndex.build(
        tmpDir, [], SAMPLE_SIGNATURES, new Set(), new Set(), null,
      );
      expect(result).toMatchObject({ total: 2, signatureOnlySymbols: 2, productionFunctions: 0 });
      const matches = await VectorIndex.search(tmpDir, 'authenticate JWT token', null, { limit: 5 });
      expect(matches.map(match => match.record.name)).toContain('authenticate');
      expect(matches.find(match => match.record.name === 'authenticate')?.record.filePath).toBe('src/auth.ts');
    });

    it('still refuses an index with neither graph nodes nor signatures', async () => {
      await expect(
        VectorIndex.build(tmpDir, [], [], new Set(), new Set(), null),
      ).rejects.toThrow('No repository functions to index');
    });

    it('excludes synthetic external call targets and reports the indexed population', async () => {
      const external = makeNode({
        id: 'external::id.startsWith',
        name: 'id.startsWith',
        filePath: 'external',
        isExternal: true,
      });
      const testNode = makeNode({
        id: 'src/auth.test.ts::authenticates',
        name: 'authenticates',
        filePath: 'src/auth.test.ts',
        isTest: true,
      });

      const result = await VectorIndex.build(
        tmpDir,
        [...SAMPLE_NODES, external, testNode],
        SAMPLE_SIGNATURES,
        new Set(),
        new Set(),
        null,
      );

      expect(result).toMatchObject({
        total: SAMPLE_NODES.length + 1,
        productionFunctions: SAMPLE_NODES.length,
        testFunctions: 1,
        signatureOnlySymbols: 0,
      });
      _resetVectorIndexCachesForTesting();
      expect(await VectorIndex.search(tmpDir, 'startsWith', null, { limit: 10 })).toEqual([]);
    });

    it('indexes repository signature symbols when every call-graph node is external', async () => {
      const external = makeNode({
        id: 'external::console.log',
        name: 'console.log',
        filePath: 'external',
        isExternal: true,
      });
      const signatures: FileSignatureMap[] = [{
        path: 'src/config.ts',
        language: 'TypeScript',
        entries: [{
          kind: 'const',
          name: 'DEFAULT_GREETING',
          signature: 'const DEFAULT_GREETING = "hello"',
        }],
      }];

      const result = await VectorIndex.build(
        tmpDir,
        [external],
        signatures,
        new Set(),
        new Set(),
        null,
      );

      expect(result).toMatchObject({
        total: 1,
        productionFunctions: 0,
        testFunctions: 0,
        signatureOnlySymbols: 1,
      });
      const matches = await VectorIndex.search(tmpDir, 'DEFAULT_GREETING', null, { limit: 5 });
      expect(matches.map((match) => match.record.name)).toEqual(['DEFAULT_GREETING']);
    });

    it('marks hub functions correctly', async () => {
      const hubIds = new Set(['src/auth.ts::authenticate']);
      const embedSvc = makeMockEmbedSvc();
      await VectorIndex.build(tmpDir, SAMPLE_NODES, SAMPLE_SIGNATURES, hubIds, new Set(), embedSvc);

      // Search and verify hub flag
      const results = await VectorIndex.search(tmpDir, 'authenticate', embedSvc, { limit: 10 });
      const authResult = results.find(r => r.record.name === 'authenticate');
      expect(authResult?.record.isHub).toBe(true);

      const getUserResult = results.find(r => r.record.name === 'getUser');
      expect(getUserResult?.record.isHub).toBe(false);
    });

    it('overwrites existing index on second build', async () => {
      const embedSvc = makeMockEmbedSvc();
      // First build
      await VectorIndex.build(tmpDir, SAMPLE_NODES, SAMPLE_SIGNATURES, new Set(), new Set(), embedSvc);
      // Second build (overwrite)
      await expect(
        VectorIndex.build(tmpDir, SAMPLE_NODES, SAMPLE_SIGNATURES, new Set(), new Set(), embedSvc)
      ).resolves.not.toThrow();
    });
  });

  describe('search()', () => {
    it('returns up to limit results', async () => {
      const embedSvc = makeMockEmbedSvc();
      await VectorIndex.build(tmpDir, SAMPLE_NODES, SAMPLE_SIGNATURES, new Set(), new Set(), embedSvc);

      const results = await VectorIndex.search(tmpDir, 'any query', embedSvc, { limit: 2 });
      expect(results.length).toBeLessThanOrEqual(2);
    });

    it('each result has a score field', async () => {
      const embedSvc = makeMockEmbedSvc();
      await VectorIndex.build(tmpDir, SAMPLE_NODES, SAMPLE_SIGNATURES, new Set(), new Set(), embedSvc);

      const results = await VectorIndex.search(tmpDir, 'query', embedSvc, { limit: 10 });
      for (const r of results) {
        expect(typeof r.score).toBe('number');
        expect(r.scoreKind).toBe('rrf');
      }
    });

    it('prefilters ANN recall so a language match below the old fetch horizon is returned', async () => {
      const nodes = [
        ...Array.from({ length: 29 }, (_, i) => makeNode({
          id: `src/ts-${i}.ts::fn${i}`,
          name: `fn${i}`,
          filePath: `src/ts-${i}.ts`,
          language: 'TypeScript',
        })),
        makeNode({
          id: 'src/target.rs::target',
          name: 'target',
          filePath: 'src/target.rs',
          language: 'Rust',
        }),
      ];
      const embedSvc = makeMockEmbedSvc();
      await VectorIndex.build(tmpDir, nodes, [], new Set(), new Set(), embedSvc);

      const results = await VectorIndex.search(tmpDir, 'query', embedSvc, {
        limit: 1,
        language: 'Rust',
        hybrid: false,
      });

      expect(results.map(result => result.record.id)).toEqual(['src/target.rs::target']);
      expect(results[0].scoreKind).toBe('cosine_distance');
    });

    it('uses cosine distance when dense results are labeled cosine_distance', async () => {
      let call = 0;
      const embedSvc = {
        modelName: 'cosine-test',
        embed: vi.fn().mockImplementation(async (texts: string[]) => {
          call++;
          return call === 1
            ? texts.map((_, index) => index === 0 ? [1, 0] : [0, 1])
            : [[10, 0]];
        }),
      } as unknown as EmbeddingService;
      await VectorIndex.build(tmpDir, SAMPLE_NODES, SAMPLE_SIGNATURES, new Set(), new Set(), embedSvc);

      const results = await VectorIndex.search(tmpDir, 'query', embedSvc, { limit: 1, hybrid: false });

      expect(results[0].scoreKind).toBe('cosine_distance');
      expect(results[0].score).toBeCloseTo(0, 5);
    });

    it('emits honest evidence for hybrid and dense-only production paths', async () => {
      const embedSvc = makeMockEmbedSvc();
      await VectorIndex.build(tmpDir, SAMPLE_NODES, SAMPLE_SIGNATURES, new Set(), new Set(), embedSvc);

      const hybrid = await VectorIndex.search(tmpDir, 'authenticate', embedSvc, { limit: 10 });
      const auth = hybrid.find((result) => result.record.name === 'authenticate');
      expect(auth?.matchEvidence).toMatchObject({ field: 'symbol', terms: ['authenticate'], tier: 2 });

      const dense = await VectorIndex.search(tmpDir, 'authenticate', embedSvc, { limit: 10, hybrid: false });
      expect(dense.length).toBeGreaterThan(0);
      expect(dense.every((result) =>
        result.matchEvidence?.field === 'vector' &&
        result.matchEvidence.tier === 3 &&
        result.matchEvidence.terms.length === 0,
      )).toBe(true);
    });

    it('result records do not include the vector field', async () => {
      const embedSvc = makeMockEmbedSvc();
      await VectorIndex.build(tmpDir, SAMPLE_NODES, SAMPLE_SIGNATURES, new Set(), new Set(), embedSvc);

      const results = await VectorIndex.search(tmpDir, 'query', embedSvc, { limit: 10 });
      for (const r of results) {
        expect((r.record as Record<string, unknown>)['vector']).toBeUndefined();
      }
    });

    it('filters by language', async () => {
      const mixedNodes: FunctionNode[] = [
        ...SAMPLE_NODES,
        makeNode({
          id: 'src/main.py::run',
          name: 'run',
          filePath: 'src/main.py',
          language: 'Python',
          fanIn: 0,
          fanOut: 1,
        }),
      ];
      const embedSvc = makeMockEmbedSvc();
      await VectorIndex.build(tmpDir, mixedNodes, SAMPLE_SIGNATURES, new Set(), new Set(), embedSvc);

      const results = await VectorIndex.search(tmpDir, 'query', embedSvc, {
        limit: 10,
        language: 'Python',
      });
      for (const r of results) {
        expect(r.record.language).toBe('Python');
      }
    });

    it('filters by minFanIn', async () => {
      const embedSvc = makeMockEmbedSvc();
      await VectorIndex.build(tmpDir, SAMPLE_NODES, SAMPLE_SIGNATURES, new Set(), new Set(), embedSvc);

      // Only src/db.ts::connect has fanIn=10, src/auth.ts::authenticate has fanIn=5
      const results = await VectorIndex.search(tmpDir, 'query', embedSvc, {
        limit: 10,
        minFanIn: 6,
      });
      for (const r of results) {
        expect(r.record.fanIn).toBeGreaterThanOrEqual(6);
      }
    });

    it('includes signature and docstring in records when available', async () => {
      const embedSvc = makeMockEmbedSvc();
      await VectorIndex.build(tmpDir, SAMPLE_NODES, SAMPLE_SIGNATURES, new Set(), new Set(), embedSvc);

      const results = await VectorIndex.search(tmpDir, 'authenticate', embedSvc, { limit: 10 });
      const authResult = results.find(r => r.record.name === 'authenticate');
      expect(authResult?.record.signature).toContain('authenticate');
      expect(authResult?.record.docstring).toContain('JWT');
    });

    it('returns empty array when minFanIn filters out everything', async () => {
      const embedSvc = makeMockEmbedSvc();
      await VectorIndex.build(tmpDir, SAMPLE_NODES, SAMPLE_SIGNATURES, new Set(), new Set(), embedSvc);

      const results = await VectorIndex.search(tmpDir, 'query', embedSvc, {
        limit: 10,
        minFanIn: 9999,
      });
      expect(results).toHaveLength(0);
    });
  });

  // ==========================================================================
  // BM25-only build + search (no embedding service) — spec-06
  // ==========================================================================

  // ==========================================================================
  // Keyword filters apply before the rank cut
  // ==========================================================================

  describe('keyword search filters every candidate, not a top-k window', () => {
    // 20 short TypeScript `parse*` rows outrank one long Python row for "parse". Its id sorts
    // last, so it also loses every tie. Any cut taken before the filter drops it.
    const crowd: FunctionNode[] = Array.from({ length: 20 }, (_, i) => makeNode({
      id: `src/p${String(i).padStart(2, '0')}.ts::parse`,
      name: 'parse',
      filePath: `src/p${String(i).padStart(2, '0')}.ts`,
      language: 'TypeScript',
      fanIn: 1,
    }));
    const tail = makeNode({
      id: 'zz/tail.py::parse_configuration_file_from_disk_and_validate_every_entry',
      name: 'parse_configuration_file_from_disk_and_validate_every_entry',
      filePath: 'zz/tail.py',
      language: 'Python',
      fanIn: 50,
    });
    const nodes = [...crowd, tail];

    async function rankOfTail(embedSvc: EmbeddingService | null): Promise<number> {
      const all = await VectorIndex.search(tmpDir, 'parse', embedSvc, { limit: 100 });
      return all.findIndex(r => r.record.name === tail.name);
    }

    it('BM25-only: a language-matching row below limit*3 is still returned', async () => {
      await VectorIndex.build(tmpDir, nodes, [], new Set(), new Set(), null);
      _resetVectorIndexCachesForTesting();
      // Non-vacuity: unfiltered, the tail ranks past the old limit*3 window (limit 2 → 6).
      expect(await rankOfTail(null)).toBeGreaterThanOrEqual(6);

      const results = await VectorIndex.search(tmpDir, 'parse', null, { limit: 2, language: 'Python' });
      expect(results.map(r => r.record.name)).toEqual([tail.name]);
    });

    it('BM25-only: a minFanIn-matching row below limit*3 is still returned', async () => {
      await VectorIndex.build(tmpDir, nodes, [], new Set(), new Set(), null);
      _resetVectorIndexCachesForTesting();
      expect(await rankOfTail(null)).toBeGreaterThanOrEqual(6);

      const results = await VectorIndex.search(tmpDir, 'parse', null, { limit: 2, minFanIn: 10 });
      expect(results.map(r => r.record.name)).toEqual([tail.name]);
    });

    it('BM25-only: default-excluded projected rows cannot crowd out code', async () => {
      const projected = crowd.map(n => ({ ...n, language: 'Terraform', filePath: n.filePath.replace('.ts', '.tf'), id: n.id.replace('.ts', '.tf') }));
      const code = { ...tail, language: 'TypeScript' };
      await VectorIndex.build(tmpDir, [...projected, code], [], new Set(), new Set(), null);
      _resetVectorIndexCachesForTesting();
      // Non-vacuity: naming the projected language shows the crowd outranks the code row.
      const terraform = await VectorIndex.search(tmpDir, 'parse', null, { limit: 100, language: 'Terraform' });
      expect(terraform).toHaveLength(20);

      const results = await VectorIndex.search(tmpDir, 'parse', null, { limit: 2 });
      expect(results.map(r => r.record.name)).toEqual([code.name]);
    });

    it('hybrid: the keyword leg ranks only filtered rows, so a deep match keeps its keyword evidence', async () => {
      const embedSvc = makeMockEmbedSvc();
      await VectorIndex.build(tmpDir, nodes, [], new Set(), new Set(), embedSvc);
      _resetVectorIndexCachesForTesting();

      const results = await VectorIndex.search(tmpDir, 'parse', embedSvc, { limit: 1, language: 'Python' });
      expect(results).toHaveLength(1);
      expect(results[0].record.name).toBe(tail.name);
      // Before the fix the keyword leg kept only the top limit*5 unfiltered rows, all TypeScript,
      // so the Python row arrived through the dense leg alone with vector evidence.
      expect(results[0].matchEvidence?.field).not.toBe('vector');
    });
  });

  describe('BM25-only (no embeddings)', () => {
    const META = 'vector-index-meta.json';

    async function readMeta(dir: string) {
      return JSON.parse(await readFile(join(dir, META), 'utf-8'));
    }

    it('build(embedSvc=null) creates the index and a hasEmbeddings:false sidecar', async () => {
      const res = await VectorIndex.build(tmpDir, SAMPLE_NODES, SAMPLE_SIGNATURES, new Set(), new Set(), null);
      expect(VectorIndex.exists(tmpDir)).toBe(true);
      expect(res.hasEmbeddings).toBe(false);
      expect(res.total).toBe(SAMPLE_NODES.length);

      expect(existsSync(join(tmpDir, META))).toBe(true);
      const meta = await readMeta(tmpDir);
      expect(meta.hasEmbeddings).toBe(false);
      expect(meta.dim).toBe(0);
      expect(meta.model).toBeNull();
    });

    it('search(embedSvc=null) returns ranked BM25 results with correct fields', async () => {
      await VectorIndex.build(tmpDir, SAMPLE_NODES, SAMPLE_SIGNATURES, new Set(['src/auth.ts::authenticate']), new Set(), null);
      _resetVectorIndexCachesForTesting();

      const results = await VectorIndex.search(tmpDir, 'authenticate', null, { limit: 10 });
      expect(results.length).toBeGreaterThan(0);
      const auth = results.find(r => r.record.name === 'authenticate');
      expect(auth).toBeDefined();
      expect(auth!.record.isHub).toBe(true);
      expect(auth!.matchEvidence).toMatchObject({ field: 'symbol', terms: ['authenticate'], tier: 1 });
      expect((auth!.record as Record<string, unknown>)['vector']).toBeUndefined();
      for (const r of results) expect(typeof r.score).toBe('number');
      for (const r of results) expect(r.scoreKind).toBe('bm25');
    });

    it('explains morphological and foreign misses from indexed identifiers only', async () => {
      const greet = makeNode({
        id: 'src/main.ts::greet',
        name: 'greet',
        filePath: 'src/main.ts',
      });
      await VectorIndex.build(tmpDir, [greet], [], new Set(), new Set(), null);

      const morphological = await VectorIndex.keywordMissDiagnostics(tmpDir, 'change the greeting');
      expect(morphological.missedTokens).toContain('greeting');
      expect(morphological.nearTokens).toContainEqual({
        queryToken: 'greeting',
        indexedTokens: ['greet'],
      });

      const foreign = await VectorIndex.keywordMissDiagnostics(tmpDir, 'kubernetes ingress rules');
      expect(foreign.missedTokens).toEqual(['kubernetes', 'ingress', 'rules']);
      expect(foreign.nearTokens).toEqual([]);
    });

    it('invalidates the cached identifier vocabulary after an incremental update', async () => {
      const greet = makeNode({ id: 'src/main.ts::greet', name: 'greet', filePath: 'src/main.ts' });
      await VectorIndex.build(tmpDir, [greet], [], new Set(), new Set(), null);
      expect((await VectorIndex.keywordMissDiagnostics(tmpDir, 'greeting')).nearTokens)
        .toContainEqual({ queryToken: 'greeting', indexedTokens: ['greet'] });

      const welcome = makeNode({ id: 'src/main.ts::welcome', name: 'welcome', filePath: 'src/main.ts' });
      await VectorIndex.updateFiles(
        tmpDir,
        [welcome],
        new Set(['src/main.ts']),
        [],
        new Set(),
        new Set(),
        null,
      );

      const updated = await VectorIndex.keywordMissDiagnostics(tmpDir, 'welcomes');
      expect(updated.nearTokens).toContainEqual({ queryToken: 'welcomes', indexedTokens: ['welcome'] });
      expect(updated.nearTokens.flatMap((receipt) => receipt.indexedTokens)).not.toContain('greet');
    });

    it('does NOT embed the query against a hasEmbeddings:false index, even when an embedder is supplied', async () => {
      await VectorIndex.build(tmpDir, SAMPLE_NODES, SAMPLE_SIGNATURES, new Set(), new Set(), null);
      _resetVectorIndexCachesForTesting();

      const spy = makeMockEmbedSvc();
      const results = await VectorIndex.search(tmpDir, 'authenticate', spy, { limit: 10 });
      expect(spy.embed).not.toHaveBeenCalled();
      expect(results.length).toBeGreaterThan(0);
    });

    it.each([
      ['unparseable', 'not json {{{'],
      ['structurally invalid', JSON.stringify({ hasEmbeddings: 'true' })],
    ])('rejects and repairs %s metadata instead of treating it as a dense legacy index', async (_kind, malformed) => {
      const embedSvc = makeMockEmbedSvc();
      await VectorIndex.build(tmpDir, SAMPLE_NODES, SAMPLE_SIGNATURES, new Set(), new Set(), embedSvc);
      const baseline = await VectorIndex.search(tmpDir, 'authenticate', embedSvc, { limit: 10 });
      await writeFile(join(tmpDir, META), malformed, 'utf-8');
      _resetVectorIndexCachesForTesting();

      expect(VectorIndex.exists(tmpDir)).toBe(false);
      const repairedEmbedder = makeMockEmbedSvc();
      await VectorIndex.build(tmpDir, SAMPLE_NODES, SAMPLE_SIGNATURES, new Set(), new Set(), repairedEmbedder);
      const results = await VectorIndex.search(tmpDir, 'authenticate', repairedEmbedder, { limit: 10 });
      expect(VectorIndex.exists(tmpDir)).toBe(true);
      expect(semanticAnswerBytes(results)).toBe(semanticAnswerBytes(baseline));
      expect(results.some((result) => result.record.name === 'authenticate')).toBe(true);
    });

    it('BM25 ranking is deterministic across runs for a fixed query + corpus', async () => {
      await VectorIndex.build(tmpDir, SAMPLE_NODES, SAMPLE_SIGNATURES, new Set(), new Set(), null);

      _resetVectorIndexCachesForTesting();
      const a = await VectorIndex.search(tmpDir, 'user', null, { limit: 10 });
      _resetVectorIndexCachesForTesting();
      const b = await VectorIndex.search(tmpDir, 'user', null, { limit: 10 });
      expect(a.map(r => r.record.id)).toEqual(b.map(r => r.record.id));
    });

    it('build with a mock embedder records hasEmbeddings:true with the correct dim', async () => {
      const embedSvc = makeMockEmbedSvc();
      const res = await VectorIndex.build(tmpDir, SAMPLE_NODES, SAMPLE_SIGNATURES, new Set(), new Set(), embedSvc);
      expect(res.hasEmbeddings).toBe(true);
      const meta = await readMeta(tmpDir);
      expect(meta.hasEmbeddings).toBe(true);
      expect(meta.dim).toBe(8); // DIM from the mock
    });

    it('incremental rebuild on a no-embedding index does not crash and refreshes the corpus', async () => {
      await VectorIndex.build(tmpDir, SAMPLE_NODES, SAMPLE_SIGNATURES, new Set(), new Set(), null);
      const res = await VectorIndex.build(
        tmpDir, SAMPLE_NODES, SAMPLE_SIGNATURES, new Set(), new Set(), null,
        undefined, /* incremental */ true
      );
      expect(res.hasEmbeddings).toBe(false);
      _resetVectorIndexCachesForTesting();
      const results = await VectorIndex.search(tmpDir, 'authenticate', null, { limit: 10 });
      expect(results.length).toBeGreaterThan(0);
    });

    it('downgrade: embedded → null rebuild converts to BM25-only', async () => {
      const embedSvc = makeMockEmbedSvc();
      await VectorIndex.build(tmpDir, SAMPLE_NODES, SAMPLE_SIGNATURES, new Set(), new Set(), embedSvc);
      expect((await readMeta(tmpDir)).hasEmbeddings).toBe(true);

      const res = await VectorIndex.build(tmpDir, SAMPLE_NODES, SAMPLE_SIGNATURES, new Set(), new Set(), null);
      expect(res.hasEmbeddings).toBe(false);
      expect((await readMeta(tmpDir)).hasEmbeddings).toBe(false);

      // A supplied embedder must now be ignored (BM25 forced by the sidecar).
      _resetVectorIndexCachesForTesting();
      const spy = makeMockEmbedSvc();
      await VectorIndex.search(tmpDir, 'authenticate', spy, { limit: 10 });
      expect(spy.embed).not.toHaveBeenCalled();
    });

    it('upgrade: BM25-only → embedded rebuild restores hybrid search', async () => {
      await VectorIndex.build(tmpDir, SAMPLE_NODES, SAMPLE_SIGNATURES, new Set(), new Set(), null);
      expect((await readMeta(tmpDir)).hasEmbeddings).toBe(false);

      const embedSvc = makeMockEmbedSvc();
      const res = await VectorIndex.build(
        tmpDir, SAMPLE_NODES, SAMPLE_SIGNATURES, new Set(), new Set(), embedSvc,
        undefined, /* incremental */ true
      );
      expect(res.hasEmbeddings).toBe(true);
      expect((await readMeta(tmpDir)).hasEmbeddings).toBe(true);

      _resetVectorIndexCachesForTesting();
      const spy = makeMockEmbedSvc();
      await VectorIndex.search(tmpDir, 'authenticate', spy, { limit: 10 });
      expect(spy.embed).toHaveBeenCalled(); // ANN path active again
    });
  });
});

describe('embedding lane selection',() => {
  it('retains keyword rows while avoiding embedding excluded source',async () => {
    const dir = await mkdtemp(join(tmpdir(),'ol-selective-embedding-'));
    const policy = new FilePolicyResolver({rules:[{id:'keyword',pattern:'src/users.ts',lanes:{embed:'exclude'},reason:'Keyword-only source'}]});
    const embed = vi.fn(async (texts:string[]) => texts.map(() => makeVector(1)));
    const service = {modelName:'selective-test',embed};
    try {
      const built = await VectorIndex.build(dir,SAMPLE_NODES,SAMPLE_SIGNATURES,new Set(),new Set(),service,undefined,false,false,undefined,undefined,policy);
      expect(built.total).toBe(3);expect(built.embedded).toBe(2);
      expect(embed.mock.calls.flatMap(call => call[0]).every(text => !text.includes('getUser'))).toBe(true);
      const keyword = await VectorIndex.search(dir,'getUser',null,{limit:10});
      expect(keyword.some(row => row.record.filePath === 'src/users.ts')).toBe(true);
      const incremental = await VectorIndex.updateFiles(dir,[SAMPLE_NODES[1]],new Set(['src/users.ts']),SAMPLE_SIGNATURES,new Set(),new Set(),service,undefined,undefined,policy);
      expect(incremental.embedded).toBe(0);
    } finally {await import('node:fs/promises').then(fs => fs.rm(dir,{recursive:true,force:true}));}
  });
});
