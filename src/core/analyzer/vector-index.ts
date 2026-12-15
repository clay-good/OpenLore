import type { FilePolicyResolver } from '../configuration/policy.js';
/**
 * VectorIndex
 *
 * Builds and queries a LanceDB vector index over the call graph functions.
 * Each function is represented by a document combining its signature, docstring,
 * file path, language, and topological metadata (fanIn/fanOut, hub, entry point).
 *
 * Storage: <outputDir>/vector-index/  (LanceDB database folder)
 * Table name: "functions"
 *
 * Usage:
 *   // Build (after openlore analyze --embed)
 *   await VectorIndex.build(outputDir, nodes, signatures, hubIds, entryPointIds, embedSvc);
 *
 *   // Search
 *   const results = await VectorIndex.search(outputDir, "authenticate user with JWT", embedSvc);
 */

import { constants, existsSync, readFileSync, openSync, readSync, writeSync, closeSync, statSync, fstatSync, realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { isModuleCaller } from './call-graph-types.js';
import type { CallEdge, FunctionNode } from './call-graph.js';
import type { FileSignatureMap } from './signature-extractor.js';
import type { Embedder } from './embedding-service.js';
import { getSkeletonContent, isSkeletonWorthIncluding } from './code-shaper.js';
import { isProjectedLanguage, PROJECTED_LANGUAGE_SQL } from './projected-language.js';
import { logger } from '../../utils/logger.js';
import { connectIndexDb } from './lance-db.js';
import { quietNativeLoggingOnce } from './lance-logging.js';
import { noteUpdateAndMaybeCompact } from './index-compaction.js';
import { TOKENIZER_VERSION, tokenize } from './bm25-tokenizer.js';
import {
  expandVocabularyQuery,
  compareVocabularyRank,
  invalidateRepositoryVocabulary,
  mineRepositoryVocabulary,
  persistRepositoryVocabulary,
  scoredExpansionTerms,
} from './repo-vocabulary.js';
import { atomicWriteFile } from '../decisions/atomic-store.js';
import { openTempExclusiveSync } from '../../utils/exclusive-temp.js';
import {
  confinedRenameSync, confinedRmSync, confinedUnlinkSync, isConfinedPath, outputWriteRoot,
  writeDescriptorSync,
} from '../../utils/path-confinement.js';
import { acquireLockAt } from '../runtime/advisory-lock.js';
import {
  LEXICAL_MATCH_FIELDS,
  type MatchEvidence,
  type SearchableFields,
  vectorMatchEvidence,
} from './retrieval-evidence.js';

export type { MatchEvidence, MatchField, RetrievalTier } from './retrieval-evidence.js';

export { TOKENIZER_VERSION, tokenize } from './bm25-tokenizer.js';

// ============================================================================
// TYPES
// ============================================================================

export interface FunctionRecord {
  id: string;
  name: string;
  filePath: string;
  className: string;
  language: string;
  signature: string;
  docstring: string;
  fanIn: number;
  fanOut: number;
  isHub: boolean;
  isEntryPoint: boolean;
  /** Concatenated text used for embedding */
  text: string;
  /** Embedding vector */
  vector: number[] | null;
}

export interface SearchResult {
  record: Omit<FunctionRecord, 'vector'>;
  /**
   * Relevance score.  For hybrid search (default): RRF score, higher = more relevant.
   * For dense-only search: cosine distance from LanceDB, lower = more similar.
   */
  score: number;
  /** Optional for legacy test doubles; every production search path emits it. */
  scoreKind?: 'rrf' | 'bm25' | 'cosine_distance';
  /** Optional for legacy test doubles; every production search path emits it. */
  matchEvidence?: MatchEvidence;
  /** Vocabulary terms that contributed a non-zero score to this result. */
  expansionTerms?: string[];
}

export interface KeywordMissDiagnostics {
  missedTokens: string[];
  nearTokens: Array<{ queryToken: string; indexedTokens: string[] }>;
}

// ============================================================================
// CONSTANTS
// ============================================================================

const DB_FOLDER = 'vector-index';
const TABLE_NAME = 'functions';

/**
 * Sidecar metadata file, sibling to the LanceDB `vector-index/` folder.
 * Single source of truth for whether ANN (dense) search is available: a
 * BM25-only index has `hasEmbeddings: false` and no `vector` column, so search
 * must never attempt to embed a query or run ANN against it.
 */
const META_FILE = 'vector-index-meta.json';

/**
 * Approximate-nearest-neighbour index for large repositories.
 *
 * Below {@link ANN_MIN_ROWS} vectors, LanceDB's exact (flat) scan is fast enough: about 18 ms for
 * 12k 384-dim rows on a 2017 Intel i5. Above it the scan grows linearly (about 430 ms at 200k
 * rows), which is the large-repository case OpenLore is aimed at, and every `orient` and
 * `search_code` call pays it.
 *
 * Measured on clustered 384-dim vectors (50k and 200k rows), HNSW with scalar quantization, an
 * `ef` of {@link ANN_EF_MIN} and an exact re-rank of {@link ANN_REFINE_FACTOR}× the candidates
 * returned the same top-20 as the flat scan (recall 1.000) in 4–6 ms. IVF-PQ at the same budget
 * reached only 0.69 recall at 200k, so it is not used.
 *
 * The index is built only on a full build. Rows added later by incremental updates are not in the
 * index; LanceDB scans them exactly next to it, and the periodic `optimize()` in
 * `index-compaction.ts` folds them in.
 */
let ANN_MIN_ROWS = 50_000;
export const ANN_EF_MIN = 200;
export const ANN_REFINE_FACTOR = 5;

/** The `createIndex` options for the ANN index. Shared with `scripts/bench-ann.ts`. */
export async function annIndexOptions(): Promise<Record<string, unknown>> {
  const { Index } = await import('@lancedb/lancedb');
  return { config: Index.hnswSq({ distanceType: 'cosine' }), replace: true };
}

/** Test-only: lower the ANN threshold so a small fixture builds the index. Returns the previous value. */
export function _setAnnMinRowsForTesting(n: number): number {
  const previous = ANN_MIN_ROWS;
  ANN_MIN_ROWS = n;
  return previous;
}

/**
 * Build the HNSW index when the table holds enough vectors. Best effort: if the build fails, search
 * still runs as an exact flat scan, which is slower but returns the same answer.
 */
async function maybeBuildAnnIndex(
  table: { createIndex(column: string, options?: Record<string, unknown>): Promise<void> },
  vectorRows: number,
): Promise<boolean> {
  if (vectorRows < ANN_MIN_ROWS) return false;
  try {
    await table.createIndex('vector', await annIndexOptions());
    return true;
  } catch (err) {
    logger.debug(`[vector-index] ANN index build failed, searching with an exact scan: ${(err as Error).message}`);
    return false;
  }
}

const META_SCHEMA_VERSION = 1;

export interface VectorIndexMeta {
  embeddingPolicyRevision?: string;
  hasEmbeddings: boolean;
  dim: number;
  model: string | null;
  builtAt: string;
  /** Changes only after a complete rebuild; incremental mutations preserve it. */
  fullBuildAt?: string;
  schemaVersion: number;
  /**
   * Version of the BM25 tokenizer that produced this index's corpus. A mismatch
   * against the running `TOKENIZER_VERSION` means an incremental patch would mix
   * token sets, so `updateFiles` defers (`deferred: 'tokenizer-changed'`) and a
   * full rebuild re-stamps. A legacy meta without this field is treated as v1.
   */
  tokenizerVersion?: number;
  /** Corpus identity of the verified repository-vocabulary sidecar, when present. */
  vocabularyContentStamp?: string;
  /** Present only when an incremental update could neither add nor restore rows. */
  degraded?: {
    reason: 'incremental-update-restore-failed';
    recordedAt: string;
  };
}

const INVALID_META = Symbol('invalid-vector-index-meta');
type MetaReadResult = VectorIndexMeta | null | typeof INVALID_META;

interface CachedMeta {
  value: MetaReadResult;
  /** Filesystem identity captured after the sidecar was read. */
  stamp: string | null;
}

// Module-level meta cache, keyed by dbPath. The filesystem stamp makes it
// coherent with rebuilds performed by another process.
const _metaCache = new Map<string, CachedMeta>();

function metaFilePath(outputDir: string): string {
  return join(outputDir, META_FILE);
}

/** The index directory; throws when a committed `vector-index` symlink leaves `outputDir`. */
export function dbPathFor(outputDir: string): string {
  const absolute = resolve(outputDir, DB_FOLDER);
  let real: string;
  try {
    real = realpathSync.native(absolute);
  } catch {
    return absolute;
  }
  // A committed `vector-index` symlink would otherwise make `analyze` create, replace and
  // delete index files in a directory the repository picked, outside the repository.
  let realOutput: string;
  try {
    realOutput = realpathSync.native(outputDir);
  } catch {
    realOutput = resolve(outputDir);
  }
  if (!isConfinedPath(realOutput, real)) {
    throw new Error(`Path escape blocked: ${absolute} resolves outside ${outputDir}`);
  }
  return real;
}

function metaStamp(outputDir: string): string | null {
  try {
    const stat = statSync(metaFilePath(outputDir), { bigint: true });
    return `${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.size}`;
  } catch {
    return null;
  }
}

function openMetaStamp(fd: number): string | null {
  try {
    const stat = fstatSync(fd, { bigint: true });
    return `${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.size}`;
  } catch {
    return null;
  }
}

/**
 * Read the index metadata sidecar (cached per dbPath).
 * Returns null only when no sidecar exists — e.g. a legacy index built before
 * the sidecar was introduced. A present but malformed sidecar is explicitly
 * invalid, so callers never mistake corruption for a valid dense legacy index.
 */
function readMeta(outputDir: string): MetaReadResult {
  const dbPath = dbPathFor(outputDir);
  const stamp = metaStamp(outputDir);
  const cached = _metaCache.get(dbPath);
  if (cached && cached.stamp === stamp) return cached.value;
  if (cached) invalidateDbPathCaches(dbPath);

  // Require a stable pre/post-read stamp. A concurrent atomic rename causes a
  // retry; a malformed file that exists is never cached as legacy-null.
  for (let attempt = 0; attempt < 2; attempt++) {
    let fd: number | undefined;
    let before: string | null = null;
    try {
      fd = openSync(metaFilePath(outputDir), 'r');
      before = openMetaStamp(fd);
      const parsed = JSON.parse(readFileSync(fd, 'utf-8')) as unknown;
      const after = openMetaStamp(fd);
      const currentPath = metaStamp(outputDir);
      if (before !== after || after !== currentPath) continue;
      const meta = isVectorIndexMeta(parsed) ? parsed : INVALID_META;
      _metaCache.set(dbPath, { value: meta, stamp: currentPath });
      return meta;
    } catch {
      const after = fd === undefined ? null : openMetaStamp(fd);
      const currentPath = metaStamp(outputDir);
      if (before !== after || after !== currentPath) continue;
      const value = before === null ? null : INVALID_META;
      _metaCache.set(dbPath, { value, stamp: currentPath });
      return value;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }
  return INVALID_META;
}

function isVectorIndexMeta(value: unknown): value is VectorIndexMeta {
  if (!value || typeof value !== 'object') return false;
  const meta = value as Record<string, unknown>;
  if (typeof meta.hasEmbeddings !== 'boolean') return false;
  if (!Number.isInteger(meta.dim) || (meta.dim as number) < 0) return false;
  if (meta.model !== null && typeof meta.model !== 'string') return false;
  if (typeof meta.builtAt !== 'string' || meta.builtAt.length === 0) return false;
  if (meta.fullBuildAt !== undefined && typeof meta.fullBuildAt !== 'string') return false;
  if (meta.schemaVersion !== META_SCHEMA_VERSION) return false;
  if (meta.tokenizerVersion !== undefined && !Number.isInteger(meta.tokenizerVersion)) return false;
  if (meta.vocabularyContentStamp !== undefined
      && (typeof meta.vocabularyContentStamp !== 'string'
        || !/^[a-f0-9]{64}$/.test(meta.vocabularyContentStamp))) return false;
  if (meta.hasEmbeddings) {
    if ((meta.dim as number) === 0 || typeof meta.model !== 'string' || meta.model.length === 0) return false;
  } else if (meta.dim !== 0 || meta.model !== null) {
    return false;
  }
  if (meta.degraded !== undefined) {
    if (!meta.degraded || typeof meta.degraded !== 'object') return false;
    const degraded = meta.degraded as Record<string, unknown>;
    if (degraded.reason !== 'incremental-update-restore-failed'
        || typeof degraded.recordedAt !== 'string') return false;
  }
  return true;
}

/** Missing metadata is the only supported dense legacy shape; corruption fails closed to BM25. */
function metaHasEmbeddings(meta: MetaReadResult): boolean {
  return meta === null || (meta !== INVALID_META && meta.hasEmbeddings);
}

async function writeMeta(outputDir: string, meta: VectorIndexMeta): Promise<void> {
  await atomicWriteFile(outputWriteRoot(outputDir), metaFilePath(outputDir), JSON.stringify(meta, null, 2) + '\n');
}

/** Convert a raw LanceDB row to a FunctionRecord (without the vector field). */
function rowToRecord(row: Record<string, unknown>): Omit<FunctionRecord, 'vector'> {
  return {
    id:          row.id as string,
    name:        row.name as string,
    filePath:    row.filePath as string,
    className:   row.className as string,
    language:    row.language as string,
    signature:   row.signature as string,
    docstring:   row.docstring as string,
    fanIn:       row.fanIn as number,
    fanOut:      row.fanOut as number,
    isHub:       row.isHub as boolean,
    isEntryPoint: row.isEntryPoint as boolean,
    text:        row.text as string,
  };
}

/** change: fix-empty-orient-and-corpus-honesty */
function isRepoFunction(node: Pick<FunctionNode, 'id' | 'name' | 'filePath' | 'isExternal' | 'isModule'>): boolean {
  // A module caller is not a symbol to search for (change: record-every-call-site).
  return !node.isExternal && !isModuleCaller(node) && node.filePath !== 'external' && !node.id.startsWith('external::');
}

function isRepoFunctionRow(row: Record<string, unknown>): boolean {
  return row.filePath !== 'external' && !(row.id as string | undefined)?.startsWith('external::');
}

/**
 * The candidate filter every search path applies, in one place.
 *
 * A projected declaration (an IaC resource, an OpenAPI operation or schema) is indexed so that a
 * caller who NAMES its language can retrieve it, but it is not source code and must not compete
 * with code for a ranked slot: a document declaring a few hundred schemas otherwise fills the
 * whole result set, every schema scoring identically, and evicts every function the caller was
 * actually looking for. Naming a projected language opts back in; `isProjectedLanguage` is the
 * same predicate the graph's rankings use.
 */
function rowPassesSearchFilters(
  row: Record<string, unknown>,
  language?: string,
  minFanIn?: number,
): boolean {
  if (!isRepoFunctionRow(row)) return false;
  if (language) {
    if ((row.language as string) !== language) return false;
  } else if (isProjectedLanguage(row.language as string | undefined)) {
    return false;
  }
  if (minFanIn !== undefined && minFanIn > 0 && (row.fanIn as number) < minFanIn) return false;
  return true;
}

/**
 * The BM25 candidate docs a query can reach, narrowed to the rows that pass the search filter
 * and exist in `rowById`. Every keyword path ranks this set, never the unfiltered one: a rank
 * cut taken before the filter lets rows the caller excluded (another language, a low fan-in, a
 * projected declaration) fill the window, and a matching row below the cut is lost even when
 * fewer than `limit` results come back. The filter is a field check per row, cheaper than the
 * BM25 score it saves.
 */
function filteredBm25CandidateDocs(
  corpus: Bm25Corpus,
  rowById: ReadonlyMap<string, Record<string, unknown>>,
  queryTokens: readonly string[],
  expansionTokens: readonly string[],
  language?: string,
  minFanIn?: number,
): number[] {
  return bm25CandidateDocs(corpus, queryTokens, expansionTokens).filter((i) => {
    const row = rowById.get(corpus.docs[i].id);
    return row !== undefined && rowPassesSearchFilters(row, language, minFanIn);
  });
}

// ============================================================================
// BM25 SPARSE RETRIEVAL (#7)
// ============================================================================

export interface Bm25Corpus {
  docs: Array<{ id: string; tfMap: Map<string, number>; length: number }>;
  /** term → number of documents containing it */
  df: Map<string, number>;
  avgLength: number;
  N: number;
}

export function buildBm25Corpus(records: Array<{ id: string; text: string }>): Bm25Corpus {
  const docs: Bm25Corpus['docs'] = [];
  const df = new Map<string, number>();
  let totalLen = 0;

  for (const r of records) {
    const tokens = tokenize(r.text);
    const tfMap = new Map<string, number>();
    for (const t of tokens) tfMap.set(t, (tfMap.get(t) ?? 0) + 1);
    docs.push({ id: r.id, tfMap, length: tokens.length });
    totalLen += tokens.length;
    for (const t of tfMap.keys()) df.set(t, (df.get(t) ?? 0) + 1);
  }

  return { docs, df, avgLength: docs.length > 0 ? totalLen / docs.length : 1, N: docs.length };
}

const BM25_K1 = 1.2;
const BM25_B  = 0.75;

/**
 * The per-corpus lookup structures a keyword query needs, built once per corpus OBJECT
 * and carried across an incremental patch rather than rebuilt.
 *
 * `byTerm` maps a term to the ids of the documents containing it; `indexById` maps a
 * document id back to its position in `corpus.docs`. Postings are keyed by ID rather
 * than by position precisely so a patch can maintain them in O(edit): a patch drops
 * removed documents from the middle of `docs`, which renumbers every position after
 * them, but leaves every surviving document's id alone.
 *
 * Neither structure is part of {@link Bm25Corpus} and neither reaches the persisted
 * sidecar — both are derivable from `docs`.
 * (change: optimize-serving-hot-path-caches)
 */
interface Bm25Postings {
  byTerm: Map<string, Set<string>>;
  indexById: Map<string, number>;
  /** False when two documents share an id, which would make `indexById` lossy. */
  idsAreUnique: boolean;
}

const _postingsByCorpus = new WeakMap<Bm25Corpus, Bm25Postings>();

/**
 * Test-only counters proving the postings index is built once and that scoring is
 * scoped to candidates. Not timings — exact counts.
 */
const _bm25Work = { postingsBuilds: 0, docsScored: 0 };
export function _bm25WorkCountersForTesting(): { postingsBuilds: number; docsScored: number } {
  return { ..._bm25Work };
}
export function _resetBm25WorkCountersForTesting(): void {
  _bm25Work.postingsBuilds = 0;
  _bm25Work.docsScored = 0;
}

function buildBm25Postings(corpus: Bm25Corpus): Bm25Postings {
  _bm25Work.postingsBuilds++;
  const byTerm = new Map<string, Set<string>>();
  const indexById = new Map<string, number>();
  for (let i = 0; i < corpus.docs.length; i++) {
    const doc = corpus.docs[i];
    indexById.set(doc.id, i);
    for (const term of doc.tfMap.keys()) {
      const ids = byTerm.get(term);
      if (ids) ids.add(doc.id);
      else byTerm.set(term, new Set([doc.id]));
    }
  }
  return { byTerm, indexById, idsAreUnique: indexById.size === corpus.docs.length };
}

function bm25Postings(corpus: Bm25Corpus): Bm25Postings {
  const memo = _postingsByCorpus.get(corpus);
  if (memo) return memo;
  const postings = buildBm25Postings(corpus);
  _postingsByCorpus.set(corpus, postings);
  return postings;
}

/**
 * Derive the postings for a patched corpus from the previous corpus's, touching only
 * the terms the edit moved.
 *
 * `byTerm` is shallow-copied and its Sets are cloned lazily, so a search still holding
 * the previous corpus never observes a half-applied update — the same reason the patch
 * copies `df` instead of mutating it. `indexById` is rebuilt outright because a removal
 * renumbers positions; that is an O(docs) Map build the patch already pays for once in
 * its doc walk, not the O(document x term) rebuild `byTerm` would cost.
 */
function patchBm25Postings(
  previous: Bm25Postings,
  removedDocs: ReadonlyArray<Bm25Corpus['docs'][number]>,
  addedDocs: ReadonlyArray<Bm25Corpus['docs'][number]>,
  nextDocs: Bm25Corpus['docs'],
): Bm25Postings {
  // A previous corpus with duplicate ids cannot be patched by id at all: removing one
  // of two documents sharing an id would delete the SURVIVOR from its terms' posting
  // sets, and recomputing `idsAreUnique` from the patched docs would then report the
  // corrupted index as trustworthy. Rebuild instead — the case is degenerate, and a
  // slow answer beats a document silently vanishing from search.
  if (!previous.idsAreUnique) return buildBm25Postings({ docs: nextDocs } as Bm25Corpus);

  const byTerm = new Map(previous.byTerm);
  const cloned = new Set<string>();
  const mutableSet = (term: string): Set<string> | undefined => {
    const ids = byTerm.get(term);
    if (!ids) return undefined;
    if (cloned.has(term)) return ids;
    const copy = new Set(ids);
    byTerm.set(term, copy);
    cloned.add(term);
    return copy;
  };

  for (const doc of removedDocs) {
    for (const term of doc.tfMap.keys()) {
      const ids = mutableSet(term);
      if (!ids) continue;
      ids.delete(doc.id);
      if (ids.size === 0) byTerm.delete(term);
    }
  }
  for (const doc of addedDocs) {
    for (const term of doc.tfMap.keys()) {
      const ids = mutableSet(term);
      if (ids) ids.add(doc.id);
      else { byTerm.set(term, new Set([doc.id])); cloned.add(term); }
    }
  }

  const indexById = new Map<string, number>();
  for (let i = 0; i < nextDocs.length; i++) indexById.set(nextDocs[i].id, i);
  return { byTerm, indexById, idsAreUnique: indexById.size === nextDocs.length };
}

/**
 * The doc indices that can score above zero for any of `tokenSets`, ascending.
 *
 * Exactly the set the caller's `score > 0 || expansionScore > 0` filter would keep:
 * `bm25Score` contributes only for a term with `df > 0` AND `tf > 0`, and both the idf
 * and the tf-norm factors are strictly positive whenever those hold — so "appears in
 * some posting list" and "scores above zero" are the same predicate. Scoring the
 * candidates instead of every document is what keeps a keyword query from walking the
 * whole corpus.
 *
 * If two documents ever share an id the position map is lossy, so this returns every
 * index rather than silently dropping one — a slow answer, never a wrong one.
 * (change: optimize-serving-hot-path-caches)
 */
export function bm25CandidateDocs(corpus: Bm25Corpus, ...tokenSets: ReadonlyArray<readonly string[]>): number[] {
  const postings = bm25Postings(corpus);
  if (!postings.idsAreUnique) {
    _bm25Work.docsScored += corpus.docs.length;
    return corpus.docs.map((_, i) => i);
  }
  const candidates = new Set<number>();
  for (const tokens of tokenSets) {
    for (const token of new Set(tokens)) {
      const ids = postings.byTerm.get(token);
      if (!ids) continue;
      for (const id of ids) {
        const idx = postings.indexById.get(id);
        if (idx !== undefined) candidates.add(idx);
      }
    }
  }
  _bm25Work.docsScored += candidates.size;
  return [...candidates].sort((a, b) => a - b);
}

/**
 * Copy rows the keyword cache is about to RETAIN, without the embedding column.
 *
 * The keyword path never reads `vector` — `rowToRecord` omits it, and the filters read
 * `language`/`fanIn` — but the cache held every row verbatim for the life of the
 * process, pinning one float array per indexed symbol (at 50k symbols x 1536 dims,
 * hundreds of megabytes) that nothing on this path would ever look at.
 *
 * Copies rather than deleting in place: `toArray()` hands back Arrow-backed rows that
 * may be proxies whose `deleteProperty` trap refuses (it throws in strict mode), and a
 * fresh plain object also releases the Arrow buffer the row was a view onto. A row that
 * exposes no enumerable keys is passed through untouched rather than replaced by an
 * empty object — a caching optimization must never be able to erase a row.
 * (change: optimize-serving-hot-path-caches)
 */
function withoutEmbeddingColumn(rows: Record<string, unknown>[]): Record<string, unknown>[] {
  return rows.map((row) => {
    const keys = Object.keys(row);
    if (keys.length === 0) return row;
    const copy: Record<string, unknown> = {};
    for (const key of keys) if (key !== 'vector') copy[key] = row[key];
    return copy;
  });
}

export function bm25Score(corpus: Bm25Corpus, queryTokens: string[], docIdx: number): number {
  const doc = corpus.docs[docIdx];
  let score = 0;
  for (const q of queryTokens) {
    const df = corpus.df.get(q) ?? 0;
    if (df === 0) continue;
    const idf = Math.log((corpus.N - df + 0.5) / (df + 0.5) + 1);
    const tf = doc.tfMap.get(q) ?? 0;
    if (tf === 0) continue;
    const tfNorm =
      (tf * (BM25_K1 + 1)) /
      (tf + BM25_K1 * (1 - BM25_B + BM25_B * (doc.length / corpus.avgLength)));
    score += idf * tfNorm;
  }
  return score;
}

/** Attribute the ranker's exact aggregate term contributions across one bounded candidate's fields. */
export function bm25MatchEvidence(
  corpus: Bm25Corpus,
  queryTokens: string[],
  docIdx: number,
  fields: SearchableFields,
  tier: 1 | 2 = 1,
): MatchEvidence {
  const doc = corpus.docs[docIdx];
  const fieldScores = new Map(LEXICAL_MATCH_FIELDS.map((field) => [field, 0]));
  const fieldTfMaps = new Map(LEXICAL_MATCH_FIELDS.map((field) => {
    const frequencies = new Map<string, number>();
    for (const token of tokenize(fields[field] ?? '')) {
      frequencies.set(token, (frequencies.get(token) ?? 0) + 1);
    }
    return [field, frequencies] as const;
  }));
  for (const q of queryTokens) {
    const df = corpus.df.get(q) ?? 0;
    if (df === 0) continue;
    const idf = Math.log((corpus.N - df + 0.5) / (df + 0.5) + 1);
    const tf = doc.tfMap.get(q) ?? 0;
    if (tf === 0) continue;
    const tfNorm =
      (tf * (BM25_K1 + 1)) /
      (tf + BM25_K1 * (1 - BM25_B + BM25_B * (doc.length / corpus.avgLength)));
    const termScore = idf * tfNorm;
    for (const field of LEXICAL_MATCH_FIELDS) {
      const fieldTf = fieldTfMaps.get(field)?.get(q) ?? 0;
      if (fieldTf === 0) continue;
      // Attribute the contribution that actually entered the aggregate score.
      // Fields partition the flattened document, so occurrence share preserves
      // the aggregate term contribution instead of re-saturating each field as
      // an independent (and differently ranked) BM25 document.
      fieldScores.set(field, (fieldScores.get(field) ?? 0) + termScore * (fieldTf / tf));
    }
  }
  let winningField: (typeof LEXICAL_MATCH_FIELDS)[number] = LEXICAL_MATCH_FIELDS[0];
  for (const field of LEXICAL_MATCH_FIELDS.slice(1)) {
    if ((fieldScores.get(field) ?? 0) > (fieldScores.get(winningField) ?? 0)) winningField = field;
  }
  return {
    field: winningField,
    terms: queryTokens.filter((token) => (fieldTfMaps.get(winningField)?.get(token) ?? 0) > 0),
    tier,
  };
}

/**
 * Reciprocal Rank Fusion: merges two ranked lists into a single relevance score.
 * k=60 is the standard parameter (Cormack et al., 2009).
 */
function rrfScore(rankDense: number, rankSparse: number, k = 60): number {
  return 1 / (k + rankDense + 1) + 1 / (k + rankSparse + 1);
}

// Module-level BM25 corpus cache: avoids a full table scan on every search call.
// Keyed by dbPath; invalidated by build() when the index is rebuilt.
const _bm25Cache = new Map<string, { corpus: Bm25Corpus; rowCount: number; rows: Record<string, unknown>[] }>();
const _identifierVocabularyCache = new Map<string, string[]>();

// Module-level LanceDB table cache: avoids connect() + openTable() on every search call.
// Invalidated by build() when the index is rebuilt.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const _tableCache = new Map<string, { table: any }>();
const _cacheStats = { tableHits: 0, tableMisses: 0, bm25Hits: 0, bm25Misses: 0 };
const _degradedFallback = new Map<string, {
  fullBuildAt: string | null;
  marker: NonNullable<VectorIndexMeta['degraded']>;
}>();

function invalidateDbPathCaches(dbPath: string): void {
  _bm25Cache.delete(dbPath);
  _identifierVocabularyCache.delete(dbPath);
  _tableCache.delete(dbPath);
  _metaCache.delete(dbPath);
}

/** Clear every process-lifetime cache for one on-disk vector index. */
export function invalidateVectorIndexCaches(outputDir: string): void {
  invalidateDbPathCaches(dbPathFor(outputDir));
}

/** Test-only: expose the canonical cache identity used for an index path. */
export const _vectorIndexCacheIdentityForTesting = dbPathFor;

/**
 * Test-only: run an operation under the index mutation lock, so the lock's contention,
 * reclamation and wait behavior can be asserted without building a real LanceDB table.
 */
export const _withVectorIndexMutationForTesting = <T>(
  outputDir: string,
  operation: () => Promise<T>,
  options?: VectorIndexLockOptions,
): Promise<T> => withVectorIndexMutation(outputDir, operation, options);

/**
 * Contention on the index's mutation lock, as a TYPED outcome.
 *
 * It used to be a bare `Error` carrying only the lock path, which the analyze command
 * could not tell apart from an embedding-provider failure — so a build that collided
 * with a concurrent one reported "keyword index used" and exited 0, over an index that
 * still had no vectors (observed 2026-09-20). The holder's identity and the lock's age
 * are exactly what distinguishes "wait for that build" from "your endpoint is down".
 */
export class VectorIndexLockContendedError extends Error {
  constructor(
    readonly lockPath: string,
    /** PID named by the lock payload, or null when it names no process. */
    readonly holderPid: number | null,
    /** Age of the holder's last write, in milliseconds. */
    readonly ageMs: number,
    /** Present when the lock names no process, so nothing can ever judge it stale. */
    readonly disclosure?: string,
  ) {
    const holder = holderPid === null ? 'a process that the lock file does not name' : `pid ${holderPid}`;
    super(
      `Vector index mutation lock is held by ${holder} (held for ${Math.round(ageMs / 1000)}s): ${lockPath}`
      + (disclosure ? ` — ${disclosure}` : ''),
    );
    this.name = 'VectorIndexLockContendedError';
  }
}

/** How a caller wants to handle a lock another live process holds. */
export interface VectorIndexLockOptions {
  /**
   * `report` (the default) fails immediately with {@link VectorIndexLockContendedError};
   * `wait` polls for the holder to finish. A caller that waits must be one whose work is
   * worth the delay — the analyze command under `--wait` — because the critical section
   * is a whole index build.
   */
  contention?: 'wait' | 'report';
  /** Bound for `wait`. Omitted, the shared lock loop's default bound applies. */
  maxWaitMs?: number;
  /** Called when the acquire reclaimed a lock whose owner was dead, so the caller can say so. */
  onReclaimed?: (lockPath: string) => void;
}

function pidFromLockPayload(payload: string): number | null {
  const match = /^(\d+)\s/.exec(payload) ?? /"pid"\s*:\s*(\d+)/.exec(payload);
  if (!match) return null;
  const pid = Number(match[1]);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
}

async function withVectorIndexMutation<T>(
  outputDir: string,
  operation: () => Promise<T>,
  options: VectorIndexLockOptions = {},
): Promise<T> {
  let lockDir = resolve(outputDir);
  try { lockDir = realpathSync.native(lockDir); } catch { /* output directory may not exist yet */ }
  // An explicit policy, not the defaults: the dead-PID staleness predicate is what
  // reclaims a lock left by a crashed build (one sat unreclaimed for 16 days), and the
  // contention mode is the caller's to choose rather than an inherited "wait".
  const lock = await acquireLockAt(lockDir, '.vector-index.lock', {
    root: outputWriteRoot(outputDir), // the path as given: `lockDir` already followed its links
    onContended: options.contention ?? 'report',
    ...(options.maxWaitMs === undefined ? {} : { maxWaitMs: options.maxWaitMs }),
  });
  if ('held' in lock) {
    throw new VectorIndexLockContendedError(
      lock.lockPath, pidFromLockPayload(lock.payload), lock.ageMs, lock.disclosure,
    );
  }
  if (lock.reclaimed) options.onReclaimed?.(join(lockDir, '.vector-index.lock'));
  try {
    return await operation();
  } finally {
    await lock.release();
  }
}

/** Test-only: clear in-memory BM25 + LanceDB caches to force cold path. */
export function _resetVectorIndexCachesForTesting(): void {
  _bm25Cache.clear();
  _identifierVocabularyCache.clear();
  _tableCache.clear();
  _metaCache.clear();
  _degradedFallback.clear();
  _cacheStats.tableHits = 0;
  _cacheStats.tableMisses = 0;
  _cacheStats.bm25Hits = 0;
  _cacheStats.bm25Misses = 0;
}

/** Test-only proof that a cold request populated, and a warm request reused, each search cache. */
export function _vectorIndexCacheStatsForTesting(): Readonly<typeof _cacheStats> {
  return { ..._cacheStats };
}

interface MutableTable {
  delete(predicate: string): Promise<unknown>;
  add(rows: Record<string, unknown>[]): Promise<unknown>;
}

async function replaceRowsWithRestore(
  table: MutableTable,
  predicate: string | null,
  replacementRows: Record<string, unknown>[],
  previousRows: Record<string, unknown>[],
  onRestoreFailure: () => Promise<void>,
): Promise<void> {
  if (!predicate) {
    if (replacementRows.length > 0) await table.add(replacementRows);
    return;
  }

  await table.delete(predicate);
  try {
    if (replacementRows.length > 0) await table.add(replacementRows);
  } catch (addError) {
    try {
      // An add that rejects is not assumed to be transactionally empty. Remove
      // any replacement rows it may have partially committed before restoring
      // the captured pre-update set.
      await table.delete(predicate);
      if (previousRows.length > 0) await table.add(previousRows);
    } catch (restoreError) {
      let markerError: unknown;
      try {
        await onRestoreFailure();
      } catch (err) {
        markerError = err;
      }
      throw new AggregateError(
        markerError ? [addError, restoreError, markerError] : [addError, restoreError],
        markerError
          ? 'Vector index update, rollback, and degraded-marker persistence failed.'
          : 'Vector index update and rollback both failed; the index is degraded.',
        { cause: restoreError },
      );
    }
    throw addError;
  }
}

/** Test-only: exercise the transactional delete/add helper without LanceDB. */
export const _replaceRowsWithRestoreForTesting = replaceRowsWithRestore;

/**
 * Surgically patch the cached BM25 corpus for `dbPath` (Spec 13.1): drop the
 * rows belonging to `changedFilePaths` and splice in `newRows`, then rebuild the
 * in-memory corpus. No disk read — if nothing is cached yet this is a no-op and
 * the next search builds the corpus fresh from the table.
 */
function patchBm25Cache(dbPath: string, changedFilePaths: Set<string>, newRows: Record<string, unknown>[]): void {
  _identifierVocabularyCache.delete(dbPath);
  // The on-disk corpus sidecar no longer matches the mutated table; drop it so the
  // next cold start rebuilds from raw text rather than hydrating a stale corpus.
  // Re-serialising per patch is intentionally out of scope (owned by the serving
  // hot-path optimisation). Done before the early return so invalidation happens
  // even when there is no in-memory corpus to patch.
  deleteCorpusSidecar(dbPath);
  invalidateRepositoryVocabulary(dbPath);
  const entry = _bm25Cache.get(dbPath);
  if (!entry) return;
  // Strip here too: otherwise the first incremental patch puts vector-bearing rows
  // back into the cache the cold load had just cleaned.
  const patched = patchBm25Corpus(
    entry.corpus, entry.rows, changedFilePaths, withoutEmbeddingColumn(newRows),
    _postingsByCorpus.get(entry.corpus),
  );
  if (patched.postings) _postingsByCorpus.set(patched.corpus, patched.postings);
  _bm25Cache.set(dbPath, { corpus: patched.corpus, rowCount: patched.rows.length, rows: patched.rows });
}

/**
 * Absorb one incremental update into an existing corpus, returning the new corpus and rows.
 *
 * Pure — no cache, no disk — so it can be checked directly against {@link buildBm25Corpus}, which
 * is the only assurance that matters here (see `bm25-incremental-patch.test.ts`).
 */
function patchBm25Corpus(
  previous: Bm25Corpus,
  previousRows: Record<string, unknown>[],
  changedFilePaths: Set<string>,
  newRows: Record<string, unknown>[],
  previousPostings?: Bm25Postings,
): { corpus: Bm25Corpus; rows: Record<string, unknown>[]; postings?: Bm25Postings } {
  // Patched incrementally rather than rebuilt. `buildBm25Corpus` over every kept row re-tokenized
  // the WHOLE repository on every save — the corpus is per-symbol text for the entire index, so
  // saving one file paid for all of it. That is the cost that matters most for this tool, because
  // the watcher is meant to be always on: it grew with the repository rather than with the edit.
  //
  // Measured, absorbing one changed file (mean of 5, 5 rounds warm):
  //
  // | corpus  | rebuild | patch  |
  // |---------|---------|--------|
  // |  5,000  |  35.2ms |  1.5ms |
  // | 20,000  | 135.6ms |  6.1ms |
  // | 50,000  | 346.4ms | 19.6ms |
  //
  // The patch is still O(docs) rather than O(edit): it copies `df` and walks the doc list. Both
  // are cheap map/array operations — the 20x is tokenization, which is what actually cost. Making
  // it truly O(edit) would mean mutating the previous corpus in place, and a search running
  // concurrently holds a reference to it, so it would observe a half-applied update. Not worth
  // 19.6ms.
  //
  // The patch is exactly equivalent, not an approximation. `df` counts DOCUMENTS containing a
  // token (one increment per doc, taken from `tfMap.keys()`), so removing a doc decrements each of
  // its unique tokens by exactly one and adding a doc increments them by exactly one. `length` and
  // the running total are integers, so the sum is exact regardless of the order it is accumulated
  // in. Surviving docs keep their existing `tfMap`, which is what makes this O(edit) instead of
  // O(repository) — their text did not change, so re-tokenizing them could only reproduce it.
  const removedIdx = new Set<number>();
  previousRows.forEach((r, i) => { if (changedFilePaths.has(r.filePath as string)) removedIdx.add(i); });

  const df = new Map(previous.df);
  const docs: Bm25Corpus['docs'] = [];
  let totalLen = 0;

  const removedDocs: Bm25Corpus['docs'] = [];
  const addedDocs: Bm25Corpus['docs'] = [];

  for (const [i, doc] of previous.docs.entries()) {
    if (removedIdx.has(i)) {
      removedDocs.push(doc);
      for (const t of doc.tfMap.keys()) {
        const next = (df.get(t) ?? 0) - 1;
        if (next > 0) df.set(t, next); else df.delete(t);
      }
      continue;
    }
    docs.push(doc);
    totalLen += doc.length;
  }

  const kept = previousRows.filter((_, i) => !removedIdx.has(i));
  for (const r of newRows) {
    kept.push(r);
    const tokens = tokenize(r.text as string);
    const tfMap = new Map<string, number>();
    for (const t of tokens) tfMap.set(t, (tfMap.get(t) ?? 0) + 1);
    const doc = { id: r.id as string, tfMap, length: tokens.length };
    docs.push(doc);
    addedDocs.push(doc);
    totalLen += tokens.length;
    for (const t of tfMap.keys()) df.set(t, (df.get(t) ?? 0) + 1);
  }

  const corpus: Bm25Corpus = {
    docs,
    df,
    avgLength: docs.length > 0 ? totalLen / docs.length : 1,
    N: docs.length,
  };
  // Carry the query-side lookup structures across the patch when the caller had them.
  // Without this the postings index — which is what makes a keyword query cost the
  // number of MATCHES rather than the size of the corpus — would be discarded on every
  // watcher save and rebuilt from scratch on the next search, which in an edit-heavy
  // agent loop is the common case. (change: optimize-serving-hot-path-caches)
  const postings = previousPostings
    ? patchBm25Postings(previousPostings, removedDocs, addedDocs, docs)
    : undefined;
  return { corpus, rows: kept, ...(postings ? { postings } : {}) };
}

/** Test-only: drive {@link patchBm25Corpus} directly, to diff it against a full rebuild. */
export const _patchBm25CorpusForTesting = patchBm25Corpus;

/**
 * Test-only: patch a corpus the way {@link patchBm25Cache} does — carrying the memoized
 * postings index across the new corpus object instead of leaving it to be rebuilt.
 * The cache-side half of the pure {@link patchBm25Corpus}, isolated from LanceDB.
 */
export function _patchBm25CorpusCarryingPostingsForTesting(
  previous: Bm25Corpus,
  previousRows: Record<string, unknown>[],
  changedFilePaths: Set<string>,
  newRows: Record<string, unknown>[],
): Bm25Corpus {
  const patched = patchBm25Corpus(
    previous, previousRows, changedFilePaths, newRows, _postingsByCorpus.get(previous),
  );
  if (patched.postings) _postingsByCorpus.set(patched.corpus, patched.postings);
  return patched.corpus;
}

// ── Persisted BM25 corpus sidecar ───────────────────────────────────────────
// The keyword corpus is otherwise rebuilt in-memory from the raw `text` column on
// the first query in every process. Persisting the tokenized corpus lets a cold
// start hydrate it without re-tokenizing, and gives `TOKENIZER_VERSION` a real
// serve-time guard: a sidecar stamped under a different tokenizer is ignored and
// the corpus rebuilt, so a mixed-token corpus is never served.

const CORPUS_FILE = 'bm25-corpus.json';
/** Serialization-format version, independent of TOKENIZER_VERSION. */
const CORPUS_SCHEMA_VERSION = 1;
const CORPUS_MIN_MAX_BYTES = 1024 * 1024;
const CORPUS_ABSOLUTE_MAX_BYTES = 512 * 1024 * 1024;

interface SerializedBm25Corpus {
  schemaVersion: number;
  tokenizerVersion: number;
  /** Commitment to the authoritative table rows whose text produced this corpus. */
  contentHash: string;
  /** Commitment to the derived corpus payload itself (all fields below). */
  payloadHash: string;
  avgLength: number;
  N: number;
  df: Array<[string, number]>;
  docs: Array<{ id: string; length: number; tf: Array<[string, number]> }>;
}

function corpusFilePath(dbPath: string): string {
  return join(dbPath, CORPUS_FILE);
}

function hashIndexedRows(records: Iterable<{ id: string; text: string }>): string {
  const rowDigests: string[] = [];
  for (const record of records) {
    rowDigests.push(createHash('sha256').update(JSON.stringify([record.id, record.text])).digest('hex'));
  }
  rowDigests.sort();
  return createHash('sha256')
    .update('openlore-vector-index-rows-v1\0')
    .update(rowDigests.join(''))
    .digest('hex');
}

function hashBm25CorpusPayload(corpus: Bm25Corpus): string {
  const hash = createHash('sha256');
  hash.update('openlore-bm25-corpus-payload-v1\0');
  for (const doc of corpus.docs) {
    const encoded = JSON.stringify({ id: doc.id, length: doc.length, tf: [...doc.tfMap] });
    hash.update(`${Buffer.byteLength(encoded)}:${encoded}\n`);
  }
  const df = JSON.stringify([...corpus.df]);
  hash.update(`${Buffer.byteLength(df)}:${df}\n`);
  hash.update(`${JSON.stringify(corpus.avgLength)}\n${JSON.stringify(corpus.N)}\n`);
  return hash.digest('hex');
}

function serializeBm25Corpus(corpus: Bm25Corpus, contentHash: string): string {
  const payload: SerializedBm25Corpus = {
    schemaVersion: CORPUS_SCHEMA_VERSION,
    tokenizerVersion: TOKENIZER_VERSION,
    contentHash,
    payloadHash: hashBm25CorpusPayload(corpus),
    avgLength: corpus.avgLength,
    N: corpus.N,
    df: [...corpus.df],
    docs: corpus.docs.map((d) => ({ id: d.id, length: d.length, tf: [...d.tfMap] })),
  };
  return JSON.stringify(payload);
}

/** Parse a sidecar back into a corpus, or null if absent/corrupt/version-skewed. */
function deserializeBm25Corpus(json: string): { corpus: Bm25Corpus; contentHash: string } | null {
  try {
    const parsed: unknown = JSON.parse(json);
    if (!parsed || typeof parsed !== 'object') return null;
    const p = parsed as Record<string, unknown>;
    if (p.schemaVersion !== CORPUS_SCHEMA_VERSION) return null;
    if (p.tokenizerVersion !== TOKENIZER_VERSION) return null;
    if (typeof p.contentHash !== 'string' || !/^[a-f0-9]{64}$/.test(p.contentHash)) return null;
    if (typeof p.payloadHash !== 'string' || !/^[a-f0-9]{64}$/.test(p.payloadHash)) return null;
    if (!Array.isArray(p.docs) || !Array.isArray(p.df)) return null;
    if (!Number.isSafeInteger(p.N) || (p.N as number) < 0 || p.N !== p.docs.length) return null;
    if (typeof p.avgLength !== 'number' || !Number.isFinite(p.avgLength) || p.avgLength <= 0) return null;

    // Validate the complete shape before constructing the corpus Maps. This
    // prevents hostile-but-valid JSON from smuggling negative/duplicate counts,
    // non-finite arithmetic, or inconsistent aggregate fields into scoring.
    const expectedDf = new Map<string, number>();
    const seenDocIds = new Set<string>();
    let totalLength = 0;
    for (const rawDoc of p.docs) {
      if (!rawDoc || typeof rawDoc !== 'object') return null;
      const doc = rawDoc as Record<string, unknown>;
      if (typeof doc.id !== 'string' || doc.id.length === 0 || seenDocIds.has(doc.id)) return null;
      seenDocIds.add(doc.id);
      if (!Number.isSafeInteger(doc.length) || (doc.length as number) < 0) return null;
      if (!Array.isArray(doc.tf)) return null;
      const seen = new Set<string>();
      let counted = 0;
      for (const pair of doc.tf) {
        if (!Array.isArray(pair) || pair.length !== 2
          || typeof pair[0] !== 'string' || pair[0].length === 0
          || !Number.isSafeInteger(pair[1]) || (pair[1] as number) <= 0
          || seen.has(pair[0])) return null;
        seen.add(pair[0]);
        counted += pair[1] as number;
        if (!Number.isSafeInteger(counted)) return null;
      }
      if (counted !== doc.length) return null;
      totalLength += doc.length as number;
      if (!Number.isSafeInteger(totalLength)) return null;
      for (const token of seen) expectedDf.set(token, (expectedDf.get(token) ?? 0) + 1);
    }
    const seenDf = new Set<string>();
    for (const pair of p.df) {
      if (!Array.isArray(pair) || pair.length !== 2
        || typeof pair[0] !== 'string' || pair[0].length === 0
        || !Number.isSafeInteger(pair[1]) || (pair[1] as number) <= 0
        || (pair[1] as number) > (p.N as number) || seenDf.has(pair[0])
        || expectedDf.get(pair[0]) !== pair[1]) return null;
      seenDf.add(pair[0]);
    }
    if (seenDf.size !== expectedDf.size) return null;
    const expectedAverage = (p.N as number) > 0 ? totalLength / (p.N as number) : 1;
    if (p.avgLength !== expectedAverage) return null;

    const corpus: Bm25Corpus = {
        docs: p.docs.map((rawDoc) => {
          const doc = rawDoc as { id: string; length: number; tf: Array<[string, number]> };
          return { id: doc.id, length: doc.length, tfMap: new Map(doc.tf) };
        }),
        df: new Map(p.df as Array<[string, number]>),
        avgLength: p.avgLength,
        N: p.N as number,
    };
    if (hashBm25CorpusPayload(corpus) !== p.payloadHash) return null;
    return {
      corpus,
      contentHash: p.contentHash,
    };
  } catch {
    return null;
  }
}

function corpusSidecarMaxBytes(records: readonly { id: string; text: string }[]): number {
  let inputBytes = 0;
  for (const record of records) {
    inputBytes = Math.min(
      CORPUS_ABSOLUTE_MAX_BYTES,
      inputBytes + Buffer.byteLength(record.id) + Buffer.byteLength(record.text),
    );
  }
  return Math.min(
    CORPUS_ABSOLUTE_MAX_BYTES,
    Math.max(CORPUS_MIN_MAX_BYTES, inputBytes * 8 + records.length * 1024),
  );
}

function readCorpusSidecarBounded(path: string, maxBytes: number): string | null {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.size > maxBytes) return null;
    const chunks: Buffer[] = [];
    let total = 0;
    while (total <= maxBytes) {
      const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes + 1 - total));
      const bytesRead = readSync(fd, buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      chunks.push(buffer.subarray(0, bytesRead));
      total += bytesRead;
    }
    if (total > maxBytes) return null;
    const after = fstatSync(fd);
    if (after.dev !== opened.dev || after.ino !== opened.ino || after.size !== opened.size
      || after.mtimeMs !== opened.mtimeMs || after.ctimeMs !== opened.ctimeMs) return null;
    return Buffer.concat(chunks, total).toString('utf8');
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Best-effort persist (the sidecar is an optional cache — a failure just means
 * the next cold start rebuilds from raw text). */
function persistCorpusSidecar(
  dbPath: string,
  corpus: Bm25Corpus,
  contentHash: string,
): void {
  // Temp file and rename, never a write to the sidecar's own path: this runs on the READ path when
  // the sidecar cannot be used, and a link committed in its place is one such case. A plain write
  // would follow that link; the rename replaces it.
  const target = corpusFilePath(dbPath);
  const temp = `${target}.tmp-${process.pid}-${corpusTempCounter++}`;
  let renamed = false;
  try {
    const fd = openTempExclusiveSync(outputWriteRoot(dbPath), temp);
    try {
      writeDescriptorSync(fd, serializeBm25Corpus(corpus, contentHash));
    } finally {
      closeSync(fd);
    }
    confinedRenameSync(outputWriteRoot(dbPath), temp, target);
    renamed = true;
  } catch {
    /* optional cache — ignore */
  } finally {
    if (!renamed) {
      try { confinedUnlinkSync(outputWriteRoot(dbPath), temp); } catch { /* absent */ }
    }
  }
}

/** How many bytes of sidecar text buffer before a write syscall. */
const CORPUS_WRITE_BUFFER_BYTES = 1 << 20;
let corpusTempCounter = 0;

/**
 * Persist the sidecar WITHOUT ever holding the corpus, its serialized payload, or the finished
 * JSON string in memory (issue #304 follow-up).
 *
 * The index-build path only ever built a corpus in order to write it out, and did so by keeping
 * three whole-repository copies alive at once: the corpus (one `Map` of token counts per indexed
 * function, plus the document-frequency map), a complete second copy reshaped into arrays, and
 * then `JSON.stringify` of that — measured at 648 MB + 661 MB + 265 MB = **1,575 MB** on a
 * 152,046-function repository. Nothing read the corpus afterwards.
 *
 * So each record is tokenized, written, and dropped. What remains resident is the document
 * frequency map, which is keyed by DISTINCT TOKEN (~31,000 entries on that same repository), one
 * document's token counts, and one fixed-size digest string per row for an order-independent
 * commitment to the authoritative input. None retains the per-document token corpus.
 *
 * `df` and the totals land at the END of the object because they are only known once every
 * document has been seen. JSON objects are unordered and the reader takes fields by name, so the
 * parsed result is identical to what {@link serializeBm25Corpus} produces — which
 * `bm25-corpus-persistence.test.ts` pins by comparing the two.
 */
function persistCorpusSidecarStreaming(
  dbPath: string,
  records: Iterable<{ id: string; text: string }>,
): { df: Map<string, number>; contentHash: string } | null {
  let fd: number | undefined;
  const target = corpusFilePath(dbPath);
  const temp = `${target}.tmp-${process.pid}-${corpusTempCounter++}`;
  let renamed = false;
  try {
    // Not a plain 'w': the name is predictable, and a link planted there would be written through.
    fd = openTempExclusiveSync(outputWriteRoot(dbPath), temp);
    const df = new Map<string, number>();
    const rowDigests: string[] = [];
    const payloadHash = createHash('sha256');
    payloadHash.update('openlore-bm25-corpus-payload-v1\0');
    let totalLen = 0;
    let n = 0;
    let buf = `{"schemaVersion":${JSON.stringify(CORPUS_SCHEMA_VERSION)},`
      + `"tokenizerVersion":${JSON.stringify(TOKENIZER_VERSION)},"docs":[`;
    const flush = (force: boolean): void => {
      if (!force && buf.length < CORPUS_WRITE_BUFFER_BYTES) return;
      writeSync(fd!, buf);
      buf = '';
    };

    for (const r of records) {
      rowDigests.push(createHash('sha256').update(JSON.stringify([r.id, r.text])).digest('hex'));
      const tokens = tokenize(r.text);
      const tfMap = new Map<string, number>();
      for (const t of tokens) tfMap.set(t, (tfMap.get(t) ?? 0) + 1);
      // Same accumulation order as buildBm25Corpus, so `df`'s entry order matches too.
      for (const t of tfMap.keys()) df.set(t, (df.get(t) ?? 0) + 1);
      totalLen += tokens.length;
      const encodedDoc = JSON.stringify({ id: r.id, length: tokens.length, tf: [...tfMap] });
      payloadHash.update(`${Buffer.byteLength(encodedDoc)}:${encodedDoc}\n`);
      buf += `${n > 0 ? ',' : ''}${encodedDoc}`;
      n++;
      flush(false);
    }

    rowDigests.sort();
    const contentHash = createHash('sha256')
      .update('openlore-vector-index-rows-v1\0')
      .update(rowDigests.join(''))
      .digest('hex');
    const encodedDf = JSON.stringify([...df]);
    const avgLength = n > 0 ? totalLen / n : 1;
    payloadHash.update(`${Buffer.byteLength(encodedDf)}:${encodedDf}\n`);
    payloadHash.update(`${JSON.stringify(avgLength)}\n${JSON.stringify(n)}\n`);
    buf += `],"df":${encodedDf},`
      + `"contentHash":${JSON.stringify(contentHash)},`
      + `"payloadHash":${JSON.stringify(payloadHash.digest('hex'))},`
      + `"avgLength":${JSON.stringify(avgLength)},"N":${n}}`;
    flush(true);
    closeSync(fd);
    fd = undefined;
    confinedRenameSync(outputWriteRoot(dbPath), temp, target);
    renamed = true;
    return { df, contentHash };
  } catch {
    /* optional cache — ignore */
    return null;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* already closed */ }
    }
    if (!renamed) {
      try { confinedUnlinkSync(outputWriteRoot(dbPath), temp); } catch { /* absent or already renamed */ }
    }
  }
}

function deleteCorpusSidecar(dbPath: string): void {
  try {
    confinedRmSync(outputWriteRoot(dbPath), corpusFilePath(dbPath), { force: true });
  } catch {
    /* ignore */
  }
  invalidateRepositoryVocabulary(dbPath);
}

async function persistVocabularyForRecords(
  dbPath: string,
  records: readonly Omit<FunctionRecord, 'vector'>[],
  enabled: boolean,
  corpusSummary: { df: ReadonlyMap<string, number>; contentHash: string } | null,
  contextForSource?: (source: { id: string }) => string | undefined,
  callEdges?: readonly Pick<CallEdge, 'callerId' | 'calleeId'>[],
): Promise<string | null> {
  invalidateRepositoryVocabulary(dbPath);
  if (!enabled || !corpusSummary) return null;
  try {
    const vocabulary = mineRepositoryVocabulary(
      records,
      corpusSummary.df,
      corpusSummary.contentHash,
      { contextForSource, callEdges },
    );
    await persistRepositoryVocabulary(dbPath, vocabulary);
    return vocabulary.contentStamp;
  } catch {
    // Vocabulary is an optional, fail-soft recall layer. Plain BM25 remains valid.
    invalidateRepositoryVocabulary(dbPath);
    return null;
  }
}

/**
 * Load the corpus from the stamped sidecar when it matches the current tokenizer
 * and the table it is joined against; otherwise rebuild from raw text and
 * re-persist. Never throws and never serves a tokenizer-skewed corpus — a
 * missing, corrupt, or version-mismatched sidecar degrades to a rebuild.
 * The `N === allRows.length` check is a defensive cross-check; the primary
 * integrity contract is "sidecar present ⇒ valid" (build overwrites it, every
 * incremental patch deletes it).
 */
function loadOrBuildBm25Corpus(dbPath: string, allRows: Record<string, unknown>[]): Bm25Corpus {
  const authoritativeRecords = allRows.map((r) => ({ id: r.id as string, text: r.text as string }));
  const sidecar = readCorpusSidecarBounded(
    corpusFilePath(dbPath),
    corpusSidecarMaxBytes(authoritativeRecords),
  );
  const loaded = sidecar === null ? null : deserializeBm25Corpus(sidecar);
  const authoritativeHash = hashIndexedRows(authoritativeRecords);
  if (loaded
      && loaded.corpus.N === allRows.length
      && loaded.contentHash === authoritativeHash) return loaded.corpus;

  const corpus = buildBm25Corpus(authoritativeRecords);
  persistCorpusSidecar(dbPath, corpus, authoritativeHash);
  return corpus;
}

/**
 * Build a LanceDB `` `filePath` IN (...) `` predicate, SQL-escaping each path.
 *
 * The column identifier MUST be **backtick**-quoted, not double-quoted: LanceDB's
 * datafusion filter parser treats a double-quoted token as a *string literal*
 * (so `"filePath" = 'x'` compares the constant string 'filePath' to 'x' and is
 * always false — a silent no-op delete), and a *bare* `filePath` is lowercased to
 * `filepath`, which errors (no such column). Backticks are the only form that
 * binds to the camelCase column. Verified empirically against @lancedb/lancedb.
 */
function filePathInPredicate(paths: Set<string>): string | null {
  if (paths.size === 0) return null;
  const list = Array.from(paths).map((p) => `'${p.replace(/'/g, "''")}'`).join(', ');
  return `\`filePath\` IN (${list})`;
}

/** Build a prefilter for ANN recall; identifiers stay backtick-quoted. */
function functionSearchPredicate(language?: string, minFanIn?: number): string | null {
  const clauses: string[] = [];
  if (language) clauses.push(`\`language\` = '${language.replace(/'/g, "''")}'`);
  // Mirror of rowPassesSearchFilters: keep projected declarations out of the ANN recall set
  // unless the caller named one, so the prefilter and the row filter cannot disagree.
  else clauses.push(`(\`language\` IS NULL OR \`language\` NOT IN (${PROJECTED_LANGUAGE_SQL}))`);
  if (minFanIn !== undefined && minFanIn > 0 && Number.isFinite(minFanIn)) {
    clauses.push(`\`fanIn\` >= ${minFanIn}`);
  }
  return clauses.length > 0 ? clauses.join(' AND ') : null;
}

// ============================================================================
// HELPERS
// ============================================================================

/**
 * Build the text to embed for a function.
 * Combines language, path, qualified name, signature, docstring, and skeleton body.
 */
function buildText(
  node: FunctionNode,
  signature: string,
  docstring: string,
  fileContents?: Map<string, string>
): string {
  const qualifiedName = node.className
    ? `${node.className}.${node.name}`
    : node.name;

  const parts = [`[${node.language}] ${node.filePath} ${qualifiedName}`];
  if (signature) parts.push(signature);
  if (docstring) parts.push(docstring);

  // Append skeleton body when file contents are available.
  if (fileContents && node.startIndex < node.endIndex) {
    const src = fileContents.get(node.filePath);
    if (src) {
      const body = src.slice(node.startIndex, node.endIndex);
      if (body.trim()) {
        const skeleton = getSkeletonContent(body, node.language);
        if (isSkeletonWorthIncluding(body, skeleton)) parts.push(skeleton);
      }
    }
  }

  return parts.join('\n');
}

/** Mining-only function context; never changes the persisted search corpus. */
function buildVocabularyContext(node: FunctionNode, fileContents?: Map<string, string>): string {
  const source = fileContents?.get(node.filePath);
  return source && node.startIndex < node.endIndex
    ? source.slice(node.startIndex, Math.min(node.endIndex, node.startIndex + 2_048))
    : '';
}

export function searchableFieldsForFunctionRow(row: Record<string, unknown>): SearchableFields {
  const name = String(row.name ?? '');
  const className = String(row.className ?? '');
  const filePath = String(row.filePath ?? '');
  const signature = String(row.signature ?? '');
  const docstring = String(row.docstring ?? '');
  const language = String(row.language ?? '');
  const text = String(row.text ?? '');
  const symbol = className ? `${className}.${name}` : name;
  const prefix = [`[${language}] ${filePath} ${symbol}`, signature, docstring]
    .filter(Boolean)
    .join('\n');
  const body = text.startsWith(`${prefix}\n`) ? text.slice(prefix.length + 1) : '';
  // Every attributed token must come from the scored text, and from the part of it that
  // actually contains the token. The language marker and the path occupy the same prefix
  // SEGMENT, but they are not the same TEXT: folded together, a query for `type` matched
  // `[TypeScript]` and the receipt named `field: "path"` for a file whose path contains no
  // `type` at all — a receipt naming evidence the file does not contain, which is worse than
  // no receipt (change: fix-retrieval-coverage-over-unread-content). Splitting them keeps the
  // partition of the scored text exact (the brackets and spaces are not tokens) while letting
  // each field answer for its own tokens.
  return { symbol, path: filePath, language: `[${language}]`, signature, doc: docstring, body };
}

/**
 * Build a lookup map: filePath → entries[] from FileSignatureMap[]
 */
function buildSignatureIndex(
  signatures: FileSignatureMap[]
): Map<string, FileSignatureMap['entries']> {
  const index = new Map<string, FileSignatureMap['entries']>();
  for (const fsm of signatures) {
    index.set(fsm.path, fsm.entries);
  }
  return index;
}

/**
 * Find the best matching signature entry for a FunctionNode.
 */
function findSignatureEntry(
  node: FunctionNode,
  sigIndex: Map<string, FileSignatureMap['entries']>
): { signature: string; docstring: string } {
  const entries = sigIndex.get(node.filePath) ?? [];
  const match = entries.find(e => e.name === node.name);
  if (!match) return { signature: '', docstring: '' };
  return {
    signature: match.signature ?? '',
    docstring: match.docstring ?? '',
  };
}

// ============================================================================
// VECTOR INDEX
// ============================================================================

export class VectorIndex {
  /** User-facing disclosure for an index whose incremental rollback also failed. */
  static degradationNotice(outputDir: string): string | null {
    const dbPath = dbPathFor(outputDir);
    const meta = readMeta(outputDir);
    if (meta !== null && meta !== INVALID_META && meta.degraded) return 'Index degraded — re-run "openlore analyze".';
    const fallback = _degradedFallback.get(dbPath);
    if (!fallback) return null;
    const observedFullBuild = meta !== null && meta !== INVALID_META
      ? meta.fullBuildAt ?? meta.builtAt
      : null;
    if (observedFullBuild !== fallback.fullBuildAt) {
      _degradedFallback.delete(dbPath);
      return null;
    }
    return 'Index degraded — re-run "openlore analyze".';
  }

  /**
   * Build (or rebuild) the vector index from call graph nodes + signatures.
   *
   * When `incremental` is true and an existing index is found, only functions
   * whose text has changed since the last build are re-embedded.  Unchanged
   * functions reuse their cached vectors.  Pass `incremental: false` (or omit
   * when no index exists) to do a full rebuild.
   *
   * Returns a summary of how many functions were embedded vs reused.
   *
   * When `embedSvc` is null, builds a **keyword-only (BM25)** index: the corpus
   * rows are written without a `vector` column and the meta sidecar records
   * `hasEmbeddings: false`. Search then serves BM25 results and never attempts
   * ANN. Re-building a previously-embedded index with `embedSvc=null` downgrades
   * it to BM25-only (overwrite + meta update), and vice-versa upgrades it.
   */
  static async build(
    outputDir: string,
    nodes: FunctionNode[],
    signatures: FileSignatureMap[],
    hubIds: Set<string>,
    entryPointIds: Set<string>,
    embedSvc: Embedder | null,
    /** Optional map of filePath → source content for skeleton-based body indexing */
    fileContents?: Map<string, string>,
    /** When true, reuse cached vectors for unchanged functions */
    incremental = false,
    vocabularyExpansion = true,
    callEdges?: readonly Pick<CallEdge, 'callerId' | 'calleeId'>[],
    /** How to behave when another process is already mutating this index. */
    lock?: VectorIndexLockOptions,
    embeddingPolicy?: FilePolicyResolver,
  ): Promise<{
    embedded: number;
    reused: number;
    total: number;
    hasEmbeddings: boolean;
    productionFunctions: number;
    testFunctions: number;
    signatureOnlySymbols: number;
  }> {
    return withVectorIndexMutation(outputDir, () => VectorIndex.buildUnlocked(
      outputDir, nodes, signatures, hubIds, entryPointIds, embedSvc, fileContents, incremental,
      vocabularyExpansion, callEdges, embeddingPolicy,
    ), lock);
  }

  private static async buildUnlocked(
    outputDir: string,
    nodes: FunctionNode[],
    signatures: FileSignatureMap[],
    hubIds: Set<string>,
    entryPointIds: Set<string>,
    embedSvc: Embedder | null,
    fileContents?: Map<string, string>,
    incremental = false,
    vocabularyExpansion = true,
    callEdges?: readonly Pick<CallEdge, 'callerId' | 'calleeId'>[],
    embeddingPolicy?: FilePolicyResolver,
  ): Promise<{
    embedded: number;
    reused: number;
    total: number;
    hasEmbeddings: boolean;
    productionFunctions: number;
    testFunctions: number;
    signatureOnlySymbols: number;
  }> {
    quietNativeLoggingOnce();

    const repoNodes = nodes.filter(isRepoFunction);
    const sigIndex = buildSignatureIndex(signatures);

    // Build candidate records (without vectors)
    const nodeById = new Map(repoNodes.map(node => [node.id, node]));
    const nodeIds = new Set(nodeById.keys());
    const candidates: Omit<FunctionRecord, 'vector'>[] = repoNodes.map(node => {
      const cgDoc = node.docstring ?? '';
      const cgSig = node.signature ?? '';
      // Always check regex index as fallback — CG may miss docstrings when
      // startIndex points inside an export_statement (past the `export` keyword),
      // causing extractDocstringBefore to scan into the export keyword instead of
      // reaching the JSDoc block above it.
      const { signature: regexSig, docstring: regexDoc } = findSignatureEntry(node, sigIndex);
      const signature = cgSig || regexSig;
      const docstring = cgDoc || regexDoc;
      return {
        id: node.id,
        name: node.name,
        filePath: node.filePath,
        className: node.className ?? '',
        language: node.language,
        signature,
        docstring,
        fanIn: node.fanIn,
        fanOut: node.fanOut,
        isHub: hubIds.has(node.id),
        isEntryPoint: entryPointIds.has(node.id),
        text: buildText(node, signature, docstring, fileContents),
      };
    });
    const vocabularyContext = (source: { id: string }): string | undefined => {
      const node = nodeById.get(source.id);
      return node ? buildVocabularyContext(node, fileContents) : undefined;
    };

    // Also index signature entries that have no call graph node (constants, type aliases, etc.)
    //
    // The (file, name) pairs are indexed ONCE up front. This used to be a `nodes.some(...)` scan
    // per signature entry, and the `nodeIds` short-circuit above it does not save you: node ids
    // are `path::Class.method` while the synthetic id is `path::name`, so every class method
    // misses and falls through to a linear scan of every node in the repository. On a large
    // codebase that is entries × nodes — on the order of 10^10 comparisons — and it dominated the
    // wall clock of the whole index build.
    const nodeFileNames = new Set<string>();
    for (const n of repoNodes) nodeFileNames.add(`${n.filePath}\u0000${n.name}`);

    for (const fsm of signatures) {
      if (fsm.path === 'external') continue;
      for (const entry of fsm.entries) {
        const syntheticId = `${fsm.path}::${entry.name}`;
        if (nodeIds.has(syntheticId)) continue; // already covered by call graph
        // Skip if any call graph node from this file matches the name
        if (nodeFileNames.has(`${fsm.path}\u0000${entry.name}`)) continue;
        const sig = entry.signature ?? '';
        const doc = entry.docstring ?? '';
        candidates.push({
          id: syntheticId,
          name: entry.name,
          filePath: fsm.path,
          className: '',
          language: fsm.language,
          signature: sig,
          docstring: doc,
          fanIn: 0,
          fanOut: 0,
          isHub: false,
          isEntryPoint: false,
          text: `[${fsm.language}] ${fsm.path} ${entry.name}\n${sig}${doc ? '\n' + doc : ''}`,
        });
      }
    }

    if (candidates.length === 0) {
      throw new Error('No repository functions to index');
    }

    const dbPath = dbPathFor(outputDir);
    const productionFunctions = repoNodes.filter((node) => !node.isTest).length;
    const testFunctions = repoNodes.length - productionFunctions;
    const signatureOnlySymbols = candidates.length - repoNodes.length;

    if (embeddingPolicy && !candidates.some(r => embeddingPolicy.admitted(r.filePath,'embed',true))) embedSvc = null;

    // ── BM25-only build (no embedding service) ───────────────────────────────
    // Write the corpus without a `vector` column so the table can never be
    // searched with ANN, and record `hasEmbeddings: false` in the sidecar.
    if (!embedSvc) {
      const db = await connectIndexDb(dbPath);
      invalidateRepositoryVocabulary(dbPath, true);
      deleteCorpusSidecar(dbPath);
      await db.createTable(
        TABLE_NAME,
        candidates as unknown as Record<string, unknown>[],
        { mode: 'overwrite' }
      );
      const builtAt = new Date().toISOString();
      // Publish corpus first and metadata LAST: the meta rename is the coherence
      // commit point observed by warm readers in other processes.
      const corpusSummary = persistCorpusSidecarStreaming(
        dbPath,
        (function* () { for (const r of candidates) yield { id: r.id, text: r.text }; })(),
      );
      const vocabularyContentStamp = await persistVocabularyForRecords(
        dbPath, candidates, vocabularyExpansion, corpusSummary, vocabularyContext, callEdges,
      );
      await writeMeta(outputDir, {
        hasEmbeddings: false,
        dim: 0,
        model: null,
        builtAt,
        fullBuildAt: builtAt,
        schemaVersion: META_SCHEMA_VERSION,
        tokenizerVersion: TOKENIZER_VERSION,
        ...(embeddingPolicy?.hasRulesFor('embed') ? {embeddingPolicyRevision:embeddingPolicy.revisionFor('embed')} : {}),
        ...(vocabularyContentStamp ? { vocabularyContentStamp } : {}),
      });
      _degradedFallback.delete(dbPath);
      invalidateDbPathCaches(dbPath);
      return {
        embedded: 0,
        reused: 0,
        total: candidates.length,
        hasEmbeddings: false,
        productionFunctions,
        testFunctions,
        signatureOnlySymbols,
      };
    }

    // ── Incremental cache lookup ─────────────────────────────────────────────
    let cachedVectors = new Map<string, number[]>(); // id → vector

    // Only reuse vectors from an existing index that actually has them AND was
    // built with the SAME model. A previously BM25-only index (hasEmbeddings:false)
    // has no `vector` column, so rebuild it fully as a hybrid index (upgrade path).
    // A model change (e.g. remote 1536-dim → local 384-dim, or one local model →
    // another) means the cached vectors are a different dimension; reusing them
    // would write a mixed-dimension table that crashes ANN search. Require an exact
    // model match — a sidecar-less legacy index (model unknown) is rebuilt in full.
    const existingMeta = incremental ? readMeta(outputDir) : null;
    const canReuseVectors =
      incremental &&
      VectorIndex.exists(outputDir) &&
      existingMeta !== null && existingMeta !== INVALID_META &&
      existingMeta.hasEmbeddings &&
      existingMeta.model === embedSvc.modelName;

    if (canReuseVectors) {
      try {
        const db = await connectIndexDb(dbPath);
        const table = await db.openTable(TABLE_NAME);
        // Full table scan to load existing vectors
        const existing = await table.query().toArray();
        for (const row of existing) {
          const id = row.id as string;
          const text = row.text as string;
          // Convert Arrow typed arrays (Float32Array etc.) to plain number[]
          // so LanceDB can re-infer the schema when writing back
          if (!row.vector) continue;
          const vector = Array.from(row.vector as ArrayLike<number>);
          // Cache the vector keyed by "id::text" so a text change invalidates it
          cachedVectors.set(`${id}::${text}`, vector);
        }
      } catch {
        // Existing index unreadable — fall back to full build
        cachedVectors = new Map();
      }
    }

    // ── Split into cached vs needs-embedding ────────────────────────────────
    const toEmbed: typeof candidates = [];
    const toEmbedIdx: number[] = []; // index into `candidates`
    const cachedIdx: number[] = [];
    const excludedIdx: number[] = [];

    for (let i = 0; i < candidates.length; i++) {
      const r = candidates[i];
      if (embeddingPolicy && !embeddingPolicy.admitted(r.filePath,'embed',true)) {excludedIdx.push(i);continue;}
      const cacheKey = `${r.id}::${r.text}`;
      if (cachedVectors.has(cacheKey)) {
        cachedIdx.push(i);
      } else {
        toEmbed.push(r);
        toEmbedIdx.push(i);
      }
    }

    // ── Embed only changed / new functions ───────────────────────────────────
    let newVectors: number[][] = [];
    if (toEmbed.length > 0) {
      newVectors = await embedSvc.embed(toEmbed.map(r => r.text));
      if (newVectors.length !== toEmbed.length) {
        throw new Error(
          `Embedding count mismatch: expected ${toEmbed.length}, got ${newVectors.length}`
        );
      }
    }

    // ── Assemble final records ───────────────────────────────────────────────
    const fullRecords: FunctionRecord[] = new Array(candidates.length);
    for (const idx of excludedIdx) fullRecords[idx] = {...candidates[idx],vector:null};
    for (let i = 0; i < cachedIdx.length; i++) {
      const idx = cachedIdx[i];
      const r = candidates[idx];
      fullRecords[idx] = { ...r, vector: cachedVectors.get(`${r.id}::${r.text}`)! };
    }
    for (let i = 0; i < toEmbedIdx.length; i++) {
      const idx = toEmbedIdx[i];
      fullRecords[idx] = { ...candidates[idx], vector: newVectors[i] };
    }

    // ── Write table ──────────────────────────────────────────────────────────
    const db = await connectIndexDb(dbPath);
    invalidateRepositoryVocabulary(dbPath, true);
    deleteCorpusSidecar(dbPath);
    const table = await db.createTable(TABLE_NAME, fullRecords as unknown as Record<string, unknown>[], { mode: 'overwrite' });
    await maybeBuildAnnIndex(table, fullRecords.reduce((n, r) => (r.vector ? n + 1 : n), 0));

    const builtAt = new Date().toISOString();
    // As above, metadata is the last-published coherence commit.
    const corpusSummary = persistCorpusSidecarStreaming(
      dbPath,
      (function* () { for (const r of fullRecords) yield { id: r.id, text: r.text }; })(),
    );
    const vocabularyContentStamp = await persistVocabularyForRecords(
      dbPath, fullRecords, vocabularyExpansion, corpusSummary, vocabularyContext, callEdges,
    );
    await writeMeta(outputDir, {
      hasEmbeddings: true,
      dim: fullRecords.find(r => r.vector)?.vector?.length ?? 0,
      // Runtime test doubles and third-party embedders predating `modelName`
      // can omit it despite the current type contract. Persist a valid,
      // conservative identity rather than publishing malformed metadata.
      model: embedSvc.modelName ?? 'unknown',
      builtAt,
      fullBuildAt: builtAt,
      schemaVersion: META_SCHEMA_VERSION,
      tokenizerVersion: TOKENIZER_VERSION,
      ...(embeddingPolicy?.hasRulesFor('embed') ? {embeddingPolicyRevision:embeddingPolicy.revisionFor('embed')} : {}),
      ...(vocabularyContentStamp ? { vocabularyContentStamp } : {}),
    });

    // Invalidate search caches — index was just rebuilt
    _degradedFallback.delete(dbPath);
    invalidateDbPathCaches(dbPath);

    return {
      embedded: toEmbed.length,
      reused: cachedIdx.length,
      total: fullRecords.length,
      hasEmbeddings: true,
      productionFunctions,
      testFunctions,
      signatureOnlySymbols,
    };
  }

  /**
   * Watch-mode incremental update (Spec 13.1). Replace only the rows for the
   * changed files with freshly-built records — a row-level delete+add instead of
   * the full-corpus read+overwrite that build() performs. The cold build() path
   * is untouched, protecting the `analyze --embed` contract (G7).
   *
   *  - Embedded index: reuse existing vectors for rows whose embed-text is
   *    unchanged (queried for the changed files only, not the whole corpus),
   *    embed just the new/changed texts, then delete the changed files' old rows
   *    and add the rebuilt ones. The LanceDB table handle in _tableCache stays
   *    valid across row ops, so search() does not pay a reconnect.
   *  - BM25-only index: delete+add the changed files' documents and patch the
   *    cached BM25 corpus in place rather than dropping the whole corpus cache.
   */
  static async updateFiles(
    outputDir: string,
    nodes: FunctionNode[],
    changedFilePaths: Set<string>,
    signatures: FileSignatureMap[],
    hubIds: Set<string>,
    entryPointIds: Set<string>,
    embedSvc: Embedder | null | undefined,
    fileContents?: Map<string, string>,
    /**
     * Incremental updates keep the historical WAIT behavior: the watcher's critical
     * section is short, and a caller that loses the race should converge, not fail.
     */
    lock: VectorIndexLockOptions = { contention: 'wait' },
    embeddingPolicy?: FilePolicyResolver,
  ): Promise<{ embedded: number; reused: number; total: number; hasEmbeddings: boolean; deferred?: 'model-changed' | 'tokenizer-changed' | 'policy-changed' }> {
    return withVectorIndexMutation(outputDir, () => VectorIndex.updateFilesUnlocked(
      outputDir, nodes, changedFilePaths, signatures, hubIds, entryPointIds, embedSvc, fileContents, embeddingPolicy,
    ), lock);
  }

  private static async updateFilesUnlocked(
    outputDir: string,
    nodes: FunctionNode[],
    changedFilePaths: Set<string>,
    signatures: FileSignatureMap[],
    hubIds: Set<string>,
    entryPointIds: Set<string>,
    embedSvc: Embedder | null | undefined,
    fileContents?: Map<string, string>,
    embeddingPolicy?: FilePolicyResolver,
  ): Promise<{ embedded: number; reused: number; total: number; hasEmbeddings: boolean; deferred?: 'model-changed' | 'tokenizer-changed' | 'policy-changed' }> {
    if (!VectorIndex.exists(outputDir)) {
      return { embedded: 0, reused: 0, total: 0, hasEmbeddings: false };
    }
    const dbPath = dbPathFor(outputDir);
    const existingMeta = readMeta(outputDir);
    const indexHasEmbeddings = metaHasEmbeddings(existingMeta);
    if (existingMeta && existingMeta !== INVALID_META && existingMeta.embeddingPolicyRevision !== (embeddingPolicy?.hasRulesFor('embed') ? embeddingPolicy.revisionFor('embed') : undefined)) return {embedded:0,reused:0,total:0,hasEmbeddings:indexHasEmbeddings,deferred:'policy-changed'};
    if (changedFilePaths.size === 0) {
      return { embedded: 0, reused: 0, total: 0, hasEmbeddings: indexHasEmbeddings };
    }

    // A changed tokenizer means the on-disk corpus was tokenized under different
    // rules; incrementally patching it in place would mix token sets. Refuse the
    // incremental update (applies to BM25-only indexes too, unlike model-changed)
    // and leave the index consistent until a full `analyze --force` rebuilds and
    // re-stamps it. A legacy meta without the stamp is treated as v1. `deferred`
    // lets the caller surface this honestly rather than logging a no-op.
    if (existingMeta !== null && existingMeta !== INVALID_META
        && (existingMeta.tokenizerVersion ?? 1) !== TOKENIZER_VERSION) {
      return { embedded: 0, reused: 0, total: 0, hasEmbeddings: indexHasEmbeddings, deferred: 'tokenizer-changed' };
    }

    // A changed embedding model means the on-disk vectors are a different dimension;
    // a row-level add would create a mixed-dimension table. Refuse the incremental
    // vector update (signatures still refresh on their own lane) and leave the index
    // dimension-consistent until a full `analyze --force` rebuilds it under the new
    // model. Watch-mode freshness is best-effort; correctness wins over staleness.
    // `deferred` lets the caller surface this honestly rather than logging a no-op.
    if (embedSvc && existingMeta !== null && existingMeta !== INVALID_META && existingMeta.hasEmbeddings &&
        existingMeta.model !== embedSvc.modelName) {
      return { embedded: 0, reused: 0, total: 0, hasEmbeddings: true, deferred: 'model-changed' };
    }

    // ── Build candidate records for the changed files' functions ──────────────
    const repoNodes = nodes.filter(isRepoFunction);
    const sigIndex = buildSignatureIndex(signatures);
    const nodeIds = new Set(repoNodes.map((n) => n.id));
    const candidates: Omit<FunctionRecord, 'vector'>[] = repoNodes.map((node) => {
      const cgDoc = node.docstring ?? '';
      const cgSig = node.signature ?? '';
      const { signature: regexSig, docstring: regexDoc } = findSignatureEntry(node, sigIndex);
      const signature = cgSig || regexSig;
      const docstring = cgDoc || regexDoc;
      return {
        id: node.id,
        name: node.name,
        filePath: node.filePath,
        className: node.className ?? '',
        language: node.language,
        signature,
        docstring,
        fanIn: node.fanIn,
        fanOut: node.fanOut,
        isHub: hubIds.has(node.id),
        isEntryPoint: entryPointIds.has(node.id),
        text: buildText(node, signature, docstring, fileContents),
      };
    });
    // Synthetic entries (constants / type aliases with no call-graph node) for
    // the changed files only.
    // Indexed once, exactly as the full-build path above does. This is the same defect that path
    // had: node ids are `path::Class.method` while the probe builds `path::name`, so the
    // `nodeIds` short-circuit misses EVERY class method — measured, 1,193 of 1,200 entries — and
    // each miss fell through to a linear scan of every node in the repository. Here that cost is
    // paid per incremental update, i.e. on every save the watcher sees: ~5s of added latency on a
    // 250,000-node repository. The full-build path was fixed and this one was missed.
    const nodeFileNames = new Set<string>();
    for (const n of repoNodes) nodeFileNames.add(`${n.filePath}\u0000${n.name}`);

    for (const fsm of signatures) {
      if (!changedFilePaths.has(fsm.path)) continue;
      for (const entry of fsm.entries) {
        const syntheticId = `${fsm.path}::${entry.name}`;
        if (nodeIds.has(syntheticId)) continue;
        if (nodeFileNames.has(`${fsm.path}\u0000${entry.name}`)) continue;
        const sig = entry.signature ?? '';
        const doc = entry.docstring ?? '';
        candidates.push({
          id: syntheticId,
          name: entry.name,
          filePath: fsm.path,
          className: '',
          language: fsm.language,
          signature: sig,
          docstring: doc,
          fanIn: 0,
          fanOut: 0,
          isHub: false,
          isEntryPoint: false,
          text: `[${fsm.language}] ${fsm.path} ${entry.name}\n${sig}${doc ? '\n' + doc : ''}`,
        });
      }
    }

    quietNativeLoggingOnce();

    const db = await connectIndexDb(dbPath);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const table: any = await db.openTable(TABLE_NAME);
    const predicate = filePathInPredicate(changedFilePaths);
    const previousRows = predicate
      ? await table.query().where(predicate).toArray() as Record<string, unknown>[]
      : [];
    // Fail closed before exposing any changed rows. A crash at any later point
    // can only leave plain keyword retrieval, never a stale vocabulary whose old
    // stamp still agrees with old metadata.
    invalidateRepositoryVocabulary(dbPath, true);
    const markDegraded = async (): Promise<void> => {
      const marker: NonNullable<VectorIndexMeta['degraded']> = {
        reason: 'incremental-update-restore-failed',
        recordedAt: new Date().toISOString(),
      };
      const validExistingMeta = existingMeta === INVALID_META ? null : existingMeta;
      const fullBuildAt = validExistingMeta?.fullBuildAt ?? validExistingMeta?.builtAt ?? null;
      _degradedFallback.set(dbPath, { fullBuildAt, marker });
      const baseMeta: VectorIndexMeta = validExistingMeta ?? {
        hasEmbeddings: indexHasEmbeddings,
        dim: 0,
        model: null,
        builtAt: new Date().toISOString(),
        schemaVersion: META_SCHEMA_VERSION,
        tokenizerVersion: TOKENIZER_VERSION,
      };
      try {
        await writeMeta(outputDir, {
          ...baseMeta,
          degraded: marker,
        });
      } finally {
        invalidateDbPathCaches(dbPath);
      }
    };
    const publishMutation = async (): Promise<void> => {
      const fallback = _degradedFallback.get(dbPath);
      const publishedAt = new Date().toISOString();
      const validExistingMeta = existingMeta === INVALID_META ? null : existingMeta;
      const retainedMeta: VectorIndexMeta = { ...(validExistingMeta ?? {
          hasEmbeddings: indexHasEmbeddings,
          dim: 0,
          model: null,
          builtAt: publishedAt,
          schemaVersion: META_SCHEMA_VERSION,
          tokenizerVersion: TOKENIZER_VERSION,
        }) };
      delete retainedMeta.vocabularyContentStamp;
      const updatedMeta: VectorIndexMeta = {
        ...retainedMeta,
        builtAt: publishedAt,
        fullBuildAt: validExistingMeta?.fullBuildAt ?? validExistingMeta?.builtAt ?? publishedAt,
        ...(validExistingMeta?.degraded || fallback
          ? { degraded: validExistingMeta?.degraded ?? fallback?.marker }
          : {}),
      };
      await writeMeta(outputDir, updatedMeta);
      _metaCache.set(dbPath, { value: updatedMeta, stamp: metaStamp(outputDir) });
      if (updatedMeta.degraded) {
        _degradedFallback.set(dbPath, {
          fullBuildAt: updatedMeta.fullBuildAt ?? updatedMeta.builtAt,
          marker: updatedMeta.degraded,
        });
      }
    };
    const publishMutationOrRestore = async (): Promise<void> => {
      try {
        await publishMutation();
      } catch (publishError) {
        try {
          if (predicate) {
            await table.delete(predicate);
            if (previousRows.length > 0) await table.add(previousRows);
          }
        } catch (restoreError) {
          let markerError: unknown;
          try {
            await markDegraded();
          } catch (error) {
            markerError = error;
          }
          const errors = [publishError, restoreError];
          if (markerError !== undefined) errors.push(markerError);
          throw new AggregateError(
            errors,
            markerError === undefined
              ? 'Vector index metadata publication and rollback both failed'
              : 'Vector index metadata publication, rollback, and degraded marker persistence failed',
            { cause: restoreError },
          );
        } finally {
          invalidateDbPathCaches(dbPath);
        }
        throw publishError;
      }
    };

    // ── BM25-only index ───────────────────────────────────────────────────────
    if (!embedSvc || !indexHasEmbeddings) {
      await replaceRowsWithRestore(
        table,
        predicate,
        candidates as unknown as Record<string, unknown>[],
        previousRows,
        markDegraded,
      );
      await publishMutationOrRestore();
      patchBm25Cache(dbPath, changedFilePaths, candidates as unknown as Record<string, unknown>[]);
      // Reclaim the versions this delete+add left behind (see index-compaction).
      await noteUpdateAndMaybeCompact(
        dbPath,
        table as unknown as Parameters<typeof noteUpdateAndMaybeCompact>[1],
        previousRows.length,
      );
      return { embedded: 0, reused: 0, total: candidates.length, hasEmbeddings: false };
    }

    // ── Embedded index: reuse unchanged vectors for the changed files only ────
    const cachedVectors = new Map<string, number[]>(); // "id::text" → vector
    if (predicate) {
      for (const row of previousRows) {
        const id = row.id as string;
        const text = row.text as string;
        if (row.vector) cachedVectors.set(`${id}::${text}`, Array.from(row.vector as ArrayLike<number>));
      }
    }

    const toEmbed: typeof candidates = [];
    const toEmbedIdx: number[] = [];
    const cachedIdx: number[] = [];
    const excludedIdx: number[] = [];
    for (let i = 0; i < candidates.length; i++) {
      if (embeddingPolicy && !embeddingPolicy.admitted(candidates[i].filePath,'embed',true)) {excludedIdx.push(i);continue;}
      const key = `${candidates[i].id}::${candidates[i].text}`;
      if (cachedVectors.has(key)) cachedIdx.push(i);
      else { toEmbed.push(candidates[i]); toEmbedIdx.push(i); }
    }

    let newVectors: number[][] = [];
    if (toEmbed.length > 0) {
      newVectors = await embedSvc.embed(toEmbed.map((r) => r.text));
      if (newVectors.length !== toEmbed.length) {
        throw new Error(`Embedding count mismatch: expected ${toEmbed.length}, got ${newVectors.length}`);
      }
    }

    const fullRecords: FunctionRecord[] = new Array(candidates.length);
    for (const idx of excludedIdx) fullRecords[idx] = {...candidates[idx],vector:null};
    for (const idx of cachedIdx) {
      const r = candidates[idx];
      fullRecords[idx] = { ...r, vector: cachedVectors.get(`${r.id}::${r.text}`)! };
    }
    for (let i = 0; i < toEmbedIdx.length; i++) {
      fullRecords[toEmbedIdx[i]] = { ...candidates[toEmbedIdx[i]], vector: newVectors[i] };
    }

    await replaceRowsWithRestore(
      table,
      predicate,
      fullRecords as unknown as Record<string, unknown>[],
      previousRows,
      markDegraded,
    );
    await publishMutationOrRestore();
    // Reclaim the versions this delete+add left behind (see index-compaction).
    await noteUpdateAndMaybeCompact(
      dbPath,
      table as unknown as Parameters<typeof noteUpdateAndMaybeCompact>[1],
      previousRows.length,
    );

    // Keep the table handle (_tableCache) — row ops don't invalidate it. Patch
    // the BM25 corpus cache in place for the changed files.
    patchBm25Cache(dbPath, changedFilePaths, fullRecords as unknown as Record<string, unknown>[]);

    return { embedded: toEmbed.length, reused: cachedIdx.length, total: fullRecords.length, hasEmbeddings: true };
  }

  /**
   * Hybrid search over the index: dense (ANN) + sparse (BM25) merged via RRF.
   *
   * Dense recall fetches top `limit*5` candidates from the vector index.
   * Sparse recall scores the full corpus with BM25 (cached per session).
   * Reciprocal Rank Fusion (RRF) combines both rankings into a single list.
   *
   * Set `hybrid: false` to use dense-only search (original behaviour).
   * Returns up to `limit` results sorted by relevance (highest first).
   */
  static async search(
    outputDir: string,
    query: string,
    embedSvc: Embedder | null | undefined,
    opts: {
      limit?: number;
      language?: string;
      minFanIn?: number;
      /** Enable hybrid dense+sparse retrieval via RRF (default: true when embedSvc available) */
      hybrid?: boolean;
      /** Internal diagnostic: return the ordinary bounded candidate window before result cutoff. */
      traceCandidates?: boolean;
      /** Disable repository-vocabulary query expansion without rebuilding. */
      vocabularyExpansion?: boolean;
      /** Reports the retrieval mode that actually produced this result set. */
      onRetrievalMode?: (mode: 'keyword' | 'keyword+vocabulary' | 'semantic') => void;
    } = {}
  ): Promise<SearchResult[]> {
    const {
      limit = 10,
      language,
      minFanIn,
      hybrid = true,
      traceCandidates = false,
      vocabularyExpansion = true,
      onRetrievalMode,
    } = opts;

    if (!VectorIndex.exists(outputDir)) {
      throw new Error('Vector index not found. Run "openlore analyze --embed" first.');
    }

    const dbPath = dbPathFor(outputDir);
    // readMeta owns the cross-process coherence check and invalidates the table
    // and corpus handles before either can be reused.
    const meta = readMeta(outputDir);
    let tableEntry = _tableCache.get(dbPath);
    if (!tableEntry) {
      _cacheStats.tableMisses++;
      quietNativeLoggingOnce();
      const db = await connectIndexDb(dbPath);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const table: any = await db.openTable(TABLE_NAME);
      tableEntry = { table };
      _tableCache.set(dbPath, tableEntry);
    } else {
      _cacheStats.tableHits++;
    }
    const table = tableEntry.table;

    // ── BM25-only path ─────────────────────────────────────────────────────────
    // Force BM25 when no embedder is available OR when the index was built
    // without embeddings (no `vector` column). The sidecar is the source of
    // truth: a missing sidecar (legacy index) is treated as embeddings-present.
    const indexHasEmbeddings = metaHasEmbeddings(meta);
    if (!embedSvc || !indexHasEmbeddings) {
      return VectorIndex._bm25Only(table, dbPath, outputDir, query, limit, language, minFanIn, traceCandidates, vocabularyExpansion, onRetrievalMode);
    }

    // ── Dense recall ──────────────────────────────────────────────────────────
    let queryVector: number[];
    try {
      [queryVector] = await embedSvc.embed([query]);
    } catch {
      // Embedding server unreachable — fall back to BM25
      return VectorIndex._bm25Only(table, dbPath, outputDir, query, limit, language, minFanIn, traceCandidates, vocabularyExpansion, onRetrievalMode);
    }
    if (!queryVector) throw new Error('Failed to embed query');

    // Dimension safety-net: if the query embedder's dimension disagrees with the
    // index's recorded dimension (e.g. the embedding model was switched without a
    // full rebuild), ANN search would throw deep inside LanceDB. Degrade to BM25
    // rather than crashing the tool — the index is stale, not broken.
    if (meta !== null && meta !== INVALID_META && meta.dim > 0 && queryVector.length !== meta.dim) {
      return VectorIndex._bm25Only(table, dbPath, outputDir, query, limit, language, minFanIn, traceCandidates, vocabularyExpansion, onRetrievalMode);
    }
    onRetrievalMode?.('semantic');

    const denseFetch = hybrid ? Math.min(limit * 5, 500) : Math.min(limit * 10, 1000);
    // `ef` and `refineFactor` only affect an ANN-indexed table (see ANN_MIN_ROWS); a flat scan
    // ignores them. The exact re-rank keeps the indexed top-k equal to the flat top-k in practice.
    // HNSW fetches `limit × refineFactor` candidates before the re-rank and rejects an `ef` below
    // that, so `ef` must cover it.
    let denseQuery = table.query().nearestTo(queryVector).distanceType('cosine')
      .ef(Math.max(ANN_EF_MIN, denseFetch * ANN_REFINE_FACTOR))
      .refineFactor(ANN_REFINE_FACTOR);
    const densePredicate = functionSearchPredicate(language, minFanIn);
    // LanceDB applies where() before ANN by default. This prevents a post-fetch
    // filter from starving otherwise-valid results (change: refine-search-serving-quality).
    if (densePredicate) denseQuery = denseQuery.where(densePredicate);
    const denseRows = await denseQuery.limit(denseFetch).toArray() as Record<string, unknown>[];

    const passesFilters = (row: Record<string, unknown>): boolean =>
      rowPassesSearchFilters(row, language, minFanIn);

    // ── Dense-only path ───────────────────────────────────────────────────────
    if (!hybrid) {
      return denseRows
        .filter(passesFilters)
        .slice(0, traceCandidates ? undefined : limit)
        .map(row => ({
          record: rowToRecord(row),
          score: row._distance as number,
          scoreKind: 'cosine_distance' as const,
          matchEvidence: vectorMatchEvidence(3),
        }));
    }

    // ── Sparse recall (BM25 over full corpus) ─────────────────────────────────
    let cachedEntry = _bm25Cache.get(dbPath);
    let allRows: Record<string, unknown>[];

    if (!cachedEntry) {
      _cacheStats.bm25Misses++;
      allRows = withoutEmbeddingColumn(
        (await table.query().toArray() as Record<string, unknown>[]).filter(isRepoFunctionRow),
      );
      const corpus = loadOrBuildBm25Corpus(dbPath, allRows);
      cachedEntry = { corpus, rowCount: allRows.length, rows: allRows };
      _bm25Cache.set(dbPath, cachedEntry);
    } else {
      _cacheStats.bm25Hits++;
      // Use cached rows — invalidated by build() when index is rebuilt
      allRows = cachedEntry.rows;
    }

    const { corpus } = cachedEntry;
    const queryTokens = tokenize(query);
    const expandedQuery = expandVocabularyQuery(outputDir, queryTokens, vocabularyExpansion);

    // Build id→row map from allRows for sparse candidates
    const rowById = new Map(allRows.map(r => [r.id as string, r]));

    // Score only the docs a query term can reach (see bm25CandidateDocs) — not the
    // whole corpus. The zero-score filter is kept: it is now a no-op the candidate set
    // already guarantees, and it pins that equivalence if scoring ever changes.
    // The search filter runs BEFORE the rank cut, as the dense leg's where() does: a
    // post-cut filter lets non-matching rows fill the window and drops a matching row
    // that ranks below it (see filteredBm25CandidateDocs).
    const sparseScored = filteredBm25CandidateDocs(corpus, rowById, queryTokens, expandedQuery.expansionTokens, language, minFanIn)
      .map((i) => ({
        idx: i,
        score: bm25Score(corpus, queryTokens, i),
        expansionScore: bm25Score(corpus, expandedQuery.expansionTokens, i),
        id: corpus.docs[i].id,
      }))
      .filter(({ score, expansionScore }) => score > 0 || expansionScore > 0)
      .sort(compareVocabularyRank)
      .slice(0, limit * 5);

    // ── RRF merge ────────────────────────────────────────────────────────────
    // Candidate union: every dense hit plus every sparse hit with a non-zero BM25
    // signal. Final scores are recomputed below from both rank maps, so the union
    // only needs each candidate's row (dense row wins on collision, dense-first
    // insertion order preserved) — no per-entry score accumulation.
    const candidates = new Map<string, Record<string, unknown>>();

    for (const row of denseRows) {
      const id = row.id as string;
      if (!candidates.has(id)) candidates.set(id, row);
    }

    for (const { idx } of sparseScored) {
      const id = corpus.docs[idx].id;
      const row = rowById.get(id);
      if (!row) continue;
      if (!candidates.has(id)) candidates.set(id, row);
    }

    // Compute RRF scores with both ranks available (sparse rank = Infinity when a
    // candidate never appeared in the sparse list, and vice versa).
    const denseRankById = new Map(denseRows.map((r, i) => [r.id as string, i]));
    const sparseRankById = new Map(sparseScored.map(({ idx }, i) => [corpus.docs[idx].id, i]));
    const sparseScoreById = new Map(sparseScored.map((candidate) => [candidate.id, candidate]));
    const sparseEvidenceById = new Map(
      sparseScored
        .map(({ idx }) => {
          const id = corpus.docs[idx].id;
          const row = rowById.get(id);
          const scoredTokens = sparseScoreById.get(id)?.score
            ? queryTokens
            : expandedQuery.expansionTokens;
          return [id, row
            ? bm25MatchEvidence(corpus, scoredTokens, idx, searchableFieldsForFunctionRow(row), 2)
            : vectorMatchEvidence(2)] as const;
        }),
    );

    const merged = [...candidates.values()].map((row) => {
      const id = row.id as string;
      const dr = denseRankById.get(id) ?? Infinity;
      const sr = sparseRankById.get(id) ?? Infinity;
      return {
        row,
        score: rrfScore(dr, sr),
        originalMatch: (sparseScoreById.get(id)?.score ?? 0) > 0,
        matchEvidence: sparseEvidenceById.get(id) ?? vectorMatchEvidence(2),
        expansionTerms: scoredExpansionTerms(
          expandedQuery.expansionTokens,
          corpus.docs[sparseScoreById.get(id)?.idx ?? -1]?.tfMap ?? new Map(),
        ),
      };
    });

    return merged
      .sort((a, b) => expandedQuery.expansionTokens.length > 0
        ? Number(b.originalMatch) - Number(a.originalMatch) || b.score - a.score
        : b.score - a.score,
      )
      .filter(({ row }) => passesFilters(row))
      .slice(0, traceCandidates ? undefined : limit)
      .map(({ row, score, matchEvidence, expansionTerms }) => ({
        record: rowToRecord(row), score, scoreKind: 'rrf' as const, matchEvidence,
        ...(expansionTerms.length > 0 ? { expansionTerms } : {}),
      }));
  }

  /**
   * BM25-only search: used when no embedding service is available.
   * Scores the full corpus with BM25 and returns the top `limit` results.
   */
  private static async _bm25Only(
    table: { query(): { toArray(): Promise<Record<string, unknown>[]> } },
    dbPath: string,
    outputDir: string,
    query: string,
    limit: number,
    language?: string,
    minFanIn?: number,
    traceCandidates = false,
    vocabularyExpansion = true,
    onRetrievalMode?: (mode: 'keyword' | 'keyword+vocabulary' | 'semantic') => void,
  ): Promise<SearchResult[]> {
    let cachedEntry = _bm25Cache.get(dbPath);
    let allRows: Record<string, unknown>[];

    if (!cachedEntry) {
      _cacheStats.bm25Misses++;
      allRows = withoutEmbeddingColumn(
        (await table.query().toArray() as Record<string, unknown>[]).filter(isRepoFunctionRow),
      );
      const corpus = loadOrBuildBm25Corpus(dbPath, allRows);
      cachedEntry = { corpus, rowCount: allRows.length, rows: allRows };
      _bm25Cache.set(dbPath, cachedEntry);
    } else {
      _cacheStats.bm25Hits++;
      // Use cached rows — invalidated by build() when index is rebuilt
      allRows = cachedEntry.rows;
    }

    const { corpus } = cachedEntry;
    const queryTokens = tokenize(query);
    const expandedQuery = expandVocabularyQuery(outputDir, queryTokens, vocabularyExpansion);
    onRetrievalMode?.(expandedQuery.vocabularyAvailable ? 'keyword+vocabulary' : 'keyword');
    const rowById = new Map(allRows.map(r => [r.id as string, r]));

    // Candidate-scoped scoring — see the hybrid path above. The search filter runs before
    // scoring, so every row that passes it is ranked; the cut below is the result limit.
    return filteredBm25CandidateDocs(corpus, rowById, queryTokens, expandedQuery.expansionTokens, language, minFanIn)
      .map((i) => ({
        row: rowById.get(corpus.docs[i].id)!,
        idx: i,
        score: bm25Score(corpus, queryTokens, i),
        expansionScore: bm25Score(corpus, expandedQuery.expansionTokens, i),
        id: corpus.docs[i].id,
      }))
      .filter(({ score, expansionScore }) => score > 0 || expansionScore > 0)
      // Sort by score desc; break ties by id asc so ranking is deterministic
      // across runs for a fixed query + corpus.
      .sort(compareVocabularyRank)
      .slice(0, traceCandidates ? undefined : limit)
      .map(({ row, idx, score, expansionScore }) => ({
        record: rowToRecord(row),
        score: score > 0 ? score : expansionScore,
        scoreKind: 'bm25' as const,
        matchEvidence: bm25MatchEvidence(
          corpus,
          score > 0 ? queryTokens : expandedQuery.expansionTokens,
          idx,
          searchableFieldsForFunctionRow(row),
          score > 0 ? 1 : 2,
        ),
        ...(() => {
          const terms = scoredExpansionTerms(expandedQuery.expansionTokens, corpus.docs[idx].tfMap);
          return terms.length > 0 ? { expansionTerms: terms } : {};
        })(),
      }));
  }

  /**
   * Explain an empty keyword result using the corpus already loaded by search().
   * The lookup is bounded and deterministic: at most 12 distinct query tokens,
   * 3 near identifier tokens per miss, and no model or secondary index.
   */
  static async keywordMissDiagnostics(
    outputDir: string,
    query: string,
  ): Promise<KeywordMissDiagnostics> {
    const dbPath = dbPathFor(outputDir);
    // Same cross-process coherence check `search` performs: readMeta invalidates the
    // corpus and table handles when another process rewrote the index, so diagnostics
    // never explain a miss against a corpus that no longer exists on disk.
    readMeta(outputDir);
    let cachedEntry = _bm25Cache.get(dbPath);

    if (!cachedEntry) {
      quietNativeLoggingOnce();
      const db = await connectIndexDb(dbPath);
      const table = await db.openTable(TABLE_NAME);
      const rows = withoutEmbeddingColumn(
        (await table.query().toArray() as Record<string, unknown>[]).filter(isRepoFunctionRow),
      );
      const corpus = loadOrBuildBm25Corpus(dbPath, rows);
      cachedEntry = { corpus, rowCount: rows.length, rows };
      _bm25Cache.set(dbPath, cachedEntry);
    }

    const queryTokens = [...new Set(tokenize(query))].slice(0, 12);
    const missedTokens = queryTokens.filter((token) => !cachedEntry.corpus.df.has(token));
    if (missedTokens.length === 0) return { missedTokens, nearTokens: [] };

    let identifierTokens = _identifierVocabularyCache.get(dbPath);
    if (!identifierTokens) {
      identifierTokens = [...new Set(
        cachedEntry.rows.flatMap((row) => tokenize(String(row.name ?? ''))),
      )].sort();
      _identifierVocabularyCache.set(dbPath, identifierTokens);
    }

    const nearTokens = missedTokens.flatMap((queryToken) => {
      const indexedTokens: string[] = [];
      const compare = (a: string, b: string): number =>
        Math.abs(a.length - queryToken.length) - Math.abs(b.length - queryToken.length)
        || a.localeCompare(b);
      for (const token of identifierTokens) {
        if (!token.includes(queryToken) && !queryToken.includes(token)) continue;
        indexedTokens.push(token);
        indexedTokens.sort(compare);
        if (indexedTokens.length > 3) indexedTokens.pop();
      }
      return indexedTokens.length > 0 ? [{ queryToken, indexedTokens }] : [];
    });

    return { missedTokens, nearTokens };
  }

  /**
   * Returns true if a vector index has been built for this output directory.
   */
  static exists(outputDir: string): boolean {
    let dbPath: string;
    // An index path that escapes the analysis directory is not a usable index.
    try { dbPath = dbPathFor(outputDir); } catch { return false; }
    if (!existsSync(dbPath)) return false;
    return readMeta(outputDir) !== INVALID_META;
  }
}
