/**
 * find_path (change: add-landmark-pathfinding).
 *
 * Goal-conditioned navigation: "get from A to B". Endpoints may be exact/fuzzy
 * names OR selectors (`landmark:<id>`, `role:entrypoint|hub|sink`, `file:<path>`),
 * so an agent can route by KIND of endpoint without naming both ends. Returns the
 * single CHEAPEST call path (by call-distance, or fewest hops if disabled) plus a
 * bounded set of alternates and a stated reason -- never a raw multi-path dump.
 *
 * Extends, not replaces, trace_execution_path: reuses its name-matching and the
 * weighted traversal (weightedBfs) from add-call-distance-scoping.
 */

import { isModuleCaller } from '../../analyzer/call-graph-types.js';
import { resolveQualifiedSymbol } from './symbol-query.js';
import { relative, isAbsolute } from 'node:path';
import { isProjectedLanguage } from '../../analyzer/projected-language.js';
import { validateDirectory, readCachedContext, notReadyResult } from './utils.js';
import { resolveFederationScope, locateSymbolProducers, type SymbolProducer } from '../../federation/resolver.js';
import { buildWeightedAdjacency, weightedBfs } from './graph.js';
import { loadTraversalIndex, traversalIndexFor } from './traversal.js';
import type { TraversalIndex, TraversalFilter } from '../../analyzer/condensation.js';
import type { WeightedReach } from './graph.js';
import { assembleBoundary, buildPairEdgeIndex, computeStaleness, edgeBasis, edgeBasisForChains, hopVia, type BoundaryEdge } from './confidence-boundary.js';
import { SUBGRAPH_MAX_DEPTH_LIMIT } from '../../../constants.js';
import type { SerializedCallGraph, FunctionNode } from '../../analyzer/call-graph.js';
import { notFoundMessage } from '../../analyzer/skipped-source.js';

export const MAX_ALTERNATES = 3;
/** Cost budget for the call-distance traversal (a path beyond this is "too far"). */
const PATH_MAX_DISTANCE = 12;

export type EndpointKind = 'name' | 'landmark' | 'role:entrypoint' | 'role:hub' | 'role:sink' | 'file' | 'error';

export interface ResolvedEndpoint {
  kind: EndpointKind;
  nodes: FunctionNode[];
}

/**
 * Resolve an endpoint spec to concrete functions. Each `role` resolves through an
 * EXISTING classifier with no new threshold; `sink` is parameter-free (a called
 * leaf: zero outgoing internal call edges AND fan-in >= 1).
 */
export function resolveEndpoint(
  spec: string,
  cg: SerializedCallGraph,
  traversal: TraversalIndex,
  filter?: TraversalFilter,
): ResolvedEndpoint {
  // A projected declaration is never a `role:` endpoint: "find the path from a hub" must not
  // resolve to a manifest stanza (change: fix-projection-integrity).
  const real = (ns: FunctionNode[]) => ns.filter(n => !n.isExternal && !n.isTest && !isModuleCaller(n) && !isProjectedLanguage(n.language));

  if (spec.startsWith('role:')) {
    const role = spec.slice(5);
    if (role === 'entrypoint') return { kind: 'role:entrypoint', nodes: real(cg.entryPoints) };
    if (role === 'hub') return { kind: 'role:hub', nodes: real(cg.hubFunctions) };
    if (role === 'sink') {
      // A called leaf: terminates an internal call chain and has at least one caller.
      const nodes = real(cg.nodes).filter(n => (n.fanIn ?? 0) >= 1 && traversal.degree(n.id, 'forward', filter) === 0);
      return { kind: 'role:sink', nodes };
    }
    return { kind: 'error', nodes: [] };
  }
  if (spec.startsWith('landmark:')) {
    const key = spec.slice(9).toLowerCase();
    const exact = real(cg.nodes).filter(n => n.id.toLowerCase() === key || n.name.toLowerCase() === key);
    const nodes = exact.length > 0 ? exact : real(cg.nodes).filter(n => n.id.toLowerCase().includes(key));
    return { kind: 'landmark', nodes };
  }
  if (spec.startsWith('file:')) {
    const p = spec.slice(5).replace(/^\/+/, '').toLowerCase();
    return { kind: 'file', nodes: real(cg.nodes).filter(n => n.filePath.toLowerCase().includes(p)) };
  }
  const qualified = resolveQualifiedSymbol(spec.replace(/^name:/, ''), name => real(cg.nodes).filter(n => n.name === name), id => real(cg.nodes).find(n => n.id === id));
  if (qualified) return { kind: 'name', nodes: qualified };
  // exact / fuzzy name (case-insensitive substring, like trace_execution_path)
  const low = spec.toLowerCase();
  return { kind: 'name', nodes: real(cg.nodes).filter(n => n.name.toLowerCase().includes(low)) };
}

export interface PathResult {
  found: boolean;
  /** Cheapest path, when found. */
  best?: { ids: string[]; hops: number; distance: number };
  /** Up to MAX_ALTERNATES next-best paths (to other resolved to-seeds). */
  alternates: Array<{ ids: string[]; hops: number; distance: number }>;
  /** How many nodes the search reached (for the no-path answer). */
  reached: number;
}

/**
 * Unit-cost weighted adjacency (distance == hops) read off the precomputed
 * traversal structure. Only the `useCallDistance: false` branch needs it; the
 * default call-distance branch uses {@link buildWeightedAdjacency}, a different
 * structure (per-edge call-distance weights), which is deliberately outside the
 * reachability index — it is not a reachability question.
 */
function unitAdjacency(
  traversal: TraversalIndex,
  filter?: TraversalFilter,
): Map<string, Array<{ to: string; cost: number }>> {
  const out = new Map<string, Array<{ to: string; cost: number }>>();
  for (let i = 0; i < traversal.nodeCount; i++) {
    const id = traversal.idAt(i);
    out.set(id, traversal.neighborIds(id, 'forward', filter).map(to => ({ to, cost: 1 })));
  }
  return out;
}

function reconstruct(reach: Map<string, WeightedReach>, toId: string): { ids: string[]; hops: number; distance: number } {
  const ids: string[] = [];
  let cur: string | null = toId;
  while (cur) { ids.push(cur); cur = reach.get(cur)?.predecessor ?? null; }
  ids.reverse();
  const r = reach.get(toId)!;
  return { ids, hops: r.hops, distance: r.distance };
}

/**
 * Cheapest forward call path from any `from` seed to the nearest `to` seed. Uses
 * call-distance weights by default; unit (hop) costs when `useCallDistance` is
 * false. Returns the cheapest path plus up to MAX_ALTERNATES paths to other
 * reachable to-seeds.
 */
export function findCheapestPath(
  cg: SerializedCallGraph,
  fromSeeds: string[],
  toSeeds: string[],
  opts: { useCallDistance?: boolean; maxDistance?: number; traversal?: TraversalIndex; filter?: TraversalFilter } = {},
): PathResult {
  const adjacency = opts.useCallDistance === false
    ? unitAdjacency(opts.traversal ?? traversalIndexFor(cg), opts.filter)
    : buildWeightedAdjacency(cg).forward;
  const maxDistance = opts.useCallDistance === false
    ? SUBGRAPH_MAX_DEPTH_LIMIT
    : (opts.maxDistance ?? PATH_MAX_DISTANCE);

  const fromSet = new Set(fromSeeds);
  const reach = weightedBfs(fromSeeds, adjacency, maxDistance);

  const hits = toSeeds
    .filter(id => !fromSet.has(id) && reach.has(id))
    .map(id => reconstruct(reach, id))
    .sort((a, b) => a.distance - b.distance || a.hops - b.hops || a.ids.join().localeCompare(b.ids.join()));

  if (hits.length === 0) return { found: false, alternates: [], reached: reach.size };
  return { found: true, best: hits[0], alternates: hits.slice(1, 1 + MAX_ALTERNATES), reached: reach.size };
}

/**
 * The hint on a no-path answer (change: never-claim-complete-beside-a-refusal).
 *
 * A bounded search that found nothing has three causes it cannot tell apart: the endpoints
 * are genuinely unconnected, the only path is longer than the bound, or a name matched
 * several functions and the resolver bound an intermediate hop to a different same-named
 * callee. The hint names them instead of asserting the first one.
 */
export function noPathHint(
  from: string,
  to: string,
  fromMatches: number,
  toMatches: number,
  useCallDistance: boolean,
): string {
  const bound = useCallDistance ? `call-distance ${PATH_MAX_DISTANCE}` : `depth ${SUBGRAPH_MAX_DEPTH_LIMIT}`;
  const ambiguous = [
    ...(fromMatches > 1 ? [`"${from}" matched ${fromMatches} functions`] : []),
    ...(toMatches > 1 ? [`"${to}" matched ${toMatches} functions`] : []),
  ];
  const tail = `This search was bounded at ${bound}, so "no path" means "none within the bound" — `
    + 'the endpoints may be unconnected, or linked only by a longer chain. '
    + 'Not a proof that no path exists.';
  return ambiguous.length > 0
    ? `${ambiguous.join(' and ')} (see resolvedFrom / resolvedTo), so a same-name collision may have bound an `
      + `intermediate hop to a different function of that name. Disambiguate with name::path before concluding `
      + `the endpoints are unconnected. ${tail}`
    : tail;
}

/** The edges along one chain of node ids, looked up in its own graph's pair index. */
function edgesOnChain(ids: string[], pairIndex: Map<string, BoundaryEdge>): BoundaryEdge[] {
  const out: BoundaryEdge[] = [];
  for (let i = 0; i + 1 < ids.length; i++) {
    const e = pairIndex.get(ids[i] + '\x00' + ids[i + 1]);
    if (e) out.push(e);
  }
  return out;
}

/** Unit-cost adjacency in one direction, straight from a graph's call edges. */
function unitCallAdjacency(cg: SerializedCallGraph, direction: 'forward' | 'backward'): Map<string, Array<{ to: string; cost: number }>> {
  const out = new Map<string, Array<{ to: string; cost: number }>>();
  for (const e of cg.edges) {
    if (!e.calleeId || (e.kind && e.kind !== 'calls')) continue;
    const [a, b] = direction === 'forward' ? [e.callerId, e.calleeId] : [e.calleeId, e.callerId];
    (out.get(a) ?? out.set(a, []).get(a)!).push({ to: b, cost: 1 });
  }
  return out;
}

/** One cross-repo route: a home leg, a by-name hop, a producer leg ending at `to`. */
export interface CrossRepoRoute {
  repo: string;
  /** Home ids, `from` … the home function that calls `entry` as an external reference. */
  homeIds: string[];
  /** Producer ids, `entry` … `to`. */
  producerIds: string[];
  producerGraph: SerializedCallGraph;
  hops: number;
  distance: number;
  /** Other scoped repos where the same entry name also leads to `to`: the by-name hop is ambiguous. */
  alsoIn: string[];
}

/**
 * The cheapest cross-repo route from `fromIds` (home) to the producer's `to`. The home repo's
 * external calls name what it can reach in another repo. A backward search from `to` in each
 * producer's graph finds every producer function that leads to `to`; one the home repo calls by
 * name is an entry. The direct case (the home repo calls `to` itself) is the zero-length producer
 * leg. Graphs are never merged: each side is searched in its own index.
 */
export async function findCrossRepoRoute(
  cg: SerializedCallGraph,
  fromIds: string[],
  producers: SymbolProducer[],
  opts: { useCallDistance: boolean; directResolvedOnly?: boolean; homeAdjacency: Map<string, Array<{ to: string; cost: number }>> },
): Promise<CrossRepoRoute | undefined> {
  const maxDistance = opts.useCallDistance ? PATH_MAX_DISTANCE : SUBGRAPH_MAX_DEPTH_LIMIT;
  const homeReach = weightedBfs(fromIds, opts.homeAdjacency, maxDistance);
  // Home functions that call each name as an external reference, kept only if `from` reaches them.
  const homeCallersOf = new Map<string, string[]>();
  for (const e of cg.edges) {
    if (e.confidence !== 'external' || (e.kind && e.kind !== 'calls') || !homeReach.has(e.callerId)) continue;
    const list = homeCallersOf.get(e.calleeName) ?? homeCallersOf.set(e.calleeName, []).get(e.calleeName)!;
    if (!list.includes(e.callerId)) list.push(e.callerId);
  }
  if (homeCallersOf.size === 0) return undefined;

  const byRepo = new Map<string, SymbolProducer[]>();
  for (const p of producers) (byRepo.get(p.repo) ?? byRepo.set(p.repo, []).get(p.repo)!).push(p);
  type Candidate = Omit<CrossRepoRoute, 'alsoIn'> & { entryName: string; key: string };
  const candidates: Candidate[] = [];
  for (const [repo, list] of [...byRepo].sort(([a], [b]) => a.localeCompare(b))) {
    const pctx = await readCachedContext(list[0].repoPath).catch(() => null);
    const raw = pctx?.callGraph as SerializedCallGraph | undefined;
    if (!raw) continue;
    const pcg = opts.directResolvedOnly ? { ...raw, edges: raw.edges.filter(e => e.confidence !== 'synthesized') } : raw;
    const pNodes = new Map(pcg.nodes.map(n => [n.id, n]));
    const backward = opts.useCallDistance ? buildWeightedAdjacency(pcg).backward : unitCallAdjacency(pcg, 'backward');
    const pReach = weightedBfs(list.map(p => p.node.id), backward, maxDistance);
    for (const [entryId, r] of pReach) {
      const entry = pNodes.get(entryId);
      if (!entry || entry.isExternal || entry.isTest) continue;
      for (const callerId of homeCallersOf.get(entry.name) ?? []) {
        const h = homeReach.get(callerId)!;
        if (h.distance + r.distance > maxDistance) continue;
        const homeIds = reconstruct(homeReach, callerId).ids;
        const producerIds = reconstruct(pReach, entryId).ids.reverse();
        candidates.push({
          repo, homeIds, producerIds, producerGraph: pcg, entryName: entry.name,
          hops: h.hops + 1 + r.hops, distance: h.distance + r.distance,
          key: `${homeIds.join()}\0${repo}\0${producerIds.join()}`,
        });
      }
    }
  }
  if (candidates.length === 0) return undefined;
  candidates.sort((a, b) => a.distance - b.distance || a.hops - b.hops || a.key.localeCompare(b.key));
  const best = candidates[0];
  const alsoIn = [...new Set(candidates.filter(c => c.repo !== best.repo && c.entryName === best.entryName).map(c => c.repo))].sort();
  return {
    repo: best.repo, homeIds: best.homeIds, producerIds: best.producerIds, producerGraph: best.producerGraph,
    hops: best.hops, distance: best.distance, alsoIn,
  };
}

export async function handleFindPath(
  directory: string,
  from: string,
  to: string,
  opts: { useCallDistance?: boolean; directResolvedOnly?: boolean; federation?: boolean; federationRepos?: string[] } = {},
): Promise<unknown> {
  const absDir = await validateDirectory(directory);
  const ctx = await readCachedContext(absDir);
  if (!ctx?.callGraph) return notReadyResult('No call graph. Run analyze_codebase first.', 'index-absent');
  const rawCg = ctx.callGraph as SerializedCallGraph;
  // Strict mode: drop synthesized dynamic-dispatch edges so both the unit and the
  // weighted adjacency built below rest only on directly-resolved edges
  // (spec: add-synthesized-dynamic-dispatch-edges).
  const cg = opts.directResolvedOnly
    ? { ...rawCg, edges: rawCg.edges.filter(e => e.confidence !== 'synthesized') }
    : rawCg;
  const nodeMap = new Map(cg.nodes.map(n => [n.id, n]));
  // The traversal structure precomputed for this generation, replacing the
  // per-call adjacency rebuild (change: optimize-reachability-precompute). Strict
  // mode filters `cg.edges` above into a fresh object, so the index is loaded for
  // the ORIGINAL graph (the generation's identity) and the filter is applied at
  // traversal time — the two are equivalent, and only this way is it memoizable.
  const traversal = await loadTraversalIndex(absDir, rawCg);
  const filtered: TraversalFilter | undefined = opts.directResolvedOnly ? { directResolvedOnly: true } : undefined;
  // Confidence boundary: the returned path's edges are the basis; the staleness
  // marker is shared by every exit. (spec: add-confidence-boundary-disclosure)
  const staleness = await computeStaleness(absDir);
  const pairIndex = buildPairEdgeIndex(cg.edges);

  const fromRes = resolveEndpoint(from, cg, traversal, filtered);
  const toRes = resolveEndpoint(to, cg, traversal, filtered);
  const SELECTOR_HELP = 'Use a function name, landmark:<id>, role:entrypoint|hub|sink, or file:<path>.';
  if (fromRes.kind === 'error') {
    return { error: await notFoundMessage(absDir, [from], `Unknown "from" selector "${from}". ${SELECTOR_HELP}`) };
  }
  if (toRes.kind === 'error') {
    return { error: await notFoundMessage(absDir, [to], `Unknown "to" selector "${to}". ${SELECTOR_HELP}`) };
  }

  const describe = (r: ResolvedEndpoint, selector: string) => ({
    selector, kind: r.kind, matched: r.nodes.length, sample: r.nodes.slice(0, 5).map(n => n.name),
  });
  const resolvedFrom = describe(fromRes, from);
  const resolvedTo = describe(toRes, to);

  // Federation (opt-in): name which scoped repos *define* the `to` symbol and
  // whether the home repo bridges to it (home call sites that reach it as an
  // external reference). This explains a cross-repo path without ever merging
  // graphs, and lets a `to` that lives in ANOTHER repo resolve at all.
  // (change: add-multi-repo-federation)
  let federationBlock: Record<string, unknown> | undefined;
  /** The scoped repos that define the cross-repo `to` symbol. */
  let locatedProducers: SymbolProducer[] = [];
  const fedScope = resolveFederationScope(absDir, { federation: opts.federation, federationRepos: opts.federationRepos });
  if (fedScope.active) {
    // Determine the single symbol name (if any) the `to` selector denotes, for the
    // cross-repo producer lookup. A bare name or `name:foo` is a symbol name. A
    // `landmark:foo` whose id is a plain symbol name (not a `file::name` node id) is
    // also a symbol reference, so it resolves cross-repo identically to `name:foo`.
    // `role:` and `file:` denote a role/path, not a symbol, so they have no name
    // unless they happened to resolve locally to a single named node.
    let toName: string | undefined;
    if (/^(role:|file:)/.test(to)) {
      toName = toRes.kind === 'name' ? toRes.nodes[0]?.name : undefined;
    } else if (to.startsWith('landmark:')) {
      const id = to.slice('landmark:'.length);
      toName = id && !id.includes('/') && !id.includes('::')
        ? id
        : (toRes.kind === 'name' ? toRes.nodes[0]?.name : undefined);
    } else {
      toName = to.replace(/^name:/, '');
    }
    const bridgeCallers = toName && ctx.edgeStore
      ? [...new Set(ctx.edgeStore.getExternalConsumers(toName).map(e => e.callerId))]
          .map(id => ctx.edgeStore!.getNode(id)?.name ?? id)
      : [];
    const located = toName ? await locateSymbolProducers(fedScope, toName) : { producers: [], coverage: { applied: true, reposConsulted: [], reposSkipped: [], caveats: [] } };
    locatedProducers = located.producers;
    federationBlock = {
      to: toName ?? to,
      producers: located.producers.map(p => ({ repo: p.repo, file: p.node.file, stableId: p.node.stableId, exported: p.exported })),
      bridge: { present: bridgeCallers.length > 0, fromHomeCallers: bridgeCallers },
      reposConsulted: located.coverage.reposConsulted.map(r => r.name),
      reposSkipped: located.coverage.reposSkipped.map(r => ({ name: r.name, state: r.state, reason: r.reason })),
      caveats: located.producers.length > 0
        ? ['Cross-repo producer located by exact symbol name; no merged graph — the path is the home leg to the external call site, then one cross-repo hop to the producer.']
        : [],
    };
  }
  const withFed = <T extends Record<string, unknown>>(obj: T): T => (federationBlock ? { ...obj, federation: federationBlock } : obj);

  if (fromRes.nodes.length === 0) {
    return withFed({ error: await notFoundMessage(absDir, [from], `"${from}" resolved to no functions.`) });
  }
  if (toRes.nodes.length === 0) {
    // `to` isn't in the home graph. When federation locates it in another repo,
    // answer with the cross-repo location + bridge instead of a bare error.
    const producers = (federationBlock?.producers as Array<{ repo: string; file: string; exported: boolean | null }> | undefined) ?? [];
    if (producers.length > 0) {
      // Report the stripped symbol name (federation.to), not the raw selector, so
      // `to:"name:greet"` reads as `"greet" is not defined…` rather than echoing
      // the selector prefix.
      const toLabel = (federationBlock?.to as string | undefined) ?? to;
      // Only claim a bridge when one actually exists. The home repo may *not* call
      // the cross-repo symbol (no external call site), in which case bridge.present
      // is false — asserting "the home path reaches it" would be a false statement.
      const hasBridge = (federationBlock?.bridge as { present?: boolean } | undefined)?.present === true;
      // Say "published" only when a producer's file exports it. A helper its file does not export
      // cannot be called from another repo; when exports are not read for the producer's language,
      // say that instead of guessing.
      const where = producers.some(p => p.exported === true)
        ? 'it is published by another federated repo'
        : producers.every(p => p.exported === false)
          ? 'it is defined in another federated repo, but not exported there, so another repo cannot call it directly'
          : 'it is defined in another federated repo; whether that repo exports it was not assessed';
      const useCallDistance = opts.useCallDistance !== false;
      const route = await findCrossRepoRoute(cg, fromRes.nodes.map(n => n.id), locatedProducers, {
        useCallDistance,
        directResolvedOnly: opts.directResolvedOnly,
        homeAdjacency: useCallDistance ? buildWeightedAdjacency(cg).forward : unitAdjacency(traversal, filtered),
      });
      if (!route) {
        const why = hasBridge
          ? `The home repo calls it from federation.bridge.fromHomeCallers, but no home path from "${from}" reaches those callers.`
          : `"${from}" reaches no home call to a function of ${[...new Set(producers.map(p => p.repo))].sort().join(', ')} that leads to it, so there is no cross-repo path.`;
        return withFed({
          from, to, resolvedFrom, resolvedTo, path: null,
          crossRepo: true,
          note: `"${toLabel}" is not defined in the home repo; ${where} (see federation.producers). ${why} ${noPathHint(from, toLabel, fromRes.nodes.length, 0, useCallDistance)}`,
        });
      }
      const homeFile = (filePath: string): string => (isAbsolute(filePath) ? relative(absDir, filePath) : filePath);
      const pNodes = new Map(route.producerGraph.nodes.map(n => [n.id, n]));
      const pPairs = buildPairEdgeIndex(route.producerGraph.edges);
      // Producer steps carry `repo`: their file is relative to that repo, and the cited-file
      // freshness check skips it. The first one is the by-name cross-repo hop.
      const producerChain = route.producerIds.map((id, i) => {
        const n = pNodes.get(id);
        const via = i === 0 ? 'cross-repo' : hopVia(pPairs.get(route.producerIds[i - 1] + '\x00' + id));
        return { name: n?.name ?? id, repo: route.repo, file: n?.filePath ?? '', ...(via ? { via } : {}) };
      });
      const entry = producerChain[0].name;
      const caller = nodeMap.get(route.homeIds[route.homeIds.length - 1])?.name ?? route.homeIds[route.homeIds.length - 1];
      const ambiguity = route.alsoIn.length > 0
        ? ` "${entry}" is also defined in ${route.alsoIn.join(', ')}, with a path to "${toLabel}" there too: the name alone does not say which one the call reaches.`
        : '';
      return withFed({
        from, to, resolvedFrom, resolvedTo,
        path: {
          chain: [
            ...route.homeIds.map((id, i) => {
              const n = nodeMap.get(id);
              const via = i > 0 ? hopVia(pairIndex.get(route.homeIds[i - 1] + '\x00' + id)) : undefined;
              return { name: n?.name ?? id, file: n ? homeFile(n.filePath) : '', ...(via ? { via } : {}) };
            }),
            ...producerChain,
          ],
          hops: route.hops,
          // The cross-repo hop has no call-distance weight: this is the sum of the two legs.
          distance: useCallDistance ? route.distance : undefined,
          ...(route.alsoIn.length > 0 ? { entryAlsoDefinedIn: route.alsoIn } : {}),
        },
        crossRepo: true,
        note: `"${toLabel}" is not defined in the home repo; ${where} (see federation.producers). The path runs in the home repo to "${caller}", crosses to ${route.repo} at "${entry}"${route.producerIds.length > 1 ? `, then runs in ${route.repo} to "${toLabel}"` : ''}. The cross-repo hop is matched by name and its distance is not weighted.${ambiguity}`,
        confidenceBoundary: assembleBoundary({
          basis: edgeBasis([
            ...edgesOnChain(route.homeIds, pairIndex),
            ...edgesOnChain(route.producerIds, pPairs),
          ]),
          staleness,
          integrity: ctx?.integrity,
        }),
      });
    }
    return withFed({ error: await notFoundMessage(absDir, [to], `"${to}" resolved to no functions.`) });
  }

  // Same-endpoint query: every resolved target is also a source — no traversal needed.
  const fromIds = new Set(fromRes.nodes.map(n => n.id));
  if (toRes.nodes.every(n => fromIds.has(n.id))) {
    return withFed({
      from, to, resolvedFrom, resolvedTo, path: null,
      note: 'from and to resolve to the same function(s) — no path to compute.',
      confidenceBoundary: assembleBoundary({ basis: edgeBasisForChains([], pairIndex), staleness, integrity: ctx?.integrity }),
    });
  }

  const useCallDistance = opts.useCallDistance !== false;
  const result = findCheapestPath(cg, fromRes.nodes.map(n => n.id), toRes.nodes.map(n => n.id), { useCallDistance, traversal, filter: filtered });
  // Call-graph node paths are already repo-relative (e.g. "src/app.ts"); only an
  // absolute path needs relativizing. The bare `relative(absDir, …)` mis-resolved a
  // repo-relative path against process.cwd(), emitting "../../…/abs/cwd/src/app.ts"
  // garbage whenever the MCP server's cwd differed from the analyzed directory (the
  // normal case) — it only looked right when cwd happened to equal absDir.
  const displayFile = (filePath: string): string => (isAbsolute(filePath) ? relative(absDir, filePath) : filePath);
  // A hop that only a synthesized edge realizes names its rule on the node it reaches, so a message
  // or event hop never reads as a call (change: add-message-topology-edges).
  const toChain = (p: { ids: string[]; hops: number; distance: number }) => ({
    chain: p.ids.map((id, i) => {
      const n = nodeMap.get(id);
      const via = i > 0 ? hopVia(pairIndex.get(p.ids[i - 1] + '\x00' + id)) : undefined;
      return { name: n?.name ?? id, file: n ? displayFile(n.filePath) : '', ...(via ? { via } : {}) };
    }),
    hops: p.hops,
    distance: useCallDistance ? p.distance : undefined,
  });

  if (!result.found) {
    return withFed({
      from, to, resolvedFrom, resolvedTo, path: null,
      noPath: {
        reason: `No call path from "${from}" to "${to}" within ${useCallDistance ? `call-distance ${PATH_MAX_DISTANCE}` : `depth ${SUBGRAPH_MAX_DEPTH_LIMIT}`}.`,
        reachedNodes: result.reached,
        // The old hint ASSERTED "different connected components" — a cause this search
        // cannot tell apart from a path beyond its own bound, or from an endpoint name
        // that matched several functions (change: never-claim-complete-beside-a-refusal).
        // It now names the causes it actually cannot distinguish, ambiguity first when
        // ambiguity is live, and never claims the endpoints are unconnected.
        hint: noPathHint(from, to, fromRes.nodes.length, toRes.nodes.length, useCallDistance),
        ...(fromRes.nodes.length > 1 || toRes.nodes.length > 1
          ? { ambiguousEndpoints: { from: fromRes.nodes.length, to: toRes.nodes.length } }
          : {}),
      },
      confidenceBoundary: assembleBoundary({ basis: edgeBasisForChains([], pairIndex), staleness, integrity: ctx?.integrity }),
    });
  }

  const best = result.best!;
  const chainIds = [best.ids, ...result.alternates.map(a => a.ids)];
  return withFed({
    from, to, resolvedFrom, resolvedTo,
    path: toChain(best),
    alternates: result.alternates.map(toChain),
    reason: useCallDistance
      ? `Cheapest by call-distance (cost ${best.distance}, ${best.hops} hops); ${result.alternates.length} alternate(s).`
      : `Fewest hops (${best.hops}); ${result.alternates.length} alternate(s).`,
    confidenceBoundary: assembleBoundary({ basis: edgeBasisForChains(chainIds, pairIndex), staleness, integrity: ctx?.integrity }),
  });
}
