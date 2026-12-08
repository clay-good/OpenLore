import { describe, it, expect } from 'vitest';
import {
  getFileGodFunctions,
  extractSubgraph,
  buildGraphPromptSection,
} from './subgraph-extractor.js';
import type { SerializedCallGraph } from './call-graph.js';

// Minimal call graph fixture:
//   pipeline.ts: run (fanOut=3), helper (fanOut=0)
//   utils.ts:    fmt (fanOut=1)
//
// run → runStage1, runStage2, runStage3
// fmt → escape
const fixture: SerializedCallGraph = {
  nodes: [
    {
      id: 'pipeline.ts::run',
      name: 'run',
      filePath: 'src/pipeline.ts',
      fanIn: 0,
      fanOut: 3,
      isAsync: true,
      language: 'TypeScript',
      className: undefined,
      startIndex: 0,
      endIndex: 500,
    },
    {
      id: 'pipeline.ts::helper',
      name: 'helper',
      filePath: 'src/pipeline.ts',
      fanIn: 1,
      fanOut: 0,
      isAsync: false,
      language: 'TypeScript',
      className: undefined,
      startIndex: 501,
      endIndex: 600,
    },
    {
      id: 'pipeline.ts::runStage1',
      name: 'runStage1',
      filePath: 'src/pipeline.ts',
      fanIn: 1,
      fanOut: 0,
      isAsync: true,
      language: 'TypeScript',
      className: undefined,
      startIndex: 601,
      endIndex: 700,
    },
    {
      id: 'pipeline.ts::runStage2',
      name: 'runStage2',
      filePath: 'src/pipeline.ts',
      fanIn: 1,
      fanOut: 0,
      isAsync: true,
      language: 'TypeScript',
      className: undefined,
      startIndex: 701,
      endIndex: 800,
    },
    {
      id: 'pipeline.ts::runStage3',
      name: 'runStage3',
      filePath: 'src/pipeline.ts',
      fanIn: 1,
      fanOut: 0,
      isAsync: true,
      language: 'TypeScript',
      className: undefined,
      startIndex: 801,
      endIndex: 900,
    },
    {
      id: 'utils.ts::fmt',
      name: 'fmt',
      filePath: 'src/utils.ts',
      fanIn: 0,
      fanOut: 1,
      isAsync: false,
      language: 'TypeScript',
      className: undefined,
      startIndex: 0,
      endIndex: 100,
    },
    {
      id: 'utils.ts::escape',
      name: 'escape',
      filePath: 'src/utils.ts',
      fanIn: 1,
      fanOut: 0,
      isAsync: false,
      language: 'TypeScript',
      className: undefined,
      startIndex: 101,
      endIndex: 200,
    },
  ],
  edges: [
    { callerId: 'pipeline.ts::run', calleeId: 'pipeline.ts::runStage1', calleeName: 'runStage1', confidence: 'name_only' as const },
    { callerId: 'pipeline.ts::run', calleeId: 'pipeline.ts::runStage2', calleeName: 'runStage2', confidence: 'name_only' as const },
    { callerId: 'pipeline.ts::run', calleeId: 'pipeline.ts::runStage3', calleeName: 'runStage3', confidence: 'name_only' as const },
    { callerId: 'utils.ts::fmt', calleeId: 'utils.ts::escape', calleeName: 'escape', confidence: 'name_only' as const },
  ],
  classes: [],
  inheritanceEdges: [],
  hubFunctions: [],
  entryPoints: [],
  layerViolations: [],
  stats: { totalNodes: 7, totalEdges: 4, avgFanIn: 0.5, avgFanOut: 0.5 },
};

describe('getFileGodFunctions', () => {
  it('returns functions above threshold', () => {
    const gods = getFileGodFunctions(fixture, 'src/pipeline.ts', 3);
    expect(gods.map((n) => n.name)).toContain('run');
  });

  it('excludes functions below threshold', () => {
    const gods = getFileGodFunctions(fixture, 'src/pipeline.ts', 3);
    expect(gods.map((n) => n.name)).not.toContain('helper');
  });

  it('matches by path suffix', () => {
    const gods = getFileGodFunctions(fixture, 'pipeline.ts', 3);
    expect(gods).toHaveLength(1);
  });

  it('returns empty when no god functions', () => {
    expect(getFileGodFunctions(fixture, 'src/utils.ts', 3)).toHaveLength(0);
  });
});

describe('extractSubgraph', () => {
  it('roots on the given function', () => {
    const root = fixture.nodes.find((n) => n.name === 'run')!;
    const sub = extractSubgraph(fixture, root);
    expect(sub.root.name).toBe('run');
  });

  it('includes direct callees', () => {
    const root = fixture.nodes.find((n) => n.name === 'run')!;
    const sub = extractSubgraph(fixture, root);
    const names = sub.nodes.map((n) => n.name);
    expect(names).toContain('runStage1');
    expect(names).toContain('runStage2');
    expect(names).toContain('runStage3');
  });

  it('produces edges for each callee', () => {
    const root = fixture.nodes.find((n) => n.name === 'run')!;
    const sub = extractSubgraph(fixture, root);
    const fromRoot = sub.edges.filter(([from]) => from === 'run');
    expect(fromRoot).toHaveLength(3);
  });
});

describe('buildGraphPromptSection', () => {
  it('returns null when no call graph', () => {
    expect(buildGraphPromptSection(undefined, undefined, 'anything.ts')).toBeNull();
  });

  it('returns null when file has no god functions', () => {
    // utils.ts: fmt has fanOut=1, below default threshold of 8
    expect(buildGraphPromptSection(fixture, undefined, 'src/utils.ts')).toBeNull();
  });

  it('returns a prompt section for god-function files', () => {
    // pipeline.ts: run has fanOut=3, use threshold=3
    // We need to patch threshold — call getFileGodFunctions directly
    const gods = getFileGodFunctions(fixture, 'src/pipeline.ts', 3);
    expect(gods.length).toBeGreaterThan(0);
    // buildGraphPromptSection uses default threshold 8; so override via low-fanout fixture
    const lowFixture: SerializedCallGraph = {
      ...fixture,
      nodes: fixture.nodes.map((n) => (n.name === 'run' ? { ...n, fanOut: 10 } : n)),
    };
    const section = buildGraphPromptSection(lowFixture, undefined, 'src/pipeline.ts');
    expect(section).not.toBeNull();
    expect(section).toContain('[Graph-based analysis');
    expect(section).toContain('run');
  });

  it('includes signatures when provided', () => {
    const lowFixture: SerializedCallGraph = {
      ...fixture,
      nodes: fixture.nodes.map((n) => (n.name === 'run' ? { ...n, fanOut: 10 } : n)),
    };
    const sigs = [
      {
        path: 'src/pipeline.ts',
        language: 'TypeScript',
        entries: [
          {
            kind: 'function' as const,
            name: 'run',
            signature: 'async function run(): Promise<void>',
            docstring: 'Main entry',
          },
        ],
      },
    ];
    const section = buildGraphPromptSection(lowFixture, sigs, 'src/pipeline.ts');
    expect(section).toContain('async function run()');
    expect(section).toContain('Main entry');
  });
});

describe('extracting a subgraph for every god function in a repository-sized graph', () => {
  /**
   * One index per graph, not one per extraction. The handler behind `get_god_functions` calls
   * `extractSubgraph` once per candidate, and a repository-sized graph has hundreds of them. While
   * each call rebuilt the id→node map and scanned every edge per visited node, the whole answer
   * cost over 60 s on a 1,351-file repository and the MCP request timed out.
   */
  function syntheticGraph(roots: number, calleesPerRoot: number): SerializedCallGraph {
    const nodes: SerializedCallGraph['nodes'] = [];
    const edges: SerializedCallGraph['edges'] = [];
    for (let r = 0; r < roots; r++) {
      nodes.push({
        id: `src/m${r}.ts::root${r}`, name: `root${r}`, filePath: `src/m${r}.ts`,
        fanIn: 0, fanOut: calleesPerRoot, isAsync: false, language: 'TypeScript',
        className: undefined, startIndex: 0, endIndex: 10,
      });
      for (let c = 0; c < calleesPerRoot; c++) {
        nodes.push({
          id: `src/m${r}.ts::leaf${r}_${c}`, name: `leaf${r}_${c}`, filePath: `src/m${r}.ts`,
          fanIn: 1, fanOut: 0, isAsync: false, language: 'TypeScript',
          className: undefined, startIndex: 11 + c, endIndex: 12 + c,
        });
        edges.push({
          callerId: `src/m${r}.ts::root${r}`, calleeId: `src/m${r}.ts::leaf${r}_${c}`,
          calleeName: `leaf${r}_${c}`, confidence: 'name_only' as const,
        });
      }
    }
    return {
      nodes, edges, classes: [], inheritanceEdges: [], hubFunctions: [], entryPoints: [],
      layerViolations: [],
      stats: { totalNodes: nodes.length, totalEdges: edges.length, avgFanIn: 1, avgFanOut: 1 },
    };
  }

  it('answers for every root well under the MCP request timeout, with the same neighbourhoods', () => {
    const graph = syntheticGraph(2_000, 20);
    const roots = graph.nodes.filter(n => n.name.startsWith('root'));
    expect(roots.length).toBe(2_000);

    const started = Date.now();
    const sizes = roots.map(r => extractSubgraph(graph, r).nodes.length);
    const elapsed = Date.now() - started;

    // Every root still reports its own 20 callees and nobody else's.
    expect(new Set(sizes)).toEqual(new Set([20]));
    for (const r of roots.slice(0, 3)) {
      const sub = extractSubgraph(graph, r);
      expect(sub.nodes.every(n => n.name.startsWith(`leaf${r.name.slice(4)}_`))).toBe(true);
    }
    // Per-extraction indexing made this scan 40,000 edges 60,000 times (tens of seconds).
    expect(elapsed).toBeLessThan(5_000);
  });

  it('indexes each graph object separately, and keeps edge order, duplicates and self-edges', () => {
    // The index is keyed on the graph OBJECT. A second graph must not be answered from the
    // first one's index, and the grouped edges must be exactly what a full scan would return —
    // including a self-edge and a duplicate, which a Set-based grouping would have dropped.
    const one = syntheticGraph(2, 2);
    const two = syntheticGraph(2, 3);
    expect(extractSubgraph(one, one.nodes[0]).nodes.length).toBe(2);
    expect(extractSubgraph(two, two.nodes[0]).nodes.length).toBe(3);
    expect(extractSubgraph(one, one.nodes[0]).nodes.length).toBe(2);

    const odd = syntheticGraph(1, 1);
    const root = odd.nodes[0];
    const leaf = odd.nodes[1];
    odd.edges.push({ callerId: root.id, calleeId: root.id, calleeName: root.name, confidence: 'name_only' as const });
    odd.edges.push({ callerId: root.id, calleeId: leaf.id, calleeName: leaf.name, confidence: 'name_only' as const });
    const sub = extractSubgraph(odd, root);
    const naive = odd.edges.filter(e => e.callerId === root.id && e.calleeId).map(e => e.calleeName);
    expect(sub.edges.map(([, to]) => to)).toEqual(naive);
  });
});
