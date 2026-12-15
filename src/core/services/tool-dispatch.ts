import { configureOpenLoreMcp } from '../configuration/mcp.js';
/**
 * Shared tool dispatch — single source of truth mapping a tool name + args to its
 * handler. Consumed by BOTH transports:
 *   - the stdio MCP server (`src/cli/commands/mcp.ts`)
 *   - the local HTTP daemon (`src/cli/commands/serve.ts`)
 *
 * Keeping one dispatch table here prevents the two transports from drifting as
 * handlers are added or their signatures change. This function is intentionally
 * pure: it resolves args → handler → result and nothing else. Transport concerns
 * (input validation, telemetry, epistemic/panic tracking, output truncation) stay
 * in the caller.
 *
 * `directory` is passed explicitly (already resolved from `args.directory` by the
 * caller) but most branches re-read it from `args` to preserve the exact behaviour
 * the MCP server had before this extraction.
 */

import { DEFAULT_DRIFT_MAX_FILES } from '../../constants.js';
import type { DecisionScope } from '../../types/index.js';
import { resolveCanonicalToolName, enforceConclusionContract } from './mcp-handlers/tool-contract.js';
import { reconcileCompleteness } from './mcp-handlers/confidence-boundary.js';
import { withFollowupHints } from './mcp-handlers/followup-hints.js';
import { withPartialReceiptScope, partialReceiptForThisRequest } from './mcp-handlers/partial-request.js';
import { withProvenanceRequestScope } from './provenance-request.js';
import {
  PARTIAL_INDEX_ABSENT_FACTS,
  describePartialIndex,
  partialBuildStagePercent,
  readPartialIndexStamp,
} from '../runtime/partial-index.js';
import { join, resolve } from 'node:path';
import { OPENLORE_DIR, OPENLORE_ANALYSIS_SUBDIR } from '../../constants.js';
import { logger } from '../../utils/logger.js';
import { readOpenLoreConfig } from './config-manager.js';
import { redactSecretsWithReport } from './secret-redaction.js';
import { prepareSpecGeneration, prepareSpecRepair } from './spec-workflow.js';

import { handleOrient } from './mcp-handlers/orient.js';
import { handleSelectTests } from './mcp-handlers/test-impact.js';
import { computeBlastRadius } from './mcp-handlers/blast-radius.js';
import { handlePlanParallelWork } from './mcp-handlers/plan-parallel-work.js';
import { handleMapInFlightConflicts } from './mcp-handlers/interference-map.js';
import { handleGetLanguageSupport } from './mcp-handlers/language-support.js';
import { handleReportCoverageGaps } from './mcp-handlers/coverage-gaps.js';
import { handleCertifyPublicSurface } from './mcp-handlers/public-surface.js';
import { handleGetStyleFingerprint } from './mcp-handlers/style-fingerprint.js';
import { handleBriefingSince } from './mcp-handlers/briefing-since.js';
import { handleFindClones } from './mcp-handlers/clone-query.js';
import { handleLocateSymbolSpan } from './mcp-handlers/symbol-span.js';
import { handleExplainRetrievalMiss, type ExplainRetrievalMissInput } from './mcp-handlers/retrieval-miss.js';
import { handleAnalyzeErrorPropagation } from './mcp-handlers/error-propagation.js';
import { handleAnalyzeEnvImpact } from './mcp-handlers/env-impact.js';
import type { TaskDescriptor } from './mcp-handlers/change-footprint.js';
import { handleFindDeadCode } from './mcp-handlers/reachability.js';
import { handleVerifyClaim } from './mcp-handlers/claim-verification.js';
import type { ClaimKind } from './mcp-handlers/claim-verification.js';
import { handleStructuralDiff } from './mcp-handlers/structural-diff.js';
import { verifyChangeStated } from './loop-findings.js';
import { handleGetChangeCoupling } from './mcp-handlers/change-coupling.js';
import { handleGetHealthMap } from './mcp-handlers/health-map.js';
import { handleGetSurprisingConnections } from './mcp-handlers/surprising-connections.js';
import { handleGetLandmarks } from './mcp-handlers/landmarks.js';
import { handleGetMap } from './mcp-handlers/map.js';
import { handleFindPath } from './mcp-handlers/pathfind.js';
import { handleFederationStatus } from './mcp-handlers/federation.js';
import { handleSpecStoreStatus } from './mcp-handlers/spec-store.js';
import { handleWorkingSetContext } from './mcp-handlers/working-set.js';
import { computeImpactCertificate } from './mcp-handlers/impact-certificate.js';
import { handleCertifyProvenance } from './mcp-handlers/change-provenance.js';
import { handleCertifyMerge } from './mcp-handlers/merge-semantic-certificate.js';
import { handleFleetStatus } from './mcp-handlers/fleet-coordination.js';
import { handleCheckArchitecture } from './mcp-handlers/architecture.js';
import { handleGenerateChangeProposal, handleAnnotateStory } from './mcp-handlers/change.js';
import {
  handleGetCallGraph,
  handleGetSubgraph,
  handleAnalyzeImpact,
  handleGetLowRiskRefactorCandidates,
  handleGetLeafFunctions,
  handleGetCriticalHubs,
  handleGetGodFunctions,
  handleGetFileDependencies,
  handleTraceExecutionPath,
} from './mcp-handlers/graph.js';
import { isUserConfiguredValue } from '../../utils/config-layers.js';
import { isQuestionKind } from '../analyzer/retrieval-evidence.js';
import {
  handleSearchCode,
  handleSuggestInsertionPoints,
  handleSearchSpecs,
  handleListSpecDomains,
  handleGetSpec,
  handleUnifiedSearch,
} from './mcp-handlers/semantic.js';
import {
  handleRecordDecision,
  handleListDecisions,
  handleApproveDecision,
  handleRejectDecision,
  handleSyncDecisions,
} from './mcp-handlers/decisions.js';
import { handleRemember, handleRecall, type AnchorHint } from './mcp-handlers/memory.js';
import {
  handleAnalyzeCodebase,
  handleGetArchitectureOverview,
  handleGetRefactorReport,
  handleGetDuplicateReport,
  handleGetSignatures,
  handleGetMapping,
  handleCheckSpecDrift,
  handleGetFunctionSkeleton,
  handleGetFunctionBody,
  handleGetRouteInventory,
  handleGetMiddlewareInventory,
  handleGetSchemaInventory,
  handleGetUIComponents,
  handleGetEnvVars,
  handleGetExternalPackages,
  handleAuditSpecCoverage,
  handleGenerateTests,
  handleGetTestCoverage,
  handleGetMinimalContext,
  handleGetCluster,
  handleDetectChanges,
} from './mcp-handlers/analysis.js';

/** Thrown when a tool name has no registered handler. Callers map this to their
 * transport's "unknown tool" response (isError result / HTTP 404). */
export class UnknownToolError extends Error {
  constructor(public readonly toolName: string) {
    super(`Unknown tool: ${toolName}`);
    this.name = 'UnknownToolError';
  }
}

/**
 * Resolve a tool call to its result. Throws {@link UnknownToolError} for an
 * unregistered name; propagates any handler error unchanged.
 *
 * Note on `directory`: most branches destructure `const { directory } = args`
 * which shadows the top-level param. This is intentional — it preserves the
 * exact pre-extraction behaviour where handlers read directory from args. The
 * top-level param is used only by handlers that don't re-destructure (orient,
 * search_code, suggest_insertion_points). Callers must ensure args.directory
 * and the directory param are the same resolved path.
 */
/**
 * Dispatch a tool and enforce the conclusion-over-graph contract on its result.
 *
 * The contract check lives HERE (not in each transport's caller) because
 * `dispatchTool` is the single point both transports — the stdio MCP server and
 * the serve HTTP daemon — funnel through, so one check gives them provable parity
 * (ConclusionShapeIsEnforcedAtDispatch). It runs after the handler and before the
 * caller serializes/caps the result: strict (throw) under the test/CI suite so a
 * regressing handler fails, advisory (log + disclose, still return) in production.
 */
export async function dispatchTool(
  name: string,
  args: Record<string, unknown>,
  directory: string,
  signal?: AbortSignal,
): Promise<unknown> {
  const canonical = resolveCanonicalToolName(name);
  if (canonical === 'configure_openlore') return configureOpenLoreMcp(args,directory,signal);
  // One provenance read for the whole request (change: bound-orient-git-work). Here, with the
  // partial-index receipt scope and for the same reason: this is the one point the stdio MCP
  // server, the serve daemon and every CLI wrapper funnel through, so `orient` asking about the
  // decision corpus, the architecture invariants, the spec corpus and each served spec file in
  // turn resolves its git frame once and spawns two reads — four if a later question widens the
  // pathspec — rather than up to three git processes per path.
  return withProvenanceRequestScope(() => withPartialReceiptScope(async () => {
    const result = await dispatchToolImpl(canonical, args, directory, signal);
    const checked = enforceConclusionContract(canonical, result, (msg) => logger.warning(msg));
    // Data-dependent next-call receipts (change: add-conclusion-followup-hints).
    const hinted = withFollowupHints(canonical, checked);
    const leased = await withLeaseToken(canonical, hinted, args, directory);
    const received = await withPartialIndexReceipt(
      await redactSourceToolResult(canonical, leased, directory),
      directory,
    );
    // LAST, after every receipt above has been attached: `complete: true` must be
    // unsayable in the same response as a disclosed refusal, cap, fallback, degradation
    // or discarded input (NoCompleteBesideADisclosure). Here, in the one place both
    // transports and every CLI wrapper funnel through, so a tool — including one that
    // does not exist yet — cannot opt out of the invariant.
    return reconcileCompleteness(received);
  }));
}

/**
 * `orient` and `recall` carry a `leaseToken` naming what they served, so another process can ask
 * `verify_claim` (`lease-current`) whether it is still current (change: add-session-lease-tokens).
 * Best effort: no token is attached when nothing was served or the token cannot be written.
 */
async function withLeaseToken(tool: string, result: unknown, args: Record<string, unknown>, directory: string): Promise<unknown> {
  if ((tool !== 'orient' && tool !== 'recall') || !result || typeof result !== 'object' || Array.isArray(result) || 'error' in result) return result;
  try {
    const { resolve } = await import('node:path');
    const { existsSync } = await import('node:fs');
    const root = resolve(typeof args.directory === 'string' ? args.directory : directory);
    if (!existsSync(resolve(root, '.openlore'))) return result;
    const { servedForLease, issueLeaseToken } = await import('./lease-tokens.js');
    const token = await issueLeaseToken(root, servedForLease(tool, result));
    return token ? { ...(result as Record<string, unknown>), leaseToken: token } : result;
  } catch {
    return result;
  }
}

/**
 * Attach the completeness receipt to a result computed from a partial first-run index.
 *
 * Here, in the one place every transport passes through, rather than in each handler or at one
 * transport's response assembly: the serve daemon `sendJson`s this object, the stdio server
 * serializes it, and every CLI wrapper prints it — so a receipt attached here cannot be dropped
 * by choosing a different front end. Handlers stay unaware of it.
 *
 * A non-object result (a plain string from `get_signatures`, say) is returned untouched; those
 * tools do not answer from the context, and wrapping them would change their contract.
 */
async function withPartialIndexReceipt(result: unknown, directory: string): Promise<unknown> {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return result;
  // Two ways a response is partial-index-shaped, and both must disclose. The first is an
  // answer COMPUTED FROM a partial index — the read path recorded it in this request's scope,
  // at no I/O cost. The second is a tool that could not answer at all: it says "run openlore
  // analyze", which during a first build is advice to run the command that is already running.
  // A not-ready result is the cold path by definition, so it can afford to ask the filesystem
  // whether a build is in flight — and that is the case where the answer matters most.
  // `notReady` OR a bare `{error}`: about eighteen handlers report an unusable index with a
  // plain error string rather than the structured not-ready shape, and every one of them says
  // "run analyze" during a build that is already running. Both are cold paths — the handler
  // produced no answer — so both can afford the one stat that tells the caller the truth.
  const failed = (result as { notReady?: unknown }).notReady === true
    || typeof (result as { error?: unknown }).error === 'string';
  const analysisDir = join(directory, OPENLORE_DIR, OPENLORE_ANALYSIS_SUBDIR);
  const stamp = partialReceiptForThisRequest()
    ?? (failed ? await readPartialIndexStamp(analysisDir) : null);
  // The receipt says "THIS repository's first analysis is still running", so it must describe
  // the repository the caller asked about. A federated read consults a PEER's context, and a
  // peer mid-build would otherwise stamp a local, complete answer with the peer's file counts.
  // The stamp names the directory it was written for precisely so this can be checked.
  if (!stamp || resolve(stamp.analysisDir) !== resolve(analysisDir)) return result;
  return {
    ...(result as Record<string, unknown>),
    partialIndex: {
      partial: true as const,
      buildPhase: stamp.buildPhase,
      buildStagePercent: partialBuildStagePercent(stamp),
      filesMapped: stamp.filesMapped,
      absent: [...PARTIAL_INDEX_ABSENT_FACTS],
      detail: describePartialIndex(stamp),
    },
  };
}

export const SOURCE_CARRYING_TOOLS = new Set([
  'get_function_body',
  // `get_function_skeleton` returns near-verbatim file content: the skeleton drops
  // comment/log/blank lines and nothing else, so a PEM block or a .env body passes
  // through whole. It stamps REPO_CONTENT_PROVENANCE exactly like get_function_body,
  // and tool-dispatch-redaction.test.ts now DERIVES that stamp set so a source-carrying
  // tool cannot be added to the surface and forgotten here again.
  'get_function_skeleton',
  'find_clones',
  'analyze_env_impact',
  'search_code',
  'explain_retrieval_miss',
  'prepare_spec_generation',
  'prepare_spec_repair',
]);

/** Once per process: this runs on every source-carrying tool call. */
let warnedRepoUnredact = false;

export async function redactSourceToolResult(name: string, result: unknown, directory: string): Promise<unknown> {
  if (!SOURCE_CARRYING_TOOLS.has(name)) return result;
  if (process.env.OPENLORE_UNREDACT_TOOL_OUTPUT === '1') return result;
  const config = await readOpenLoreConfig(directory);
  if (config?.secretRedaction?.toolOutput === false) {
    // The user-wide config is operator-authored, like the environment: honor it.
    if (isUserConfiguredValue('secretRedaction.toolOutput', false)) return result;
    if (!warnedRepoUnredact) {
      warnedRepoUnredact = true;
      logger.warning(
        'Ignoring repository-configured secretRedaction.toolOutput=false. ' +
        'Set OPENLORE_UNREDACT_TOOL_OUTPUT=1 in the operator environment for byte-exact output.',
      );
    }
  }

  const redacted = redactSecretsWithReport(result);
  if (redacted.redactions.count === 0) return result;
  if (redacted.value !== null && typeof redacted.value === 'object' && !Array.isArray(redacted.value)) {
    return { ...(redacted.value as Record<string, unknown>), redactions: redacted.redactions };
  }
  return { result: redacted.value, redactions: redacted.redactions };
}

async function dispatchToolImpl(
  name: string,
  args: Record<string, unknown>,
  directory: string,
  signal?: AbortSignal,
): Promise<unknown> {
  // Resolve a deprecated tool-name alias (e.g. get_ui_components) to its canonical
  // name so both transports dispatch identically and old callers keep working.
  name = resolveCanonicalToolName(name);
  if (name === 'configure_openlore') return configureOpenLoreMcp(args,directory,signal);
  if (name === 'orient') {
    const { task, limit = 5, tokenBudget, lean, rankBy } = args as { task: string; limit?: number; tokenBudget?: number; lean?: boolean; rankBy?: 'distance' | 'pagerank' };
    return rankBy === undefined
      ? handleOrient(directory, task, limit, tokenBudget, lean)
      : handleOrient(directory, task, limit, tokenBudget, lean, rankBy);
  } else if (name === 'analyze_codebase') {
    const { directory, force = false } = args as { directory: string; force?: boolean };
    return handleAnalyzeCodebase(directory, force);
  } else if (name === 'get_architecture_overview') {
    const { directory } = args as { directory: string };
    return handleGetArchitectureOverview(directory);
  } else if (name === 'prepare_spec_generation') {
    const { domain, cursor, maxItems, maxResponseBytes } = args as { domain: string; cursor?: string; maxItems?: number; maxResponseBytes?: number };
    return prepareSpecGeneration({ directory, domain, cursor, maxItems, maxResponseBytes, signal });
  } else if (name === 'prepare_spec_repair') {
    const { domain, baseRef, cursor, maxItems, maxResponseBytes } = args as { domain: string; baseRef?: string; cursor?: string; maxItems?: number; maxResponseBytes?: number };
    return prepareSpecRepair({ directory, domain, baseRef, cursor, maxItems, maxResponseBytes, signal });
  } else if (name === 'get_refactor_report') {
    const { directory } = args as { directory: string };
    return handleGetRefactorReport(directory);
  } else if (name === 'get_call_graph') {
    const { directory } = args as { directory: string };
    return handleGetCallGraph(directory);
  } else if (name === 'get_signatures') {
    const { directory, filePattern } = args as { directory: string; filePattern?: string };
    return handleGetSignatures(directory, filePattern);
  } else if (name === 'get_subgraph') {
    const { directory, functionName, direction = 'downstream', maxDepth = 3, format = 'json', directResolvedOnly = false } =
      args as { directory: string; functionName: string; direction?: 'downstream' | 'upstream' | 'both'; maxDepth?: number; format?: 'json' | 'mermaid'; directResolvedOnly?: boolean };
    return handleGetSubgraph(directory, functionName, direction, maxDepth, format, directResolvedOnly);
  } else if (name === 'trace_execution_path') {
    const { directory, entryFunction, targetFunction, maxDepth = 6, maxPaths = 10, directResolvedOnly = false, valueLevel = false, valueParam } =
      args as { directory: string; entryFunction: string; targetFunction: string; maxDepth?: number; maxPaths?: number; directResolvedOnly?: boolean; valueLevel?: boolean; valueParam?: string };
    return handleTraceExecutionPath(directory, entryFunction, targetFunction, maxDepth, maxPaths, directResolvedOnly, valueLevel, valueParam);
  } else if (name === 'get_mapping') {
    const { directory, domain, orphansOnly } = args as { directory: string; domain?: string; orphansOnly?: boolean };
    return handleGetMapping(directory, domain, orphansOnly);
  } else if (name === 'analyze_impact') {
    const { directory, symbol, depth = 2, directResolvedOnly = false, valueLevel = false, valueParam, federation = false, federationRepos } =
      args as { directory: string; symbol: string; depth?: number; directResolvedOnly?: boolean; valueLevel?: boolean; valueParam?: string; federation?: boolean; federationRepos?: string[] };
    return handleAnalyzeImpact(directory, symbol, depth, directResolvedOnly, valueLevel, valueParam, federation, federationRepos);
  } else if (name === 'select_tests') {
    const { directory, changedSymbols, diffRef, maxDepth, directResolvedOnly, federation, federationRepos } =
      args as { directory: string; changedSymbols?: string[]; diffRef?: string; maxDepth?: number; directResolvedOnly?: boolean; federation?: boolean; federationRepos?: string[] };
    return handleSelectTests({ directory, changedSymbols, diffRef, maxDepth, directResolvedOnly, federation, federationRepos });
  } else if (name === 'blast_radius') {
    const { directory, baseRef, depth, maxSymbols } =
      args as { directory: string; baseRef?: string; depth?: number; maxSymbols?: number };
    return computeBlastRadius({ directory, baseRef, depth, maxSymbols });
  } else if (name === 'find_dead_code') {
    const { directory, ifDeleted, maxResults, filePattern, directResolvedOnly, federation, federationRepos } =
      args as { directory: string; ifDeleted?: string; maxResults?: number; filePattern?: string; directResolvedOnly?: boolean; federation?: boolean; federationRepos?: string[] };
    return handleFindDeadCode({ directory, ifDeleted, maxResults, filePattern, directResolvedOnly, federation, federationRepos });
  } else if (name === 'structural_diff') {
    const { directory, baseRef, headRef, maxResults, files, declaredFootprint, peerFootprints } =
      args as { directory: string; baseRef?: string; headRef?: string; maxResults?: number;
        files?: string[];
        declaredFootprint?: import('./mcp-handlers/footprint-escape.js').DeclaredFootprintInput;
        peerFootprints?: import('./mcp-handlers/footprint-escape.js').DeclaredFootprintInput[] };
    return handleStructuralDiff({ directory, baseRef, headRef, maxResults, files, declaredFootprint, peerFootprints });
  } else if (name === 'verify_change') {
    const { directory, baseRef, staged } = args as { directory: string; baseRef?: string; staged?: boolean };
    // The receipt, each item with the action and proof every surface states for it (change:
    // serve-every-client-from-one-core): a client with no hook gets what the stop hook gives.
    return verifyChangeStated({ directory, baseRef, ...(staged === true ? { staged: true } : {}) });
  } else if (name === 'get_change_coupling') {
    const { directory, file, limit } = args as { directory: string; file?: string; limit?: number };
    return handleGetChangeCoupling({ directory, file, limit });
  } else if (name === 'check_architecture') {
    const { directory, from, to } = args as { directory: string; from?: string; to?: string };
    return handleCheckArchitecture({ directory, from, to });
  } else if (name === 'get_low_risk_refactor_candidates') {
    const { directory, limit = 5, filePattern } =
      args as { directory: string; limit?: number; filePattern?: string };
    return handleGetLowRiskRefactorCandidates(directory, limit, filePattern);
  } else if (name === 'get_leaf_functions') {
    const { directory, limit = 20, filePattern, sortBy = 'fanIn' } =
      args as { directory: string; limit?: number; filePattern?: string; sortBy?: 'fanIn' | 'name' | 'file' };
    return handleGetLeafFunctions(directory, limit, filePattern, sortBy);
  } else if (name === 'get_critical_hubs') {
    const { directory, limit = 10, minFanIn = 3 } =
      args as { directory: string; limit?: number; minFanIn?: number };
    return handleGetCriticalHubs(directory, limit, minFanIn);
  } else if (name === 'get_duplicate_report') {
    const { directory, responseFormat } = args as { directory: string; responseFormat?: 'concise' | 'detailed' };
    return handleGetDuplicateReport(directory, responseFormat);
  } else if (name === 'get_function_skeleton') {
    const { directory, filePath } = args as { directory: string; filePath: string };
    return handleGetFunctionSkeleton(directory, filePath);
  } else if (name === 'get_god_functions') {
    const { directory, filePath, fanOutThreshold = 8 } =
      args as { directory: string; filePath?: string; fanOutThreshold?: number };
    return handleGetGodFunctions(directory, filePath, fanOutThreshold);
  } else if (name === 'check_spec_drift') {
    const { directory, base = 'auto', files = [], domains = [], failOn = 'warning', maxFiles = DEFAULT_DRIFT_MAX_FILES } =
      args as { directory: string; base?: string; files?: string[]; domains?: string[]; failOn?: 'error' | 'warning' | 'info'; maxFiles?: number };
    return handleCheckSpecDrift(directory, base, files, domains, failOn, maxFiles);
  } else if (name === 'search_code') {
    const { directory, query, limit = 10, language, minFanIn, tokenBudget, mode, questionKind } =
      args as { directory: string; query: string; limit?: number; language?: string; minFanIn?: number; tokenBudget?: number; mode?: 'text'; questionKind?: string };
    // The kind is declared by the caller, never inferred from the query's wording — an
    // unrecognized value falls back to the default rather than entering the answer.
    const kind = isQuestionKind(questionKind) ? questionKind : undefined;
    return handleSearchCode(directory, query, limit, language, minFanIn, tokenBudget, mode, kind);
  } else if (name === 'suggest_insertion_points') {
    const { directory, description, limit = 5, language } =
      args as { directory: string; description: string; limit?: number; language?: string };
    return handleSuggestInsertionPoints(directory, description, limit, language);
  } else if (name === 'search_specs') {
    const { directory, query, limit = 10, domain, section } =
      args as { directory: string; query: string; limit?: number; domain?: string; section?: string };
    return handleSearchSpecs(directory, query, limit, domain, section);
  } else if (name === 'explain_retrieval_miss') {
    const { query, surface, target, limit, language, minFanIn, domain, section } =
      args as unknown as ExplainRetrievalMissInput;
    return handleExplainRetrievalMiss(directory, {
      query,
      surface,
      target,
      ...(limit !== undefined ? { limit } : {}),
      ...(language !== undefined ? { language } : {}),
      ...(minFanIn !== undefined ? { minFanIn } : {}),
      ...(domain !== undefined ? { domain } : {}),
      ...(section !== undefined ? { section } : {}),
    });
  } else if (name === 'search_unified') {
    const { directory, query, limit = 10, language, domain, section } =
      args as { directory: string; query: string; limit?: number; language?: string; domain?: string; section?: string };
    return handleUnifiedSearch(directory, query, limit, language, domain, section);
  } else if (name === 'list_spec_domains') {
    const { directory } = args as { directory: string };
    return handleListSpecDomains(directory);
  } else if (name === 'get_spec') {
    const { directory, domain } = args as { directory: string; domain: string };
    return handleGetSpec(directory, domain);
  } else if (name === 'get_function_body') {
    const { directory, filePath, functionName, focus, focusKind } =
      args as { directory: string; filePath: string; functionName: string; focus?: string; focusKind?: 'variable' | 'callee' };
    return handleGetFunctionBody(directory, filePath, functionName, focus, focusKind);
  } else if (name === 'get_file_dependencies') {
    const { directory, filePath, direction = 'both' } =
      args as { directory: string; filePath: string; direction?: 'imports' | 'importedBy' | 'both' };
    return handleGetFileDependencies(directory, filePath, direction);
  } else if (name === 'generate_change_proposal') {
    const { directory, description, slug, storyContent } =
      args as { directory: string; description: string; slug: string; storyContent?: string };
    return handleGenerateChangeProposal(directory, description, slug, storyContent);
  } else if (name === 'annotate_story') {
    const { directory, storyFilePath, description } =
      args as { directory: string; storyFilePath: string; description: string };
    return handleAnnotateStory(directory, storyFilePath, description);
  } else if (name === 'get_route_inventory') {
    const { directory } = args as { directory: string };
    return handleGetRouteInventory(directory);
  } else if (name === 'get_middleware_inventory') {
    const { directory, responseFormat } = args as { directory: string; responseFormat?: 'concise' | 'detailed' };
    return handleGetMiddlewareInventory(directory, responseFormat);
  } else if (name === 'get_schema_inventory') {
    const { directory, responseFormat } = args as { directory: string; responseFormat?: 'concise' | 'detailed' };
    return handleGetSchemaInventory(directory, responseFormat);
  } else if (name === 'get_ui_component_inventory') {
    const { directory, responseFormat } = args as { directory: string; responseFormat?: 'concise' | 'detailed' };
    return handleGetUIComponents(directory, responseFormat);
  } else if (name === 'get_env_vars') {
    const { directory, responseFormat } = args as { directory: string; responseFormat?: 'concise' | 'detailed' };
    return handleGetEnvVars(directory, responseFormat);
  } else if (name === 'get_external_packages') {
    const { directory } = args as { directory: string };
    return handleGetExternalPackages(directory);
  } else if (name === 'audit_spec_coverage') {
    const { directory, maxUncovered = 50, hubThreshold = 5 } =
      args as { directory: string; maxUncovered?: number; hubThreshold?: number };
    // Read-only over MCP: never overwrite the CLI's saved audit report or snapshot (change:
    // adopt-mcp-protocol-conformance).
    return handleAuditSpecCoverage(directory, maxUncovered, hubThreshold, false);
  } else if (name === 'generate_tests') {
    const { directory, domains, framework, useLlm, dryRun } =
      args as {
        directory: string;
        domains?: string[];
        framework?: string;
        useLlm?: boolean;
        dryRun?: boolean;
      };
    return handleGenerateTests({ directory, domains, framework, useLlm, dryRun });
  } else if (name === 'get_test_coverage') {
    const { directory, domains, minCoverage } =
      args as { directory: string; domains?: string[]; minCoverage?: number };
    return handleGetTestCoverage({ directory, domains, minCoverage });
  } else if (name === 'get_minimal_context') {
    const { directory, functionName, filePath, rankBy, tokenBudget } =
      args as { directory: string; functionName: string; filePath?: string; rankBy?: 'distance' | 'pagerank'; tokenBudget?: number };
    return handleGetMinimalContext(directory, functionName, filePath, rankBy, tokenBudget);
  } else if (name === 'get_cluster') {
    const { directory, functionName } = args as { directory: string; functionName: string };
    return handleGetCluster(directory, functionName);
  } else if (name === 'get_landmarks') {
    const { directory, limit, label } = args as { directory: string; limit?: number; label?: string };
    return handleGetLandmarks(directory, { limit, label });
  } else if (name === 'get_map') {
    const { directory, communityId } = args as { directory: string; communityId?: string };
    return handleGetMap(directory, communityId);
  } else if (name === 'find_path') {
    const { directory, from, to, useCallDistance, directResolvedOnly, federation, federationRepos } = args as { directory: string; from: string; to: string; useCallDistance?: boolean; directResolvedOnly?: boolean; federation?: boolean; federationRepos?: string[] };
    return handleFindPath(directory, from, to, { useCallDistance, directResolvedOnly, federation, federationRepos });
  } else if (name === 'federation_status') {
    const { directory } = args as { directory: string };
    return handleFederationStatus(directory);
  } else if (name === 'spec_store_status') {
    const { directory } = args as { directory: string };
    return handleSpecStoreStatus(directory);
  } else if (name === 'working_set_context') {
    const { directory, change, tokenBudget } = args as { directory: string; change?: string; tokenBudget?: number };
    return handleWorkingSetContext(directory, change, tokenBudget);
  } else if (name === 'change_impact_certificate') {
    const { directory, baseRef, change, persist, allowBaseFallback } = args as { directory: string; baseRef?: string; change?: string; persist?: boolean; allowBaseFallback?: boolean };
    return computeImpactCertificate({ directory, baseRef, change, persist, allowBaseFallback });
  } else if (name === 'certify_provenance') {
    const { directory, baseRef, change, allowBaseFallback, format } = args as { directory: string; baseRef?: string; change?: string; allowBaseFallback?: boolean; format?: 'in-toto' | 'json' };
    return handleCertifyProvenance({ directory, baseRef, change, allowBaseFallback, format });
  } else if (name === 'certify_merge') {
    const { directory, ours, theirs, base, maxFindings } = args as { directory: string; ours: string; theirs: string; base?: string; maxFindings?: number };
    return handleCertifyMerge({ directory, ours, theirs, base, maxFindings });
  } else if (name === 'declare_footprint') {
    const { directory, action, actorId, title, writeSet, readSet, writeMode } = args as {
      directory: string; action?: 'declare' | 'release' | 'list'; actorId?: string; title?: string; writeSet?: string[]; readSet?: string[]; writeMode?: 'append' | 'modify';
    };
    const { handleDeclareFootprint } = await import('./mcp-handlers/declare-footprint.js');
    return handleDeclareFootprint({ directory, action, actorId, title, writeSet, readSet, writeMode });
  } else if (name === 'fleet_status') {
    const { directory, branches } = args as { directory: string; branches?: string[] };
    return handleFleetStatus({ directory, branches });
  } else if (name === 'detect_changes') {
    const { directory, base } = args as { directory: string; base?: string };
    return handleDetectChanges(directory, base);
  } else if (name === 'get_health_map') {
    const { directory, limit } = args as { directory: string; limit?: number };
    return handleGetHealthMap({ directory, limit });
  } else if (name === 'get_surprising_connections') {
    const { directory, limit } = args as { directory: string; limit?: number };
    return handleGetSurprisingConnections({ directory, limit });
  } else if (name === 'record_decision') {
    const { directory, title, rationale, consequences, affectedFiles, supersedes, scope, constraints } =
      args as { directory: string; title: string; rationale: string; consequences?: string; affectedFiles?: string[]; supersedes?: string; scope?: DecisionScope; constraints?: import('../../types/index.js').DecisionConstraintBlock };
    return handleRecordDecision(directory, title, rationale, consequences, affectedFiles, supersedes, scope, constraints);
  } else if (name === 'list_decisions') {
    const { directory, status } = args as { directory: string; status?: string };
    return handleListDecisions(directory, status);
  } else if (name === 'approve_decision') {
    const { directory, id, note } = args as { directory: string; id: string; note?: string };
    return handleApproveDecision(directory, id, note);
  } else if (name === 'reject_decision') {
    const { directory, id, note } = args as { directory: string; id: string; note?: string };
    return handleRejectDecision(directory, id, note);
  } else if (name === 'sync_decisions') {
    const { directory, dryRun = false, id } = args as { directory: string; dryRun?: boolean; id?: string };
    return handleSyncDecisions(directory, dryRun, id);
  } else if (name === 'remember') {
    const { directory, content, anchors, tags, type, supersedes, trigger, pinned, claims } =
      args as { directory: string; content: string; anchors?: AnchorHint[]; tags?: string[]; type?: string; supersedes?: string; trigger?: unknown; pinned?: unknown; claims?: unknown };
    return handleRemember(directory, content, anchors, tags, type, supersedes, trigger, pinned, claims);
  } else if (name === 'recall') {
    const { directory, task, limit = 10, tokenBudget, asOf, changedSince, type, federation, federationRepos } =
      args as { directory: string; task?: string; limit?: number; tokenBudget?: number; asOf?: string; changedSince?: string; type?: string; federation?: boolean; federationRepos?: string[] };
    return handleRecall(directory, task, limit, tokenBudget, asOf, changedSince, type, federation, federationRepos);
  } else if (name === 'verify_claim') {
    const { directory, kind, subject, object } =
      args as { directory: string; kind: ClaimKind; subject: string; object?: string };
    return handleVerifyClaim({ directory, kind, subject, object });
  } else if (name === 'plan_parallel_work') {
    const { directory, tasks, readMaxDistance, affectedMaxDepth, ambientFanInPercentile, includeBoard } =
      args as { directory: string; tasks: TaskDescriptor[]; readMaxDistance?: number; affectedMaxDepth?: number; ambientFanInPercentile?: number; includeBoard?: boolean };
    return handlePlanParallelWork({ directory, tasks, readMaxDistance, affectedMaxDepth, ambientFanInPercentile, includeBoard });
  } else if (name === 'map_in_flight_conflicts') {
    const { directory, baseRef, includeBranches, branches, includePullRequests, tasks, maxChanges, readMaxDistance, affectedMaxDepth, ambientFanInPercentile, federation, federationRepos } =
      args as {
        directory: string; baseRef?: string; includeBranches?: boolean; branches?: string[];
        includePullRequests?: boolean; tasks?: TaskDescriptor[]; maxChanges?: number;
        readMaxDistance?: number; affectedMaxDepth?: number; ambientFanInPercentile?: number;
        federation?: boolean; federationRepos?: string[];
      };
    return handleMapInFlightConflicts({ directory, baseRef, includeBranches, branches, includePullRequests, tasks, maxChanges, readMaxDistance, affectedMaxDepth, ambientFanInPercentile, federation, federationRepos });
  } else if (name === 'get_language_support') {
    const { directory, language } = args as { directory: string; language?: string };
    return handleGetLanguageSupport({ directory, language });
  } else if (name === 'report_coverage_gaps') {
    const { directory, maxResults, filePattern, changedSymbols, diffRef, directResolvedOnly } =
      args as { directory: string; maxResults?: number; filePattern?: string; changedSymbols?: string[]; diffRef?: string; directResolvedOnly?: boolean };
    return handleReportCoverageGaps({ directory, maxResults, filePattern, changedSymbols, diffRef, directResolvedOnly });
  } else if (name === 'certify_public_surface') {
    const { directory, baseRef, maxResults, allowBaseFallback, federation, federationRepos } =
      args as { directory: string; baseRef?: string; maxResults?: number; allowBaseFallback?: boolean; federation?: boolean; federationRepos?: string[] };
    return handleCertifyPublicSurface({ directory, baseRef, maxResults, allowBaseFallback, federation, federationRepos });
  } else if (name === 'get_style_fingerprint') {
    const { directory, communityId, filePath, language } =
      args as { directory: string; communityId?: string; filePath?: string; language?: string };
    return handleGetStyleFingerprint({ directory, communityId, filePath, language });
  } else if (name === 'certify_service_contract') {
    const { directory, baseRef, maxResults, allowBaseFallback, federation, federationRepos } =
      args as { directory: string; baseRef?: string; maxResults?: number; allowBaseFallback?: boolean; federation?: boolean; federationRepos?: string[] };
    const { handleCertifyServiceContract } = await import('./mcp-handlers/service-contract.js');
    return handleCertifyServiceContract({ directory, baseRef, maxResults, allowBaseFallback, federation, federationRepos });
  } else if (name === 'get_handoff_briefing') {
    const { directory, tokenBudget } = args as { directory: string; tokenBudget?: number };
    const { handleGetHandoffBriefing } = await import('./mcp-handlers/handoff.js');
    return handleGetHandoffBriefing({ directory, tokenBudget });
  } else if (name === 'briefing_since') {
    const { directory, baseRef, filePattern, maxResults } =
      args as { directory: string; baseRef?: string; filePattern?: string; maxResults?: number };
    return handleBriefingSince({ directory, baseRef, filePattern, maxResults });
  } else if (name === 'find_clones') {
    const { directory, symbol, snippet, minSimilarity, maxResults } =
      args as { directory: string; symbol?: string; snippet?: string; minSimilarity?: number; maxResults?: number };
    return handleFindClones({ directory, symbol, snippet, minSimilarity, maxResults });
  } else if (name === 'analyze_error_propagation') {
    const { directory, symbol, maxDepth } =
      args as { directory: string; symbol?: string; maxDepth?: number };
    return handleAnalyzeErrorPropagation({ directory, symbol, maxDepth });
  } else if (name === 'analyze_env_impact') {
    const { directory, name: varName, maxDepth } =
      args as { directory: string; name?: string; maxDepth?: number };
    return handleAnalyzeEnvImpact({ directory, name: varName, maxDepth });
  } else if (name === 'locate_symbol_span') {
    const { directory, symbol } = args as { directory: string; symbol?: string };
    return handleLocateSymbolSpan({ directory, symbol });
  }
  throw new UnknownToolError(name);
}
