import { configurationCandidateSchema } from '../../core/configuration/tool-schema.js';
import { redactSecretString } from '../../core/services/secret-redaction.js';
import { configureOpenLoreMcp } from '../../core/configuration/mcp.js';
/**
 * openlore MCP Server
 *
 * Exposes openlore's static analysis capabilities as Model Context Protocol
 * tools, usable from Cline, Claude Code, or any MCP-compatible AI agent.
 *
 * Transport: stdio (standard for editor-embedded MCP servers)
 *
 * Configuration for Cline / Claude Code:
 *   {
 *     "mcpServers": {
 *       "openlore": {
 *         "command": "node",
 *         "args": ["/path/to/openlore/dist/cli/index.js", "mcp"]
 *       }
 *     }
 *   }
 */

import { createRequire } from 'node:module';
import { resolve } from 'node:path';
const _require = createRequire(import.meta.url);
const _pkgVersion = (_require('../../../package.json') as { version: string }).version;

import { Command } from 'commander';
// The stdio transport SDK is an OPTIONAL dependency, loaded inside the command action rather than
// here: a module-scope import makes every `import openlore` — the CLI's own `--help`, the
// programmatic API, the HTTP daemon — load an SDK only `openlore mcp` uses, and fail outright when
// a host declined it (cli: OptionalFeatureDependenciesDegradeAtTheirOwnCommand).
import { loadMcpSdk, OptionalFeatureError } from './optional-features.js';
import {
  checkToolArguments,
  withToolTimeout,
  capStructuredResult,
  classifyToolError,
} from '../../core/services/mcp-handlers/tool-guard.js';

import { isErrorResult, sanitizeMcpError, validateDirectory } from '../../core/services/mcp-handlers/utils.js';
import { setActiveToolSurface } from '../../core/services/mcp-handlers/active-surface.js';
import { createTracker, updateTracker, updatePanic, resetPanicOnOrient, getFreshnessSignal, trackerToPanicState } from '../../core/services/mcp-handlers/epistemic-lease.js';
import type { EpistemicTracker } from '../../core/services/mcp-handlers/epistemic-lease.js';
import { SessionLedger, servedItems } from '../../core/services/session-ledger.js';
import {
  registerRepairBuilder,
  registerRepairHost,
  buildIndexInChildProcess,
  enableChildProcessBuilds,
  stopChildProcessBuilds,
  repairStatusFor,
  takeFirstTouchNotice,
  repairDisclosureText,
  autoInitSuppression,
} from '../../core/services/cold-start-bootstrap.js';
import type { PanicResponseMode } from '../../types/index.js';
import { readPanicState, mutatePanicStateLocked, getPanicSignalText } from '../../core/services/mcp-handlers/panic-response.js';
import { emit, setTelemetryIdentity } from '../../core/services/telemetry.js';
import { readOpenLoreConfig } from '../../core/services/config-manager.js';
import { MCP_TOOL_MAX_BYTES, LEAN_DEFAULT_PRESET, FULL_PRESET, FULL_PRESET_ALIAS } from '../../constants.js';
import { capabilityFamily, groupToolsByFamily, resolveCanonicalToolName, type CapabilityFamily } from '../../core/services/mcp-handlers/tool-contract.js';
import { CAPABILITIES as LANGUAGE_CAPABILITIES } from '../../core/analyzer/language-support.js';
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
} from '../../core/services/mcp-handlers/graph.js';
import {
  handleSearchCode,
  handleSuggestInsertionPoints,
  handleSearchSpecs,
} from '../../core/services/mcp-handlers/semantic.js';
import { dispatchTool, UnknownToolError } from '../../core/services/tool-dispatch.js';
import { ensureServeDaemon, callServeTool, isServePresetRejection, type ServeEndpoint } from '../../core/services/serve-client.js';
import { createShutdownCoordinator } from '../../utils/shutdown.js';
import { sanitizeForTerminal } from '../../utils/misc.js';
import { buildToolListPayload } from '../../core/services/mcp-standing-cost.js';
import {
  handleAnalyzeCodebase,
  handleGetArchitectureOverview,
  handleGetRefactorReport,
  handleGetDuplicateReport,
  handleGetSignatures,
  handleGetMapping,
  handleCheckSpecDrift,
  handleGetFunctionSkeleton,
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
} from '../../core/services/mcp-handlers/analysis.js';

// Re-export utilities for tests
export { sanitizeMcpError, validateDirectory };

// Re-export handlers for use by chat-tools.ts and tests
export {
  handleGetCallGraph,
  handleGetSubgraph,
  handleAnalyzeImpact,
  handleGetLowRiskRefactorCandidates,
  handleGetLeafFunctions,
  handleGetCriticalHubs,
  handleGetGodFunctions,
  handleGetFileDependencies,
  handleTraceExecutionPath,
  handleSearchCode,
  handleSuggestInsertionPoints,
  handleSearchSpecs,
  handleAnalyzeCodebase,
  handleGetArchitectureOverview,
  handleGetRefactorReport,
  handleGetDuplicateReport,
  handleGetSignatures,
  handleGetMapping,
  handleCheckSpecDrift,
  handleGetFunctionSkeleton,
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
};

// ============================================================================
// TOOL DEFINITIONS
// ============================================================================

// Spec 28 + change: fix-mcp-argument-contract — `directory` is shared by every
// tool and defaults to the server's captured launch cwd. Keep that contract in
// one short description so tools/list does not pay for a long repeated prefix.
const DIR_DESC = 'Absolute path; default cwd';

/**
 * Shared inputSchema property for the concise/detailed verbosity contract
 * (ConciseByDefaultDetailedOnRequest). A verbose list tool returns a concise
 * summary (total + a sample + a truncation receipt) by default and the full
 * payload only when `responseFormat:"detailed"` is requested.
 */
const RESPONSE_FORMAT_PROP = {
  type: 'string',
  enum: ['concise', 'detailed'],
  description: 'Output verbosity. "concise" (default): total + a sample + a truncation receipt. "detailed": the full inventory.',
} as const;

// Optional federation scope, shared by the four federation-aware conclusion tools
// (analyze_impact, select_tests, find_dead_code, find_path). Inert unless an
// `.openlore/federation.json` registry exists (built via `openlore federation add`),
// so the default surface registers no active cross-repo behavior.
// (change: add-multi-repo-federation)
const FEDERATION_PROPS = {
  federation: {
    type: 'boolean',
    description: 'Opt-in: compute across federated repos (.openlore/federation.json); no-op without a registry (default false).',
  },
  federationRepos: {
    type: 'array',
    items: { type: 'string' },
    description: 'Limit federation scope to these registry repo names (default: all).',
  },
} as const;

export const TOOL_DEFINITIONS = [
  {
    name:'configure_openlore',
    description:'Inspect repository configuration without an index or daemon; preview, apply, verify or revert a revision-bound plan. Writes require a scoped host startup grant. Does not reason with an internal model.',
    inputSchema:{type:'object',additionalProperties:false,properties:{directory:{type:'string',description:'Absolute path; default cwd'},action:{type:'string',enum:['inspect','preview','apply','verify','revert'],description:'inspect; preview a candidate; apply/verify/revert a preview plan.'},scope:{type:'string',description:'Repository-relative directory to inspect (default: root).'},candidate:configurationCandidateSchema,plan:{type:'object',description:'Exact complete preview result, unchanged, required for apply/verify/revert.'}},required:['action']},
  },
  {
    name: 'orient',
    description:
      'Returns, for a natural-language task description, in ONE call: relevant functions, source files, ' +
      'spec domains that cover them (no OpenSpec corpus: see `specSources`), depth-1 call neighbours, top insertion point candidates, ' +
      'and matching spec sections. Falls back to keyword search if the embedding server is down. ' +
      'Requires "openlore analyze" to have been run at least once.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: {
          type: 'string',
          description: DIR_DESC,
        },
        task: {
          type: 'string',
          description: 'Natural language description of the task, e.g. "add rate limiting to the HTTP API"',
        },
        limit: {
          type: 'number',
          description: 'Number of relevant functions to return (default: 5)',
        },
        tokenBudget: {
          type: 'number',
          description: 'Optional: fit the whole response to ~this many tokens: functions ranked past `limit` are added while they fit, or lowest-ranked entries are dropped (decisions never); counts in `budget`',
        },
        lean: {
          type: 'boolean',
          description: 'Return only the navigation core (relevantFunctions + callPaths + specDomains); drop provenance/change-coupling/insertion-points/specs/decisions enrichment (each reachable via expand handles or dedicated tools). Lower per-call cost for shallow "who/where" lookups.',
        },
        rankBy: {
          type: 'string',
          enum: ['distance', 'pagerank'],
          description: 'Opt-in landmark ordering (default "distance"). "pagerank" orders task-scoped landmarks by personalized PageRank seeded on the matched functions — connectivity-weighted relevance, not just nearest distance. Default output unchanged.',
        },
      },
      required: ['task'],
    },
  },
  {
    name: 'analyze_codebase',
    description:
      'USE THIS WHEN: the project has never been analyzed, or the user says the code changed ' +
      'significantly since the last run, or other tools return "no cache found". ' +
      'Builds the call graph, dependency graph, and refactor priorities — all without an LLM. ' +
      'Results are cached for 1 hour; skip this if the cache is recent.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: {
          type: 'string',
          description: DIR_DESC,
        },
        force: {
          type: 'boolean',
          description: 'Force re-analysis even if a recent cache exists (default: false)',
        },
      },
    },
  },
  {
    name: 'get_architecture_overview',
    description:
      'USE THIS WHEN: onboarding to an unknown codebase, or before planning a large feature. ' +
      'Returns domain clusters, cross-cluster dependencies, global entry points, critical hubs, and deterministic per-domain evidence. ' +
      'Run analyze_codebase first.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: {
          type: 'string',
          description: DIR_DESC,
        },
      },
    },
  },
  {
    name: 'prepare_spec_generation',
    description: 'Return paged evidence for a host to author an OpenSpec-format domain spec; works with no spec folder. Read-only; no LLM or writes.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: { type: 'string', description: DIR_DESC },
        domain: { type: 'string', description: 'Analyzed domain to document.' },
        cursor: { type: 'string', description: 'Continuation cursor.' },
        maxItems: { type: 'number', minimum: 10, maximum: 200, description: 'Page size (default 80).' },
        maxResponseBytes: { type: 'number', minimum: 8192, maximum: 225280, description: 'Byte budget (default 49,152).' },
      },
      required: ['domain'],
    },
  },
  {
    name: 'prepare_spec_repair',
    description: 'Return paged evidence for a host to repair an OpenSpec-format domain spec; no spec for the domain gives `spec-not-found`. Read-only; no LLM or writes.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: { type: 'string', description: DIR_DESC },
        domain: { type: 'string', description: 'Existing domain to repair.' },
        baseRef: { type: 'string', description: 'Drift comparison ref.' },
        cursor: { type: 'string', description: 'Continuation cursor.' },
        maxItems: { type: 'number', minimum: 10, maximum: 200, description: 'Maximum evidence records per page (default 80).' },
        maxResponseBytes: { type: 'number', minimum: 8192, maximum: 225280, description: 'Byte budget (default 49,152).' },
      },
      required: ['domain'],
    },
  },
  {
    name: 'get_refactor_report',
    description:
      'Return a prioritized list of functions that need refactoring, based on ' +
      'the cached static analysis. Issues detected: unreachable code, high fan-in ' +
      '(hub overload), high fan-out (god function), SRP violations (multi-requirement), ' +
      'and cyclic dependencies. Run analyze_codebase first.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: {
          type: 'string',
          description: DIR_DESC,
        },
      },
    },
  },
  {
    name: 'get_call_graph',
    description:
      'Return the call graph for a project: hub functions (high fan-in), ' +
      'entry points (no internal callers), and architectural layer violations. ' +
      'Run analyze_codebase first.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: {
          type: 'string',
          description: DIR_DESC,
        },
      },
    },
  },
  {
    name: 'get_duplicate_report',
    description:
      'Detect duplicate code (clone groups) across the codebase using pure static analysis. ' +
      'Detects Type 1 (exact clones — identical after whitespace/comment normalization), ' +
      'Type 2 (structural clones — same structure with renamed variables), and ' +
      'Type 3 (near-clones with Jaccard similarity ≥ 0.7 on token n-grams). ' +
      'This is the WHOLE-REPO audit of every clone group; for the pre-write "does a near-duplicate ' +
      'of THIS function already exist?" one-vs-all query, use find_clones instead. ' +
      'Returns a concise summary (stats + top clone groups + a truncation receipt) by default; ' +
      'pass responseFormat:"detailed" for the full report. ' +
      'Run analyze_codebase first.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: {
          type: 'string',
          description: DIR_DESC,
        },
        responseFormat: {
          type: 'string',
          enum: ['concise', 'detailed'],
          description: 'Output verbosity. "concise" (default): stats + the top clone groups + a truncation receipt. "detailed": the full report.',
        },
      },
    },
  },
  {
    name: 'get_signatures',
    description:
      'Return compact function and class signatures for files in a project. ' +
      'Useful for understanding a codebase\'s public API without reading full source. ' +
      'Optionally filter by file path pattern. Run analyze_codebase first.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: {
          type: 'string',
          description: DIR_DESC,
        },
        filePattern: {
          type: 'string',
          description:
            'Optional substring to filter file paths (e.g. "services", "api", ".py")',
        },
      },
    },
  },
  {
    name: 'get_subgraph',
    description:
      'Extract a subgraph of the call graph centred on ONE specific function. ' +
      'Call once per function — do not combine multiple function names in a single call. ' +
      'Useful for impact analysis ("what does X call?"), dependency tracing ' +
      '("who calls X?"), or understanding a change\'s blast radius. ' +
      'Prefer maxDepth 1 or 2; depth ≥ 3 on large projects may timeout. ' +
      'Run analyze_codebase first.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: {
          type: 'string',
          description: DIR_DESC,
        },
        functionName: {
          type: 'string',
          description: 'Name of a single function to centre the subgraph on (exact name preferred; partial substring also accepted)',
        },
        direction: {
          type: 'string',
          enum: ['downstream', 'upstream', 'both'],
          description:
            'downstream = what this function calls (default), ' +
            'upstream = who calls this function, ' +
            'both = full neighbourhood',
        },
        maxDepth: {
          type: 'number',
          description: 'Maximum traversal depth (default: 3, recommended: 1–2 to avoid timeout)',
        },
        format: {
          type: 'string',
          enum: ['json', 'mermaid'],
          description: 'Output format: "json" (default) or "mermaid" flowchart diagram',
        },
        directResolvedOnly: {
          type: 'boolean',
          description: 'Traverse only directly-resolved edges, ignoring synthesized dynamic-dispatch edges (default false).',
        },
      },
      required: ['functionName'],
    },
  },
  {
    name: 'trace_execution_path',
    description:
      'Returns all execution paths between two functions in the call graph (BFS/DFS, ' +
      'shortest first). USE THIS WHEN debugging: "how does request X reach function Y?", ' +
      '"which call chain produced this error?", "is there a path from A to B?". ' +
      'Complementary to get_subgraph — use get_subgraph for ' +
      'neighbourhood exploration, trace_execution_path for point-to-point tracing. ' +
      'Distinct from find_path: trace_execution_path enumerates the paths for debugging; ' +
      'find_path returns just the single CHEAPEST route (and accepts role/landmark selectors) for quick reachability.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: {
          type: 'string',
          description: DIR_DESC,
        },
        entryFunction: {
          type: 'string',
          description: 'Starting function name (exact or partial match)',
        },
        targetFunction: {
          type: 'string',
          description: 'Target function name (exact or partial match)',
        },
        maxDepth: {
          type: 'number',
          description: 'Maximum path length in hops (default: 6)',
        },
        maxPaths: {
          type: 'number',
          description: 'Maximum number of paths to return (default: 10, max: 50)',
        },
        directResolvedOnly: {
          type: 'boolean',
          description: 'Traverse only directly-resolved edges, ignoring synthesized dynamic-dispatch edges (default false).',
        },
        valueLevel: {
          type: 'boolean',
          description: 'Opt-in: restrict the first hop to calls data-dependent on a value via the def-use overlay; falls back to function granularity (default false).',
        },
        valueParam: {
          type: 'string',
          description: 'Entry parameter/variable to trace (with valueLevel; omit = all params).',
        },
      },
      required: ['entryFunction', 'targetFunction'],
    },
  },
  {
    name: 'get_mapping',
    description:
      'Return the requirement → function links read from the Implementation anchors of ' +
      'OpenSpec-format specs: the link state and functions of each requirement, and orphan ' +
      'functions no requirement names. No LLM. With no OpenSpec corpus it returns an error ' +
      'that names what was looked for, never an empty mapping.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: {
          type: 'string',
          description: DIR_DESC,
        },
        domain: {
          type: 'string',
          description: 'Filter by domain name (e.g. "auth", "crawler")',
        },
        orphansOnly: {
          type: 'boolean',
          description: 'Return only orphan functions (not covered by any requirement)',
        },
      },
    },
  },
  {
    name: 'check_spec_drift',
    description:
      'Return spec drift for code you changed: git-changed files compared against the ' +
      'OpenSpec-format specs that cover them. Answers "is the code in sync with the spec?". ' +
      'Distinct from its sibling audit_spec_coverage: check_spec_drift asks whether EXISTING specs still ' +
      'match code you changed (drift), while audit_spec_coverage asks what requirements/code have NO spec at all (coverage gaps). ' +
      'With no OpenSpec corpus it assesses nothing and names the spec sources it found. No LLM.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: {
          type: 'string',
          description: DIR_DESC,
        },
        base: {
          type: 'string',
          description: 'Git ref to compare against (default: auto-detect main/master)',
        },
        files: {
          type: 'array',
          items: { type: 'string' },
          description: 'Specific files to check (default: all changed files)',
        },
        domains: {
          type: 'array',
          items: { type: 'string' },
          description: 'Only check these spec domains (default: all domains)',
        },
        failOn: {
          type: 'string',
          enum: ['error', 'warning', 'info'],
          description: 'Minimum severity to report (default: "warning")',
        },
        maxFiles: {
          type: 'integer',
          minimum: 1,
          description: 'Maximum number of changed files to analyze (default: 100)',
        },
      },
    },
  },
  {
    name: 'analyze_impact',
    description:
      'Returns fan-in/out, full call chains, risk score (0–100), and refactoring strategy. ' +
      'USE THIS WHEN: you\'re about to modify a function and want to know the full consequences — ' +
      '"what breaks if I change X?", "what\'s the blast radius of modifying Y?". ' +
      'Call this before touching any non-trivial function. Run analyze_codebase first.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: {
          type: 'string',
          description: DIR_DESC,
        },
        symbol: {
          type: 'string',
          description: 'Function or method name to analyse (exact or partial match)',
        },
        depth: {
          type: 'number',
          description: 'Traversal depth for upstream/downstream chains (default: 2)',
        },
        directResolvedOnly: {
          type: 'boolean',
          description: 'Traverse only directly-resolved edges, ignoring synthesized dynamic-dispatch edges (default false).',
        },
        valueLevel: {
          type: 'boolean',
          description: 'Opt-in: narrow downstream to calls data-dependent on a value via the def-use overlay; falls back to function granularity (default false).',
        },
        valueParam: {
          type: 'string',
          description: 'Parameter/variable to trace (with valueLevel; omit = all params).',
        },
        ...FEDERATION_PROPS,
      },
      required: ['symbol'],
    },
  },
  {
    name: 'select_tests',
    description:
      'USE THIS WHEN: you changed code and want to know which tests to run — "which tests cover ' +
      'parseConfig?", "what should I run for this diff?". Walks the call graph BACKWARD from the ' +
      'change to every test that reaches it, with the reaching path per test, and always includes ' +
      'changed and new test files; each test says why it was selected. An over-approximate ' +
      'PRIORITIZER (run these first), not a sound replacement for the full suite; the response ' +
      'states its confidence and coverage. A diff resolves to the symbols that changed (formatting ' +
      'and comments are not changes); a file kept whole says why in changeGranularity. The inverse ' +
      'of report_coverage_gaps (important code NO test reaches). Deterministic, offline, no test ' +
      'run. Run analyze_codebase first.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: { type: 'string', description: DIR_DESC },
        changedSymbols: {
          type: 'array',
          maxItems: 100,
          items: { type: 'string', minLength: 1 },
          description: 'Changed function/method names. Optional — if neither this nor diffRef is given, defaults to your current working-tree changes vs HEAD.',
        },
        diffRef: {
          type: 'string',
          description: 'Git ref to diff the working tree against (e.g. "HEAD", "main"). Optional — defaults to HEAD when neither this nor changedSymbols is given.',
        },
        maxDepth: { type: 'number', description: 'Backward reachability depth (default 12)' },
        directResolvedOnly: { type: 'boolean', description: 'Traverse only directly-resolved edges, ignoring synthesized dynamic-dispatch edges (default false).' },
        ...FEDERATION_PROPS,
      },
    },
  },
  {
    name: 'blast_radius',
    description:
      'Returns one briefing of what your diff touches: deterministic analyses ' +
      'over the staged/working diff, for the symbols it ACTUALLY changed (formatting and comments ' +
      'are not changes; a file kept whole says why in changeGranularity): affected callers and ' +
      'layers (analyze_impact), the tests to run (select_tests), the anchored memories/decisions it ' +
      'will drift or orphan, and the specs it will make stale (check_spec_drift). USE THIS WHEN: ' +
      'before committing — "what is the blast radius of my changes?", "is this safe to commit?". Advisory. ' +
      'Siblings: structural_diff is the raw graph delta + newly-stale callers; ' +
      'change_impact_certificate certifies the paths a diff newly opens into a sensitive surface; ' +
      'this is the all-in-one pre-commit briefing. Run analyze_codebase first.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: { type: 'string', description: DIR_DESC },
        baseRef: { type: 'string', description: 'Git ref to diff the working tree against (e.g. "HEAD", "main"). Default HEAD (uncommitted changes).' },
        depth: { type: 'number', description: 'Impact-analysis traversal depth (default 2).' },
        maxSymbols: { type: 'number', description: 'Cap on the number of highest-fan-in changed symbols analyzed for impact (default 12). Truncation is reported.' },
      },
    },
  },
  {
    name: 'verify_change',
    description:
      'USE THIS WHEN: you just made a change and want ONE checklist before landing — "what did I ' +
      'break and what must I re-run?". One severity-ranked receipt of what the diff adds, each item ' +
      'with its subject, check, severity, and the fact behind it, plus the tests to run: removed or ' +
      're-signed functions, breaking exports and their consumers, contract breaks, env keys still ' +
      'set in infrastructure, new architecture violations, added credentials, new import cycles, ' +
      'weakened checks, phantom imports, spec drift. Composes blast_radius and structural_diff; no ' +
      'LLM. Advisory: it runs and edits nothing. Its sibling blast_radius returns the full briefing. ' +
      'Run analyze_codebase first.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: { type: 'string', description: DIR_DESC },
        baseRef: { type: 'string', description: 'Git ref to diff the working tree against (e.g. "HEAD", "main"). Default HEAD (uncommitted changes).' },
        staged: { type: 'boolean', description: 'Grade the staged diff. Fails, naming the files, when the working tree has unstaged or untracked changes.' },
      },
    },
  },
  {
    name: 'find_dead_code',
    description:
      'USE THIS WHEN: "what code is unreachable / dead?", "is anything calling X?", or ' +
      '"what becomes dead if I delete X?". Cross-language mark-and-sweep reachability from roots ' +
      '(tests, imported symbols, route handlers, main, files a config invokes) over the call graph. ' +
      'Pass ifDeleted to get the downstream-only-reachable set for a symbol. ' +
      'Results are confidence-tagged CANDIDATES, never deletion authority — dynamic dispatch, DI, ' +
      'and external consumers cause false positives, stated in the response. Run analyze_codebase first.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: { type: 'string', description: DIR_DESC },
        ifDeleted: { type: 'string', description: 'Symbol name — returns what becomes dead if it is deleted (delete-impact mode)' },
        maxResults: { type: 'number', description: 'Max candidate-dead results (default 100)' },
        filePattern: { type: 'string', description: 'Only report candidates whose file path contains this substring' },
        directResolvedOnly: { type: 'boolean', description: 'Restrict reachability to directly-resolved edges, ignoring synthesized dynamic-dispatch edges — strict certainty over completeness (default false).' },
        ...FEDERATION_PROPS,
      },
    },
  },
  {
    name: 'verify_claim',
    description:
      'Returns a deterministic verdict (confirmed | refuted | unverifiable) + a citation receipt — a ' +
      'graph computation, never an LLM guess. ' +
      'USE THIS BEFORE asserting a structural fact ("X is dead", "Y calls Z", "this is safe to change") ' +
      'or citing a decision ("ADR abc12345 governs this"). kinds: calls, reaches, ' +
      'impacts, dead, safe-to-change (structural); decision-current (is a recorded decision still ' +
      'authoritative?); decision-governed (a symbol); endpoint-implemented, ' +
      'endpoint-consumed ("METHOD /path"); tested (does a test assert on a symbol\'s output?); ' +
      'log-origin (which code prints a log line?). ' +
      '"unverifiable" is first-class when the claim hits a ' +
      'dynamic-dispatch blind spot or names an unknown decision — hedge or read the source. Run ' +
      'analyze_codebase first for structural kinds.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: { type: 'string', description: DIR_DESC },
        kind: {
          type: 'string',
          enum: ['calls', 'reaches', 'dead', 'impacts', 'safe-to-change', 'decision-current', 'decision-governed', 'endpoint-implemented', 'endpoint-consumed', 'lease-current', 'tested', 'log-origin'],
          description: 'The kind of claim to verify.',
        },
        subject: { type: 'string', description: 'A symbol, decision id, "METHOD /path", leaseToken or log line.' },
        object: { type: 'string', description: 'The second symbol — required for relational kinds (calls, reaches, impacts).' },
      },
      required: ['kind', 'subject'],
    },
  },
  {
    name: 'structural_diff',
    description:
      'USE THIS WHEN reviewing or refactoring a change: "what changed structurally?", ' +
      '"whose callers are now stale?". A graph diff (complement to git diff) between two states ' +
      '(working tree vs a ref, or two refs): functions/edges added & removed, signature changes, ' +
      'and the existing callers now STALE because a callee signature moved under them. ' +
      'Rename/move ambiguity is flagged, not guessed. Deterministic, offline. This is the raw graph delta; ' +
      'for the all-in-one pre-commit briefing use blast_radius, and for paths a diff newly opens into a ' +
      'sensitive surface use change_impact_certificate. Run analyze_codebase ' +
      'first for stale-caller analysis. Opt-in escape check: pass declaredFootprint to also flag ' +
      'symbols modified OUTSIDE the declared write-set and conflicts they open against peerFootprints.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: { type: 'string', description: DIR_DESC },
        baseRef: { type: 'string', description: 'Old state to diff against (default "HEAD")' },
        headRef: { type: 'string', description: 'New state (a git ref). Omit to use the working tree.' },
        maxResults: { type: 'number', description: 'Cap reported items per category (default 200)' },
        files: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional repository-relative files to analyze. Applied before category limits.',
        },
        declaredFootprint: {
          type: 'object',
          description:
            'OPT-IN escape check: the task\'s declared write-footprint (a plan_parallel_work `Footprint`). ' +
            'Shape { taskId?, writeSet: [{ id:"file::name", filePath?, writeMode?:append|modify }], readSet?:string[] }. ' +
            'Adds an `escapeAnalysis` block; omit = unchanged behavior.',
          properties: {
            taskId: { type: 'string', description: 'The task id, as named in plan_parallel_work.' },
            writeSet: {
              type: 'array',
              description: 'The symbols the task declared it would edit.',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string', description: 'Symbol id, "file::name".' },
                  filePath: { type: 'string', description: 'The file that holds the symbol.' },
                  writeMode: { type: 'string', enum: ['append', 'modify'], description: '"append" for pure registration-site additions (default "modify").' },
                },
                required: ['id'],
              },
            },
            readSet: { type: 'array', items: { type: 'string' }, description: 'Symbol ids the task reads but declared it would not edit.' },
          },
        },
        peerFootprints: {
          type: 'array',
          description:
            'Declared footprints of OTHER in-flight tasks (same shape as declaredFootprint). An escape ' +
            'landing in a peer\'s write-set opens a newly-reported conflict naming that peer.',
          items: { type: 'object' },
        },
      },
    },
  },
  {
    name: 'get_change_coupling',
    description:
      'USE THIS WHEN: "what changes together with this file?" or "what is the most volatile code?". ' +
      'Mined from local git history (not the call graph): co-change coupling surfaces invisible ' +
      'coupling with no import/call edge (the config + parser that move in lockstep), and ' +
      'volatility/churn flags risky high-change code. Pass a file for its coupling, or omit for the ' +
      'most-volatile overview. Advisory signal (correlation, not causation); bulk commits filtered. ' +
      'Run analyze_codebase first.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: { type: 'string', description: DIR_DESC },
        file: { type: 'string', description: 'A file to query its coupling/volatility. Omit for the most-volatile overview.' },
        limit: { type: 'number', description: 'Cap results (default 20)' },
      },
    },
  },
  {
    name: 'check_architecture',
    description:
      'USE THIS BEFORE adding an import to check it against the repo\'s architecture rules, or to ' +
      'list current architecture violations. Opt-in and inert unless the repo declares rules in ' +
      '.openlore/architecture.json (layers / forbidden / allowedOnly / required / circular / reachable / orphan / moreUnstable) or via an "Invariant:" marker ' +
      'in a synced ADR. Pre-edit mode: pass {from, to} ("may a file under <from> import <to>?") for a ' +
      'deterministic allowed/denied + the governing rule + why, BEFORE you write the code. Scan mode: ' +
      'pass only {directory} for the full current-violations report. Cross-language, offline, ' +
      'deterministic; complements (does not replace) CI linters. Run analyze_codebase first.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: { type: 'string', description: DIR_DESC },
        from: { type: 'string', description: 'Pre-edit mode: the file that would gain the import (relative or absolute). Requires "to".' },
        to: { type: 'string', description: 'Pre-edit mode: the target file path or exported symbol being imported. Requires "from".' },
      },
    },
  },
  {
    name: 'get_low_risk_refactor_candidates',
    description:
      'Return the safest functions to refactor first: low fan-in (few callers), ' +
      'low fan-out (few dependencies), no cyclic involvement, not a hub. ' +
      'Ideal starting point for incremental, low-risk refactoring sessions. ' +
      'Run analyze_codebase first.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: {
          type: 'string',
          description: DIR_DESC,
        },
        limit: {
          type: 'number',
          description: 'Maximum number of candidates to return (default: 5)',
        },
        filePattern: {
          type: 'string',
          description: 'Optional substring to restrict candidates to matching file paths',
        },
      },
    },
  },
  {
    name: 'get_leaf_functions',
    description:
      'Return functions that make no internal calls (leaves of the call graph). ' +
      'These are the safest refactoring targets: self-contained, easy to unit-test, ' +
      'zero downstream blast radius. Best entry point for bottom-up refactoring. ' +
      'Run analyze_codebase first.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: {
          type: 'string',
          description: DIR_DESC,
        },
        limit: {
          type: 'number',
          description: 'Maximum number of results to return (default: 20)',
        },
        filePattern: {
          type: 'string',
          description: 'Optional substring to restrict results to matching file paths',
        },
        sortBy: {
          type: 'string',
          enum: ['fanIn', 'name', 'file'],
          description:
            'Sort order: "fanIn" (most-called leaves first, default), "name", or "file"',
        },
      },
    },
  },
  {
    name: 'get_critical_hubs',
    description:
      'Return the highest-impact hub functions: high fan-in (many callers depend on them), ' +
      'possibly high fan-out (god functions). These require the most careful, incremental ' +
      'refactoring with broad test coverage. Includes a stability score and recommended ' +
      'approach (extract, split, facade, delegate). Run analyze_codebase first.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: {
          type: 'string',
          description: DIR_DESC,
        },
        limit: {
          type: 'number',
          description: 'Maximum number of hubs to return (default: 10)',
        },
        minFanIn: {
          type: 'number',
          description: 'Minimum fan-in threshold to be considered a hub (default: 3)',
        },
      },
    },
  },
  {
    name: 'get_function_skeleton',
    description:
      'Return a noise-stripped skeleton of a source file: logs, inline comments, and ' +
      'non-JSDoc block comments are removed while signatures, control flow (if/for/try), ' +
      'return/throw statements, and call expressions are preserved. ' +
      'Use this before refactoring a god function to get a compact structural view ' +
      'without reading thousands of lines of raw source.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: {
          type: 'string',
          description: DIR_DESC,
        },
        filePath: {
          type: 'string',
          description: 'Path to the file, relative to the project directory',
        },
      },
      required: ['filePath'],
    },
  },
  {
    name: 'get_god_functions',
    description:
      'Detect god functions (high fan-out, likely orchestrators) in the project or in a ' +
      'specific file, and return their call-graph neighborhood. ' +
      'Use this to identify which functions need to be refactored and understand what ' +
      'logical blocks to extract. Run analyze_codebase first.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: {
          type: 'string',
          description: DIR_DESC,
        },
        filePath: {
          type: 'string',
          description: 'Optional: restrict search to this file (relative path)',
        },
        fanOutThreshold: {
          type: 'number',
          description: 'Minimum fan-out to be considered a god function (default: 8)',
        },
      },
    },
  },
  {
    name: 'suggest_insertion_points',
    description:
      'Returns ranked insertion candidates with strategy, from semantic search + the call graph. ' +
      'USE THIS WHEN: you need to find where to implement a new feature — ' +
      '"where should I add rate limiting?", "where\'s the best place to add email validation?". ' +
      'Call this before writing any code; then use get_subgraph on the top candidates. ' +
      'Requires "openlore analyze --embed".',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: {
          type: 'string',
          description: DIR_DESC,
        },
        description: {
          type: 'string',
          description:
            'Natural language description of the feature to implement, ' +
            'e.g. "add retry mechanism for HTTP requests" or "validate user email on registration"',
        },
        limit: {
          type: 'number',
          description: 'Maximum number of candidates to return (default: 5)',
        },
        language: {
          type: 'string',
          description: 'Filter by language: "TypeScript", "Python", "Go", "Rust", "Ruby", "Java"',
        },
      },
      required: ['description'],
    },
  },
  {
    name: 'search_code',
    description:
      'Returns the functions that best match a natural-language query, ranked. ' +
      'USE THIS WHEN: you don\'t know which file or function handles a concept — ' +
      '"where is rate limiting implemented?", "which function validates tokens?", ' +
      '"what handles authentication?". Beats grep when the function name is unknown. ' +
      'Falls back to keyword search if the embedding server is down, and to a ' +
      'literal-text index on zero hits so strings in markup/text are still found ' +
      '(mode:"text" forces it). Use search_specs for requirements. The full-only ' +
      'explain_retrieval_miss tool diagnoses one named miss. Requires prior analysis.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: {
          type: 'string',
          description: DIR_DESC,
        },
        query: {
          type: 'string',
          description: 'Natural language query, e.g. "authenticate user with JWT"',
        },
        limit: {
          type: 'number',
          description: 'Maximum number of results to return (default: 10)',
        },
        language: {
          type: 'string',
          description: 'Filter by language: "TypeScript", "Python", "Go", "Rust", "Ruby", "Java"',
        },
        minFanIn: {
          type: 'number',
          description: 'Only return functions with at least this many callers (hub filter)',
        },
        tokenBudget: {
          type: 'number',
          description: 'Optional: cap results to ~this many tokens (highest-scored kept, exact duplicates collapsed); each hit carries an `expand` handle for get_function_body',
        },
        mode: {
          type: 'string',
          enum: ['text'],
          description: 'Set "text" to search literal strings in markup/text directly; returns file:line matches.',
        },
        questionKind: {
          type: 'string',
          enum: ['where-is', 'who-calls', 'what-gates', 'what-order', 'is-it-tested', 'why-decided'],
          description: 'What you are asking (default "where-is"). When the index cannot cover it, the answer names this kind and the tool that does answer it — or says plainly that none does.',
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'list_spec_domains',
    description:
      'List the OpenSpec-format spec domains of this project, for a targeted search_specs or get_spec call. ' +
      'With no OpenSpec corpus it returns none, with the reason and the spec sources found; search_specs serves the other spec sources.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: { type: 'string', description: DIR_DESC },
      },
    },
  },
  {
    name: 'search_specs',
    description:
      'Return the spec sections that match a question ("which spec covers X?") with their linked ' +
      'source files. `results` holds OpenSpec-format specs, from the spec index that "openlore analyze" ' +
      'builds. Query words found in ADR folders (`adrItems`) and in Spec Kit, ' +
      'BMAD and Markdown requirement files (`specItems`) come with file and line; test titles join ' +
      'them when there is no OpenSpec corpus. With no source at all it answers `no spec source found`. ' +
      'Use search_code for ' +
      'implementations; the full-only explain_retrieval_miss tool diagnoses one named miss.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: {
          type: 'string',
          description: DIR_DESC,
        },
        query: {
          type: 'string',
          description: 'Natural language query, e.g. "email validation workflow"',
        },
        limit: {
          type: 'number',
          description: 'Maximum number of results to return (default: 10)',
        },
        domain: {
          type: 'string',
          description: 'Filter by domain name (e.g. "auth", "analyzer")',
        },
        section: {
          type: 'string',
          description: 'Filter by section type: "requirements", "purpose", "design", "architecture", "entities"',
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'explain_retrieval_miss',
    description:
      'Explain why one named target missed search_code or search_specs; unlike either search, requires an exact target.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: { type: 'string', description: DIR_DESC },
        query: { type: 'string', maxLength: 1000, description: 'The query that missed, exactly as passed to the search.' },
        surface: {
          type: 'string',
          enum: ['code', 'spec'],
          description: '"code" for search_code, "spec" for search_specs.',
        },
        target: {
          type: 'object',
          additionalProperties: false,
          description: 'The result you expected the search to return.',
          properties: {
            kind: {
              type: 'string',
              enum: ['symbol', 'file', 'requirement'],
              description: '"symbol" or "file" on surface "code"; "requirement" on surface "spec".',
            },
            value: {
              type: 'string',
              minLength: 1,
              maxLength: 2048,
              description: 'A symbol name or node id, a repository-relative file path, or a requirement id.',
            },
            filePath: {
              type: 'string',
              minLength: 1,
              maxLength: 2048,
              description: 'Symbol targets only: the file that declares it, when the name is in more than one file.',
            },
          },
          required: ['kind', 'value'],
        },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: 'The limit the search used (default 10).' },
        language: { type: 'string', maxLength: 256, description: 'The language filter the search used (surface "code" only).' },
        minFanIn: { type: 'integer', minimum: 0, description: 'The minFanIn filter the search used (surface "code" only).' },
        domain: { type: 'string', maxLength: 256, description: 'The domain filter the search used (surface "spec" only).' },
        section: { type: 'string', maxLength: 256, description: 'The section filter the search used (surface "spec" only).' },
      },
      required: ['query', 'surface', 'target'],
    },
  },
  {
    name: 'search_unified',
    description:
      'USE THIS WHEN: you want to find where something is implemented AND what the spec says about it ' +
      'in a single call. Searches both code functions and spec requirements simultaneously, then ' +
      'cross-boosts results that are linked through mapping.json — so a function that implements a ' +
      'matching requirement ranks higher than one found by code search alone. ' +
      'Returns results with type "code", "spec", or "both" and a mappingBoost score. ' +
      'Requires "openlore analyze --embed". With no OpenSpec corpus only code results are returned.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: {
          type: 'string',
          description: DIR_DESC,
        },
        query: {
          type: 'string',
          description: 'Natural language query, e.g. "validate user authentication"',
        },
        limit: {
          type: 'number',
          description: 'Maximum number of results to return (default: 10)',
        },
        language: {
          type: 'string',
          description: 'Filter code results by language (e.g. "TypeScript")',
        },
        domain: {
          type: 'string',
          description: 'Filter spec results by domain name',
        },
        section: {
          type: 'string',
          description: 'Filter spec results by section type: "requirements", "purpose", etc.',
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'get_spec',
    description:
      'Return the full spec.md of one OpenSpec-format spec domain and the functions linked to it, ' +
      'when you know the domain name; search_specs searches instead. ' +
      'With no spec for that domain it returns an error.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: { type: 'string', description: DIR_DESC },
        domain: {
          type: 'string',
          description: 'Domain name as returned by list_spec_domains (e.g. "auth", "analyzer")',
        },
      },
      required: ['domain'],
    },
  },
  {
    name: 'get_function_body',
    description:
      'Return the exact source code of a named function in a file. ' +
      'Use focus plus focusKind for stored variable/callee evidence; omit both for the full implementation. ' +
      'Prior analysis enables exact byte ranges; otherwise it parses the file now and errors if no definition is found.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      dependentRequired: { focus: ['focusKind'], focusKind: ['focus'] },
      properties: {
        directory: { type: 'string', description: DIR_DESC },
        filePath: {
          type: 'string',
          description: 'File path relative to the project directory, e.g. "src/auth/jwt.ts"',
        },
        functionName: {
          type: 'string',
          description: 'Name of the function to extract, e.g. "verifyToken"',
        },
        focus: {
          type: 'string',
          maxLength: 200,
          description: 'Variable or callee name; requires focusKind.',
        },
        focusKind: {
          type: 'string',
          enum: ['variable', 'callee'],
          description: 'Required with focus; selects its evidence kind.',
        },
      },
      required: ['filePath', 'functionName'],
    },
  },
  {
    name: 'get_file_dependencies',
    description:
      'Return the file-level import dependencies for a given source file. ' +
      'Answers "what does this file import?" and "what files import this file?". ' +
      'Useful for planning refactors, understanding coupling, or scoping the blast radius ' +
      'of a change. Reads the dependency-graph.json produced by "openlore analyze".',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: { type: 'string', description: DIR_DESC },
        filePath: {
          type: 'string',
          description: 'File path relative to the project root, e.g. "src/core/analyzer/vector-index.ts"',
        },
        direction: {
          type: 'string',
          enum: ['imports', 'importedBy', 'both'],
          description: '"imports" = what this file depends on, "importedBy" = what depends on this file, "both" = both directions (default)',
        },
      },
      required: ['filePath'],
    },
  },
  {
    name: 'generate_change_proposal',
    description:
      'Write a pre-filled OpenSpec-format change proposal to <spec root>/changes/{slug}/proposal.md ' +
      '(spec root = openspecPath, default openspec) from a story, a feature description, or a spec ' +
      'delta request. Combines orient + search_specs + analyze_impact; no LLM. ' +
      'The proposal lists affected domains, touched requirements, risk scores, and insertion points. ' +
      'It creates the folder when absent; with no OpenSpec corpus it lists no spec domain. ' +
      'Run analyze_codebase first.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: {
          type: 'string',
          description: DIR_DESC,
        },
        description: {
          type: 'string',
          description:
            'Intent of the change — story title + primary AC, or a free-form feature description. ' +
            'e.g. "add retry logic to payment processing — must retry up to 3 times on timeout"',
        },
        slug: {
          type: 'string',
          description:
            'Change identifier used as the directory name, e.g. "add-payment-retry". ' +
            'Will be lowercased and hyphenated automatically.',
        },
        storyContent: {
          type: 'string',
          description:
            'Optional: full BMAD story content (markdown). If provided, it is embedded verbatim ' +
            'in the proposal for traceability.',
        },
      },
      required: ['description', 'slug'],
    },
  },
  {
    name: 'annotate_story',
    description:
      'USE THIS WHEN: you have a BMAD story file and want to auto-populate its risk_context ' +
      'section with structural analysis from the codebase. ' +
      'Reads the story file, runs orient + analyze_impact, writes the risk_context block ' +
      'directly into the file (replaces existing section or inserts it). ' +
      'Run by the Architect Agent after writing stories — eliminates manual copy-paste of ' +
      'generate_change_proposal output. Run analyze_codebase first.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: {
          type: 'string',
          description: DIR_DESC,
        },
        storyFilePath: {
          type: 'string',
          description:
            'Path to the BMAD story markdown file — relative to the project directory ' +
            'or absolute. e.g. ".bmad-method/stories/001-add-payment-retry.md"',
        },
        description: {
          type: 'string',
          description:
            'Story intent for structural analysis — use story title + primary AC. ' +
            'e.g. "add payment retry — must retry up to 3 times on timeout"',
        },
      },
      required: ['storyFilePath', 'description'],
    },
  },
  {
    name: 'get_route_inventory',
    description:
      'Return the full HTTP/API route inventory for the project: total count, breakdown by ' +
      'HTTP method and framework, and the list of individual routes with method, path, ' +
      'framework, source file, and handler name. ' +
      'Reads the pre-computed route-inventory.json artifact when available (runs in < 1 ms), ' +
      'otherwise scans source files live. ' +
      'Supports Express, Hono, Fastify, NestJS, Next.js App Router, FastAPI, Flask, Django, and more. ' +
      'Run analyze_codebase first for the fastest results.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: { type: 'string', description: DIR_DESC },
      },
    },
  },
  {
    name: 'get_middleware_inventory',
    description:
      'Return the middleware inventory for the project: all detected middleware entries with ' +
      'type (auth, cors, rate-limit, validation, logging, error-handler, custom), framework, ' +
      'source file, line number, and name. ' +
      'Reads the pre-computed middleware-inventory.json artifact when available, ' +
      'otherwise scans source files live. ' +
      'Supports Express, Hono, Fastify, NestJS, Next.js, and more. ' +
      'Returns a concise summary by default; pass responseFormat:"detailed" for the full inventory. ' +
      'Run analyze_codebase first for the fastest results.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: { type: 'string', description: DIR_DESC },
        responseFormat: RESPONSE_FORMAT_PROP,
      },
    },
  },
  {
    name: 'get_schema_inventory',
    description:
      'Return the database schema inventory for the project: all detected ORM model/table ' +
      'definitions with their fields, types, and nullability. ' +
      'Reads the pre-computed schema-inventory.json artifact when available, ' +
      'otherwise scans source files live. ' +
      'Supports Prisma, TypeORM, Drizzle ORM, and SQLAlchemy. ' +
      'Returns a concise summary by default; pass responseFormat:"detailed" for the full inventory. ' +
      'Run analyze_codebase first for the fastest results.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: { type: 'string', description: DIR_DESC },
        responseFormat: RESPONSE_FORMAT_PROP,
      },
    },
  },
  {
    name: 'get_ui_component_inventory',
    description:
      'Return the UI component inventory for the project: all detected components with ' +
      'their framework, props, source file, and line number. ' +
      'Reads the pre-computed ui-inventory.json artifact when available, ' +
      'otherwise scans source files live. ' +
      'Supports React, Vue, Svelte, and Angular. ' +
      'Returns a concise summary by default; pass responseFormat:"detailed" for the full inventory. ' +
      'Run analyze_codebase first for the fastest results.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: { type: 'string', description: DIR_DESC },
        responseFormat: RESPONSE_FORMAT_PROP,
      },
    },
  },
  {
    name: 'get_env_vars',
    description:
      'Return all environment variables referenced in the project: names, which files use them, ' +
      'whether they have a known default (from .env.example), and whether they are required ' +
      '(used without a fallback in source code). ' +
      'Reads the pre-computed env-inventory.json artifact when available, ' +
      'otherwise scans source files live. ' +
      'Supports JS/TS (process.env), Python (os.environ/os.getenv), Go (os.Getenv), Ruby (ENV[]). ' +
      'Returns a concise summary by default; pass responseFormat:"detailed" for the full inventory. ' +
      'Run analyze_codebase first for the fastest results.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: { type: 'string', description: DIR_DESC },
        responseFormat: RESPONSE_FORMAT_PROP,
      },
    },
  },
  {
    name: 'get_external_packages',
    description:
      'Return all direct external dependencies declared in package manifests: ' +
      'package.json (npm), pyproject.toml / requirements.txt (pypi), Cargo.toml (cargo), go.mod (go). ' +
      'Each entry includes name, version, ecosystem, and isDev flag. ' +
      'Reads the pre-computed external-packages.json artifact when available, ' +
      'otherwise scans manifests live. Run analyze_codebase first for the fastest results.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: { type: 'string', description: DIR_DESC },
      },
    },
  },
  {
    name: 'audit_spec_coverage',
    description:
      'Parity audit: report spec coverage gaps without any LLM call. ' +
      'Returns uncovered functions (exist in call graph but have no spec), ' +
      'hub gaps (high fan-in functions with no spec), ' +
      'orphan requirements (spec requirements with no mapped implementation), ' +
      'and stale domains (source files changed after spec was last written). ' +
      'Use this before starting a new feature to understand what needs specs, ' +
      'or to audit coverage health. Distinct from its sibling check_spec_drift: ' +
      'audit_spec_coverage finds requirements/code with NO spec (coverage gaps); ' +
      'check_spec_drift finds existing specs that no longer match changed code (drift). ' +
      'Requires "openlore analyze" to have been run.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: { type: 'string', description: DIR_DESC },
        maxUncovered: {
          type: 'number',
          description: 'Maximum uncovered functions to return (default: 50)',
        },
        hubThreshold: {
          type: 'number',
          description: 'Minimum fanIn to flag a function as a hub gap (default: 5)',
        },
      },
    },
  },
  {
    name: 'generate_tests',
    description:
      'Generate test files from the scenarios of OpenSpec-format specs; with no OpenSpec corpus it returns no file, with `reason: "no-spec-source"`. ' +
      'Supports vitest, playwright (JS/TS), pytest (Python), gtest and catch2 (C++), ' +
      'junit (Java/Kotlin) and gotest (Go). ' +
      'A THEN clause pattern engine emits real assertions for common patterns ' +
      '(HTTP status codes, property presence, error messages) without any LLM call. ' +
      'Pass useLlm:true to enrich unmatched clauses using mapped function source. ' +
      'Each generated test carries an openlore: metadata comment that get_test_coverage reads. ' +
      'Defaults to dryRun:true — set dryRun:false to write files to disk.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: {
          type: 'string',
          description: DIR_DESC,
        },
        domains: {
          type: 'array',
          items: { type: 'string' },
          description: 'Only generate tests for these spec domains (omit for all)',
        },
        framework: {
          type: 'string',
          enum: ['vitest', 'playwright', 'pytest', 'gtest', 'catch2', 'junit', 'gotest', 'auto'],
          description: 'Test framework (default: auto-detect from project files)',
        },
        useLlm: {
          type: 'boolean',
          description: 'Use LLM to fill in assertions the pattern engine cannot match',
        },
        dryRun: {
          type: 'boolean',
          description: 'Preview generated content without writing files (default: true)',
        },
      },
    },
  },
  {
    name: 'get_test_coverage',
    description:
      'Report which scenarios of OpenSpec-format specs have a test. ' +
      'Scans test files for // openlore: {JSON} or # openlore: {JSON} metadata tags ' +
      '(added automatically by generate_tests). ' +
      'Returns coverage percentage by domain, a list of uncovered scenarios, ' +
      'and flags domains where spec drift was detected. ' +
      'With no OpenSpec corpus `coveragePercent` is null with the reason, never 0. ' +
      'Use minCoverage to enforce a CI coverage gate.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: {
          type: 'string',
          description: DIR_DESC,
        },
        domains: {
          type: 'array',
          items: { type: 'string' },
          description: 'Only check these spec domains (omit for all)',
        },
        minCoverage: {
          type: 'number',
          description: 'Report belowThreshold:true if effective coverage is below this percentage',
        },
      },
    },
  },
  {
    name: 'get_minimal_context',
    description:
      'Return the minimum context needed to safely modify a function: ' +
      'its signature and body, direct callers (signatures only), direct callees (signatures only), ' +
      'and which test files cover it. ' +
      'Use this instead of orient when you already know exactly which function to modify. ' +
      'Typically 200-600 tokens vs orient\'s 2000+. Run analyze_codebase first.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: { type: 'string', description: DIR_DESC },
        functionName: { type: 'string', description: 'Exact function or method name' },
        filePath: {
          type: 'string',
          description: 'Optional relative file path to disambiguate when multiple functions share the name',
        },
        rankBy: {
          type: 'string',
          enum: ['distance', 'pagerank'],
          description: 'Opt-in caller/callee ordering (default "distance"). "pagerank" orders neighbours by personalized PageRank seeded on the target and attaches a per-neighbour `relevance`. Default output unchanged.',
        },
        tokenBudget: {
          type: 'number',
          description: 'Optional (pagerank mode): cap callers+callees to ~this many tokens, keeping highest-relevance neighbours and reporting `omittedForBudget` instead of truncating.',
        },
      },
      required: ['functionName'],
    },
  },
  {
    name: 'get_cluster',
    description:
      'Return all functions in the same community as the given function. ' +
      'Communities are computed via label propagation on the call graph at analyze time — ' +
      'tightly coupled functions land in the same cluster regardless of directory. ' +
      'Use this to understand the "blast radius neighbourhood" without traversing the graph manually. ' +
      'Run analyze_codebase first.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: { type: 'string', description: DIR_DESC },
        functionName: { type: 'string', description: 'Function name to look up the community for' },
      },
      required: ['functionName'],
    },
  },
  {
    name: 'get_landmarks',
    description:
      'Whole-repo structural anchors as LABELED signals with evidence: the union of ' +
      'hub/orchestrator/chokepoint/volatile/entrypoint/dead (each per-signal tool exposes only one). ' +
      'Each function carries its earned labels + raw evidence (e.g. hub:{fanIn}); no blended score — ' +
      'rank as your task needs. Optionally filter to one label. Run analyze_codebase first.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: { type: 'string', description: DIR_DESC },
        limit: { type: 'number', description: 'Max landmarks to return, ordered by fan-in (default: 20, max: 200)' },
        label: { type: 'string', description: 'Optional: return only landmarks carrying this label (hub | orchestrator | chokepoint | volatile | entrypoint | dead)' },
      },
    },
  },
  {
    name: 'get_map',
    description:
      'The lay of the land: a coarse-to-fine map of the call graph. With no communityId, returns the ' +
      'REGION view — each code community as a super-node (label, size, top files, top landmark) plus ' +
      'weighted inter-region connections, no function bodies — so you can see where regions connect ' +
      'without reading any code. Pass a communityId to drill into one region at function granularity. ' +
      'Run analyze_codebase first.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: { type: 'string', description: DIR_DESC },
        communityId: { type: 'string', description: 'Optional: drill into this region (a communityId from the region view) at function granularity' },
      },
    },
  },
  {
    name: 'find_path',
    description:
      'Find the route from A to B in the call graph. `from`/`to` may be exact/fuzzy function names ' +
      'OR selectors: landmark:<id>, role:entrypoint|hub|sink, file:<path>. Returns the single ' +
      'CHEAPEST path (by call-distance, or fewest hops if useCallDistance=false) plus a few bounded ' +
      'alternates and a reason — not a raw multi-path dump. "No path within budget" is an explicit ' +
      'answer. Distinct from trace_execution_path, which enumerates ALL paths for debugging: reach for ' +
      'find_path to select the cheapest route (by name, role, or landmark), trace_execution_path to see every path. ' +
      'Run analyze_codebase first.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: { type: 'string', description: DIR_DESC },
        from: { type: 'string', description: 'Start endpoint: a function name, or landmark:<id> / role:entrypoint|hub|sink / file:<path>' },
        to: { type: 'string', description: 'Goal endpoint: a function name, or landmark:<id> / role:entrypoint|hub|sink / file:<path>' },
        useCallDistance: { type: 'boolean', description: 'Rank by confidence-weighted call-distance (default true); false ranks by fewest hops' },
        directResolvedOnly: { type: 'boolean', description: 'Traverse only directly-resolved edges, ignoring synthesized dynamic-dispatch edges (default false).' },
        ...FEDERATION_PROPS,
      },
      required: ['from', 'to'],
    },
  },
  {
    name: 'federation_status',
    description:
      'Report the multi-repo federation registry (.openlore/federation.json) and each registered ' +
      'repo\'s live index state (indexed/stale/unindexed/missing). Index-of-indexes: no merged graph. Read-only.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: { type: 'string', description: DIR_DESC },
      },
    },
  },
  {
    name: 'spec_store_status',
    description:
      'Report the health of a spec-store binding: an external spec repository (.openlore/config.json ' +
      '"specStore") whose declared target/reference repositories are resolved against the federation ' +
      'registry. Returns conclusion-shaped findings with stable codes (target-unresolved, index-stale, ' +
      'reference-missing, …) and pasteable remediations. Read-only; never blocks.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: { type: 'string', description: DIR_DESC },
      },
    },
  },
  {
    name: 'working_set_context',
    description:
      'Assemble the working-set structural briefing for an active change in a spec-store binding: ' +
      'orient, generalized from one repo to the change\'s target repositories. Reads the change\'s ' +
      'proposal under the bound store, orients each resolved+indexed target on that intent, and returns ' +
      'ONE deterministic, token-budgeted briefing whose items are attributed per target (symbol, callers, ' +
      'spec domains, insertion points) plus fresh in-scope anchored intent. Conclusion-shaped, read-only, ' +
      'never blocks; orphaned intent is withheld and drifted intent is flagged. No LLM.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: { type: 'string', description: DIR_DESC },
        change: { type: 'string', description: 'The active change id to brief (its proposal lives under the bound store).' },
        tokenBudget: { type: 'number', description: 'Cap the merged briefing to ~this many tokens (default 8000).' },
      },
    },
  },
  {
    name: 'change_impact_certificate',
    description:
      'Certify what the current diff touches before it lands. ONE conclusion-shaped certificate: blast ' +
      'radius, the paths the change NEWLY OPENS into each declared covering surface (reachable after but ' +
      'not before — computed differentially), drifted specs, and tests to run. Decays via the freshness ' +
      'lease; advisory, never blocks. Declare surfaces under "impactCertificate.surfaces". Unlike its ' +
      'change-family siblings — blast_radius (all-in-one pre-commit briefing) and structural_diff (raw graph ' +
      'delta + stale callers) — this certifies the paths a diff NEWLY OPENS into a sensitive surface. No LLM.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: { type: 'string', description: DIR_DESC },
        baseRef: { type: 'string', description: 'Git ref to diff the working tree against (default HEAD).' },
        change: { type: 'string', description: 'Change id to record on the certificate (spec-store context; default "working-tree").' },
        persist: { type: 'boolean', description: 'Persist under .openlore/impact-certificates/ so the spec-store health check can re-fire it when it decays.' },
      },
    },
  },
  {
    name: 'certify_provenance',
    description:
      'Emit a reproducible, content-addressed record of WHAT A CHANGE DOES, for attachment to the ' +
      'repo\'s supply-chain provenance (SLSA / in-toto). Composes change_impact_certificate (blast ' +
      'radius, paths newly opened into a declared surface, drifted specs, tests to run) + ' +
      'structural_diff (added/removed/re-signed functions), serialized canonically and hashed (sha256) ' +
      'so any consumer can RECOMPUTE and verify it — checkable, not merely signed. Emit as an in-toto ' +
      'predicate (format "in-toto") or standalone JSON. OpenLore emits, it does not sign. Bad base is ' +
      'fatal; boundaries disclosed (the claim is a lower bound, never "safe"). Sibling ' +
      'change_impact_certificate briefs YOUR pending diff in-session; this is the portable attestation ' +
      'a third party recomputes. No LLM.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: { type: 'string', description: DIR_DESC },
        baseRef: { type: 'string', description: 'Git ref to diff the working tree against (default HEAD).' },
        change: { type: 'string', description: 'Change id recorded on the certificate (spec-store context; default "working-tree").' },
        allowBaseFallback: { type: 'boolean', description: 'Accept the disclosed main → master → HEAD~1 base fallback instead of failing on an unresolvable base.' },
        format: { type: 'string', enum: ['in-toto', 'json'], description: 'Output shape: an unsigned in-toto Statement v1 envelope (its shape structurally checked locally), or standalone JSON (default json).'  },
      },
    },
  },
  {
    name: 'certify_merge',
    description:
      'USE THIS WHEN: before landing two branches that merge cleanly — "will these combine ' +
      'correctly, or does one break what the other calls?". Builds the call graph at the merge-base ' +
      'and each side, and reports where one side ADDS a call into a symbol the other side changed ' +
      'incompatibly or removed: the "git merges cleanly, the combination is broken" failure textual ' +
      'merge cannot see. Each finding is incompatible (removed / breaking signature) or ' +
      'potentially-incompatible (unprovable), never silently safe; the overall verdict is a sound ' +
      'lower bound ("no detected incompatibility"). Follows plan_parallel_work (dispatch) and ' +
      'map_in_flight_conflicts (in flight); the merge-tree oracle says whether git textually ' +
      'conflicts, this says what breaks when it does not. No LLM.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: { type: 'string', description: DIR_DESC },
        ours: { type: 'string', description: 'One side to merge (a git ref).' },
        theirs: { type: 'string', description: 'The other side to merge (a git ref).' },
        base: { type: 'string', description: 'Merge base to compare against (default: the git merge-base of ours and theirs).' },
        maxFindings: { type: 'number', description: 'Cap on reported conflicts (default 200).' },
      },
      required: ['ours', 'theirs'],
    },
  },
  {
    name: 'declare_footprint',
    description:
      'USE THIS WHEN: several agents work in worktrees of one clone and you start a task. Publishes ' +
      'your writeSet/readSet (symbols or files; unknown names = intended creations) to the clone\'s ' +
      'peer board and returns hazards vs live peers (the plan_parallel_work classes plus ' +
      'duplicate-intent). action: release when done, list to read. Entries end on release, merged or ' +
      'deleted branch, or 30 min idle, never on a check git could not answer. ' +
      'Advisory; peer text local-unreviewed.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: { type: 'string', description: DIR_DESC },
        action: { type: 'string', enum: ['declare', 'release', 'list'], description: 'declare (default), release, or list.' },
        actorId: { type: 'string', description: 'Stable agent id (default <branch>@<worktree>).' },
        title: { type: 'string', description: 'Task title (120 chars).' },
        writeSet: { type: 'array', items: { type: 'string' }, description: 'Symbols or files this agent will edit; a name not in the index is an intended creation.' },
        readSet: { type: 'array', items: { type: 'string' }, description: 'Symbols or files this agent depends on but will not edit.' },
        writeMode: { type: 'string', enum: ['modify', 'append'], description: '"append" for pure registration-site additions (default "modify").' },
      },
    },
  },
  {
    name: 'fleet_status',
    description:
      'USE THIS WHEN: coordinating parallel agents/branches off a moving base — "which of my ' +
      'recorded verdicts still hold, and what is the coordination picture?". Re-checks each ' +
      'recorded coordination verdict (a clean blast radius, a stable public surface, a passed ' +
      'certify_merge) against the current graph via the freshness lease: still-valid / carried / ' +
      'invalidated / needs-reverification; a verdict is never served fresh once its base moved ' +
      'without the check. Composes plan_parallel_work → map_in_flight_conflicts → certify_merge. A ' +
      'record ENDS on board-entry evidence (30 min idle, dir gone, branch deleted or merged): then ' +
      'a count with its reason, not a live verdict. A rule it could not evaluate is in ' +
      'unknownPredicates, never read as ended. Advisory.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: { type: 'string', description: DIR_DESC },
        branches: { type: 'array', items: { type: 'string' }, description: 'In-flight branches to compose the arc for (attribution + the tools to run per branch).' },
      },
    },
  },
  {
    name: 'plan_parallel_work',
    description:
      'USE THIS WHEN: before fanning N tasks out across agents/worktrees — "which of these tasks are ' +
      'safe to run concurrently, and in what order?". Given a caller-supplied task list (id + seed ' +
      'symbols/files each), returns the plan: a hazard-typed conflict graph (WAW/shared-append/RAW/WAR/' +
      'soft-coupling), a wave schedule (wave 1 = dispatch now), and the critical path (minimum rounds ' +
      'with unlimited agents). Stateless, advisory; re-invoke with remaining tasks to re-plan. Mark ' +
      'registration-site touches writeMode:"append" so they are not falsely serialized. Same hazard ' +
      'classifier as map_in_flight_conflicts, different input: this plans a caller-supplied task list, ' +
      'map_in_flight_conflicts harvests changes already in flight (branches/PRs). Run ' +
      'analyze_codebase first.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: { type: 'string', description: DIR_DESC },
        tasks: {
          type: 'array',
          description: 'Task descriptors; each needs an id and ≥1 seed (symbol or file). The list is never invented or decomposed.',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Unique task id within this call.' },
              seedSymbols: { type: 'array', items: { type: 'string' }, description: 'Symbol names/ids the task will edit.' },
              seedFiles: { type: 'array', items: { type: 'string' }, description: 'File paths the task will edit (every symbol in the file enters the write-set).' },
              intent: { type: 'string', description: 'Optional intent text (widens sparse seeds only; never guesses edits).' },
              writeMode: { type: 'string', enum: ['append', 'modify'], description: '"append" for pure registration-site additions (default "modify").' },
            },
            required: ['id'],
          },
        },
        includeBoard: { type: 'boolean', description: 'Also plan the live peer-board agents (declare_footprint) as tasks board:<actorId>.' },
      },
      required: ['tasks'],
    },
  },
  {
    name: 'map_in_flight_conflicts',
    description:
      'USE THIS WHEN: many humans/agents edit one codebase and you want to know, before merge, ' +
      'which in-flight changes collide. Builds ONE conflict graph over local branches, open PRs ' +
      '(via gh), and supplied agent task descriptors. Each footprint comes from the ACTUAL diff ' +
      '(per-symbol append vs modify, so two PRs appending disjoint registry entries do NOT falsely ' +
      'conflict); the WAW/RAW/shared-append/WAR classifier runs across all of them. Per conflict: ' +
      'the two actors, hazard, shared symbols, landing order, and git merge-tree textualMerge. A ' +
      'change whose diff can\'t be fetched or whose symbols don\'t resolve is "not assessed", never ' +
      '"no conflict". Read-only, advisory. Same classifier as plan_parallel_work, which plans a ' +
      'caller-supplied task list instead. Run analyze_codebase first.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: { type: 'string', description: DIR_DESC },
        baseRef: { type: 'string', description: 'Git ref every change is diffed against (default: resolved default branch).' },
        includeBranches: { type: 'boolean', description: 'Include local branches ahead of base (default true).' },
        branches: { type: 'array', items: { type: 'string' }, description: 'Restrict to these branch names (default: all ahead of base).' },
        includePullRequests: { type: 'boolean', description: 'Include open PRs via gh (default true; absent gh degrades).' },
        tasks: {
          type: 'array',
          description: 'Optional agent task descriptors that join as first-class nodes (plan_parallel_work shape: id + seedSymbols/seedFiles + optional writeMode).',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Unique task id within this call.' },
              seedSymbols: { type: 'array', items: { type: 'string' }, description: 'Symbol names/ids the task will edit.' },
              seedFiles: { type: 'array', items: { type: 'string' }, description: 'File paths the task will edit (every symbol in the file enters the write-set).' },
              intent: { type: 'string', description: 'Optional intent text (widens sparse seeds only; never guesses edits).' },
              writeMode: { type: 'string', enum: ['append', 'modify'], description: '"append" for pure registration-site additions (default "modify").' },
            },
            required: ['id'],
          },
        },
        maxChanges: { type: 'number', description: 'Cap on assessed changes (default 40).' },
        ...FEDERATION_PROPS,
      },
    },
  },
  {
    name: 'get_language_support',
    description:
      'USE THIS WHEN: a result for a file looks empty or weak and you need to know whether ' +
      'that means "nothing found" or "this language is only partly supported". Returns the ' +
      `capability matrix (${LANGUAGE_CAPABILITIES.join(', ')}) for the repo's DETECTED languages, or, with a ` +
      '`language` name, that one language (an unknown language returns an all-unsupported record, never ' +
      'an error). An unsupported capability yields nothing, never a guess. Repo mode needs analyze_codebase ' +
      'first; a named language does not.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: { type: 'string', description: DIR_DESC },
        language: { type: 'string', description: 'Optional: a specific language name (e.g. "Go", "Kotlin"). Omit to report the repo\'s detected languages.' },
      },
    },
  },
  {
    name: 'report_coverage_gaps',
    description:
      'USE THIS WHEN: you need to know which important code has NO test reaching it — "is the risky ' +
      'part of this change tested?", where to start improving coverage, or the untested HUBS ' +
      'ranked. Computes the structural inverse of select_tests over the whole graph (functions in ' +
      'no test\'s reachable set), ranked by hub/chokepoint significance. SOUND DIRECTION ONLY: it ' +
      'reports "no reaching test" and NEVER claims a symbol is "tested"; reachable-from-a-test is ' +
      'not behavior-verified. Distinct from find_dead_code (a gap with no caller at all is labeled ' +
      'also-dead) and from get_test_coverage (spec-tag based). No runtime, no coverage tool, ' +
      'deterministic. Scope to a diff (changedSymbols/diffRef) or a region (filePattern). Run ' +
      'analyze_codebase first.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: { type: 'string', description: DIR_DESC },
        maxResults: { type: 'number', description: 'Limit reported gaps (default 100, capped 500).' },
        filePattern: { type: 'string', description: 'Only report gaps whose file path contains this substring (region scope).' },
        changedSymbols: { type: 'array', items: { type: 'string' }, description: 'Restrict to gaps among these changed symbols (diff scope).' },
        diffRef: { type: 'string', description: 'Git ref to diff the working tree against for diff scope (e.g. "HEAD", "main").' },
        directResolvedOnly: { type: 'boolean', description: 'Count only directly-resolved edges as test-reach (ignore synthesized dynamic-dispatch); reports more gaps, more certainly. Default false.' },
      },
    },
  },
  {
    name: 'certify_public_surface',
    description:
      'USE THIS WHEN: shipping a library change — "did I break my consumers\' contract?" ' +
      '(removed/renamed export, new required param, narrowed param or WIDENED return type). No base ' +
      'ref: the PUBLIC SURFACE (exports + signatures). With a base ref: a breaking-change VERDICT ' +
      'for the working-tree diff, each changed export breaking | non-breaking | ' +
      'potentially-breaking; a breaking one is breaking-consumed (with consumers) or ' +
      'breaking-unconsumed-in-index (never "safe"); federation also counts indexed sibling repos. ' +
      'Breakages accepted in .openlore/public-surface-baseline.jsonl are listed as accepted. ' +
      'Unprovable = potentially-breaking. Renames stay renames. Distinct from ' +
      'change_impact_certificate (paths into a surface). Signatures: TS/JS/Python; others ' +
      'fail-soft. Run analyze_codebase first.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: { type: 'string', description: DIR_DESC },
        baseRef: { type: 'string', description: 'Git ref to diff the working tree\'s public surface against (e.g. "HEAD", "main"). Omit to return the surface itself.' },
        maxResults: { type: 'number', description: 'Limit the surface listing in surface mode (default 200, capped 500).' },
        ...FEDERATION_PROPS,
      },
    },
  },
  {
    name: 'get_style_fingerprint',
    description:
      'USE THIS WHEN: you are about to write or edit code and want to match the house style instead ' +
      'of your training default. Returns a DESCRIPTIVE idiom profile measured from the AST: per ' +
      'language, the dominant choice for a fixed set of idioms (arrow vs. declared function, const ' +
      'vs. let, ternary vs. if, await vs. .then, template vs. concatenation, function-naming case) ' +
      'as { dominant, ratio, samples }. Repository profile by default; pass communityId for a ' +
      'region (from get_map) or filePath for one file. An idiom below the evidence floor, or one ' +
      'the language or formatter enforces (Go ties case to visibility), reports a null signal, ' +
      'never a guess. No lint judgment, no composite style score. Languages: TypeScript, ' +
      'JavaScript, Python, Go (others fail-soft). Run analyze_codebase first.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: { type: 'string', description: DIR_DESC },
        communityId: { type: 'string', description: 'Profile one community/region by id (list ids with get_map).' },
        filePath: { type: 'string', description: 'Profile a single file (exact path or a unique path suffix). Most specific scope: if both filePath and communityId are given, filePath wins.' },
        language: { type: 'string', description: 'Restrict the returned languages to this one (e.g. "TypeScript").' },
      },
    },
  },
  {
    name: 'certify_service_contract',
    description:
      'USE THIS WHEN: you change an OpenAPI, protobuf or GraphQL schema or the code serving it. Unlike ' +
      'certify_public_surface (exported code), this certifies the HTTP contract. No baseRef: declared ' +
      'operations and parity with indexed route handlers. With baseRef: a closed-table verdict per ' +
      'changed element vs the merge-base (breaking | dangerous | non-breaking | potentially-breaking), ' +
      'breaking ones with their in-repo client call sites, and a suggestedBump. An unreadable spec is ' +
      'notAssessed, never unchanged. Advisory findings can be gated by enforcement.policy.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: { type: 'string', description: DIR_DESC },
        baseRef: { type: 'string', description: 'Compare with this ref (its merge-base with HEAD).' },
        maxResults: { type: 'number', description: 'Cap per list (default 100, max 1000).' },
        allowBaseFallback: { type: 'boolean', description: 'Fall back to the default branch when baseRef does not resolve (disclosed).' },
        federation: { type: 'boolean', description: 'Also census client call sites in indexed sibling repositories (.openlore/federation.json). A service\'s consumers are usually not in its own repository; every sibling not censused is disclosed.' },
        federationRepos: { type: 'array', items: { type: 'string' }, maxItems: 100, description: 'Limit the federation census to these registry repo names (default: all).' },
      },
    },
  },
  {
    name: 'get_handoff_briefing',
    description:
      'Returns the state of an in-flight change for a fresh context (after compaction, a cleared ' +
      'session, or another machine), not a prose summary. Unlike ' +
      'blast_radius (a pending diff), briefing_since (others\' landed changes) and orient (a new ' +
      'task), it hands over: the touched symbols (working tree, plus this ' +
      'session\'s commits when a session ledger is live) with callers, open OpenSpec changes naming ' +
      'them with unchecked tasks quoted, reaching tests, in-scope memories and decisions (orphaned ' +
      'ones withheld), specs that may go stale, uncommitted files, and the index lease. With no ' +
      'OpenSpec folder, `specSources` says so and spec drift is not assessed. A budget ' +
      'trims the least central sections first, with omission receipts. A clean tree says nothing is ' +
      'in flight. Reads no transcript.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: { type: 'string', description: DIR_DESC },
        tokenBudget: { type: 'number', description: 'Approximate token budget for the briefing (default 1500, 300-8000).' },
      },
    },
  },
  {
    name: 'briefing_since',
    description:
      'USE THIS WHEN: a lot changed since you last looked and you want the changes that ' +
      'STRUCTURALLY MATTER. Unlike blast_radius / change_impact_certificate (YOUR pending diff), ' +
      'this briefs everything SINCE a base ref. Changed production symbols are ranked in a fixed ' +
      'tier order, surprising-change (a hub whose file rarely changed) > hub-change > ' +
      'chokepoint-change > ordinary-change, from existing labels, NOT a weighted score; each ' +
      'carries raw evidence (fan-in, fan-out, prior churn), grouped by region, with the tests to ' +
      'run. Renames are listed under carried, and a file kept whole says why in changeGranularity; ' +
      'surprising-change is withheld when history is too shallow; a bounded briefing carries a ' +
      'truncation receipt and never drops a higher tier for a lower one. Run analyze_codebase ' +
      'first.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: { type: 'string', description: DIR_DESC },
        baseRef: { type: 'string', description: 'Git ref to brief changes SINCE (e.g. "main", a PR base, "HEAD~20"). Default "auto": resolves main → master → HEAD~1 → empty tree.' },
        filePattern: { type: 'string', description: 'Region scope — only brief changes whose file path contains this substring.' },
        maxResults: { type: 'number', description: 'Bound on briefed symbols, highest-tier-first (default 50, max 200). Overflow is reported in the truncation receipt.' },
      },
    },
  },
  {
    name: 'find_clones',
    description:
      'USE THIS WHEN: you are about to write a function — "does a near-duplicate already exist that ' +
      'I should reuse?". Unlike get_duplicate_report (the whole-repo audit of every clone group), ' +
      'this answers ONE query: `symbol` (name or name::path in the index) or `snippet` (raw code, ' +
      'checked BEFORE you write it). Returns clones ranked exact > structural (renamed identifiers) ' +
      '> near (token overlap ≥ floor), each with file, function, line range, similarity, and ' +
      'language. One-vs-all, so it works where the whole-repo O(n²) pass is skipped. An unknown ' +
      'symbol is not-found with candidates, never "unique"; a query below the evidence floor is ' +
      '"too small to compare"; the query never matches itself; HTML inline-script symbols are ' +
      'excluded. Run analyze_codebase first.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: { type: 'string', description: DIR_DESC },
        symbol: { type: 'string', description: 'A function in the index to find clones of: its name, or name::path to disambiguate. Provide exactly one of symbol or snippet.' },
        snippet: { type: 'string', description: 'Raw code to find clones of (need not be in the index) — answers the pre-write "does this already exist?". Provide exactly one of symbol or snippet.' },
        minSimilarity: { type: 'number', description: 'Near-clone Jaccard floor for this query (default 0.7, clamped to [0.1, 1]). Exact/structural matches are always included.' },
        maxResults: { type: 'number', description: 'Cap on returned matches (default 25, max 200).' },
      },
    },
  },
  {
    name: 'locate_symbol_span',
    description:
      'USE THIS WHEN: you know WHICH symbol to edit and need its exact location, instead of ' +
      're-finding it by string-matching a fresh read. Resolves `symbol` (a name, or name::path to ' +
      'disambiguate) and returns the span (startByte/endByte as UTF-16 code-unit offsets + 1-based ' +
      'startLine/endLine) with a freshness VERDICT: `fresh` (the index matches the file; safe to ' +
      'edit at, with a contentHash token), `stale` (the file changed since analysis; a re-analyze ' +
      'hint and NO offset), `ambiguous` (name::path candidates), or `not-found` (candidates). ' +
      'Unlike suggest_insertion_points (where to ADD code), this pinpoints an EXISTING symbol. ' +
      'Read-only: the host applies the edit with its own edit tool. Run analyze_codebase first.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: { type: 'string', description: DIR_DESC },
        symbol: { type: 'string', description: 'The symbol to locate: its name, or name::path to disambiguate.' },
      },
      required: ['symbol'],
    },
  },
  {
    name: 'analyze_error_propagation',
    description:
      'USE THIS WHEN: you are about to call a function ("what can it throw, and is any of it ' +
      'handled?") or you made one throw ("who is exposed, and where is it caught?"). The error ' +
      'analogue of analyze_impact: for a `symbol` (name or name::path), returns `escapes` ' +
      '(exception types that propagate OUT to callers, each with origin and call path) and ' +
      '`handledInternally` (caught here). SCOPE: TS/JS/Python/Java/C# exceptions, plus a Go ' +
      'returned-error and panic/recover model (`errorModel: go-value`); any other language returns ' +
      '`unsupported`, never an empty escape set. A SOUND LOWER BOUND: an un-analyzable callee is ' +
      'disclosed in `boundaries`, never assumed exception-free; an unknowable throw type is ' +
      '`<dynamic>`; typed catch/except matches exact type names only (no subclasses). Run ' +
      'analyze_codebase first.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: { type: 'string', description: DIR_DESC },
        symbol: { type: 'string', description: 'The function to analyze: its name, or name::path to disambiguate.' },
        maxDepth: { type: 'number', description: 'Callee-traversal depth bound (default 10, clamped to [1, 30]). Truncation is disclosed in boundaries.' },
      },
      required: ['symbol'],
    },
  },
  {
    name: 'analyze_env_impact',
    description:
      'USE THIS WHEN: you are about to remove or rename an environment variable — "what breaks?". ' +
      'The config analogue of analyze_impact: for an env var `name`, returns line-precise ' +
      '`readSites` (file/line/enclosing function, or module-level), `affectedFunctions` (callers ' +
      'that transitively reach a read), `reachingTests`, whether the var is declared with a ' +
      'default, and per-site `required` (a read with no site-local fallback is a hard break). ' +
      'SCOPE: env reads in TS/JS/Python/Go/Ruby; config-object key reads are a disclosed ' +
      'out-of-scope boundary, never guessed. An unknown var returns not-found + candidates (never ' +
      '"unused"); module-level reads and call-graph limits are disclosed in `boundaries`, so the ' +
      'blast radius is a SOUND LOWER BOUND. Run analyze_codebase first.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: { type: 'string', description: DIR_DESC },
        name: { type: 'string', description: 'The environment variable to analyze, e.g. DATABASE_URL.' },
        maxDepth: { type: 'number', description: 'Backward-reachability depth bound (default 12, clamped to [1, 30]). Truncation is disclosed in boundaries.' },
      },
      required: ['name'],
    },
  },
  {
    name: 'detect_changes',
    description:
      'Detect recently changed functions and rank them by blast radius. ' +
      'Runs git diff against a base ref (default HEAD), maps changed lines to function nodes, ' +
      'then scores each changed function by fan-in + transitive callers. ' +
      'Highest-scored functions are the riskiest to break. ' +
      'Also reports test coverage for each changed function via tested_by edges. ' +
      'Run analyze_codebase first.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: { type: 'string', description: DIR_DESC },
        base: {
          type: 'string',
          description: 'Git ref to diff against (default: HEAD). Use "HEAD~1" for last commit, "main" for branch diff.',
        },
      },
    },
  },
  {
    name: 'get_health_map',
    description:
      'Return a structural health dashboard: hubs (high fan-in), god functions (high fan-out), ' +
      'layer violations, and volatile files — aggregated in one call and ranked by severity. ' +
      'Use this as a starting point before a refactor or code review to identify the riskiest areas. ' +
      'Drill in with get_critical_hubs, get_god_functions, get_change_coupling, or find_dead_code. ' +
      'Run analyze_codebase first.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: { type: 'string', description: DIR_DESC },
        limit: {
          type: 'number',
          description: 'Max items per hotspot list and max topRisks (default: 10, max: 50)',
        },
      },
    },
  },
  {
    name: 'get_surprising_connections',
    description:
      'Find unexpected structural coupling via composite scoring: cross-community edges, ' +
      'peripheral-to-hub calls, and cross-test-boundary dependencies. ' +
      'Use before a refactor or code review to spot accidental dependencies. ' +
      'Run analyze_codebase first.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: { type: 'string', description: DIR_DESC },
        limit: {
          type: 'number',
          description: 'Max results to return (default: 15, max: 50)',
        },
      },
    },
  },
  {
    name: 'record_decision',
    description:
      'Record an architectural decision. ' +
      'Call this on a significant design choice: data structure, library, API contract, auth strategy. ' +
      'Under decision autopilot (the default unless a blocking decisions gate is installed) it is accepted ' +
      'at once as auto-approved and a human reviews it later; otherwise it is a DRAFT, and ' +
      'diff-grounded consolidation then promotes it (possibly rewording it, keeping your text as ' +
      'authorStatement), merges it, or rejects it — always with a stated reason. The response returns ' +
      'the draft id and the command that reads the verdict; re-recording a decided draft returns that ' +
      'verdict instead of a second draft. Use supersedes when a later decision replaces an earlier one.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: { type: 'string', description: DIR_DESC },
        title: { type: 'string', minLength: 1, maxLength: 4096, description: 'Short imperative statement, e.g. "Use UUIDs for decision IDs"' },
        rationale: { type: 'string', minLength: 1, maxLength: 4096, description: 'Why this decision was made' },
        consequences: { type: 'string', description: 'What changes as a result (optional)' },
        affectedFiles: {
          type: 'array',
          items: { type: 'string' },
          description: 'Source files most relevant to this decision (optional)',
        },
        supersedes: {
          type: 'string',
          description: 'ID of a prior decision this one replaces (optional)',
        },
        scope: {
          type: 'string',
          enum: ['local', 'component', 'cross-domain', 'system'],
          description: 'Decision scope. local: single file; component: single module/service; cross-domain: multiple spec domains or service contracts; system: global constraint. Only cross-domain and system generate ADR files. Defaults to component; auto-promoted to cross-domain when multiple domains inferred.',
        },
        constraints: {
          type: 'object',
          additionalProperties: false,
          description: 'Optional versioned architecture constraints. Rules use the existing layers / forbidden / allowedOnly vocabulary and inherit this decision\'s lifecycle.',
          properties: {
            version: { type: 'integer', enum: [1], description: 'Constraint format version; always 1.' },
            eligibility: {
              description: 'Whether the decision reduces to a checkable repository property: eligible (state the enforced boundary), ineligible (state why), or unclassified.',
              oneOf: [
                {
                  type: 'object', additionalProperties: false,
                  properties: {
                    status: { type: 'string', enum: ['eligible'] },
                    enforcedBoundary: { type: 'string', minLength: 1, maxLength: 4096 },
                    humanReviewRemainder: { type: 'string', minLength: 1, maxLength: 4096 },
                  },
                  required: ['status', 'enforcedBoundary'],
                },
                {
                  type: 'object', additionalProperties: false,
                  properties: {
                    status: { type: 'string', enum: ['ineligible'] },
                    reason: { type: 'string', minLength: 1, maxLength: 4096 },
                  },
                  required: ['status', 'reason'],
                },
                {
                  type: 'object', additionalProperties: false,
                  properties: { status: { type: 'string', enum: ['unclassified'] } },
                  required: ['status'],
                },
              ],
            },
            rules: {
              type: 'array',
              maxItems: 10,
              description: 'The checkable rules: layers, forbidden, or allowedOnly, each with an id and a scope.',
              items: {
                oneOf: [
                  {
                    type: 'object', additionalProperties: false,
                    properties: {
                      id: { type: 'string', minLength: 1, maxLength: 128 }, scope: { type: 'string', minLength: 1, maxLength: 256 },
                      kind: { type: 'string', enum: ['layers'] }, reason: { type: 'string', maxLength: 2048 },
                      layers: {
                        type: 'object', maxProperties: 8,
                        additionalProperties: { type: 'array', maxItems: 4, items: { type: 'string', minLength: 1, maxLength: 256 } },
                      },
                    },
                    required: ['id', 'scope', 'kind', 'layers'],
                  },
                  {
                    type: 'object', additionalProperties: false,
                    properties: {
                      id: { type: 'string', minLength: 1, maxLength: 128 }, scope: { type: 'string', minLength: 1, maxLength: 256 },
                      kind: { type: 'string', enum: ['forbidden'] }, reason: { type: 'string', maxLength: 2048 },
                      from: { type: 'string', minLength: 1, maxLength: 256 }, to: { type: 'string', minLength: 1, maxLength: 256 },
                    },
                    required: ['id', 'scope', 'kind', 'from', 'to'],
                  },
                  {
                    type: 'object', additionalProperties: false,
                    properties: {
                      id: { type: 'string', minLength: 1, maxLength: 128 }, scope: { type: 'string', minLength: 1, maxLength: 256 },
                      kind: { type: 'string', enum: ['allowedOnly'] }, reason: { type: 'string', maxLength: 2048 },
                      module: { type: 'string', minLength: 1, maxLength: 256 },
                      mayDependOn: { type: 'array', maxItems: 32, items: { type: 'string', minLength: 1, maxLength: 256 } },
                    },
                    required: ['id', 'scope', 'kind', 'module', 'mayDependOn'],
                  },
                ],
              },
            },
          },
          required: ['version', 'rules'],
        },
      },
      required: ['title', 'rationale'],
    },
  },
  {
    name: 'list_decisions',
    description:
      'List architectural decisions recorded during the current session. ' +
      'Shows draft, consolidated, verified, approved, rejected, and synced decisions. ' +
      'Use approve_decision or reject_decision to act on verified decisions, ' +
      'then sync_decisions to write them to spec.md files.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: { type: 'string', description: DIR_DESC },
        status: {
          type: 'string',
          enum: ['draft', 'consolidated', 'verified', 'phantom', 'approved', 'rejected', 'synced'],
          description: 'Filter by status (default: returns all)',
        },
      },
    },
  },
  {
    name: 'approve_decision',
    description:
      '⚠ REQUIRES EXPLICIT HUMAN AUTHORIZATION — do NOT call this tool autonomously. ' +
      'Before calling, you MUST present the decision to the user and receive an explicit ' +
      '"yes" or "approve" response. Never approve on behalf of the user. ' +
      'Approves a verified architectural decision for syncing into spec.md files. ' +
      'After approving, call sync_decisions to write the decision to the relevant spec.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: { type: 'string', description: DIR_DESC },
        id: { type: 'string', description: '8-character decision ID from list_decisions' },
        note: { type: 'string', description: 'Optional review note' },
      },
      required: ['id'],
    },
  },
  {
    name: 'reject_decision',
    description:
      'Reject a pending decision. Rejected decisions are never synced to spec files.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: { type: 'string', description: DIR_DESC },
        id: { type: 'string', description: '8-character decision ID from list_decisions' },
        note: { type: 'string', description: 'Optional reason for rejection' },
      },
      required: ['id'],
    },
  },
  {
    name: 'sync_decisions',
    description:
      'Write all approved decisions into their target OpenSpec-format spec.md files. ' +
      'Appends new Requirement blocks and Decision sections (append-only, never overwrites). ' +
      'Creates ADR files in <spec root>/decisions/ for architectural decisions. ' +
      'With no OpenSpec corpus it writes nothing and returns `skipped` with the reason. ' +
      'Pass dryRun=true to preview without writing. ' +
      'Pass id to sync a single decision by ID.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: { type: 'string', description: DIR_DESC },
        dryRun: { type: 'boolean', description: 'Preview without writing files (default: false)' },
        id: { type: 'string', description: 'Sync only this specific decision ID (default: all approved)' },
      },
    },
  },
  {
    name: 'remember',
    description:
      'Persist a durable, code-anchored memory to recall later (invariant/gotcha/rationale). Pass ' +
      'anchors (symbol and/or file) so it self-invalidates when that code changes. Optional: type ' +
      '(default note) and supersedes=<id> to retire a prior memory; re-recording the same ' +
      'content+anchor updates in place. For spec-synced decisions use record_decision.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: { type: 'string', description: DIR_DESC },
        content: { type: 'string', description: 'The memory to persist (one self-contained fact).' },
        anchors: {
          type: 'array',
          description: 'Code this memory is about; each anchor names a symbol and/or file.',
          items: {
            type: 'object',
            properties: {
              symbol: { type: 'string', description: 'Function/method name (optional)' },
              file: { type: 'string', description: 'Repo-relative file path (optional)' },
              span: { type: 'string', minLength: 1, maxLength: 2000, description: 'Exact text inside the symbol (optional); only edits to it drift the memory' },
            },
          },
        },
        tags: { type: 'array', items: { type: 'string' }, description: 'Optional retrieval tags.' },
        type: {
          type: 'string',
          enum: ['invariant', 'gotcha', 'rationale', 'convention', 'preference', 'todo', 'note'],
          description: 'Classification (default note); never inferred.',
        },
        supersedes: { type: 'string', description: 'Id of a prior memory to retire (kept queryable via asOf).' },
        trigger: {
          type: 'object',
          additionalProperties: false,
          maxProperties: 1,
          description: 'One predicate; pushed into orient/blast_radius on a match. Globs: * ? **.',
          properties: {
            fileGlob: { type: 'string', minLength: 1, maxLength: 256, description: 'Fires when a touched file matches this glob.' },
            symbolPattern: { type: 'string', minLength: 1, maxLength: 256, description: 'Fires when a touched symbol name matches this glob.' },
            specDomain: { type: 'string', minLength: 1, maxLength: 256, description: 'Fires when the touched code is in this spec domain.' },
            withinHops: { type: 'integer', minimum: 1, maximum: 20, description: 'Call hops from a touched symbol.' },
          },
        },
        pinned: { type: 'boolean', description: 'Push into every full orient briefing (cap 10).' },
        claims: {
          type: 'array',
          maxItems: 10,
          description: 'verify_claim claims it rests on; must hold now, rechecked at recall.',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['kind', 'subject'],
            properties: {
              kind: { type: 'string', enum: ['calls', 'reaches', 'dead', 'impacts', 'safe-to-change', 'decision-current'], description: 'The verify_claim kind.' },
              subject: { type: 'string', minLength: 1, maxLength: 256, description: 'A symbol, or a decision id for decision-current.' },
              object: { type: 'string', minLength: 1, maxLength: 256, description: 'The second symbol, for calls, reaches and impacts.' },
            },
          },
        },
      },
      required: ['content'],
    },
  },
  {
    name: 'recall',
    description:
      'Recall code-anchored memories (notes + decisions) for a task with a freshness verdict: fresh, ' +
      'drifted (verify), or orphaned (in needsReanchoring, never authoritative). Two authoritative ' +
      'memories on one symbol surface in unreconciled. Optional: asOf/changedSince (commit-ish) for ' +
      'history, type filter, federation (surface producer-repo memory on interfaces you call). Omit task to scan all.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        directory: { type: 'string', description: DIR_DESC },
        task: { type: 'string', description: 'What you are about to work on (optional).' },
        limit: { type: 'number', description: 'Max memories to return (default: 10).' },
        tokenBudget: { type: 'number', description: 'Optional token cap; reports withheld count.' },
        asOf: { type: 'string', description: 'Commit-ish: memory authoritative as of that commit.' },
        changedSince: { type: 'string', description: 'Commit-ish: memory recorded/invalidated after it.' },
        type: { type: 'string', description: 'Restrict notes to this type (decisions excluded when set).' },
        ...FEDERATION_PROPS,
      },
    },
  },
];

// ============================================================================
// MCP SERVER
// ============================================================================

// Annotations improve Tool Search relevance in Claude Code (BM25/regex ranking).
// RO = read-only queries, RW_I = writes but idempotent, RW = non-idempotent writes.
const _RO  = { readOnlyHint: true,  destructiveHint: false, idempotentHint: true  } as const;
const _RWI = { readOnlyHint: false, destructiveHint: false, idempotentHint: true  } as const;
const _RW  = { readOnlyHint: false, destructiveHint: false, idempotentHint: false } as const;
// Overwrites or irreversibly changes user-authored state (change: adopt-mcp-protocol-conformance).
const _RWD  = { readOnlyHint: false, destructiveHint: true, idempotentHint: false } as const;
const _RWDI = { readOnlyHint: false, destructiveHint: true, idempotentHint: true  } as const;

const TOOL_ANNOTATIONS: Record<string, typeof _RO | typeof _RWI | typeof _RW | typeof _RWD | typeof _RWDI> = {
  configure_openlore: _RWD,
  orient: _RO, analyze_codebase: _RWI, get_architecture_overview: _RO,
  prepare_spec_generation: _RO, prepare_spec_repair: _RO,
  get_refactor_report: _RO, get_call_graph: _RO, get_duplicate_report: _RO,
  get_signatures: _RO, get_subgraph: _RO, trace_execution_path: _RO,
  get_mapping: _RO, check_spec_drift: _RO, analyze_impact: _RO, select_tests: _RO, blast_radius: _RO, verify_change: _RO, find_dead_code: _RO, structural_diff: _RO, get_change_coupling: _RO, check_architecture: _RO,
  get_low_risk_refactor_candidates: _RO, get_leaf_functions: _RO,
  get_critical_hubs: _RO, get_function_skeleton: _RO, get_god_functions: _RO,
  suggest_insertion_points: _RO, search_code: _RO, list_spec_domains: _RO,
  search_specs: _RO, search_unified: _RO, get_spec: _RO, get_function_body: _RO,
  explain_retrieval_miss: _RO,
  get_file_dependencies: _RO, generate_change_proposal: _RWD, annotate_story: _RWDI,
  get_route_inventory: _RO, get_middleware_inventory: _RO,
  get_schema_inventory: _RO, get_ui_component_inventory: _RO, get_env_vars: _RO,
  get_external_packages: _RO, audit_spec_coverage: _RO, generate_tests: _RW,
  get_test_coverage: _RO, get_minimal_context: _RO, get_cluster: _RO,
  detect_changes: _RO, get_health_map: _RO, get_surprising_connections: _RO, record_decision: _RW, list_decisions: _RO,
  approve_decision: _RWI, reject_decision: _RWDI, sync_decisions: _RWI,
  remember: _RW, recall: _RO, verify_claim: _RO,
  declare_footprint: _RW,
  // Audited writers (change: adopt-mcp-protocol-conformance): `persist: true` writes a certificate,
  // and federation_status adopts newly indexed fingerprints into the federation manifest.
  spec_store_status: _RO, working_set_context: _RO, change_impact_certificate: _RWI, federation_status: _RWI,
  certify_provenance: _RO,
  get_landmarks: _RO, get_map: _RO, find_path: _RO,
  plan_parallel_work: _RO, map_in_flight_conflicts: _RO, certify_merge: _RO, fleet_status: _RO, get_language_support: _RO,
  report_coverage_gaps: _RO,
  certify_public_surface: _RO,
  get_style_fingerprint: _RO,
  briefing_since: _RO,
  get_handoff_briefing: _RO,
  certify_service_contract: _RO,
  find_clones: _RO,
  analyze_error_propagation: _RO,
  analyze_env_impact: _RO,
  locate_symbol_span: _RO,
};

/** Tool names with an explicit read/write annotation entry, for the coverage guard. */
export const ANNOTATED_TOOL_NAMES: readonly string[] = Object.keys(TOOL_ANNOTATIONS);

// Tools that can reach external entities (network / LLM) → openWorldHint: true. Audited
// (change: adopt-mcp-protocol-conformance): map_in_flight_conflicts reads pull requests through `gh`;
// record_decision starts a background consolidation that can call an LLM. generate_tests,
// generate_change_proposal, and annotate_story are local over MCP (no LLM service is passed).
// Everything else is local, deterministic, closed-world analysis.
const OPEN_WORLD_TOOLS = new Set<string>(['map_in_flight_conflicts', 'record_decision']);

/** Human-readable title from a snake_case tool name (spec-11 annotations). */
function toolTitle(name: string): string {
  return name.split('_').map(w => (w ? w[0].toUpperCase() + w.slice(1) : w)).join(' ');
}

/**
 * Full MCP `annotations` for a tool: read/write hints + title + openWorldHint
 * (spec-11) + capability family (mcp-quality: CapabilityFamilyTaxonomy). The
 * `family` is the machine-readable grouping key that makes the full surface
 * discoverable by family rather than as a flat list, so a client can present
 * ~6 families and a handful of tools per family.
 */
export function toolAnnotations(name: string): Record<string, unknown> {
  return {
    title: toolTitle(name),
    // No fallback (change: adopt-mcp-protocol-conformance): a tool without an explicit entry carries
    // no read/write hints, which MCP clients read as the conservative defaults (not read-only,
    // possibly destructive) — never as read-only. `mcp-annotations.test.ts` fails CI on the gap.
    ...(Object.prototype.hasOwnProperty.call(TOOL_ANNOTATIONS, name) ? TOOL_ANNOTATIONS[name] : {}),
    openWorldHint: OPEN_WORLD_TOOLS.has(name),
    ...(capabilityFamily(name) ? { family: capabilityFamily(name) } : {}),
  };
}

/**
 * Render a tool surface grouped by capability family, for `openlore mcp --list-tools`
 * (mcp-quality: CapabilityFamilyTaxonomy — "the full surface SHALL be discoverable by
 * family"). This is the human-facing counterpart to the machine-readable
 * `annotations.family` carried on the wire: an operator inspecting the surface sees ~6
 * family groups and the tools within one, not a flat list. Pure; returns the text.
 */
export function renderToolSurfaceByFamily(tools: Array<{ name: string }>, presetLabel: string): string {
  const groups = groupToolsByFamily(tools);
  const toolWord = tools.length === 1 ? 'tool' : 'tools';
  const familyWord = groups.length === 1 ? 'family' : 'families';
  const lines: string[] = [`OpenLore MCP tool surface — ${presetLabel} (${tools.length} ${toolWord}, ${groups.length} ${familyWord}):`];
  for (const { label, tools: familyTools } of groups) {
    lines.push('');
    lines.push(label);
    for (const t of familyTools) lines.push(`  - ${t.name}`);
  }
  return lines.join('\n');
}

/**
 * Resolve the active tool surface for a selector and render it grouped by family,
 * for `openlore mcp --list-tools`. Pure (throws on an unknown preset, exactly as
 * `selectActiveTools` does) so the grouping + selection composition is unit-testable
 * without driving the CLI process. The short-circuit in `startMcpServer` is thin glue
 * over this.
 */
export function renderActiveToolSurface(selectorOpts: { minimal?: boolean; preset?: string; allTools?: boolean }): string {
  const tools = selectActiveTools(TOOL_DEFINITIONS, selectorOpts);
  return renderToolSurfaceByFamily(tools, resolvePresetName(selectorOpts));
}

const MINIMAL_TOOLS = new Set([
  'orient', 'search_code', 'record_decision', 'detect_changes', 'check_spec_drift', 'get_health_map',
]);

// Named tool presets (Spec 14). A small, navigation-focused surface keeps the
// per-request tool-schema overhead low (the MCP best-practice: schemas for tools
// the agent never calls are pure overhead) while still exposing the graph-
// traversal tools a "how does X reach Y" task actually needs — which `minimal`
// (orient + search + governance) omits. CodeGraph wins its benchmark with a
// surface like this; openlore's was either too lean (no traversal) or all ~60.
export const TOOL_PRESETS: Record<string, Set<string>> = {
  configuration: new Set(['configure_openlore']),
  minimal: MINIMAL_TOOLS,
  // Graph-navigation core: orient to enter, then traverse/trace/impact + compact
  // symbol bodies — no governance tools, no inventories.
  navigation: new Set([
    'orient', 'search_code', 'get_subgraph', 'trace_execution_path',
    'analyze_impact', 'suggest_insertion_points', 'get_function_skeleton',
    'get_landmarks', 'get_map', 'find_path',
  ]),
  // Code-anchored persistent memory (opt-in): orient to ground, remember to
  // persist a code-anchored note, recall to retrieve with a freshness verdict.
  // Deliberately NOT in the default or `minimal` surface (mcp-quality: minimize
  // the tools an agent must consider).
  memory: new Set([
    'orient', 'remember', 'recall',
  ]),
  // Claim verification (opt-in): orient to ground, then verify a structural claim
  // (calls/reaches/dead/impacts/safe-to-change) or a decision-authority claim
  // (decision-current) and cite the receipt before asserting it to a human.
  // Deliberately NOT in the default or `minimal` surface (mcp-quality: minimize the
  // tools an agent must consider). search_code helps the agent name the subject precisely.
  verify: new Set([
    'orient', 'search_code', 'verify_claim', 'verify_change', 'certify_provenance',
  ]),
  // Multi-repo federation (opt-in): the cross-repo conclusion tools plus the
  // registry status tool. `federation_status` exists ONLY here — the default and
  // `minimal` surfaces register no federation capability (change:
  // add-multi-repo-federation; architecture: FederationScopedConclusions opt-in).
  federation: new Set([
    'orient', 'federation_status', 'spec_store_status', 'working_set_context', 'change_impact_certificate',
    'analyze_impact', 'find_dead_code', 'select_tests', 'find_path', 'map_in_flight_conflicts',
  ]),
  // Parallel-work coordination (opt-in): orient to ground, then plan_parallel_work to
  // schedule N proposed tasks into safe-to-dispatch waves + a critical path, or
  // map_in_flight_conflicts to find collisions across every change already in flight
  // (branches/PRs/tasks). analyze_impact and find_path help an agent name and scope the
  // seed symbols a task will touch. Deliberately NOT in the default or `minimal` surface
  // (mcp-quality: minimize the tools an agent must consider; changes: add-parallel-work-plan,
  // add-cross-actor-interference-map).
  coordination: new Set([
    'orient', 'plan_parallel_work', 'map_in_flight_conflicts', 'certify_merge', 'fleet_status', 'declare_footprint', 'analyze_impact', 'find_path',
  ]),
  // The navigation core plus governance reads (change: unify-navigation-and-governance-substrate;
  // architecture: UnifiedStructuralSubstrate). The `navigation` graph-traversal core
  // PLUS the three highest-value governance *reads* — recall (what is known about the
  // code I'm touching), verify_claim (settle an assertion before it reaches a human),
  // blast_radius (weigh a diff). So an out-of-box agent gets the value of the navigation
  // core plus governance reads — navigate, recall, verify, weigh — not navigation alone.
  // Holds governance READS only: no remember/record_decision write, no commit gate — so
  // it carries the read face, NOT the write face (remember + record_decision), which stays
  // opt-in via --preset memory/minimal/full until a benchmark-gated flip (ADR-0023). Copy
  // must not describe this preset as carrying both capability faces while that holds. This is the *active*
  // out-of-box default (LEAN_DEFAULT_PRESET; decision c79ec7ca / ADR-0023, superseding
  // ADR-0022): the agent benchmark showed the wider surface does not regress task-completion
  // or selection accuracy and stays within the token-economy budget, across two models and
  // both repo tiers. The lean navigate-only `navigation` preset remains a one-flag escape.
  substrate: new Set([
    'orient', 'search_code', 'get_subgraph', 'trace_execution_path',
    'analyze_impact', 'suggest_insertion_points', 'get_function_skeleton',
    'get_landmarks', 'get_map', 'find_path',
    'recall', 'verify_claim', 'blast_radius',
    'prepare_spec_generation', 'prepare_spec_repair',
  ]),
  // The Claude Code plugin's set (change: reframe-governance-as-agent-evidence, design 1-2):
  // deterministic evidence tools only. It leaves out spec generation (prepare_spec_*) and the
  // orientation views a plugin user rarely needs (trace_execution_path, get_landmarks, get_map),
  // and adds verify_change, the pull form of the before-stop moment. Every other tool is in
  // `substrate` too; verify_change joins `substrate` only after a benchmark-protocol run
  // (DefaultSurfaceDecisionsRideTheBenchmarkProtocol). Every tool left out stays available under
  // its own name through another preset, `--preset full`, and Pi.
  plugin: new Set([
    'orient', 'search_code', 'get_subgraph', 'analyze_impact', 'suggest_insertion_points',
    'get_function_skeleton', 'find_path', 'recall', 'verify_claim', 'blast_radius', 'verify_change',
  ]),
};

/**
 * Reviewed ceilings for the deterministic standing-context estimator.
 *
 * Every entry records its first measured baseline and bounded headroom. A future
 * raise therefore changes both a number and its review rationale. `full` is
 * included because it is a supported preset selector even though it is derived
 * from the complete registry.
 *
 * change: bound-standing-context-cost
 */
export const STANDING_CONTEXT_BUDGETS: Record<string, {
  baselineTokens: number;
  maxTokens: number;
  rationale: string;
}> = {
  configuration: { baselineTokens: 806, maxTokens: 860, rationale: 'Expanded candidate schema after live agent trial exposed five rejected preview guesses, then a description on each of its 13 inputs (mcp-quality Complete Input Schemas). Re-baselined at 806 with the server instructions counted (change: serve-every-client-from-one-core), ceiling raised from 760; 6.7% headroom.' },
  minimal: { baselineTokens: 3_049, maxTokens: 3_250, rationale: 'First measured on the v1 wire. Re-baselined at 3,049 with the server instructions counted (change: serve-every-client-from-one-core), ceiling raised from 2,950; 6.6% headroom.' },
  navigation: { baselineTokens: 3_745, maxTokens: 3_800, rationale: 'First measured on the v1 wire. Re-baselined at 3,745 with the server instructions counted (change: serve-every-client-from-one-core); 1.5% headroom.' },
  memory: { baselineTokens: 1_680, maxTokens: 1_790, rationale: 'Re-baselined from 1,216 for remember\'s trigger and pinned inputs (change: add-memory-trigger-predicates), then from 1,399 for its bounded claims input (change: add-memory-claim-verdicts). Re-baselined at 1,680 with the server instructions counted (change: serve-every-client-from-one-core), ceiling raised from 1,610; 6.5% headroom.' },
  verify: { baselineTokens: 2_238, maxTokens: 2_380, rationale: 'Grew with verify_change then certify_provenance (add-verification-feedback-loop, add-change-provenance-certificate). Re-baselined at 2,238 with the server instructions counted (change: serve-every-client-from-one-core), ceiling raised from 2,220; 6.3% headroom.' },
  federation: { baselineTokens: 4_042, maxTokens: 4_100, rationale: 'Re-baselined at 3,918 measured after select_tests and map_in_flight_conflicts were cut to 800 characters (change: trim-standing-agent-instructions). Re-baselined at 4,042 with the server instructions counted (change: serve-every-client-from-one-core); 1.4% headroom.' },
  coordination: { baselineTokens: 3_735, maxTokens: 3_880, rationale: 'Grew with certify_merge, fleet_status, then declare_footprint (add-merge-semantic-certificate, add-fleet-coordination-arc, add-peer-footprint-board), then a description on every input (mcp-quality Complete Input Schemas); re-baselined at 3,630 after its long descriptions were cut to 800 characters (change: trim-standing-agent-instructions). Re-baselined at 3,735 with the server instructions counted (change: serve-every-client-from-one-core); 3.9% headroom.' },
  plugin: { baselineTokens: 4_349, maxTokens: 4_450, rationale: 'The Claude Code plugin set (change: reframe-governance-as-agent-evidence); re-baselined at 4,190 after blast_radius was cut to 800 characters (change: trim-standing-agent-instructions). Re-baselined at 4,349 with the server instructions counted (change: serve-every-client-from-one-core); 2.3% headroom.' },
  substrate: { baselineTokens: 5_401, maxTokens: 5_500, rationale: 'Re-baselined at 5,214 measured after blast_radius was cut to 800 characters (change: trim-standing-agent-instructions). Re-baselined at 5,401 with the server instructions counted (change: serve-every-client-from-one-core); 1.8% headroom.' },
  full: { baselineTokens: 27_761, maxTokens: 29_000, rationale: 'Grew with verify_change, certify_provenance, certify_merge, get_handoff_briefing, certify_service_contract, and declare_footprint, then a description on each of the 47 inputs that had none (mcp-quality Complete Input Schemas); re-baselined at 27,629 measured after the 15 descriptions over 800 characters were cut (change: trim-standing-agent-instructions). Re-baselined at 27,761 with the server instructions counted (change: serve-every-client-from-one-core); 4.5% headroom.' },
};

/**
 * Return an actionable error when a registered tool is outside the active preset.
 * Membership is derived from the same sets that drive tools/list; `full` is the
 * registry itself, so it is appended rather than maintained as another set.
 */
export function presetMembershipError(
  toolName: string,
  activePreset: string,
  activeToolNames: ReadonlySet<string>,
): string | undefined {
  if (activeToolNames.has(toolName)) return undefined;
  const containingPresets = Object.entries(TOOL_PRESETS)
    .filter(([, tools]) => tools.has(toolName))
    .map(([name]) => name);
  containingPresets.push(FULL_PRESET);
  return `Tool "${toolName}" is not available in the active "${activePreset}" preset. ` +
    `Available in: ${containingPresets.join(', ')}. Re-wire with ` +
    '`openlore install --preset <name>`.';
}

/**
 * Resolve a tool-selector option set to its canonical preset name (change:
 * default-to-lean-tool-surface). Precedence: `--all-tools`/`--preset full`/`all`
 * → `full`; `--preset <name>` → that name; legacy `--minimal` → `minimal`; no
 * selector → the lean default (`LEAN_DEFAULT_PRESET`). Pure; the single source of
 * truth both `selectActiveTools` and the server instructions resolve through, so the
 * active surface and the text that describes it can never disagree.
 */
export function resolvePresetName(opts: { minimal?: boolean; preset?: string; allTools?: boolean }): string {
  if (opts.allTools) return FULL_PRESET;
  if (opts.preset) return opts.preset === FULL_PRESET_ALIAS ? FULL_PRESET : opts.preset;
  if (opts.minimal) return 'minimal';
  return LEAN_DEFAULT_PRESET;
}

/**
 * Resolve which tools an MCP session exposes (Spec 14; change:
 * default-to-lean-tool-surface). `--all-tools`/`--preset full` → the full
 * registry; `--preset <name>` → that preset; legacy `--minimal` → the 'minimal'
 * preset; **no selector → the lean default surface** (the benchmark-cleared
 * `LEAN_DEFAULT_PRESET`), NOT the full registry. Breadth is opt-in because schemas
 * for tools the agent never calls are pure per-request overhead (mcp-quality:
 * MinimizeToolSurface). An unknown preset throws so a typo fails loudly instead of
 * silently exposing all tools. Pure + exported for unit testing.
 */
export function selectActiveTools<T extends { name: string }>(
  allTools: T[],
  opts: { minimal?: boolean; preset?: string; allTools?: boolean },
): T[] {
  const presetName = resolvePresetName(opts);
  // The full surface is the registry itself — no Set to maintain, so adding a
  // tool never needs a `full` membership edit (and it can't drift out of sync).
  if (presetName === FULL_PRESET) return allTools;
  const preset = TOOL_PRESETS[presetName];
  if (!preset) {
    // Echo the raw user input (untrimmed/cased) so a near-miss like "Full" or
    // "full " is legible; the caller catches this and exits cleanly (no stack).
    throw new Error(`Unknown --preset "${opts.preset ?? presetName}". Known presets: ${[...Object.keys(TOOL_PRESETS), FULL_PRESET].join(', ')}.`);
  }
  return allTools.filter(t => preset.has(t.name));
}

interface McpServerOptions {
  watch?: string;
  watchAuto?: boolean;
  /** Spawn a shared `openlore serve` daemon when none is running and delegate to
   * it. Without this, MCP only reuses an already-running daemon. */
  daemon?: boolean;
  watchDebounce?: string;
  watchNoEmbed?: boolean;
  minimal?: boolean;
  preset?: string;
  allTools?: boolean;
  /** Print the active tool surface grouped by capability family to stdout and exit,
   * without starting the JSON-RPC transport (change: unify-navigation-and-governance-substrate). */
  listTools?: boolean;
}

/** The most characters of server instructions any preset sends (mcp-quality: ServerInstructionsAreAccurateAndGated). */
export const MAX_INSTRUCTION_CHARS = 1_000;

/**
 * What the default preset holds, in the words `DefaultSurfaceCopyMatchesItsContents` requires. The
 * honesty-contract test fails when the preset's contents stop matching them.
 */
const DEFAULT_SURFACE_COPY = 'the default: the navigation core, spec preparation, and governance reads';

/**
 * A capability family as the instructions name it. Never the family key itself: `remember` is also
 * a tool, and a surface without that tool must not print its name.
 */
const FAMILY_NOUN: Record<CapabilityFamily, string> = {
  navigate: 'Navigation', change: 'Change analysis', remember: 'Memory', verify: 'Verification', coordinate: 'Coordination', federate: 'Federation',
};

/**
 * The MCP server `instructions` for one tool surface, generated from the tools it exposes (change:
 * serve-every-client-from-one-core, task 3.1). Sent on every preset.
 *
 * It states contents only: the surface's name, its tools by capability family, and how to get
 * another surface. It names no tool the surface lacks, because every name comes from `tools`. It
 * holds no routing text (when to call a tool): that ships only after it passes a rule written
 * before its test (task 5.2). The first sentence names the surface and stands alone, well inside the
 * first 512 characters a client may read.
 *
 * A surface too large to name within {@link MAX_INSTRUCTION_CHARS} is given as a count per family.
 * Pure; `mcp-presets.test.ts` holds every preset to these statements.
 */
export function serverInstructions(presetName: string, tools: ReadonlyArray<{ name: string }>): string {
  const groups = groupToolsByFamily([...tools]);
  const lead = `OpenLore serves the \`${presetName}\` tool surface${presetName === LEAN_DEFAULT_PRESET ? ` (${DEFAULT_SURFACE_COPY})` : ''}: ${tools.length} ${tools.length === 1 ? 'tool' : 'tools'}.`;
  const others = [...Object.keys(TOOL_PRESETS), FULL_PRESET].filter(name => name !== presetName);
  const tail = `Other surfaces: ${others.map(name => `\`--preset ${name}\``).join(', ')}. Re-wire with \`openlore install --preset <name>\`.`;
  const named = `${groups.map(g => `${FAMILY_NOUN[g.family]}: ${g.tools.map(t => t.name).join(', ')}.`).join(' ')} A tool not named here is not exposed by this server.`;
  const text = `${lead} ${named} ${tail}`;
  if (text.length <= MAX_INSTRUCTION_CHARS) return text;
  const counted = `By capability family: ${groups.map(g => `${FAMILY_NOUN[g.family]} ${g.tools.length}`).join(', ')}. \`tools/list\` names each tool.`;
  return `${lead} ${counted} ${tail}`;
}

async function startMcpServer(options: McpServerOptions = {}): Promise<void> {
  // change: fix-mcp-argument-contract — capture once: callers that omit `directory` use the root the server was
  // launched for, even if some dependency changes process.cwd() later.
  const launchRoot = resolve(process.cwd());
  // --list-tools: print the active surface grouped by capability family and exit,
  // WITHOUT starting the JSON-RPC transport. This runs before the stdout→stderr
  // redirection below precisely because here stdout is a normal terminal, not the
  // protocol stream (mcp-quality: CapabilityFamilyTaxonomy discoverability).
  if (options.listTools) {
    const selectorOpts = { minimal: options.minimal, preset: options.preset, allTools: options.allTools };
    let surface: string;
    try {
      surface = renderActiveToolSurface(selectorOpts);
    } catch (e) {
      // Unknown preset: fail like a CLI usage error (clean message, exit 2), never start the server.
      process.stderr.write(`${(e as Error).message}\n`);
      process.exit(2);
    }
    process.stdout.write(surface + '\n');
    return;
  }

  // Everything above this line — including `--list-tools` — works with the SDK absent. From here
  // on the JSON-RPC transport is the whole job, so this is where the optional package is required.
  let sdk: Awaited<ReturnType<typeof loadMcpSdk>>;
  try {
    sdk = await loadMcpSdk();
  } catch (err) {
    if (!(err instanceof OptionalFeatureError)) throw err;
    // stdout is the protocol channel; a diagnostic there would corrupt a client that did connect.
    process.stderr.write(`${err.message}\n`);
    process.exit(2);
  }
  const { Server, StdioServerTransport } = sdk;
  const {
    CallToolRequestSchema,
    InitializeRequestSchema,
    ListToolsRequestSchema,
    McpError,
    LATEST_PROTOCOL_VERSION,
    SUPPORTED_PROTOCOL_VERSIONS,
  } = sdk.types;

  // The MCP stdio transport uses stdout EXCLUSIVELY for the JSON-RPC stream.
  // Any stray write to stdout — e.g. logger.success("Successfully validated
  // directory…") from validateDirectory(), which runs on nearly every tool
  // call — corrupts the protocol and can break strict clients. Route all
  // console diagnostics to stderr. The SDK transport writes protocol messages
  // via process.stdout.write directly, so it is unaffected, and logger.error
  // already uses console.error (stderr).
  const toStderr = (...args: unknown[]): void => {
    process.stderr.write(args.map(a => (typeof a === 'string' ? a : String(a))).join(' ') + '\n');
  };
  console.log = toStderr;
  console.info = toStderr;
  console.warn = toStderr;
  console.debug = toStderr;

  // Register the process-wide background index-repair builder (change:
  // make-index-self-healing). Read-path staleness signals (in mcp-handlers/utils)
  // trigger repairInBackground, which uses this builder — a forced full rebuild
  // (init + structural analyze + BM25 corpus, no API key) so a self-heal restores
  // FULL parity, not just the structural graph. Injected here so the dependency-
  // light read path never imports the analyzer/install layer itself.
  registerRepairBuilder(async (dir, buildOpts) => {
    await buildIndexInChildProcess(dir, { repair: true, mode: buildOpts?.mode });
  });

  const selectorOpts = { minimal: options.minimal, preset: options.preset, allTools: options.allTools };
  // A bad `--preset` must fail like a CLI usage error (clean message, exit 2),
  // not an uncaught throw that dumps a Node stack trace — mirroring how
  // `openlore install` validates its preset (install/index.ts). stdout is the
  // JSON-RPC channel, so the message goes to stderr.
  let activeTools: typeof TOOL_DEFINITIONS;
  try {
    activeTools = selectActiveTools(TOOL_DEFINITIONS, selectorOpts);
  } catch (e) {
    process.stderr.write(`${(e as Error).message}\n`);
    process.exit(2);
  }
  const activePreset = resolvePresetName(selectorOpts);
  const activeToolNames = new Set(activeTools.map((tool) => tool.name));
  // Tell the guidance renderers what this process actually serves, so `orient` cannot
  // prescribe a tool this preset does not expose (change: fix-orient-guidance-preset).
  setActiveToolSurface(activeToolNames);
  // Server instructions, generated from the tools this process serves, on every preset (change:
  // serve-every-client-from-one-core). They add no tool schema.
  const instructions = serverInstructions(activePreset, activeTools);

  // Report the real package version in the MCP initialize handshake rather
  // than a stale hardcoded string.
  const { version: pkgVersion } = _require('../../../package.json') as { version: string };
  const server = new Server(
    { name: 'openlore', version: pkgVersion },
    { capabilities: { tools: {} } }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () =>
    buildToolListPayload(activeTools, toolAnnotations));

  // Per-session epistemic lease tracker — re-initialized when directory changes.
  let tracker: EpistemicTracker | undefined;
  let trackerDir = '';
  let panicPolicy: PanicResponseMode = 'off';

  // --watch-auto: start the watcher on the first tool call that carries a directory
  let autoWatcher: import('../../core/services/mcp-watcher.js').McpWatcher | undefined;
  let autoWatcherRoot = '';
  /** The repository whose first build this server started, so a build that died can be restarted. */
  let autoBootstrapRoot: string | null = null;

  // Session ledger (change: add-session-structural-ledger): the symbols this session served and
  // the versions edited symbols took. One per directory, like the tracker; removed on shutdown.
  let ledger: SessionLedger | undefined;
  const ledgerFor = (dir: string): SessionLedger => {
    const root = resolve(dir);
    if (!ledger || ledger.root !== root) {
      ledger?.dispose();
      ledger = new SessionLedger(root);
    }
    ledger.setWatcherActive(autoWatcherRoot === root);
    return ledger;
  };

  // change: fix-process-exit-lifecycle
  // The stdio server's lifetime is its stdin. Every long-lived resource acquired
  // during dispatch (the file watcher and its graph store) registers its teardown
  // here, and stdin EOF / SIGINT / SIGTERM all converge on this one idempotent
  // path (wired once after connect). Without this, chokidar's handles keep the
  // event loop alive after the client closes the pipe, leaking a zombie process
  // per agent session.
  // Every in-flight `tools/call` is answered before this process exits, even on stdin EOF. A call
  // still computing when EOF arrived used to be killed by `process.exit` with no response line for
  // its id, no error object, nothing on stderr and exit code 0 — a dropped answer indistinguishable
  // from an empty one, which is the failure mode the north star exists to prevent. The ids are kept
  // here because only this scope has the transport to write them on.
  // A JSON-RPC id is a string or a number. Spelled out rather than imported as the SDK's
  // `RequestId`, because the SDK is loaded dynamically here and has no static type binding.
  const openRequests = new Map<string, string | number>();
  const lifecycle = createShutdownCoordinator({
    onAbandoned: async (labels) => {
      // One JSON-RPC error per id that did not finish, written straight on the transport: the
      // request handler that owned the id is gone, so there is nothing left to return a value to.
      for (const label of labels) {
        const id = openRequests.get(label);
        if (id === undefined) continue;
        try {
          await transport.send({
            jsonrpc: '2.0',
            id,
            error: {
              // -32000 is the JSON-RPC "server error" range: the request was well-formed and the
              // server simply could not finish it.
              code: -32000,
              message: 'The MCP server shut down (stdin closed) before this call finished. '
                + 'No result was computed — this is not an empty answer. Retry on a session that '
                + 'stays open.',
            },
          });
        } catch { /* the pipe may already be gone; the exit code still says it happened */ }
      }
    },
  });
  lifecycle.register(async () => { ledger?.dispose(); });
  enableChildProcessBuilds();
  lifecycle.register(stopChildProcessBuilds);

  // Serve-daemon delegation: when a shared `openlore serve` daemon is available
  // for a directory, forward tool calls to it (one warm process + one watcher
  // for the repo, shared across agents) instead of dispatching in-process.
  // Resolved once per directory; null = no daemon, run locally. By default we
  // only DISCOVER and reuse an already-running daemon (started by pi, an explicit
  // `openlore serve`, or another `--daemon` MCP) — so a plain MCP session never
  // silently leaves a lingering background process. `--daemon` opts in to
  // SPAWNING a shared daemon when none is running.
  const daemonByDir = new Map<string, ServeEndpoint | null>();
  const daemonPending = new Map<string, Promise<ServeEndpoint | null>>();
  function resolveDaemon(dir: string): Promise<ServeEndpoint | null> {
    if (!dir) return Promise.resolve(null);
    if (daemonByDir.has(dir)) return Promise.resolve(daemonByDir.get(dir) ?? null);
    // Dedup concurrent calls for the same dir — without this, two parallel tool
    // calls both miss the cache and each call ensureServeDaemon, potentially
    // spawning two daemons (the dup-guard prevents double-start, but two
    // spawn-and-poll cycles waste time and connections).
    if (!daemonPending.has(dir)) {
      const p = ensureServeDaemon(dir, { spawn: options.daemon === true })
        .then(ep  => { daemonByDir.set(dir, ep);   daemonPending.delete(dir); return ep; })
        .catch(()  => { daemonByDir.set(dir, null); daemonPending.delete(dir); return null; });
      daemonPending.set(dir, p);
    }
    return daemonPending.get(dir)!;
  }

  // Agent identity captured from initialize handshake
  let agentName = 'unknown';
  let agentVersion = 'unknown';
  // WATCH (change: adopt-mcp-protocol-conformance): the MCP 2026-07-28 release-candidate direction
  // (a stateless core, `initialize` removed) would bypass this custom handler, which is where the
  // client identity, the negotiated version, the real package version, and the `instructions`
  // pointer are set. Revisit when that revision is final; nothing is built against the draft.
  server.setRequestHandler(InitializeRequestSchema, async (request) => {
    agentName = request.params.clientInfo?.name ?? 'unknown';
    agentVersion = request.params.clientInfo?.version ?? 'unknown';
    // Stamp every event this process emits with the client that opened it, so a
    // repository shared by two agents stays separable at read time
    // (change: scope-telemetry-by-agent-and-session).
    setTelemetryIdentity(agentName, agentVersion);
    // Protocol negotiation (spec-12): echo the client's requested version when we
    // support it (per the SDK's pinned set), else offer our latest supported one.
    const requested = request.params.protocolVersion;
    const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
      ? requested
      : LATEST_PROTOCOL_VERSION;
    return {
      protocolVersion,
      // Honest capabilities: only `tools`. No `listChanged` — the tool list is
      // static per session, so we don't advertise a capability we don't implement.
      capabilities: { tools: {} },
      serverInfo: { name: 'openlore', version: _pkgVersion },
      // This custom initialize handler overrides the SDK default, so the instructions must be
      // attached here, not via the Server constructor's `instructions` option (which this
      // handler shadows).
      instructions,
    };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    // Tracked for the whole handler, released in a `finally` below, so no path — a throw, an early
    // return, a refusal — can leave the drain waiting on a call that is already over.
    const callLabel = `${request.params.name}#${String(extra.requestId)}`;
    openRequests.set(callLabel, extra.requestId);
    const callDone = lifecycle.track(callLabel);
    const releaseCall = (): void => { callDone(); openRequests.delete(callLabel); };
    try {
    const { name: _rawName, arguments: rawArgs = {} } = request.params;
    const hadExplicitDirectory = rawArgs !== null
      && typeof rawArgs === 'object'
      && !Array.isArray(rawArgs)
      && Object.prototype.hasOwnProperty.call(rawArgs, 'directory');
    const args = rawArgs !== null && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
      ? { ...rawArgs, ...(hadExplicitDirectory ? {} : { directory: launchRoot }) }
      : rawArgs;
    // Resolve a deprecated tool-name alias to its canonical name up front, so the
    // schema lookup, arg validation, tracking, and dispatch all see one name.
    const name = resolveCanonicalToolName(_rawName);

    // change: enforce-preset-membership-at-dispatch
    // Presets are a callable governance boundary, not only a tools/list filter.
    // Reject before watcher bootstrap, validation, tracking, daemon delegation,
    // or handler dispatch so hidden write tools cannot leave any trace. Resolve
    // aliases first, while retaining the existing distinct unknown-tool result.
    const toolDef = TOOL_DEFINITIONS.find(t => t.name === name);
    if (!toolDef) {
      return {
        content: [{ type: 'text', text: `Unknown tool: ${name}` }],
        isError: true,
      };
    }
    const membershipError = presetMembershipError(name, activePreset, activeToolNames);
    if (membershipError) {
      return {
        content: [{ type: 'text', text: membershipError }],
        isError: true,
      };
    }

    const _dir = args !== null && typeof args === 'object'
      ? (args as Record<string, unknown>).directory
      : undefined;
    let directory = typeof _dir === 'string' ? _dir : '';
    const _t0 = Date.now();

    // Validate the normalized argument object before watcher bootstrap or any
    // persistent side effect. Unknown properties are rejected by the shared
    // guard instead of being silently discarded by handlers.
    {
      // A rejected request must be side-effect free: nothing below has run, and telemetry is not
      // emitted under a directory that has not been validated (telemetry itself creates files).
      // Rejections are Tool Execution Errors, not JSON-RPC -32602: hosts often swallow protocol
      // errors, while an `isError` result reaches the model, which can retry with the example
      // (change: adopt-mcp-protocol-conformance; SEP-1303).
      const checked = await checkToolArguments(name, args, toolDef.inputSchema, { hadExplicitDirectory, validateDirectory });
      if (!checked.ok) return checked.result;
      directory = checked.directory;
      (args as Record<string, unknown>).directory = directory;
    }

    if (name === 'configure_openlore') {
      try {
        const result = await configureOpenLoreMcp(args as Record<string,unknown>,directory,extra.signal);
        const outcome = (result as {outcome?:string}).outcome;
        return {content:[{type:'text' as const,text:JSON.stringify(result)}],isError:outcome !== undefined && ['blocked','stale-plan','needs-input','failed'].includes(outcome)};
      } catch (error) {
        return {content:[{type:'text' as const,text:JSON.stringify({version:1,outcome:'failed',reason:sanitizeForTerminal(redactSecretString(error instanceof Error ? error.message : String(error)),{keepNewlines:true}),recovery:'Inspect current configuration and retry the original plan to recover its retained operation receipt.'})}],isError:true};
      }
    }

    if (options.watchAuto && autoBootstrapRoot !== null) {
      // A first build that died (killed, out of memory) leaves no index, and nothing else
      // starts it again in this process (#809). The at-most-once latch is cleared only when a
      // build fails, so this never restarts one that is running or that finished.
      const { bootstrapAnalysisInBackground, hasAnalysis } = await import('../../core/services/cold-start-bootstrap.js');
      if (!hasAnalysis(autoBootstrapRoot)) {
        bootstrapAnalysisInBackground(autoBootstrapRoot, { analyze: buildIndexInChildProcess });
      }
    }

    if (options.watchAuto && !autoWatcher) {
      const dir = (args as Record<string, unknown>).directory;
      if (typeof dir === 'string') {
        // Prefer a shared serve daemon if one is reachable (reused by default,
        // or spawned with --daemon) — it runs the watcher (+ continuous
        // call-graph re-analyze) for the whole repo, so we don't start a second
        // watcher racing it. Fall back to an in-process watcher otherwise.
        const ep = await resolveDaemon(dir);
        if (!ep) {
          // Cold-start self-bootstrap: if the agent wired the server without ever
          // running `openlore install`, build the index once in the background so
          // the session warms up on its own. Non-blocking and fail-soft. We inject
          // install's full buildIndex (init + analyze + BM25 search index, no API
          // key) so orient is warmed to full parity, not just the structural graph.
          const { bootstrapAnalysisInBackground, hasAnalysis, repairInBackground } = await import('../../core/services/cold-start-bootstrap.js');
          // A new worktree first copies a sibling checkout's verified index, awaited so this
          // very call answers from it; the rebuild then reuses its per-file memo
          // (change: seed-worktree-index-from-sibling-checkout).
          const { seedFromSiblingCheckout, servingSeededIndex } = await import('../../core/runtime/seed-from-sibling.js');
          const root = resolve(dir);
          if (!hasAnalysis(root) && !autoInitSuppression(root)) await seedFromSiblingCheckout(root);
          if (await servingSeededIndex(root)) {
            repairInBackground(root, 'seeded', {
              analyze: (d, buildOpts) => buildIndexInChildProcess(d, { repair: true, mode: buildOpts?.mode }),
            });
          } else {
            bootstrapAnalysisInBackground(root, {
              analyze: buildIndexInChildProcess,
            });
            autoBootstrapRoot = root;
          }
          const { McpWatcher } = await import('../../core/services/mcp-watcher.js');
          const debounceMs = parseInt(options.watchDebounce ?? '400', 10);
          const watchConfig = await readOpenLoreConfig(resolve(dir));
          autoWatcher = new McpWatcher({
            rootPath: resolve(dir),
            openspecPath: watchConfig?.openspecPath,
            debounceMs: isNaN(debounceMs) ? 400 : debounceMs,
            embed: !options.watchNoEmbed,
            // selfRebuild (make-index-self-healing): the in-process watcher has no
            // serve-style rebuild coordinator, so its call graph would age with every
            // branch switch. Let it spawn its own debounced `analyze --force` on a
            // HEAD change / budget-exceeded stale region — the graph stays fresh
            // without a post-commit hook or a running daemon.
            selfRebuild: true,
            // Each re-indexed file's new symbol versions feed the session ledger.
            onFilesReindexed: files => {
              if (ledger && ledger.root === resolve(dir)) void ledger.recordReindexed(files);
            },
          });
          const watcherStart = autoWatcher.start();
          // The ledger takes versions from the watcher only once it is running.
          void watcherStart.then(() => { autoWatcherRoot = resolve(dir); ledger?.setWatcherActive(ledger.root === autoWatcherRoot); }, () => {});
          void watcherStart.catch(error => {
            process.stderr.write(`[mcp-watcher] startup failed: ${(error as Error).message}\n`);
          });
          const unregisterRepairHost = registerRepairHost(resolve(dir), staleFiles =>
            autoWatcher?.requestColdReadRepair(staleFiles) ?? false,
          );
          // Teardown routes through the one lifecycle path wired after connect
          // (stdin EOF / SIGINT / SIGTERM), so this watcher cannot outlive its
          // transport and no signal implements a partial teardown of its own.
          lifecycle.register(async () => {
            unregisterRepairHost();
            await watcherStart.catch(() => {});
            await autoWatcher!.stop();
          });
        }
      }
    }

    try {
      const filePath = (args as Record<string, unknown>).filePath;

      // Init (or re-init when project directory changes between calls)
      if (directory && (!tracker || directory !== trackerDir)) {
        tracker = createTracker(directory);
        trackerDir = directory;
        const cfg = await readOpenLoreConfig(directory);
        panicPolicy = cfg?.panicResponse?.mode ?? 'off';
      }
      // Update epistemic state before dispatch (orient resets tracker internally).
      // Invariant: only MCP tool calls (this path) feed panic. CLI commands (panic-check,
      // telemetry) are separate processes that read state but never call updateTracker —
      // no recursive panic feedback loop from openlore internal commands.
      // The ledger samples what changed since the last call before panic reads its loops.
      const sessionLedger = directory ? ledgerFor(directory) : undefined;
      if (sessionLedger) await sessionLedger.refresh().catch(() => {});

      if (tracker && directory) {
        const isOrient = name === 'orient';
        updateTracker(tracker, name, directory, typeof filePath === 'string' ? filePath : undefined);

        if (panicPolicy !== 'off') {
          // Read disk state to preserve hook-written fields (lastHookInterventionAt, gryphWindowStart)
          // that panic-check (separate process) may have set since the last MCP write.
          const diskState = readPanicState(directory);
          // orient() runs panic recovery (separate from updateTracker's freshness reset);
          // every other tool call runs the per-call panic signal update.
          if (isOrient) {
            resetPanicOnOrient(tracker, directory);
          } else {
            updatePanic(tracker, {
              density: tracker.density,
              oscillation: tracker.oscillation,
              weight: 1,
              staleDepth: tracker.staleDepth,
              directory,
              tool: name,
              // Taken only here, where panic reads them, so a loop is never consumed unread.
              editOscillation: sessionLedger?.takeNewOscillations().length ?? 0,
            });
          }
          // Locked read-modify-write so this per-call score/level update cannot clobber a
          // concurrent panic-check hook or gryph daemon write. The hook/daemon own the
          // cross-process fields (interventionCountSinceStable, lastHookInterventionAt,
          // gryphWindowStart), so they are carried over from the FRESHEST on-disk read, not
          // from the in-memory tracker. The counter is preserved while panicLevel > 0 (so a
          // concurrent hook increment survives) and reset to 0 at level 0 — matching the
          // tracker's own invariant (level 0 ⟺ count 0; see updatePanic/resetPanicOnOrient).
          const t = tracker; // capture non-null binding for the deferred closure
          const written = mutatePanicStateLocked(directory, (fresh) => ({
            ...trackerToPanicState(t, agentName),
            lastHookInterventionAt: fresh.lastHookInterventionAt,
            gryphWindowStart: fresh.gryphWindowStart,
            interventionCountSinceStable: t.panicLevel === 0 ? 0 : fresh.interventionCountSinceStable,
          }));
          t.panicRevision = written.revision;
          t.interventionCountSinceStable = written.interventionCountSinceStable;

          // Feedback loop: did orient() respond to a prior hook intervention?
          if (isOrient && diskState.lastHookInterventionAt) {
            const lagMs = Date.now() - new Date(diskState.lastHookInterventionAt).getTime();
            if (lagMs < 5 * 60 * 1000) {
              emit(directory, 'panic', {
                event: 'panic_intervention_outcome',
                outcome: 'responded',
                intervention_lag_ms: lagMs,
                orient_kind: tracker.recentOrientCount >= 3 ? 'spam' : tracker.recentOrientCount >= 2 ? 'rapid' : 'normal',
              });
            }
          }
        }
      }

      let result: unknown;
      let _unknownTool = false;

      // Per-tool timeout (spec-10): race the dispatch against the tool's budget so a
      // pathological hang can never wedge the server. Slow tools (analysis, LLM) have
      // generous overrides in MCP_TOOL_TIMEOUT_OVERRIDES.
      await withToolTimeout((async () => {
        // Delegate to a shared serve daemon when one is available (warm caches,
        // single watcher), else dispatch in-process. A daemon transport failure
        // falls back to in-process so a flaky daemon never breaks a tool call.
        const ep = await resolveDaemon(directory);
        try {
          if (ep) {
            try {
              result = await callServeTool(ep, name, args as Record<string, unknown>, directory, extra.signal);
            } catch (err) {
              // A 403 means a healthy explicitly narrow daemon rejected a tool
              // this wider MCP session is authorized to call. Fall back for this
              // call without evicting that daemon; eligible later calls can still
              // share its watcher. Reachability and other failures retain the
              // existing local fallback and endpoint eviction behavior.
              if (!isServePresetRejection(err)) {
                daemonByDir.set(directory, null);
              }
              const annotations = toolAnnotations(name);
              const replaySafe =
                isServePresetRejection(err)
                || annotations.readOnlyHint === true
                || annotations.idempotentHint === true;
              if (!replaySafe) {
                throw new Error(
                  `The shared daemon connection failed after dispatching ${name}; its outcome is ` +
                  'unknown, so OpenLore did not replay this non-idempotent operation locally. ' +
                  'Inspect repository state before retrying.',
                  { cause: err },
                );
              }
              result = await dispatchTool(name, args as Record<string, unknown>, directory, extra.signal);
            }
          } else {
            result = await dispatchTool(name, args as Record<string, unknown>, directory, extra.signal);
          }
        } catch (err) {
          if (err instanceof UnknownToolError) {
            _unknownTool = true;
            return;
          }
          throw err;
        }
        // What this response served, with each symbol's version now (hashed off the response path).
        if (sessionLedger) void sessionLedger.recordServed(servedItems(name, result));
        // orient emits navigation telemetry tied to the MCP session's agent.
        if (name === 'orient' && result && typeof result === 'object') {
          const r = result as Record<string, unknown>;
          // Suggest only tools this server actually exposes.
          if (Array.isArray(r['suggestedTools'])) {
            r['suggestedTools'] = (r['suggestedTools'] as string[]).filter((t) => activeToolNames.has(t));
          }
          emit(directory, 'orient', {
            event: 'orient_call',
            agent: agentName,
            functions: Array.isArray(r['relevantFunctions']) ? r['relevantFunctions'].length : 0,
            files: Array.isArray(r['relevantFiles']) ? r['relevantFiles'].length : 0,
            spec_domains: Array.isArray(r['specDomains']) ? r['specDomains'].length : 0,
            insertion_points: Array.isArray(r['insertionPoints']) ? r['insertionPoints'].length : 0,
          });
        }
      })(), name);

      if (_unknownTool) {
        return {
          content: [{ type: 'text', text: `Unknown tool: ${name}` }],
          isError: true,
        };
      }

      // Output cap (spec-10): bound the response to a byte budget rather than blowing
      // the agent's context. capStructuredResult truncates at the STRUCTURED level so a
      // JSON result stays valid+parseable (naive byte-truncation of serialized JSON cuts
      // mid-string-literal — e.g. get_spec on a >256 KB spec — and is unusable).
      const { text, truncated } = capStructuredResult(result, MCP_TOOL_MAX_BYTES);

      emit(directory, 'mcp', {
        event: 'tool_call', tool: name, ms: Date.now() - _t0, agent: agentName, agent_version: agentVersion,
        bytes: Buffer.byteLength(text, 'utf8'), outcome: truncated ? 'truncated' : 'ok',
        panic_level: tracker?.panicLevel ?? 0,
        panic_score: tracker?.panicScore ?? 0,
      });

      const signal = tracker ? getFreshnessSignal(tracker) : null;

      // Both freshness and panic signals are separate content items — never
      // concatenated into the result body — so structured outputs (JSON, patches)
      // are not corrupted. Panic signal always appended (after result).
      const content: Array<{ type: 'text'; text: string }> = [];
      if (signal?.prepend) content.push({ type: 'text', text: signal.text });
      content.push({ type: 'text', text });
      if (signal && !signal.prepend) content.push({ type: 'text', text: signal.text });
      // Named background changes and edit loops: a separate neutral note, each fact stated once.
      const ledgerNote = sessionLedger?.takeNote();
      if (ledgerNote) content.push({ type: 'text', text: ledgerNote });

      // Index self-healing disclosure (change: make-index-self-healing). When a
      // read-path staleness signal has triggered a background repair for this repo,
      // append one factual note — served now from the stale index, refresh started,
      // never blocked, never presented as fresh. A separate content item so it never
      // corrupts a structured result body. Distinct from the freshness (session-age)
      // note above and from the absent-index "run analyze" not-ready result.
      if (directory) {
        // A repository's FIRST auto-init is disclosed once, before the ordinary
        // repair note: "no index found" is not a STALE index, and saying so is the
        // consent half of background auto-init (change: unify-onboarding-entrypoint).
        const firstTouch = takeFirstTouchNotice(directory);
        if (firstTouch) {
          content.push({ type: 'text', text: `\n[openlore index] ${firstTouch} Informational signal.\n` });
        }
        // An index-absent conclusion in a repo where auto-init cannot run must name
        // the suppression, not just the missing index: "no analysis found" alone
        // reads as a broken install (change: unify-onboarding-entrypoint).
        const notReady = result as { notReady?: unknown; reason?: unknown } | null;
        if (notReady && typeof notReady === 'object'
          && notReady.notReady === true && notReady.reason === 'index-absent') {
          const suppression = autoInitSuppression(directory);
          if (suppression) {
            content.push({
              type: 'text',
              text: `\n[openlore index] Background auto-init is off for this directory (${suppression.detail}), `
                + 'so no index is being built. Run `openlore analyze` to build one. Informational signal.\n',
            });
          }
        }
        const repair = repairStatusFor(directory);
        if (repair && !(firstTouch && repair.reason === 'index-absent')) {
          content.push({
            type: 'text',
            text: `\n[openlore index] ${repairDisclosureText(repair.reason)} Informational signal.\n`,
          });
        }
        // The completeness receipt for a partial first-run index (change:
        // refine-first-run-partial-serving). `dispatchTool` attaches it to the RESULT, so it
        // reaches this transport, the serve daemon, and every CLI wrapper alike — and this
        // rendering can never disagree with the structured field a programmatic caller reads.
        const partialIndex = (result as { partialIndex?: { detail?: unknown } } | null)?.partialIndex;
        if (partialIndex && typeof partialIndex.detail === 'string') {
          content.push({
            type: 'text',
            text: `\n[openlore index] ${partialIndex.detail} Informational signal.\n`,
          });
        }
      }

      if (tracker && (panicPolicy === 'advisory' || panicPolicy === 'experimental_blocking')) {
        const panicState = trackerToPanicState(tracker, agentName);
        const panicText = getPanicSignalText(panicState);
        if (panicText) {
          content.push({ type: 'text', text: panicText });
          // An injected signal is itself an intervention. Increment the SHARED on-disk
          // counter under the lock so it composes with concurrent panic-check hook
          // increments rather than clobbering them (the advisory→directive escalation
          // gate reads this unified count). Carry hook/daemon-owned fields from disk.
          const t = tracker; // capture non-null binding for the deferred closure
          const written = mutatePanicStateLocked(directory, (fresh) => ({
            ...trackerToPanicState(t, agentName),
            lastHookInterventionAt: fresh.lastHookInterventionAt,
            gryphWindowStart: fresh.gryphWindowStart,
            interventionCountSinceStable: fresh.interventionCountSinceStable + 1,
          }));
          t.panicRevision = written.revision;
          t.interventionCountSinceStable = written.interventionCountSinceStable;
          emit(directory, 'panic', {
            event: 'panic_signal_injected',
            panic_level: tracker.panicLevel,
            panic_score: tracker.panicScore,
            intervention_count: tracker.interventionCountSinceStable,
            directive_mode: tracker.interventionCountSinceStable >= 3,
            tool: name,
            agent: agentName,
          });
        }
      }

      // Last gate before the transport: every content item is screened, not just the result
      // body. The freshness/panic/ledger notes are OpenLore-authored templates, but they quote
      // repository text (a file name, a memory, a decision title), and a forged line in the note
      // beside a verdict is the same attack as one inside it. Idempotent with the screening
      // `capStructuredResult` already did on the body.
      // A tool that produced no answer (no usable index, or any `{ error }`) is a tool execution
      // error: MCP clients detect it from `isError`; the JSON body is unchanged (#810).
      return {
        content: content.map((c) => ({ ...c, text: sanitizeForTerminal(c.text, { keepNewlines: true }) })),
        ...(isErrorResult(result) ? { isError: true } : {}),
      };
    } catch (err) {
      // A thrown McpError is a protocol-level error — let the SDK serialize it as a JSON-RPC
      // error response. Argument validation no longer throws one (it returns an `isError` result).
      if (err instanceof McpError) throw err;
      // Error normalization (spec-10): a stable code taxonomy, distinguishing
      // "repo not analyzed yet" (actionable) from real failures and timeouts.
      const code = classifyToolError(err);
      const message = sanitizeMcpError(err);
      emit(directory, 'mcp', { event: 'tool_error', tool: name, ms: Date.now() - _t0, agent: agentName, code, outcome: 'error', error: message });
      return {
        content: [{ type: 'text', text: `Tool error [${code}]: ${message}` }],
        isError: true,
      };
    }
    } finally {
      // The call is over either way: a response was returned or an error was thrown, and the
      // transport has the answer. Leaving it tracked would make a shutdown wait out its whole
      // drain budget on work that already finished.
      releaseCall();
    }
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);

  // change: fix-process-exit-lifecycle
  // Bind process lifetime to transport lifetime. The client closing stdin (EOF)
  // is the natural end of a stdio session; SIGINT/SIGTERM are the signalled ends.
  // All three converge on one idempotent shutdown that runs every registered
  // teardown and exits — so an agent session leaves no zombie holding a watcher.
  // The SDK's StdioServerTransport only listens for stdin 'data'/'error' (never
  // 'end'), so its onclose does NOT fire on EOF — we wire stdin 'end'/'close'
  // ourselves. `server.onclose` still covers a transport closed by other means.
  const shutdown = (): void => { void lifecycle.shutdown(0); };
  server.onclose = shutdown;
  process.stdin.once('end', shutdown);
  process.stdin.once('close', shutdown);
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  if (options.watch) {
    const { resolve } = await import('node:path');
    const watchDir = resolve(options.watch);
    // Don't start a second watcher when a daemon is already watching this
    // directory — that's exactly the invariant this PR establishes.
    // Check discover-only (spawn:false): --watch is an explicit opt-in; if the
    // user also started a daemon, they want delegation, not two watchers racing.
    const existingDaemon = await ensureServeDaemon(watchDir, { spawn: false });
    if (!existingDaemon) {
      const { McpWatcher } = await import('../../core/services/mcp-watcher.js');
      const debounceMs = parseInt(options.watchDebounce ?? '400', 10);
      const watchConfig = await readOpenLoreConfig(watchDir);
      const watcher = new McpWatcher({
        rootPath: watchDir,
        openspecPath: watchConfig?.openspecPath,
        debounceMs: isNaN(debounceMs) ? 400 : debounceMs,
        embed: !options.watchNoEmbed,
        selfRebuild: true,
      });
      const watcherStart = watcher.start();
      void watcherStart.catch(error => {
        process.stderr.write(`[mcp-watcher] startup failed: ${(error as Error).message}\n`);
      });
      const unregisterRepairHost = registerRepairHost(watchDir, staleFiles =>
        watcher.requestColdReadRepair(staleFiles),
      );
      // Route this watcher's teardown through the same one lifecycle path.
      lifecycle.register(async () => {
        unregisterRepairHost();
        await watcherStart.catch(() => {});
        await watcher.stop();
      });
    }
  }
}

// ============================================================================
// COMMAND EXPORT
// ============================================================================

export const mcpCommand = new Command('mcp')
  .description('Start openlore as an MCP server (stdio transport, for Cline/Claude Code)')
  .option('--watch <directory>', 'Watch a project directory and incrementally re-index signatures on file changes')
  .option('--watch-auto', 'Auto-detect the project directory from the first tool call and start watching', true)
  .option('--no-watch-auto', 'Disable auto-watch (use for one-shot tool calls, e.g. the orient skill wrapper)')
  .option('--daemon', 'Delegate tool calls to a shared `openlore serve` daemon, spawning one if needed (coherent state across agents — one warm process + one watcher per repo). Without it, MCP reuses a daemon only if one is already running, else runs in-process.')
  .option('--watch-debounce <ms>', 'Debounce delay in ms before re-indexing after a file change (default: 400)', '400')
  .option('--watch-no-embed', 'Watch signatures only — skip live vector re-embedding (embeddings refresh at commit). Large repos auto-degrade to this.')
  .option('--minimal', 'Expose only core 6 tools (orient, search_code, record_decision, detect_changes, check_spec_drift, get_health_map). Pair with alwaysLoad: true in Claude Code for always-visible core tools.')
  .option('--preset <name>', `Expose a named tool preset. Default (no preset) is the "${LEAN_DEFAULT_PRESET}" surface — the graph-traversal core (orient, search_code, get_subgraph, trace_execution_path, analyze_impact, suggest_insertion_points, get_function_skeleton, get_landmarks, get_map, find_path), spec preparation (prepare_spec_generation + prepare_spec_repair), and governance reads (recall + verify_claim + blast_radius) — NOT the full registry. "navigation" = the lean navigate-only escape (the graph-traversal core alone, no governance or spec-workflow reads); "minimal" = orient+search+governance; "memory" = orient+remember+recall; "verify" = orient+search+verify_claim; "federation" = orient + federation_status + spec_store_status + working_set_context + change_impact_certificate + map_in_flight_conflicts + the four cross-repo conclusion tools; "configuration" = provider-free configure_openlore management; "coordination" = orient + plan_parallel_work + map_in_flight_conflicts + certify_merge + fleet_status + declare_footprint + analyze_impact + find_path; "plugin" = the Claude Code plugin's 11 evidence tools (orient, search_code, get_subgraph, analyze_impact, suggest_insertion_points, get_function_skeleton, find_path, recall, verify_claim, blast_radius, verify_change); "full" = all ${TOOL_DEFINITIONS.length} tools (the prior default). Takes precedence over --minimal.`)
  .option('--all-tools', `Expose the full surface — all ${TOOL_DEFINITIONS.length} tools (alias for --preset full). Opt-in breadth; the "${LEAN_DEFAULT_PRESET}" default is recommended.`)
  .option('--list-tools', 'Print the active tool surface grouped by capability family (navigate/change/remember/verify/coordinate/federate) and exit — does not start the server. Respects --preset / --all-tools.')
  .action((options: McpServerOptions) => startMcpServer(options));
