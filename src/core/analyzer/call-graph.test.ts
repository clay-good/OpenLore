/**
 * Tests for CallGraphBuilder — all supported languages.
 *
 * Each language section verifies:
 *  - Function/method nodes are extracted
 *  - Call edges are resolved correctly
 *  - fanIn / fanOut are computed correctly
 *  - Hub functions and entry points are derived correctly
 */

import { describe, it, expect } from 'vitest';
import { CallGraphBuilder, callDistance, CALL_DISTANCE_COSTS, layerOf, classifyLayerEdge, serializeCallGraph } from './call-graph.js';
import { EDGE_CONFIDENCE_VALUES } from './call-graph-types.js';
import type { CallEdge, EdgeConfidence } from './call-graph.js';
import * as barrel from './call-graph.js';
import * as cgTypes from './call-graph-types.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function nodeNames(result: Awaited<ReturnType<CallGraphBuilder['build']>>) {
  return Array.from(result.nodes.values()).map(n => n.name).sort();
}

function edgePairs(result: Awaited<ReturnType<CallGraphBuilder['build']>>) {
  return result.edges.map(e => {
    const callerName = result.nodes.get(e.callerId)?.name ?? e.callerId;
    const calleeName = result.nodes.get(e.calleeId)?.name ?? e.calleeId;
    return `${callerName}→${calleeName}`;
  }).sort();
}

function fanIn(result: Awaited<ReturnType<CallGraphBuilder['build']>>, name: string) {
  return Array.from(result.nodes.values()).find(n => n.name === name)?.fanIn;
}

function fanOut(result: Awaited<ReturnType<CallGraphBuilder['build']>>, name: string) {
  return Array.from(result.nodes.values()).find(n => n.name === name)?.fanOut;
}

// ---------------------------------------------------------------------------
// Stable barrel (change: modularize-call-graph-builder; analyzer:
// StableCallGraphBarrel). The type/edge model now lives in ./call-graph-types.ts
// and is re-exported from ./call-graph.ts. These guards lock the invariant for
// the remaining slices: every moved name stays importable from the barrel and is
// the SAME binding as the source module (a re-export, not a divergent copy).
// ---------------------------------------------------------------------------
describe('stable call-graph barrel', () => {
  it('re-exports the moved value symbols from call-graph.ts (same binding as the source module)', () => {
    expect(barrel.callDistance).toBe(cgTypes.callDistance);
    expect(barrel.layerOf).toBe(cgTypes.layerOf);
    expect(barrel.classifyLayerEdge).toBe(cgTypes.classifyLayerEdge);
    expect(barrel.CALL_DISTANCE_COSTS).toBe(cgTypes.CALL_DISTANCE_COSTS);
  });

  it('callDistance agrees with CALL_DISTANCE_COSTS for every confidence (incl. external = Infinity)', () => {
    for (const confidence of Object.keys(CALL_DISTANCE_COSTS) as EdgeConfidence[]) {
      const edge = { callerId: 'a', calleeId: 'b', calleeName: 'b', confidence };
      expect(callDistance(edge)).toBe(CALL_DISTANCE_COSTS[confidence]);
    }
    expect(callDistance({ callerId: 'a', calleeId: 'b', calleeName: 'b', confidence: 'external' })).toBe(Infinity);
  });

  it('layerOf / classifyLayerEdge resolve layers by path-prefix and flag wrong-direction edges', () => {
    const layers = { api: ['src/api'], db: ['src/db'] };
    expect(layerOf('src/api/main.ts', layers)).toBe('api');
    expect(layerOf('src/db/store.ts', layers)).toBe('db');
    expect(layerOf('src/other/x.ts', layers)).toBeUndefined();
    // db (lower) → api (upper) is a violation; api → db is legal.
    expect(classifyLayerEdge('src/db/store.ts', 'src/api/main.ts', layers)).toEqual({ fromLayer: 'db', toLayer: 'api' });
    expect(classifyLayerEdge('src/api/main.ts', 'src/db/store.ts', layers)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// TypeScript
// ---------------------------------------------------------------------------

describe('CallGraphBuilder — TypeScript', () => {
  it('extracts top-level functions and resolves calls', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([{
      path: 'src/main.ts',
      language: 'TypeScript',
      content: `
        function main() { greet(); emit(); }
        function greet() { emit(); }
        function emit() {}
      `,
    }]);

    expect(nodeNames(result)).toEqual(['emit', 'greet', 'main']);
    expect(edgePairs(result)).toEqual(['greet→emit', 'main→emit', 'main→greet'].sort());
    expect(fanIn(result, 'emit')).toBe(2);
    expect(fanOut(result, 'main')).toBe(2);
  });

  // this./super. method resolution (change: add-this-super-method-resolution).
  // A `this.method()` call historically produced NO edge at all — the call query
  // only captured an `(identifier)` receiver, so `this`/`super` receivers were
  // dropped, leaving every edge-traversing tool blind to intra-object dispatch.
  it('resolves this.method() to a sibling method of the same class (self_cls)', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([{
      path: 'src/k.ts',
      language: 'TypeScript',
      content: `
        class K {
          caller() { this.callee(); }
          callee() { return 1; }
        }
      `,
    }]);
    expect(edgePairs(result)).toContain('caller→callee');
    const e = result.edges.find(x => x.calleeName === 'callee' && result.nodes.get(x.callerId)?.name === 'caller');
    expect(e?.confidence).toBe('self_cls');
    expect(fanIn(result, 'callee')).toBe(1);
  });

  it('resolves this.method() to an inherited method on a parent class', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([{
      path: 'src/h.ts',
      language: 'TypeScript',
      content: `
        class Base { shared() { return 1; } }
        class Child extends Base {
          run() { this.shared(); }
        }
      `,
    }]);
    expect(edgePairs(result)).toContain('run→shared');
  });

  it('resolves inherited methods in TSX files', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([{
      path: 'src/view.tsx',
      language: 'TypeScript',
      content: `
        class Base { inherited() { return <span />; } }
        class Child extends Base {
          run() { this.inherited(); return <main />; }
        }
      `,
    }]);

    expect(edgePairs(result)).toContain('run→inherited');
  });

  it('resolves super.method() to the PARENT class method, not the overriding child', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([{
      path: 'src/s.ts',
      language: 'TypeScript',
      content: `
        class Base { greet() { return 'base'; } }
        class Child extends Base {
          greet() { super.greet(); return 'child'; }
        }
      `,
    }]);
    // super.greet() must target Base.greet, NOT Child.greet (no self-loop).
    const superEdge = result.edges.find(
      e => e.calleeName === 'greet' && result.nodes.get(e.callerId)?.id === 'src/s.ts::Child.greet',
    );
    expect(superEdge).toBeDefined();
    expect(superEdge!.calleeId).toBe('src/s.ts::Base.greet');
    expect(superEdge!.confidence).toBe('self_cls');
  });

  it('does not resolve this.method() to an unrelated class with the same method name', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([{
      path: 'src/two.ts',
      language: 'TypeScript',
      content: `
        class A { run() { this.work(); } work() {} }
        class B { work() {} }
      `,
    }]);
    // A.run's this.work() must bind to A.work, never B.work.
    const e = result.edges.find(x => x.calleeName === 'work' && result.nodes.get(x.callerId)?.id === 'src/two.ts::A.run');
    expect(e?.calleeId).toBe('src/two.ts::A.work');
  });

  it('binds this.method() to the caller’s OWN file when a same-named class exists in another file', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([
      { path: 'src/a.ts', language: 'TypeScript', content: `class Dup { method() { return 'a'; } }` },
      { path: 'src/b.ts', language: 'TypeScript', content: `class Dup { caller() { this.method(); } method() { return 'b'; } }` },
    ]);
    // b.ts::Dup.caller's this.method() must bind to b.ts::Dup.method, never a.ts::Dup.method.
    const e = result.edges.find(
      x => x.calleeName === 'method' && result.nodes.get(x.callerId)?.id === 'src/b.ts::Dup.caller' && x.confidence === 'self_cls',
    );
    expect(e?.calleeId).toBe('src/b.ts::Dup.method');
  });

  it('resolves super.method() to the IMPORTED parent, not a same-named decoy in another file', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([
      { path: 'src/decoy.ts', language: 'TypeScript', content: `export class Base { inherited() { return 'decoy'; } }` },
      { path: 'src/real.ts', language: 'TypeScript', content: `export class Base { inherited() { return 'real'; } }` },
      {
        path: 'src/child.ts',
        language: 'TypeScript',
        content: `import { Base } from './real';\nclass Child extends Base { run() { super.inherited(); } }`,
      },
    ]);
    const e = result.edges.find(
      x => x.calleeName === 'inherited' && result.nodes.get(x.callerId)?.id === 'src/child.ts::Child.run' && x.confidence === 'self_cls',
    );
    // Must bind the imported ./real Base, not the decoy.
    expect(e?.calleeId).toBe('src/real.ts::Base.inherited');
  });

  it('resolves this.method() whose name collides with the call-noise ignore list (e.g. parse/map)', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([{
      path: 'src/p.ts',
      language: 'TypeScript',
      content: `
        class Svc {
          handle() { this.parse(); this.map(); }
          parse() {}
          map() {}
        }
      `,
    }]);
    // 'parse' and 'map' are in the noise ignore-list, but as this.* calls they are
    // real intra-object methods and must resolve.
    expect(edgePairs(result)).toContain('handle→parse');
    expect(edgePairs(result)).toContain('handle→map');
  });

  it('drops an unresolved this.method() rather than minting an external::this.x leaf', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([{
      path: 'src/u.ts',
      language: 'TypeScript',
      content: `class K { run() { this.notAMethodHere(); } }`,
    }]);
    // No edge, and no synthetic external node for the this-receiver call.
    expect(result.edges.some(e => e.calleeName === 'notAMethodHere')).toBe(false);
    expect(Array.from(result.nodes.values()).some(n => n.isExternal && n.name.includes('this.'))).toBe(false);
  });

  it('captures the class name for a class EXPRESSION so this.method() resolves', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([{
      path: 'src/ce.ts',
      language: 'TypeScript',
      content: `
        const K = class { caller() { this.callee(); } callee() {} };
        const N = class Named { run() { this.work(); } work() {} };
      `,
    }]);
    // Anonymous class expr takes the binding name (K); a named class expr keeps its own name.
    expect(edgePairs(result)).toContain('caller→callee');
    expect(edgePairs(result)).toContain('run→work');
    const e = result.edges.find(x => x.calleeName === 'callee' && x.confidence === 'self_cls');
    expect(e?.calleeId).toBe('src/ce.ts::K.callee');
    const e2 = result.edges.find(x => x.calleeName === 'work' && x.confidence === 'self_cls');
    expect(e2?.calleeId).toBe('src/ce.ts::Named.work');
  });

  it('does NOT create a self_cls edge from a this.call inside a nested object literal / function', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([{
      path: 'src/nest.ts',
      language: 'TypeScript',
      content: `
        class A {
          realMethod() { return 1; }
          viaObject() {
            const obj = { inner() { this.realMethod(); } };  // runtime this = obj, NOT A
            return obj;
          }
          viaFunction() {
            function helper() { this.realMethod(); }          // nested fn, this != A
            return helper;
          }
        }
      `,
    }]);
    // The nested object-method and nested function are not A's methods — their this.realMethod()
    // must NOT resolve to A.realMethod (no false self_cls edge).
    const falseEdges = result.edges.filter(e => e.calleeName === 'realMethod' && e.confidence === 'self_cls');
    expect(falseEdges).toEqual([]);
  });

  it('extracts class methods', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([{
      path: 'src/service.ts',
      language: 'TypeScript',
      content: `
        class UserService {
          async getUser() { return this.fetch(); }
          private fetch() {}
        }
      `,
    }]);

    expect(nodeNames(result)).toEqual(['fetch', 'getUser']);
    expect(result.nodes.get('src/service.ts::UserService.getUser')?.isAsync).toBe(true);
    expect(result.nodes.get('src/service.ts::UserService.fetch')?.className).toBe('UserService');
  });

  it('resolves cross-file calls, preferring same-file candidates', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([
      {
        path: 'a.ts',
        language: 'TypeScript',
        content: `function helper() {} function main() { helper(); }`,
      },
      {
        path: 'b.ts',
        language: 'TypeScript',
        content: `function helper() {}`,
      },
    ]);

    // main should resolve to a.ts::helper (same file preference)
    const mainEdge = result.edges.find(e => result.nodes.get(e.callerId)?.name === 'main');
    expect(result.nodes.get(mainEdge!.calleeId)?.filePath).toBe('a.ts');
  });

  it('seeds resolution with pre-existing nodes so a subset rebuild does not degrade cross-file calls to external', async () => {
    const builder = new CallGraphBuilder();

    // The callee lives in utils.ts.
    const full = await builder.build([{
      path: 'src/utils.ts', language: 'TypeScript',
      content: `export function validateThing() {}`,
    }]);
    const utilsNode = Array.from(full.nodes.values()).find(n => n.name === 'validateThing')!;

    // Incremental subset rebuild of ONLY the caller file — utils.ts is not in the subset.
    const callerOnly = [{
      path: 'src/caller.ts', language: 'TypeScript',
      content: `function handle() { validateThing(); }`,
    }];

    // Without seeds: the call degrades to a synthetic external leaf (the bug).
    const degraded = await builder.build(callerOnly);
    const dEdge = degraded.edges.find(e => degraded.nodes.get(e.callerId)?.name === 'handle');
    expect(dEdge!.calleeId).toBe('external::validateThing');

    // With seeds: the call resolves to the real internal node id, and the seed
    // node is NOT added to the subset's output nodes.
    const fixed = await builder.build(callerOnly, undefined, undefined, [utilsNode]);
    const fEdge = fixed.edges.find(e => fixed.nodes.get(e.callerId)?.name === 'handle');
    expect(fEdge!.calleeId).toBe('src/utils.ts::validateThing');
    expect(fEdge!.confidence).not.toBe('external');
    expect(Array.from(fixed.nodes.keys())).not.toContain('src/utils.ts::validateThing');
  });

  it('extracts arrow functions assigned to variables', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([{
      path: 'utils.ts',
      language: 'TypeScript',
      content: `
        const transform = (x: number) => x * 2;
        const process = () => { transform(1); };
      `,
    }]);

    expect(nodeNames(result)).toContain('transform');
    expect(nodeNames(result)).toContain('process');
    expect(fanIn(result, 'transform')).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Nested-function identity (change: add-stable-nested-function-identity)
// ---------------------------------------------------------------------------

describe('CallGraphBuilder — stable nested-function identity', () => {
  const NESTED = `
    function helper() { return 'top'; }
    class A {
      m1() { function helper() { sideEffect1(); } return helper(); }
      m2() { function helper() { sideEffect2(); } return helper(); }
    }
    function sideEffect1() {}
    function sideEffect2() {}
  `;

  it('gives same-named nested functions distinct, scope-qualified ids (no merge)', async () => {
    const result = await new CallGraphBuilder().build([{ path: 'src/n.ts', language: 'TypeScript', content: NESTED }]);
    const helperIds = Array.from(result.nodes.values()).filter(n => n.name === 'helper').map(n => n.id).sort();
    // top-level keeps the bare id; each nested helper is qualified by its enclosing method.
    expect(helperIds).toEqual([
      'src/n.ts::A.m1/helper',
      'src/n.ts::A.m2/helper',
      'src/n.ts::helper',
    ]);
    // Each nested helper keeps its OWN outgoing edge — not merged.
    expect(edgePairs(result)).toContain('helper→sideEffect1');
    expect(edgePairs(result)).toContain('helper→sideEffect2');
  });

  it('keeps nested-function ids STABLE when unrelated code shifts above them', async () => {
    const a = await new CallGraphBuilder().build([{ path: 'src/n.ts', language: 'TypeScript', content: NESTED }]);
    const b = await new CallGraphBuilder().build([{ path: 'src/n.ts', language: 'TypeScript', content: `const X = 1;\nfunction unrelated(){}\n${NESTED}` }]);
    const ids = (r: Awaited<ReturnType<CallGraphBuilder['build']>>) =>
      Array.from(r.nodes.values()).filter(n => n.name === 'helper').map(n => n.id).sort();
    // Scope-qualified (not byte-offset) → unchanged by an unrelated edit.
    expect(ids(b)).toEqual(ids(a));
  });

  it('disambiguates two same-named functions in the SAME scope by document-order ordinal', async () => {
    const result = await new CallGraphBuilder().build([{
      path: 'src/d.ts', language: 'TypeScript',
      content: `function outer() { function dup(){} function dup(){} }`,
    }]);
    const ids = Array.from(result.nodes.values()).filter(n => n.name === 'dup').map(n => n.id).sort();
    expect(ids).toEqual(['src/d.ts::outer/dup', 'src/d.ts::outer/dup#2']);
  });

  // Scope contract: a same-id container is the SAME function matched twice (export
  // wrapper / decorator), NOT a nested function — it must still collapse to one node.
  it('does NOT split an `export function` double-match into a nested node', async () => {
    const result = await new CallGraphBuilder().build([{
      path: 'src/e.ts', language: 'TypeScript',
      content: `export async function createOrder() { return 1; }`,
    }]);
    const ids = Array.from(result.nodes.values()).filter(n => n.name === 'createOrder').map(n => n.id);
    expect(ids).toEqual(['src/e.ts::createOrder']); // one node, no `createOrder/createOrder`
  });

  // A call to a same-named function must bind to the twin nested in the CALLER's own
  // scope, not merely the first same-file homonym. The node-split makes the two `validate`
  // distinct nodes; the resolver must then route each method's `validate()` call to its own
  // nested validate (else processB would misroute into processA's scope).
  it('routes a nested call to the twin in the callers own scope (lexical resolution)', async () => {
    const result = await new CallGraphBuilder().build([{
      path: 'src/svc.ts', language: 'TypeScript',
      content:
        `class Service {\n` +
        `  processA() { function validate(x: number) { return sinkA(x); } return validate(1); }\n` +
        `  processB() { function validate(y: string) { return sinkB(y); } return validate('z'); }\n` +
        `}\n` +
        `function sinkA(n: number){ return n; }\nfunction sinkB(s: string){ return s; }`,
    }]);
    const byId = new Map(Array.from(result.nodes.values()).map(n => [n.id, n]));
    const edgeFrom = (callerId: string, calleeName: string) =>
      result.edges.find(e => e.callerId === callerId && byId.get(e.calleeId)?.name === calleeName);
    // Each method calls ITS OWN nested validate, not the first one.
    expect(edgeFrom('src/svc.ts::Service.processA', 'validate')?.calleeId).toBe('src/svc.ts::Service.processA/validate');
    expect(edgeFrom('src/svc.ts::Service.processB', 'validate')?.calleeId).toBe('src/svc.ts::Service.processB/validate');
    // And each validate keeps its own distinct downstream (no cross-wiring).
    expect(edgePairs(result)).toContain('validate→sinkA');
    expect(edgePairs(result)).toContain('validate→sinkB');
  });

  it('binds a recursive nested function to ITSELF, not a same-named sibling-scope twin', async () => {
    const result = await new CallGraphBuilder().build([{
      path: 'src/rec.ts', language: 'TypeScript',
      content:
        `class T {\n` +
        `  a() { function visit(n: number){ if (n) visit(n - 1); } return visit(3); }\n` +
        `  b() { function visit(n: number){ if (n) visit(n - 1); } return visit(3); }\n` +
        `}`,
    }]);
    const recursesToSelf = (id: string) =>
      result.edges.some(e => e.callerId === id && e.calleeId === id);
    expect(recursesToSelf('src/rec.ts::T.a/visit')).toBe(true);
    expect(recursesToSelf('src/rec.ts::T.b/visit')).toBe(true);
    // The recursive call must NOT cross into the other method's visit.
    expect(result.edges.some(e =>
      e.callerId === 'src/rec.ts::T.b/visit' && e.calleeId === 'src/rec.ts::T.a/visit')).toBe(false);
  });

  // The shared query-spec extractor (C#/Kotlin/Scala/…) dedupes colliding ids at
  // extraction; a genuinely NESTED twin must still survive to be re-keyed (it used to be
  // dropped before disambiguation, leaving those languages merging nested twins) while a
  // true overload at the same scope must still collapse to one node.
  it('disambiguates nested twins in a query-spec language (C#) yet still collapses overloads', async () => {
    const nested = await new CallGraphBuilder().build([{
      path: 'x.cs', language: 'C#',
      content:
        `class Order {\n` +
        `  void Process() { void Validate() { SinkA(); } Validate(); }\n` +
        `  void Submit() { void Validate() { SinkB(); } Validate(); }\n` +
        `  void SinkA() {} void SinkB() {}\n` +
        `}`,
    }]);
    const vids = Array.from(nested.nodes.values()).filter(n => n.name === 'Validate').map(n => n.id).sort();
    expect(vids).toEqual(['x.cs::Order.Process/Validate', 'x.cs::Order.Submit/Validate']);
    const byId = new Map(Array.from(nested.nodes.values()).map(n => [n.id, n]));
    const edge = (caller: string) => nested.edges.find(e => e.callerId === caller && byId.get(e.calleeId)?.name === 'Validate')?.calleeId;
    expect(edge('x.cs::Order.Process')).toBe('x.cs::Order.Process/Validate');
    expect(edge('x.cs::Order.Submit')).toBe('x.cs::Order.Submit/Validate');

    // Overloads (same id at class scope, not nested) MUST still collapse to one node.
    const overload = await new CallGraphBuilder().build([{
      path: 'o.cs', language: 'C#',
      content:
        `class Calc {\n` +
        `  int Add(int a, int b) { return a + b; }\n` +
        `  string Add(string a, string b) { return a + b; }\n` +
        `}`,
    }]);
    expect(Array.from(overload.nodes.values()).filter(n => n.name === 'Add').map(n => n.id)).toEqual(['o.cs::Calc.Add']);
  });

  // Re-keying a nested node must carry its CFG overlay with it. The CFG is collected by
  // start byte during extraction and re-attached to the FINAL node id, so a re-keyed
  // nested function is NOT left without a CFG (and no stale CFG orphans under the
  // pre-disambiguation bare id). Guards the def-use / analyze_error_propagation consumers.
  it('keeps each re-keyed nested function reachable by its CFG overlay (no orphan, no loss)', async () => {
    const result = await new CallGraphBuilder().build([{
      path: 'src/cfg.ts', language: 'TypeScript',
      content:
        `function outer(){ function helper(){ if (Math.random() > 0.5) { return 1; } return 2; } return helper(); }\n` +
        `function other(){ function helper(){ for (let i = 0; i < 3; i++) {} return 3; } return helper(); }`,
    }]);
    const nodeIds = new Set(Array.from(result.nodes.values()).map(n => n.id));
    const nested = [...nodeIds].filter(id => id === 'src/cfg.ts::outer/helper' || id === 'src/cfg.ts::other/helper');
    expect(nested.sort()).toEqual(['src/cfg.ts::other/helper', 'src/cfg.ts::outer/helper']);
    // BOTH nested helpers keep their OWN CFG (not collapsed to one by last-write-wins).
    for (const id of nested) expect(result.cfgs?.has(id)).toBe(true);
    // No CFG keyed under an id that no node carries (the stale bare `::helper`).
    for (const key of result.cfgs?.keys() ?? []) expect(nodeIds.has(key)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// JavaScript
// ---------------------------------------------------------------------------

describe('CallGraphBuilder — JavaScript', () => {
  it('parses JS files using the TypeScript grammar', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([{
      path: 'index.js',
      language: 'JavaScript',
      content: `
        function init() { setup(); }
        function setup() {}
      `,
    }]);

    expect(nodeNames(result)).toEqual(['init', 'setup']);
    expect(edgePairs(result)).toEqual(['init→setup']);
    expect(fanIn(result, 'setup')).toBe(1);
  });

  it('parses JSX files with JSX syntax and resolves their calls', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([{
      path: 'src/View.jsx',
      language: 'JavaScript',
      content: `
        function save() {}
        export function View() {
          return <button onClick={() => save()}>Save</button>;
        }
      `,
    }]);

    expect(nodeNames(result)).toEqual(['View', 'save']);
    expect(edgePairs(result)).toContain('View→save');
  });
});

// ---------------------------------------------------------------------------
// JavaScript — member-assigned & var-bound functions (CommonJS / pre-class idioms)
// (change: widen-js-function-node-extraction)
// ---------------------------------------------------------------------------

describe('CallGraphBuilder — member-assigned & var-bound functions', () => {
  it('indexes `exports.x = function(){}` as a node named exports.x', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([{
      path: 'lib/handler.js',
      language: 'JavaScript',
      content: `
        exports.handler = function handler() { helper(); };
        function helper() {}
      `,
    }]);

    expect(nodeNames(result)).toContain('exports.handler');
    expect(result.nodes.has('lib/handler.js::exports.handler')).toBe(true);
    expect(edgePairs(result)).toContain('exports.handler→helper');
    expect(fanIn(result, 'helper')).toBe(1);
  });

  it('indexes `obj.method = function(){}` (Express-style) and resolves its calls', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([{
      path: 'lib/application.js',
      language: 'JavaScript',
      content: `
        var app = {};
        app.use = function use(fn) { return app.lazyrouter(); };
        app.lazyrouter = function lazyrouter() {};
      `,
    }]);

    expect(nodeNames(result)).toEqual(expect.arrayContaining(['app.use', 'app.lazyrouter']));
    expect(edgePairs(result)).toContain('app.use→app.lazyrouter');
  });

  it('indexes `X.prototype.y = function(){}`', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([{
      path: 'lib/view.js',
      language: 'JavaScript',
      content: `
        function View() {}
        View.prototype.render = function render() {};
      `,
    }]);

    expect(nodeNames(result)).toContain('View.prototype.render');
    expect(result.nodes.has('lib/view.js::View.prototype.render')).toBe(true);
  });

  it('indexes a bare identifier assignment `f = function(){}`', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([{
      path: 'lib/late.js',
      language: 'JavaScript',
      content: `
        let f;
        f = function f() {};
      `,
    }]);

    expect(nodeNames(result)).toContain('f');
  });

  it('indexes a `var`-bound function/arrow', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([{
      path: 'lib/old.js',
      language: 'JavaScript',
      content: `
        var parse = function parse() {};
        var format = () => {};
      `,
    }]);

    expect(nodeNames(result)).toEqual(expect.arrayContaining(['parse', 'format']));
  });

  it('indexes a member-assigned arrow', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([{
      path: 'lib/router.js',
      language: 'JavaScript',
      content: `
        var router = {};
        router.handle = (req, res) => {};
      `,
    }]);

    expect(nodeNames(result)).toContain('router.handle');
  });

  it('does NOT index member assignments whose RHS is not a function', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([{
      path: 'lib/reexport.js',
      language: 'JavaScript',
      content: `
        exports.router = require('./router');
        exports.VERSION = 42;
        exports.config = { a: 1 };
        function real() {}
      `,
    }]);

    // Only the genuine function is a node; the re-export, the number and the
    // object literal must extract nothing.
    expect(nodeNames(result)).toEqual(['real']);
  });

  it('collapses a re-assigned member to a single node (no duplicate explosion)', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([{
      path: 'lib/reassign.js',
      language: 'JavaScript',
      content: `
        obj.fn = function () {};
        obj.fn = function () {};
      `,
    }]);

    const fnNodes = Array.from(result.nodes.values()).filter(n => n.name === 'obj.fn');
    expect(fnNodes.length).toBe(1);
  });

  it('assigns member-named nodes a distinct, escaped stableId', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([{
      path: 'lib/app.js',
      language: 'JavaScript',
      content: `app.use = function use(fn) {};`,
    }]);

    const node = Array.from(result.nodes.values()).find(n => n.name === 'app.use');
    expect(node).toBeDefined();
    // Dotted member names are backtick-escaped by stableSymbolId.
    expect(node?.stableId).toBeDefined();
    expect(node?.stableId).toContain('app.use');
  });
});

// ---------------------------------------------------------------------------
// JavaScript/TypeScript — class-field arrow/function members
// (change: widen-js-function-node-extraction — public_field_definition arm)
// ---------------------------------------------------------------------------

describe('CallGraphBuilder — class-field arrow/function members', () => {
  it('indexes `class C { handler = () => {} }` as C.handler with the enclosing className', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([{
      path: 'src/widget.ts',
      language: 'TypeScript',
      content: `
        class Widget {
          handler = () => {};
        }
      `,
    }]);

    expect(nodeNames(result)).toContain('handler');
    expect(result.nodes.get('src/widget.ts::Widget.handler')?.className).toBe('Widget');
  });

  it('resolves calls out of a class-field arrow', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([{
      path: 'src/comp.ts',
      language: 'TypeScript',
      content: `
        function recompute(msg) {}
        class Comp {
          onClick = () => { recompute('clicked'); };
        }
      `,
    }]);

    expect(edgePairs(result)).toContain('onClick→recompute');
    expect(fanIn(result, 'recompute')).toBe(1);
  });

  it('indexes a class-field function expression and a type-annotated field arrow', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([{
      path: 'src/svc.ts',
      language: 'TypeScript',
      content: `
        class Svc {
          legacy = function legacy() {};
          typed: () => void = () => {};
        }
      `,
    }]);

    expect(nodeNames(result)).toEqual(expect.arrayContaining(['legacy', 'typed']));
    expect(result.nodes.get('src/svc.ts::Svc.legacy')?.className).toBe('Svc');
    expect(result.nodes.get('src/svc.ts::Svc.typed')?.className).toBe('Svc');
  });

  it('does NOT index non-function class fields', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([{
      path: 'src/state.ts',
      language: 'TypeScript',
      content: `
        class State {
          count = 0;
          data = {};
          label = 'x';
          real = () => {};
        }
      `,
    }]);

    // Only the arrow field is a node; the number, object and string fields extract nothing.
    expect(nodeNames(result)).toEqual(['real']);
  });
});

// ---------------------------------------------------------------------------
// JavaScript/TypeScript — widen-js extraction: adversarial boundaries
// (change: widen-js-function-node-extraction — exclusion shapes the PR body
//  claims "by construction" but the first cut left untested, plus the async-
//  metadata correctness that the captured RHS value node now drives.)
// ---------------------------------------------------------------------------

describe('CallGraphBuilder — widen-js exclusion boundaries', () => {
  it('does NOT index a computed-member assignment `obj[key] = function(){}`', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([{
      path: 'lib/dyn.js',
      language: 'JavaScript',
      content: `obj[key] = function(){}; function real(){}`,
    }]);
    // subscript_expression LHS is not a member_expression — excluded by construction.
    expect(nodeNames(result)).toEqual(['real']);
  });

  it('does NOT index an augmented assignment `obj.x ||= function(){}`', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([{
      path: 'lib/aug.js',
      language: 'JavaScript',
      content: `obj.x ||= function(){}; obj.y = function(){}; function real(){}`,
    }]);
    // augmented_assignment_expression is a distinct node type — only the plain `=` matches.
    expect(nodeNames(result)).toEqual(['obj.y', 'real']);
  });

  it('indexes only the inner binding of a chained `exports.a = exports.b = function(){}`', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([{
      path: 'lib/chain.js',
      language: 'JavaScript',
      content: `exports.a = exports.b = function(){};`,
    }]);
    // The outer assignment's RHS is another assignment_expression, not a function — only inner matches.
    expect(nodeNames(result)).toEqual(['exports.b']);
  });

  it('does NOT index a private class field `#handler = () => {}`', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([{
      path: 'src/priv.ts',
      language: 'TypeScript',
      content: `class C { #secret = () => {}; pub = () => {}; }`,
    }]);
    // #-prefixed fields are private_property_identifier, not property_identifier.
    expect(nodeNames(result)).toEqual(['pub']);
  });

  it('collapses a member LHS split across lines to a stable dotted name', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([{
      path: 'lib/wrap.js',
      language: 'JavaScript',
      content: `app\n  .use = function(){};`,
    }]);
    expect(nodeNames(result)).toContain('app.use');
  });

  it('resolves an inbound call to a member-assigned method', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([{
      path: 'lib/inbound.js',
      language: 'JavaScript',
      content: `
        app.render = function render(){};
        app.boot = function boot(){ app.render(); };
      `,
    }]);
    expect(edgePairs(result)).toContain('app.boot→app.render');
    expect(fanIn(result, 'app.render')).toBe(1);
    // The edge must land on the real internal node, not a synthetic external leaf.
    const renderId = 'lib/inbound.js::app.render';
    expect(result.edges.some(e => e.calleeId === renderId)).toBe(true);
    expect(result.nodes.has('external::app.render')).toBe(false);
  });

  it('does NOT fabricate a member edge when no dotted node matches', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([{
      path: 'lib/nomatch.js',
      language: 'JavaScript',
      content: `
        app.boot = function boot(){ redisClient.get('k'); };
        app.use = function use(){};
      `,
    }]);
    // redisClient.get has no internal dotted node — must stay an external leaf,
    // and must not spuriously resolve onto an unrelated member node.
    expect(fanIn(result, 'app.use')).toBe(0);
    expect(result.nodes.has('external::redisClient.get')).toBe(true);
  });
});

describe('CallGraphBuilder — widen-js async metadata (RHS value node)', () => {
  it('marks an async member-assigned function isAsync', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([{
      path: 'lib/h.js',
      language: 'JavaScript',
      content: `exports.handler = async function(){};`,
    }]);
    expect(Array.from(result.nodes.values()).find(n => n.name === 'exports.handler')?.isAsync).toBe(true);
  });

  it('marks an async class-field arrow isAsync', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([{
      path: 'src/c.ts',
      language: 'TypeScript',
      content: `class C { run = async () => {}; idle = () => {}; }`,
    }]);
    expect(Array.from(result.nodes.values()).find(n => n.name === 'run')?.isAsync).toBe(true);
    // a non-async sibling field stays false — async must come from the RHS, not the class.
    expect(Array.from(result.nodes.values()).find(n => n.name === 'idle')?.isAsync).toBe(false);
  });

  it('marks an async var-bound arrow isAsync and leaves a sync one false', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([{
      path: 'lib/v.js',
      language: 'JavaScript',
      content: `var load = async () => {}; var parse = () => {};`,
    }]);
    expect(Array.from(result.nodes.values()).find(n => n.name === 'load')?.isAsync).toBe(true);
    expect(Array.from(result.nodes.values()).find(n => n.name === 'parse')?.isAsync).toBe(false);
  });

  it('still marks a plain `async function` declaration and `async` method isAsync', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([{
      path: 'src/keep.ts',
      language: 'TypeScript',
      content: `async function fetchIt(){} class C { async load(){} sync(){} }`,
    }]);
    expect(Array.from(result.nodes.values()).find(n => n.name === 'fetchIt')?.isAsync).toBe(true);
    expect(Array.from(result.nodes.values()).find(n => n.name === 'load')?.isAsync).toBe(true);
    expect(Array.from(result.nodes.values()).find(n => n.name === 'sync')?.isAsync).toBe(false);
  });

  it('stores exact/lower-bound call counts and AST-derived TypeScript invocation bounds', async () => {
    const result = await new CallGraphBuilder().build([{
      path: 'src/arity.ts', language: 'TypeScript', content: `
        function exact(a: number, b: object, c: number) {}
        function optional(a: number, b?: number) {}
        function defaulted(a: number, b = 1) {}
        function withThis(this: object, value: number) {}
        function rest(a: number, ...tail: number[]) {}
        function run(xs: number[]) {
          exact(1, { nested: [2, 3] }, optional(4));
          rest(1, ...xs);
        }
      `,
    }]);
    const nodes = [...result.nodes.values()];
    expect(nodes.find(n => n.name === 'exact')?.callArity).toMatchObject({
      required: 3, total: 3, variadic: false, hasOptionalOrDefault: false, implicitReceiverCount: 0,
    });
    expect(nodes.find(n => n.name === 'optional')?.callArity).toMatchObject({
      required: 1, total: 2, variadic: false, hasOptionalOrDefault: true,
    });
    expect(nodes.find(n => n.name === 'defaulted')?.callArity).toMatchObject({
      required: 1, total: 2, variadic: false, hasOptionalOrDefault: true,
    });
    expect(nodes.find(n => n.name === 'withThis')?.callArity).toMatchObject({
      required: 1, total: 1, implicitReceiverCount: 1,
    });
    expect(nodes.find(n => n.name === 'rest')?.callArity).toMatchObject({
      required: 1, total: 1, variadic: true, hasOptionalOrDefault: false,
    });
    expect(result.edges.find(e => e.calleeName === 'exact')).toMatchObject({ argCount: 3 });
    expect(result.edges.find(e => e.calleeName === 'rest')).toMatchObject({
      argCount: 1, argCountLowerBound: true,
    });
  });

  it('does not count TypeScript comments as call or declaration arguments', async () => {
    const result = await new CallGraphBuilder().build([{
      path: 'src/comment-arity.ts', language: 'TypeScript', content: `
        function target(a: number, /* declaration comment */ b: number) {}
        function run() { target(1, /* call comment */ 2); }
      `,
    }]);
    expect([...result.nodes.values()].find(n => n.name === 'target')?.callArity).toMatchObject({
      required: 2, total: 2, variadicParameterCount: 0,
    });
    expect(result.edges.find(e => e.calleeName === 'target')).toMatchObject({ argCount: 2 });
  });

  it('keeps interface and type-literal signatures distinct from executable functions', async () => {
    const result = await new CallGraphBuilder().build([{
      path: 'src/type-surfaces.ts', language: 'TypeScript', content: `
        interface Contract { execute(value: string): void; }
        type CallbackShape = { execute(value: string, radix: number): void };
        function execute(value: string) { return value; }
        class Service { execute(value: string) { return value; } }
      `,
    }]);
    const execute = [...result.nodes.values()].filter(n => n.name === 'execute');
    expect(execute.map(n => n.id).sort()).toEqual([
      'src/type-surfaces.ts::CallbackShape.execute',
      'src/type-surfaces.ts::Contract.execute',
      'src/type-surfaces.ts::Service.execute',
      'src/type-surfaces.ts::execute',
    ]);
    expect(execute.every(n => n.callArity?.overloaded !== true)).toBe(true);
  });

  it('captures JavaScript call counts without claiming definition arity semantics', async () => {
    const result = await new CallGraphBuilder().build([{
      path: 'src/arity.js', language: 'JavaScript',
      content: 'function target(a) {} function run(xs) { target(1); target(...xs); }',
    }]);
    expect([...result.nodes.values()].find(n => n.name === 'target')?.callArity).toBeUndefined();
    const calls = result.edges.filter(e => e.calleeName === 'target');
    expect(calls).toEqual(expect.arrayContaining([
      expect.objectContaining({ argCount: 1 }),
      expect.objectContaining({ argCount: 0, argCountLowerBound: true }),
    ]));
  });

  it('marks collapsed TypeScript overloads so no consumer trusts one declaration shape', async () => {
    const result = await new CallGraphBuilder().build([{
      path: 'src/over.ts', language: 'TypeScript', content: `
        function parse(a: string): void;
        function parse(a: string, radix: number): void;
        function parse(a: string, radix?: number): void {}
      `,
    }]);
    expect([...result.nodes.values()].find(n => n.name === 'parse')?.callArity?.overloaded).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Python
// ---------------------------------------------------------------------------

describe('CallGraphBuilder — Python', () => {
  it('extracts module-level functions and resolves direct calls', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([{
      path: 'app.py',
      language: 'Python',
      content: `
def main():
    process()
    validate()

def process():
    validate()

def validate():
    pass
      `,
    }]);

    expect(nodeNames(result)).toEqual(['main', 'process', 'validate']);
    expect(fanIn(result, 'validate')).toBe(2);
    expect(fanOut(result, 'main')).toBe(2);
  });

  it('stores Python call counts and excludes implicit receivers from invocation bounds', async () => {
    const result = await new CallGraphBuilder().build([{
      path: 'arity.py', language: 'Python', content: `
def target(a, b=1, *rest, **kwargs):
    pass

def standalone(self):
    pass

class Service:
    def method(self, value):
        target(value, named=2)
        target(value, *rest)

    @staticmethod
    def static(self):
        pass
      `,
    }]);
    const nodes = [...result.nodes.values()];
    expect(nodes.find(n => n.name === 'target')?.callArity).toMatchObject({
      required: 1, total: 2, variadic: true, variadicParameterCount: 2,
      hasOptionalOrDefault: true, implicitReceiverCount: 0,
    });
    expect(nodes.find(n => n.name === 'method')?.callArity).toMatchObject({
      required: 1, total: 1, variadic: false, implicitReceiverCount: 1,
    });
    expect(nodes.find(n => n.name === 'standalone')?.callArity).toMatchObject({
      required: 1, total: 1, implicitReceiverCount: 0,
    });
    expect(nodes.find(n => n.name === 'static')?.callArity).toMatchObject({
      required: 1, total: 1, implicitReceiverCount: 0,
    });
    const calls = result.edges.filter(e => e.calleeName === 'target');
    expect(calls).toEqual(expect.arrayContaining([
      expect.objectContaining({ argCount: 2 }),
      expect.objectContaining({ argCount: 1, argCountLowerBound: true }),
    ]));
  });

  it('excludes Python comments and positional/keyword separators from exact counts', async () => {
    const result = await new CallGraphBuilder().build([{
      path: 'comment_arity.py', language: 'Python', content: `
def target(a,  # declaration comment
           /, b, *, c):
    pass

def run():
    target(1,  # call comment
           2, c=3)
      `,
    }]);
    expect([...result.nodes.values()].find(n => n.name === 'target')?.callArity).toMatchObject({
      required: 3, total: 3, variadic: false, variadicParameterCount: 0,
    });
    expect(result.edges.find(e => e.calleeName === 'target')).toMatchObject({ argCount: 3 });
  });

  it('binds the first parameter of every non-static Python method regardless of its name', async () => {
    const result = await new CallGraphBuilder().build([{
      path: 'receiver.py', language: 'Python', content: `
class Service:
    def method(receiver, value):
        def helper(value):
            return value
        return value

    @classmethod
    def create(klass, value):
        return value

    @staticmethod
    def static(receiver, value):
        return value
      `,
    }]);
    const nodes = [...result.nodes.values()];
    expect(nodes.find(n => n.name === 'method')?.callArity).toMatchObject({
      required: 1, total: 1, implicitReceiverCount: 1,
    });
    expect(nodes.find(n => n.name === 'create')?.callArity).toMatchObject({
      required: 1, total: 1, implicitReceiverCount: 1,
    });
    expect(nodes.find(n => n.name === 'static')?.callArity).toMatchObject({
      required: 2, total: 2, implicitReceiverCount: 0,
    });
    expect(nodes.find(n => n.name === 'helper')?.callArity).toMatchObject({
      required: 1, total: 1, implicitReceiverCount: 0,
    });
  });

  it('marks collapsed Python overload declarations as non-authoritative arity', async () => {
    const result = await new CallGraphBuilder().build([{
      path: 'over.py', language: 'Python', content: `
from typing import overload
@overload
def parse(value: str): ...
@overload
def parse(value: str, radix: int): ...
def parse(value, radix=None):
    pass
      `,
    }]);
    expect([...result.nodes.values()].find(n => n.name === 'parse')?.callArity?.overloaded).toBe(true);
  });

  it('extracts class methods and resolves self.method() calls', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([{
      path: 'service.py',
      language: 'Python',
      content: `
class DataService:
    def run(self):
        self.fetch()
        self.process()

    def fetch(self):
        pass

    def process(self):
        self.fetch()
      `,
    }]);

    expect(nodeNames(result)).toEqual(['fetch', 'process', 'run']);
    expect(fanIn(result, 'fetch')).toBe(2); // run + process
    expect(fanOut(result, 'run')).toBe(2);
  });

  it('creates external leaf node for unresolved method calls like redis.get()', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([{
      path: 'cache.py',
      language: 'Python',
      content: `
def get_value(redis_client, key):
    return redis_client.get(key)

def get():
    pass
      `,
    }]);

    // redis_client.get() should NOT resolve to the local get() function
    expect(fanIn(result, 'get')).toBe(0);
    // Instead it should create a synthetic external leaf node
    const externalNode = Array.from(result.nodes.values()).find(n => n.isExternal);
    expect(externalNode).toBeDefined();
    expect(externalNode!.name).toBe('redis_client.get');
    // One edge: get_value → external::redis_client.get
    expect(result.stats.totalEdges).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Go
// ---------------------------------------------------------------------------

describe('CallGraphBuilder — Go', () => {
  it('extracts top-level functions and resolves calls', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([{
      path: 'main.go',
      language: 'Go',
      content: `
package main

func main() {
  greet()
  logMessage()
}

func greet() {
  logMessage()
}

func logMessage() {}
      `,
    }]);

    expect(nodeNames(result)).toEqual(['greet', 'logMessage', 'main']);
    expect(fanIn(result, 'logMessage')).toBe(2);
    expect(fanOut(result, 'main')).toBe(2);
  });

  it('extracts receiver methods', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([{
      path: 'server.go',
      language: 'Go',
      content: `
package main

type Server struct{}

func (s *Server) Start() { s.listen() }
func (s *Server) listen() {}
      `,
    }]);

    expect(nodeNames(result)).toEqual(['Start', 'listen']);
    const startNode = Array.from(result.nodes.values()).find(n => n.name === 'Start');
    expect(startNode?.className).toBe('Server');
  });

  it('ignores Go builtins like make, append, close', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([{
      path: 'util.go',
      language: 'Go',
      content: `
package main

func build() []int {
  s := make([]int, 0)
  s = append(s, 1)
  return s
}
      `,
    }]);

    expect(result.stats.totalEdges).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Rust
// ---------------------------------------------------------------------------

describe('CallGraphBuilder — Rust', () => {
  it('extracts free functions and resolves calls', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([{
      path: 'lib.rs',
      language: 'Rust',
      content: `
fn process() {
    validate();
    format_output();
}

fn validate() {}

fn format_output() {
    validate();
}
      `,
    }]);

    expect(nodeNames(result)).toEqual(['format_output', 'process', 'validate']);
    expect(fanIn(result, 'validate')).toBe(2);
    expect(fanOut(result, 'process')).toBe(2);
  });

  it('extracts impl methods and assigns className from impl block', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([{
      path: 'engine.rs',
      language: 'Rust',
      content: `
struct Engine {}

impl Engine {
    async fn start(&self) { self.run(); }
    fn run(&self) {}
}
      `,
    }]);

    expect(nodeNames(result)).toEqual(['run', 'start']);
    const startNode = Array.from(result.nodes.values()).find(n => n.name === 'start');
    expect(startNode?.className).toBe('Engine');
    expect(startNode?.isAsync).toBe(true);
  });

  it('uses the implementing type (not the trait) as className for `impl Trait for Struct`', async () => {
    // Regression: the impl-block className must be the implementing type, not the
    // trait — otherwise every impl of a trait collapses onto the trait name and
    // distinct types' methods collide (and content-addressed stableIds collide).
    const builder = new CallGraphBuilder();
    const result = await builder.build([{
      path: 'draw.rs',
      language: 'Rust',
      content: `
trait Drawable { fn draw(&self); }
struct Circle {}
struct Square {}
impl Drawable for Circle { fn draw(&self) {} }
impl Drawable for Square { fn draw(&self) {} }
impl<T> Holder<T> { fn get(&self) {} }
`,
    }]);
    const draws = Array.from(result.nodes.values()).filter(n => n.name === 'draw');
    expect(draws.map(n => n.className).sort()).toEqual(['Circle', 'Square']); // not "Drawable"
    // generic impl keeps the base type as className (generics stripped), not undefined
    const get = Array.from(result.nodes.values()).find(n => n.name === 'get');
    expect(get?.className).toBe('Holder');
  });
});

// ---------------------------------------------------------------------------
// Ruby
// ---------------------------------------------------------------------------

describe('CallGraphBuilder — Ruby', () => {
  it('extracts methods and resolves direct calls', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([{
      path: 'app.rb',
      language: 'Ruby',
      content: `
def run
  fetch
  process
end

def fetch; end

def process
  fetch
end
      `,
    }]);

    expect(nodeNames(result)).toEqual(['fetch', 'process', 'run']);
    expect(fanIn(result, 'fetch')).toBe(2);
    expect(fanOut(result, 'run')).toBe(2);
  });

  it('extracts class methods and assigns className', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([{
      path: 'service.rb',
      language: 'Ruby',
      content: `
class UserService
  def create(params)
    validate(params)
    persist(params)
  end

  def validate(params); end
  def persist(params); end
end
      `,
    }]);

    expect(nodeNames(result)).toEqual(['create', 'persist', 'validate']);
    const createNode = Array.from(result.nodes.values()).find(n => n.name === 'create');
    expect(createNode?.className).toBe('UserService');
    expect(fanIn(result, 'validate')).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Java
// ---------------------------------------------------------------------------

describe('CallGraphBuilder — Java', () => {
  it('extracts methods and resolves calls', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([{
      path: 'Main.java',
      language: 'Java',
      content: `
public class Main {
    public void run() {
        fetch();
        process();
    }

    private void fetch() {}

    private void process() {
        fetch();
    }
}
      `,
    }]);

    expect(nodeNames(result)).toEqual(['fetch', 'process', 'run']);
    expect(fanIn(result, 'fetch')).toBe(2);
    expect(fanOut(result, 'run')).toBe(2);
  });

  it('assigns className from enclosing class declaration', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([{
      path: 'Service.java',
      language: 'Java',
      content: `
public class OrderService {
    public void createOrder() { validate(); }
    private void validate() {}
}
      `,
    }]);

    const createNode = Array.from(result.nodes.values()).find(n => n.name === 'createOrder');
    expect(createNode?.className).toBe('OrderService');
  });

  it('does not drop calls to methods named after C++/Swift builtins', async () => {
    // Regression (#138): IGNORED_CALLEES was global, so C++/Swift stdlib names
    // (find/contains/remove/insert/size/...) silently dropped legitimate Java
    // calls — e.g. a repository `find(id)` or a cache `remove(k)`.
    const builder = new CallGraphBuilder();
    const result = await builder.build([{
      path: 'Repo.java',
      language: 'Java',
      content: `
public class Repo {
    public Item lookup(int id) {
        return find(id);
    }
    private Item find(int id) { return null; }
}
      `,
    }]);

    // The internal `find` method must keep its caller edge (not be ignored).
    expect(edgePairs(result)).toContain('lookup→find');
    expect(fanIn(result, 'find')).toBe(1);
  });

  it('emits one edge per qualified call (no bare/qualified duplication)', async () => {
    // Regression (#138): JAVA_CALL_QUERY matched a qualified `Money.of(...)` with
    // BOTH the qualified and the bare pattern, emitting two edges (a `Money.of`
    // external node AND a bare `of`). That doubled fan-out and let bare names
    // falsely resolve to unrelated same-named methods.
    const builder = new CallGraphBuilder();
    const result = await builder.build([{
      path: 'Pay.java',
      language: 'Java',
      content: `
public class Pay {
    public Receipt process(Order o) {
        Money m = Money.of(o.total());
        return repo.save(m);
    }
}
      `,
    }]);

    // No bare duplicates of the qualified callees.
    const externalNames = Array.from(result.nodes.values()).filter(n => n.isExternal).map(n => n.name);
    expect(externalNames).not.toContain('of');    // only `Money.of`
    expect(externalNames).not.toContain('save');  // only `repo.save`
    // process makes exactly three distinct outgoing calls: Money.of, o.total, repo.save.
    expect(fanOut(result, 'process')).toBe(3);
  });

  it('captures constructor calls, method references, and chained calls', async () => {
    // Java patterns previously missing/dropped: `new Foo()` (object_creation),
    // `this::m` (method_reference), and the outer call of a chain `a.b().c()`
    // distinct calls keyed by callee-name position so both survive the dedup).
    const builder = new CallGraphBuilder();
    const result = await builder.build([{
      path: 'Svc.java',
      language: 'Java',
      content: `
public class Svc {
    void run(java.util.List items) {
        Helper h = new Helper();        // constructor call
        items.forEach(this::handle);    // method reference -> internal handle
        items.stream().collect();       // chained: stream() AND collect() must both appear
    }
    void handle(Object o) {}
}
class Helper {}
      `,
    }]);

    const pairs = edgePairs(result);
    expect(pairs).toContain('run→Helper');        // new Helper()
    expect(pairs).toContain('run→handle');        // this::handle resolved internally
    // Both ends of the chain `items.stream().collect()` must appear: the inner
    // qualified call is labeled by its receiver, the outer bare call by name.
    expect(pairs).toContain('run→items.stream');  // inner chained call
    expect(pairs).toContain('run→collect');       // outer chained call (regression)
  });

  it('attributes record methods to the record, not the enclosing class', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([{
      path: 'Order.java',
      language: 'Java',
      content: `
public class Order {
    record LineItem(String sku, int qty) {
        int subtotal() { return qty * 10; }
    }
}
      `,
    }]);

    const subtotal = Array.from(result.nodes.values()).find(n => n.name === 'subtotal');
    expect(subtotal?.className).toBe('LineItem');
  });

  it('resolves a static call to an internal class (Money.of)', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([{
      path: 'Money.java',
      language: 'Java',
      content: `
class Money {
    static Money of(long cents) { return new Money(cents); }
    Money(long c) {}
}
class Service {
    Money compute() { return Money.of(100); }
}
      `,
    }]);

    // Money.of must resolve to the internal node, not a synthetic external one.
    expect(edgePairs(result)).toContain('compute→of');
    const ofNode = Array.from(result.nodes.values()).find(n => n.name === 'of');
    expect(ofNode?.isExternal).toBeFalsy();
  });

  it('collapses overloaded methods to a single node', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([{
      path: 'Api.java',
      language: 'Java',
      content: `
public class Api {
    public void send(String a) {}
    public void send(String a, int b) {}
}
      `,
    }]);

    const sends = Array.from(result.nodes.values()).filter(n => n.name === 'send');
    expect(sends).toHaveLength(1);
  });

  it('extracts constructors as nodes', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([{
      path: 'Repo.java',
      language: 'Java',
      content: `
public class UserRepository {
    public UserRepository() { init(); }
    private void init() {}
}
      `,
    }]);

    expect(nodeNames(result)).toContain('UserRepository');
    expect(nodeNames(result)).toContain('init');
  });

  it('captures super(...) as an edge to the parent class constructor (#138)', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([
      { path: 'Person.java', language: 'Java', content: `
public class Person {
    public Person(String name) {}
}
      ` },
      { path: 'Owner.java', language: 'Java', content: `
public class Owner extends Person {
    public Owner(String name, int age) { super(name); }
}
      ` },
    ]);

    // Constructor nodes are keyed by the class name; super(name) → Person's ctor.
    const ctorEdges = result.edges.filter(e => e.callType === 'constructor');
    expect(ctorEdges).toHaveLength(1);
    expect(edgePairs(result)).toContain('Owner→Person');
  });

  it('omits this(...) self-delegation (overloads collapse to one node) (#138)', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([{
      path: 'Point.java', language: 'Java', content: `
public class Point {
    public Point(int x, int y) {}
    public Point() { this(0, 0); }
}
      ` }]);
    // No constructor edge: this(...) would only be a self-loop on the collapsed node.
    expect(result.edges.filter(e => e.callType === 'constructor')).toHaveLength(0);
  });

  it('drops super(...) to an external superclass without creating an external node (#138)', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([{
      path: 'FooException.java', language: 'Java', content: `
public class FooException extends RuntimeException {
    public FooException(String m) { super(m); }
}
      ` }]);
    // The parent (RuntimeException) is not in the codebase → no edge, no external node.
    expect(result.edges.filter(e => e.callType === 'constructor')).toHaveLength(0);
    expect(nodeNames(result)).not.toContain('RuntimeException');
    expect(Array.from(result.nodes.keys()).some(id => id.includes('RuntimeException'))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Cross-cutting: stats, hub functions, entry points
// ---------------------------------------------------------------------------

describe('CallGraphBuilder — stats and derived metrics', () => {
  it('computes hub functions (fanIn >= 5)', async () => {
    const builder = new CallGraphBuilder();
    // Create a shared utility called from 5 different functions
    const callers = Array.from({ length: 5 }, (_, i) => `function f${i}() { shared(); }`).join('\n');
    const result = await builder.build([{
      path: 'hub.ts',
      language: 'TypeScript',
      content: `${callers}\nfunction shared() {}`,
    }]);

    expect(result.hubFunctions.map(n => n.name)).toContain('shared');
    expect(fanIn(result, 'shared')).toBe(5);
  });

  it('computes entry points (fanIn === 0)', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([{
      path: 'entry.ts',
      language: 'TypeScript',
      content: `
        function main() { helper(); }
        function helper() {}
      `,
    }]);

    const entryNames = result.entryPoints.map(n => n.name);
    expect(entryNames).toContain('main');
    expect(entryNames).not.toContain('helper');
  });

  it('handles mixed-language project', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([
      { path: 'server.ts', language: 'TypeScript', content: `function serve() { handle(); } function handle() {}` },
      { path: 'worker.py', language: 'Python', content: `def run():\n    process()\ndef process():\n    pass` },
      { path: 'main.go', language: 'Go', content: `package main\nfunc main() { start() }\nfunc start() {}` },
    ]);

    expect(result.stats.totalNodes).toBe(6);
    expect(result.stats.totalEdges).toBe(3);
  });

  it('returns zero stats for empty input', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([]);

    expect(result.stats.totalNodes).toBe(0);
    expect(result.stats.totalEdges).toBe(0);
    expect(result.hubFunctions).toHaveLength(0);
    expect(result.entryPoints).toHaveLength(0);
  });

  it('skips unsupported languages silently', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([
      { path: 'script.sh', language: 'Shell', content: `echo hello` },
      { path: 'query.sql', language: 'SQL', content: `SELECT 1` },
      { path: 'known.ts', language: 'TypeScript', content: `function ok() {}` },
    ]);

    expect(result.stats.totalNodes).toBe(1);
    expect(nodeNames(result)).toEqual(['ok']);
  });
});

// ---------------------------------------------------------------------------
// Layer violations
// ---------------------------------------------------------------------------

describe('CallGraphBuilder — layer violations', () => {
  const layers = {
    presentation: ['src/routes/', 'src/controllers/'],
    domain:       ['src/services/'],
    data:         ['src/repositories/'],
  };

  it('detects a lower-layer call to an upper-layer function', async () => {
    const builder = new CallGraphBuilder();
    // save() in data layer calls buildView() which only exists in presentation layer
    const result = await builder.build(
      [
        {
          path: 'src/repositories/userRepo.ts',
          language: 'TypeScript',
          content: `function save() { buildView(); }`,
        },
        {
          path: 'src/routes/userRoutes.ts',
          language: 'TypeScript',
          content: `function buildView() {}`,
        },
      ],
      layers
    );

    // data layer calling presentation layer — violation
    expect(result.layerViolations.length).toBeGreaterThanOrEqual(1);
    const v = result.layerViolations[0];
    expect(v.callerLayer).toBe('data');
    expect(v.calleeLayer).toBe('presentation');
    expect(v.reason).toContain('save');
    expect(v.reason).toContain('buildView');
  });

  it('does NOT flag a call from upper to lower layer (correct direction)', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build(
      [
        {
          path: 'src/controllers/orderCtrl.ts',
          language: 'TypeScript',
          content: `function handleOrder() { processOrder(); }`,
        },
        {
          path: 'src/services/orderService.ts',
          language: 'TypeScript',
          content: `function processOrder() {}`,
        },
      ],
      layers
    );

    expect(result.layerViolations).toHaveLength(0);
  });

  it('does NOT flag calls within the same layer', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build(
      [
        {
          path: 'src/services/orderService.ts',
          language: 'TypeScript',
          content: `function createOrder() { validateOrder(); } function validateOrder() {}`,
        },
      ],
      layers
    );

    expect(result.layerViolations).toHaveLength(0);
  });

  it('ignores calls between files that belong to no layer', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build(
      [
        {
          path: 'utils/helpers.ts',
          language: 'TypeScript',
          content: `function helper() { other(); } function other() {}`,
        },
      ],
      layers
    );

    expect(result.layerViolations).toHaveLength(0);
  });

  it('returns empty violations when no layers are provided', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([
      {
        path: 'src/repositories/repo.ts',
        language: 'TypeScript',
        content: `function save() { render(); } function render() {}`,
      },
    ]);

    expect(result.layerViolations).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// C++
// ---------------------------------------------------------------------------

describe('CallGraphBuilder — C++', () => {
  it('extracts free functions and resolves calls', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([{
      path: 'src/main.cpp',
      language: 'C++',
      content: `
        void emit() {}
        void greet() { emit(); }
        void main() { greet(); emit(); }
      `,
    }]);

    expect(nodeNames(result)).toEqual(['emit', 'greet', 'main']);
    expect(edgePairs(result)).toEqual(['greet→emit', 'main→emit', 'main→greet'].sort());
    expect(fanIn(result, 'emit')).toBe(2);
    expect(fanOut(result, 'main')).toBe(2);
  });

  it('extracts inline class methods and detects class context', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([{
      path: 'src/service.cpp',
      language: 'C++',
      content: `
        class UserService {
        public:
          void getUser() { fetch(); }
          void fetch() {}
        };
      `,
    }]);

    expect(nodeNames(result)).toEqual(['fetch', 'getUser']);
    expect(result.nodes.get('src/service.cpp::UserService.getUser')?.className).toBe('UserService');
    expect(result.nodes.get('src/service.cpp::UserService.fetch')?.className).toBe('UserService');
    expect(fanIn(result, 'fetch')).toBe(1);
  });

  it('extracts out-of-class method definitions (Foo::bar)', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([{
      path: 'src/service.cpp',
      language: 'C++',
      content: `
        void MyClass::process() { validate(); }
        void MyClass::validate() {}
      `,
    }]);

    expect(nodeNames(result)).toContain('process');
    expect(nodeNames(result)).toContain('validate');
    const processNode = Array.from(result.nodes.values()).find(n => n.name === 'process');
    expect(processNode?.className).toBe('MyClass');
  });

  it('resolves cross-function calls via member calls (obj.method)', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([{
      path: 'src/app.cpp',
      language: 'C++',
      content: `
        void render() {}
        void run() { render(); }
      `,
    }]);

    expect(edgePairs(result)).toContain('run→render');
  });

  it('does not mark C++ functions as async', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([{
      path: 'src/coro.cpp',
      language: 'C++',
      content: `void fetchData() {}`,
    }]);

    const node = Array.from(result.nodes.values()).find(n => n.name === 'fetchData');
    expect(node?.isAsync).toBe(false);
    expect(node?.language).toBe('C++');
  });

  it('ignores C++ stdlib builtins as call targets', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([{
      path: 'src/io.cpp',
      language: 'C++',
      content: `
        void print() { printf("hello"); }
        void store() { push_back(1); malloc(10); }
      `,
    }]);

    // printf, push_back, malloc are in IGNORED_CALLEES — no edges expected
    expect(result.edges).toHaveLength(0);
  });

  it('stores the `template <…>` header as part of the declaration (issue #880)', async () => {
    // tree-sitter puts the header in a `template_declaration` PARENT, so `fnNode.startIndex` is
    // already past it and the header was not stored at all. Changing a type-parameter DEFAULT
    // therefore left the stored signature byte-identical, so it compared EQUAL and `review`
    // printed "**No structural changes detected.**" two lines above its own note that the changed
    // code fell outside every indexed symbol. A type-parameter default is part of the contract: a
    // caller relying on `U`'s default is affected.
    const sigOf = async (content: string, name: string): Promise<string | undefined> => {
      const result = await new CallGraphBuilder().build([{ path: 'adv.cpp', language: 'C++', content }]);
      return Array.from(result.nodes.values()).find(n => n.name === name)?.signature;
    };
    const tpl = (dflt: string): string =>
      `template <typename T, typename U = ${dflt}>\nauto zip(const T& a, const U& b) -> std::vector<std::pair<T, U>> { return {}; }\n`;

    const withVector = await sigOf(tpl('std::vector<T>'), 'zip');
    expect(withVector).toContain('template <typename T, typename U = std::vector<T>>');
    // The whole point: the two sides must DIFFER, which is what reports the change.
    const withList = await sigOf(tpl('std::list<T>'), 'zip');
    expect(withList).toContain('std::list<T>');
    expect(withList).not.toBe(withVector);
    // And the declaration is still whole, not marked as a cut — `declarationEnd` reads past a
    // template header, so prefixing it must not leave unbalanced text no reader may compare.
    for (const sig of [withVector, withList]) expect(sig).not.toContain('…');

    // A member template of a class template: the member's OWN header is stored and a change to it
    // is reported. The enclosing class's header is NOT, and should not be — it is the class's
    // contract, supplied at the class, and folding it into every member would make every member's
    // signature change whenever the class header did. (A change to the class's own header is the
    // class node's to report, which this change does not address and does not claim to.)
    const nested = (dflt: string): string =>
      `template <typename T>\nstruct S {\n  template <typename U = ${dflt}>\n  void f(U u) {}\n};\n`;
    const memberA = await sigOf(nested('int'), 'f');
    const memberB = await sigOf(nested('long'), 'f');
    expect(memberA).toContain('template <typename U = int>');
    expect(memberA).not.toContain('typename T');
    expect(memberB).not.toBe(memberA);

    // Two CONSECUTIVE headers — an out-of-class member-template definition — are both the
    // declaration's own, and both are stored.
    const outOfClass = (dflt: string): string =>
      `template <typename T>\ntemplate <typename U = ${dflt}>\nvoid S<T>::g(U u) {}\n`;
    const twoA = await sigOf(outOfClass('int'), 'g');
    const twoB = await sigOf(outOfClass('long'), 'g');
    expect(twoA).toContain('template <typename T>');
    expect(twoA).toContain('template <typename U = int>');
    expect(twoB).not.toBe(twoA);

    // An ORDINARY function is untouched: nothing walks up to a header it does not have.
    expect(await sigOf('int add(int a, int b) { return a + b; }\n', 'add'))
      .toBe('int add(int a, int b)');
  });
});

// ============================================================================
// Swift
// ============================================================================

describe('CallGraphBuilder — Swift', () => {
  it('extracts free functions and resolves direct calls', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([{
      path: 'Sources/App.swift',
      language: 'Swift',
      content: `
        func helper() {}
        func main() { helper() }
      `,
    }]);

    expect(nodeNames(result)).toContain('helper');
    expect(nodeNames(result)).toContain('main');
    expect(edgePairs(result)).toContain('main→helper');
  });

  it('extracts methods from struct declarations with correct className', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([{
      path: 'Sources/Timer.swift',
      language: 'Swift',
      content: `
        struct TimerManager {
            func start() {}
            func stop() { start() }
        }
      `,
    }]);

    const startNode = Array.from(result.nodes.values()).find(n => n.name === 'start');
    expect(startNode?.className).toBe('TimerManager');
    expect(edgePairs(result)).toContain('stop→start');
  });

  it('resolves self.method() calls within the same class', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([{
      path: 'Sources/ViewModel.swift',
      language: 'Swift',
      content: `
        class SettingsViewModel {
            func refresh() {}
            func load() { self.refresh() }
        }
      `,
    }]);

    expect(edgePairs(result)).toContain('load→refresh');
  });

  it('resolves cross-file calls by function name', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([
      {
        path: 'Sources/Helpers.swift',
        language: 'Swift',
        content: `func formatDate() -> String { return "" }`,
      },
      {
        path: 'Sources/View.swift',
        language: 'Swift',
        content: `
          func render() {
              let _ = formatDate()
          }
        `,
      },
    ]);

    expect(edgePairs(result)).toContain('render→formatDate');
  });

  it('resolves cross-file calls via capitalized type name (Strategy 1b)', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([
      {
        path: 'Sources/Logger.swift',
        language: 'Swift',
        content: `
          class Logger {
              func record(_ msg: String) {}
          }
        `,
      },
      {
        path: 'Sources/Manager.swift',
        language: 'Swift',
        content: `
          class Manager {
              func run() { Logger.record("started") }
          }
        `,
      },
    ]);

    // Logger is capitalized → type_name resolution picks Logger.record in Logger.swift
    const edge = result.edges.find(e => e.calleeName === 'record');
    expect(edge).toBeDefined();
    const callerNode = result.nodes.get(edge!.callerId);
    const calleeNode = result.nodes.get(edge!.calleeId);
    expect(callerNode?.filePath).toBe('Sources/Manager.swift');
    expect(calleeNode?.filePath).toBe('Sources/Logger.swift');
  });

  it('ignores Swift stdlib builtins as call targets', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([{
      path: 'Sources/Utils.swift',
      language: 'Swift',
      content: `
        func process(_ items: [String]) {
            let _ = items.map { $0 }
            print("done")
            fatalError("oops")
        }
      `,
    }]);

    // map, print, fatalError are in IGNORED_CALLEES
    expect(result.edges).toHaveLength(0);
  });

  it('does not mark regular Swift functions as async', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([{
      path: 'Sources/Sync.swift',
      language: 'Swift',
      content: `func doWork() {}`,
    }]);

    const node = Array.from(result.nodes.values()).find(n => n.name === 'doWork');
    expect(node?.isAsync).toBe(false);
    expect(node?.language).toBe('Swift');
  });

  it('marks async Swift functions correctly', async () => {
    const builder = new CallGraphBuilder();
    const result = await builder.build([{
      path: 'Sources/Async.swift',
      language: 'Swift',
      content: `func fetchData() async -> String { return "" }`,
    }]);

    const node = Array.from(result.nodes.values()).find(n => n.name === 'fetchData');
    expect(node?.isAsync).toBe(true);
  });
});

describe('widened receiver type inference', () => {
  for (const fixture of [
    {
      language: 'Kotlin', path: 'Parser.kt', caller: 'useParser', callee: 'run',
      content: 'class Parser { fun run() {} }\nfun useParser() { val p = Parser(); p.run() }',
    },
    {
      language: 'Dart', path: 'parser.dart', caller: 'useParser', callee: 'run',
      content: 'class Parser { void run() {} }\nvoid useParser() { final p = Parser(); p.run(); }',
    },
  ]) {
    it(`${fixture.language} resolves a local receiver through its constructor type`, async () => {
      const result = await new CallGraphBuilder().build([fixture]);
      const caller = [...result.nodes.values()].find(n => n.name === fixture.caller);
      const callee = [...result.nodes.values()].find(n => n.name === fixture.callee && n.className === 'Parser');
      const edge = result.edges.find(e => e.callerId === caller?.id && e.calleeId === callee?.id);
      expect(edge?.confidence).toBe('type_inference');
    });
  }

  for (const fixture of [
    { language: 'Kotlin', path: 'post-shadow.kt', content: 'class A { fun run() {} }\nclass B { fun run() {} }\nfun use(){ val p=A(); run { val p=B() }; p.run() }' },
    { language: 'Dart', path: 'post-shadow.dart', content: 'class A { void run() {} } class B { void run() {} }\nvoid use(){ final p=A(); { final p=B(); } p.run(); }' },
  ]) {
    it(`${fixture.language} retains the outer receiver after a closed shadow scope`, async () => {
      const result = await new CallGraphBuilder().build([fixture]);
      expect(result.edges).toContainEqual(expect.objectContaining({ callerId: `${fixture.path}::use`, calleeId: `${fixture.path}::A.run`, confidence: 'type_inference' }));
    });
  }

  for (const fixture of [
    { language: 'Kotlin', path: 'write.kt', content: 'class A { fun run() {} }\nclass B { fun run() {} }\nfun use(){ var p=A(); p=B(); p.run() }' },
    { language: 'Dart', path: 'write.dart', content: 'class A { void run() {} }\nclass B { void run() {} }\nvoid use(){ var p=A(); p=B(); p.run(); }' },
  ]) {
    it(`${fixture.language} refuses dispatch after an unmodeled receiver write`, async () => {
      const result = await new CallGraphBuilder().build([fixture]);
      const calls = result.edges.filter(edge => edge.callerId === `${fixture.path}::use` && edge.calleeName === 'run');
      expect(calls.every(edge => edge.confidence === 'external')).toBe(true);
    });
  }

  for (const fixture of [
    {
      language: 'Kotlin', path: 'annotated.kt',
      content: 'class Parser { fun run() {} }\nfun provide(): Parser = Parser()\nfun use() { val p: Parser = provide(); p.run() }',
    },
    {
      language: 'Dart', path: 'annotated.dart',
      content: 'class Parser { void run() {} }\nParser provide() => Parser();\nvoid use() { final Parser p = provide(); p.run(); }',
    },
  ]) {
    it(`${fixture.language} dispatches an explicitly annotated receiver end to end`, async () => {
      const result = await new CallGraphBuilder().build([fixture]);
      expect(result.edges).toContainEqual(expect.objectContaining({
        callerId: `${fixture.path}::use`,
        calleeId: `${fixture.path}::Parser.run`,
        confidence: 'type_inference',
      }));
    });
  }

  for (const fixture of [
    {
      language: 'Kotlin', path: 'shadow.kt',
      content: 'class A { fun run() {} }\nclass B { fun run() {} }\nfun use() {\n val p = A()\n p.run()\n run { val p = B(); p.run() }\n}',
    },
    {
      language: 'Dart', path: 'shadow.dart',
      content: 'class A { void run() {} }\nclass B { void run() {} }\nvoid use() {\n final p = A();\n p.run();\n { final p = B(); p.run(); }\n}',
    },
  ]) {
    it(`${fixture.language} resolves each shadowed receiver in its lexical scope`, async () => {
      const result = await new CallGraphBuilder().build([fixture]);
      const receiverCalls = result.edges.filter(edge => edge.callerId === `${fixture.path}::use` && edge.calleeName === 'run');
      expect(receiverCalls).toEqual(expect.arrayContaining([
        expect.objectContaining({ calleeId: `${fixture.path}::A.run`, confidence: 'type_inference' }),
        expect.objectContaining({ calleeId: `${fixture.path}::B.run`, confidence: 'type_inference' }),
      ]));
    });
  }

  for (const fixture of [
    { language: 'Kotlin', path: 'late.kt', content: 'class A { fun run() {} }\nfun use(){ p.run(); val p=A() }' },
    { language: 'Dart', path: 'late.dart', content: 'class A { void run() {} }\nvoid use(){ p.run(); final p=A(); }' },
  ]) {
    it(`${fixture.language} does not resolve a receiver from a later declaration`, async () => {
      const result = await new CallGraphBuilder().build([fixture]);
      expect(result.edges.some(edge => edge.callerId === `${fixture.path}::use` && edge.calleeName === 'run' && edge.confidence !== 'external')).toBe(false);
    });
  }

  it('does not attach the assigned variable as a receiver of a Dart constructor', async () => {
    const result = await new CallGraphBuilder().build([{
      language: 'Dart', path: 'parser.dart',
      content: 'class Parser { void run() {} }\nvoid useParser() { final p = Parser(); p.run(); }',
    }]);
    expect(result.edges.some(e => e.calleeId === 'external::p.Parser')).toBe(false);
    expect(result.edges.some(e => e.calleeId === 'parser.dart::Parser.run' && e.confidence === 'type_inference')).toBe(true);
  });

  it('records duplicate inferred receiver types as ambiguity independent of file order', async () => {
    const parser = (path: string) => ({ path, language: 'Kotlin', content: 'class Parser { fun run() {} }' });
    const caller = { path: 'use.kt', language: 'Kotlin', content: 'fun use() { val p = Parser(); p.run() }' };
    const snapshots: string[] = [];
    for (const files of [[parser('a.kt'), parser('z.kt'), caller], [parser('z.kt'), parser('a.kt'), caller]]) {
      const result = await new CallGraphBuilder().build(files);
      expect(result.edges.some(e => e.confidence === 'type_inference')).toBe(false);
      const site = result.ambiguousSites?.find(s => s.strategy === 'type_inference' && s.calleeName === 'run');
      expect(site?.candidateIds).toEqual(['a.kt::Parser.run', 'z.kt::Parser.run']);
      snapshots.push(JSON.stringify(site));
    }
    expect(snapshots[0]).toBe(snapshots[1]);
  });

  it('uses same-file affinity for an inferred receiver when another file has the same class', async () => {
    const result = await new CallGraphBuilder().build([
      { path: 'local.kt', language: 'Kotlin', content: 'class Parser { fun run() {} }\nfun use() { val p = Parser(); p.run() }' },
      { path: 'other.kt', language: 'Kotlin', content: 'class Parser { fun run() {} }' },
    ]);
    const edge = result.edges.find(e => e.confidence === 'type_inference');
    expect(edge?.calleeId).toBe('local.kt::Parser.run');
    expect(result.ambiguousSites?.some(s => s.strategy === 'type_inference')).not.toBe(true);
  });
});

describe('HTTP call-site identity', () => {
  it('rejects malformed client syntax and discloses the HTTP degradation', async () => {
    const result = await new CallGraphBuilder().build([
      { path: 'bad.py', language: 'Python', content: 'import requests\ndef f(:\n requests.get("/x")' },
      { path: 'api.py', language: 'Python', content: 'from fastapi import FastAPI\napp=FastAPI()\n@app.get("/x")\ndef x(): return 1' },
    ]);
    expect(result.edges.some(edge => edge.confidence === 'http_endpoint')).toBe(false);
    expect(result.httpClientDegradations).toContainEqual(expect.objectContaining({ file: 'bad.py', reason: 'parse-failure' }));
  });

  it('preserves traversal-budget degradation while healthy sibling edges survive', async () => {
    const deep = `import requests\nx=${'('.repeat(5_000)}1${')'.repeat(5_000)}`;
    const result = await new CallGraphBuilder().build([
      { path: 'deep.py', language: 'Python', content: deep },
      { path: 'client.py', language: 'Python', content: 'import requests\ndef load(): return requests.get("/x")' },
      { path: 'api.py', language: 'Python', content: 'from fastapi import FastAPI\napp=FastAPI()\n@app.get("/x")\ndef x(): return 1' },
    ]);
    expect(result.edges).toContainEqual(expect.objectContaining({ callerId: 'client.py::load', calleeId: 'api.py::x', confidence: 'http_endpoint' }));
    expect(result.httpClientDegradations).toContainEqual({ file: 'deep.py', reason: 'traversal-budget' });
  });
  it('wires two same-line functions that call the same endpoint', async () => {
    const result = await new CallGraphBuilder().build([
      {
        path: 'client.ts', language: 'TypeScript',
        content: 'function a(){ fetch("/x") } function b(){ fetch("/x") }',
      },
      {
        path: 'api.py', language: 'Python',
        content: 'from fastapi import FastAPI\napp=FastAPI()\n@app.get("/x")\ndef x(): return 1',
      },
    ]);
    const httpEdges = result.edges.filter(edge => edge.confidence === 'http_endpoint');
    expect(httpEdges.map(edge => edge.callerId).sort()).toEqual(['client.ts::a', 'client.ts::b']);
  });

  for (const fixture of [
    {
      language: 'Python', path: 'client.py', caller: 'load',
      content: 'import httpx\nasync def load():\n async with httpx.AsyncClient() as c:\n  return await c.get("/x")',
    },
    {
      language: 'Go', path: 'client.go', caller: 'Load',
      content: 'package p\nimport "net/http"\nfunc Load(){ c:=http.DefaultClient; req,_:=http.NewRequest(http.MethodGet,"/x",nil); c.Do(req) }',
    },
  ]) {
    it(`wires the canonical ${fixture.language} client flow to a route`, async () => {
      const result = await new CallGraphBuilder().build([
        fixture,
        { path: 'api.py', language: 'Python', content: 'from fastapi import FastAPI\napp=FastAPI()\n@app.get("/x")\ndef x(): return 1' },
      ]);
      expect(result.edges).toContainEqual(expect.objectContaining({
        callerId: `${fixture.path}::${fixture.caller}`,
        calleeId: 'api.py::x',
        confidence: 'http_endpoint',
      }));
    });
  }
});

describe('widened CFG parameter and foreach semantics', () => {
  it('Dart models a C-style for initializer, condition, and update', async () => {
    const result = await new CallGraphBuilder().build([{
      language: 'Dart', path: 'cstyle.dart',
      content: 'void f(int n) {\n for (var i = 0; i < n; i++) { print(i); }\n}',
    }]);
    const cfg = [...(result.cfgs?.values() ?? [])][0];
    expect(cfg?.defUse).toContainEqual(expect.objectContaining({ variable: 'n', defLine: 1, useLine: 2 }));
    expect(cfg?.defUse).toContainEqual(expect.objectContaining({ variable: 'i', defLine: 2, useLine: 2 }));
  });

  it('Dart runs a C-style update after the body, not in the preheader', async () => {
    const result = await new CallGraphBuilder().build([{
      language: 'Dart', path: 'order.dart',
      content: 'void f(int n) {\n var i = 0;\n for (; i < n; i++) {\n  print(i);\n }\n}',
    }]);
    const cfg = [...(result.cfgs?.values() ?? [])][0];
    expect(cfg?.defUse).toContainEqual(expect.objectContaining({ variable: 'i', defLine: 2, useLine: 4 }));
  });

  it('Scala fails soft for multiple generators rather than dropping later header semantics', async () => {
    const result = await new CallGraphBuilder().build([{
      language: 'Scala', path: 'multi.scala',
      content: 'object C { def f(xs: List[Int], ys: List[Int]) = {\n for { x <- xs; y <- ys } yield x + y\n} }',
    }]);
    expect([...(result.cfgs?.values() ?? [])]).toEqual([]);
  });

  it('Scala fails soft for a guarded generator rather than dropping its iterable', async () => {
    const result = await new CallGraphBuilder().build([{
      language: 'Scala', path: 'guard.scala',
      content: 'object C { def f(xs: List[Int], limit: Int) = {\n for (x <- xs if x > limit) { println(x) }\n} }',
    }]);
    expect([...(result.cfgs?.values() ?? [])]).toEqual([]);
  });

  for (const fixture of [
    {
      language: 'Kotlin', path: 'loop.kt',
      content: 'fun f(xs: List<Int>) {\n for (x in xs) {\n  println(x)\n }\n}',
    },
    {
      language: 'Swift', path: 'loop.swift',
      content: 'func f(_ xs: [Int]) {\n for x in xs {\n  print(x)\n }\n}',
    },
    {
      language: 'Scala', path: 'loop.scala',
      content: 'object C { def f(xs: List[Int]) = {\n for (x <- xs) {\n  println(x)\n }\n} }',
    },
    {
      language: 'Dart', path: 'loop.dart',
      content: 'void f(List<int> xs) {\n for (final x in xs) {\n  print(x);\n }\n}',
    },
  ]) {
    it(`${fixture.language} records its parameter, iterable use, and iteration binding`, async () => {
      const result = await new CallGraphBuilder().build([fixture]);
      const cfg = [...(result.cfgs?.values() ?? [])][0];
      expect(cfg?.params).toContain('xs');
      expect(cfg?.defUse).toContainEqual(expect.objectContaining({ variable: 'xs', defLine: 1, useLine: 2 }));
      expect(cfg?.defUse).toContainEqual(expect.objectContaining({ variable: 'x', defLine: 2, useLine: 3 }));
    });
  }

  for (const fixture of [
    {
      language: 'Kotlin', path: 'conditional.kt',
      content: 'fun f(x:Int):Int { var y = if (x>0) 1 else 2; while(y<3){y=y+1}; return y }',
    },
    {
      language: 'Scala', path: 'conditional.scala',
      content: 'object C { def f(x:Int):Int = { var y = if (x>0) 1 else 2; while(y<3){y += 1}; y } }',
    },
  ]) {
    it(`${fixture.language} refuses an expression-valued if rather than omitting its branch`, async () => {
      const result = await new CallGraphBuilder().build([fixture]);
      expect([...(result.cfgs?.values() ?? [])]).toEqual([]);
    });
  }
});

// ---------------------------------------------------------------------------
// callDistance — confidence-weighted edge cost
// ---------------------------------------------------------------------------

describe('callDistance', () => {
  const edge = (confidence: EdgeConfidence): CallEdge =>
    ({ callerId: 'a::f', calleeId: 'b::g', calleeName: 'g', confidence });

  // Pin every confidence level to its cost. Adding an EdgeConfidence member
  // breaks compilation of CALL_DISTANCE_COSTS, forcing an explicit cost choice.
  const expected: Record<EdgeConfidence, number> = {
    import: 1, re_export: 1, same_file: 1, self_cls: 1, http_endpoint: 1,
    type_inference: 2, type_name: 2, receiver_inferred: 2,
    name_only: 3,
    synthesized: 4,
    external: Infinity,
  };

  for (const [confidence, cost] of Object.entries(expected) as [EdgeConfidence, number][]) {
    it(`maps ${confidence} → ${cost}`, () => {
      expect(callDistance(edge(confidence))).toBe(cost);
      expect(CALL_DISTANCE_COSTS[confidence]).toBe(cost);
    });
  }

  // change: shrink-receiver-resolution-boundary. Three runtime validators used to carry their own
  // hand-written copy of the confidence set. Adding `receiver_inferred` to the union without them
  // meant the edges were written to SQLite and silently dropped on every read, and one path called
  // the freshly-written artifact invalid. The set is now DERIVED; this pins that it stays derived.
  it('exposes every confidence value to the runtime validators', () => {
    for (const confidence of Object.keys(expected) as EdgeConfidence[]) {
      expect(EDGE_CONFIDENCE_VALUES.has(confidence), `${confidence} must be accepted on read`).toBe(true);
    }
    expect(EDGE_CONFIDENCE_VALUES.size).toBe(Object.keys(expected).length);
  });

  it('ranks strongly-resolved edges nearer than heuristic ones', () => {
    expect(callDistance(edge('import'))).toBeLessThan(callDistance(edge('name_only')));
  });

  it('costs a synthesized edge more than any directly-resolved confidence', () => {
    const directConfidences: EdgeConfidence[] = ['import', 'same_file', 'self_cls', 'http_endpoint', 'type_inference', 'type_name', 'receiver_inferred', 'name_only'];
    for (const c of directConfidences) {
      expect(callDistance(edge('synthesized'))).toBeGreaterThan(callDistance(edge(c)));
    }
  });

  it('excludes external edges from internal traversal (Infinity)', () => {
    expect(Number.isFinite(callDistance(edge('external')))).toBe(false);
  });

  it('falls back to a finite cost for a malformed/legacy confidence', () => {
    // Real data never carries this, but the runtime default must not throw.
    const bad = { callerId: 'a::f', calleeId: 'b::g', calleeName: 'g', confidence: 'exact' } as unknown as CallEdge;
    expect(callDistance(bad)).toBe(3);
  });
});

describe('TS `new C(...)` binds to the constructor', () => {
  // `new` is not a call_expression, so no constructor ever had a caller: invisible to
  // analyze_impact / blast_radius, and read as dead.
  it('binds a same-file and an imported class constructor, and nothing else', async () => {
    const b = await new CallGraphBuilder().build([
      { path: 'src/ctx.ts', language: 'TypeScript', content: `
export class Ctx {
  constructor(private readonly limit: number) {}
  run() { return this.limit; }
}
export function make(limit: number) { return new Ctx(limit); }
` },
      { path: 'src/use.ts', language: 'TypeScript', content: `
import { Ctx } from './ctx';
export function build() { return new Ctx(2); }
export function other() { return new Map(); }
class NoCtor { run() { return 1; } }
export function bare() { return new NoCtor(); }
` },
    ]);
    const ctor = [...b.nodes.values()].find(n => n.className === 'Ctx' && n.name === 'constructor')!;
    const into = b.edges.filter(e => e.calleeId === ctor.id).map(e => [e.callerId, e.confidence]).sort();
    expect(into).toEqual([['src/ctx.ts::make', 'same_file'], ['src/use.ts::build', 'import']]);
    // No external leaf for `new Map()`, and no edge for a class without an explicit constructor.
    expect(b.edges.some(e => e.calleeName === 'Map' || e.calleeName === 'NoCtor')).toBe(false);
  });
});

describe('Python C(...) binds to C.__init__', () => {
  it('binds a same-file and an imported class, and leaves an unknown class external', async () => {
    const b = await new CallGraphBuilder().build([
      { path: 'pkg/ctx.py', language: 'Python', content: `
class Ctx:
    def __init__(self, limit):
        self.limit = limit

def make(limit):
    return Ctx(limit)
` },
      { path: 'pkg/use.py', language: 'Python', content: `
from pkg.ctx import Ctx

def build():
    return Ctx(2)

def other():
    return OrderedDict()
` },
    ]);
    const init = [...b.nodes.values()].find(n => n.className === 'Ctx' && n.name === '__init__')!;
    const into = b.edges.filter(e => e.calleeId === init.id).map(e => [e.callerId, e.confidence]).sort();
    // An absolute in-project import records no binding, so it binds by the unique name — the
    // same policy plain functions get.
    expect(into).toEqual([['pkg/ctx.py::make', 'same_file'], ['pkg/use.py::build', 'name_only']]);
    expect(b.edges.some(e => e.calleeId === 'external::Ctx')).toBe(false);
    expect(b.edges.some(e => e.calleeId === 'external::OrderedDict')).toBe(true);
  });

  it('binds a relative import with import confidence, and never a class imported from a third party', async () => {
    const b = await new CallGraphBuilder().build([
      { path: 'pkg/ctx.py', language: 'Python', content: 'class Session:\n    def __init__(self):\n        pass\n' },
      { path: 'pkg/use.py', language: 'Python', content: 'from .ctx import Session\n\ndef build():\n    return Session()\n' },
      { path: 'pkg/net.py', language: 'Python', content: 'from requests import Session\n\ndef fetch():\n    return Session()\n' },
    ]);
    const init = [...b.nodes.values()].find(n => n.className === 'Session' && n.name === '__init__')!;
    const into = b.edges.filter(e => e.calleeId === init.id).map(e => [e.callerId, e.confidence]);
    expect(into).toEqual([['pkg/use.py::build', 'import']]);
  });
});


describe('cross-language binding edges (change: add-ffi-boundary-edges)', () => {
  const RUST = { path: 'native/src/lib.rs', language: 'Rust', content: '#[napi]\npub fn add_numbers(a: i32, b: i32) -> i32 { a + b }\n' };
  const TS = { path: 'src/app.ts', language: 'TypeScript', content: "import { addNumbers } from '../native';\nexport function run() { return addNumbers(1, 2) + addNumber(3); }\n" };

  it('the bound function gains the caller; a near-miss name does not', async () => {
    const r = await new CallGraphBuilder().build([RUST, TS]);
    const ffi = r.edges.filter(e => e.synthesizedBy?.startsWith('ffi-'));
    expect(ffi.map(e => [e.callerId, e.calleeId, e.confidence, e.synthesizedBy])).toEqual([
      ['src/app.ts::run', 'native/src/lib.rs::add_numbers', 'synthesized', 'ffi-napi'],
    ]);
    // Synthesized edges add reachability, not structural fan-in (Pass 3 excludes them by design).
  });

  it('two bindings declaring the name: no edge, and a disclosed ambiguous site', async () => {
    // In the crate the caller imports: a real ambiguity. In another crate it is not a candidate at all.
    const twin = { path: 'native/src/twin.rs', language: 'Rust', content: '#[wasm_bindgen(js_name = "addNumbers")]\npub fn add(a: i32, b: i32) -> i32 { a + b }\n' };
    const r = await new CallGraphBuilder().build([RUST, twin, TS]);
    expect(r.edges.filter(e => e.synthesizedBy?.startsWith('ffi-'))).toEqual([]);
    expect(r.ambiguousSites?.filter(s => s.strategy === 'ffi').map(s => [s.callerId, s.calleeName, s.candidateIds])).toEqual([
      ['src/app.ts::run', 'addNumbers', ['native/src/lib.rs::add_numbers', 'native/src/twin.rs::add']],
    ]);
    const elsewhere = await new CallGraphBuilder().build([RUST, { ...twin, path: 'other/src/lib.rs' }, TS]);
    expect(elsewhere.edges.filter(e => e.synthesizedBy?.startsWith('ffi-')).map(e => e.calleeId)).toEqual(['native/src/lib.rs::add_numbers']);
  });

  it('one language present: the pass binds nothing and the graph is the same as with no binding declared', async () => {
    const rustCaller = { path: 'native/src/main.rs', language: 'Rust', content: 'fn main() { addNumbers(1, 2); }\n' };
    const withAttr = await new CallGraphBuilder().build([RUST, rustCaller]);
    expect(withAttr.edges.some(e => e.synthesizedBy?.startsWith('ffi-'))).toBe(false);
    // The same TypeScript-only repository, with and without a stray binding table: byte-identical.
    const tsOnly = JSON.stringify(serializeCallGraph(await new CallGraphBuilder().build([TS])));
    const tsWithForeignTable = JSON.stringify(serializeCallGraph(await new CallGraphBuilder({ ffiFacts: new Map() }).build([TS])));
    expect(tsWithForeignTable).toBe(tsOnly);
    expect(tsOnly).not.toContain('ffi-');
  });

  it('a subset rebuild joins to a binding from a file outside the build, as a full analyze does', async () => {
    const full = await new CallGraphBuilder().build([RUST, TS]);
    const rustNodes = [...full.nodes.values()].filter(n => n.filePath === RUST.path);
    const facts = full.ffiByFile!.get(RUST.path)!;
    const subset = await new CallGraphBuilder({ ffiFacts: new Map([[RUST.path, facts]]) }).build([TS], undefined, undefined, rustNodes);
    const pick = (es: typeof full.edges) => es.filter(e => e.synthesizedBy?.startsWith('ffi-')).map(e => `${e.callerId}>${e.calleeId}`);
    expect(pick(subset.edges)).toEqual(pick(full.edges));
    // A binding whose file IS in the build is ignored: the fresh parse decides.
    const stale = await new CallGraphBuilder({ ffiFacts: new Map([[RUST.path, { ...facts, bindings: [{ ...facts.bindings[0], boundName: 'renamedAway' }] }]]) }).build([RUST, TS]);
    expect(pick(stale.edges)).toEqual(pick(full.edges));
    // An index from before the binding file: nothing joins.
    expect(pick((await new CallGraphBuilder({ ffiJoin: false }).build([RUST, TS])).edges)).toEqual([]);
  });
});

describe('a binding joins only a call that names it as itself (change: add-ffi-boundary-edges, review round 3)', () => {
  const RUST = { path: 'native/src/lib.rs', language: 'Rust', content: '#[napi]\npub fn add_numbers(a: i32) -> i32 { a }\n#[napi]\npub fn mul(a: i32) -> i32 { a }\n' };
  const PYRS = { path: 'py/src/lib.rs', language: 'Rust', content: '#[pymodule]\nfn native(m: &PyModule) {}\n#[pyfunction]\nfn add(a: i32) -> i32 { a }\n#[pyfunction]\nfn sub(a: i32) -> i32 { a }\n#[pyfunction]\nfn reset() {}\n#[pyclass]\nstruct Counter {}\n' };
  const ffi = async (files: Array<{ path: string; language: string; content: string }>) =>
    (await new CallGraphBuilder().build(files)).edges.filter(e => e.synthesizedBy?.startsWith('ffi-')).map(e => `${e.callerId}>${e.calleeId}`);

  it('an aliased import or a renaming re-export is no evidence', async () => {
    expect(await ffi([RUST, { path: 'src/app.ts', language: 'TypeScript', content: "import { mul as addNumbers } from '../native';\nexport function run() { return addNumbers(1); }\n" }])).toEqual([]);
    expect(await ffi([RUST,
      { path: 'src/lib.ts', language: 'TypeScript', content: "export { mul as addNumbers } from '../native';\n" },
      { path: 'src/app.ts', language: 'TypeScript', content: "import { addNumbers } from './lib';\nexport function run() { return addNumbers(1); }\n" }])).toEqual([]);
    expect(await ffi([PYRS, { path: 'app.py', language: 'Python', content: 'from native import sub as add\n\ndef run():\n    return add(1)\n' }])).toEqual([]);
    // The same calls, imported as themselves, join.
    expect(await ffi([RUST, { path: 'src/app.ts', language: 'TypeScript', content: "import { addNumbers } from '../native';\nexport function run() { return addNumbers(1); }\n" }]))
      .toEqual(['src/app.ts::run>native/src/lib.rs::add_numbers']);
    expect(await ffi([PYRS, { path: 'app.py', language: 'Python', content: 'from native import add\n\ndef run():\n    return add(1)\n' }]))
      .toEqual(['app.py::run>py/src/lib.rs::add']);
  });

  it('a free function joins a call on a module, never one on an imported class', async () => {
    expect(await ffi([PYRS, { path: 'app.py', language: 'Python', content: 'from native import Counter\n\ndef run():\n    return Counter.reset()\n' }])).toEqual([]);
    expect(await ffi([PYRS, { path: 'app.py', language: 'Python', content: 'import native\n\ndef run():\n    return native.reset()\n' }]))
      .toEqual(['app.py::run>py/src/lib.rs::reset']);
  });

  it('a name the file imports more than once is no evidence (review round 4)', async () => {
    expect(await ffi([PYRS, { path: 'app.py', language: 'Python', content: 'def go():\n    from numpy import add\n    return add(1, 2)\n\ndef h():\n    from native import add\n    return add(2)\n' }])).toEqual([]);
    expect(await ffi([RUST, { path: 'src/app.js', language: 'JavaScript', content: "function a() { const { addNumbers } = require('mathlib'); return addNumbers(); }\nfunction b() { const { addNumbers } = require('../native'); return addNumbers(); }\nmodule.exports = { a, b };\n" }])).toEqual([]);
  });

  it('a .d.ts counts only for the tool that generates it (review round 4)', async () => {
    const WASM = { path: 'native/src/lib.rs', language: 'Rust', content: '#[wasm_bindgen(js_name = "addNumbers")]\npub fn add_numbers(a: i32) -> i32 { a }\n' };
    const DTS = { path: 'native/index.d.ts', language: 'TypeScript', content: 'export declare function addNumbers(a: number): number\n' };
    const APP = { path: 'src/app.ts', language: 'TypeScript', content: "import { addNumbers } from '../native/index';\nexport function run() { return addNumbers(1); }\n" };
    expect(await ffi([WASM, DTS, APP])).toEqual([]);
    expect(await ffi([WASM, { ...DTS, path: 'native/pkg/native.d.ts' }, { ...APP, content: APP.content.replace('../native/index', '../native/pkg/native') }]))
      .toEqual(['src/app.ts::run>native/src/lib.rs::add_numbers']);
  });

  it('an import of the crate directory never resolves into the Rust source beside it (review round 4)', async () => {
    const LIB = { path: 'native/src/lib.rs', language: 'Rust', content: '#[napi(js_name = "compute")]\npub fn compute_impl() -> i32 { 1 }\npub fn compute() -> i32 { 2 }\n' };
    const r = await new CallGraphBuilder().build([LIB, { path: 'src/app.ts', language: 'TypeScript', content: "import { compute } from '../native';\nexport function go() { return compute(); }\n" }]);
    expect(r.edges.filter(e => e.callerId === 'src/app.ts::go' && !e.calleeId.startsWith('external::')).map(e => `${e.calleeId}:${e.synthesizedBy ?? e.confidence}`))
      .toEqual(['native/src/lib.rs::compute_impl:ffi-napi']);
  });

  it('a call bound to the generated .d.ts by name alone does not join', async () => {
    const DTS = { path: 'native/index.d.ts', language: 'TypeScript', content: 'export declare function addNumbers(a: number): number\n' };
    expect(await ffi([RUST, DTS, { path: 'src/app.ts', language: 'TypeScript', content: 'export function run() { return addNumbers(1); }\n' }])).toEqual([]);
    expect(await ffi([RUST, DTS, { path: 'src/app.ts', language: 'TypeScript', content: "import { addNumbers } from '../native/index';\nexport function run() { return addNumbers(1); }\n" }]))
      .toEqual(['src/app.ts::run>native/src/lib.rs::add_numbers']);
  });
});

describe('an import bound across languages is not overridden by a guess (change: add-ffi-boundary-edges, review round 5)', () => {
  const RUST = { path: 'native/src/lib.rs', language: 'Rust', content: '#[napi]\npub fn add(a: i32, b: i32) -> i32 { a + b }\n' };
  const OTHER = { path: 'other/math.ts', language: 'TypeScript', content: 'export function add(a: number, b: number) { return a - b; }\n' };
  const APP = { path: 'app/main.ts', language: 'TypeScript', content: "import { add } from '../native';\nexport function run() { return add(1, 2); }\n" };
  const from = async (files: Array<{ path: string; language: string; content: string }>, caller: string) =>
    (await new CallGraphBuilder().build(files)).edges.filter(e => e.callerId === caller).map(e => `${e.calleeId}:${e.synthesizedBy ?? e.confidence}`).sort();

  it('a call imported from the crate joins the binding, never an unrelated homonym by name', async () => {
    expect(await from([RUST, OTHER, APP], 'app/main.ts::run')).toEqual(['external::add:external', 'native/src/lib.rs::add:ffi-napi']);
    const INDEX = { path: 'native/index.js', language: 'JavaScript', content: "const b = require('./native.node');\nmodule.exports.add = b.add;\n" };
    expect((await from([RUST, OTHER, APP, INDEX], 'app/main.ts::run')).some(e => e.startsWith('other/math.ts'))).toBe(false);
  });

  it('an inferred receiver type of another language binds nothing', async () => {
    const RS = { path: 'native/src/lib.rs', language: 'Rust', content: 'pub struct Counter {}\nimpl Counter {\n  pub fn reset(&mut self) {}\n}\n' };
    const TS = { path: 'app/main.ts', language: 'TypeScript', content: "import { Counter } from '../native';\nexport function run() { const c = new Counter(); c.reset(); }\n" };
    const PY = { path: 'app/m.py', language: 'Python', content: 'from native import Counter\n\ndef run():\n    c = Counter()\n    c.reset()\n' };
    expect((await from([RS, TS], 'app/main.ts::run')).some(e => e.startsWith('native/src/lib.rs'))).toBe(false);
    expect((await from([RS, PY], 'app/m.py::run')).some(e => e.startsWith('native/src/lib.rs'))).toBe(false);
  });

  it('the same import repeated is one place: both calls still join', async () => {
    const PYRS = { path: 'py/src/lib.rs', language: 'Rust', content: '#[pymodule]\nfn native(m: &PyModule) {}\n#[pyfunction]\nfn add(a: i32) -> i32 { a }\n' };
    const APPPY = { path: 'app.py', language: 'Python', content: 'from native import add\n\ndef go():\n    return add(1)\n\ndef h():\n    from native import add\n    return add(2)\n' };
    const r = await new CallGraphBuilder().build([PYRS, APPPY]);
    expect(r.edges.filter(e => e.synthesizedBy === 'ffi-pyo3').map(e => e.callerId).sort()).toEqual(['app.py::go', 'app.py::h']);
  });
});

describe('a dynamic-language call does not bind across languages by name alone (change: add-ffi-boundary-edges, review round 2)', () => {
  it('TypeScript and Python calls stay external; C still binds a Go export by name', async () => {
    const r = await new CallGraphBuilder().build([
      { path: 'w/src/lib.rs', language: 'Rust', content: 'pub fn greet() {}\npub fn compute() {}\n' },
      { path: 'go/x.go', language: 'Go', content: 'package main\nimport "C"\n//export GoAdd\nfunc GoAdd() {}\n' },
      { path: 'web/a.js', language: 'JavaScript', content: "import { greet } from 'unrelated-pkg';\nexport function hello() { return greet(); }\n" },
      { path: 'py/m.py', language: 'Python', content: 'def run():\n    return compute()\n' },
      { path: 'c/m.c', language: 'C', content: 'void GoAdd(void);\nint main(void) { GoAdd(); return 0; }\n' },
      { path: 'web/b.ts', language: 'TypeScript', content: "export function local() {}\nexport function use() { return local(); }\n" },
    ]);
    const to = (caller: string) => r.edges.filter(e => e.callerId === caller).map(e => `${e.calleeId}:${e.confidence}`);
    expect(to('web/a.js::hello')).toEqual(['external::greet:external']);
    expect(to('py/m.py::run')).toEqual(['external::compute:external']);
    expect(to('c/m.c::main')).toContain('go/x.go::GoAdd:name_only');
    expect(to('web/b.ts::use')).toEqual(['web/b.ts::local:same_file']);
  });
});

describe("a property's getter and setter are two nodes, not one (issue #875)", () => {
  const build = async (path: string, language: string, content: string): Promise<Map<string, string>> => {
    const r = await new CallGraphBuilder().build([{ path, language, content }]);
    return new Map(Array.from(r.nodes.values()).map((n) => [n.id, n.signature ?? '']));
  };

  it('stores both TypeScript accessors under distinct ids', async () => {
    // Both built the id `o.ts::Both.w`, so the store kept whichever came LAST and the other
    // declaration was not in the graph at all. `ensureUniqueNodeIds` had read the collision as a
    // sibling collapse — which is right for an `export function` wrapper matched twice, and wrong
    // for two accessors, which are two declarations with two contracts.
    const got = await build('o.ts', 'TypeScript',
      'export class Both {\n  private n = 0;\n  get w(): number { return this.n; }\n  set w(x: number) { this.n = x; }\n}\n');
    expect(got.get('o.ts::Both.w#get')).toBe('get w(): number');
    // The one the store already kept kept the bare id: recorded anchors point at it, and today it
    // resolves to exactly this declaration.
    expect(got.get('o.ts::Both.w')).toBe('set w(x: number)');
  });

  it('stores both Python accessors under distinct ids', async () => {
    const got = await build('c.py', 'Python',
      'class Holder:\n    @property\n    def value(self) -> int:\n        return 1\n    @value.setter\n    def value(self, n: int) -> None:\n        pass\n');
    expect(got.get('c.py::Holder.value#get')).toBe('@property def value(self) -> int');
    expect(got.get('c.py::Holder.value')).toBe('@value.setter def value(self, n: int) -> None');
  });

  it('keeps the kind through modifiers and on static accessors', async () => {
    const stat = await build('st.ts', 'TypeScript',
      'export class S {\n  static get a(): number { return 1; }\n  static set a(v: number) {}\n}\n');
    expect([...stat.keys()].sort()).toEqual(['st.ts::S.a', 'st.ts::S.a#get']);
    const mod = await build('md.ts', 'TypeScript',
      'export class M {\n  public get b(): number { return 1; }\n  protected set b(v: number) {}\n}\n');
    expect([...mod.keys()].sort()).toEqual(['md.ts::M.b', 'md.ts::M.b#get']);
  });

  it('leaves a METHOD NAMED get or set alone', async () => {
    // `get(k: string)` is a method whose name is `get`; `get w(): number` is an accessor for `w`.
    // Reading the keyword without requiring whitespace and a name after it would have made these
    // two ordinary methods look like two accessors of nothing and re-keyed them for no reason.
    const got = await build('gm.ts', 'TypeScript',
      'export class G {\n  get(k: string): number { return 1; }\n  set(k: string, v: number): void {}\n}\n');
    expect([...got.keys()].sort()).toEqual(['gm.ts::G.get', 'gm.ts::G.set']);
  });

  it('leaves a lone accessor at its bare id', async () => {
    const got = await build('g.ts', 'TypeScript',
      'export class OnlyGet {\n  get only(): number { return 1; }\n}\n');
    expect([...got.keys()]).toEqual(['g.ts::OnlyGet.only']);
  });

  it('does not split two declarations of ONE name that are not an accessor pair', async () => {
    // Two getters of one name are a duplicate declaration, not a property's two halves. Splitting
    // them would invent two symbols where the source declares one name twice.
    const got = await build('d.ts', 'TypeScript',
      'export class D {\n  get w(): number { return 1; }\n  get w(): number { return 2; }\n}\n');
    expect([...got.keys()]).toEqual(['d.ts::D.w']);
  });
});

describe('a declaration whose name is not a bare identifier is still extracted (issue #876)', () => {
  const names = async (path: string, language: string, content: string): Promise<string[]> => {
    const r = await new CallGraphBuilder().build([{ path, language, content }]);
    return Array.from(r.nodes.values()).map((n) => n.name).sort();
  };
  const sigOf = async (path: string, language: string, content: string, name: string): Promise<string | undefined> => {
    const r = await new CallGraphBuilder().build([{ path, language, content }]);
    return Array.from(r.nodes.values()).find((n) => n.name === name)?.signature;
  };

  it('keeps Ruby setters and operator methods', async () => {
    // `name: (identifier)` alone. Ruby's grammar gives `def width=` a `setter` name and
    // `def []` / `def []=` an `operator` name, so all three were absent from the graph while the
    // file read as fully analyzed. A Ruby setter is ordinary public API.
    expect(await names('o.rb', 'Ruby',
      'class O\n  def width\n    @w\n  end\n  def width=(v)\n    @w = v\n  end\n  def [](k)\n    1\n  end\n  def []=(k, v)\n    @h[k] = v\n  end\nend\n',
    )).toEqual(['[]', '[]=', 'width', 'width=']);
    expect(await sigOf('o.rb', 'Ruby', 'class O\n  def width=(v)\n    @w = v\n  end\nend\n', 'width='))
      .toBe('def width=(v)');
  });

  it('keeps every C++ function whose return type carries a pointer or a reference', async () => {
    // The larger half of this issue, and the reason `T& operator=` was missing: the queries reached
    // the name only when `function_declarator` was the DIRECT declarator of the definition. It is
    // not whenever the return type carries a pointer or reference — `int& at()` parses as
    // `reference_declarator > function_declarator` — so EVERY pointer-returning and
    // reference-returning C++ function was absent from the graph, operators or not.
    expect(await names('r.cpp', 'C++',
      'int plainVal(int x) { return x; }\nint& plainRef(int& x) { return x; }\nint* plainPtr(int* x) { return x; }\nint&& plainRv(int&& x) { return 1; }\nstruct T {\n  int& memberRef() { return v; }\n  int v;\n};\n',
    )).toEqual(['memberRef', 'plainPtr', 'plainRef', 'plainRv', 'plainVal']);
  });

  it('keeps C++ operator methods', async () => {
    expect(await names('o.cpp', 'C++',
      'struct T {\n  T() = default;\n  T& operator=(const T& o) { return *this; }\n  bool operator==(const T& o) const { return true; }\n  void plain(int x) {}\n};\n',
    )).toEqual(['T', 'operator=', 'operator==', 'plain']);
  });

  it('attributes an out-of-class reference-returning method to its class', async () => {
    // The class was read from `fnNode.children`, so for `Bar& Bar::operator=` — where the
    // `function_declarator` sits inside a `reference_declarator` — the direct child search found
    // nothing and the method was attributed to no class.
    const r = await new CallGraphBuilder().build([{
      path: 'q.cpp', language: 'C++',
      content: 'struct Bar { int v; };\nBar& Bar::operator=(const Bar& o) { return *this; }\n',
    }]);
    const n = Array.from(r.nodes.values()).find((x) => x.name === 'operator=');
    expect(n?.className).toBe('Bar');
    expect(n?.id).toBe('q.cpp::Bar.operator=');
  });

  it('keeps a C# operator declaration', async () => {
    // `public static O operator +(O x, O y)` has no `name` field — the symbol is in the `operator`
    // field — so it matched no pattern. The node's name is the operator token; its signature
    // carries the whole declaration.
    expect(await names('o.cs', 'C#',
      'public class O {\n  public static O operator +(O x, O y) => x;\n  public void Plain(int x) {}\n}\n',
    )).toEqual(['+', 'Plain']);
    expect(await sigOf('o.cs', 'C#', 'public class O {\n  public static O operator +(O x, O y) => x;\n}\n', '+'))
      .toBe('public static O operator +(O x, O y)');
  });

  it('does not double-count a definition both routes can name', async () => {
    // The sweep over every `function_definition` runs LAST, and `seen` is keyed by the NAME node,
    // which both routes resolve to the same node. An ordinary function must stay one node.
    const r = await new CallGraphBuilder().build([{
      path: 'd.cpp', language: 'C++', content: 'int once(int x) { return x; }\n',
    }]);
    expect(Array.from(r.nodes.values()).filter((n) => n.name === 'once')).toHaveLength(1);
  });

  it('still skips an ALL_CAPS macro-shaped name', async () => {
    // The pre-existing macro guard must survive the new route.
    expect(await names('m.cpp', 'C++', 'int MACRO_LIKE(int x) { return x; }\nint ok(int x) { return x; }\n'))
      .toEqual(['ok']);
  });
});

describe('C#, Swift and Kotlin property accessors are function nodes (issue #911)', () => {
  const build = async (path: string, language: string, content: string): Promise<Map<string, string>> => {
    const r = await new CallGraphBuilder().build([{ path, language, content }]);
    return new Map(Array.from(r.nodes.values()).map((n) => [n.id, n.signature ?? '']));
  };

  // #875 settled the rule for the languages that already had accessors; these three followed the
  // same loss in three more languages. The accessor was absent from the graph ENTIRELY, so a
  // change to it read as no change at all — the one outcome the north star rules out.

  it('stores both C# property accessors under distinct ids', async () => {
    const got = await build('p.cs', 'C#',
      'class C {\n  public int Prop { get => v; set => v = value; }\n}\n');
    expect(got.get('p.cs::C.Prop#get')).toBe('get');
    expect(got.get('p.cs::C.Prop')).toBe('set');
  });

  it('stores both halves of a C# auto-property, which have no body at all', async () => {
    // `{ get; set; }` is the common C# shape. The keyword is followed by `;`, not by the
    // property's name, so the TypeScript rule (`get` then a NAME) never matched it.
    const got = await build('a.cs', 'C#', 'class C {\n  public int Auto { get; set; }\n}\n');
    expect([...got.keys()].sort()).toEqual(['a.cs::C.Auto', 'a.cs::C.Auto#get']);
  });

  it('names a C# indexer accessor, which has no name node at all', async () => {
    // `public int this[int i]` — `this` is an anonymous token, so no query can capture a name
    // and the whole indexer was missing from the graph.
    const got = await build('i.cs', 'C#',
      'class C {\n  public int this[int i] { get => 0; set { } }\n}\n');
    expect([...got.keys()].sort()).toEqual(['i.cs::C.this[]', 'i.cs::C.this[]#get']);
  });

  it('extracts a C# conversion operator, which names no method', async () => {
    const got = await build('c.cs', 'C#',
      'class C {\n  public static explicit operator int(C o) => 0;\n}\n');
    expect(got.get('c.cs::C.int')).toBe('public static explicit operator int(C o)');
  });

  it('stores both Swift computed-property accessors under distinct ids', async () => {
    // Swift has no single accessor node: it names them `computed_getter` / `computed_setter`,
    // and a setter may name its own parameter (`set(nv)`), so the keyword is followed by `(`.
    const got = await build('w.swift', 'Swift',
      'class C {\n  var w: Int { get { return 1 } set(nv) { v = nv } }\n}\n');
    expect(got.get('w.swift::C.w#get')).toBe('get');
    expect(got.get('w.swift::C.w')).toBe('set(nv)');
  });

  it('stores both Kotlin accessors, which are SIBLINGS of the property, not children', async () => {
    // This is why Kotlin needed a code hook rather than a query: `getter`/`setter` sit after the
    // `property_declaration` inside the class body, and a query cannot walk back to a sibling.
    const got = await build('w.kt', 'Kotlin',
      'class C {\n  var w: Int = 0\n    get() = field\n    set(value) { field = value }\n}\n');
    expect(got.get('w.kt::C.w#get')).toBe('get()');
    expect(got.get('w.kt::C.w')).toBe('set(value)');
  });

  it('walks back PAST the getter to name a Kotlin setter', async () => {
    // The setter's previous sibling is the GETTER, not the property — reading one sibling back
    // would have named the setter after whatever the getter is.
    const got = await build('o.kt', 'Kotlin',
      'class C {\n  val onlyGet: Int\n    get() = 7\n  fun plain() {}\n}\n');
    expect(got.get('o.kt::C.onlyGet')).toBe('get()');
    expect(got.has('o.kt::C.plain')).toBe(true);
  });

  it('leaves a METHOD NAMED get alone in all three languages', async () => {
    // The whole risk of reading the keyword without a following name: in these languages `get(k)`
    // IS an accessor, and in TypeScript the same text is a method called `get`. A method here
    // always carries `fun` / `func` / a return type first, which is what keeps the two apart.
    const cs = await build('m.cs', 'C#', 'class C {\n  int get(int k) { return k; }\n}\n');
    expect([...cs.keys()]).toEqual(['m.cs::C.get']);
    const sw = await build('m.swift', 'Swift', 'class C {\n  func get() {}\n}\n');
    expect([...sw.keys()]).toEqual(['m.swift::C.get']);
    const kt = await build('m.kt', 'Kotlin', 'class C {\n  fun get(k: Int) = k\n}\n');
    expect([...kt.keys()]).toEqual(['m.kt::C.get']);
  });

  it('still treats a TypeScript get(k) as a method, not an accessor', async () => {
    // The rule is now chosen by language. This is the regression guard for that: widening it for
    // everyone would have turned two ordinary TypeScript methods into two accessors of nothing.
    const got = await build('g.ts', 'TypeScript',
      'export class G {\n  get(k: string): number { return 1; }\n  set(k: string, v: number): void {}\n}\n');
    expect([...got.keys()].sort()).toEqual(['g.ts::G.get', 'g.ts::G.set']);
  });

  it('attributes a call made INSIDE an accessor, which was dropped entirely', async () => {
    // The larger loss behind this issue, and the one worth measuring: with no node for the
    // accessor there was no caller to attribute its calls to, so `findEnclosingFunction` found
    // nothing and every edge out of a property body was discarded. On `main` all three of these
    // files yield ZERO edges, and `Helper`/`helper` read as called by no one — so fan-in was
    // understated and a reachability or dead-code answer over these languages was simply wrong.
    const edges = async (path: string, language: string, content: string): Promise<string[]> => {
      const r = await new CallGraphBuilder().build([{ path, language, content }]);
      return r.edges
        .map((e) => `${r.nodes.get(e.callerId)?.name ?? '?'}\u2192${e.calleeName}`)
        .sort();
    };

    expect(await edges('e.cs', 'C#',
      'class C {\n  int Helper() { return 1; }\n'
      + '  public int Prop { get => Helper(); set => Sink(value); }\n'
      + '  void Sink(int x) {}\n}\n',
    )).toEqual(['Prop\u2192Helper', 'Prop\u2192Sink']);

    expect(await edges('e.kt', 'Kotlin',
      'class C {\n  fun helper(): Int = 1\n  var w: Int = 0\n'
      + '    get() = helper()\n    set(value) { sink(value) }\n  fun sink(x: Int) {}\n}\n',
    )).toEqual(['w\u2192helper', 'w\u2192sink']);

    expect(await edges('e.swift', 'Swift',
      'class C {\n  func helper() -> Int { return 1 }\n'
      + '  var w: Int { get { return helper() } set { sink(newValue) } }\n'
      + '  func sink(_ x: Int) {}\n}\n',
    )).toEqual(['w\u2192helper', 'w\u2192sink']);
  });

  it('does not name an accessor after a Kotlin destructuring property', async () => {
    // `val (a, b) = p` declares two names and no one accessor belongs to either, so naming it
    // after the first would invent a symbol the source does not have.
    const got = await build('d.kt', 'Kotlin',
      'class C {\n  val (a, b) = p\n    get() = field\n  fun plain() {}\n}\n');
    expect([...got.keys()]).toEqual(['d.kt::C.plain']);
  });
});
