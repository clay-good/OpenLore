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

  it('records a bare decorator as a call from the scope that defines the function (review round 3)', async () => {
    const b = await new CallGraphBuilder().build([{ path: 'deco.py', language: 'Python', content: [
      'def _unique(f):',               // 1
      '    return f',                  // 2
      '@_unique',                      // 3
      'def top():',                    // 4
      '    return 1',                  // 5
      'class K:',                      // 6
      '    @_unique',                  // 7
      '    def m(self):',              // 8
      '        @_unique',              // 9
      '        def inner():',          // 10
      '            return 2',          // 11
      '        return inner',          // 12
      '    @staticmethod',             // 13
      '    def s():',                  // 14
      '        return 3',              // 15
      '',
    ].join('\n') }]);
    const into = b.edges.filter(e => e.calleeId === 'deco.py::_unique').map(e => `${e.callerId}@${e.line}`).sort();
    expect(into).toEqual(['deco.py::<module>@3', 'deco.py::<module>@7', 'deco.py::K.m@9']);
    expect(b.edges.some(e => e.calleeName === 'staticmethod')).toBe(false);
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

describe('a name the file imports from elsewhere never binds to an in-repo namesake (review round 2)', () => {
  it('binds a package import to an external leaf and drops an aliased import whose namesake lives in another file', async () => {
    const b = await new CallGraphBuilder().build([
      { path: 'src/graphql.ts', language: 'TypeScript', content: 'export function parse() {\n  function expect(t: string) { return t; }\n  return expect("x");\n}\n' },
      { path: 'src/doctor.ts', language: 'TypeScript', content: 'function isAbsolute(p: string) { return p; }\nexport function check() { return isAbsolute("/"); }\n' },
      { path: 'src/paths.ts', language: 'TypeScript', content: "import { isAbsolute } from 'node:path';\nexport function abs(p: string) { return isAbsolute(p); }\n" },
      { path: 'src/term.ts', language: 'TypeScript', content: 'export function sanitize(s: string) { return s; }\n' },
      { path: 'src/telemetry.ts', language: 'TypeScript', content: 'function safe(s: string) { return s; }\nexport function report() { return safe("r"); }\n' },
      { path: 'src/a.test.ts', language: 'TypeScript', content: "import { expect, it } from 'vitest';\nit('x', () => { expect(1); });\n" },
      { path: 'src/cli.ts', language: 'TypeScript', content: "import { sanitize as safe } from './term.js';\nsafe('a');\nexport function run() { return safe('b'); }\n" },
    ]);
    const edges = b.edges.map(e => `${e.callerId} -> ${e.calleeId}`);
    expect(edges.filter(e => e.endsWith('src/graphql.ts::expect'))).toEqual(['src/graphql.ts::parse -> src/graphql.ts::expect']);
    expect(edges.filter(e => e.endsWith('src/doctor.ts::isAbsolute'))).toEqual(['src/doctor.ts::check -> src/doctor.ts::isAbsolute']);
    expect(edges.filter(e => e.endsWith('src/telemetry.ts::safe'))).toEqual(['src/telemetry.ts::report -> src/telemetry.ts::safe']);
  });
});

describe('a generator is a function, not module code (review round 2)', () => {
  it('gives calls inside a declared or assigned generator to the generator', async () => {
    const b = await new CallGraphBuilder().build([{ path: 'src/gen.ts', language: 'TypeScript', content: [
      'function reindent(s: string) { return s; }',
      'function* emit(x: string) { yield reindent(x); }',
      'const walk = function* (x: string) { yield reindent(x); };',
      'export async function* stream(x: string) { yield reindent(x); }',
      'exports.assigned = function* (x: string) { yield reindent(x); };',
      'class K { field = function* (x: string) { yield reindent(x); }; }',
      '',
    ].join('\n') }]);
    const callers = b.edges.filter(e => e.calleeId === 'src/gen.ts::reindent').map(e => e.callerId).sort();
    expect(callers).toEqual(['src/gen.ts::K.field', 'src/gen.ts::emit', 'src/gen.ts::exports.assigned', 'src/gen.ts::stream', 'src/gen.ts::walk']);
  });
});

describe('module code of another file is a real caller (review round 2)', () => {
  it('keeps a function called by its own module code an entry point, and not one called by another file', async () => {
    const b = await new CallGraphBuilder().build([
      { path: 'src/lib.ts', language: 'TypeScript', content: 'export function helper() { return 1; }\n' },
      { path: 'src/main.ts', language: 'TypeScript', content: "import { helper } from './lib.js';\nfunction main() { return 2; }\nhelper();\nmain();\n" },
    ]);
    const entries = b.entryPoints.map(n => n.id).sort();
    expect(entries).toContain('src/main.ts::main');
    expect(entries).not.toContain('src/lib.ts::helper');
  });
});

describe('an exported namesake still binds by name (review round 3)', () => {
  it('keeps the edge through an import-then-export barrel and through a bare workspace specifier', async () => {
    const b = await new CallGraphBuilder().build([
      { path: 'src/lib.ts', language: 'TypeScript', content: 'export function helper() { return 1; }\n' },
      { path: 'src/barrel.ts', language: 'TypeScript', content: "import { helper } from './lib.js';\nexport { helper };\n" },
      { path: 'src/use.ts', language: 'TypeScript', content: "import { helper } from './barrel.js';\nexport function run() { return helper(); }\n" },
      { path: 'packages/utils/src/index.ts', language: 'TypeScript', content: 'export function shared() { return 2; }\n' },
      { path: 'packages/web/src/use.ts', language: 'TypeScript', content: "import { shared } from '@org/utils';\nexport function page() { return shared(); }\n" },
    ]);
    const edges = b.edges.map(e => `${e.callerId} -> ${e.calleeId}`);
    expect(edges).toContain('src/use.ts::run -> src/lib.ts::helper');
    expect(edges).toContain('packages/web/src/use.ts::page -> packages/utils/src/index.ts::shared');
  });

  it('keeps a Python call through a package that re-imports the function', async () => {
    const b = await new CallGraphBuilder().build([
      { path: 'pkg/impl.py', language: 'Python', content: 'def helper():\n    return 1\n' },
      { path: 'pkg/__init__.py', language: 'Python', content: 'from .impl import helper\n' },
      { path: 'app.py', language: 'Python', content: 'from pkg import helper\n\ndef run():\n    return helper()\n' },
    ]);
    expect(b.edges.map(e => `${e.callerId} -> ${e.calleeId}`)).toContain('app.py::run -> pkg/impl.py::helper');
  });
});

describe('aliases and globals (review round 3)', () => {
  it('binds an aliased call to the function it names, and a global call never to a private namesake', async () => {
    const b = await new CallGraphBuilder().build([
      { path: 'src/misc.ts', language: 'TypeScript', content: 'export function sanitizeForTerminal(s: string) { return s; }\n' },
      { path: 'src/barrel.ts', language: 'TypeScript', content: "export { sanitizeForTerminal } from './misc.js';\n" },
      { path: 'src/telemetry.ts', language: 'TypeScript', content: 'function safe(s: string) { return s; }\nexport function report() { return safe("r"); }\n' },
      { path: 'src/a.ts', language: 'TypeScript', content: "import { sanitizeForTerminal as safe } from './misc.js';\nexport function run() { return safe('a'); }\n" },
      { path: 'src/b.ts', language: 'TypeScript', content: "import { sanitizeForTerminal as safe } from './barrel.js';\nexport function go() { return safe('b'); }\n" },
      { path: 'src/graphql.ts', language: 'TypeScript', content: 'export function parse() { function expect(t: string) { return t; } return expect("x"); }\n' },
      { path: 'src/g.test.ts', language: 'TypeScript', content: "it('x', () => { expect(1); });\n" },
    ]);
    const edges = b.edges.map(e => `${e.callerId} -> ${e.calleeId}`);
    expect(edges).toContain('src/a.ts::run -> src/misc.ts::sanitizeForTerminal');
    expect(edges).toContain('src/b.ts::go -> src/misc.ts::sanitizeForTerminal');
    expect(edges.filter(e => e.endsWith('::safe'))).toEqual(['src/telemetry.ts::report -> src/telemetry.ts::safe']);
    expect(edges.filter(e => e.startsWith('src/g.test.ts')).every(e => !e.includes('graphql'))).toBe(true);
  });
});

describe('alias order and incremental parity (review round 4)', () => {
  it('prefers the aliased source over a namesake of the local name, also beside a default import', async () => {
    const b = await new CallGraphBuilder().build([
      { path: 'src/x.ts', language: 'TypeScript', content: 'export function a() { return 1; }\nexport function b() { return 2; }\nexport default function d() { return 3; }\n' },
      { path: 'src/y.ts', language: 'TypeScript', content: 'export function c() { return 4; }\n' },
      { path: 'src/one.ts', language: 'TypeScript', content: "import { a as b } from './x.js';\nexport function go() { return b(); }\n" },
      { path: 'src/two.ts', language: 'TypeScript', content: "import d, { y as c } from './x.js';\nimport { a as c2 } from './x.js';\nexport function go2() { d(); return c2(); }\n" },
      { path: 'src/three.ts', language: 'TypeScript', content: "import { a as b } from './x.js';\nexport function go3() {\n  function b() { return 5; }\n  return b();\n}\n" },
    ]);
    const edges = b.edges.map(e => `${e.callerId} -> ${e.calleeId}`);
    expect(edges).toContain('src/one.ts::go -> src/x.ts::a');
    expect(edges).not.toContain('src/one.ts::go -> src/x.ts::b');
    expect(edges).toContain('src/two.ts::go2 -> src/x.ts::a');
    expect(edges.filter(e => e.startsWith('src/three.ts::go3 ->'))).not.toContain('src/three.ts::go3 -> src/x.ts::a');
  });

  it('binds a caller the same way whether the candidate file is rebuilt or only seeded', async () => {
    const files = [
      { path: 'src/lib.ts', language: 'TypeScript', content: 'function helper() { return 1; }\nexport function other() {\n  function local() { return 2; }\n  return helper() + local();\n}\n' },
      { path: 'src/app.ts', language: 'TypeScript', content: 'export function go() { return helper() + local(); }\n' },
    ];
    const full = await new CallGraphBuilder().build(files);
    const seeds = [...full.nodes.values()].filter(n => n.filePath === 'src/lib.ts');
    const sub = await new CallGraphBuilder().build([files[1]], undefined, undefined, seeds);
    const out = (g: typeof full) => g.edges.filter(e => e.callerId === 'src/app.ts::go').map(e => `${e.calleeId} ${e.confidence}`).sort();
    expect(out(sub)).toEqual(out(full));
    expect(out(full)).toEqual(['external::local external', 'src/lib.ts::helper name_only']);
  });
});

describe('an awaited generic call (review round 4)', () => {
  it('records await f<T>(x) and await this.m<T>(x), which parse with the await inside the callee', async () => {
    const b = await new CallGraphBuilder().build([{ path: 'src/j.ts', language: 'TypeScript', content: [
      'async function readJsonFile<T>(p: string): Promise<T> { return JSON.parse(p) as T; }',
      'class R {',
      '  async load<T>(p: string): Promise<T> { return readJsonFile<T>(p); }',
      '  async run() { return await this.load<string>("b"); }',
      '}',
      'export async function go() { return await readJsonFile<string>("a"); }',
      '',
    ].join('\n') }]);
    const into = (id: string) => b.edges.filter(e => e.calleeId === id).map(e => `${e.callerId}@${e.line}:${e.callType}`).sort();
    expect(into('src/j.ts::readJsonFile')).toEqual(['src/j.ts::R.load@3:direct', 'src/j.ts::go@6:awaited']);
    expect(into('src/j.ts::R.load')).toEqual(['src/j.ts::R.run@4:awaited']);
  });
});

describe('calls the ignore list or an alias used to drop (accuracy gate follow-up)', () => {
  it('keeps a bare call to an imported or own function named like a builtin, and still drops JSON.parse', async () => {
    const b = await new CallGraphBuilder().build([
      { path: 'src/format.ts', language: 'TypeScript', content: 'export function parse<T>(s: string): T { return s as T; }\n' },
      { path: 'src/main.ts', language: 'TypeScript', content: [
        "import { parse } from './format.js';",
        'function stringify(x: unknown) { return String(x); }',
        'export function run() {',
        "  const a = parse<{ w: number }>('x');",
        '  const b = JSON.parse(\'{}\');',
        '  return stringify(a) + b;',
        '}',
        '',
      ].join('\n') },
      { path: 'src/other.ts', language: 'TypeScript', content: "export function go() { return parse('x'); }\n" },
    ]);
    const edges = b.edges.map(e => `${e.callerId} -> ${e.calleeId}`);
    expect(edges).toContain('src/main.ts::run -> src/format.ts::parse');
    expect(edges).toContain('src/main.ts::run -> src/main.ts::stringify');
    // Only the bare, file-bound call is kept: `JSON.parse` and an unbound `parse` stay noise.
    expect(edges.filter(e => e.endsWith('::parse') || e.includes('JSON'))).toEqual(['src/main.ts::run -> src/format.ts::parse']);
  });

  it('drops a bare call whose statement also binds the name: a Promise executor parameter, a local, a catch parameter', async () => {
    const b = await new CallGraphBuilder().build([
      { path: 'src/guard.ts', language: 'TypeScript', content: [
        'export function reject(t: string) { return t; }',
        "export function run() { return reject('module'); }",
        'export function wait() {',
        "  reject('module');",
        '  return new Promise((_, reject) => { reject(1); });',
        '}',
        "export function local() { const resolve = (x: number) => x; return resolve(1); }",
        "export function caught() { try { return 1; } catch (reject) { return (reject as () => number)(); } }",
        'function resolve(x: number) { return x; }',
        '',
      ].join('\n') },
    ]);
    const edges = b.edges.filter(e => e.calleeId === 'src/guard.ts::reject' || e.calleeId === 'src/guard.ts::resolve').map(e => `${e.callerId}:${e.line}`);
    // `wait` also binds `reject`, so neither of its calls is kept: the rule is conservative.
    expect(edges).toEqual(['src/guard.ts::run:2']);
  });

  it('makes no edge for builtin-shaped calls the file does not bind to its own function (review round 1)', async () => {
    const b = await new CallGraphBuilder().build([
      { path: 'src/b.ts', language: 'TypeScript', content: 'export function parse(s: string) { return s; }\nexport function resolve(x: number) { return x; }\nexport function log(m: string) { return m; }\n' },
      { path: 'src/logger.ts', language: 'TypeScript', content: 'export const log = console.log.bind(console);\n' },
      { path: 'src/a.ts', language: 'TypeScript', content: [
        "import { log } from './logger.js';",
        'const parse = JSON.parse;',
        'let resolve!: (x: number) => void;',
        'export function g(s: string) { return parse(s); }',
        'export function done() { new Promise<number>(r => { resolve = r; }); resolve(1); log(\'x\'); }',
        'export function f(x: boolean) { if (x) { var join = String; } return join(1); }',
        'export function join(n: number) { return n; }',
        'export class A { log() { return 1; } m() { return log(\'x\'); } }',
        'export function h() { { function filter() { return 1; } } return filter(); }',
        'export function filter() { return 2; }',
        '',
      ].join('\n') },
    ]);
    const wrong = b.edges.filter(e => e.callerId.startsWith('src/a.ts') && !e.calleeId.startsWith('external::')).map(e => `${e.callerId} -> ${e.calleeId}`);
    expect(wrong).toEqual([]);
  });

  it('never binds to a function nested in another, nor a default import by its local name (review round 3)', async () => {
    const b = await new CallGraphBuilder().build([
      { path: 'src/p.ts', language: 'TypeScript', content: 'export function parse(s: string) { return s; }\nexport default function parseAll(s: string) { return s; }\n' },
      { path: 'src/a.ts', language: 'TypeScript', content: "import parse from './p.js';\nexport function run() { return parse('y'); }\n" },
      { path: 'src/n.ts', language: 'TypeScript', content: [
        'export function parse(s: string) { return s; }',
        'export function helper() { function parse(s: string) { return s + 1; } return parse("x"); }',
        'export function run2() { return parse("y"); }',
        '',
      ].join('\n') },
    ]);
    const edges = b.edges.map(e => `${e.callerId} -> ${e.calleeId}`);
    expect(edges.filter(e => e.startsWith('src/a.ts::run ->') && !e.includes('external::'))).toEqual([]);
    // The resolver prefers the nested namesake here, so the kept call is dropped: a missed edge, not a wrong one.
    expect(edges.filter(e => e.startsWith('src/n.ts::run2 ->') && e.includes('helper'))).toEqual([]);
  });

  it('a Python alias binds only through its imported file, and only at module level (review round 1)', async () => {
    const b = await new CallGraphBuilder().build([
      { path: 'pkg/__init__.py', language: 'Python', content: '' },
      { path: 'pkg/util.py', language: 'Python', content: 'def helper():\n    return 1\n' },
      { path: 'other/z.py', language: 'Python', content: 'def util():\n    return 1\n' },
      { path: 'lib/b.py', language: 'Python', content: 'def f():\n    return 1\n' },
      { path: 'pkg/c.py', language: 'Python', content: 'def f():\n    return 2\n' },
      { path: 'pkg/a.py', language: 'Python', content: [
        'from . import util as u',
        'from .missing import f as g',
        'def main():',
        '    u()',
        '    return g()',
        'def one():',
        '    from .c import f as run',
        '    return run()',
        'def two(run):',
        '    return run()',
        '',
      ].join('\n') },
    ]);
    const edges = b.edges.filter(e => e.callerId.startsWith('pkg/a.py')).map(e => `${e.callerId} -> ${e.calleeId}`);
    expect(edges.filter(e => !e.includes('external::'))).toEqual([]);
  });

  it('binds a Python call through a renamed import to the function it names, not a namesake', async () => {
    const b = await new CallGraphBuilder().build([
      { path: 'pkg/__init__.py', language: 'Python', content: '' },
      { path: 'pkg/core.py', language: 'Python', content: 'def public_target(x):\n    return x\n\ndef bump(x):\n    return x + 1\n' },
      { path: 'pkg/cli.py', language: 'Python', content: 'from .core import public_target as bump\n\ndef main():\n    return bump(1)\n' },
    ]);
    const edges = b.edges.filter(e => e.callerId === 'pkg/cli.py::main').map(e => e.calleeId);
    expect(edges).toEqual(['pkg/core.py::public_target']);
  });
});
