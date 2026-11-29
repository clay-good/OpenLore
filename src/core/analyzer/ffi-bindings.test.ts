import { describe, it, expect } from 'vitest';
import { CallGraphBuilder, dispatchFileExtract } from './call-graph.js';
import { buildFfiReport, crateOf, joinFfiEdges, napiCamelCase, parseFfiReport, type FfiBindingFact, type FfiJoinContext } from './ffi-bindings.js';

const facts = async (path: string, language: string, content: string) => (await dispatchFileExtract({ path, language, content }))?.ffi;
const bound = async (path: string, language: string, content: string) =>
  ((await facts(path, language, content))?.bindings ?? []).map(b => [b.kind, b.boundName, b.nodeId, ...(b.member ? [b.className] : [])]);
const ffiEdges = async (files: Array<{ path: string; language: string; content: string }>) =>
  (await new CallGraphBuilder().build(files)).edges.filter(e => e.synthesizedBy?.startsWith('ffi-')).map(e => `${e.callerId}>${e.calleeId}`);

describe('binding sites (one fixture per kind)', () => {
  it('napi-rs: camelCase by default, js_name when given; constructors and getters are not calls', async () => {
    expect(await bound('native/src/lib.rs', 'Rust', [
      '#[napi]', 'pub fn add_numbers(a: i32) -> i32 { a }',
      '#[napi(js_name = "sumAll")]', 'pub fn sum(a: i32) -> i32 { a }',
      'fn not_bound() {}',
      '#[napi(js_name = "JsCounter")]', 'pub struct Counter {}',
      '#[napi]', 'impl Counter {',
      '  #[napi(constructor)]', '  pub fn new() -> Self { Counter {} }',
      '  #[napi]', '  pub fn bump_by(&mut self) {}',
      '  #[napi(getter)]', '  pub fn value(&self) -> u32 { 0 }',
      '  pub fn internal(&self) {}',
      '}',
    ].join('\n'))).toEqual([
      ['napi', 'addNumbers', 'native/src/lib.rs::add_numbers'],
      ['napi', 'sumAll', 'native/src/lib.rs::sum'],
      ['napi', 'bumpBy', 'native/src/lib.rs::Counter.bump_by', 'JsCounter'],
    ]);
  });

  it('napi-rs camelCase follows convert_case (review round 1)', () => {
    expect(napiCamelCase('add_numbers')).toBe('addNumbers');
    expect(napiCamelCase('_private_thing')).toBe('privateThing');
    expect(napiCamelCase('to_2d')).toBe('to2D');
    expect(napiCamelCase('base64decode')).toBe('base64Decode');
    expect(napiCamelCase('getHTTPStatus')).toBe('getHttpStatus');
    expect(napiCamelCase('r#match')).toBe('match');
  });

  it('wasm-bindgen: the ident as written, js_name quoted or not; pub methods under js_class; extern blocks are imports', async () => {
    expect(await bound('w/src/lib.rs', 'Rust', [
      'use wasm_bindgen::prelude::*;',
      '#[wasm_bindgen]', 'extern "C" { fn alert(s: &str); }',
      '#[wasm_bindgen]', 'pub fn greet_user(name: &str) {}',
      '#[wasm_bindgen(js_name = parseDoc)]', 'pub fn parse_doc() {}',
      '#[wasm_bindgen(js_name = "renderAll")]', 'pub fn render_all() {}',
      '#[wasm_bindgen(js_class = "Thing")]', 'impl RThing {',
      '  #[wasm_bindgen(constructor)]', '  pub fn new() -> RThing { RThing }',
      '  pub fn draw_frame(&self) {}',
      '  #[wasm_bindgen(skip)]', '  pub fn hidden(&self) {}',
      '  fn private_helper(&self) {}',
      '  pub(crate) fn crate_only(&self) {}',
      '}',
    ].join('\n'))).toEqual([
      ['wasm-bindgen', 'greet_user', 'w/src/lib.rs::greet_user'],
      ['wasm-bindgen', 'parseDoc', 'w/src/lib.rs::parse_doc'],
      ['wasm-bindgen', 'renderAll', 'w/src/lib.rs::render_all'],
      ['wasm-bindgen', 'draw_frame', 'w/src/lib.rs::RThing.draw_frame', 'Thing'],
    ]);
  });

  it('pyo3: names, cfg_attr, a pymodule body, pyclass renames; a signature default is not the name (review round 1)', async () => {
    const f = await facts('py/src/lib.rs', 'Rust', [
      '#[pyfunction]', 'fn compute(x: i64) -> i64 { x }',
      '#[pyfunction(name = "fast_sum")]', 'fn sum_impl() {}',
      '#[pyfunction(signature = (a, name = "bob"))]', 'fn greet(a: i32, name: &str) {}',
      '#[pyfunction]', '#[pyo3(name = "renamed", signature = (x = "q"))]', 'fn original(x: &str) {}',
      '#[cfg_attr(feature = "python", pyfunction)]', 'fn gated() {}',
      '#[pyclass(name = "PyCounter")]', 'struct Counter {}',
      '#[pymethods]', 'impl Counter {',
      '  #[new]', '  fn new() -> Self { Counter {} }',
      '  #[getter]', '  fn value(&self) -> u32 { 0 }',
      '  #[pyo3(name = "inc")]', '  fn increment(&mut self) {}',
      '}',
      '#[pymodule]', 'fn native(m: &Bound<PyModule>) -> PyResult<()> {',
      '  #[pyfunction]', '  fn inner_fn() {}',
      '  Ok(())', '}',
    ].join('\n'));
    expect(f?.bindings.map(b => [b.boundName, b.nodeId.split('::')[1], b.className ?? ''])).toEqual([
      ['compute', 'compute', ''],
      ['fast_sum', 'sum_impl', ''],
      ['greet', 'greet', ''],
      ['renamed', 'original', ''],
      ['gated', 'gated', ''],
      ['inc', 'Counter.increment', 'PyCounter'],
      ['native', 'native', ''],
      ['inner_fn', 'inner_fn', ''],
    ]);
    // The module's init function is a binding Python's import machinery calls, never a call by name.
    expect(f?.bindings.filter(b => b.moduleEntry).map(b => b.nodeId.split('::')[1])).toEqual(['native']);
    expect(f?.pyModules).toEqual(['native']);
    expect(f?.bindings.every(b => b.crate === 'py')).toBe(true);
  });

  it('cgo: //export as part of the doc comment, naming the function itself (review round 1)', async () => {
    expect(await bound('go/main.go', 'Go', [
      'package main', 'import "C"',
      '//export AddInts', 'func AddInts(a, b C.int) C.int { return a + b }',
      '//export Shutdown', '// with a note between', 'func Shutdown() {}',
      '//export Blank', '', 'func Blank() {}',
      '//export Other', 'func notOther() {}',
    ].join('\n'))).toEqual([
      ['cgo', 'AddInts', 'go/main.go::AddInts'],
      ['cgo', 'Shutdown', 'go/main.go::Shutdown'],
    ]);
  });

  it('records C-ABI exports and nothing for a file without binding attributes', async () => {
    const f = await facts('n/src/lib.rs', 'Rust', '#[no_mangle]\npub extern "C" fn plugin_entry() {}\n#[unsafe(no_mangle)]\npub extern "C" fn other_entry() {}\npub fn plain() {}\n');
    expect(f?.abiExports).toEqual(['n/src/lib.rs::plugin_entry', 'n/src/lib.rs::other_entry']);
    expect(await facts('src/lib.rs', 'Rust', '#[derive(Debug)]\npub struct X;\npub fn plain() {}\n')).toBeUndefined();
  });

  it('a crate is the directory above src/', () => {
    expect(crateOf('native/src/lib.rs')).toBe('native');
    expect(crateOf('crates/a/src/x/y.rs')).toBe('crates/a');
    expect(crateOf('src/lib.rs')).toBe('');
    expect(crateOf('main.go')).toBe('');
  });
});

describe('computed foreign names: counted, never a fact', () => {
  it('dlsym or GetProcAddress with a computed name is a site; a literal name is not', async () => {
    const c = await facts('m.c', 'C', '#include <dlfcn.h>\nvoid f(void* h, const char* n) {\n  dlsym(h, n);\n  dlsym(h, "known_symbol");\n}\n');
    expect(c).toEqual({ bindings: [], unresolved: [{ kind: 'dlsym', line: 3 }] });
    const cpp = await facts('m.cpp', 'C++', 'void g(HMODULE m, std::string n) { auto p = GetProcAddress(m, n.c_str()); }\n');
    expect(cpp?.unresolved).toEqual([{ kind: 'dlsym', line: 1 }]);
  });

  it('getattr on a ctypes library, plain or on self, with a computed name is a site; on anything else it is not', async () => {
    const py = await facts('m.py', 'Python', [
      'import ctypes', 'lib = ctypes.CDLL("./libx.so")', 'other = object()',
      'class W:', '    def __init__(self):', '        self.lib = ctypes.cdll.LoadLibrary("x")',
      '    def call(self, n):', '        getattr(self.lib, n)()',
      'def f(name):', '    getattr(lib, name)()', '    getattr(lib, "known")()', '    getattr(other, name)()',
      // An f-string is computed (review round 3); a raw or byte string is not.
      '    getattr(lib, f"op_{name}")()', "    getattr(lib, rf'op_{name}')()", '    getattr(lib, r"op_x")()',
    ].join('\n'));
    expect(py?.unresolved).toEqual([{ kind: 'ctypes-getattr', line: 8 }, { kind: 'ctypes-getattr', line: 10 }, { kind: 'ctypes-getattr', line: 13 }, { kind: 'ctypes-getattr', line: 14 }]);
  });
});

describe('the join needs import evidence (review round 1)', () => {
  const NAPI = { path: 'native/src/lib.rs', language: 'Rust', content: '#[napi]\npub fn add_numbers(a: i32) -> i32 { a }\n#[napi]\npub fn run_job() {}\n' };
  // Renamed, so no in-repo function shares the Python name and every call is left external for the join.
  const PYO3 = { path: 'pyext/src/lib.rs', language: 'Rust', content: '#[pymodule]\nfn native(m: &Bound<PyModule>) -> PyResult<()> { Ok(()) }\n#[pyfunction(name = "compute")]\nfn compute_impl(x: i64) -> i64 { x }\n' };

  it('a name imported from the crate joins, bare or namespaced', async () => {
    expect(await ffiEdges([NAPI,
      { path: 'src/a.ts', language: 'TypeScript', content: "import { addNumbers } from '../native';\nexport function a() { return addNumbers(1); }\n" },
      { path: 'src/b.ts', language: 'TypeScript', content: "import * as native from '../native/index';\nexport function b() { return native.addNumbers(1); }\n" },
    ])).toEqual(['src/a.ts::a>native/src/lib.rs::add_numbers', 'src/b.ts::b>native/src/lib.rs::add_numbers']);
  });

  it('a package, another path in the crate, or an unrelated receiver does not join (review round 2)', async () => {
    const CORE = { path: 'crates/core/src/lib.rs', language: 'Rust', content: '#[napi]\npub fn create_app() {}\n' };
    expect(await ffiEdges([NAPI, CORE,
      // A package is never evidence: `@acme/native` or `@nestjs/core` may be any package.
      { path: 'src/a.ts', language: 'TypeScript', content: "import { addNumbers } from '@acme/native';\nexport function a() { return addNumbers(1); }\n" },
      { path: 'src/n.ts', language: 'TypeScript', content: "import { createApp } from '@nestjs/core';\nexport function n() { return createApp(); }\n" },
      // A TS file in the crate that does not define the name: not the binding.
      { path: 'native/src/helper.ts', language: 'TypeScript', content: "import { addNumbers } from './other';\nexport function h() { return addNumbers(1); }\n" },
      { path: 'src/b.ts', language: 'TypeScript', content: "import { runJob } from 'some-queue';\nexport function b() { return runJob(); }\n" },
      { path: 'src/c.ts', language: 'TypeScript', content: 'export function c(x: any) { return x.addNumbers(1); }\n' },
      { path: 'src/d.ts', language: 'TypeScript', content: 'export function d() { return addNumbers(1); }\n' },
    ])).toEqual([]);
  });

  it('Python joins only through the crate\'s #[pymodule], never through an arbitrary receiver', async () => {
    expect(await ffiEdges([PYO3,
      { path: 'app/a.py', language: 'Python', content: 'import native\ndef a():\n    return native.compute(1)\n' },
      { path: 'app/b.py', language: 'Python', content: 'from native import compute\ndef b():\n    return compute(1)\n' },
      { path: 'app/c.py', language: 'Python', content: 'import numpy as np\ndef c(x, df):\n    x.compute()\n    df.compute()\n    return np.compute(1)\n' },
      // A dotted module whose last segment is the pymodule name may be any package's (review round 2).
      { path: 'app/d.py', language: 'Python', content: 'import other.pkg.native as n\ndef d():\n    return n.compute(1)\n' },
    ])).toEqual(['app/a.py::a>pyext/src/lib.rs::compute_impl', 'app/b.py::b>pyext/src/lib.rs::compute_impl']);
  });
});

describe('the join (unit)', () => {
  const nodes = new Map([
    ['src/app.ts::run', { id: 'src/app.ts::run', name: 'run', language: 'TypeScript' }],
    ['external::addNumbers', { id: 'external::addNumbers', name: 'addNumbers', language: 'unknown', isExternal: true, externalKind: 'unknown' }],
    ['external::console.log', { id: 'external::console.log', name: 'console.log', language: 'unknown', isExternal: true, externalKind: 'stdlib' }],
    ['external::A.newThing', { id: 'external::A.newThing', name: 'A.newThing', language: 'unknown', isExternal: true, externalKind: 'unknown' }],
    ['external::B.newThing', { id: 'external::B.newThing', name: 'B.newThing', language: 'unknown', isExternal: true, externalKind: 'unknown' }],
  ]);
  const edge = (calleeId: string, calleeName: string) => ({ callerId: 'src/app.ts::run', calleeId, calleeName, line: 1, confidence: 'external', kind: 'calls' });
  const napi = (boundName: string, nodeId: string, crate = 'native', member?: string): FfiBindingFact => ({ kind: 'napi', boundName, nodeId, line: 1, crate, ...(member ? { member: true as const, className: member } : {}) });
  const ctx = (imports: Record<string, string>): FfiJoinContext => ({
    importOf: (_f, name) => (imports[name] !== undefined ? { kind: 'path', value: imports[name] } : undefined),
    pyModulesByCrate: new Map(),
  });

  it('two bindings in the imported crate with the name join nothing and are disclosed', () => {
    const r = joinFfiEdges([edge('external::addNumbers', 'addNumbers')], id => nodes.get(id),
      [napi('addNumbers', 'native/src/a.rs::add_numbers'), napi('addNumbers', 'native/src/b.rs::add')], ctx({ addNumbers: 'native' }));
    expect(r.added).toEqual([]);
    expect(r.ambiguous[0].candidateIds).toEqual(['native/src/a.rs::add_numbers', 'native/src/b.rs::add']);
  });

  it('a standard-library leaf never joins, even when imported', () => {
    expect(joinFfiEdges([edge('external::console.log', 'log')], id => nodes.get(id), [napi('log', 'native/src/lib.rs::log')], ctx({ console: 'native' })).added).toEqual([]);
  });

  it('two calls on one line to methods of two classes both join (review round 1)', () => {
    const r = joinFfiEdges([edge('external::A.newThing', 'newThing'), edge('external::B.newThing', 'newThing')], id => nodes.get(id),
      [napi('newThing', 'native/src/lib.rs::A.new_thing', 'native', 'A'), napi('newThing', 'native/src/lib.rs::B.new_thing', 'native', 'B')],
      ctx({ A: 'native', B: 'native' }));
    expect(r.added.map(e => e.calleeId)).toEqual(['native/src/lib.rs::A.new_thing', 'native/src/lib.rs::B.new_thing']);
  });

  it('a crate at the repository root is reached only through its generated files', () => {
    const root = napi('addNumbers', 'src/lib.rs::add_numbers', '');
    const r = (path: string) => joinFfiEdges([edge('external::addNumbers', 'addNumbers')], id => nodes.get(id), [root], ctx({ addNumbers: path })).added.length;
    expect(r('index')).toBe(1);
    expect(r('my_crate.node')).toBe(1);
    expect(r('src/helpers')).toBe(0);
    // Each tool's own output only, directly in the crate directory (review round 3).
    expect(r('pkg/my_crate')).toBe(0);
    expect(r('build/Release/cpp_addon.node')).toBe(0);
    const wasm: FfiBindingFact = { ...root, kind: 'wasm-bindgen' };
    const w = (path: string) => joinFfiEdges([edge('external::addNumbers', 'addNumbers')], id => nodes.get(id), [wasm], ctx({ addNumbers: path })).added.length;
    expect(w('pkg/my_crate')).toBe(1);
    expect(w('index')).toBe(0);
    expect(w('my_crate.node')).toBe(0);
  });

  it('cgo bindings are not joined: a C call to the export resolves by name', () => {
    const cgo: FfiBindingFact = { kind: 'cgo', boundName: 'addNumbers', nodeId: 'go/x.go::addNumbers', line: 1, crate: 'go' };
    expect(joinFfiEdges([edge('external::addNumbers', 'addNumbers')], id => nodes.get(id), [cgo], ctx({ addNumbers: 'go' })).added).toEqual([]);
  });
});

describe('the report', () => {
  it('round-trips, is written even when empty, and refuses a foreign shape', () => {
    const r = buildFfiReport(new Map([['b.rs', { bindings: [{ kind: 'napi' as const, boundName: 'x', nodeId: 'b.rs::x', line: 1, crate: '' }], unresolved: [] }], ['a.c', { bindings: [], unresolved: [{ kind: 'dlsym' as const, line: 3 }] }]]));
    expect(r.files.map(f => f.file)).toEqual(['a.c', 'b.rs']);
    expect(parseFfiReport(JSON.stringify(r))).toEqual(r);
    expect(parseFfiReport(JSON.stringify({ ...r, version: 1 }))).toBeUndefined();
    expect(parseFfiReport(JSON.stringify({ version: 2, files: [{ file: 'a', bindings: [{ kind: 'jni', boundName: 'x', nodeId: 'a::x', line: 1, crate: '' }], unresolved: [] }] }))).toBeUndefined();
    expect(buildFfiReport(new Map())).toEqual({ version: 2, files: [] });
  });
});
