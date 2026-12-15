/**
 * `orient` — composite orientation tool.
 *
 * Given a natural-language task description, returns in ONE call:
 *  - Relevant functions (semantic search or BM25 fallback)
 *  - Unique source files involved
 *  - Spec domains that cover those files
 *  - Depth-1 call neighbourhood for each top function
 *  - Top insertion point candidates
 *  - Matching spec sections (if spec index is available)
 *
 * Designed as the single entry point agents use at the start of any task,
 * replacing the need to chain analyze_codebase → search_code → search_specs
 * → suggest_insertion_points manually.
 */

import { callerLabel, isModuleCaller } from '../../analyzer/call-graph-types.js';
import { classifyGeneratedFiles, type GeneratedFileFact } from '../generated-file-guard.js';
import { toolIsWired } from './active-surface.js';
import { join, relative, resolve } from 'node:path';
import { readFile, stat } from 'node:fs/promises';
import { ANALYSIS_ARTIFACT_MAX_BYTES, readArtifactBounded } from '../../../utils/bounded-artifact-read.js';
import type { SerializedCallGraph } from '../../analyzer/call-graph.js';
import { validateDirectory, loadMappingIndex, specsForFile, functionsForDomain, readCachedContext, safeJoin, safeOpenspecDir, queryTooLongError, notReadyResult, getCachedNodeStartLine, refuseUnattestedIndex } from './utils.js';
import { readJsonArtifactCached, readDependencyGraphOrPartial } from './artifact-cache.js';
import { expandHandle, omissionNote } from './progressive.js';
import { readOpenLoreConfig } from '../config-manager.js';
import { repairStatusFor, repairDisclosureText } from '../cold-start-bootstrap.js';
import { isIacLanguage } from '../../analyzer/iac/types.js';
import { isContractLanguage } from '../../analyzer/contract/types.js';
import type { RagManifest } from '../../generator/rag-manifest-generator.js';
import { ARTIFACT_RAG_MANIFEST, ARTIFACT_STYLE_FINGERPRINT, OPENSPEC_SPECS_SUBDIR, ORIENT_BUDGET_CANDIDATE_POOL } from '../../../constants.js';
import { adrNotAssessed, loadAdrFolders, matchAdrRecords } from './adr-items.js';
import { loadIntentSources, matchSpecItems, specSourcesState } from './spec-items.js';
import { fitPayloadToBudget } from './budget-fit.js';
import { LEAN_CALL_PROFILE_LIMITS, ORIENT_CALL_PROFILE_LIMITS, openCallProfileSession } from './call-profile.js';
import type { CallProfile } from '../../analyzer/call-site-profile.js';
import { estimateTokens } from '../llm-service.js';
import { loadArchitectureRules } from '../../architecture/rules.js';
import {
  compactIdiomSummary,
  STYLE_FINGERPRINT_LANGUAGES,
  type StyleFingerprint,
  type LanguageProfile,
} from '../../analyzer/style-fingerprint.js';
import { scanViolations } from '../../architecture/check.js';
import type { DependencyGraphResult } from '../../analyzer/dependency-graph.js';
import { coverageVerdict, resolveCoverage, requireMatchEvidence, type MatchEvidence } from '../../analyzer/retrieval-evidence.js';
import { loadParseHealth, parseHealthBoundary, readabilityShortfall } from './parse-health-boundary.js';
import {
  classifyRole,
  deriveStrategy,
  compositeScore,
  buildReason,
} from './semantic.js';
import { indexedSpecProvenanceAt, specRootRelOrNull } from './spec-paths.js';
import { memoryFreshness, decisionAnchors, findUnreconciled, isStaleRegionOnly, type AnchoredItem, type GraphFreshnessView, type UnreconciledGroup } from '../../decisions/anchor.js';
import { makeFreshnessView } from '../../decisions/anchor-adapter.js';
import { loadMemoryStore } from '../../decisions/memory-store.js';
import { hasPushableMemory, hasSpecDomainTrigger, isWellFormedMemory, injectionFields, reconcileInjectionNote, makeHopProbe, maxTriggerHops, selectInjectedMemories, specDomainsForFiles, UNVERIFIABLE_VIEW, type InjectedMemory, type MemoryInjection, type StaleTriggeredMemory } from './memory-triggers.js';
import { loadTraversalIndex, messageFreeTraversalIndexFor } from './traversal.js';
import { buildRetirementGraph } from './stale-decision-reference.js';
import type { AnchoredMemory, MemoryFreshness, PendingDecision } from '../../../types/index.js';

import { type Reversal, collectReversals, fileScope, supersededDecisionIds } from './reversals.js';
import { getSourceRoots, moduleFromPath } from './epistemic-lease.js';
import { readHotspotArtifact, hotspotsForModules } from './behavioral-hotspots.js';
import {
  decisionContentProvenance,
  readAnalysisContentProvenance,
  specCorpusContentProvenance,
  type AnalysisContentProvenance,
  type ServedContentProvenance,
} from '../served-content.js';
import { withIndexStaleness } from './index-staleness.js';
import { buildPairEdgeIndex, hopVia } from './confidence-boundary.js';
import { confinedOpenspecRel } from '../../../utils/openspec-dir.js';
import { loadSkippedSourceReport } from '../../analyzer/skipped-source.js';
import { joinCapped, INVENTORY_ITEMS_SHOWN } from '../../../utils/capped-list.js';
import { sanitizeForTerminal } from '../../../utils/misc.js';

// ============================================================================
// MANIFEST CACHE
// ============================================================================

interface CondensedEntry {
  content: string;
  mtime: number;
}

interface ManifestCache {
  manifest: RagManifest;
  /** mtimeMs of rag-manifest.json at load time */
  fileMtime: number;
  /** condensed spec content keyed by specPath, each with its own mtime */
  condensed: Map<string, CondensedEntry>;
}

/** One cache entry per project directory (MCP server is long-lived). */
const _manifestCache = new Map<string, ManifestCache>();

/** Load (or return cached) RagManifest. Returns undefined on any error. */
async function loadManifestCached(manifestPath: string, cacheKey: string): Promise<ManifestCache | undefined> {
  try {
    const mtime = (await stat(manifestPath)).mtimeMs;
    const cached = _manifestCache.get(cacheKey);
    if (cached && cached.fileMtime === mtime) return cached;
    // Bounded read: the manifest lives in the repository, so a committed FIFO at this path would
    // block inside `open()` on a libuv worker and hang every `orient` call.
    const raw = await readArtifactBounded(manifestPath, ANALYSIS_ARTIFACT_MAX_BYTES);
    if (!raw) return undefined;
    const entry: ManifestCache = {
      manifest: JSON.parse(raw.text) as RagManifest,
      fileMtime: mtime,
      condensed: cached?.condensed ?? new Map(),
    };
    _manifestCache.set(cacheKey, entry);
    return entry;
  } catch {
    return undefined;
  }
}

/** Load (or return cached) condensed spec content for a single spec file. */
async function loadCondensedCached(cache: ManifestCache, absSpecPath: string, specPath: string): Promise<string | undefined> {
  try {
    const mtime = (await stat(absSpecPath)).mtimeMs;
    const cached = cache.condensed.get(specPath);
    if (cached && cached.mtime === mtime) return cached.content;
    const raw = await readFile(absSpecPath, 'utf-8');
    const content = condenseSpec(raw);
    cache.condensed.set(specPath, { content, mtime });
    return content;
  } catch {
    return undefined;
  }
}

// ============================================================================
// TYPES
// ============================================================================

interface OrientFunction {
  name: string;
  filePath: string;
  startLine?: number;
  score: number;
  matchEvidence: MatchEvidence;
  expansionTerms?: string[];
  /** Exact expansion handle (Spec 25 P2): get_function_body(directory, filePath, name). */
  expand: string;
  signature?: string;
  docstring?: string;
  language: string;
  fanIn: number;
  fanOut: number;
  isHub: boolean;
  isEntryPoint: boolean;
  linkedSpecs: Array<{ requirement: string; domain: string; specFile: string }>;
  provenance: AnalysisContentProvenance;
  /** Other files holding an exact copy, when collapsed under a token budget (P3). */
  duplicateOf?: string[];
  /**
   * How the repository calls this function: observed counts over its resolved call sites, not a
   * rule (change: add-call-site-usage-profile). Absent below the evidence floor, in a language the
   * profile does not read, and when a token budget is tight: it is the first thing cut.
   */
  callProfile?: CallProfile;
}

interface CallNeighbour {
  name: string;
  filePath: string;
  /** The neighbour's class, for a method: `save` alone does not say which class's. */
  className?: string;

  /** Set when the neighbour is a projected declaration, not code: infrastructure or a contract. */
  domain?: 'infra' | 'contract';
  /** The synthesis rule, when only a synthesized edge links this neighbour (a message or event hop, not a call). */
  via?: string;
  provenance: AnalysisContentProvenance;
}

interface OrientCallPath {
  function: string;
  filePath: string;
  callers: CallNeighbour[];
  callees: CallNeighbour[];
  /** How many distinct callers and callees there are; the lists above show at most five of each. */
  callerCount?: number;
  calleeCount?: number;
  provenance: AnalysisContentProvenance;
}

interface OrientInsertionPoint {
  rank: number;
  name: string;
  filePath: string;
  role: string;
  strategy: string;
  reason: string;
  score: number;
  matchEvidence: MatchEvidence;
  provenance: AnalysisContentProvenance;
}

interface OrientSpecMatch {
  domain: string;
  section: string;
  title: string;
  score: number;
  matchEvidence: MatchEvidence;
  expansionTerms?: string[];
  text: string;
  provenance: Extract<ServedContentProvenance, 'reviewed-corpus' | 'local-unreviewed'>;
}

interface InlineSpec {
  domain: string;
  specPath: string;
  sourceFiles: string[];
  dependsOn: string[];
  calledBy: string[];
  /** Condensed spec content: Purpose + Dependencies section + Requirement names with file:line */
  content: string;
  provenance: Extract<ServedContentProvenance, 'reviewed-corpus' | 'local-unreviewed'>;
}

// ============================================================================
// HANDLER
// ============================================================================

/*
 * Why `orient` does NOT carry the skipped-source note.
 *
 * It was wired, twice. A task is a PHRASE, and every way of mining names out of prose produced
 * standing false leads at the highest-traffic surface in the product: passing every word matched
 * `the` in a comment and named two arbitrary files as holding "this name" — never saying which
 * name — and narrowing to identifier-shaped words still passed every acronym, so
 * `orient "fix the iOS build"` named a file, with `ios` being one of the very folder names this
 * change is about. Requiring an interior capital also lost 45 of this repository's own
 * all-lowercase exported functions, so it was inexact in both directions at once.
 *
 * The note belongs where a NAMED symbol is reported absent, which is what the requirement says
 * and what the other callers do — `explain_retrieval_miss` among them, which is where
 * `search_code`'s own `nextStep` sends an agent that came through here.
 */

/**
 * The folders git opened, as one sentence for the agent.
 *
 * NOT a name-mining note: it extracts nothing from the task and names no symbol, so it cannot
 * produce the false leads that took the skipped-source note out of this handler. It is here
 * because the cost this change deliberately accepts is otherwise invisible to the agent — a
 * committed bundle under `build/` is indexed and can out-rank `src/`, and an insertion point
 * reading "add your feature here" then points at a file the next build overwrites. One line of
 * provenance is what makes that cost an informed one.
 */
async function openedFoldersNote(absDir: string): Promise<{ trackedSourceAdmitted?: string }> {
  // The WALK's own artifact, which already carries this and is already read on every not-found
  // path. The first wiring read `repo-structure.json`, which does not carry the walk summary at
  // all: the note could never fire in the field, and its test was green against a hand-written
  // file. Memoized and fail-soft inside the loader, like every other `.openlore` disclosure read.
  const report = await loadSkippedSourceReport(absDir);
  const directories = report?.admittedDirectories ?? [];
  if (directories.length === 0) return {};
  // Bounded, like the analyze line this commit's sibling bounds for the same reason: 64 folders
  // was a 1,500-character line before the answer, and this field is counted by `servedTokens`
  // while not being in the budget trim order, so it spent ~400 tokens that no function could
  // give back.
  const named = joinCapped(
    directories.map(d => `\`${sanitizeForTerminal(d.path).replaceAll('`', '')}\` (${d.files})`),
    INVENTORY_ITEMS_SHOWN, ', ', 'folder',
  );
  // The cap SAID. A monorepo of 70 packages each committing a `bin/` read as a complete list of
  // 64 folders with nothing anywhere saying six more exist — a bounded answer asserted as whole,
  // which is the one thing this project's disclosure rule does not allow.
  const omitted = report?.admittedDirectoriesOmitted ?? 0;
  return {
    trackedSourceAdmitted: `Some indexed files come from folders named like build output, opened`
      + ` because git tracks source in them: ${named}`
      + `${omitted > 0 ? `, and ${omitted} more this answer did not list` : ''}.`
      // The FACT, without the recommendation that used to follow it. "Exclude the folder if its
      // contents are output" is advice, and this line is provenance — a finding carries exactly
      // one action, provenance carries none — and it was wrong where it fires most often: `bin/`
      // is tracked in every Rails repository, and `android/` and `ios/` hold all the native
      // source of a React Native or Flutter app, so an agent was told on every answer to consider
      // excluding the repository's own code. The fact is the part an agent can use: a compiled
      // twin indexed from one of these folders may outrank the `src/` file it was built from.
      + ' A committed build artifact in one of them is indexed too.',
  };
}

/** ADR items listed in one briefing; the count of all matches is stated beside them. */
const ORIENT_ADR_ITEMS = 5;
/** Items of the other spec sources listed in one briefing, counted the same way. */
const ORIENT_SPEC_ITEMS = 5;

/**
 * How many spec domains the corpus holds, for the one question `specDomains: []` cannot answer on
 * its own: is this repository ungoverned, or is the link index simply not built? A depth-bounded
 * scan through the OpenSpec adapter; a folder it cannot read adds nothing, and every other failure
 * is "no disclosure" rather than a broken orient (change: fix-governance-face-dark).
 */
async function countSpecDomains(absDir: string, openspecPath?: string): Promise<number> {
  try {
    const { findNestedSpecFiles } = await import('../../spec-sources/openspec.js');
    const specsDir = join(absDir, confinedOpenspecRel(absDir, openspecPath), OPENSPEC_SPECS_SUBDIR);
    return (await findNestedSpecFiles(specsDir, 3)).length;
  } catch {
    return 0;
  }
}

export async function handleOrient(
  directory: string,
  task: string,
  limit = 5,
  tokenBudget?: number,
  lean = false,
  rankBy: 'distance' | 'pagerank' = 'distance',
  /**
   * Lean mode only: also push triggered and pinned memories (the prompt-hook injection path), so
   * the one briefing an agent gets unasked carries them (change: add-memory-trigger-predicates).
   */
  opts: {
    pushMemories?: boolean;
    /**
     * Include the repository-wide readability sentence (default true). It qualifies a SEARCH over
     * the whole index; the prompt hook's exact-anchor briefing makes no absence claim, so it
     * passes false (change: anchor-gated-prompt-briefing).
     */
    repoWideParseHealth?: boolean;
  } = {},
): Promise<unknown> {
  const tooLong = queryTooLongError(task, 'task'); if (tooLong) return tooLong;
  // A JSON `null` budget means no budget, as before.
  if ((tokenBudget as unknown) === null) tokenBudget = undefined;
  if (tokenBudget !== undefined && !(Number.isFinite(tokenBudget) && tokenBudget >= 1)) {
    return { error: 'tokenBudget must be a finite number of at least 1.' };
  }
  const absDir = await validateDirectory(directory);
  const outputDir = join(absDir, '.openlore', 'analysis');

  const { VectorIndex } = await import('../../analyzer/vector-index.js');
  const { embedderMode, resolveEmbedder, servedRetrievalMode, isKeywordRetrievalMode } = await import('../../analyzer/embedder.js');
  const { SpecVectorIndex } = await import('../../analyzer/spec-vector-index.js');
  const { specRowProse } = await import('../../analyzer/spec-row-text.js');

  const hasCodeIndex = VectorIndex.exists(outputDir);
  const hasSpecIndex = SpecVectorIndex.exists(outputDir);

  if (!hasCodeIndex) {
    return {
      ...notReadyResult('No analysis found. Run "openlore analyze" first.', 'index-absent'),
      hint: 'Plain "openlore analyze" builds a keyword (BM25) index that orient can use.',
    };
  }

  const [analysisProvenance, specProvenance] = await Promise.all([
    readAnalysisContentProvenance(absDir),
    specCorpusContentProvenance(absDir),
  ]);

  // Resolve the active embedder (env → local provider → remote config); null is
  // the first-class keyword default, never an error. `searchMode` stays an
  // internal score-scale token (bounded `hybrid` vs unbounded keyword) for the
  // relevance gate; `retrievalMode` is the honest, human-facing mode.
  const cfg = await readOpenLoreConfig(absDir);
  const embedSvc = await resolveEmbedder(cfg, outputDir);
  const vocabularyExpansion = cfg?.retrieval?.vocabularyExpansion !== false;
  let retrievalMode = servedRetrievalMode(embedSvc, outputDir, 'code', vocabularyExpansion);

  const clampedLimit = Math.max(1, Math.min(limit, 20));
  // With a token budget the budget, not the entry cap, decides how many ranked functions fit
  // (change: refine-orient-context-budgeting). Without one the default is unchanged.
  const entryPool = tokenBudget ? Math.max(clampedLimit, ORIENT_BUDGET_CANDIDATE_POOL) : clampedLimit;

  // ── Parallel data loading ──────────────────────────────────────────────────
  const [rawResults, mappingIdx, llmCtx, parseHealth, openedFolders] = await Promise.all([
    VectorIndex.search(outputDir, task, embedSvc, {
      limit: tokenBudget ? Math.max(clampedLimit * 3, entryPool) : clampedLimit * 3,
      vocabularyExpansion,
      onRetrievalMode: mode => {
        retrievalMode = mode === 'semantic' ? embedderMode(embedSvc) : mode;
      },
    }),
    loadMappingIndex(absDir),
    readCachedContext(absDir),
    // Read here, not at response time: the coverage verdict below needs it, and one artifact
    // read inside the existing parallel block costs nothing on the hot path (change:
    // fix-retrieval-coverage-over-unread-content).
    loadParseHealth(absDir),
    openedFoldersNote(absDir),
  ]);
  const searchMode = isKeywordRetrievalMode(retrievalMode) ? 'bm25_fallback' : 'hybrid';

  // An index that exists and cannot be vouched for is refused here with the SAME conclusion
  // `get_subgraph` and `blast_radius` already return, instead of being served as a confident
  // briefing stamped `source-derived`. An absent index or an unavailable graph still falls
  // through to the ordinary (and honestly disclosed) answer below.
  if (!llmCtx) {
    const refusal = await refuseUnattestedIndex(absDir);
    if (refusal) return refusal;
  }

  // What the retrieval could not read, repository-wide. The verdict reads this; so does the
  // boundary text below.
  const unreadable = readabilityShortfall(parseHealth.report, parseHealth.artifactUnreadable);

  // ── Relevant functions (top-N) ────────────────────────────────────────────
  // Exclude external synthetic nodes (fetch, https.request, etc.) — they have no spec/docstring
  const topResults = rawResults
    .filter(r => r.record.filePath !== 'external' && !r.record.id?.startsWith('external::'))
    .slice(0, entryPool);

  const relevantFunctionsAll: OrientFunction[] = topResults.map(r => {
    const startLine = getCachedNodeStartLine(llmCtx, r.record.id);
    return {
      name: r.record.name,
      filePath: r.record.filePath,
      ...(startLine !== undefined ? { startLine } : {}),
      score: parseFloat(r.score.toFixed(3)),
      matchEvidence: requireMatchEvidence(r.matchEvidence),
      ...(r.expansionTerms?.length ? { expansionTerms: r.expansionTerms } : {}),
      expand: expandHandle(r.record.name, r.record.filePath),
      signature: r.record.signature || undefined,
      docstring: r.record.docstring || undefined,
      language: r.record.language,
      fanIn: r.record.fanIn,
      fanOut: r.record.fanOut,
      isHub: r.record.isHub,
      isEntryPoint: r.record.isEntryPoint,
      linkedSpecs: mappingIdx ? specsForFile(mappingIdx, r.record.filePath) : [],
      provenance: analysisProvenance,
    };
  });

  // Progressive disclosure (Spec 25 P2–P4): the answer is built from the top `limit` functions exactly as
  // without a budget. With a budget, functions ranked past `limit` are held back and added only while the
  // budget allows (fitOrientToBudget); exact duplicates among them collapse, and one that duplicates a
  // function already in the answer is not added. Default (no budget) is unchanged. The `expand` handle on
  // every kept item means a dropped/collapsed body is one cheap get_function_body call away.
  const relevantFunctions = tokenBudget ? relevantFunctionsAll.slice(0, clampedLimit) : relevantFunctionsAll;

  const emptyResult = relevantFunctions.length === 0
    ? {
        reason: 'No indexed repository function matched the task tokens.',
        ...await VectorIndex.keywordMissDiagnostics(outputDir, task),
      }
    : undefined;

  // What the symbol selection is worth, folded from the evidence each result carries.
  // An uncovered selection returns no symbols at all; the rest of the briefing (specs,
  // decisions, staleness) has its own evidence and is unaffected (spec `mcp-handlers`
  // RetrievalHandlersCarryTheCoverageVerdict).
  // A `covered` verdict is unsayable when material in scope went unread: the briefing is then
  // `partial`, carrying the evidence verdict and the named cause (change:
  // fix-retrieval-coverage-over-unread-content).
  const symbolCoverage = coverageVerdict(relevantFunctionsAll.map(f => f.matchEvidence));
  const coverage = resolveCoverage(symbolCoverage, 'where-is', unreadable);

  // ── Relevant files (deduplicated) ─────────────────────────────────────────
  const relevantFiles = [...new Set(relevantFunctions.map(f => f.filePath))];

  // ── RIG-20: cross-graph spec traversal — seed → spec domains → peer functions ──
  // Surfaces implementations linked via the spec even when the call graph
  // doesn't connect them to the seed functions.
  type SpecLinkedFunction = { name: string; filePath: string; domain: string; requirement: string };
  const specLinkedFunctions: SpecLinkedFunction[] = [];
  if (!lean && mappingIdx && relevantFunctions.length > 0) {
    const seedDomains = new Set<string>();
    for (const fn of relevantFunctions) {
      for (const spec of fn.linkedSpecs) seedDomains.add(spec.domain);
    }
    const seedFileSet = new Set(relevantFiles);
    const seen = new Set<string>();
    for (const domain of seedDomains) {
      for (const fn of functionsForDomain(mappingIdx, domain)) {
        const key = `${fn.name}::${fn.file}`;
        if (seen.has(key) || seedFileSet.has(fn.file)) continue;
        seen.add(key);
        specLinkedFunctions.push({ name: fn.name, filePath: fn.file, domain, requirement: fn.requirement });
      }
    }
  }

  // ── Spec domains covering those files ─────────────────────────────────────
  // With no mapping index there is nothing to match against, and `specDomains: []` would read as
  // "no spec governs this code". Say which it is: an absent index is a missing CACHE, not a
  // finding about the repository (change: fix-governance-face-dark).
  let specLinkage: { state: 'unavailable'; reason: string; remediation: string } | undefined;
  const specCount = await countSpecDomains(absDir, cfg?.openspecPath);
  // No spec source at all is a state of the repository, not an empty result: `specDomains: []`
  // alone would read as "nothing governs this code" (change: spec-framework-neutrality, task 2.1).
  // ADR folders are a second source of written intent (task 8.2). They have no code anchor, so
  // their items are matched by the words of the task and are never listed as governing.
  // Spec Kit, BMAD, plain Markdown requirements and test titles are more written intent with no
  // code anchor (groups 6, 7 and 9), served the same way in `specItems`.
  const [adr, intent] = lean ? [null, null] : await Promise.all([
    loadAdrFolders(absDir, { config: cfg }),
    loadIntentSources(absDir, cfg, specCount > 0),
  ]);
  const adrFound = !!adr && adr.folders.length > 0;
  const sourcesState = specSourcesState(specCount > 0, adrFound, intent ?? { found: [], lookedFor: [], items: [], notAssessed: [] });
  // Named when there is no spec source, or when one that is not OpenSpec is present.
  const specSources = specCount === 0 || sourcesState.found.some(id => id !== 'openspec') ? sourcesState : undefined;
  const adrMatch = adr ? matchAdrRecords(adr.records, task, ORIENT_ADR_ITEMS) : { items: [], total: 0 };
  const specItemMatch = intent ? matchSpecItems(intent.items, task, ORIENT_SPEC_ITEMS) : { items: [], total: 0 };
  const sourcesUnread = [...(adr ? adrNotAssessed(adr) : []), ...(intent ? intent.notAssessed : [])];
  if (!mappingIdx) {
    if (specCount > 0) {
      specLinkage = {
        state: 'unavailable',
        reason: `${specCount} spec domain(s) exist, but the spec→code link index has not been built, so no requirement could be matched to the code in scope.`,
        remediation: 'Run `openlore analyze` (it writes the index), or `openlore mapping refresh`.',
      };
    }
  }
  const domainScores = new Map<string, { specFile: string; matchCount: number }>();
  if (mappingIdx) {
    for (const filePath of relevantFiles) {
      const specs = specsForFile(mappingIdx, filePath);
      for (const s of specs) {
        const prev = domainScores.get(s.domain) ?? { specFile: s.specFile, matchCount: 0 };
        domainScores.set(s.domain, { ...prev, matchCount: prev.matchCount + 1 });
      }
    }
  }
  const specDomains = [...domainScores.entries()]
    .sort((a, b) => b[1].matchCount - a[1].matchCount)
    .slice(0, 5)
    .map(([domain, { specFile, matchCount }]) => ({
      domain, specFile, matchCount, provenance: specProvenance,
    }));

  // ── Call paths for each top function ──────────────────────────────────────
  // One call path per top result, in the same order as the functions, so a function and its call path
  // share a position.
  const callPathResults = tokenBudget ? topResults.slice(0, clampedLimit) : topResults;
  const toCallPath = (r: (typeof topResults)[number]): OrientCallPath => {
    if (!llmCtx?.edgeStore) {
      return { function: r.record.name, filePath: r.record.filePath, callers: [], callees: [], provenance: analysisProvenance };
    }
    const es = llmCtx.edgeStore;
    // Tag IaC resources so an agent can tell infrastructure neighbors from code (spec-17).
    const toNeighbour = (n: ReturnType<typeof es.getNode>, via: string | undefined): CallNeighbour | null =>
      n && !n.isExternal
        ? {
          name: callerLabel(n), filePath: n.filePath, provenance: analysisProvenance,
          ...(n.className ? { className: n.className } : {}),
          ...(isIacLanguage(n.language) ? { domain: 'infra' as const } : {}),
          // A declared operation is not code the agent can edit; say which domain it is
          // (change: add-contract-node-projection).
          ...(isContractLanguage(n.language) ? { domain: 'contract' as const } : {}),
          ...(via ? { via } : {}),
        }
        : null;
    // One neighbour per linked node; a directly-resolved edge wins over a synthesized one for the
    // same pair, and a hop only a synthesized edge realizes names its rule (change: label-synthesized-hops).
    // Five shown, all counted: a briefing that lists three of five callers says how many it left out.
    const neighbours = (edges: ReturnType<typeof es.getCallers>, otherOf: (e: (typeof edges)[number]) => string): { list: CallNeighbour[]; count: number } => {
      // Keyed by the neighbour alone (a placeholder for the fixed side of every edge).
      const byNode = buildPairEdgeIndex(edges.map(e => ({ ...e, callerId: 'self', calleeId: otherOf(e) })));
      const seen = new Set<string>();
      const out: CallNeighbour[] = [];
      let count = 0;
      for (const e of edges) {
        const id = otherOf(e);
        if (seen.has(id)) continue;
        seen.add(id);
        const node = es.getNode(id);
        if (!node || node.isExternal) continue;
        count++;
        if (out.length < 5) {
          const n = toNeighbour(node, hopVia(byNode.get('self\x00' + id)));
          if (n) out.push(n);
        }
      }
      return { list: out, count };
    };
    const callers = neighbours(es.getCallers(r.record.id), e => e.callerId);
    const callees = neighbours(es.getCallees(r.record.id), e => e.calleeId);
    return {
      function: r.record.name, filePath: r.record.filePath, callers: callers.list, callees: callees.list,
      callerCount: callers.count, calleeCount: callees.count, provenance: analysisProvenance,
    };
  };
  const callPaths: OrientCallPath[] = callPathResults.map(toCallPath);

  // ── How each top function is called (change: add-call-site-usage-profile) ──
  // Only the answer's own functions, in rank order, inside one shared read budget; a function with
  // too few resolved call sites costs one index query and no file read. Additive and fail-open.
  const profiles = openCallProfileSession(absDir, llmCtx, lean ? LEAN_CALL_PROFILE_LIMITS : ORIENT_CALL_PROFILE_LIMITS);
  if (profiles) {
    for (let i = 0; i < relevantFunctions.length; i++) {
      try {
        const { profile } = await profiles.profile({ id: topResults[i].record.id, name: relevantFunctions[i].name });
        if (profile) relevantFunctions[i].callProfile = profile;
      } catch { /* never fail orient over a call profile */ }
    }
  }
  // Functions ranked past `limit`, each paired with its call path: exact duplicates of an answer function
  // are skipped, and duplicates among themselves collapse onto the first (`duplicateOf`).
  const extraPairs: Array<{ fn: OrientFunction; path: OrientCallPath }> = [];
  if (tokenBudget) {
    const identity = (f: OrientFunction) => `${f.name}\0${f.signature ?? ''}\0${f.docstring ?? ''}`;
    const inAnswer = new Set(relevantFunctions.map(identity));
    const added = new Map<string, OrientFunction & { duplicateOf?: string[] }>();
    for (let i = clampedLimit; i < relevantFunctionsAll.length; i++) {
      const fn = relevantFunctionsAll[i];
      const key = identity(fn);
      if (inAnswer.has(key)) continue;
      const first = added.get(key);
      if (first) {
        (first.duplicateOf ??= []).push(fn.filePath);
        continue;
      }
      const copy = { ...fn };
      added.set(key, copy);
      extraPairs.push({ fn: copy, path: toCallPath(topResults[i]) });
    }
  }

  // ── Insertion points (lightweight: reuse rawResults with structural scoring) ──
  // Normalise search scores to [0, 1] for compositeScore (scores are RRF/BM25: higher = better)
  // With a budget the search is widened for the function pool; insertion points still come from the
  // default search width, so they match the no-budget answer.
  // A test function is never where a feature is added. The candidates come straight from the
  // search results, which include test code: on a Rust workspace the top insertion points were
  // `#[test]` functions, so `orient` told the agent to write the feature inside a test
  // (change: fix-rust-test-detection). Filtered here rather than in the search, because a test
  // IS a legitimate `relevantFunction` — it shows how the code is used.
  // The search index carries no test flag, so the graph answers it: a node the build marked
  // `isTest` (a path convention, or a Rust `#[test]` attribute) is not an insertion point.
  const isTestNode = (id: string): boolean => {
    const node = llmCtx?.edgeStore?.getNode(id);
    if (node) return node.isTest === true;
    return llmCtx?.callGraph?.nodes.find(n => n.id === id)?.isTest === true;
  };
  const nonTestResults = rawResults.filter(r => !isTestNode(r.record.id));
  const insertionResults = tokenBudget ? nonTestResults.slice(0, clampedLimit * 3) : nonTestResults;
  const maxRawScore = insertionResults.length > 0 ? Math.max(...insertionResults.map(r => r.score)) : 1;
  const normalise = (s: number) => maxRawScore > 0 ? s / maxRawScore : 0;

  const insertionCandidates = insertionResults.map(r => {
    const role     = classifyRole(r.record.fanIn, r.record.fanOut, r.record.isHub, r.record.isEntryPoint);
    const strategy = deriveStrategy(role);
    const score    = compositeScore(normalise(r.score), role);
    return {
      name: r.record.name,
      filePath: r.record.filePath,
      matchEvidence: requireMatchEvidence(r.matchEvidence),
      role, strategy, score,
      reason: buildReason(r.record.name, role, strategy, r.record.fanIn, r.record.fanOut),
    };
  });
  insertionCandidates.sort((a, b) => b.score - a.score);
  const insertionPoints: OrientInsertionPoint[] = insertionCandidates
    .slice(0, 3)
    .map((c, i) => ({ rank: i + 1, ...c, score: parseFloat(c.score.toFixed(3)), provenance: analysisProvenance }));

  // ── Enrichment (Spec 27, deepened) ─────────────────────────────────────────
  // Everything from here down is dropped by lean mode (it returns the navigation
  // `core` only). Spec 27 P1 trimmed the lean *payload* but still computed this
  // enrichment and threw it away — an extra embedding search (matchingSpecs),
  // manifest + spec-file reads (inlineSpecs), a decision-store load, git-derived
  // blocks, and a dependency-graph scan, all wasted on a shallow lookup. Each
  // block is now guarded by `!lean`, so lean skips the *work*, not just the
  // bytes: it makes the shallow-task path measurably faster, not only smaller.

  // ── Spec search (best-effort — skipped if spec index not available) ────────
  let matchingSpecs: OrientSpecMatch[] | undefined;
  if (!lean && hasSpecIndex) {  // embedSvc may be null — SpecVectorIndex.search falls back to BM25
    try {
      const specResults = await SpecVectorIndex.search(outputDir, task, embedSvc, {
        limit: 3,
        vocabularyExpansion,
      });
      const specRootRel = await specRootRelOrNull(absDir);
      matchingSpecs = await Promise.all(specResults.map(async r => ({
        domain: r.record.domain,
        section: r.record.section,
        title: r.record.title,
        score: parseFloat(r.score.toFixed(3)),
        matchEvidence: requireMatchEvidence(r.matchEvidence),
        ...(r.expansionTerms?.length ? { expansionTerms: r.expansionTerms } : {}),
        text: r.record.text.slice(0, 300) + (r.record.text.length > 300 ? '…' : ''),
        provenance: await indexedSpecProvenanceAt(
          absDir,
          specRootRel,
          r.record.domain,
          [r.record.title, specRowProse(r.record.domain, r.record.title, r.record.text)],
        ),
      })));
    } catch {
      // non-fatal — spec index may be corrupt or unavailable
    }
  }

  // ── Inline spec purpose from RAG manifest ─────────────────────────────────
  let inlineSpecs: InlineSpec[] | undefined;
  if (!lean && specDomains.length > 0) {
    try {
      // Reuses the config read once at the top of this handler — a single orient parsed
      // .openlore/config.json three times. (change: optimize-serving-hot-path-caches)
      // Confine the configured openspec dir to the root (config is untrusted input).
      const manifestPath = join(safeOpenspecDir(absDir, cfg?.openspecPath), ARTIFACT_RAG_MANIFEST);
      const manifestCache = await loadManifestCached(manifestPath, absDir);
      if (manifestCache) {
        const { manifest } = manifestCache;
        const specs = await Promise.all(
          specDomains.slice(0, 3).map(async sd => {
            const entry = manifest.domains.find(d => d.domain.toLowerCase() === sd.domain.toLowerCase());
            if (!entry) return null;
            // entry.specPath comes from the RAG manifest (a .openlore artifact —
            // untrusted per the threat model). Confine it to the root so a poisoned
            // manifest can't redirect this read outside the project (mcp-security).
            let absSpecPath: string;
            try {
              absSpecPath = safeJoin(absDir, entry.specPath);
            } catch {
              return null;
            }
            const content = await loadCondensedCached(manifestCache, absSpecPath, entry.specPath);
            if (!content) return null;
            const MAX_SOURCE_FILES = 8;
            const relFiles = entry.sourceFiles.map(f =>
              f.startsWith(absDir) ? f.slice(absDir.length).replace(/^\//, '') : f,
            );
            const sourceFiles = relFiles.length > MAX_SOURCE_FILES
              ? [...relFiles.slice(0, MAX_SOURCE_FILES), `… and ${relFiles.length - MAX_SOURCE_FILES} more`]
              : relFiles;
            return {
              domain: sd.domain,
              specPath: entry.specPath,
              sourceFiles,
              dependsOn: entry.dependsOn,
              calledBy: entry.calledBy,
              content,
              provenance: specProvenance,
            } satisfies InlineSpec;
          }),
        );
        const filtered = specs.filter((s): s is InlineSpec => s !== null);
        if (filtered.length > 0) inlineSpecs = filtered;
      }
    } catch {
      // non-fatal — manifest may not exist yet (generate not yet run)
    }
  }

  // ── Pending decisions (best-effort) ──────────────────────────────────────
  // Active (non-synced) decisions relevant to this task's domains or files.
  // Synced decisions appear via the vector index (domain "decisions") in matchingSpecs.
  interface DecisionSummary {
    id: string;
    title: string;
    status: string;
    affectedDomains: string[];
    provenance: ServedContentProvenance;
    /** Deterministic freshness of the decision against the current graph (spec: code-anchored memory). */
    freshness?: MemoryFreshness;
    /** Set when freshness is `drifted`: do not treat as authoritative without checking. */
    verify?: boolean;
    /**
     * Set when the decision is non-fresh ONLY because its anchored file sits in an
     * explicitly-marked stale region (a budget-exceeded incremental update has not
     * recomputed its topology yet). The code is byte-identical and this self-heals —
     * a "not yet reconciled" signal, not "the code changed" (matches `recall`;
     * fix-transitive-incremental-staleness).
     */
    staleRegion?: boolean;
    staleRegionComposition?: import('../../../types/index.js').StaleRegionComposition;
  }
  let pendingDecisions: DecisionSummary[] | undefined;
  // Decisions whose code anchors are gone — surfaced separately, NEVER as
  // authoritative context (the bullet-proof guarantee). The agent must re-anchor
  // or sync them rather than act on them.
  let staleDecisions: DecisionSummary[] | undefined;
  // Two authoritative memories on the same symbol — flagged, never double-served
  // (add-bitemporal-typed-memory-operations). Computed across the decisions surfaced
  // here plus the task-relevant `remember` notes.
  let unreconciledMemories: UnreconciledGroup[] | undefined;
  // Reverted/superseded intent in scope, surfaced as do-not-repeat warnings
  // (ReversalAwareness). Read from the bitemporal supersession record + decision
  // supersedes links; never re-served as authoritative current context.
  let reversals: Reversal[] | undefined;
  // Notes pushed into the briefing by a matching trigger or `pinned`, with their receipts
  // (change: add-memory-trigger-predicates).
  let memoryInjection: ReturnType<typeof injectionFields> = {};
  // Ids of decisions superseded by another (shared by every authoritative decision
  // surface below — pendingDecisions and governingDecisions — so a superseded decision
  // is never served as current intent on any of them). Populated in the block below.
  let supersededIds: ReadonlySet<string> = new Set<string>();
  if (!lean) try {
    const { loadDecisionStore, INACTIVE_STATUSES } = await import('../../decisions/store.js');
    const store = await loadDecisionStore(absDir);
    const relevantDomainSet = new Set(specDomains.map((s) => s.domain));
    const relevantFileSet = new Set(relevantFiles);
    // A decision superseded by another (and not yet flipped to `rejected` by
    // consolidation — which may never run without an LLM) must never be served as
    // authoritative current context; it surfaces only under `reversals`. Same predicate
    // collectReversals uses, so the two surfaces cannot disagree (ReversalAwareness).
    supersededIds = supersededDecisionIds(store.decisions);
    const active = store.decisions.filter((d) => {
      if (INACTIVE_STATUSES.has(d.status)) return false;
      if (supersededIds.has(d.id)) return false;
      // Surface if it touches a domain or file the orient task identified
      if (d.affectedDomains.some((dom) => relevantDomainSet.has(dom))) return true;
      if (d.affectedFiles.some((f) => relevantFileSet.has(f))) return true;
      // Always surface approved decisions — agent must sync before committing
      if (d.status === 'approved') return true;
      return false;
    });
    // Compute a freshness verdict per decision when the graph is available.
    // Without an edge store we cannot verify, so we surface decisions unannotated
    // rather than falsely flagging them stale.
    const es = llmCtx?.edgeStore;
    const view = es ? makeFreshnessView(es, absDir) : null;
    const contradictionItems: AnchoredItem[] = [];
    if (active.length > 0) {
      const authoritative: DecisionSummary[] = [];
      const stale: DecisionSummary[] = [];
      for (const d of active) {
        const base: DecisionSummary = {
          id: d.id,
          title: d.title,
          status: d.status,
          affectedDomains: d.affectedDomains,
          provenance: decisionContentProvenance(d),
        };
        const anchors = decisionAnchors(d);
        if (view) {
          const f = memoryFreshness(anchors, view);
          base.freshness = f.freshness;
          if (f.freshness === 'drifted') base.verify = true;
          // Label a pure stale-region downgrade honestly (not "the code changed"),
          // consistent with recall (fix-transitive-incremental-staleness).
          if (isStaleRegionOnly(f.verdicts)) {
            base.staleRegion = true;
            base.staleRegionComposition = f.verdicts.find(v => v.staleRegionComposition)?.staleRegionComposition;
          }
          if (f.freshness === 'orphaned') { stale.push(base); continue; }
          contradictionItems.push({ id: d.id, anchors, freshness: f.freshness });
        }
        authoritative.push(base);
      }
      if (authoritative.length > 0) pendingDecisions = authoritative;
      if (stale.length > 0) staleDecisions = stale;
    }
    // Fold in `remember` notes anchored to the files this task touches — or that a
    // surfaced decision governs — so a note↔note or note↔decision contradiction on a
    // relevant symbol is surfaced at the default entry tool. Gated on the graph view.
    const scopeFiles = new Set<string>(relevantFileSet);
    for (const d of active) for (const f of d.affectedFiles) scopeFiles.add(f);
    // Loaded once and reused for both the contradiction fold and the reversal scan.
    // notes.json is committed repo content: an entry OpenLore could not have written is skipped
    // here, once, so no section below can throw on it.
    const memStore = await loadMemoryStore(absDir);
    memStore.memories = memStore.memories.filter(isWellFormedMemory);
    if (view && scopeFiles.size > 0) {
      for (const m of memStore.memories) {
        if (m.invalidatedAt) continue;
        if (!m.anchors.some((a) => scopeFiles.has(a.filePath))) continue;
        const f = memoryFreshness(m.anchors, view);
        contradictionItems.push({ id: m.id, anchors: m.anchors, freshness: f.freshness, invalidated: false });
      }
    }

    // ── Triggered and pinned memories (push, not pull) ───────────────────────
    // Evaluated against the touched set this briefing computed — under a tokenBudget the whole
    // candidate pool, since the budget may add those functions back. Without a graph the anchors
    // cannot be verified, so a note is judged exactly as recall would judge it then. Its own
    // try/catch: a failure here must not take the decision and reversal sections with it. Skipped
    // outright when no live note has a trigger or a pin, so a repo without them pays nothing.
    if (hasPushableMemory(memStore.memories)) try {
      const touchedResults = tokenBudget ? topResults : topResults.slice(0, relevantFunctions.length);
      const injection = await evaluatePushedMemories(absDir, memStore.memories, store.decisions, touchedResults, specDomains, llmCtx, view);
      // A pushed note joins the contradiction check, wherever it is anchored.
      if (view) contradictionItems.push(...injection.authoritative);
      memoryInjection = injectionFields(injection);
    } catch (err) {
      // Non-fatal: the briefing is served without pushed memories, and says so.
      memoryInjection = { injectedMemoriesNote: `Triggered memories could not be evaluated: ${err instanceof Error ? err.message : String(err)}` };
    }

    const groups = findUnreconciled(contradictionItems);
    if (groups.length > 0) unreconciledMemories = groups;

    // ── ReversalAwareness (do-not-repeat) ──────────────────────────────────
    // Reversal scope is the TASK's scope ONLY: files the search surfaced, plus the
    // files of decisions relevant to the task by domain/file. Deliberately NOT
    // `scopeFiles` — that set also absorbs the files of every `approved` decision
    // (the always-surface-for-sync rule), which would leak a reverted decision/
    // memory on an unrelated approved-decision's file into this task.
    const revScopeFiles = new Set<string>(relevantFileSet);
    for (const d of store.decisions) {
      const taskRelevant =
        d.affectedDomains.some((dom) => relevantDomainSet.has(dom)) ||
        d.affectedFiles.some((f) => relevantFileSet.has(f));
      if (taskRelevant) for (const f of d.affectedFiles) revScopeFiles.add(f);
    }
    reversals = collectReversals(memStore.memories, store.decisions, fileScope(revScopeFiles, relevantDomainSet));
  } catch {
    // non-fatal — decisions feature may not be initialised
  }

  // ── Governing decisions (graph-derived, spec-16) ───────────────────────────
  // The `affects`-edge join: decisions that govern the files this task touches,
  // resolved deterministically from the projected decision graph rather than a
  // runtime set-membership scan. Additive alongside pendingDecisions — this field
  // also reports *which* files each decision governs (file-level provenance).
  let governingDecisions:
    | Array<{ id: string; title: string; status: string; governs: string[]; provenance: ServedContentProvenance }>
    | undefined;
  if (!lean) try {
    const es = llmCtx?.edgeStore;
    if (es && relevantFiles.length > 0) {
      // Exclude superseded decisions here too: a retired decision must not be served as
      // an authoritative governing decision either, matching the pendingDecisions filter.
      const govs = es.getDecisionsForFiles(relevantFiles).filter((d) => !supersededIds.has(d.decisionId));
      if (govs.length > 0) {
        governingDecisions = govs.map((d) => ({
          id: d.decisionId,
          title: d.title,
          status: d.status,
          governs: d.affectedFiles,
          provenance: decisionContentProvenance(d),
        }));
      }
    }
  } catch {
    // non-fatal — decision projection is additive
  }

  // ── Provenance (local git/gh, spec-18) ─────────────────────────────────────
  // "Last changed by X in PR #N" for the files this task touches — derived from
  // local git history (and local gh if present). Additive, local-only, no upload.
  //
  // The record's own `provenance` label is the WEAKEST of the strings it carries
  // and can never be `reviewed-corpus`: neither string was reviewed as itself.
  //   - `lastAuthor` is git's `%an`, which any committer sets freely
  //     (`git -c user.name=…`) — `source-derived` at best.
  //   - `lastPrTitle` comes from `gh`, and a PR title stays editable by its author
  //     AFTER the review that merged it, so it is text supplied by another actor
  //     with no review behind it: `foreign-actor`, the same label interference-map
  //     gives gh-derived text.
  // `orient` is the first call of nearly every session, so a `reviewed-corpus`
  // stamp here would launder attacker-authored text into almost every context.
  let provenance:
    | Array<{
        file: string; lastAuthor: string; lastDate?: string; lastPr?: number; lastPrTitle?: string;
        provenance: Extract<ServedContentProvenance, 'source-derived' | 'foreign-actor'>;
      }>
    | undefined;
  if (!lean) try {
    const es = llmCtx?.edgeStore;
    if (es && relevantFiles.length > 0) {
      const records = es.getProvenanceForFiles(relevantFiles);
      if (records.length > 0) {
        provenance = records.slice(0, 10).map((r) => {
          const topPr = r.prs[0];
          return {
            file: r.filePath,
            lastAuthor: r.lastAuthor.name || r.lastAuthor.email,
            ...(r.lastDate ? { lastDate: r.lastDate } : {}),
            ...(topPr ? { lastPr: topPr.number } : {}),
            ...(topPr?.title ? { lastPrTitle: topPr.title } : {}),
            provenance: topPr?.title ? 'foreign-actor' : 'source-derived',
          };
        });
      }
    }
  } catch {
    // non-fatal — provenance is additive and local-only
  }

  // ── Change coupling & volatility (local git, spec-22) ──────────────────────
  // Caution signals mined from git history: "frequently changes with …" surfaces
  // invisible coupling (no import/call edge), "volatility: high" flags risky churn.
  // Additive, advisory — correlation, not a rule.
  let changeCoupling:
    | Array<{ file: string; volatility: 'high' | 'medium' | 'low'; changes: number; frequentlyChangesWith: Array<{ file: string; confidence: number }> }>
    | undefined;
  if (!lean) try {
    const es = llmCtx?.edgeStore;
    if (es && relevantFiles.length > 0) {
      const { volatilityLevel } = await import('../../provenance/change-coupling.js');
      const records = es.getChangeCouplingForFiles(relevantFiles)
        .filter((r) => r.churn > 0 && (volatilityLevel(r.churn) !== 'low' || r.coupledWith.length > 0));
      if (records.length > 0) {
        changeCoupling = records.slice(0, 10).map((r) => ({
          file: r.filePath,
          volatility: volatilityLevel(r.churn),
          changes: r.churn,
          frequentlyChangesWith: r.coupledWith.slice(0, 5).map((c) => ({ file: c.file, confidence: c.confidence })),
        }));
      }
    }
  } catch {
    // non-fatal — change coupling is additive and local-only
  }

  // ── Architecture invariants (spec-23, additive) ─────────────────────────────
  // Only when the repo declares rules AND a relevant file participates in a
  // violation. Fully omitted otherwise — inert by default.
  let architectureViolations: Array<{ from: string; to: string; kind: string; reason: string }> | undefined;
  if (!lean) try {
    const rules = await loadArchitectureRules(absDir);
    if (rules.rules.length > 0 && relevantFiles.length > 0) {
      // Parsed once per version of the artifact, not once per orient.
      // (change: optimize-serving-hot-path-caches)
      const depGraph = await readDependencyGraphOrPartial<DependencyGraphResult>(
        outputDir, 'dependency-graph.json',
      );
      if (depGraph) {
        const norm = (p: string) => p.replace(/\\/g, '/').replace(/^\.\//, '');
        const rels = relevantFiles.map(norm);
        const involvesRelevant = (vf: string) => {
          const b = norm(vf);
          return rels.some(a => a === b || a.endsWith('/' + b) || b.endsWith('/' + a));
        };
        const scoped = scanViolations(depGraph, rules).violations.filter(
          v => involvesRelevant(v.from) || involvesRelevant(v.to),
        );
        if (scoped.length > 0) {
          architectureViolations = scoped.slice(0, 10).map(v => ({
            from: v.from, to: v.to, kind: v.kind, reason: v.reason,
          }));
        }
      }
    }
  } catch {
    // non-fatal — architecture guardrail is additive and opt-in
  }

  // ── Task-scoped landmarks (change: add-structural-landmark-salience) ───────
  // The labeled structural anchors NEAREST the matched functions, ordered by
  // call-distance proximity ONLY (no blended salience). `dead` is omitted — a
  // landmark is a point to navigate toward, not dead code — and the whole block
  // runs in full mode only (lean skips the work).
  const ORIENT_LANDMARK_MAX_DISTANCE = 4;
  const ORIENT_LANDMARK_LIMIT = 6;
  let landmarks: Array<{ id: string; name: string; file: string; distance: number; hops: number; relevance?: number; signals: unknown[] }> | undefined;
  if (!lean && llmCtx?.callGraph) {
    try {
      const cg = llmCtx.callGraph as SerializedCallGraph;
      const { computeLandmarkSignals } = await import('../../analyzer/landmark-signals.js');
      const { buildWeightedAdjacency, weightedBfs } = await import('./graph.js');
      const { personalizedPageRank, mergeUndirected } = await import('../../analyzer/personalized-pagerank.js');
      const { volatilityLevel } = await import('../../provenance/change-coupling.js');

      // volatile from the persisted churn table; dead intentionally omitted.
      const volatilityByFile = new Map<string, { level: 'high' | 'medium'; churn: number; coChangedWith: number }>();
      try {
        for (const v of llmCtx.edgeStore?.getTopVolatile(1000) ?? []) {
          const level = volatilityLevel(v.churn);
          if (level !== 'low') volatilityByFile.set(v.filePath, { level, churn: v.churn, coChangedWith: v.coupledWith?.length ?? 0 });
        }
      } catch { /* no churn data */ }

      const landmarkById = new Map(computeLandmarkSignals(cg, { volatilityByFile }).map(l => [l.id, l]));

      // Seeds = the matched functions, mapped to node ids.
      const idsByNameFile = new Map<string, string[]>();
      for (const n of cg.nodes) {
        const key = `${n.filePath}\0${n.name}`;
        const arr = idsByNameFile.get(key);
        if (arr) arr.push(n.id); else idsByNameFile.set(key, [n.id]);
      }
      const seedIds = relevantFunctions.flatMap(f => idsByNameFile.get(`${f.filePath}\0${f.name}`) ?? []);
      const seedSet = new Set(seedIds);

      if (seedIds.length > 0 && landmarkById.size > 0) {
        // Undirected weighted adjacency: a nearby caller OR callee is "near".
        const { forward, backward } = buildWeightedAdjacency(cg);
        const undirected = mergeUndirected(forward, backward);
        // Module code is not a function: two functions one file's top-level code calls are not
        // neighbours of each other, so the walk never passes through a module caller.
        const moduleIds = new Set(cg.nodes.filter(isModuleCaller).map(n => n.id));
        for (const id of moduleIds) undirected.delete(id);
        for (const [k, arr] of undirected) undirected.set(k, arr.filter(e => !moduleIds.has(e.to)));
        // Default: order the task's nearby structural anchors by call-distance proximity.
        // Opt-in pagerank mode: order the SAME candidates by query-conditioned connectivity
        // (personalized PageRank seeded on the matched functions) over the same bounded
        // neighbourhood — multi-path relevance, not just nearest distance. Default is unchanged.
        const reach = weightedBfs(seedIds, undirected, ORIENT_LANDMARK_MAX_DISTANCE);
        const candidates = [...reach.entries()]
          .filter(([id]) => !seedSet.has(id) && landmarkById.has(id));
        const scores = rankBy === 'pagerank'
          ? personalizedPageRank(undirected, seedIds, reach.keys())
          : undefined;
        const ranked = candidates
          .map(([id, r]) => ({ lm: landmarkById.get(id)!, distance: r.distance, hops: r.hops, relevance: scores?.get(id) ?? 0 }))
          .sort((a, b) => scores
            ? (b.relevance - a.relevance || a.lm.id.localeCompare(b.lm.id))
            : (a.distance - b.distance || a.lm.id.localeCompare(b.lm.id)))
          .slice(0, ORIENT_LANDMARK_LIMIT);
        if (ranked.length > 0) {
          landmarks = ranked.map(({ lm, distance, hops, relevance }) => ({
            id: lm.id, name: lm.name, file: relative(absDir, resolve(absDir, lm.filePath)).replace(/\\/g, '/'), distance, hops,
            ...(scores ? { relevance: Math.round(relevance * 1e6) / 1e6 } : {}),
            signals: lm.signals,
          }));
        }
      }
    } catch { /* landmarks are additive — never fail orient over them */ }
  }

  // ── Suggested tools (portable discovery for non-Claude Code clients) ─────
  // Derived from what orient already knows — no extra I/O.
  const _suggested: string[] = emptyResult ? ['search_code', 'get_map'] : ['record_decision'];
  if (architectureViolations !== undefined) _suggested.push('check_architecture');
  if (relevantFunctions.some(f => f.isHub)) _suggested.push('analyze_impact');
  if (insertionPoints.length > 0) _suggested.push('get_subgraph');
  if (specDomains.length > 0) _suggested.push('get_spec');
  // Landmarks already surface the task's structural anchors; suggest get_landmarks
  // when the matches are themselves anchors, so the agent can pull the whole set.
  if (landmarks !== undefined && landmarks.length > 0) _suggested.push('get_landmarks');
  const _taskLow = task.toLowerCase();
  if (/\b(debug|trace|flow|path|reach|call.?chain)\b/.test(_taskLow)) _suggested.push('trace_execution_path');
  // Goal-conditioned routing: "how does A get to B", by name/role/landmark.
  if (/\b(path|route|reach|get from|how does|connect|flow (in|to|from))\b/.test(_taskLow)) _suggested.push('find_path');
  // Coarse-to-fine orientation: the lay of the land and where regions connect.
  if (/\b(architect|overview|structure|lay of the land|map|navigat|regions?|modules?|organi[sz])\b/.test(_taskLow)) _suggested.push('get_map');
  if (/\b(schema|database|db|model|table|entity|migration)\b/.test(_taskLow)) _suggested.push('get_schema_inventory');
  if (/\b(route|endpoint|api|http|rest|request|handler)\b/.test(_taskLow)) _suggested.push('get_route_inventory');
  if (/\b(test|coverage|spec.?driven)\b/.test(_taskLow)) _suggested.push('get_test_coverage');
  if (/\b(duplicate|clone|similar|refactor)\b/.test(_taskLow)) _suggested.push('get_duplicate_report');
  if (/\b(cluster|community|coupled|group)\b/.test(_taskLow)) _suggested.push('get_cluster');
  // Spec drift needs an OpenSpec corpus; with none the tool answers "not assessed", which is a
  // wasted call (change: spec-framework-neutrality, task 12.3).
  if (!emptyResult && specCount > 0) _suggested.push('check_spec_drift');
  const _seen = new Set<string>();
  // `suggestedTools` is a CALL LIST: an entry this process does not serve is a wasted turn.
  const suggestedTools = _suggested
    .filter(t => (_seen.has(t) ? false : (_seen.add(t), true)))
    .filter(toolIsWired);

  // ── Next steps ────────────────────────────────────────────────────────────
  const nextSteps: string[] = [];
  if (emptyResult) {
    const near = emptyResult.nearTokens[0];
    const searchTerms = near?.indexedTokens.join(' OR ')
      || emptyResult.missedTokens.join(' ')
      || task;
    nextSteps.push(toolIsWired('search_code')
      ? `Call search_code with identifier-style terms such as "${searchTerms}"`
      : `Search the code for identifier-style terms such as "${searchTerms}"`);
    if (toolIsWired('get_map')) nextSteps.push('Call get_map to inspect the repository structure and choose a concrete symbol');
    if (near) {
      nextSteps.push(
        `Near-token receipt: "${near.queryToken}" did not match; indexed identifiers include ${near.indexedTokens.map(token => `"${token}"`).join(', ')}`,
      );
    }
  } else {
    // Named only when this process serves it. The default `substrate` preset does not, and an
    // agent that followed the old unconditional advice got "Tool \"record_decision\" is not
    // available in the active preset" — in the same session where install had promised the
    // guidance names only wired tools (change: fix-orient-guidance-preset).
    nextSteps.push(toolIsWired('record_decision')
      ? 'Before making an architectural choice, call record_decision(title, rationale, consequences, affectedFiles) to document it'
      : 'Before making an architectural choice, record it with `openlore decisions record --title "…" --rationale "…"` (the record_decision tool is not in the wired preset)');
  }
  if (!emptyResult && insertionPoints.length > 0 && toolIsWired('get_subgraph')) {
    nextSteps.push(
      `Call get_subgraph("${insertionPoints[0].name}") to trace the call neighbourhood`,
    );
  }
  if (!emptyResult && specDomains.length > 0) {
    const domain = specDomains[0].domain;
    const hint = !toolIsWired('get_spec')
      ? `Read the spec before writing code: ${specDomains[0].specFile} (the get_spec tool is not in the wired preset)`
      : inlineSpecs
        ? `Domain purposes included in inlineSpecs — call get_spec("${domain}") for requirements and implementation details`
        : `Call get_spec("${domain}") to read the full spec before writing code`;
    nextSteps.push(hint);
  }
  if (!emptyResult && specCount > 0) {
    nextSteps.push(toolIsWired('check_spec_drift')
      ? 'After implementing, run check_spec_drift to verify the code matches the spec'
      : 'After implementing, run `openlore drift` to verify the code matches the spec (the check_spec_drift tool is not in the wired preset)');
  }

  // Signal when the graph index is unavailable (e.g. wiped by a version upgrade and
  // not yet re-analyzed): call paths, provenance, decisions, and change-coupling all
  // depend on it, so flag it rather than silently returning a thinner result.
  const graphIndexStale = relevantFunctions.length > 0 && !llmCtx?.edgeStore;

  // ── Behavioral hotspots (observe → memory) ────────────────────────────────
  // If observe-mode telemetry has identified destabilization-prone regions and the task's
  // files fall in one of them, surface it at orientation time so the agent arrives forewarned
  // — the inverse of a real-time panic nudge. Fail-open, enrichment-only (omitted in lean
  // mode), and gated on panic mode != 'off' (a pre-existing artifact must not leak when the
  // panic subsystem is disabled). Contextual: only hotspots intersecting relevantFiles.
  let behavioralHotspots:
    | Array<{ module: string; events: number; maxDepth: number; labels: string[] }>
    | undefined;
  if (!lean) {
    try {
      if ((cfg?.panicResponse?.mode ?? 'off') !== 'off') {
        const report = readHotspotArtifact(outputDir);
        if (report && report.hotspots.length > 0 && relevantFiles.length > 0) {
          const roots = getSourceRoots(absDir);
          const taskModules = new Set(
            relevantFiles.map(f => moduleFromPath(f, roots)).filter((m): m is string => m !== null),
          );
          // Only surface hotspots that crossed a threshold (carry a label) — an unlabeled
          // module with a stray event is noise, not a destabilization signal worth a heads-up.
          const hits = hotspotsForModules(report, taskModules).filter(h => h.labels.length > 0).slice(0, 5);
          if (hits.length > 0) {
            behavioralHotspots = hits.map(h => ({
              module: h.module,
              events: h.events,
              maxDepth: h.max_depth,
              labels: h.labels,
            }));
          }
        }
      }
    } catch {
      // fail-open: orient must never break on the optional memory signal
    }
  }

  // ── Local house style for the touched region (change: add-codebase-style-fingerprint) ──
  // So an agent that never calls get_style_fingerprint still arrives knowing the dominant idioms
  // of the area it is about to edit. Drawn from the SAME computed fingerprint, obeying the SAME
  // evidence floor + enforcement-awareness (compactIdiomSummary omits null/enforced idioms).
  // Bounded (≤4 idioms), region-scoped where the region has strong evidence, else repo-scoped for
  // the touched language. Additive + fail-open — orient never breaks on it.
  let regionStyle:
    | { scope: 'region' | 'repository'; language: string; communityId?: string; dominantIdioms: string[] }
    | undefined;
  if (!lean && relevantFunctions.length > 0) {
    try {
      // Cached against the artifact's stamp — a non-lean orient re-read and re-parsed
      // this file on every call. (change: optimize-serving-hot-path-caches)
      const fp = await readJsonArtifactCached(
        join(outputDir, ARTIFACT_STYLE_FINGERPRINT), 'raw', (parsed) => (parsed ?? null) as StyleFingerprint | null,
      );
      if (fp && Array.isArray(fp.byLanguage)) {
        // Dominant supported language among the matched functions.
        const langCounts = new Map<string, number>();
        for (const f of relevantFunctions) {
          if (f.language && STYLE_FINGERPRINT_LANGUAGES.has(f.language)) {
            langCounts.set(f.language, (langCounts.get(f.language) ?? 0) + 1);
          }
        }
        const lang = [...langCounts.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0]?.[0];
        if (lang) {
          // Prefer the region of the top-matched function's file; fall back to the repo profile.
          const regionId = fp.fileRegions?.[relevantFunctions[0].filePath];
          let profile: LanguageProfile | undefined;
          let scope: 'region' | 'repository' = 'repository';
          let communityId: string | undefined;
          if (regionId) {
            const region = fp.regions.find(r => r.communityId === regionId);
            const lp = region?.byLanguage.find(p => p.language === lang);
            if (lp) { profile = lp; scope = 'region'; communityId = regionId; }
          }
          if (!profile) profile = fp.byLanguage.find(p => p.language === lang);
          const dominantIdioms = profile ? compactIdiomSummary(profile) : [];
          if (dominantIdioms.length > 0) {
            regionStyle = { scope, language: lang, ...(communityId ? { communityId } : {}), dominantIdioms };
          }
        }
      }
    } catch {
      // additive enrichment — never fail orient over the style summary
    }
  }

  // ── The OpenAPI contract of route handlers in scope (change: add-contract-graph-projection) ──
  // An agent editing a handler sees, unasked, the operation it serves and what that declares.
  // Read only when a file in scope has an indexed route. Additive + fail-open.
  let contracts: import('../contract/contract-briefing.js').ContractBriefing | undefined;
  if (!lean && relevantFunctions.length > 0) {
    try {
      const { contractsForFiles } = await import('../contract/contract-briefing.js');
      contracts = await contractsForFiles(absDir, [...new Set(relevantFunctions.map(f => f.filePath))], relevantFunctions.map(f => f.name));
    } catch { /* never fail orient over the contract summary */ }
  }

  // ── The infrastructure a handler in scope depends on (change: add-iac-deploy-binding-commands) ──
  // The resource that runs it, and the sites that set the env vars it reads. The env scan runs
  // only when a function in scope actually reads one, so a non-handler task pays nothing.
  let infrastructure: import('./deploy-briefing.js').InfrastructureBriefing | undefined;
  if (!lean && relevantFunctions.length > 0 && llmCtx?.callGraph) {
    try {
      const { infrastructureForFunctions } = await import('./deploy-briefing.js');
      infrastructure = await infrastructureForFunctions(absDir, llmCtx.callGraph as SerializedCallGraph, relevantFunctions.map(f => ({ name: f.name, filePath: f.filePath })));
    } catch { /* never fail orient over the infrastructure summary */ }
  }

  // ReadyOrHonestFirstUse (change: make-index-self-healing): distinguish *repairing*
  // from *absent* (the not-ready result above) and plain *stale*. readCachedContext,
  // awaited above, fires the background repair for a stale/mismatched index; surface
  // its in-progress marker so an agent can proceed on this disclosed-stale answer or
  // retry after the rebuild. Absent when no repair is running (a fresh index).
  const indexRepair = repairStatusFor(absDir);

  // Parse-health boundary (change: add-parse-health-boundary-disclosure): if any file this orient
  // surfaced parsed with errors, disclose that its symbols/edges are a lower bound rather than
  // letting the agent read the missing symbols as genuinely absent. Absent on a clean repo.
  // `repoWide`: the per-file half of this boundary is scoped to the files orient SURFACED, so it
  // can never fire for the worst case — a file that produced zero symbols never surfaces.
  const parseHealthNote = parseHealthBoundary(parseHealth.report, relevantFiles, {
    repoWide: opts.repoWideParseHealth !== false,
    artifactUnreadable: parseHealth.artifactUnreadable,
  });

  // Generated-file guard (change: add-generated-file-guard): mark the files in scope that are
  // generated or vendored, with the literal source and regenerate command, so an agent edits the
  // source instead of output the next generator run erases. Full mode only: the lean prompt-hook
  // path renders none of it. The budget-held-back files are classified too, so a file the budget
  // fit adds keeps its mark. Best-effort; absent when none are.
  let generatedByFile = new Map<string, GeneratedFileFact>();
  if (!lean) {
    try {
      generatedByFile = (await classifyGeneratedFiles(absDir, [...relevantFiles, ...extraPairs.map(p => p.fn.filePath)])).facts;
    } catch {
      // additive enrichment — never fail orient over the generated-file marks
    }
  }
  const generatedFiles = generatedFilesFor(relevantFiles, generatedByFile);

  // Minimal-sufficient navigation core — always returned (Spec 27).
  const core = {
    task,
    searchMode,
    retrievalMode,
    ...(parseHealthNote ? { parseHealth: parseHealthNote } : {}),
    ...(graphIndexStale
      ? { graphIndexNote: 'Graph index unavailable — call paths, provenance, decisions, and change-coupling are omitted. Run analyze_codebase to (re)build it (a version upgrade resets the graph index until the next analyze).' }
      : {}),
    ...(indexRepair
      ? { indexRepair: {
          inProgress: true as const,
          reason: indexRepair.reason,
          note: repairDisclosureText(indexRepair.reason),
        } }
      : {}),
    relevantFiles,
    ...(generatedFiles.length ? { generatedFiles } : {}),
    relevantFunctions,
    coverage,
    ...(emptyResult ? { emptyResult } : {}),
    ...openedFolders,
    specDomains,
    callPaths,
    suggestedTools,
    servedContentProvenance: {
      relevantFiles: analysisProvenance,
      relevantFunctions: analysisProvenance,
      specDomains: specProvenance,
      callPaths: analysisProvenance,
    },
  };

  // Lean mode (Spec 27): return the navigation core only. The enrichment blocks
  // below are pure overhead on a shallow "who calls X" lookup and each is one
  // exact `expand` handle or one dedicated tool call away — so we trim bytes per
  // turn without forcing a follow-up round-trip. The rich default is unchanged.
  /** Lean mode's opt-in push: the same evaluation as the full briefing, best-effort and disclosed. */
  async function leanMemoryInjection(): Promise<ReturnType<typeof injectionFields>> {
    try {
      const memories = (await loadMemoryStore(absDir)).memories.filter(isWellFormedMemory);
      if (!hasPushableMemory(memories)) return {};
      const { loadDecisionStore } = await import('../../decisions/store.js');
      const { decisions } = await loadDecisionStore(absDir);
      const es = llmCtx?.edgeStore;
      const view = es ? makeFreshnessView(es, absDir) : null;
      return injectionFields(await evaluatePushedMemories(absDir, memories, decisions, topResults.slice(0, relevantFunctions.length), specDomains, llmCtx, view));
    } catch (err) {
      return { injectedMemoriesNote: `Triggered memories could not be evaluated: ${err instanceof Error ? err.message : String(err)}` };
    }
  }

  const extras = extraPairs;
  if (lean) {
    const leanPayload = { ...core, lean: true, ...(opts.pushMemories ? await leanMemoryInjection() : {}) };
    return tokenBudget
      ? fitOrientToBudget(absDir, leanPayload, tokenBudget, extras, llmCtx)
      : withIndexStaleness(absDir, leanPayload, llmCtx);
  }

  const result = {
    ...core,
    ...(specLinkedFunctions.length > 0 ? { specLinkedFunctions } : {}),
    ...(inlineSpecs !== undefined ? { inlineSpecs } : {}),
    insertionPoints,
    ...(matchingSpecs !== undefined ? { matchingSpecs } : {}),
    ...(pendingDecisions !== undefined ? { pendingDecisions } : {}),
    ...(staleDecisions !== undefined ? { staleDecisions } : {}),
    ...(unreconciledMemories !== undefined ? { unreconciledMemories } : {}),
    ...(reversals !== undefined ? { reversals } : {}),
    ...memoryInjection,
    ...(governingDecisions !== undefined ? { governingDecisions } : {}),
    ...(provenance !== undefined ? { provenance } : {}),
    ...(changeCoupling !== undefined ? { changeCoupling } : {}),
    ...(architectureViolations !== undefined ? { architectureViolations } : {}),
    ...(landmarks !== undefined ? { landmarks } : {}),
    ...(behavioralHotspots !== undefined ? { behavioralHotspots } : {}),
    ...(regionStyle !== undefined ? { regionStyle } : {}),
    ...(specLinkage ? { specLinkage } : {}),
    ...(specSources ? { specSources } : {}),
    ...(adrMatch.items.length ? { adrItems: adrMatch.items } : {}),
    ...(adrMatch.total > adrMatch.items.length ? { adrItemsMatched: adrMatch.total } : {}),
    ...(specItemMatch.items.length ? { specItems: specItemMatch.items } : {}),
    ...(specItemMatch.total > specItemMatch.items.length ? { specItemsMatched: specItemMatch.total } : {}),
    ...(sourcesUnread.length ? { notAssessed: sourcesUnread } : {}),
    ...(contracts !== undefined ? { contracts } : {}),
    ...(infrastructure !== undefined ? { infrastructure } : {}),
    nextSteps,
  };
  return tokenBudget
    ? fitOrientToBudget(absDir, result, tokenBudget, extras, llmCtx, generatedByFile)
    : withIndexStaleness(absDir, result, llmCtx);
}

/** The generated-file marks for `files`, in their order; empty when none is generated. */
function generatedFilesFor(files: readonly string[], byFile: ReadonlyMap<string, GeneratedFileFact>): GeneratedFileFact[] {
  return files.map(f => byFile.get(f)).filter((f): f is GeneratedFileFact => f !== undefined);
}

/**
 * Evaluate memory triggers and pins against the functions a briefing touched (change:
 * add-memory-trigger-predicates). Shared by the full briefing and by lean mode's opt-in push.
 * Without a graph view the anchors cannot be verified, so a note is judged as recall judges it then.
 */
async function evaluatePushedMemories(
  absDir: string,
  memories: AnchoredMemory[],
  decisions: PendingDecision[],
  touchedResults: Array<{ record: { id: string; name: string; filePath: string; className?: string } }>,
  specDomains: Array<{ domain: string }>,
  llmCtx: Awaited<ReturnType<typeof readCachedContext>>,
  view: GraphFreshnessView | null,
): Promise<MemoryInjection> {
  const touchedSymbols = touchedResults.map((r) => ({
    id: r.record.id,
    name: r.record.name,
    ...(r.record.className ? { className: r.record.className } : {}),
  }));
  const touchedFiles = [...new Set(touchedResults.map((r) => r.record.filePath))];
  const fileDomains = hasSpecDomainTrigger(memories) ? await specDomainsForFiles(absDir, touchedFiles) : [];
  const domains = fileDomains === undefined
    ? (specDomains.length > 0 ? specDomains.map((d) => d.domain) : undefined)
    : [...new Set([...fileDomains, ...specDomains.map((d) => d.domain)])].sort();
  const touched = { files: touchedFiles, symbols: touchedSymbols, domains };
  const cg = llmCtx?.callGraph as SerializedCallGraph | undefined;
  const hops = maxTriggerHops(memories);
  const probe = cg && hops > 0
    ? makeHopProbe(messageFreeTraversalIndexFor(cg, await loadTraversalIndex(absDir, cg)), touchedSymbols, hops)
    : undefined;
  return selectInjectedMemories(memories, touched, view ?? UNVERIFIABLE_VIEW, {
    includePinned: true, probe, retirement: buildRetirementGraph(decisions), graphUnavailable: !view, decisions,
  });
}

/**
 * Sections trimmed when the top-`limit` answer itself exceeds a `tokenBudget`, most peripheral first;
 * each is drained before the next is touched, always from its lowest-ranked end. A call path is kept
 * exactly when its function is. Triggered and pinned memories are trimmed from their pinned end, and the
 * receipt counts them (change: add-memory-trigger-predicates). Never trimmed: governance context (pending, stale, reversed, and
 * governing decisions, unreconciled memories), architecture violations, matching specs (they carry
 * synced decisions), the file scope the answer was computed for, and next steps.
 */
const ORIENT_BUDGET_TRIM_ORDER = [
  'infrastructure', 'contracts', 'behavioralHotspots', 'landmarks', 'changeCoupling', 'specLinkedFunctions', 'inlineSpecs',
  'insertionPoints', 'staleTriggeredMemories', 'injectedMemories', 'specDomains', 'relevantFunctions',
] as const;

/** Estimated tokens of a payload as it is sent: pretty-printed JSON, as the MCP server and `--json` emit. */
function servedTokens(value: unknown): number {
  return estimateTokens(JSON.stringify(value, null, 2));
}

/**
 * Fit an orient payload to `tokenBudget` (change: refine-orient-context-budgeting).
 *
 * The payload is the top-`limit` answer, computed exactly as without a budget. When it fits (with its
 * receipt), functions ranked past `limit` (each with its call path) are added while the budget still
 * allows, so a budget at least the size of the default answer and its receipt never returns less than it. When it does not fit, whole
 * lowest-ranked entries are dropped in {@link ORIENT_BUDGET_TRIM_ORDER}, keeping at least one function.
 * Costs are measured on the sent rendering, including the index-staleness note and the `budget` receipt.
 */
async function fitOrientToBudget(
  absDir: string,
  payload: Record<string, unknown> & { relevantFunctions: OrientFunction[]; relevantFiles: string[]; callPaths: OrientCallPath[] },
  tokenBudget: number,
  extras: Array<{ fn: OrientFunction; path: OrientCallPath }>,
  llmCtx: Awaited<ReturnType<typeof readCachedContext>>,
  generatedByFile: ReadonlyMap<string, GeneratedFileFact> = new Map(),
): Promise<Record<string, unknown>> {
  // The final response with its receipt settled: `estimatedTokens` is the size of exactly this rendering,
  // so every candidate is measured as it would be sent.
  const finish = (body: Record<string, unknown>, receipt: Record<string, unknown>) => {
    let estimatedTokens = servedTokens({ ...body, budget: { tokenBudget, ...receipt, estimatedTokens: 0, fits: false } });
    let final = { ...body, budget: { tokenBudget, ...receipt, estimatedTokens, fits: estimatedTokens <= tokenBudget } };
    for (let settle = 0; settle < 4; settle++) {
      const actual = servedTokens(final);
      if (actual === estimatedTokens) break;
      estimatedTokens = actual;
      final = { ...body, budget: { tokenBudget, ...receipt, estimatedTokens, fits: estimatedTokens <= tokenBudget } };
    }
    return final;
  };
  const fitsBudget = (final: Record<string, unknown>) => servedTokens(final) <= tokenBudget;

  const base = await withIndexStaleness(absDir, payload, llmCtx);
  const baseFinal = finish(base, {});
  if (fitsBudget(baseFinal)) {
    const extend = (count: number) => {
      const added = extras.slice(0, count);
      const relevantFiles = [...new Set([...payload.relevantFiles, ...added.map(pair => pair.fn.filePath)])];
      const generatedFiles = generatedFilesFor(relevantFiles, generatedByFile);
      return {
        ...payload,
        ...(generatedFiles.length ? { generatedFiles } : {}),
        relevantFiles,
        relevantFunctions: [...payload.relevantFunctions, ...added.map(pair => pair.fn)],
        callPaths: [...payload.callPaths, ...added.map(pair => pair.path)],
      };
    };
    const receiptFor = (count: number): Record<string, unknown> => (count > 0 ? { addedBeyondLimit: count } : {});
    // Measured without the staleness note for the added files (it only grows), then confirmed with it.
    let lo = 0;
    let hi = extras.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (fitsBudget(finish(extend(mid), receiptFor(mid)))) lo = mid;
      else hi = mid - 1;
    }
    for (let count = lo; count > 0; count--) {
      const final = finish(await withIndexStaleness(absDir, extend(count), llmCtx), receiptFor(count));
      if (fitsBudget(final)) return final;
    }
    return baseFinal;
  }

  // Call profiles go first, lowest-ranked function first: they describe how a function is called,
  // which no other section depends on (change: add-call-site-usage-profile).
  let slim = base as typeof base & { relevantFunctions: OrientFunction[] };
  let profilesCut = 0;
  for (let i = slim.relevantFunctions.length - 1; i >= 0; i--) {
    if (!slim.relevantFunctions[i].callProfile) continue;
    const relevantFunctions = slim.relevantFunctions.map((f, at) => {
      if (at !== i) return f;
      const rest = { ...f };
      delete rest.callProfile;
      return rest;
    });
    slim = { ...slim, relevantFunctions };
    profilesCut++;
    const cut = finish(slim, { omitted: { callProfile: profilesCut } });
    if (fitsBudget(cut)) return cut;
  }

  const fit = fitPayloadToBudget(slim, tokenBudget, ORIENT_BUDGET_TRIM_ORDER, { relevantFunctions: 1 }, (trimmed, omitted) => {
    const kept = (trimmed.relevantFunctions as OrientFunction[]).length;
    const receipt: Record<string, number> = { ...(profilesCut > 0 ? { callProfile: profilesCut } : {}), ...omitted };
    const allPaths = (trimmed.callPaths ?? []) as OrientCallPath[];
    // Functions and call paths share positions, so the paths of dropped functions drop with them.
    const callPaths = allPaths.slice(0, kept);
    if (allPaths.length > callPaths.length) receipt.callPaths = allPaths.length - callPaths.length;
    const droppedFunctions = omitted.relevantFunctions ?? 0;
    // A fully trimmed pushed-memory list reads as "none fired" only when absent; the receipt counts it.
    for (const key of ['injectedMemories', 'staleTriggeredMemories'] as const) {
      if (Array.isArray(trimmed[key]) && (trimmed[key] as unknown[]).length === 0) delete trimmed[key];
    }
    // The note's item sentences describe the lists as trimmed, never items that were cut.
    if (typeof trimmed.injectedMemoriesNote === 'string') {
      const note = reconcileInjectionNote(
        trimmed.injectedMemoriesNote,
        trimmed.injectedMemories as InjectedMemory[] | undefined,
        trimmed.staleTriggeredMemories as StaleTriggeredMemory[] | undefined,
      );
      if (note) trimmed.injectedMemoriesNote = note;
      else delete trimmed.injectedMemoriesNote;
    }
    return finish({
      ...trimmed,
      callPaths,
      ...(droppedFunctions > 0
        ? { relevantFunctionsOmitted: omissionNote(droppedFunctions, 'raise tokenBudget, or call search_code; relevantFiles still lists every file this answer covers') }
        : {}),
    }, Object.keys(receipt).length > 0 ? { omitted: receipt } : {});
  }, servedTokens);
  return fit.payload;
}

// ============================================================================
// HELPERS
// ============================================================================

/**
 * Condense a spec to its ## Purpose paragraph only (~50-150 chars).
 * dependsOn/calledBy are already in the InlineSpec manifest fields.
 * Full requirements are available via get_spec.
 */
function condenseSpec(content: string): string {
  const lines = content.split('\n');
  const purposeStart = lines.findIndex(l => /^## Purpose\s*$/.test(l));
  if (purposeStart === -1) return '';
  let i = purposeStart + 1;
  while (i < lines.length && lines[i].trim() === '') i++;
  const out: string[] = [];
  while (i < lines.length && lines[i].trim() !== '' && !lines[i].startsWith('#')) {
    out.push(lines[i++]);
  }
  return out.join('\n').trim().replace(/^\[PARTIAL SPEC[^\]]*\]\s*/i, '');
}
