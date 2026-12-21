/**
 * Federation resolver — the deterministic cross-repo primitive.
 *
 * Given a symbol published by the home repo, find its *consumers* across the
 * federated repos in scope. A consumer is a function in another indexed repo that
 * calls the symbol as an unresolved external reference (the producer doesn't live
 * in that repo). The match is exact on the symbol-name descriptor of the
 * producer's content-addressed stable ID — honest that arity is unconfirmed at an
 * external call site, and that a bare exported-name collision across packages is
 * possible. Repos that are unindexed / stale / missing are reported as
 * not-consulted, never guessed.
 *
 * No merged graph: each repo's index is loaded lazily, on demand, via the same
 * `readCachedContext` used for single-repo queries.
 *
 * See decisions bf5aff2d (registry) + 67ca60fe (resolution contract).
 */

import { resolve, isAbsolute, extname, join } from 'node:path';
import { readCachedContext } from '../services/mcp-handlers/utils.js';
import { isTestFile } from '../analyzer/test-file.js';
import type { SerializedCallGraph, FunctionNode } from '../analyzer/call-graph.js';
import { MODULE_CALLER_NAME, testFileLabel } from '../analyzer/call-graph-types.js';
import { extractsExports, parseJSImports, type ImportInfo } from '../analyzer/import-parser.js';
import { readFileConfined } from '../../utils/path-confinement.js';
import { ANALYSIS_ARTIFACT_MAX_BYTES, readArtifactBounded } from '../../utils/bounded-artifact-read.js';
import { ARTIFACT_DEPENDENCY_GRAPH, OPENLORE_ANALYSIS_REL_PATH } from '../../constants.js';
import { extractHttpCalls, buildHttpEdges, type RouteDefinition } from '../analyzer/http-route-parser.js';
import { listRepos, repoStatus } from './registry.js';
import type { ConsultedRepo, FederationCoverage, FederationRepoEntry } from './types.js';

/** JS/TS extensions OpenLore extracts outbound HTTP client call sites from. */
const HTTP_CLIENT_EXTS = new Set(['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs']);

/** Default cap on cross-repo consumers returned, to keep conclusions bounded. */
export const DEFAULT_MAX_CONSUMERS = 200;

/** The federation scope a single query runs against. */
export interface FederationScope {
  /** True when federation is active for this query. */
  active: boolean;
  /** Registry entries selected for this query (a named subset, or all). */
  repos: FederationRepoEntry[];
  /** Names requested via federationRepos that aren't in the registry. */
  unknownNames: string[];
  /** The home repo the query runs from, when known: the producer side of a consumer lookup. */
  homeDir?: string;
}

/**
 * Resolve a federation scope from handler args. Federation is opt-in: inactive
 * unless `federation` is true or `federationRepos` names at least one repo.
 */
export function resolveFederationScope(
  homeDir: string,
  opts: { federation?: boolean; federationRepos?: string[] } = {},
): FederationScope {
  const requested = (opts.federationRepos ?? []).map(s => s.trim()).filter(Boolean);
  const active = opts.federation === true || requested.length > 0;
  if (!active) return { active: false, repos: [], unknownNames: [] };

  const all = listRepos(homeDir);
  if (requested.length === 0) {
    return { active: true, repos: all, unknownNames: [], homeDir };
  }
  const byName = new Map(all.map(r => [r.name, r]));
  const repos: FederationRepoEntry[] = [];
  const unknownNames: string[] = [];
  for (const name of requested) {
    const entry = byName.get(name);
    if (entry) repos.push(entry);
    else unknownNames.push(name);
  }
  return { active: true, repos, unknownNames, homeDir };
}

/** A consuming call site in a federated repo. */
export interface CrossRepoConsumer {
  /** Federated repo name (from the registry). */
  repo: string;
  repoPath: string;
  /** The consuming function in that repo. */
  caller: { id: string; name: string; file: string };
  /** The published symbol name it references. */
  symbol: string;
  /**
   * Whether the consuming file imports the symbol from the home repo's package. Present when
   * the home repo's package name is known. `mismatch` means the file imports that name from a
   * different package: the call is not a call to the home symbol.
   */
  importSource?: ImportSourceVerdict;
}

/**
 * The import check of one cross-repo consumer (see {@link CrossRepoConsumer.importSource}).
 * `not-assessed` never reads as a match or a mismatch: the call site is kept, with the reason.
 */
export type ImportSourceVerdict =
  | { verdict: 'matched'; source: string }
  | { verdict: 'mismatch'; source: string }
  | { verdict: 'not-assessed'; reason: string };

/** JS/TS source extensions whose imports the consumer import check reads. */
const IMPORT_CHECK_EXTS = new Set(['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.mts', '.cts']);
/** A consumer file larger than this is not read for the import check. */
const IMPORT_CHECK_MAX_BYTES = 2 * 1024 * 1024;

/** The package name the home repo publishes (package.json `name`), or undefined. */
async function homePackageName(homeDir: string): Promise<string | undefined> {
  try {
    const pkg = JSON.parse(await readFileConfined(homeDir, 'package.json', 1024 * 1024)) as { name?: unknown };
    return typeof pkg.name === 'string' && pkg.name.length > 0 ? pkg.name : undefined;
  } catch {
    return undefined;
  }
}

/** Whether an import specifier names the package `pkg` or one of its subpaths. */
function importsPackage(source: string, pkg: string): boolean {
  return source === pkg || source.startsWith(`${pkg}/`);
}

/**
 * Check, from a consumer file's own imports, whether its call to `symbol` can reach the home
 * package `pkg`. Reads only what the file states: a binding of `symbol` imported from a bare
 * package specifier other than `pkg` is a mismatch; a relative or otherwise unprovable source is
 * not assessed. A namespace or default import of `pkg` itself counts as matched (`pkg.symbol()`).
 */
export function importSourceVerdict(imports: ImportInfo[], symbol: string, pkg: string): ImportSourceVerdict {
  const binding = imports.filter(i => !i.isTypeOnly && (i.importedSourceNames ?? []).includes(symbol));
  const fromPkg = binding.find(i => importsPackage(i.source, pkg));
  if (fromPkg) return { verdict: 'matched', source: fromPkg.source };
  if (binding.length > 0) {
    const other = binding.find(i => i.isPackage && !i.isRelative && !i.isBuiltin && !i.isDynamic);
    if (other && binding.every(i => i.isPackage && !i.isRelative)) return { verdict: 'mismatch', source: other.source };
    return { verdict: 'not-assessed', reason: `"${symbol}" is imported from "${binding[0].source}", which this check cannot map to a package` };
  }
  const whole = imports.find(i => !i.isTypeOnly && (i.hasNamespace || i.hasDefault) && importsPackage(i.source, pkg));
  if (whole) return { verdict: 'matched', source: whole.source };
  return { verdict: 'not-assessed', reason: `no import in the file binds "${symbol}" by name` };
}

/** Per-repo cache of parsed consumer-file imports (or why they could not be read). */
type ImportCache = Map<string, ImportInfo[] | { reason: string }>;

async function consumerImports(repoPath: string, file: string, cache: ImportCache): Promise<ImportInfo[] | { reason: string }> {
  const cached = cache.get(file);
  if (cached) return cached;
  let out: ImportInfo[] | { reason: string };
  if (!IMPORT_CHECK_EXTS.has(extname(file).toLowerCase())) {
    out = { reason: `imports of "${extname(file) || file}" files are not read by this check` };
  } else {
    try {
      out = parseJSImports(await readFileConfined(resolve(repoPath), file, IMPORT_CHECK_MAX_BYTES));
    } catch {
      out = { reason: 'the consuming file could not be read' };
    }
  }
  cache.set(file, out);
  return out;
}

export interface CrossRepoConsumerResult {
  symbol: string;
  consumers: CrossRepoConsumer[];
  /** Number of consumers dropped by the cap, if any. */
  truncated: number;
  coverage: FederationCoverage;
}

/** Result of a multi-symbol cross-repo consumer lookup. */
export interface CrossRepoConsumerBatch {
  /** symbol name → its consumers across scoped repos. */
  bySymbol: Map<string, CrossRepoConsumer[]>;
  truncated: number;
  /** symbol name → consumers dropped by the cap for that symbol (sums to `truncated`). */
  truncatedBySymbol: Map<string, number>;
  coverage: FederationCoverage;
}

/**
 * Find consumers for many published symbols at once, loading each scoped repo's
 * index exactly once. This is the core primitive; the single-symbol form wraps it.
 */
export async function findCrossRepoConsumersBatch(
  scope: FederationScope,
  symbols: string[],
  opts: { maxConsumers?: number; checkImportSource?: boolean } = {},
): Promise<CrossRepoConsumerBatch> {
  const cap = Math.max(1, opts.maxConsumers ?? DEFAULT_MAX_CONSUMERS);
  // The import check reads each consuming file, so it runs only for a caller that asks, and
  // only when the home repo publishes a package name to compare against.
  const homePkg = opts.checkImportSource && scope.homeDir ? await homePackageName(scope.homeDir) : undefined;
  const wanted = [...new Set(symbols.filter(Boolean))];
  const bySymbol = new Map<string, CrossRepoConsumer[]>(wanted.map(s => [s, []]));
  const reposConsulted: ConsultedRepo[] = [];
  const reposSkipped: ConsultedRepo[] = [];
  let total = 0;
  let truncated = 0;
  const truncatedBySymbol = new Map<string, number>();

  for (const entry of scope.repos) {
    const status = repoStatus(entry, true);
    if (!status.consulted) {
      // Consultable = indexed or unbaselined (index present, staleness unassessable);
      // everything else (stale/unindexed/missing) is skipped and disclosed.
      reposSkipped.push(status);
      continue;
    }
    // Per-repo isolation: a store that opens fine but throws mid-query (SQLite
    // corruption on an untouched page, disk error, DB locked by a concurrent
    // analyze) must NOT abort the whole fleet query — skip that repo with a reason.
    // Critical for find_dead_code: a thrown federation lookup would otherwise drop
    // the cross-repo liveness check and risk a confidently-wrong "safe to delete".
    try {
      const ctx = await readCachedContext(resolve(entry.path));
      if (!ctx?.edgeStore) {
        reposSkipped.push({
          ...status,
          consulted: false,
          reason: 'index present but has no edge store (call-graph.db) — re-run "openlore analyze"',
        });
        continue;
      }
      const importCache: ImportCache = new Map();
      for (const symbol of wanted) {
        const edges = ctx.edgeStore.getExternalConsumers(symbol);
        const seenCallers = new Set<string>();
        const list = bySymbol.get(symbol)!;
        for (const edge of edges) {
          if (seenCallers.has(edge.callerId)) continue;
          seenCallers.add(edge.callerId);
          // The cap bounds the consumer *list*, but must never zero a symbol's
          // liveness signal: always keep at least one consumer per symbol-with-edges
          // even past the cap, then truncate the rest. Without this, a multi-symbol
          // batch (e.g. find_dead_code over many candidates) where an earlier symbol
          // exhausts the shared cap would leave a later, genuinely-consumed symbol
          // with an empty list — and find_dead_code would flip it to a false-positive
          // "dead" (a confidently-wrong "safe to delete"). See decision 67ca60fe.
          if (list.length >= 1 && total >= cap) {
            truncated++;
            truncatedBySymbol.set(symbol, (truncatedBySymbol.get(symbol) ?? 0) + 1);
            continue;
          }
          total++;
          const node = ctx.edgeStore.getNode(edge.callerId);
          const file = node?.filePath ?? edge.callerId.split('::')[0] ?? '';
          let importSource: ImportSourceVerdict | undefined;
          if (homePkg) {
            const imports = await consumerImports(entry.path, file, importCache);
            importSource = Array.isArray(imports)
              ? importSourceVerdict(imports, symbol, homePkg)
              : { verdict: 'not-assessed', reason: imports.reason };
          }
          list.push({
            repo: entry.name,
            repoPath: entry.path,
            caller: {
              id: edge.callerId,
              name: node?.name ?? edge.callerId.split('::').pop() ?? edge.callerId,
              file,
            },
            symbol,
            ...(importSource ? { importSource } : {}),
          });
        }
      }
      reposConsulted.push(status); // only after a full, successful read
    } catch (err) {
      reposSkipped.push({
        ...status,
        consulted: false,
        reason: `index unreadable mid-query — skipped: ${(err as Error).message}`,
      });
    }
  }

  const caveats: string[] = [];
  if (total > 0) {
    caveats.push(
      'Cross-repo consumers are matched by exact symbol name at external call sites; ' +
        'call-site signatures are unavailable, so overload/arity is unconfirmed and a ' +
        'bare exported-name collision across packages is possible.',
    );
  }
  if (scope.unknownNames.length > 0) {
    caveats.push(`Requested repos not in the registry (ignored): ${scope.unknownNames.join(', ')}.`);
  }

  return { bySymbol, truncated, truncatedBySymbol, coverage: { applied: true, reposConsulted, reposSkipped, caveats } };
}

/**
 * Find consumers of a single published symbol across the scoped repos. Loads each
 * indexed repo's edge store lazily; skips (and reports) unindexed/stale/missing
 * repos and repos whose index has no SQLite edge store.
 */
export async function findCrossRepoConsumers(
  scope: FederationScope,
  symbol: string,
  opts: { maxConsumers?: number; checkImportSource?: boolean } = {},
): Promise<CrossRepoConsumerResult> {
  const batch = await findCrossRepoConsumersBatch(scope, [symbol], opts);
  return {
    symbol,
    consumers: batch.bySymbol.get(symbol) ?? [],
    truncated: batch.truncated,
    coverage: batch.coverage,
  };
}

/** A scoped repo that defines a symbol of a given name (the producer side). */
export interface SymbolProducer {
  repo: string;
  repoPath: string;
  node: { id: string; name: string; file: string; stableId?: string };
  /**
   * Whether the producer's file exports it (a method: whether its file exports its class), so
   * another repo can call it. `null` when not assessed: exports are not extracted for the
   * file's language, or the repo's dependency graph is missing or unreadable.
   */
  exported: boolean | null;
}

/**
 * The names each file of an indexed repo exports, from its persisted dependency graph. `null`
 * when the artifact is missing or unreadable. The read is bounded: a peer repository is not
 * trusted, and a committed FIFO or symlink at this path must not hang or redirect the query.
 */
async function loadExportedNames(repoPath: string): Promise<Map<string, Set<string>> | null> {
  const raw = await readArtifactBounded(
    join(resolve(repoPath), OPENLORE_ANALYSIS_REL_PATH, ARTIFACT_DEPENDENCY_GRAPH),
    ANALYSIS_ARTIFACT_MAX_BYTES,
  );
  if (!raw) return null;
  try {
    const data = JSON.parse(raw.text) as { nodes?: Array<{ file?: { path?: string }; exports?: Array<{ name?: string }> }> };
    const byFile = new Map<string, Set<string>>();
    for (const node of data.nodes ?? []) {
      const path = node.file?.path;
      if (!path || !Array.isArray(node.exports)) continue;
      byFile.set(path, new Set(node.exports.map(e => e.name).filter((n): n is string => typeof n === 'string')));
    }
    return byFile;
  } catch {
    return null;
  }
}

/** See {@link SymbolProducer.exported}. */
function producerExported(
  exportsByFile: Map<string, Set<string>> | null,
  node: { name: string; filePath: string; className?: string | null },
): boolean | null {
  if (!exportsByFile || !extractsExports(node.filePath)) return null;
  const names = exportsByFile.get(node.filePath);
  if (!names) return null;
  return names.has(node.className || node.name);
}

/**
 * Locate which scoped repos *define* a symbol of this exact name (an internal,
 * non-test node). Used by federated find_path to name the repo that defines a
 * `to` endpoint that doesn't live in the home repo, and whether that repo
 * exports it ({@link SymbolProducer.exported}).
 */
export async function locateSymbolProducers(
  scope: FederationScope,
  symbolName: string,
): Promise<{ producers: SymbolProducer[]; coverage: FederationCoverage }> {
  const producers: SymbolProducer[] = [];
  const reposConsulted: ConsultedRepo[] = [];
  const reposSkipped: ConsultedRepo[] = [];
  for (const entry of scope.repos) {
    const status = repoStatus(entry, true);
    if (!status.consulted) { reposSkipped.push(status); continue; }
    // Per-repo isolation: a mid-query store throw must not abort the fleet query.
    try {
      const ctx = await readCachedContext(resolve(entry.path));
      if (!ctx?.edgeStore) {
        reposSkipped.push({ ...status, consulted: false, reason: 'no edge store — re-run "openlore analyze"' });
        continue;
      }
      let exportsByFile: Map<string, Set<string>> | null | undefined;
      for (const node of ctx.edgeStore.searchNodes(symbolName, 50)) {
        if (node.name === symbolName && !node.isExternal && !node.isTest) {
          if (exportsByFile === undefined) exportsByFile = await loadExportedNames(entry.path);
          producers.push({
            repo: entry.name,
            repoPath: entry.path,
            node: { id: node.id, name: node.name, file: node.filePath, stableId: node.stableId },
            exported: producerExported(exportsByFile, node),
          });
        }
      }
      reposConsulted.push(status);
    } catch (err) {
      reposSkipped.push({ ...status, consulted: false, reason: `index unreadable mid-query — skipped: ${(err as Error).message}` });
    }
  }
  return { producers, coverage: { applied: true, reposConsulted, reposSkipped, caveats: [] } };
}

/** A cross-repo client call site that targets a home-repo route handler. */
export interface CrossRepoClientCaller {
  repo: string;
  repoPath: string;
  /** The enclosing function of the client call in the consuming repo. */
  caller: { id: string; name: string; file: string };
  /** The HTTP method + normalized path the call targets (the matched route key). */
  method: string;
  path: string;
  /** Match strength, identical to the single-repo `http_endpoint` tiers. */
  confidence: 'exact' | 'path' | 'fuzzy';
}

export interface CrossRepoClientCallerResult {
  callers: CrossRepoClientCaller[];
  /** Number of callers dropped by the cap, if any. */
  truncated: number;
  coverage: FederationCoverage;
}

/**
 * Find outbound HTTP client call sites across the scoped repos that target one of
 * the given home-repo route handlers. This is the cross-service counterpart to
 * {@link findCrossRepoConsumersBatch}: federation's name-based resolver cannot
 * bridge a client→handler hop, because the call site references a URL, not the
 * handler's symbol — so we match on the normalized ROUTE KEY instead, via the exact
 * same {@link buildHttpEdges} the single-repo `http_endpoint` edge is built from
 * (identical exact/path/fuzzy semantics, no divergent matcher).
 *
 * Each scoped repo's index is loaded once; its JS/TS source files are re-read to
 * extract client call sites (calls are not persisted in the index) and matched
 * against `homeRoutes`, with the enclosing function reported as the consumer.
 * Read-only, deterministic, opt-in; unindexed/stale/unreadable repos are reported,
 * never guessed. (Re-reading source per query, rather than a persisted client-call
 * index, keeps this self-contained in the federation layer; persisting the index is
 * a future optimization.)
 */
export async function findCrossRepoClientCallers(
  scope: FederationScope,
  homeRoutes: RouteDefinition[],
  opts: { maxConsumers?: number } = {},
): Promise<CrossRepoClientCallerResult> {
  const cap = Math.max(1, opts.maxConsumers ?? DEFAULT_MAX_CONSUMERS);
  const callers: CrossRepoClientCaller[] = [];
  const reposConsulted: ConsultedRepo[] = [];
  const reposSkipped: ConsultedRepo[] = [];
  let truncated = 0;
  if (homeRoutes.length === 0) {
    return { callers, truncated, coverage: { applied: true, reposConsulted, reposSkipped, caveats: [] } };
  }

  for (const entry of scope.repos) {
    const status = repoStatus(entry, true);
    if (!status.consulted) { reposSkipped.push(status); continue; }
    // Per-repo isolation: a malformed index / mid-query throw must not abort the fleet query.
    try {
      const ctx = await readCachedContext(resolve(entry.path));
      const cg = ctx?.callGraph as SerializedCallGraph | undefined;
      if (!cg) {
        reposSkipped.push({ ...status, consulted: false, reason: 'no call graph — re-run "openlore analyze"' });
        continue;
      }
      // Group the repo's non-external, non-test JS/TS nodes by file — the files that
      // could hold a client call site. Sorted for a deterministic read order.
      const nodesByFile = new Map<string, FunctionNode[]>();
      for (const n of cg.nodes) {
        if (n.isExternal || n.isTest || isTestFile(n.filePath)) continue;
        if (!HTTP_CLIENT_EXTS.has(extname(n.filePath).toLowerCase())) continue;
        (nodesByFile.get(n.filePath) ?? nodesByFile.set(n.filePath, []).get(n.filePath)!).push(n);
      }
      for (const file of [...nodesByFile.keys()].sort()) {
        const abs = isAbsolute(file) ? file : resolve(entry.path, file);
        let calls;
        try { calls = await extractHttpCalls(abs); }
        catch { continue; } // a single unreadable file never aborts the repo
        // Match this file's calls against the home routes with the single-repo matcher.
        for (const he of buildHttpEdges(calls, homeRoutes)) {
          const enclosing = enclosingByLine(nodesByFile.get(file)!, he.call.line);
          if (!enclosing) continue;
          if (callers.length >= cap) { truncated++; continue; }
          callers.push({
            repo: entry.name,
            repoPath: entry.path,
            caller: { id: enclosing.id, name: enclosing.name, file },
            method: he.method,
            path: he.path,
            confidence: he.confidence,
          });
        }
      }
      reposConsulted.push(status); // only after a full, successful read
    } catch (err) {
      reposSkipped.push({ ...status, consulted: false, reason: `index unreadable mid-query — skipped: ${(err as Error).message}` });
    }
  }

  // Deterministic order, independent of file-read scheduling.
  callers.sort((a, b) =>
    a.repo < b.repo ? -1 : a.repo > b.repo ? 1 :
    a.caller.id < b.caller.id ? -1 : a.caller.id > b.caller.id ? 1 :
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

  const caveats: string[] = [];
  if (callers.length > 0) {
    caveats.push(
      'Cross-service consumers are matched by normalized HTTP route key (method + path) at client ' +
        'call sites; a dynamically-constructed path or base URL resolves to nothing and is never linked.',
    );
  }
  if (scope.unknownNames.length > 0) {
    caveats.push(`Requested repos not in the registry (ignored): ${scope.unknownNames.join(', ')}.`);
  }
  return { callers, truncated, coverage: { applied: true, reposConsulted, reposSkipped, caveats } };
}

/** Innermost enclosing function of a 1-based line, by node start/end line ranges. */
function enclosingByLine(nodes: FunctionNode[], line: number): FunctionNode | undefined {
  let best: FunctionNode | undefined;
  let bestSpan = Infinity;
  for (const n of nodes) {
    if (n.startLine === undefined || n.endLine === undefined) continue;
    if (line < n.startLine || line > n.endLine) continue;
    const span = n.endLine - n.startLine;
    if (span < bestSpan) { best = n; bestSpan = span; }
  }
  return best;
}

/**
 * Backward reachability to test nodes within a single loaded repo's call graph:
 * from a set of seed node IDs, walk callers up to `maxDepth` and collect any test
 * reached. Two discovery sources, matching the single-repo select_tests handler:
 *   1. test *nodes* reached by the backward call-walk, and
 *   2. `tested_by` edges on any reached production node (incl. the seeds) — the
 *      import-based test association the analyzer emits for a real test file, where
 *      the test is NOT a call-graph caller node (e.g. an inline `it(...)` block).
 * Source 2 is the common real-world case; without it a consumer repo whose tests
 * are detected by import association selects nothing across the boundary.
 *
 * Traverses the in-memory `SerializedCallGraph`, NOT the SQLite edge store: the
 * store persists only production nodes, so test nodes / tested_by edges exist
 * *only* in the call graph (the same reason the single-repo handler uses ctx.callGraph).
 */
export function findReachingTests(
  cg: SerializedCallGraph,
  seedIds: string[],
  maxDepth = 12,
  opts: { directResolvedOnly?: boolean } = {},
): Array<{ id: string; name: string; file: string; depth: number }> {
  const nodeById = new Map<string, FunctionNode>(cg.nodes.map(n => [n.id, n]));
  const nameToIds = new Map<string, string[]>();
  for (const n of cg.nodes) {
    if (!nameToIds.has(n.name)) nameToIds.set(n.name, []);
    nameToIds.get(n.name)!.push(n.id);
  }
  // Backward adjacency: callee id → caller ids. Resolve each edge's callee to a
  // node id (prefer the resolved calleeId; fall back to a unique name match).
  const callersOf = new Map<string, Set<string>>();
  // tested_by association: production node id → its test(s), keyed off the edge's
  // callee (the test file/symbol). The same edge the single-repo handler reads.
  const testedByOf = new Map<string, Array<{ name: string; file: string }>>();
  for (const e of cg.edges) {
    if (e.kind === 'tested_by') {
      const file = e.calleeId.includes('::') ? e.calleeId.split('::')[0] : e.calleeId;
      if (!testedByOf.has(e.callerId)) testedByOf.set(e.callerId, []);
      testedByOf.get(e.callerId)!.push({ name: e.calleeName, file });
      continue;
    }
    // Strict mode: ignore synthesized dynamic-dispatch edges so the cross-repo
    // walk rests only on directly-resolved calls, matching the single-repo
    // handler's `directResolvedOnly` (tested_by associations are still honored).
    if (opts.directResolvedOnly && e.confidence === 'synthesized') continue;
    let calleeId: string | undefined = e.calleeId && nodeById.has(e.calleeId) ? e.calleeId : undefined;
    if (!calleeId) {
      const byName = nameToIds.get(e.calleeName);
      if (byName && byName.length === 1) calleeId = byName[0];
    }
    if (!calleeId) continue;
    if (!callersOf.has(calleeId)) callersOf.set(calleeId, new Set());
    callersOf.get(calleeId)!.add(e.callerId);
  }

  const isTest = (n: FunctionNode | undefined): boolean => !!n && (n.isTest || isTestFile(n.filePath));
  const tests: Array<{ id: string; name: string; file: string; depth: number }> = [];
  // Dedup across both sources on file+name so a test reached as a call node and a
  // tested_by target is reported once.
  const seenTest = new Set<string>();
  const emit = (name: string, file: string, depth: number): void => {
    // Module code in a test file is the test file itself: list it under the label a whole-file
    // `tested_by` link uses, as single-repo select_tests does, so the file is listed once.
    if (name === MODULE_CALLER_NAME) name = testFileLabel(file);
    const key = `${file}\0${name}`;
    if (seenTest.has(key)) return;
    seenTest.add(key);
    tests.push({ id: key, name, file, depth });
  };
  // tested_by on a seed: the test directly exercises the consumer call site (depth 1).
  for (const s of new Set(seedIds)) {
    for (const t of testedByOf.get(s) ?? []) emit(t.name, t.file, 1);
  }
  const visited = new Set<string>(seedIds);
  let frontier = [...new Set(seedIds)];
  for (let depth = 1; depth <= maxDepth && frontier.length > 0; depth++) {
    const next: string[] = [];
    for (const id of frontier) {
      for (const callerId of callersOf.get(id) ?? []) {
        if (visited.has(callerId)) continue;
        visited.add(callerId);
        const node = nodeById.get(callerId);
        if (isTest(node)) emit(node!.name, node!.filePath, depth);
        for (const t of testedByOf.get(callerId) ?? []) emit(t.name, t.file, depth);
        next.push(callerId);
      }
    }
    frontier = next;
  }
  return tests;
}

/** A test in a federated repo that transitively reaches a cross-repo consumer. */
export interface CrossRepoTest {
  repo: string;
  repoPath: string;
  test: { name: string; file: string };
  /** The published symbol whose consumer (in this repo) the test reaches. */
  viaSymbol: string;
  /** Backward hop distance from the consumer to the test. */
  depth: number;
}

/**
 * Federated test selection: for published symbols changed in the home repo, find
 * tests across scoped consumer repos that transitively reach a call site of those
 * symbols. Each repo's index is loaded once; backward reachability runs locally.
 */
export async function findCrossRepoTests(
  scope: FederationScope,
  symbols: string[],
  opts: { maxDepth?: number; directResolvedOnly?: boolean } = {},
): Promise<{ tests: CrossRepoTest[]; coverage: FederationCoverage }> {
  const wanted = [...new Set(symbols.filter(Boolean))];
  const maxDepth = Math.max(1, opts.maxDepth ?? 12);
  const tests: CrossRepoTest[] = [];
  const reposConsulted: ConsultedRepo[] = [];
  const reposSkipped: ConsultedRepo[] = [];

  const wantedSet = new Set(wanted);
  for (const entry of scope.repos) {
    const status = repoStatus(entry, true);
    if (!status.consulted) { reposSkipped.push(status); continue; }
    // Per-repo isolation: a malformed index / mid-query throw must not abort the
    // whole fleet query — skip that repo with a reason.
    try {
      const ctx = await readCachedContext(resolve(entry.path));
      const cg = ctx?.callGraph as SerializedCallGraph | undefined;
      if (!cg) {
        reposSkipped.push({ ...status, consulted: false, reason: 'no call graph — re-run "openlore analyze"' });
        continue;
      }
      // Consumer seeds, grouped by the published symbol they consume: each external
      // call site in this repo to a wanted symbol. Walking each symbol's seeds
      // separately attributes every reached test to the *specific* symbol whose
      // consumer reached it — not a blanket join of all symbols this repo touches.
      const seedsBySymbol = new Map<string, string[]>();
      for (const edge of cg.edges) {
        if (edge.confidence !== 'external' || !wantedSet.has(edge.calleeName)) continue;
        const seeds = seedsBySymbol.get(edge.calleeName) ?? [];
        if (!seeds.includes(edge.callerId)) seeds.push(edge.callerId);
        seedsBySymbol.set(edge.calleeName, seeds);
      }
      // (no early-out for empty seeds — the loop below is simply a no-op, and the
      // repo is still correctly counted as consulted.)
      for (const [viaSymbol, seedIds] of seedsBySymbol) {
        const reached = findReachingTests(cg, seedIds, maxDepth, { directResolvedOnly: opts.directResolvedOnly });
        for (const t of reached) {
          tests.push({ repo: entry.name, repoPath: entry.path, test: { name: t.name, file: t.file }, viaSymbol, depth: t.depth });
        }
      }
      reposConsulted.push(status);
    } catch (err) {
      reposSkipped.push({ ...status, consulted: false, reason: `index unreadable mid-query — skipped: ${(err as Error).message}` });
    }
  }

  const caveats: string[] = [];
  if (tests.length > 0) {
    caveats.push('Cross-repo tests are selected by exact symbol-name match at external call sites; over-approximate, and dynamic dispatch in consumer repos can under-select.');
  }
  if (scope.unknownNames.length > 0) {
    caveats.push(`Requested repos not in the registry (ignored): ${scope.unknownNames.join(', ')}.`);
  }
  return { tests, coverage: { applied: true, reposConsulted, reposSkipped, caveats } };
}
