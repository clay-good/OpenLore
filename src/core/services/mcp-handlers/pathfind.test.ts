/**
 * Tests for find_path: endpoint resolution, cost-based pathfinding, the handler,
 * and the tool-surface placement.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('./utils.js', () => ({
  notReadyResult: (error: string, reason: string) => ({ error, notReady: true, reason, remedy: 'openlore analyze' }),
  validateDirectory: vi.fn(async (dir: string) => dir),
  readCachedContext: vi.fn(async () => null),
}));

// Federation is inactive unless a test turns it on (cross-repo find_path below).
vi.mock('../../federation/resolver.js', () => ({
  resolveFederationScope: vi.fn(() => ({ active: false, repos: [], unknownNames: [] })),
  locateSymbolProducers: vi.fn(async () => ({ producers: [], coverage: { applied: true, reposConsulted: [], reposSkipped: [], caveats: [] } })),
}));

import { resolveEndpoint, findCheapestPath, handleFindPath } from './pathfind.js';
import { resolveFederationScope, locateSymbolProducers } from '../../federation/resolver.js';
import { buildTraversalIndex } from '../../analyzer/condensation.js';
import { readCachedContext } from './utils.js';
import { TOOL_PRESETS } from '../../../cli/commands/mcp.js';
import { TOOL_OUTPUT_CLASS, assertConclusionShape } from './tool-contract.js';
import type { FunctionNode, CallEdge, SerializedCallGraph } from '../../analyzer/call-graph.js';

const mockCtx = vi.mocked(readCachedContext);

function node(over: Partial<FunctionNode> & { id: string }): FunctionNode {
  return {
    name: over.id.split('::')[1] ?? over.id, filePath: over.id.split('::')[0] ?? 'x.ts',
    isAsync: false, language: 'typescript', startIndex: 0, endIndex: 1, fanIn: 0, fanOut: 0, ...over,
  };
}
function edgeC(callerId: string, calleeId: string, confidence: CallEdge['confidence']): CallEdge {
  return { callerId, calleeId, calleeName: calleeId.split('::')[1] ?? calleeId, confidence, kind: 'calls' };
}
function graph(nodes: FunctionNode[], edges: CallEdge[], over: Partial<SerializedCallGraph> = {}): SerializedCallGraph {
  return {
    nodes, edges, classes: [], inheritanceEdges: [], hubFunctions: [], entryPoints: [],
    layerViolations: [], stats: { totalNodes: nodes.length, totalEdges: edges.length, avgFanIn: 0, avgFanOut: 0 }, ...over,
  };
}

describe('resolveEndpoint', () => {
  const entry = node({ id: 'a.ts::main', fanIn: 0, fanOut: 1 });
  const hub = node({ id: 'a.ts::hubFn', fanIn: 9, fanOut: 1 });
  const sink = node({ id: 'b.ts::writeDb', fanIn: 3, fanOut: 0 });   // called leaf
  const orphan = node({ id: 'b.ts::orphanLeaf', fanIn: 0, fanOut: 0 }); // uncalled leaf
  const cg = graph([entry, hub, sink, orphan], [edgeC(hub.id, sink.id, 'import')], { entryPoints: [entry], hubFunctions: [hub] });
  const traversal = buildTraversalIndex(cg);

  it('resolves role:entrypoint / role:hub from existing classifiers', () => {
    expect(resolveEndpoint('role:entrypoint', cg, traversal).nodes.map(n => n.name)).toEqual(['main']);
    expect(resolveEndpoint('role:hub', cg, traversal).nodes.map(n => n.name)).toEqual(['hubFn']);
  });

  it('resolves role:sink as a called leaf (fan-in >= 1, no outgoing) and excludes uncalled leaves', () => {
    const names = resolveEndpoint('role:sink', cg, traversal).nodes.map(n => n.name);
    expect(names).toContain('writeDb');     // called leaf
    expect(names).not.toContain('orphanLeaf'); // uncalled leaf — not a sink
    expect(names).not.toContain('main');    // has an outgoing edge → not a leaf
  });

  it('resolves file: and fuzzy name selectors', () => {
    expect(resolveEndpoint('file:b.ts', cg, traversal).nodes.map(n => n.name).sort()).toEqual(['orphanLeaf', 'writeDb']);
    expect(resolveEndpoint('hub', cg, traversal).nodes.map(n => n.name)).toEqual(['hubFn']);
    expect(resolveEndpoint('landmark:a.ts::hubFn', cg, traversal).nodes.map(n => n.name)).toEqual(['hubFn']);
  });

  it('returns an error kind for an unknown role', () => {
    expect(resolveEndpoint('role:bogus', cg, traversal).kind).toBe('error');
  });
});

describe('findCheapestPath', () => {
  // A ->(name_only,3) Z   [1 hop, distance 3]
  // A ->(import,1) M ->(import,1) Z  [2 hops, distance 2]  <- cheaper by call-distance
  const A = node({ id: 'a.ts::A' }), M = node({ id: 'm.ts::M' }), Z = node({ id: 'z.ts::Z' });
  const cg = graph([A, M, Z], [
    edgeC(A.id, Z.id, 'name_only'),
    edgeC(A.id, M.id, 'import'),
    edgeC(M.id, Z.id, 'import'),
  ]);

  it('selects the strong longer path under call-distance', () => {
    const r = findCheapestPath(cg, [A.id], [Z.id], { useCallDistance: true });
    expect(r.found).toBe(true);
    expect(r.best!.ids).toEqual([A.id, M.id, Z.id]);
    expect(r.best!.distance).toBe(2);
    expect(r.best!.hops).toBe(2);
  });

  it('selects the fewest-hops path when call-distance is disabled', () => {
    const r = findCheapestPath(cg, [A.id], [Z.id], { useCallDistance: false });
    expect(r.best!.ids).toEqual([A.id, Z.id]);
    expect(r.best!.hops).toBe(1);
  });

  it('reports not-found when no path connects the seeds', () => {
    const isolated = graph([A, Z], []); // no edges
    const r = findCheapestPath(isolated, [A.id], [Z.id], { useCallDistance: true });
    expect(r.found).toBe(false);
    expect(r.reached).toBeGreaterThanOrEqual(1);
  });
});

describe('handleFindPath across federated repos', () => {
  // shop: handleCancelRequest → cancelOrder → refund (external). billing: refund → audit.
  const handle = node({ id: 'src/checkout.ts::handleCancelRequest', fanOut: 1 });
  const cancel = node({ id: 'src/checkout.ts::cancelOrder', fanIn: 1, fanOut: 1 });
  const isolated = node({ id: 'src/other.ts::isolated' });
  const refundExt = node({ id: 'external::refund', isExternal: true });
  const homeEdges = [edgeC(handle.id, cancel.id, 'same_file'), edgeC(cancel.id, refundExt.id, 'external')];
  const homeGraph = (edges: CallEdge[]) => graph([handle, cancel, isolated, refundExt], edges);
  const refund = node({ id: 'src/service.ts::refund' });
  const audit = node({ id: 'src/service.ts::audit' });
  const producerGraph = graph([refund, audit], [edgeC(refund.id, audit.id, 'same_file')]);
  const producer = (name: string, repo = 'billing') => ({
    repo, repoPath: `/${repo}`, node: { id: `src/service.ts::${name}`, name, file: 'src/service.ts' }, exported: name === 'refund',
  });
  /** Each directory gets its own index: the home repo, or a producer repo. */
  const serve = (home: SerializedCallGraph) => mockCtx.mockImplementation(async (dir: string) => (dir === '/shop'
    ? {
      callGraph: home,
      edgeStore: {
        getExternalConsumers: (name: string) => home.edges.filter(e => e.confidence === 'external' && e.calleeName === name).map(e => ({ callerId: e.callerId })),
        getNode: (id: string) => home.nodes.find(n => n.id === id),
      },
    }
    : { callGraph: producerGraph }) as never);
  const produce = (...producers: ReturnType<typeof producer>[]) => vi.mocked(locateSymbolProducers).mockResolvedValue({
    producers, coverage: { applied: true, reposConsulted: [], reposSkipped: [], caveats: [] },
  } as never);
  type Step = { name: string; file?: string; repo?: string; via?: string };
  type CrossRepoAnswer = { path: { chain: Step[]; hops: number; entryAlsoDefinedIn?: string[] } | null; crossRepo: boolean; note: string };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(resolveFederationScope).mockReturnValue({ active: true, repos: [], unknownNames: [] } as never);
  });

  it('returns the home leg to the bridge caller, then one cross-repo hop to the producer', async () => {
    serve(homeGraph(homeEdges));
    produce(producer('refund'));
    const r = await handleFindPath('/shop', 'handleCancelRequest', 'refund', { federation: true }) as CrossRepoAnswer;
    expect(r.crossRepo).toBe(true);
    expect(r.path?.chain).toEqual([
      { name: 'handleCancelRequest', file: 'src/checkout.ts' },
      { name: 'cancelOrder', file: 'src/checkout.ts' },
      { name: 'refund', repo: 'billing', file: 'src/service.ts', via: 'cross-repo' },
    ]);
    expect(r.path?.hops).toBe(2);
  });

  it('is a one-hop path when from is the bridge caller itself', async () => {
    serve(homeGraph(homeEdges));
    produce(producer('refund'));
    const r = await handleFindPath('/shop', 'cancelOrder', 'refund', { federation: true }) as CrossRepoAnswer;
    expect(r.path?.chain.map(s => s.name)).toEqual(['cancelOrder', 'refund']);
    expect(r.path?.hops).toBe(1);
  });

  it('continues in the producer repo to a target the home repo does not call itself', async () => {
    serve(homeGraph(homeEdges));
    produce(producer('audit'));
    const r = await handleFindPath('/shop', 'handleCancelRequest', 'audit', { federation: true }) as CrossRepoAnswer;
    expect(r.path?.chain).toEqual([
      { name: 'handleCancelRequest', file: 'src/checkout.ts' },
      { name: 'cancelOrder', file: 'src/checkout.ts' },
      { name: 'refund', repo: 'billing', file: 'src/service.ts', via: 'cross-repo' },
      { name: 'audit', repo: 'billing', file: 'src/service.ts' },
    ]);
    expect(r.path?.hops).toBe(3);
    expect(r.note).toMatch(/crosses to billing at "refund", then runs in billing to "audit"/);
  });

  it('picks one repo and says the entry is ambiguous when several repos lead to the target', async () => {
    serve(homeGraph(homeEdges));
    produce(producer('refund'), producer('refund', 'payments'));
    const r = await handleFindPath('/shop', 'cancelOrder', 'refund', { federation: true }) as CrossRepoAnswer;
    expect(r.path?.chain.at(-1)).toEqual({ name: 'refund', repo: 'billing', file: 'src/service.ts', via: 'cross-repo' });
    expect(r.path?.entryAlsoDefinedIn).toEqual(['payments']);
    expect(r.note).toMatch(/also defined in payments/);
  });

  it('gives no path when from does not reach a bridge caller', async () => {
    serve(homeGraph(homeEdges));
    produce(producer('refund'));
    const r = await handleFindPath('/shop', 'isolated', 'refund', { federation: true }) as CrossRepoAnswer;
    expect(r.path).toBeNull();
    expect(r.note).toMatch(/no home path from "isolated" reaches those callers/);
  });

  it('gives no path when the home repo calls nothing of the producer', async () => {
    serve(homeGraph([homeEdges[0]]));
    produce(producer('refund'));
    const r = await handleFindPath('/shop', 'handleCancelRequest', 'refund', { federation: true }) as CrossRepoAnswer;
    expect(r.path).toBeNull();
    expect(r.note).toMatch(/reaches no home call to a function of billing that leads to it/);
  });
});

describe('handleFindPath', () => {
  beforeEach(() => vi.clearAllMocks());
  const entry = node({ id: 'a.ts::main', fanIn: 0, fanOut: 1 });
  const writer = node({ id: 'db/writer.ts::writeRow', fanIn: 1, fanOut: 0 });
  const cg = graph([entry, writer], [edgeC(entry.id, writer.id, 'import')], { entryPoints: [entry] });

  it('routes from a role endpoint to a file endpoint and shows resolved endpoints', async () => {
    mockCtx.mockResolvedValue({ callGraph: cg } as never);
    const r = await handleFindPath('/p', 'role:entrypoint', 'file:db/writer.ts') as {
      resolvedFrom: { kind: string }; resolvedTo: { kind: string };
      path: { chain: Array<{ name: string }>; hops: number }; reason: string;
    };
    expect(r.resolvedFrom.kind).toBe('role:entrypoint');
    expect(r.resolvedTo.kind).toBe('file');
    expect(r.path.chain.map(s => s.name)).toEqual(['main', 'writeRow']);
    expect(r.path.hops).toBe(1);
    assertConclusionShape('find_path', r); // conclusion-shaped: chain + bounded alternates, no edge dump
  });

  // Regression: call-graph node paths are already repo-relative. The chain must show
  // them verbatim, NOT run them through relative(absDir, …) — which mis-resolved a
  // repo-relative path against process.cwd() and emitted "../../…/cwd/db/writer.ts"
  // garbage whenever the server's cwd differed from the analyzed directory.
  it('shows repo-relative chain file paths even when the analyzed dir is not cwd', async () => {
    mockCtx.mockResolvedValue({ callGraph: cg } as never);
    const r = await handleFindPath('/some/other/abs/project', 'role:entrypoint', 'file:db/writer.ts') as {
      path: { chain: Array<{ name: string; file: string }> };
    };
    expect(r.path.chain.map(s => s.file)).toEqual(['a.ts', 'db/writer.ts']);
    for (const step of r.path.chain) expect(step.file).not.toMatch(/\.\.\//); // never an escaping relative path
  });

  it('returns a structured no-path answer (not an empty array)', async () => {
    mockCtx.mockResolvedValue({ callGraph: graph([entry, writer], [], { entryPoints: [entry] }) } as never); // disconnected
    const r = await handleFindPath('/p', 'role:entrypoint', 'file:db/writer.ts') as {
      path: null; noPath: { reason: string; reachedNodes: number };
    };
    expect(r.path).toBeNull();
    expect(r.noPath.reason).toMatch(/No call path/);
    expect(typeof r.noPath.reachedNodes).toBe('number');
  });

  it('errors clearly on an unresolvable selector', async () => {
    mockCtx.mockResolvedValue({ callGraph: cg } as never);
    expect((await handleFindPath('/p', 'role:nope', 'main') as { error: string }).error).toMatch(/Unknown "from" selector/);
  });

  it('returns a clear note when from and to are the same endpoint (no traversal needed)', async () => {
    mockCtx.mockResolvedValue({ callGraph: cg } as never);
    const r = await handleFindPath('/p', 'main', 'main') as { path: null; note: string; confidenceBoundary: { complete: boolean } };
    expect(r.path).toBeNull();
    expect(r.note).toMatch(/same function/);
    expect(r.confidenceBoundary.complete).toBe(true); // same-endpoint return attaches a boundary too
  });

  // confidenceBoundary wiring (spec: add-confidence-boundary-disclosure). The fixture
  // dir has no fingerprint artifact, so staleness is silent and `complete` tracks the
  // edge basis alone.
  it('attaches a complete confidenceBoundary for an all-direct path', async () => {
    mockCtx.mockResolvedValue({ callGraph: cg } as never);
    const r = await handleFindPath('/p', 'role:entrypoint', 'file:db/writer.ts') as { confidenceBoundary: { complete: boolean; basis: { directEdges: number; synthesizedEdges: number } } };
    expect(r.confidenceBoundary.complete).toBe(true);
    expect(r.confidenceBoundary.basis.directEdges).toBeGreaterThanOrEqual(1);
    expect(r.confidenceBoundary.basis.synthesizedEdges).toBe(0);
  });

  it('reports incomplete and discloses the rule when the path crosses a synthesized edge', async () => {
    const synthCg = graph([entry, writer], [edgeC(entry.id, writer.id, 'synthesized')], { entryPoints: [entry] });
    synthCg.edges[0].synthesizedBy = 'callback-registration';
    mockCtx.mockResolvedValue({ callGraph: synthCg } as never);
    const r = await handleFindPath('/p', 'role:entrypoint', 'file:db/writer.ts') as { path: unknown; confidenceBoundary: { complete: boolean; knownUnknowable: Array<{ rule?: string }> } };
    expect(r.path).not.toBeNull();
    expect(r.confidenceBoundary.complete).toBe(false);
    expect(r.confidenceBoundary.knownUnknowable.some(c => c.rule === 'callback-registration')).toBe(true);
  });

  it('labels the hop a synthesized edge realizes, and only that hop (change: add-message-topology-edges)', async () => {
    const mid = node({ id: 'srv/handler.ts::handleRestart' });
    const synthCg = graph([entry, mid, writer], [
      { ...edgeC(entry.id, mid.id, 'synthesized'), synthesizedBy: 'message-topology' },
      edgeC(mid.id, writer.id, 'import'),
    ], { entryPoints: [entry] });
    mockCtx.mockResolvedValue({ callGraph: synthCg } as never);
    const r = await handleFindPath('/p', 'role:entrypoint', 'file:db/writer.ts') as { path: { chain: Array<{ name: string; via?: string }> } };
    expect(r.path.chain.map(h => h.via)).toEqual([undefined, 'message-topology', undefined]);
  });

  it('never echoes a rule name that is not rule-shaped', async () => {
    const mid = node({ id: 'srv/handler.ts::handleRestart' });
    const synthCg = graph([entry, mid, writer], [
      { ...edgeC(entry.id, mid.id, 'synthesized'), synthesizedBy: '\u001b[31mforged\nline' },
      edgeC(mid.id, writer.id, 'import'),
    ], { entryPoints: [entry] });
    mockCtx.mockResolvedValue({ callGraph: synthCg } as never);
    const r = await handleFindPath('/p', 'role:entrypoint', 'file:db/writer.ts') as { path: { chain: Array<{ via?: string }> } };
    expect(r.path.chain[1].via).toBe('synthesized');
  });

  it('hopVia names a synthesized hop and never a direct one (change: label-synthesized-hops)', async () => {
    const { hopVia } = await import('./confidence-boundary.js');
    expect(hopVia(undefined)).toBeUndefined();
    expect(hopVia({ confidence: 'import' })).toBeUndefined();
    expect(hopVia({ confidence: 'synthesized', synthesizedBy: 'event-channel' })).toBe('event-channel');
    expect(hopVia({ confidence: 'synthesized' })).toBe('synthesized');
    expect(hopVia({ confidence: 'synthesized', synthesizedBy: 'Bad Rule' })).toBe('synthesized');
  });

  it('attaches a confidenceBoundary on the no-path answer', async () => {
    mockCtx.mockResolvedValue({ callGraph: graph([entry, writer], [], { entryPoints: [entry] }) } as never);
    const r = await handleFindPath('/p', 'role:entrypoint', 'file:db/writer.ts') as { path: null; confidenceBoundary: { complete: boolean } };
    expect(r.path).toBeNull();
    expect(typeof r.confidenceBoundary.complete).toBe('boolean');
  });
});

describe('find_path tool surface', () => {
  it('is classified conclusion and lives in the navigation preset, not minimal', () => {
    expect(TOOL_OUTPUT_CLASS.find_path).toBe('conclusion');
    expect(TOOL_PRESETS.navigation.has('find_path')).toBe(true);
    expect(TOOL_PRESETS.minimal.has('find_path')).toBe(false);
  });
});
