/**
 * change: record-every-call-site — calls made outside named functions, and Python private functions.
 */
import { describe, it, expect } from 'vitest';
import { CallGraphBuilder } from './call-graph.js';

describe('Python private and dunder functions are nodes (change: record-every-call-site)', () => {
  it('records a private function in the middle of a chain, and both calls', async () => {
    const b = await new CallGraphBuilder().build([{ path: 'lib.py', language: 'Python', content: [
      'def public_target(x):',
      '    return x',
      '',
      'def _private_caller(x):',
      '    return public_target(x)',
      '',
      'def entry(x):',
      '    return _private_caller(x)',
      '',
      '',
    ].join('\n') }]);
    const ids = [...b.nodes.values()].filter(n => !n.isExternal).map(n => n.id).sort();
    expect(ids).toEqual(['lib.py::_private_caller', 'lib.py::entry', 'lib.py::public_target']);
    const edges = b.edges.map(e => `${e.callerId} -> ${e.calleeId}`).sort();
    expect(edges).toEqual(['lib.py::_private_caller -> lib.py::public_target', 'lib.py::entry -> lib.py::_private_caller']);
  });

  it('gives a decorator call and a default value to the scope that defines the function, not to the function (review round 2)', async () => {
    const b = await new CallGraphBuilder().build([{ path: 'plug.py', language: 'Python', content: [
      'def _register(name):',          // 1
      '    return lambda f: f',        // 2
      'def _make_default():',          // 3
      '    return 1',                  // 4
      'def _inner_default():',         // 5
      '    return 2',                  // 6
      '@_register("p")',               // 7
      'def plugin(x=_make_default()):',// 8
      '    def nested(y=_inner_default()):', // 9
      '        return y',              // 10
      '    return _make_default()',    // 11
      '',
    ].join('\n') }]);
    const into = (callee: string) => b.edges.filter(e => e.calleeId === `plug.py::${callee}`).map(e => `${e.callerId}@${e.line}`).sort();
    expect(into('_register')).toEqual(['plug.py::<module>@7']);
    expect(into('_make_default')).toEqual(['plug.py::<module>@8', 'plug.py::plugin@11']);
    expect(into('_inner_default')).toEqual(['plug.py::plugin@9']);
  });

  it('records __call__ and __eq__ methods', async () => {
    const b = await new CallGraphBuilder().build([{ path: 'op.py', language: 'Python', content: [
      'class Op:',
      '    def __call__(self, x):',
      '        return x',
      '    def __eq__(self, other):',
      '        return self is other',
      '',
    ].join('\n') }]);
    const ids = [...b.nodes.values()].filter(n => !n.isExternal).map(n => n.id).sort();
    expect(ids).toEqual(['op.py::Op.__call__', 'op.py::Op.__eq__']);
  });
});

describe('calls outside named functions get the module caller (change: record-every-call-site)', () => {
  const graph = (files: Array<{ path: string; content: string; language?: string }>) =>
    new CallGraphBuilder().build(files.map(f => ({ language: 'TypeScript', ...f })));

  it('records every call in a module-level array, each at its line', async () => {
    const rules = `const presence = (s: unknown) => s;\nexport const RULES = [\n${Array.from({ length: 40 }, (_, i) => `  presence({ id: ${i} }),`).join('\n')}\n];\n`;
    const b = await graph([{ path: 'src/rules.ts', content: rules }]);
    const into = b.edges.filter(e => e.calleeId === 'src/rules.ts::presence');
    expect(into).toHaveLength(40);
    expect(new Set(into.map(e => e.callerId))).toEqual(new Set(['src/rules.ts::<module>']));
    expect(into.map(e => e.line)).toEqual(Array.from({ length: 40 }, (_, i) => i + 3));
    const mod = b.nodes.get('src/rules.ts::<module>')!;
    expect(mod).toMatchObject({ isModule: true, name: '<module>', filePath: 'src/rules.ts', startIndex: 0, endIndex: 0 });
    // No span, so no lines: line 1–1 would make it the function at the top of the file (review round 1).
    expect(mod.startLine).toBeUndefined();
    expect(mod.endLine).toBeUndefined();
  });

  it('records a top-level call, a constructor, and a call in an anonymous .action() callback', async () => {
    const b = await graph([
      { path: 'src/update.ts', content: 'export function runUpdate() {}\nexport class Store {}\n' },
      { path: 'src/cli.ts', content: "import { runUpdate, Store } from './update';\nrunUpdate();\nconst s = new Store();\nprogram.command('up').action(async () => {\n  await runUpdate();\n});\n" },
    ]);
    const from = b.edges.filter(e => e.callerId === 'src/cli.ts::<module>').map(e => `${e.calleeId}@${e.line}`).sort();
    expect(from).toContain('src/update.ts::runUpdate@2');
    expect(from).toContain('src/update.ts::runUpdate@5');
  });

  it('records a module-level Python call', async () => {
    const b = await graph([{ path: 'app.py', language: 'Python', content: 'def setup():\n    pass\n\nsetup()\n' }]);
    expect(b.edges.filter(e => e.calleeId === 'app.py::setup').map(e => `${e.callerId}@${e.line}`)).toEqual(['app.py::<module>@4']);
  });

  it('adds no module caller to a file whose calls are all inside functions, and changes no other id', async () => {
    const src = 'export function a() { b(); }\nfunction b() {}\n';
    const b = await graph([{ path: 'src/x.ts', content: src }]);
    expect([...b.nodes.keys()].filter(id => !id.startsWith('external::')).sort()).toEqual(['src/x.ts::a', 'src/x.ts::b']);
  });

  it('keeps the ids of two same-named top-level functions when a module call is added', async () => {
    const dup = 'export function dup() { return 1; }\nexport function dup2() { return dup(); }\nfunction dup() { return 2; }\n';
    const ids = async (src: string) => [...(await graph([{ path: 'src/d.ts', content: src }])).nodes.keys()]
      .filter(id => !id.startsWith('external::') && !id.endsWith('::<module>')).sort();
    // Two same-named top-level functions share one id today; module calls must not change that.
    const before = await ids(dup);
    expect(before).toEqual(['src/d.ts::dup', 'src/d.ts::dup2']);
    expect(await ids(`${dup}dup();\nconst X = [dup2()];\n`)).toEqual(before);
  });

  it('binds no `this` call to module code: `this` there names no instance (review round 2)', async () => {
    const b = await graph([
      { path: 'src/a.ts', content: 'export class A {\n  x = this.helper();\n  static y = this.make();\n  helper() {}\n  static make() {}\n}\nthis.go();\n' },
      { path: 'src/b.ts', content: 'export class B {\n  helper() {}\n  make() {}\n}\nexport function go() {}\n' },
    ]);
    expect(b.edges.filter(e => e.callerId === 'src/a.ts::<module>')).toEqual([]);
  });

  it('marks the module caller of a test file as a test', async () => {
    const b = await graph([
      { path: 'src/m.ts', content: 'export function m() {}\n' },
      { path: 'src/m.test.ts', content: "import { m } from './m';\nm();\n" },
    ]);
    expect(b.nodes.get('src/m.test.ts::<module>')?.isTest).toBe(true);
  });
});
