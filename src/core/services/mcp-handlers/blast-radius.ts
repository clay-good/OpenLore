/**
 * Pre-flight blast-radius guard (change: add-preflight-blast-radius-guard).
 *
 * "Before I commit this diff, what does it actually touch?" The expensive
 * mistakes — changing a hub 58 callers depend on, orphaning a decision anchored
 * to a symbol you deleted, making a spec stale — are all knowable *before* the
 * edit, deterministically, from analyses OpenLore already computes. They just
 * are not surfaced at the moment they would prevent the mistake.
 *
 * This handler is PURE ORCHESTRATION: it composes existing deterministic
 * analyses — `analyze_impact` (callers / layers / hubs), `select_tests` (the
 * tests to run), and `check_spec_drift` (which already folds in anchored-memory
 * and ADR drift) over the diff returned by `getChangedFiles`. It adds no new
 * structural computation and runs no LLM (north star `c6d1ad07`). The result is
 * a single conclusion-shaped briefing — counts and named risks — never a graph.
 *
 * It is advisory by definition: the briefing informs, the agent acts. The
 * non-blocking git hook and opt-in blocking live in `cli/commands/blast-radius.ts`.
 */

import type { ChangedFile } from '../../../types/index.js';
import { guardDiff, type DiffGuardResult, type GeneratedFileFact } from '../generated-file-guard.js';
import {
  checkPhantomReferences, phantomReferenceFacts,
  type PhantomReferenceFact, type PhantomReferenceResult,
} from '../phantom-references.js';
import { validateDirectory, readCachedContext, diagnoseIndexUnservable } from './utils.js';
import { loadMemoryStore } from '../../decisions/memory-store.js';
import { loadDecisionStore } from '../../decisions/store.js';
import { buildRetirementGraph } from './stale-decision-reference.js';
import { makeFreshnessView } from '../../decisions/anchor-adapter.js';
import { loadTraversalIndex, messageFreeTraversalIndexFor } from './traversal.js';
import {
  hasPushableMemory, hasSpecDomainTrigger, injectionFields, makeHopProbe, maxTriggerHops, selectInjectedMemories, specDomainsForFiles, UNVERIFIABLE_VIEW,
  type InjectedMemory, type StaleTriggeredMemory,
} from './memory-triggers.js';
import { seedsFromFiles, handleSelectTests, narrowToChangedSymbols, MAX_EVIDENCE_SYMBOLS, type SymbolEvidenceSummary, type TestEvidence } from './test-impact.js';
import type { EvidenceClass } from '../../analyzer/test-evidence.js';
import {
  carriedCaveat,
  granularityCaveat,
  importsAddedCaveat,
  noChangeClaim,
  provenNeutralClaim,
  seededUnchangedCaveat,
  type ChangeGranularityReceipt,
  type DiffEntry,
} from '../symbol-changed-set.js';
import { handleAnalyzeImpact } from './graph.js';
import { handleCheckSpecDrift } from './analysis.js';
import { NO_SPEC_SOURCE } from '../../spec-sources/state.js';
import { NO_CODE_ANCHORS } from '../../spec-sources/anchor-state.js';
import { assembleBoundary, computeStaleness, crossingsFromBasis, reconcileCompleteness, type EdgeBasis } from './confidence-boundary.js';

/**
 * A basis's per-rule synthesized-edge counts, or undefined when none. A rule name that is not
 * rule-shaped (the basis comes from a repository-controlled artifact) counts as `synthesized`
 * rather than vanishing, so a closure that relied on such an edge never reads as complete.
 */
function synthesizedByRule(basis: EdgeBasis | undefined): Record<string, number> | undefined {
  const out: Record<string, number> = {};
  for (const [rule, n] of Object.entries(basis?.synthesizedByRule ?? {})) {
    if (!Number.isSafeInteger(n) || n <= 0) continue;
    const key = /^[a-z][a-z0-9-]{0,63}$/.test(rule) ? rule : 'synthesized';
    out[key] = (out[key] ?? 0) + n;
  }
  return Object.keys(out).length ? out : undefined;
}

/**
 * The boundary an ambiguous name's `analyze_impact` envelope carries. It covers EVERY match's
 * closure, so it can only feed the briefing-level crossings, never one match's label.
 */
function envelopeBasis(raw: unknown): EdgeBasis | undefined {
  if (raw === null || typeof raw !== 'object' || !('matches' in (raw as Record<string, unknown>))) return undefined;
  return (raw as { confidenceBoundary?: { basis?: EdgeBasis } }).confidenceBoundary?.basis;
}
import {
  loadDynamicBoundaryReport,
  dynamicBoundaryCrossing,
} from './dynamic-boundary-disclosure.js';
import type { ConfidenceBoundary } from './confidence-boundary.js';
import type { SerializedCallGraph } from '../../analyzer/call-graph.js';
import type { DriftIssue, DriftResult } from '../../../types/index.js';
import { specCorpusContentProvenance, type ServedContentProvenance } from '../served-content.js';
import { withIndexStaleness } from './index-staleness.js';
import { loadCodeowners } from '../../analyzer/codeowners.js';
import { computeLandmarkSignals } from '../../analyzer/landmark-signals.js';
import { buildOwnership, type OwnershipEvidence } from '../ownership-evidence.js';
import { readOpenLoreConfig } from '../config-manager.js';
import { classifyFindings, effectivePolicy } from './enforcement-policy.js';

/** How many of the highest-fan-in changed symbols to run impact analysis on.
 * A briefing, not an audit: the riskiest symbols dominate the blast radius, and
 * bounding the work keeps a pre-commit hook fast. Truncation is reported, never
 * silent (mcp-quality: no-silent-truncation). */
const DEFAULT_MAX_SYMBOLS = 12;
/** Test files listed in `tests.files`; more are counted in `capped`, never dropped silently. */
const MAX_TEST_FILES = 200;

export interface BlastRadiusInput {
  directory: string;
  /** Git ref to diff the working tree against. Default `HEAD` (uncommitted changes). */
  baseRef?: string;
  /** Impact-analysis traversal depth (forwarded to analyze_impact). Default 2. */
  depth?: number;
  /** Cap on the number of changed symbols analyzed for impact. Default 12. */
  maxSymbols?: number;
  /**
   * Opt into cross-repo (federation) scope: also evaluate consumer repos that reach a
   * call site of a changed published symbol. Forwarded verbatim to the composed
   * `select_tests`. (change: add-multi-repo-federation)
   */
  federation?: boolean;
  /** Restrict the federation scope to these registry repo names (default: all). */
  federationRepos?: string[];
}

// `unassessed`: analyze_impact found no caller but cannot rule one out (change:
// fix-unproven-absence-verdicts). It ranks with `high`, so the symbol is read, not skipped.
type RiskLevel = 'low' | 'medium' | 'high' | 'critical' | 'unassessed';
const RISK_RANK: Record<RiskLevel, number> = { low: 1, medium: 2, high: 3, unassessed: 3, critical: 4 };

/** Per-symbol slice of the briefing (the riskiest changed symbols). */
interface SymbolRisk {
  symbol: string;
  file: string;
  riskLevel: RiskLevel;
  affectedCallers: number;
  /**
   * Edges in this symbol's impact closure recovered by a synthesis rule rather than direct
   * resolution, by rule — a message or event hop counted in `affectedCallers` is not a call
   * (change: label-synthesized-hops). Absent when the closure is all directly resolved.
   */
  synthesizedEdges?: Record<string, number>;
  fanIn: number;
  isHub: boolean;
}

/** The shape `analyze_impact` returns for a single resolved symbol (subset we read). */
interface ImpactResult {
  symbol: string;
  file: string;
  metrics: { fanIn: number; fanOut: number; isHub: boolean };
  blastRadius: { total: number; upstream: number; downstream: number; infrastructure?: number };
  riskLevel: RiskLevel;
  crossDomain?: { ecosystems: string[] };
  /**
   * The caller and callee closures this impact analysis traversed. Read here only for their FILES,
   * to scope the dynamic-boundary disclosure to the closure the briefing actually computed
   * (change: disclose-dynamic-boundary-regions) — a site in an upstream caller's file is precisely
   * what bounds a blast radius, and scoping to the changed files alone would never disclose it.
   */
  upstreamChain?: Array<{ file?: string }>;
  downstreamCriticalPath?: Array<{ file?: string }>;
  governingDecisions?: Array<{ id?: string; title: string; affectedDomains?: string[]; provenance?: ServedContentProvenance }>;
  /** Read for the synthesized-edge basis, which the briefing carries forward. */
  confidenceBoundary?: { basis?: EdgeBasis };
}

export interface BlastRadiusBriefing {
  /** The base ref the caller requested (default `HEAD`). */
  baseRef: string;
  /** The ref git actually diffed against. Differs from `baseRef` when the
   * requested ref did not resolve and resolveBaseRef fell back (main → master →
   * HEAD~1); a caveat is emitted when they differ. */
  resolvedBaseRef: string;
  changed: {
    files: number;
    /** Symbols that CHANGED. Symbols seeded for another reason are counted in `alsoSeeded`. */
    symbols: number;
    symbolNames: string[];
    /** Seeded because they name a changed symbol, or hold a dynamic-dispatch site — not changed. */
    alsoSeeded?: number;
    /**
     * Each changed symbol's strongest test evidence (change: add-test-evidence-claims): `asserts-on`
     * means an assertion consumed its output, not that its behavior is correct; null means no test
     * relates to it. `allRecognized` is false when some related test's assertions were not recognized.
     */
    testEvidence?: Array<{ symbol: string; file: string; strongestEvidence: EvidenceClass | null; allRecognized: boolean; complete: boolean }>;
  };
  /**
   * How precisely the changed symbols were identified (change: add-symbol-content-hashes): files
   * whose changed symbols are exact, and files kept whole with the reason. Absent when the diff
   * named no file with production symbols.
   */
  changeGranularity?: ChangeGranularityReceipt;
  impact: {
    highestRiskLevel: RiskLevel | 'none';
    maxAffectedCallers: number;
    hubsTouched: Array<{ symbol: string; fanIn: number }>;
    layersCrossed: string[];
    governingDecisions: string[];
    /** Additive provenance companion for the legacy title array above. */
    governingDecisionProvenance: Array<{ title: string; provenance: ServedContentProvenance }>;
    topSymbols: SymbolRisk[];
    analyzedSymbolCount: number;
    truncated?: { omitted: number; reason: string };
  };
  tests: {
    count: number;
    /** `evidence`: what the test does with the changed symbols (change: add-test-evidence-claims). */
    toRun: Array<{ test: string; file: string; confidence: string; evidence?: TestEvidence }>;
    /**
     * Every test file the selection names, most confident first: what to pass to the test runner.
     * `toRun` lists single tests and is cut at 15; this list is cut only at {@link MAX_TEST_FILES}.
     */
    files: string[];
    soundness: unknown;
    /** Unmodified reachability-cap receipt from select_tests. */
    truncatedAtDepth?: number;
    /**
     * Present when test selection THREW. `count: 0` alongside this means "not
     * computed", not "no tests are impacted" — the two are different claims and a
     * pre-commit reader acts differently on each.
     */
    unavailable?: string;
  };
  memory: {
    drifted: number;
    orphaned: number;
    willDrift: Array<{ kind: string; message: string; filePath: string; provenance: ServedContentProvenance }>;
    /** Uncapped stable identities used by the enforcement ratchet, never the display-capped list. */
    orphanFindings: Array<{ id: string; filePath: string; message: string }>;
  };
  specs: {
    willGoStale: number;
    items: Array<{ kind: string; message: string; domain: string | null; specPath: string | null; provenance: ServedContentProvenance }>;
  };
  decisions: {
    affected: number;
    /** Uncapped count of `adr-orphaned` issues. The hook's block gate reads this,
     * never `items` — `items` is display-capped and could omit a triggering issue. */
    orphaned: number;
    items: Array<{ kind: string; message: string; domain: string | null; provenance: ServedContentProvenance }>;
    /** Uncapped stable identities used by the enforcement ratchet, never the display-capped list. */
    orphanFindings: Array<{ id: string; filePath: string; message: string }>;
  };
  /** Whether the composed drift pass was complete enough to initialize or shrink a baseline. */
  driftAssessment: {
    complete: boolean;
    filesOmitted: number;
    detailsTruncated: boolean;
    unavailable?: string;
    /**
     * The repository has no spec source, so the pass had no input at all. `complete` stays false —
     * memory and decision freshness were not computed either, and the enforcement ratchet must
     * never shrink orphan debt on that silence — but a caller that only asks about SPEC drift
     * reads this as "nothing to assess", not as a gap it should warn about (change:
     * make-stop-quiet-and-fast, task 1.3).
     */
    notApplicable?: string;
  };
  /**
   * Cross-repo (federation) impact. `evaluated: false` carries a truthful note about
   * why nothing ran — never a claim that the shipped federation capability does not
   * exist. `evaluated: true` carries the forwarded `select_tests` federation block
   * (cross-repo tests + repos-consulted/-skipped coverage). (change:
   * fix-git-derived-signal-honesty; BriefingCapabilityClaimsAreCurrent)
   */
  federation: { evaluated: false; note: string } | ({ evaluated: true } & Record<string, unknown>);
  /**
   * Notes whose trigger matches this diff, pushed with their receipts; orphaned ones are listed
   * apart, never as content (change: add-memory-trigger-predicates). Absent when none fired.
   */
  injectedMemories?: InjectedMemory[];
  staleTriggeredMemories?: StaleTriggeredMemory[];
  injectedMemoriesNote?: string;
  /**
   * Changed files that are generated or vendored, with the rule that matched, their literal source,
   * and regenerate command (change: add-generated-file-guard). Absent when none are.
   */
  generated?: GeneratedFileFact[];
  /**
   * References the diff adds that resolve to nothing — a missing module, a name the target does not
   * export, an undeclared or unpinned package (change: add-phantom-reference-findings). Present
   * whenever the check RAN, with `referencesChecked` so that `count: 0` reads as "checked, all
   * resolved" and not as "not checked"; absent only when the check could not run (then a caveat
   * says why).
   */
  phantomReferences?: {
    count: number;
    unresolved: PhantomReferenceFact[];
    notAssessed: number;
    filesChecked: number;
    referencesChecked: number;
  };
  /**
   * Tables and columns the changed functions read or write, and what the diff drops or narrows with
   * the sites that still use it (change: add-datastore-access-graph). Absent when the diff touches
   * no datastore code. A lower bound: read `datastoreNotAssessed` beside it.
   */
  datastoreAccess?: import('../migration-targets.js').DatastoreAccessFact;
  /** Datastore access this answer could not resolve: counted and located, never read as "none". */
  datastoreNotAssessed?: import('../migration-targets.js').DatastoreNotAssessed;
  /** OpenAPI operations served by routes in the changed files (change: add-contract-graph-projection). */
  contracts?: import('../contract/contract-briefing.js').ContractBriefing;
  /**
   * The inverse of `contracts`: the diff changed a SPECIFICATION, so this names the elements it
   * declares and the code bound to each (change: add-contract-graph-projection).
   */
  changedContracts?: import('../contract/contract-briefing.js').ChangedContractBriefing;
  /**
   * Changed functions whose parameter list differs from the merge-base, each with how the
   * repository calls it and the call sites the new list breaks by argument count (change:
   * add-call-site-usage-profile). Absent when no analyzed function's parameter list changed.
   */
  signatureChanges?: import('./call-profile.js').SignatureChange[];
  /**
   * Env vars the diff stops reading anywhere, each with the infrastructure sites that still set the
   * old name (change: add-iac-code-binding). Absent when the diff removes no env-var read.
   */
  envDeclarations?: {
    removedReads: string[];
    stillSet: Array<{ name: string; sites: Array<{ ecosystem: string; resource: string; file: string; line: number }> }>;
  };
  /**
   * The declared owners (CODEOWNERS, GitHub format) of the changed files and the affected-caller
   * files, as names and file counts (change: add-codeowners-ownership-evidence). Never inferred
   * from authorship. With no CODEOWNERS file it says "not assessed", never an empty owner list.
   */
  ownership: OwnershipEvidence;
  /**
   * Parts of the briefing that were not fully assessed, by name, so a caller never reads their
   * absence as clean (change: add-verification-feedback-loop). Absent when every part ran fully.
   */
  incomplete?: { envDeclarations?: string; testEvidenceOmitted?: number };
  /** Present only when the requested base did not resolve; names both refs (fix-cli-conclusion-honesty). */
  baseRefFallback?: { requested: string; resolved: string };
  /** Index-staleness disclosure: a risk headline computed over a graph that predates the
   * working tree must say so (fix-cli-conclusion-honesty). Absent when the index is current. */
  confidenceBoundary?: ConfidenceBoundary;
  headline: string;
  posture: 'advisory';
  caveats: string[];
}

/** Normalize analyze_impact's single-or-`{matches}` return to a flat array. */
function impactResults(raw: unknown): ImpactResult[] {
  if (raw === null || typeof raw !== 'object') return [];
  if ('error' in (raw as Record<string, unknown>)) return [];
  if ('matches' in (raw as Record<string, unknown>)) {
    const m = (raw as { matches: unknown }).matches;
    return Array.isArray(m) ? (m as ImpactResult[]) : [];
  }
  return [raw as ImpactResult];
}

const SPEC_KINDS = new Set<DriftIssue['kind']>(['stale', 'gap', 'uncovered', 'orphaned-spec']);
const MEMORY_KINDS = new Set<DriftIssue['kind']>(['memory-drifted', 'memory-orphaned']);
const DECISION_KINDS = new Set<DriftIssue['kind']>(['adr-gap', 'adr-orphaned']);

/**
 * Compute the pre-flight blast-radius briefing for a diff. Read-only,
 * deterministic, offline. Exported for reuse by the CLI hook; the MCP dispatch
 * entry is {@link handleBlastRadius}.
 */
export async function computeBlastRadius(
  input: BlastRadiusInput,
  /** Internal: receives the composed diff checks' results, so verify_change reuses them. */
  hooks: {
    guard?: (guard: DiffGuardResult) => void;
    references?: (refs: PhantomReferenceResult) => void;
  } = {},
): Promise<BlastRadiusBriefing | { error: string }> {
  const absDir = await validateDirectory(input.directory);
  const ctx = await readCachedContext(absDir);
  if (!ctx) return await diagnoseIndexUnservable(absDir);
  if (!ctx.callGraph) return { error: 'Call graph not available. Re-run analyze_codebase.' };

  const cg = ctx.callGraph as SerializedCallGraph;
  const baseRef = input.baseRef && input.baseRef.length > 0 ? input.baseRef : 'HEAD';
  const depth = Math.max(1, Math.min(input.depth ?? 2, 6));
  const maxSymbols = Math.max(1, Math.min(input.maxSymbols ?? DEFAULT_MAX_SYMBOLS, 50));

  // ── 1. Resolve the diff → changed files → seed production symbols ───────────
  let changedFiles: string[];
  let diffEntries: DiffEntry[];
  let allDiffEntries: ChangedFile[];
  // Resolve-or-disclose through the one shared helper (fix-cli-conclusion-honesty):
  // an explicit ref that git can't resolve falls back (main → master → HEAD~1) and is
  // disclosed, so the advisory briefing never misrepresents the base it diffed against.
  let resolvedBaseRef: string;
  let baseFellBack: boolean;
  try {
    const { getChangedFiles, resolveBaseRefDisclosed } = await import('../../drift/git-diff.js');
    const base = await resolveBaseRefDisclosed(absDir, baseRef);
    resolvedBaseRef = base.resolved;
    baseFellBack = base.fellBack;
    // Lockfiles are read too (for the generated-file guard), then left out of the code diff as before.
    const { isSkippableFile } = await import('../../drift/git-diff.js');
    const diff = await getChangedFiles({ rootPath: absDir, baseRef: resolvedBaseRef, includeUnstaged: true, includeSkippable: true });
    allDiffEntries = diff.files;
    diffEntries = diff.files.filter(f => !isSkippableFile(f.path));
    changedFiles = diffEntries.map(f => f.path);
  } catch (err) {
    return { error: `git diff failed (base ${baseRef}): ${err instanceof Error ? err.message : String(err)}` };
  }

  // Narrow to the symbols that changed (change: add-symbol-content-hashes), then rank by fan-in:
  // the highest-fan-in changed symbols dominate the blast radius.
  const narrowed = await narrowToChangedSymbols(absDir, resolvedBaseRef, diffEntries, cg, seedsFromFiles(cg, changedFiles));
  const seeds = narrowed.seeds.sort((a, b) => (b.fanIn ?? 0) - (a.fanIn ?? 0));
  const changeGranularity = narrowed.receipt;
  const analyzed = seeds.slice(0, maxSymbols);

  // ── 2. Impact per top symbol (reuse analyze_impact) ─────────────────────────
  const topSymbols: SymbolRisk[] = [];
  const hubsTouched: Array<{ symbol: string; fanIn: number }> = [];
  const layers = new Set<string>();
  const governing = new Map<string, ServedContentProvenance>();
  let highestRank = 0;
  let maxAffectedCallers = 0;
  // Symbols whose impact analysis threw. `analyzedSymbolCount` is documented below as
  // authoritative, so it must count symbols actually ANALYZED, not merely attempted.
  let impactFailures = 0;
  // Every file the composed impact analyses traversed — the caller/callee closure, not just the
  // diff. Accumulated as the loop runs so the boundary disclosure covers what the briefing saw.
  const traversedFiles = new Set<string>(changedFiles);
  // Files that hold a caller of a changed symbol: whose owners the change also reaches.
  const callerFiles = new Set<string>();
  // The largest per-symbol count of synthesized edges, by rule, across the composed analyses — a
  // lower bound on the briefing's reliance on each rule (the closures overlap, so counts are not summed).
  const synthesizedAcross = new Map<string, number>();

  for (const seed of analyzed) {
    // Per-symbol best-effort: one symbol whose impact analysis throws must not
    // abort the whole briefing (advisory — never block; mcp-handlers/AdvisoryByDefault).
    let raw: unknown;
    try {
      raw = await handleAnalyzeImpact(absDir, seed.name, depth);
    } catch { impactFailures++; continue; }
    const candidates = impactResults(raw);
    for (const [rule, n] of Object.entries(synthesizedByRule(envelopeBasis(raw)) ?? {})) {
      synthesizedAcross.set(rule, Math.max(synthesizedAcross.get(rule) ?? 0, n));
    }
    // Prefer the resolution whose file matches the changed seed (names can collide).
    const r = candidates.find(c => c.file === seed.filePath) ?? candidates[0];
    if (!r) continue;

    const risk = (r.riskLevel ?? 'low') as RiskLevel;
    const callers = r.blastRadius?.upstream ?? 0;
    const isHub = r.metrics?.isHub ?? false;
    const byRule = synthesizedByRule(r.confidenceBoundary?.basis);
    for (const [rule, n] of Object.entries(byRule ?? {})) synthesizedAcross.set(rule, Math.max(synthesizedAcross.get(rule) ?? 0, n));
    topSymbols.push({
      symbol: r.symbol, file: r.file, riskLevel: risk, affectedCallers: callers,
      ...(byRule ? { synthesizedEdges: byRule } : {}),
      fanIn: r.metrics?.fanIn ?? 0, isHub,
    });
    if (isHub) hubsTouched.push({ symbol: r.symbol, fanIn: r.metrics?.fanIn ?? 0 });
    if (r.file) traversedFiles.add(r.file);
    for (const n of r.upstreamChain ?? []) if (n.file) { traversedFiles.add(n.file); callerFiles.add(n.file); }
    for (const n of r.downstreamCriticalPath ?? []) if (n.file) traversedFiles.add(n.file);
    for (const e of r.crossDomain?.ecosystems ?? []) layers.add(e);
    for (const d of r.governingDecisions ?? []) {
      governing.set(d.title, d.provenance ?? 'local-unreviewed');
      for (const dom of d.affectedDomains ?? []) layers.add(dom);
    }
    highestRank = Math.max(highestRank, RISK_RANK[risk] ?? 0);
    maxAffectedCallers = Math.max(maxAffectedCallers, callers);
  }

  topSymbols.sort((a, b) => RISK_RANK[b.riskLevel] - RISK_RANK[a.riskLevel] || b.affectedCallers - a.affectedCallers);
  const highestRiskLevel: RiskLevel | 'none' =
    highestRank === 0 ? 'none' : (['', 'low', 'medium', 'high', 'critical'][highestRank] as RiskLevel);

  // ── 3. Tests to run (reuse select_tests over the same diff) ─────────────────
  let testCount = 0;
  let testToRun: Array<{ test: string; file: string; confidence: string; evidence?: TestEvidence }> = [];
  let testEvidence: SymbolEvidenceSummary[] | undefined;
  let testEvidenceOmitted = 0;
  let testFiles: string[] = [];
  let testSoundness: unknown;
  let testsTruncatedAtDepth: number | undefined;
  let testsUnavailable: string | null = null;
  // Cross-repo (federation) block returned by the composed select_tests, present only
  // when federation was opted in AND a federation scope resolved.
  let federationResult: Record<string, unknown> | undefined;
  try {
    const sel = await handleSelectTests({
      directory: absDir,
      diffRef: resolvedBaseRef,
      ...(input.federation ? { federation: true } : {}),
      ...(input.federationRepos ? { federationRepos: input.federationRepos } : {}),
    // Reuse the changed-set computed above: same base ref, same diff, provably the same answer.
    }, { changedSet: narrowed.set }) as {
      selectedTests?: Array<{ test: string; file: string; confidence: string; evidence?: TestEvidence }>;
      symbolEvidence?: SymbolEvidenceSummary[];
      symbolEvidenceOmitted?: number;
      soundness?: unknown;
      truncatedAtDepth?: number;
      federation?: Record<string, unknown>;
    };
    const tests = sel.selectedTests ?? [];
    testCount = tests.length;
    testToRun = tests.slice(0, 15);
    // select_tests ranks by confidence, then file: the first sighting of a file is its best rank.
    testFiles = [...new Set(tests.map(t => t.file))];
    testSoundness = sel.soundness;
    testEvidence = sel.symbolEvidence;
    testEvidenceOmitted = sel.symbolEvidenceOmitted ?? 0;
    testsTruncatedAtDepth = sel.truncatedAtDepth;
    federationResult = sel.federation;
  } catch (err) {
    // Tests are best-effort, but "0 tests" and "tests could not be computed" are
    // different claims and a reader acts differently on each: an unrecorded throw
    // renders as "no tests are impacted" on a hub change. Degrade to a caveat, the
    // same way the drift path below does.
    testsUnavailable = err instanceof Error ? err.message : String(err);
  }

  // ── 4. Spec / memory / decision drift (reuse check_spec_drift, one pass) ─────
  // check_spec_drift already computes anchored-memory freshness (memory-drifted /
  // memory-orphaned) and ADR drift in addition to spec staleness. We extract the
  // named issues by kind rather than re-implementing freshness — pure reuse.
  const memWillDrift: Array<{ kind: string; message: string; filePath: string; provenance: ServedContentProvenance }> = [];
  const specItems: Array<{ kind: string; message: string; domain: string | null; specPath: string | null; provenance: ServedContentProvenance }> = [];
  const decisionItems: Array<{ kind: string; message: string; domain: string | null; provenance: ServedContentProvenance }> = [];
  const memoryOrphanFindings: Array<{ id: string; filePath: string; message: string }> = [];
  const decisionOrphanFindings: Array<{ id: string; filePath: string; message: string }> = [];
  const specProvenance = await specCorpusContentProvenance(absDir);
  let driftUnavailable: string | null = null;
  /** The repository has no spec source at all: the drift pass has no input, so it is not applicable
   *  rather than incomplete (change: make-stop-quiet-and-fast, task 1.3). */
  let driftNotApplicable: string | null = null;
  let driftFilesOmitted = 0;
  let driftRaw: unknown;
  try {
    driftRaw = await handleCheckSpecDrift(absDir, resolvedBaseRef, changedFiles, [], 'warning');
  } catch (err) {
    // Drift is best-effort: a throw degrades to "unavailable" (reported as a
    // caveat), it never aborts the briefing (advisory — never block).
    driftRaw = { error: err instanceof Error ? err.message : String(err) };
  }
  if (driftRaw && typeof driftRaw === 'object' && 'error' in driftRaw) {
    // "No spec source" is a state of the repository, not a check that failed: a drift pass with
    // nothing to read has assessed everything there is, so it is complete and not applicable.
    const reason = (driftRaw as { reason?: string }).reason;
    // A source with no code anchor gives the drift pass no input either (task 12.1).
    if (reason === NO_SPEC_SOURCE || reason === NO_CODE_ANCHORS) driftNotApplicable = (driftRaw as { error: string }).error;
    else driftUnavailable = (driftRaw as { error: string }).error;
  } else {
    const drift = driftRaw as DriftResult;
    driftFilesOmitted = drift.filesOmitted;
    for (const issue of drift.issues ?? []) {
      if (MEMORY_KINDS.has(issue.kind)) {
        memWillDrift.push({ kind: issue.kind, message: issue.message, filePath: issue.filePath, provenance: 'local-unreviewed' });
        if (issue.kind === 'memory-orphaned') memoryOrphanFindings.push({ id: issue.id, filePath: issue.filePath, message: issue.message });
      }
      else if (SPEC_KINDS.has(issue.kind)) specItems.push({ kind: issue.kind, message: issue.message, domain: issue.domain, specPath: issue.specPath, provenance: specProvenance });
      else if (DECISION_KINDS.has(issue.kind)) {
        decisionItems.push({ kind: issue.kind, message: issue.message, domain: issue.domain, provenance: specProvenance });
        if (issue.kind === 'adr-orphaned') decisionOrphanFindings.push({ id: issue.id, filePath: issue.filePath, message: issue.message });
      }
    }
  }
  const memOrphaned = memWillDrift.filter(m => m.kind === 'memory-orphaned').length;
  const memDrifted = memWillDrift.filter(m => m.kind === 'memory-drifted').length;
  const decisionsOrphaned = decisionItems.filter(d => d.kind === 'adr-orphaned').length;

  // ── 4b. Triggered memories (change: add-memory-trigger-predicates) ──────────
  // The touched set is the diff: its files, its changed symbols, and the spec domains those files
  // map to. Pinned notes belong to orient's briefing, not to a diff review.
  const memoryInjection = await triggeredMemoriesForDiff(absDir, ctx, cg, changedFiles, seeds.filter(s => !narrowed.unchangedSeedIds?.has(s.id)));

  // ── 4c. Generated files in the diff (change: add-generated-file-guard) ──────
  // Best-effort: a failed classification is a caveat, never a failed briefing.
  let generated: GeneratedFileFact[] = [];
  let generatedNote: string | null = null;
  try {
    // Its own diff read with lockfiles kept: the main diff above skips them by design.
    const guard = await guardDiff(absDir, resolvedBaseRef, allDiffEntries);
    hooks.guard?.(guard);
    generated = guard.facts;
    if (guard.boundaries.length) generatedNote = guard.boundaries.join(' ');
  } catch (err) {
    generatedNote = `Generated files could not be classified: ${err instanceof Error ? err.message : String(err)}`;
  }

  // ── 4d. References the diff adds (change: add-phantom-reference-findings) ───
  // Best-effort like every composed check: a failure is a caveat, never a failed briefing.
  let references: PhantomReferenceResult | null = null;
  let referencesNote: string | null = null;
  try {
    references = await checkPhantomReferences(
      absDir, resolvedBaseRef, allDiffEntries,
      // The corpus: what the index knows is a file, so a candidate suggestion names a real path.
      new Set((cg.nodes ?? []).map(n => n.filePath).filter((f): f is string => typeof f === 'string')),
    );
    hooks.references?.(references);
    if (references.boundaries.length) referencesNote = [...new Set(references.boundaries)].join(' ');
  } catch (err) {
    referencesNote = `Added references could not be checked: ${err instanceof Error ? err.message : String(err)}`;
  }

  // ── 4e. Env vars the diff stops reading, still set by infrastructure (change: add-iac-code-binding) ──
  let envRenames: import('../env-rename-check.js').EnvRenameCheck | null = null;
  let envNote: string | null = null;
  let envError: string | undefined;
  try {
    const { checkEnvRenames } = await import('../env-rename-check.js');
    envRenames = await checkEnvRenames(absDir, resolvedBaseRef, diffEntries);
    if (envRenames.boundaries.length) envNote = [...new Set(envRenames.boundaries)].join(' ');
  } catch (err) {
    envError = err instanceof Error ? err.message : String(err);
    envNote = `Env-var reads the diff removed could not be checked: ${envError}`;
  }

  // ── 4e′. Tables the diff's functions touch, and what it drops that code still uses (change: add-datastore-access-graph) ──
  let datastore: import('../migration-targets.js').DatastoreCheck;
  try {
    const { checkDatastoreChange } = await import('../migration-targets.js');
    datastore = await checkDatastoreChange(absDir, resolvedBaseRef, diffEntries, cg, seeds.filter(s => !narrowed.unchangedSeedIds?.has(s.id)));
  } catch (err) {
    datastore = { datastoreNotAssessed: { reason: `The datastore check failed: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}` } };
  }

  // ── 4f. OpenAPI operations served by routes in the changed files (change: add-contract-graph-projection) ──
  let contracts: import('../contract/contract-briefing.js').ContractBriefing | undefined;
  let changedContracts: import('../contract/contract-briefing.js').ChangedContractBriefing | undefined;
  try {
    const { getRepoPrefix, reframeRepoPath } = await import('../../drift/git-diff.js');
    const prefix = (await getRepoPrefix(absDir)) ?? '';
    const files = diffEntries.filter(f => f.status !== 'deleted').map(f => reframeRepoPath(f.path, prefix)).filter((f): f is string => f !== null);
    const { contractsForFiles, changedContractsForSpecFiles } = await import('../contract/contract-briefing.js');
    contracts = await contractsForFiles(absDir, files);
    // The inverse question. A specification is not a call-graph node and declares no handler of
    // its own, so a diff that only edits `openapi.yaml` produced an empty briefing: no impacted
    // symbols, no tests, nothing. These are the operations it declares and the code bound to
    // each — who the change affects.
    changedContracts = await changedContractsForSpecFiles(absDir, files);
  } catch { /* additive: the briefing never fails over it */ }

  // ── 4g. Declared owners of the changed and affected-caller files (change: add-codeowners-ownership-evidence) ──
  // CODEOWNERS sits at the repository root and names paths from it; the graph names them from the
  // analyzed root. Best-effort like every composed check: a failure is a caveat, never a failed briefing.
  let ownership: OwnershipEvidence;
  let ownershipNotes: string[];
  try {
    const { getRepoPrefix } = await import('../../drift/git-diff.js');
    const prefix = (await getRepoPrefix(absDir)) ?? '';
    const codeowners = await loadCodeowners(absDir, prefix.split('/').filter(Boolean).length);
    const changedHubs: Array<{ symbol: string; file: string; fanIn: number }> = [];
    const hubFilesKeptWhole = new Set<string>();
    if (codeowners.status === 'assessed') {
      // The existing labels, not a new threshold; a chokepoint is a hub that does not branch widely.
      const hubIds = new Set(computeLandmarkSignals(cg)
        .filter(l => l.signals.some(sig => sig.label === 'hub' || sig.label === 'chokepoint')).map(l => l.id));
      for (const s of seeds) {
        if (!hubIds.has(s.id) || narrowed.unchangedSeedIds?.has(s.id)) continue;
        // A file kept whole seeds every symbol it holds: whether its hub changed is not known.
        if (narrowed.set?.byFile.get(s.filePath)?.granularity === 'symbol') changedHubs.push({ symbol: s.name, file: prefix + s.filePath, fanIn: s.fanIn ?? 0 });
        else hubFilesKeptWhole.add(prefix + s.filePath);
      }
    }
    const built = buildOwnership(codeowners, {
      changedFiles, callerFiles: [...callerFiles].map(f => prefix + f), changedHubs, hubFilesKeptWhole: [...hubFilesKeptWhole],
    });
    ownership = built.ownership;
    ownershipNotes = built.disclosures;
    if (built.findings.length) {
      // An unreadable config is "no policy declared": source defaults apply.
      const policy = await readOpenLoreConfig(absDir).then(c => effectivePolicy(c)).catch(() => undefined);
      const { classified } = classifyFindings(built.findings, policy);
      const kept = classified.filter(f => f.enforcementClass !== 'off');
      if (kept.length) ownership.findings = kept;
      if (kept.length < classified.length) ownership.codesOff = [...new Set(classified.filter(f => f.enforcementClass === 'off').map(f => f.code))];
    }
  } catch (err) {
    ownership = { status: 'unreadable', summary: 'not assessed (the ownership check failed)' };
    ownershipNotes = [`Ownership was not assessed: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`];
  }

  // ── 5. Compose the conclusion-shaped briefing ───────────────────────────────
  // The first two are STANDING methodology, true of every blast radius. Everything pushed
  // after them is a live disclosure about THIS answer's coverage, and only those drive
  // `confidenceBoundary.complete` (change: never-claim-complete-beside-a-refusal) — a
  // standing caveat would pin `complete` to false forever and so say nothing.
  const STANDING_CAVEATS = [
    'Blast radius is an over-approximate structural prioritizer, not a behavioral test outcome.',
    'Impact and test selection can under-select through dynamic dispatch, reflection, and DI.',
  ];
  const caveats: string[] = [...STANDING_CAVEATS];
  if (baseFellBack) {
    caveats.push(`Requested base ref "${baseRef}" did not resolve; diffed against "${resolvedBaseRef}" instead (main → master → HEAD~1 fallback).`);
  }
  const granularityNote = changeGranularity && granularityCaveat(changeGranularity);
  if (granularityNote) caveats.push(granularityNote);
  const importsNote = changeGranularity && importsAddedCaveat(changeGranularity);
  if (importsNote) caveats.push(importsNote);
  // The neutral part of a mixed diff, counted (change: add-behavior-neutral-change-verdict).
  const neutralNote = changeGranularity && provenNeutralClaim(changeGranularity)?.text;
  if (neutralNote) caveats.push(neutralNote);
  if (changeGranularity && seeds.length === 0) caveats.push(noChangeClaim(changeGranularity, changedFiles.length).text);
  const seededNote = seededUnchangedCaveat(narrowed.seededUnchanged ?? 0);
  if (seededNote) caveats.push(seededNote);
  const carriedNote = narrowed.set && carriedCaveat(narrowed.set.carried);
  if (carriedNote) caveats.push(carriedNote);
  if (seeds.length > analyzed.length) {
    caveats.push(`Impact analyzed the ${analyzed.length} highest-fan-in changed symbols; ${seeds.length - analyzed.length} lower-risk symbols were not individually analyzed.`);
  }
  if (seeds.length - (narrowed.seededUnchanged ?? 0) > 30) {
    caveats.push(`changed.symbolNames lists the first 30 of ${seeds.length - (narrowed.seededUnchanged ?? 0)} changed symbols (count is in changed.symbols).`);
  }
  if (driftNotApplicable) {
    caveats.push(`Spec/memory drift has no input in this repository: ${driftNotApplicable}`);
  }
  if (driftUnavailable) {
    caveats.push(`Spec/memory drift could not be evaluated: ${driftUnavailable}`);
  }
  if (generatedNote) caveats.push(generatedNote);
  if (referencesNote) caveats.push(referencesNote);
  // A failed check, or a limit it hit, is always said; it never reads as a clean check.
  if (envNote) caveats.push(envNote);
  caveats.push(...ownershipNotes);
  if (driftFilesOmitted > 0) {
    caveats.push(`Spec/memory drift omitted ${driftFilesOmitted} changed file${driftFilesOmitted === 1 ? '' : 's'} after reaching its analysis limit; absence of a finding does not cover those files.`);
  }
  if (testsUnavailable) {
    caveats.push(`Tests to run could not be computed: ${testsUnavailable} — tests.count 0 means "not computed", not "none impacted".`);
  }
  if (impactFailures > 0) {
    caveats.push(`Impact analysis failed for ${impactFailures} of the ${analyzed.length} selected symbols; the risk figures below cover the ${analyzed.length - impactFailures} that succeeded.`);
  }
  // Detail lists are display-capped; report any that drop items so a reader never
  // mistakes a short list for a complete one (mcp-quality: no-silent-truncation).
  // The counts (tests.count / memory.* / specs.willGoStale / decisions.affected+orphaned /
  // impact.analyzedSymbolCount) remain authoritative and uncapped.
  const capped: string[] = [];
  const partialEvidence = (testEvidence ?? []).filter(e => e.strongestEvidence !== null && !e.complete).map(e => e.symbol);
  if (partialEvidence.length > 0) {
    caveats.push(`Test evidence is partial for ${partialEvidence.slice(0, 5).join(', ')}${partialEvidence.length > 5 ? ` and ${partialEvidence.length - 5} more` : ''} (a linked test file was past a cap, unreadable, or in a form not recognized); no changed-symbol-no-asserting-test finding is raised for them.`);
  }
  if (testEvidenceOmitted > 0) {
    caveats.push(`Test evidence was not assessed for ${testEvidenceOmitted} changed symbol(s) past the first ${MAX_EVIDENCE_SYMBOLS}; no changed-symbol-no-asserting-test finding is raised for them.`);
  }
  if (testToRun.length < testCount) capped.push(`tests.toRun (${testToRun.length}/${testCount})`);
  if (testFiles.length > MAX_TEST_FILES) capped.push(`tests.files (${MAX_TEST_FILES}/${testFiles.length})`);
  if (memWillDrift.length > 20) capped.push(`memory.willDrift (20/${memWillDrift.length})`);
  if (specItems.length > 20) capped.push(`specs.items (20/${specItems.length})`);
  if (decisionItems.length > 20) capped.push(`decisions.items (20/${decisionItems.length})`);
  if (topSymbols.length > 15) capped.push(`impact.topSymbols (15/${topSymbols.length})`);
  if (capped.length > 0) {
    caveats.push(`Detail lists truncated for brevity: ${capped.join(', ')} — see the counts for totals.`);
  }
  const driftDetailsTruncated = memWillDrift.length > 20 || specItems.length > 20 || decisionItems.length > 20;

  // Index-staleness disclosure: a risk headline computed from a graph that predates
  // the working tree must say so (fix-cli-conclusion-honesty). Same shared shape the
  // certification commands emit; absent when the index is current.
  // The working tree is diffed against `resolvedBaseRef`. When the index was built at the base or
  // later on this line of history (base ≤ index commit ≤ HEAD), every file changed since the index
  // is a file of this diff: the change this briefing is about, not staleness. Telling the agent to
  // re-analyze would be wrong advice. An index older than the base, or off this history, still is.
  const indexStaleness = await computeStaleness(absDir);
  const staleness = indexStaleness && await indexWithinDiff(absDir, indexStaleness.indexCommit, resolvedBaseRef)
    ? undefined : indexStaleness;
  // Dynamic-boundary sites in the changed files and the caller closure this briefing computed
  // (change: disclose-dynamic-boundary-regions) — the constructs that make the radius a lower bound.
  const dynamicCrossing = dynamicBoundaryCrossing(
    await loadDynamicBoundaryReport(absDir),
    traversedFiles,
  );
  // The synthesized-dispatch crossings the composed `analyze_impact` calls disclosed, carried
  // forward rather than dropped (change: label-synthesized-hops).
  const synthesizedCrossings = crossingsFromBasis({
    directEdges: 0,
    synthesizedEdges: [...synthesizedAcross.values()].reduce((a, b) => a + b, 0),
    ...(synthesizedAcross.size ? { synthesizedByRule: Object.fromEntries([...synthesizedAcross].sort(([a], [b]) => a.localeCompare(b))) } : {}),
  });
  // Cross-language bindings among the changed symbols, and computed foreign names that may reach them
  // (change: add-ffi-boundary-edges): their callers outside the graph make the radius a lower bound.
  const { loadFfiIndex, ffiCrossingForSet } = await import('./ffi-disclosure.js');
  const ffiCrossing = ffiCrossingForSet(await loadFfiIndex(absDir), seeds.filter(s => !narrowed.unchangedSeedIds?.has(s.id)));
  const extraCrossings = [...synthesizedCrossings, ...(dynamicCrossing ? [dynamicCrossing] : []), ...(ffiCrossing ? [ffiCrossing] : [])];
  // Changed parameter lists, how each function is called, and the call sites the new list breaks
  // (change: add-call-site-usage-profile). Its own module; a gap in it is a live disclosure.
  const { signatureChangesFor } = await import('./call-profile.js');
  const signatures = await signatureChangesFor(absDir, resolvedBaseRef, analyzed.filter(s => !narrowed.unchangedSeedIds?.has(s.id)), ctx);
  if (signatures.note) caveats.push(signatures.note);
  const confidenceBoundary = assembleBoundary({
    staleness,
    integrity: ctx.integrity,
    ...(extraCrossings.length ? { extraCrossings } : {}),
    disclosures: caveats.slice(STANDING_CAVEATS.length),
  });

  // Federation block: forward the composed select_tests result when it ran, otherwise
  // a truthful note. Never claim the shipped federation capability is unshipped
  // (BriefingCapabilityClaimsAreCurrent).
  const federationRequested = input.federation === true || (input.federationRepos?.length ?? 0) > 0;
  const federation: BlastRadiusBriefing['federation'] = federationResult
    ? { ...federationResult, evaluated: true } // evaluated wins even if the block ever carries the key
    : {
        evaluated: false,
        note: federationRequested
          ? 'Federation was requested but no cross-repo selection ran (no federation registry resolved, or no changed published symbol propagated to consumers). Use select_tests with federation:true for the detailed cross-repo diagnosis.'
          : 'Cross-repo consumers of changed published interfaces are not evaluated by this tool unless federation is opted in. Pass federation:true (optionally federationRepos), or call select_tests with federation:true.',
      };

  const briefing: BlastRadiusBriefing = {
    baseRef,
    resolvedBaseRef,
    ...(baseFellBack ? { baseRefFallback: { requested: baseRef, resolved: resolvedBaseRef } } : {}),
    ...(confidenceBoundary.complete ? {} : { confidenceBoundary }),
    changed: {
      files: changedFiles.length,
      // The seed set is what was ANALYZED; what CHANGED is the seed set minus the symbols kept for
      // another reason. Reporting the seed count as "changed" would name unchanged symbols.
      symbols: seeds.length - (narrowed.seededUnchanged ?? 0),
      symbolNames: seeds.filter(s => !narrowed.unchangedSeedIds?.has(s.id)).slice(0, 30).map(s => s.name),
      ...((narrowed.seededUnchanged ?? 0) > 0 ? { alsoSeeded: narrowed.seededUnchanged } : {}),
      ...(testEvidence ? {
        testEvidence: testEvidence
          // A seed kept for another reason did not change: its evidence is not this change's.
          .filter(e => !seeds.some(s => narrowed.unchangedSeedIds?.has(s.id) && s.name === e.symbol && s.filePath === e.file))
          .map(e => ({ symbol: e.symbol, file: e.file, strongestEvidence: e.strongestEvidence, allRecognized: e.allRecognized, complete: e.complete })),
      } : {}),
    },
    ...(changeGranularity ? { changeGranularity } : {}),
    impact: {
      highestRiskLevel,
      maxAffectedCallers,
      hubsTouched: hubsTouched.sort((a, b) => b.fanIn - a.fanIn),
      layersCrossed: [...layers].sort(),
      governingDecisions: [...governing.keys()].sort(),
      governingDecisionProvenance: [...governing.entries()]
        .map(([title, provenance]) => ({ title, provenance }))
        .sort((a, b) => a.title.localeCompare(b.title)),
      topSymbols: topSymbols.slice(0, 15),
      analyzedSymbolCount: analyzed.length - impactFailures,
      ...(seeds.length > analyzed.length
        ? { truncated: { omitted: seeds.length - analyzed.length, reason: `only the ${analyzed.length} highest-fan-in symbols were analyzed` } }
        : {}),
    },
    tests: {
      count: testCount,
      toRun: testToRun,
      files: testFiles.slice(0, MAX_TEST_FILES),
      soundness: testSoundness,
      ...(testsTruncatedAtDepth !== undefined ? { truncatedAtDepth: testsTruncatedAtDepth } : {}),
      ...(testsUnavailable ? { unavailable: testsUnavailable } : {}),
    },
    memory: { drifted: memDrifted, orphaned: memOrphaned, willDrift: memWillDrift.slice(0, 20), orphanFindings: memoryOrphanFindings },
    specs: { willGoStale: specItems.length, items: specItems.slice(0, 20) },
    decisions: { affected: decisionItems.length, orphaned: decisionsOrphaned, items: decisionItems.slice(0, 20), orphanFindings: decisionOrphanFindings },
    driftAssessment: {
      // `notApplicable` keeps this FALSE: the pass returned before it computed memory or decision
      // freshness, so nothing about orphan debt was assessed, and `openlore enforce` reads this
      // field to decide whether it may shrink that debt (change: make-stop-quiet-and-fast).
      complete: driftUnavailable === null && driftNotApplicable === null && driftFilesOmitted === 0 && !driftDetailsTruncated,
      filesOmitted: driftFilesOmitted,
      detailsTruncated: driftDetailsTruncated,
      ...(driftUnavailable ? { unavailable: driftUnavailable } : {}),
      ...(driftNotApplicable ? { notApplicable: driftNotApplicable } : {}),
    },
    federation,
    ...datastore,
    ...memoryInjection,
    ...(generated.length ? { generated } : {}),
    // Facts, not findings: an operator's enforcement policy is applied by verify_change, which owns
    // it, so this briefing never reports a code the policy switched off as if it were live.
    ...(references
      ? {
          phantomReferences: {
            count: references.findings.length,
            unresolved: phantomReferenceFacts(references),
            notAssessed: references.notAssessed.length,
            ...references.summary,
          },
        }
      : {}),
    ...(contracts ? { contracts } : {}),
    ...(changedContracts ? { changedContracts } : {}),
    ownership,
    ...(signatures.changes.length ? { signatureChanges: signatures.changes } : {}),
    ...(envRenames?.removedReads.length
      ? { envDeclarations: { removedReads: envRenames.removedReads, stillSet: envRenames.stillSet } }
      : {}),
    ...(envError !== undefined || envRenames?.boundaries.length || testEvidenceOmitted > 0
      ? { incomplete: {
        ...(envError !== undefined ? { envDeclarations: envError } : envRenames?.boundaries.length ? { envDeclarations: envRenames.boundaries.join(' ') } : {}),
        ...(testEvidenceOmitted > 0 ? { testEvidenceOmitted } : {}),
      } }
      : {}),
    headline: '',
    posture: 'advisory',
    caveats,
  };
  briefing.headline = renderHeadline(briefing);
  // This briefing omits the boundary when it is complete (no staleness noise on a clean
  // index), so the dispatch-boundary sweep has nothing to reconcile. Run it here, before
  // the omission decision, so a disclosure channel the caveats do not mirror still flips
  // the claim rather than taking the boundary away with it.
  const reconciled = reconcileCompleteness(briefing) as BlastRadiusBriefing;
  if (reconciled.confidenceBoundary?.complete) delete reconciled.confidenceBoundary;
  return withIndexStaleness(absDir, reconciled, ctx);
}

/** "1 lockfile and 2 generated files": the generated marks counted by kind, in a fixed order. */
function generatedSummary(marks: readonly GeneratedFileFact[]): string {
  const nouns: Array<[GeneratedFileFact['kind'], string, string]> = [
    ['generated', 'generated file', 'generated files'],
    ['vendored', 'vendored file', 'vendored files'],
    ['lockfile', 'lockfile', 'lockfiles'],
  ];
  const parts = nouns
    .map(([kind, one, many]) => { const n = marks.filter(m => m.kind === kind).length; return n ? `${n} ${n === 1 ? one : many}` : ''; })
    .filter(Boolean);
  return parts.length <= 1 ? (parts[0] ?? '') : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
}

/** One-line conclusion summarizing the briefing. */
function renderHeadline(b: BlastRadiusBriefing): string {
  const refs = b.phantomReferences?.count ?? 0;
  const gen = generatedSummary(b.generated ?? []);
  if (b.changed.files === 0) {
    // A lockfile-only diff has no code change, but it is not "no change".
    return gen
      ? `No code changes vs ${b.resolvedBaseRef}; ${gen} changed.`
      : 'No changes vs ' + b.resolvedBaseRef + ' — nothing to brief.';
  }
  const parts: string[] = [
    `${b.changed.files} file${b.changed.files === 1 ? '' : 's'} / ${b.changed.symbols} symbol${b.changed.symbols === 1 ? '' : 's'} changed`,
  ];
  // Zero symbols over changed code files means every code edit hashed as formatting or comments.
  // Straight from the claim, never a second rendering of it: a headline that writes its own prose
  // from the same receipt is how "formatting or comments only" outlived the caveat that fixed it.
  if (b.changed.symbols === 0 && b.changeGranularity) parts.push(noChangeClaim(b.changeGranularity, b.changed.files).headline);
  if ((b.changed.alsoSeeded ?? 0) > 0) {
    parts.push(`${b.changed.alsoSeeded} more analyzed but unchanged`);
  }
  const neutral = b.changeGranularity?.provenNeutral.symbols ?? 0;
  if (neutral > 0) parts.push(`${neutral} more proven behavior-neutral (comments or layout only)`);
  if (b.impact.highestRiskLevel !== 'none') parts.push(`highest risk: ${b.impact.highestRiskLevel}`);
  if (b.impact.hubsTouched.length > 0) parts.push(`${b.impact.hubsTouched.length} hub${b.impact.hubsTouched.length === 1 ? '' : 's'} affected`);
  // The headline is the line a reader acts on, so an uncomputed test set must appear
  // there rather than silently dropping out and reading as "no tests impacted".
  if (b.tests.unavailable) parts.push('tests to run could not be computed');
  else if (b.tests.count > 0) parts.push(`${b.tests.count} test${b.tests.count === 1 ? '' : 's'} to run`);
  const willDrift = b.memory.drifted + b.memory.orphaned;
  if (willDrift > 0) parts.push(`${willDrift} anchored memor${willDrift === 1 ? 'y' : 'ies'} will drift/orphan`);
  // An orphaned decision names a domain that is gone: an issue. A domain-level gap only says an ADR
  // names a domain the change touches, which a one-line change in a broad domain hits for most ADRs;
  // it is counted apart so it never reads as that many decisions broken.
  if (b.decisions.orphaned > 0) parts.push(`${b.decisions.orphaned} decision${b.decisions.orphaned === 1 ? '' : 's'} name${b.decisions.orphaned === 1 ? 's' : ''} a missing domain`);
  const domainGaps = b.decisions.affected - b.decisions.orphaned;
  if (domainGaps > 0) parts.push(`${domainGaps} ADR${domainGaps === 1 ? '' : 's'} name${domainGaps === 1 ? 's' : ''} a touched domain`);
  if (b.specs.willGoStale > 0) parts.push(`${b.specs.willGoStale} spec${b.specs.willGoStale === 1 ? '' : 's'} may go stale`);
  if (gen) parts.push(`${gen} changed`);
  if (refs > 0) parts.push(`${refs} added reference${refs === 1 ? '' : 's'} resolve${refs === 1 ? 's' : ''} to nothing`);
  const pushed = b.injectedMemories?.length ?? 0;
  if (pushed > 0) parts.push(`${pushed} triggered memor${pushed === 1 ? 'y' : 'ies'} to read`);
  return parts.join('; ') + '.';
}

/**
 * Evaluate memory triggers against a diff's touched set. Best-effort like the drift pass: a failure
 * yields no injection rather than aborting the advisory briefing.
 */
async function triggeredMemoriesForDiff(
  absDir: string,
  ctx: NonNullable<Awaited<ReturnType<typeof readCachedContext>>>,
  cg: SerializedCallGraph,
  changedFiles: string[],
  seeds: Array<{ id: string; name: string; className?: string }>,
): Promise<ReturnType<typeof injectionFields>> {
  try {
    const { memories } = await loadMemoryStore(absDir);
    if (!hasPushableMemory(memories)) return {};
    // git names files from the repository root; globs, anchors and the mapping index are framed
    // on the analyzed root. Re-frame (a no-op at the root) and drop files outside the analyzed tree.
    const { getRepoPrefix, reframeRepoPath } = await import('../../drift/git-diff.js');
    const prefix = (await getRepoPrefix(absDir)) ?? '';
    const files = changedFiles.map(f => reframeRepoPath(f, prefix)).filter((f): f is string => f !== null);
    const domains = hasSpecDomainTrigger(memories) ? await specDomainsForFiles(absDir, files) : [];
    const { decisions } = await loadDecisionStore(absDir);
    const symbols = seeds.map(s => ({ id: s.id, name: s.name, ...(s.className ? { className: s.className } : {}) }));
    const view = ctx.edgeStore ? makeFreshnessView(ctx.edgeStore, absDir) : UNVERIFIABLE_VIEW;
    const hops = maxTriggerHops(memories);
    const probe = hops > 0
      ? makeHopProbe(messageFreeTraversalIndexFor(cg, await loadTraversalIndex(absDir, cg)), symbols, hops)
      : undefined;
    return injectionFields(selectInjectedMemories(memories, { files, symbols, domains }, view, {
      includePinned: false, probe, retirement: buildRetirementGraph(decisions), graphUnavailable: !ctx.edgeStore, decisions,
    }));
  } catch (err) {
    return { injectedMemoriesNote: `Triggered memories could not be evaluated: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/** MCP dispatch entry. Returns the briefing object directly (additive-by-cast). */
export async function handleBlastRadius(input: BlastRadiusInput): Promise<unknown> {
  return computeBlastRadius(input);
}

/**
 * Whether the index commit lies between the base and HEAD (base ≤ index ≤ HEAD), so every change
 * since the index is inside the diff. False when anything cannot be resolved: then the staleness
 * marker stays.
 */
export async function indexWithinDiff(absDir: string, indexCommit: string, baseRef: string): Promise<boolean> {
  // The index commit is read from a repository artifact: only a hash is accepted, and no ref may
  // read as an option.
  if (!/^[0-9a-f]{4,64}$/i.test(indexCommit) || baseRef.startsWith('-')) return false;
  try {
    const { execFileGit } = await import('../../../utils/git-exec.js');
    const { gitPathArgs } = await import('../../../utils/git-args.js');
    const isAncestor = async (a: string, b: string) => {
      try {
        await execFileGit('git', gitPathArgs('merge-base', '--is-ancestor', `${a}^{commit}`, `${b}^{commit}`), { cwd: absDir });
        return true;
      } catch {
        return false;
      }
    };
    return await isAncestor(baseRef, indexCommit) && await isAncestor(indexCommit, 'HEAD');
  } catch {
    return false;
  }
}
