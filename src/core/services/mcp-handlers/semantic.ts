/**
 * MCP tool handlers for semantic search and feature insertion:
 * search_code, suggest_insertion_points, search_specs.
 */

import { callerLabel, isModuleCaller } from '../../analyzer/call-graph-types.js';
import { join } from 'node:path';
import { NO_SPEC_SOURCE, SPEC_SOURCES_LOOKED_FOR, noSpecSourceText } from '../../spec-sources/state.js';
import { anchorOnlyFields, anchorOnlyState } from '../../spec-sources/anchor-state.js';
import { adrNotAssessed, loadAdrFolders, matchAdrRecords } from './adr-items.js';
import { loadIntentSources, matchSpecItems, specSourcesState } from './spec-items.js';
import {
  INSERTION_SEMANTIC_WEIGHT,
  INSERTION_STRUCTURAL_WEIGHT,
  INSERTION_ROLE_BONUS_ENTRY_POINT,
  INSERTION_ROLE_BONUS_ORCHESTRATOR,
  INSERTION_ROLE_BONUS_HUB,
  INSERTION_ROLE_BONUS_INTERNAL,
  INSERTION_ROLE_BONUS_UTILITY,
  INSERTION_ORCHESTRATOR_FAN_OUT_THRESHOLD,
  OPENLORE_DIR,
  OPENLORE_ANALYSIS_SUBDIR,
  OPENSPEC_SPECS_SUBDIR,
} from '../../../constants.js';
import { fileExists } from '../../../utils/command-helpers.js';
import { validateDirectory, safeJoin, loadMappingIndex, specsForFile, functionsForDomain, queryTooLongError, notReadyResult, readCachedContext, getCachedNodeStartLine, refuseUnattestedIndex } from './utils.js';
import { loadParseHealth, parseHealthBoundary, readabilityShortfall } from './parse-health-boundary.js';
import { expandHandle, applyTokenBudget, collapseExactDuplicates, omissionNote } from './progressive.js';
import { readOpenLoreConfig } from '../config-manager.js';
import { configuredSpecRoot, indexedSpecProvenanceAt, specRootRelOrNull } from './spec-paths.js';
import {
  readAnalysisContentProvenance,
  reviewedFileContentProvenance,
  type AnalysisContentProvenance,
} from '../served-content.js';
import { computeIndexStaleness, withIndexStaleness } from './index-staleness.js';
import { notFoundMessage } from '../../analyzer/skipped-source.js';
import { dirtySourcePaths, overlayResults } from './overlay-results.js';
import {
  coverageDisclosure,
  coverageVerdict,
  resolveCoverage,
  requireMatchEvidence,
  type QuestionKind,
  type CoverageVerdict,
  type ReadabilityShortfall,
} from '../../analyzer/retrieval-evidence.js';

// ============================================================================
// INSERTION POINT HELPERS
// ============================================================================

export type InsertionRole = 'entry_point' | 'orchestrator' | 'hub' | 'utility' | 'internal';
export type InsertionStrategy =
  | 'extend_entry_point'
  | 'add_orchestration_step'
  | 'cross_cutting_hook'
  | 'extract_shared_logic'
  | 'call_alongside';

export interface InsertionCandidate {
  rank: number;
  score: number;
  semanticScore: number;
  name: string;
  filePath: string;
  className?: string;
  language: string;
  signature?: string;
  docstring?: string;
  role: InsertionRole;
  insertionStrategy: InsertionStrategy;
  reason: string;
  fanIn: number;
  fanOut: number;
  isHub: boolean;
  isEntryPoint: boolean;
}

export function classifyRole(
  fanIn: number,
  fanOut: number,
  isHub: boolean,
  isEntryPoint: boolean
): InsertionRole {
  if (isEntryPoint) return 'entry_point';
  if (isHub) return 'hub';
  if (fanOut >= INSERTION_ORCHESTRATOR_FAN_OUT_THRESHOLD) return 'orchestrator';
  if (fanIn <= 1) return 'utility';
  return 'internal';
}

export function deriveStrategy(role: InsertionRole): InsertionStrategy {
  switch (role) {
    case 'entry_point':
      return 'extend_entry_point';
    case 'orchestrator':
      return 'add_orchestration_step';
    case 'hub':
      return 'cross_cutting_hook';
    case 'utility':
      return 'extract_shared_logic';
    default:
      return 'call_alongside';
  }
}

export function buildReason(
  name: string,
  role: InsertionRole,
  strategy: InsertionStrategy,
  fanIn: number,
  fanOut: number
): string {
  switch (strategy) {
    case 'extend_entry_point':
      return `${name} is an entry point (no internal callers). Add your feature here or create a sibling entry point that delegates to it.`;
    case 'add_orchestration_step':
      return `${name} orchestrates ${fanOut} downstream calls. Insert your feature as a new step in this pipeline.`;
    case 'cross_cutting_hook':
      return `${name} is called by ${fanIn} functions -- adding logic here affects the entire callsite surface.`;
    case 'extract_shared_logic':
      return `${name} is a low-traffic utility. Shared logic for your feature can live here or be extracted alongside it.`;
    default:
      return `${name} is semantically close to your feature and operates in the same domain. Extend or call alongside it.`;
  }
}

/**
 * Composite score = semanticRelevance * INSERTION_SEMANTIC_WEIGHT + structuralBonus * INSERTION_STRUCTURAL_WEIGHT.
 *
 * `semanticRelevance` must be in the 0-1 range (higher = more relevant).
 * Callers using VectorIndex.search (hybrid/RRF or BM25) should normalise scores
 * into [0, 1] before calling this function.
 */
export function compositeScore(semanticRelevance: number, role: InsertionRole): number {
  const semantic = Math.max(0, Math.min(1, semanticRelevance));
  const structuralBonus: Record<InsertionRole, number> = {
    entry_point: INSERTION_ROLE_BONUS_ENTRY_POINT,
    orchestrator: INSERTION_ROLE_BONUS_ORCHESTRATOR,
    hub: INSERTION_ROLE_BONUS_HUB,
    internal: INSERTION_ROLE_BONUS_INTERNAL,
    utility: INSERTION_ROLE_BONUS_UTILITY,
  };
  return semantic * INSERTION_SEMANTIC_WEIGHT + structuralBonus[role] * INSERTION_STRUCTURAL_WEIGHT;
}

// ============================================================================
// HANDLERS
// ============================================================================

/**
 * MCP retrieval strategy: semantic search → graph neighborhood enrichment.
 *
 * Returns the top-k semantic results, each enriched with:
 * - callers / callees from the call graph (graph-first context)
 * - linkedSpecs from mapping.json (bidirectional code↔spec linking)
 */
/**
 * Query the literal-text line index and shape the response. Returns the result
 * object, or — in `text_fallback` mode only — `null` when the index is absent or
 * yields no matches, so the caller can fall through to its normal empty
 * response. In forced `text` mode it always returns an object.
 */
interface TextSearchPayload {
  query: string;
  searchMode: 'text' | 'text_fallback';
  retrievalMode: 'keyword' | 'keyword+vocabulary';
  coverage: ReturnType<typeof coverageDisclosure> | { verdict: 'covered'; questionKind: QuestionKind };
  count: number;
  composition?: SearchComposition;
  results: Array<{
    filePath: string;
    line: number;
    text: string;
    score: number;
    scoreKind: 'bm25';
    kind: 'text';
    matchEvidence: import('../../analyzer/retrieval-evidence.js').MatchEvidence;
    expansionTerms?: string[];
    provenance: AnalysisContentProvenance;
  }>;
  note?: string;
}

async function searchTextLines(
  outputDir: string,
  query: string,
  limit: number,
  searchMode: 'text' | 'text_fallback',
  provenance: AnalysisContentProvenance,
  vocabularyExpansion = true,
  questionKind: QuestionKind = 'where-is',
): Promise<TextSearchPayload | null> {
  const servedLimit = clampSearchLimit(limit);
  const { TextLineIndex } = await import('../../analyzer/text-line-index.js');
  const { servedRetrievalMode } = await import('../../analyzer/embedder.js');
  const retrievalMode = servedRetrievalMode(null, outputDir, 'code', vocabularyExpansion) as 'keyword' | 'keyword+vocabulary';
  if (!TextLineIndex.exists(outputDir)) {
    return searchMode === 'text'
      ? { query, searchMode, retrievalMode, coverage: coverageDisclosure('uncovered', questionKind), count: 0, results: [], note: 'No text line index found. Run "openlore analyze".' }
      : null;
  }
  const hits = await TextLineIndex.searchText(outputDir, query, {
    limit: servedLimit,
    vocabularyExpansion,
  });
  if (hits.length === 0 && searchMode === 'text_fallback') return null;
  // A literal-text answer is a retrieval conclusion like any other: it states what its evidence is
  // worth (spec `mcp-quality` NoFalseCoverage). It used to omit the verdict entirely.
  const verdict = coverageVerdict(hits.map(h => h.matchEvidence));
  return {
    query,
    searchMode,
    retrievalMode,
    coverage: verdict === 'covered' ? { verdict, questionKind } : coverageDisclosure(verdict, questionKind),
    ...(searchMode === 'text_fallback'
      // Not "from markup/text files": a source line the symbol index has not caught up with (a
      // file the watcher is still re-indexing) is served from here too.
      ? { note: 'No indexed code symbol matched; these are literal-text line matches, which can include source lines the symbol index has not seen yet.' }
      : {}),
    count: hits.length,
    composition: searchComposition(limit, servedLimit, hits.length, hits.length),
    results: hits.map((h) => ({
      filePath: h.filePath,
      line: h.lineNumber,
      text: h.text,
      score: h.score,
      scoreKind: 'bm25' as const,
      kind: 'text' as const,
      matchEvidence: h.matchEvidence,
      ...(h.expansionTerms?.length ? { expansionTerms: h.expansionTerms } : {}),
      provenance,
    })),
  };
}


// ─── Bounded-result disclosure (change: fix-retrieval-coverage-over-unread-content) ──────────

/** Hard ceiling on one `search_code` page. A caller asking for more is TOLD, not silently cut. */
export const SEARCH_LIMIT_MAX = 100;

export function clampSearchLimit(limit: number): number {
  return Math.max(1, Math.min(Number.isFinite(limit) ? Math.trunc(limit) : 1, SEARCH_LIMIT_MAX));
}

/**
 * What this page of results is, and is not.
 *
 * Every other bounded surface in this build discloses its bound — `report_coverage_gaps` carries
 * `composition.returned` vs `composition.total`, `briefing_since` carries a truncation receipt —
 * and `search_code` carried neither: `count` was the RETURNED count, `--limit 200` was silently
 * clamped to 100, and nothing said how many matches were dropped.
 *
 * `total` is omitted, never guessed. The index was asked for `servedLimit` rows, so when it
 * returned fewer the corpus is exhausted and `matched` IS the total; when it returned exactly
 * that many, the total is unknown and `moreMayExist` says so rather than a fabricated number.
 */
export interface SearchComposition {
  /** Rows in `results`. */
  returned: number;
  /** Rows the index returned before the token budget trimmed them. */
  matched: number;
  /** Rows dropped by the token budget. */
  omitted: number;
  /** The caller's `limit`, as asked. */
  requestedLimit: number;
  /** The limit actually served. */
  servedLimit: number;
  /** Present only when the request was clamped — the receipt for the clamp. */
  limitClamped?: string;
  /** The served limit was reached, so matches may exist beyond this page. */
  moreMayExist?: boolean;
}

export function searchComposition(
  requestedLimit: number,
  servedLimit: number,
  matched: number,
  returned: number,
): SearchComposition {
  const clamped = Number.isFinite(requestedLimit) && Math.trunc(requestedLimit) !== servedLimit;
  return {
    returned,
    matched,
    omitted: Math.max(0, matched - returned),
    requestedLimit,
    servedLimit,
    ...(clamped
      ? {
        limitClamped:
            `limit ${requestedLimit} was clamped to ${servedLimit} (the per-call maximum is `
            + `${SEARCH_LIMIT_MAX}); narrow the query or page by filtering instead.`,
      }
      : {}),
    moreMayExist: matched >= servedLimit,
  };
}


/**
 * Attach the coverage verdict and the parse-health boundary to a literal-text answer.
 *
 * The text lane returned no `coverage` field at all, so a text search over a repository whose
 * source files never parsed read as a plain answer. It gets the same verdict rule as the symbol
 * lane: a hit list is `covered`, nothing is `uncovered`, and either becomes `partial` the moment
 * material in scope went unread (change: fix-retrieval-coverage-over-unread-content).
 */
function withReadability<T extends object>(
  payload: T,
  health: Awaited<ReturnType<typeof loadParseHealth>>,
  touchedFiles: string[],
  questionKind: QuestionKind,
  hasHits: boolean,
): T & { coverage: ReturnType<typeof resolveCoverage>; parseHealth?: string } {
  const shortfall: ReadabilityShortfall | undefined =
    readabilityShortfall(health.report, health.artifactUnreadable);
  const note = parseHealthBoundary(health.report, touchedFiles, {
    repoWide: true,
    artifactUnreadable: health.artifactUnreadable,
  });
  // The payload's own evidence verdict, when it carries one: a literal-text answer folds `weak` vs
  // `covered` from its match evidence, and "it has hits" would promote weak evidence to covered.
  const own = (payload as { coverage?: { verdict?: string } }).coverage?.verdict;
  const evidence: CoverageVerdict = own === 'covered' || own === 'weak' || own === 'uncovered'
    ? own
    : hasHits ? 'covered' : 'uncovered';
  return {
    ...payload,
    coverage: resolveCoverage(evidence, questionKind, shortfall),
    ...(note ? { parseHealth: note } : {}),
  };
}

export async function handleSearchCode(
  directory: string,
  query: string,
  limit = 10,
  language?: string,
  minFanIn?: number,
  tokenBudget?: number,
  mode?: 'text',
  /** What the caller is asking. Declared, never inferred from the query's wording. */
  questionKind: QuestionKind = 'where-is',
): Promise<unknown> {
  const tooLong = queryTooLongError(query); if (tooLong) return tooLong;
  const absDir = await validateDirectory(directory);
  const outputDir = join(absDir, OPENLORE_DIR, OPENLORE_ANALYSIS_SUBDIR);
  const analysisProvenance = await readAnalysisContentProvenance(absDir);

  const { VectorIndex } = await import('../../analyzer/vector-index.js');
  const { embedderMode, resolveEmbedder, servedRetrievalMode, isKeywordRetrievalMode } = await import('../../analyzer/embedder.js');
  const cfg = await readOpenLoreConfig(absDir);
  const vocabularyExpansion = cfg?.retrieval?.vocabularyExpansion !== false;

  // Forced literal-text mode: query the separate line index directly, bypassing
  // symbol search. Use when hunting a literal string (UI copy, error text).
  if (mode === 'text') {
    const [result, freshnessCtx, textHealth] = await Promise.all([
      searchTextLines(outputDir, query, limit, 'text', analysisProvenance, vocabularyExpansion, questionKind),
      readCachedContext(absDir),
      loadParseHealth(absDir),
    ]);
    if (!result) return result;
    const files = result.results.map(hit => hit.filePath);
    return withIndexStaleness(absDir, withReadability(result, textHealth, files, 'where-is', result.count > 0), freshnessCtx, files);
  }

  if (!VectorIndex.exists(outputDir)) {
    return {
      ...notReadyResult('No search index found. Run "openlore analyze" first.', 'index-absent'),
      hint: 'Plain "openlore analyze" builds a keyword (BM25) index.',
    };
  }

  // Resolve the active embedder (env → local provider → remote config); null is
  // the first-class keyword default. retrievalMode is the honest, served mode.
  const embedSvc = await resolveEmbedder(cfg, outputDir);
  let retrievalMode = servedRetrievalMode(embedSvc, outputDir, 'code', vocabularyExpansion);

  const requestedLimit = limit;
  limit = clampSearchLimit(limit);
  const [results, mappingIdx, llmCtx, parseHealth] = await Promise.all([
    VectorIndex.search(outputDir, query, embedSvc, {
      limit,
      language,
      minFanIn,
      vocabularyExpansion,
      onRetrievalMode: mode => {
        retrievalMode = mode === 'semantic' ? embedderMode(embedSvc) : mode;
      },
    }),
    loadMappingIndex(absDir),
    readCachedContext(absDir),
    // One artifact read inside the block that was already running — the coverage verdict below
    // needs it (change: fix-retrieval-coverage-over-unread-content).
    loadParseHealth(absDir),
  ]);
  // An index that exists and cannot be vouched for is refused with the SAME conclusion
  // `get_subgraph`, `blast_radius`, `select_tests` and `find_dead_code` already emit, rather
  // than served as ranked results stamped `source-derived` and `covered`.
  if (!llmCtx) {
    const refusal = await refuseUnattestedIndex(absDir);
    if (refusal) return refusal;
  }
  const unreadable = readabilityShortfall(parseHealth.report, parseHealth.artifactUnreadable);
  const searchMode = isKeywordRetrievalMode(retrievalMode) ? 'bm25_fallback' : 'hybrid';
  const indexDegraded = VectorIndex.degradationNotice?.(outputDir) ?? null;
  type Neighbour = { name: string; filePath: string };

  // ── RIG-20: cross-graph spec traversal — seed → spec domains → peer functions ──
  // For each result that has linkedSpecs, traverse the spec domain to find
  // other functions in that domain not already in the semantic results.
  type SpecPeer = { name: string; filePath: string; domain: string; requirement: string };
  const specPeers: SpecPeer[] = [];
  if (mappingIdx) {
    const resultFileSet = new Set(results.map((r) => r.record.filePath));
    const seedDomains = new Set<string>();
    for (const r of results) {
      for (const spec of specsForFile(mappingIdx, r.record.filePath)) seedDomains.add(spec.domain);
    }
    const seen = new Set<string>();
    for (const domain of seedDomains) {
      for (const fn of functionsForDomain(mappingIdx, domain)) {
        const key = `${fn.name}::${fn.file}`;
        if (seen.has(key) || resultFileSet.has(fn.file)) continue;
        seen.add(key);
        specPeers.push({ name: fn.name, filePath: fn.file, domain, requirement: fn.requirement });
      }
    }
  }

  const allResults = results.map((r) => {
    const startLine = getCachedNodeStartLine(llmCtx, r.record.id);
    return {
      score: r.score,
      scoreKind: r.scoreKind ?? (isKeywordRetrievalMode(retrievalMode) ? 'bm25' : 'rrf'),
      matchEvidence: requireMatchEvidence(r.matchEvidence),
      ...(r.expansionTerms?.length ? { expansionTerms: r.expansionTerms } : {}),
      name: r.record.name,
      filePath: r.record.filePath,
      ...(startLine !== undefined ? { startLine } : {}),
      // Exact expansion handle (Spec 25 P2): get_function_body(directory, filePath, name).
      expand: expandHandle(r.record.name, r.record.filePath),
      className: r.record.className || undefined,
      language: r.record.language,
      signature: r.record.signature || undefined,
      docstring: r.record.docstring || undefined,
      fanIn: r.record.fanIn,
      fanOut: r.record.fanOut,
      isHub: r.record.isHub,
      isEntryPoint: r.record.isEntryPoint,
      provenance: analysisProvenance,
      linkedSpecs: mappingIdx ? specsForFile(mappingIdx, r.record.filePath) : undefined,
      callers: llmCtx?.edgeStore
        ? [...new Set(llmCtx.edgeStore.getCallers(r.record.id).map(e => e.callerId))].map(callerId => ({ callerId }))
            .map(e => { const n = llmCtx!.edgeStore!.getNode(e.callerId); return n && !n.isExternal ? { name: callerLabel(n), filePath: n.filePath } : null; })
            .filter((x): x is Neighbour => x !== null)
        : undefined,
      callees: llmCtx?.edgeStore
        ? [...new Set(llmCtx.edgeStore.getCallees(r.record.id).map(e => e.calleeId))].map(calleeId => ({ calleeId }))
            .map(e => { const n = llmCtx!.edgeStore!.getNode(e.calleeId); return n && !n.isExternal ? { name: n.name, filePath: n.filePath } : null; })
            .filter((x): x is Neighbour => x !== null)
        : undefined,
    };
  });

  // Progressive disclosure (Spec 25 P2–P4): default returns all hits; with a
  // tokenBudget, collapse exact duplicates then greedily keep the highest-scored
  // hits that fit. Every hit carries an `expand` handle for get_function_body.
  // A ranked list of incidental matches is shaped exactly like an answer. The verdict
  // says which one this is, folded from the evidence each result already carries
  // (spec `mcp-quality` NoFalseCoverage).
  const citedStaleness = await computeIndexStaleness(absDir, { results: allResults }, llmCtx);
  // A zero-hit index has no citation from which the normal freshness check can
  // discover a newly written symbol. Inspect only bounded Git changes in that case.
  const dirty = allResults.length === 0 ? await dirtySourcePaths(absDir) : [];
  const dirtyStaleness = dirty.length > 0
    ? await computeIndexStaleness(absDir, null, llmCtx, dirty)
    : undefined;
  const staleFiles = [...new Set([
    ...(citedStaleness?.staleFiles ?? []),
    ...(dirtyStaleness?.staleFiles ?? []),
  ])];
  const overlaid = await overlayResults(absDir, query, allResults, staleFiles);
  const verdict = overlaid.additions.length > 0
    ? 'covered'
    : coverageVerdict(overlaid.results.map(r => r.matchEvidence));

  // The parse-health boundary, repository-wide as well as per-surfaced-file: a file that
  // produced zero symbols never surfaces, so a result-scoped boundary cannot reach the very
  // case a confident empty answer is built on.
  const parseHealthNote = parseHealthBoundary(
    parseHealth.report,
    overlaid.results.map(r => r.filePath),
    { repoWide: true, artifactUnreadable: parseHealth.artifactUnreadable },
  );

  // Static markup and literal strings may have no extracted symbol. Try the text
  // index only after the working tree has had a chance to supply a new one.
  if (results.length === 0 && overlaid.additions.length === 0) {
    try {
      const textFallback = await searchTextLines(
        outputDir, query, limit, 'text_fallback', analysisProvenance, vocabularyExpansion, questionKind,
      );
      if (textFallback) {
        return withIndexStaleness(absDir, withReadability({
          ...textFallback,
          ...(indexDegraded ? { indexDegraded } : {}),
        }, parseHealth, textFallback.results.map(hit => hit.filePath), questionKind, textFallback.count > 0), llmCtx, textFallback.results.map(hit => hit.filePath));
      }
    } catch { /* text index unavailable: return the symbol answer below */ }
  }
  if (verdict === 'uncovered') {
    // The record of what the walk skipped, as every other absent-answer surface carries it. This
    // is the highest-traffic one and it was unwired: a bare identifier query returned
    // "Nothing in the index matched this query" with `moreMayExist: false` while the artifact
    // named a tracked source file whose text holds that very name. A MULTI-WORD query cannot produce
    // a false lead here — `lastSegment` drops anything holding whitespace, a slash or a colon, and
    // a short or common word is declined — so a task-shaped query degrades to what is true of the
    // whole index.
    const skipped = await notFoundMessage(absDir, [query], '');
    return withIndexStaleness(absDir, {
      query,
      searchMode,
      retrievalMode,
      // "Nothing matched" and "I could not read it" must not render identically: with material
      // in scope unread this is `partial`, naming the cause, not a confident empty answer.
      coverage: resolveCoverage(verdict, questionKind, unreadable),
      ...(parseHealthNote ? { parseHealth: parseHealthNote } : {}),
      count: 0,
      // No claim about what else exists when the record says the index does not hold a file whose
      // text has this name. `moreMayExist: false` is about the served limit, and read beside that
      // note it says the opposite of it in the same payload.
      composition: skipped.length > 0
        ? { ...searchComposition(requestedLimit, limit, 0, 0), moreMayExist: undefined }
        : searchComposition(requestedLimit, limit, 0, 0),
      // No ranked list: withholding it IS the abstention. `explain_retrieval_miss`
      // answers which field would have had to match.
      results: [],
      ...(overlaid.disclosure ? { workingTreeOverlay: overlaid.disclosure } : {}),
      ...(overlaid.removed.length > 0 ? { removedInWorkingTree: overlaid.removed } : {}),
      nextStep: 'explain_retrieval_miss(directory, query, target) names why an expected symbol did not come back.',
      ...(indexDegraded ? { indexDegraded } : {}),
      ...(skipped.length > 0 ? { notFoundMessage: skipped } : {}),
    }, llmCtx);
  }

  const budgetedRows = tokenBudget
    ? applyTokenBudget(collapseExactDuplicates(overlaid.results), tokenBudget)
    : { kept: overlaid.results, omitted: 0 };

  const result = {
    query,
    searchMode,
    retrievalMode,
    coverage: resolveCoverage(verdict, questionKind, unreadable),
    ...(parseHealthNote ? { parseHealth: parseHealthNote } : {}),
    count: budgetedRows.kept.length,
    composition: searchComposition(
      requestedLimit, limit, overlaid.results.length, budgetedRows.kept.length,
    ),
    results: budgetedRows.kept,
    ...(budgetedRows.omitted > 0
      ? { resultsOmitted: omissionNote(budgetedRows.omitted, 'raise tokenBudget or narrow the query') }
      : {}),
    // Symbols the index has never seen, read from the working tree. Unranked on purpose:
    // a fabricated score would be worse than none.
    ...(overlaid.additions.length > 0 ? { workingTreeAdditions: overlaid.additions } : {}),
    ...(overlaid.removed.length > 0 ? { removedInWorkingTree: overlaid.removed } : {}),
    ...(overlaid.disclosure ? { workingTreeOverlay: overlaid.disclosure } : {}),
    ...(specPeers.length > 0 ? { specLinkedFunctions: specPeers } : {}),
    ...(indexDegraded ? { indexDegraded } : {}),
  };
  return withIndexStaleness(absDir, result, llmCtx);
}

/**
 * Find the best places in the codebase to implement a new feature.
 */
export async function handleSuggestInsertionPoints(
  directory: string,
  description: string,
  limit = 5,
  language?: string
): Promise<unknown> {
  const tooLong = queryTooLongError(description, 'description'); if (tooLong) return tooLong;
  const absDir = await validateDirectory(directory);
  const outputDir = join(absDir, OPENLORE_DIR, OPENLORE_ANALYSIS_SUBDIR);

  const { VectorIndex } = await import('../../analyzer/vector-index.js');
  const { resolveEmbedder } = await import('../../analyzer/embedder.js');

  if (!VectorIndex.exists(outputDir)) {
    return {
      ...notReadyResult('No search index found. Run "openlore analyze" first.', 'index-absent'),
      hint: 'Plain "openlore analyze" builds a keyword (BM25) index.',
    };
  }

  // Resolve the active embedder (env → local provider → remote config); null
  // triggers the first-class BM25 path in VectorIndex.search().
  const cfg = await readOpenLoreConfig(absDir);
  const embedSvc = await resolveEmbedder(cfg, outputDir);

  limit = Math.max(1, Math.min(limit, 20));
  const { readCachedContext } = await import('./utils.js');
  const [rawResults, llmCtx] = await Promise.all([
    VectorIndex.search(outputDir, description, embedSvc, {
      limit: limit * 4,
      language,
      vocabularyExpansion: cfg?.retrieval?.vocabularyExpansion !== false,
    }),
    readCachedContext(absDir),
  ]);
  const indexDegraded = VectorIndex.degradationNotice?.(outputDir) ?? null;

  // A wrong insertion point costs more than no insertion point: it sends an agent to
  // edit a function that has nothing to do with the task, with the product's confidence
  // behind it. That is what happened on 2026-09-20 — a new step was recommended inside
  // `restartServer` for a spinner bug it had no part in (spec `mcp-handlers`
  // InsertionPointsAbstainWhenRetrievalIsUncovered).
  // Judge only on evidence actually present. A retriever that supplied none is a case
  // where coverage CANNOT be judged — abstaining there would suppress real answers on
  // the strength of a missing field, which is its own dishonesty.
  const insertionEvidence = rawResults.map(r => r.matchEvidence).filter((e): e is NonNullable<typeof e> => e !== undefined);
  const evidenceComplete = insertionEvidence.length === rawResults.length;
  const retrievalVerdict = evidenceComplete ? coverageVerdict(insertionEvidence) : 'covered';
  if (retrievalVerdict === 'uncovered') {
    return withIndexStaleness(absDir, {
      description,
      coverage: coverageDisclosure(retrievalVerdict, 'where-is'),
      count: 0,
      // Same key as the answering shape, so a consumer reading `candidates` sees an
      // empty list with a reason rather than a missing field.
      candidates: [],
      nextSteps: [
        'No candidates: nothing in the index matched this description beyond noise.',
        'Name an existing symbol or file this feature touches, or run "openlore analyze" if the index predates it.',
      ],
      ...(indexDegraded ? { indexDegraded } : {}),
    }, llmCtx);
  }

  // Normalise search scores to [0, 1] for compositeScore (scores are RRF/BM25: higher = better)
  const maxScore = rawResults.length > 0 ? Math.max(...rawResults.map((r) => r.score)) : 1;
  const normalise = (s: number) => (maxScore > 0 ? s / maxScore : 0);

  const candidates: InsertionCandidate[] = rawResults.map((r) => {
    const role = classifyRole(
      r.record.fanIn,
      r.record.fanOut,
      r.record.isHub,
      r.record.isEntryPoint
    );
    const strategy = deriveStrategy(role);
    const score = compositeScore(normalise(r.score), role);
    return {
      rank: 0,
      score,
      semanticScore: r.score,
      name: r.record.name,
      filePath: r.record.filePath,
      className: r.record.className || undefined,
      language: r.record.language,
      signature: r.record.signature || undefined,
      docstring: r.record.docstring || undefined,
      role,
      insertionStrategy: strategy,
      reason: buildReason(r.record.name, role, strategy, r.record.fanIn, r.record.fanOut),
      fanIn: r.record.fanIn,
      fanOut: r.record.fanOut,
      isHub: r.record.isHub,
      isEntryPoint: r.record.isEntryPoint,
    };
  });

  // RIG-13 — Graph expansion: add depth-1 callers of semantic seed functions.
  if (llmCtx?.edgeStore) {
    const seedIds = new Set(rawResults.map((r) => r.record.id));
    const existingIds = new Set(candidates.map((c) => `${c.filePath}::${c.name}`));

    for (const seedResult of rawResults) {
      const callerIds = llmCtx.edgeStore.getCallers(seedResult.record.id).map(e => e.callerId);
      for (const callerId of callerIds) {
        const callerNode = llmCtx.edgeStore.getNode(callerId);
        // Module code is not a function to add logic to (change: record-every-call-site).
        if (!callerNode || isModuleCaller(callerNode)) continue;
        const key = `${callerNode.filePath}::${callerNode.name}`;
        if (existingIds.has(key) || seedIds.has(callerId)) continue;
        existingIds.add(key);

        const role = classifyRole(callerNode.fanIn, callerNode.fanOut, false, false);
        const strategy = deriveStrategy(role);
        // Graph-expanded candidates score slightly lower than the semantic seed.
        // Use the NORMALISED seed score so this is on the same scale as the seed
        // candidates above (raw RRF scores top out ~0.03, which would otherwise
        // rank every expanded node below — and report a misleading semanticScore).
        const expandedSemantic = normalise(seedResult.score) + 0.15;
        const score = compositeScore(expandedSemantic, role) * 0.85;
        candidates.push({
          rank: 0,
          score,
          semanticScore: expandedSemantic,
          name: callerNode.name,
          filePath: callerNode.filePath,
          className: callerNode.className,
          language: callerNode.language,
          signature: undefined,
          docstring: undefined,
          role,
          insertionStrategy: strategy,
          reason: `${callerNode.name} calls ${seedResult.record.name} (semantically close to your feature). Adding logic here propagates to the domain.`,
          fanIn: callerNode.fanIn,
          fanOut: callerNode.fanOut,
          isHub: false,
          isEntryPoint: false,
        });
      }
    }
  }

  candidates.sort((a, b) => b.score - a.score);
  const ranked = candidates.slice(0, limit).map((c, i) => ({ ...c, rank: i + 1 }));

  // On weak evidence the LOCATIONS are still worth inspecting, but the advice built on
  // them is not: naming a place is information, telling an agent how to edit it is a
  // recommendation, and a recommendation resting on incidental matches is what put a new
  // step inside an unrelated function on 2026-09-20 (spec `mcp-handlers`
  // InsertionPointsWithholdRecommendationWithoutStrongEvidence).
  const advisory = retrievalVerdict === 'covered';
  const top = advisory
    ? ranked
    : ranked.map(({ insertionStrategy: _withheld, ...rest }) => rest);

  return {
    description,
    coverage: advisory
      ? { verdict: retrievalVerdict, questionKind: 'where-is' as const }
      : coverageDisclosure(retrievalVerdict, 'where-is'),
    count: top.length,
    candidates: top,
    ...(indexDegraded ? { indexDegraded } : {}),
    ...(advisory
      ? {
          nextSteps:
            top.length > 0
              ? [
                  `Run get_function_skeleton on "${ranked[0].filePath}" to see the internal structure of ${ranked[0].name}`,
                  `Run get_subgraph on "${ranked[0].name}" to understand its call neighborhood`,
                  `After implementing, run check_spec_drift to verify the code matches the spec`,
                ]
              : [
                  'No candidates found. Try a broader description or run "openlore analyze --embed" to build the index.',
                ],
        }
      : {}),
  };
}

/**
 * Return the full content of a spec domain's spec.md plus its mapping entries.
 */

export async function handleGetSpec(directory: string, domain: string): Promise<unknown> {
  const { existsSync } = await import('node:fs');
  const { readFile } = await import('node:fs/promises');
  const { join: pjoin } = await import('node:path');
  const absDir = await validateDirectory(directory);

  const openspecRoot = await configuredSpecRoot(absDir);
  const specsRoot = pjoin(openspecRoot.absolute, OPENSPEC_SPECS_SUBDIR);

  // `domain` is an untrusted tool arg; confine it to the repo so e.g.
  // domain="../../../../etc" can't escape to read arbitrary spec.md files.
  let specFile: string;
  try {
    specFile = safeJoin(specsRoot, pjoin(domain, 'spec.md'));
  } catch {
    return {
      error: `No spec found for domain "${domain}". Run list_spec_domains to see available domains.`,
    };
  }
  if (!existsSync(specFile)) {
    return {
      error: `No spec found for domain "${domain}". Run list_spec_domains to see available domains.`,
    };
  }

  const [content, mappingIdx] = await Promise.all([
    readFile(specFile, 'utf-8'),
    loadMappingIndex(absDir),
  ]);
  const linkedFunctions = mappingIdx ? functionsForDomain(mappingIdx, domain) : undefined;

  // Both the reported path and the provenance must name the file actually read.
  // Querying git about `openspec/...` while serving a relocated spec would report
  // a clean, unrelated path — a modified spec could then be served as reviewed.
  const relativeSpecFile = [
    ...(openspecRoot.relative === '.' ? [] : [openspecRoot.relative]),
    OPENSPEC_SPECS_SUBDIR,
    domain,
    'spec.md',
  ].join('/');
  return {
    domain,
    specFile: relativeSpecFile,
    content,
    provenance: await reviewedFileContentProvenance(absDir, relativeSpecFile),
    linkedFunctions,
  };
}

/**
 * List all spec domains available in the project (reads the configured specs directory).
 * Useful for the agent to discover what domains exist before doing a targeted search.
 *
 * Honors the configured spec root for the same reason `handleGetSpec` does, and
 * because that handler's not-found error sends the agent here: a relocated corpus
 * would otherwise answer with an empty list of domains `get_spec` opens happily.
 */
export async function handleListSpecDomains(directory: string): Promise<unknown> {
  const { readSpecFolderNames } = await import('../../spec-sources/openspec.js');
  const { join: pjoin } = await import('node:path');
  const absDir = await validateDirectory(directory);

  const openspecRoot = await configuredSpecRoot(absDir);
  const specsDir = pjoin(openspecRoot.absolute, OPENSPEC_SPECS_SUBDIR);
  const relativeSpecsDir = [
    ...(openspecRoot.relative === '.' ? [] : [openspecRoot.relative]),
    OPENSPEC_SPECS_SUBDIR,
  ].join('/');
  if (!(await fileExists(specsDir))) {
    // The sources found and looked for; a source with no code anchor has no domain (task 12.1).
    const { readOpenLoreConfig } = await import('../config-manager.js');
    const state = await anchorOnlyState(absDir, await readOpenLoreConfig(absDir).catch(() => null));
    return {
      domains: [],
      ...anchorOnlyFields(state),
      note: `${state.text}; no ${relativeSpecsDir}/ directory.`,
    };
  }

  let entries: string[];
  try {
    entries = await readSpecFolderNames(specsDir);
  } catch {
    return { domains: [] };
  }

  const domainChecks = await Promise.all(
    entries.map((e) => fileExists(pjoin(specsDir, e, 'spec.md')))
  );
  const domains = entries.filter((_, i) => domainChecks[i]);
  return {
    domains,
    count: domains.length,
    provenance: await reviewedFileContentProvenance(absDir, relativeSpecsDir),
  };
}

/**
 * Semantic search over the spec index built by "openlore analyze --embed"
 * or "openlore analyze --reindex-specs".
 */
export async function handleSearchSpecs(
  directory: string,
  query: string,
  limit = 10,
  domain?: string,
  section?: string
): Promise<unknown> {
  const tooLong = queryTooLongError(query); if (tooLong) return tooLong;
  const absDir = await validateDirectory(directory);
  const base = await searchOpenSpecIndex(absDir, directory, query, limit, domain, section);
  // A `domain` or `section` filter names an OpenSpec corpus; ADR files have neither.
  if (domain || section) return base;
  return withAdrItems(absDir, base, query, limit);
}

/**
 * Items of the other spec sources beside the spec results (change: spec-framework-neutrality,
 * tasks 8.2, 6.2, 7.2, 9.1 and 9.2). ADR files, Spec Kit and BMAD files, Markdown requirements and
 * test titles are not in the spec index and have no code anchor: they are matched by the words of
 * the query, served in `adrItems` and `specItems`, and never mixed into `results`. A repository
 * with none of them gets `base` as is.
 */
async function withAdrItems(absDir: string, base: unknown, query: string, limit: number): Promise<unknown> {
  if (!base || typeof base !== 'object' || 'error' in base) return base;
  const answer = { ...(base as Record<string, unknown>) };
  const noOpenSpec = answer.reason === NO_SPEC_SOURCE;
  const { readOpenLoreConfig } = await import('../config-manager.js');
  // An unreadable configuration still leaves the default folders to read.
  const config = await readOpenLoreConfig(absDir).catch(() => null);
  const [adr, intent] = await Promise.all([loadAdrFolders(absDir, { config }), loadIntentSources(absDir, config, !noOpenSpec)]);
  const state = specSourcesState(!noOpenSpec, adr.folders.length > 0, intent);
  if (state.found.some(id => id !== 'openspec')) {
    if (noOpenSpec) {
      // Another spec source is present: the "none found" state does not hold.
      delete answer.reason;
      delete answer.lookedFor;
      answer.note = state.found.length === 1 && state.found[0] === 'adr'
        ? 'No OpenSpec corpus; ADR folders were searched by the words of the query (adrItems). search_code searches the code itself.'
        : `No OpenSpec corpus; the spec sources found (${state.found.join(', ')}) were searched by the words of the query (adrItems, specItems). search_code searches the code itself.`;
    }
    answer.specSources = state;
  } else if (noOpenSpec) {
    // This answer looked for every source with an adapter, so it names them all.
    answer.lookedFor = state.lookedFor;
    answer.note = `no spec source found (looked for: ${state.lookedFor.join(', ')}). search_code searches the code itself.`;
  }
  // `coverage` speaks for `results`, the spec index. With no index nothing in it matched; the items
  // of the other sources are word matches served beside it, each with its `matchedTerms`. The "no
  // spec source" answer had no verdict at all, which the dispatch contract reports as a shape violation.
  answer.coverage ??= coverageDisclosure('uncovered', 'why-decided');
  const listed = Math.max(1, Math.min(limit, 50));
  const { items, total } = matchAdrRecords(adr.records, query, listed);
  const other = matchSpecItems(intent.items, query, listed);
  const unread = [...adrNotAssessed(adr), ...intent.notAssessed];
  return {
    ...answer,
    ...(items.length ? { adrItems: items } : {}),
    ...(total > items.length ? { adrItemsMatched: total } : {}),
    ...(other.items.length ? { specItems: other.items } : {}),
    ...(other.total > other.items.length ? { specItemsMatched: other.total } : {}),
    ...(unread.length ? { notAssessed: unread } : {}),
  };
}

async function searchOpenSpecIndex(
  absDir: string,
  directory: string,
  query: string,
  limit: number,
  domain?: string,
  section?: string
): Promise<unknown> {
  const outputDir = join(absDir, OPENLORE_DIR, OPENLORE_ANALYSIS_SUBDIR);

  const { SpecVectorIndex } = await import('../../analyzer/spec-vector-index.js');
  const { specRowProse } = await import('../../analyzer/spec-row-text.js');
  const { resolveEmbedder, embedderMode, isKeywordRetrievalMode } = await import('../../analyzer/embedder.js');

  if (!SpecVectorIndex.exists(outputDir)) {
    // `analyze` builds no spec index when there are no specs to index, so "run analyze" was a loop
    // on a repository that has none: say what is actually missing.
    const listed = await handleListSpecDomains(directory) as { count?: number };
    if (!listed.count) {
      // A state, not an error: an error makes the agent retry or stop (change:
      // spec-framework-neutrality, design section 3).
      return {
        query, count: 0, results: [],
        reason: NO_SPEC_SOURCE,
        lookedFor: [...SPEC_SOURCES_LOOKED_FOR],
        note: `${noSpecSourceText()}. search_code searches the code itself.`,
      };
    }
    return {
      error: 'No spec index found. Run "openlore analyze" first.',
      hint: 'Plain "openlore analyze" builds a keyword (BM25) spec index; configure EMBED_* for semantic spec search.',
    };
  }

  // Resolve the active embedder (env → local provider → remote config); null is
  // the first-class keyword default for spec search.
  const cfg = await readOpenLoreConfig(absDir);
  const embedSvc = await resolveEmbedder(cfg, outputDir);
  const vocabularyExpansion = cfg?.retrieval?.vocabularyExpansion !== false;
  const semanticRetrievalMode = embedderMode(embedSvc);

  limit = Math.max(1, Math.min(limit, 50));
  const [searchSnapshot, mappingIdx] = await Promise.all([
    typeof SpecVectorIndex.searchWithFreshness === 'function'
      ? SpecVectorIndex.searchWithFreshness(outputDir, query, embedSvc, { limit, domain, section, vocabularyExpansion })
      : SpecVectorIndex.search(outputDir, query, embedSvc, { limit, domain, section, vocabularyExpansion }).then(async results => ({
        results,
        retrievalMode: results.length > 0 && results.every(result => result.scoreKind === 'bm25')
          ? 'keyword' as const
          : 'semantic' as const,
        // Optional guard keeps legacy injected test doubles compatible.
        indexFreshness: typeof SpecVectorIndex.freshness === 'function'
          ? await SpecVectorIndex.freshness(outputDir)
          : null,
      })),
    loadMappingIndex(absDir),
  ]);
  const { results, indexFreshness, retrievalMode: snapshotRetrievalMode } = searchSnapshot;
  const retrievalMode = isKeywordRetrievalMode(snapshotRetrievalMode)
    ? snapshotRetrievalMode
    : semanticRetrievalMode;
  const searchMode = isKeywordRetrievalMode(retrievalMode) ? 'bm25_fallback' : 'hybrid';
  const specRootRel = await specRootRelOrNull(absDir);
  const servedResults = await Promise.all(results.map(async (r) => ({
    score: r.score,
    scoreKind: r.scoreKind ?? (isKeywordRetrievalMode(retrievalMode) ? 'bm25' : 'cosine_distance'),
    matchEvidence: requireMatchEvidence(r.matchEvidence),
    ...(r.expansionTerms?.length ? { expansionTerms: r.expansionTerms } : {}),
    id: r.record.id,
    domain: r.record.domain,
    section: r.record.section,
    title: r.record.title,
    text: r.record.text,
    provenance: await indexedSpecProvenanceAt(
      absDir,
      specRootRel,
      r.record.domain,
      [r.record.title, specRowProse(r.record.domain, r.record.title, r.record.text), ...r.record.linkedFiles],
    ),
    linkedFiles: r.record.linkedFiles,
    linkedFunctions: mappingIdx ? functionsForDomain(mappingIdx, r.record.domain) : undefined,
  })));

  const verdict = coverageVerdict(servedResults.map(r => r.matchEvidence));
  if (verdict === 'uncovered') {
    return {
      query,
      searchMode,
      retrievalMode,
      coverage: coverageDisclosure(verdict, 'why-decided'),
      count: 0,
      results: [],
      ...(indexFreshness ? { indexFreshness } : {}),
    };
  }

  return {
    query,
    searchMode,
    retrievalMode,
    coverage: verdict === 'covered'
      ? { verdict, questionKind: 'why-decided' as const }
      : coverageDisclosure(verdict, 'why-decided'),
    count: servedResults.length,
    results: servedResults,
    ...(indexFreshness ? { indexFreshness } : {}),
  };
}

/**
 * Unified search that combines code and spec indexes with cross-scoring
 */
export async function handleUnifiedSearch(
  directory: string,
  query: string,
  limit = 10,
  language?: string,
  domain?: string,
  section?: string
): Promise<unknown> {
  const tooLong = queryTooLongError(query); if (tooLong) return tooLong;
  const absDir = await validateDirectory(directory);
  const outputDir = join(absDir, OPENLORE_DIR, OPENLORE_ANALYSIS_SUBDIR);

  const { UnifiedSearch, unifiedSearchAvailable } =
    await import('../../analyzer/unified-search.js');
  const { resolveEmbedder } = await import('../../analyzer/embedder.js');

  if (!(await unifiedSearchAvailable(outputDir))) {
    return {
      error:
        'No unified search available. Run "openlore analyze --embed" first, ' +
        'then configure EMBED_BASE_URL and EMBED_MODEL.',
    };
  }

  // Resolve the active embedder (env → local provider → remote config).
  const cfg = await readOpenLoreConfig(absDir);
  const embedSvc = await resolveEmbedder(cfg, outputDir);

  limit = Math.max(1, Math.min(limit, 50));
  const results = await UnifiedSearch.unifiedSearch(outputDir, query, embedSvc, {
    limit,
    language,
    domain,
    section,
    vocabularyExpansion: cfg?.retrieval?.vocabularyExpansion !== false,
  });
  const analysisProvenance = await readAnalysisContentProvenance(absDir);
  const specRootRel = await specRootRelOrNull(absDir);
  const servedResults = await Promise.all(results.map(async result => ({
    ...result,
    provenance: result.source.domain
      ? await indexedSpecProvenanceAt(
          absDir,
          specRootRel,
          result.source.domain,
          [result.source.section, result.source.title].filter((value): value is string => Boolean(value)),
        )
      : analysisProvenance,
  })));

  return {
    query,
    count: servedResults.length,
    results: servedResults,
  };
}
