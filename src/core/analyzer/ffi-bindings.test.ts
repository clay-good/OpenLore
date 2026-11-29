import { describe, it, expect } from 'vitest';
import { dispatchFileExtract } from './call-graph.js';
import { joinFfiEdges, napiCamelCase, parseFfiReport, buildFfiReport, type FfiBindingFact } from './ffi-bindings.js';

const facts = async (path: string, language: string, content: string) => (await dispatchFileExtract({ path, language, content }))?.ffi;
const bound = async (path: string, language: string, content: string) =>
  ((await facts(path, language, content))?.bindings ?? []).map(b => [b.kind, b.boundName, b.nodeId, ...(b.member ? [b.className] : [])]);

describe('binding sites (one fixture per kind)', () => {
  it('napi-rs: camelCase by default, js_name when given; constructors and getters are not calls', async () => {
    expect(await bound('src/lib.rs', 'Rust', [
      '#[napi]', 'pub fn add_numbers(a: i32) -> i32 { a }',
      '#[napi(js_name = "sumAll")]', 'pub fn sum(a: i32) -> i32 { a }',
      'fn not_bound() {}',
      '#[napi]', 'impl Counter {',
      '  #[napi(constructor)]', '  pub fn new() -> Self { Counter }',
      '  #[napi]', '  pub fn bump_by(&mut self) {}',
      '  #[napi(getter)]', '  pub fn value(&self) -> u32 { 0 }',
      '  pub fn internal(&self) {}',
      '}',
    ].join('\n'))).toEqual([
      ['napi', 'addNumbers', 'src/lib.rs::add_numbers'],
      ['napi', 'sumAll', 'src/lib.rs::sum'],
      ['napi', 'bumpBy', 'src/lib.rs::Counter.bump_by', 'Counter'],
    ]);
  });

  it('wasm-bindgen: the ident as written, js_name when given; every pub method of a bound impl', async () => {
    expect(await bound('src/lib.rs', 'Rust', [
      'use wasm_bindgen::prelude::*;',
      '#[wasm_bindgen]', 'pub fn greet_user(name: &str) {}',
      '#[wasm_bindgen(js_name = parseDoc)]', 'pub fn parse_doc() {}',
      '#[wasm_bindgen(js_name = "renderAll")]', 'pub fn render_all() {}',
      '#[wasm_bindgen]', 'impl Scene {',
      '  #[wasm_bindgen(constructor)]', '  pub fn new() -> Scene { Scene }',
      '  pub fn draw_frame(&self) {}',
      '  fn private_helper(&self) {}',
      '}',
    ].join('\n'))).toEqual([
      ['wasm-bindgen', 'greet_user', 'src/lib.rs::greet_user'],
      ['wasm-bindgen', 'parseDoc', 'src/lib.rs::parse_doc'],
      ['wasm-bindgen', 'renderAll', 'src/lib.rs::render_all'],
      ['wasm-bindgen', 'draw_frame', 'src/lib.rs::Scene.draw_frame', 'Scene'],
    ]);
  });

  it('pyo3: #[pyfunction] with name overrides, and #[pymethods] without constructors or properties', async () => {
    expect(await bound('src/lib.rs', 'Rust', [
      '#[pyfunction]', 'fn compute(x: i64) -> i64 { x }',
      '#[pyfunction(name = "fast_sum")]', 'fn sum_impl() {}',
      '#[pyfunction]', '#[pyo3(name = "renamed")]', 'fn original() {}',
      'mod inner {', '  #[pyo3::pyfunction]', '  fn nested_fn() {}', '}',
      '#[pymethods]', 'impl Counter {',
      '  #[new]', '  fn new() -> Self { Counter }',
      '  #[getter]', '  fn value(&self) -> u32 { 0 }',
      '  #[pyo3(name = "inc")]', '  fn increment(&mut self) {}',
      '  fn reset(&mut self) {}',
      '}',
    ].join('\n'))).toEqual([
      ['pyo3', 'compute', 'src/lib.rs::compute'],
      ['pyo3', 'fast_sum', 'src/lib.rs::sum_impl'],
      ['pyo3', 'renamed', 'src/lib.rs::original'],
      ['pyo3', 'inc', 'src/lib.rs::Counter.increment', 'Counter'],
      ['pyo3', 'reset', 'src/lib.rs::Counter.reset', 'Counter'],
      ['pyo3', 'nested_fn', 'src/lib.rs::nested_fn'],
    ]);
  });

  it('cgo: //export names the C symbol, even when it differs from the Go name', async () => {
    expect(await bound('main.go', 'Go', [
      'package main', 'import "C"',
      '//export AddInts', 'func addInts(a, b C.int) C.int { return a + b }',
      '// a plain comment', 'func notExported() {}',
      '//export Shutdown', '// with a note between', 'func Shutdown() {}',
    ].join('\n'))).toEqual([
      ['cgo', 'AddInts', 'main.go::addInts'],
      ['cgo', 'Shutdown', 'main.go::Shutdown'],
    ]);
  });

  it('a file with no binding attribute records nothing', async () => {
    expect(await facts('src/lib.rs', 'Rust', '#[derive(Debug)]\npub struct X;\npub fn plain() {}\n')).toBeUndefined();
    expect(napiCamelCase('add_two_numbers')).toBe('addTwoNumbers');
    expect(napiCamelCase('_private_thing')).toBe('_privateThing');
  });
});

describe('computed foreign names: counted, never a fact', () => {
  it('dlsym or GetProcAddress with a computed name is a site; a literal name is not', async () => {
    const c = await facts('m.c', 'C', '#include <dlfcn.h>\nvoid f(void* h, const char* n) {\n  dlsym(h, n);\n  dlsym(h, "known_symbol");\n}\n');
    expect(c).toEqual({ bindings: [], unresolved: [{ kind: 'dlsym', line: 3 }] });
    const cpp = await facts('m.cpp', 'C++', 'void g(HMODULE m, std::string n) { auto p = GetProcAddress(m, n.c_str()); }\n');
    expect(cpp?.unresolved).toEqual([{ kind: 'dlsym', line: 1 }]);
  });

  it('getattr on a ctypes library with a computed name is a site; on anything else it is not', async () => {
    const py = await facts('m.py', 'Python', [
      'import ctypes', 'lib = ctypes.CDLL("./libx.so")', 'other = object()',
      'def f(name):', '    getattr(lib, name)()', '    getattr(lib, "known")()', '    getattr(other, name)()',
    ].join('\n'));
    expect(py).toEqual({ bindings: [], unresolved: [{ kind: 'ctypes-getattr', line: 5 }] });
  });
});

describe('the join', () => {
  const nodes = new Map([
    ['src/app.ts::run', { id: 'src/app.ts::run', name: 'run', language: 'TypeScript' }],
    ['src/app.py::go', { id: 'src/app.py::go', name: 'go', language: 'Python' }],
    ['external::addNumbers', { id: 'external::addNumbers', name: 'addNumbers', language: 'unknown', isExternal: true, externalKind: 'unknown' }],
    ['external::addNumber', { id: 'external::addNumber', name: 'addNumber', language: 'unknown', isExternal: true, externalKind: 'unknown' }],
    ['external::console.log', { id: 'external::console.log', name: 'console.log', language: 'unknown', isExternal: true, externalKind: 'stdlib' }],
    ['external::x.inc', { id: 'external::x.inc', name: 'x.inc', language: 'unknown', isExternal: true, externalKind: 'unknown' }],
    ['external::Counter.inc', { id: 'external::Counter.inc', name: 'Counter.inc', language: 'unknown', isExternal: true, externalKind: 'unknown' }],
  ]);
  const edge = (callerId: string, calleeId: string, calleeName: string) => ({ callerId, calleeId, calleeName, line: 1, confidence: 'external', kind: 'calls' });
  const napi = (boundName: string, nodeId: string): FfiBindingFact => ({ kind: 'napi', boundName, nodeId, line: 1 });

  it('an exact name from a calling language joins; a near miss does not', () => {
    const { added } = joinFfiEdges([edge('src/app.ts::run', 'external::addNumbers', 'addNumbers'), edge('src/app.ts::run', 'external::addNumber', 'addNumber')],
      id => nodes.get(id), [napi('addNumbers', 'lib.rs::add_numbers')]);
    expect(added).toEqual([{ callerId: 'src/app.ts::run', calleeId: 'lib.rs::add_numbers', calleeName: 'addNumbers', line: 1, confidence: 'synthesized', kind: 'calls', callType: 'direct', synthesizedBy: 'ffi-napi' }]);
  });

  it('two bindings with the name join nothing and are disclosed as ambiguous', () => {
    const r = joinFfiEdges([edge('src/app.ts::run', 'external::addNumbers', 'addNumbers')], id => nodes.get(id),
      [napi('addNumbers', 'a.rs::add_numbers'), { kind: 'wasm-bindgen', boundName: 'addNumbers', nodeId: 'b.rs::addNumbers', line: 2 }]);
    expect(r.added).toEqual([]);
    expect(r.ambiguous).toEqual([{ callerId: 'src/app.ts::run', calleeName: 'addNumbers', line: 1, candidateIds: ['a.rs::add_numbers', 'b.rs::addNumbers'] }]);
  });

  it('the wrong calling language, a standard-library leaf, or a method on another receiver joins nothing', () => {
    const member: FfiBindingFact = { kind: 'pyo3', boundName: 'inc', nodeId: 'c.rs::Counter.increment', line: 1, member: true, className: 'Counter' };
    const r = joinFfiEdges([
      edge('src/app.py::go', 'external::addNumbers', 'addNumbers'),
      edge('src/app.ts::run', 'external::console.log', 'log'),
      edge('src/app.py::go', 'external::x.inc', 'inc'),
      edge('src/app.py::go', 'external::Counter.inc', 'inc'),
    ], id => nodes.get(id), [napi('addNumbers', 'lib.rs::add_numbers'), napi('log', 'lib.rs::log'), member]);
    expect(r.added.map(e => [e.callerId, e.calleeId])).toEqual([['src/app.py::go', 'c.rs::Counter.increment']]);
  });
});

describe('the report', () => {
  it('round-trips and refuses a foreign shape', () => {
    const r = buildFfiReport(new Map([['b.rs', { bindings: [{ kind: 'napi', boundName: 'x', nodeId: 'b.rs::x', line: 1 }], unresolved: [] }], ['a.c', { bindings: [], unresolved: [{ kind: 'dlsym', line: 3 }] }]]))!;
    expect(r.files.map(f => f.file)).toEqual(['a.c', 'b.rs']);
    expect(parseFfiReport(JSON.stringify(r))).toEqual(r);
    expect(parseFfiReport(JSON.stringify({ ...r, version: 2 }))).toBeUndefined();
    expect(parseFfiReport(JSON.stringify({ version: 1, files: [{ file: 'a', bindings: [{ kind: 'jni', boundName: 'x', nodeId: 'a::x', line: 1 }], unresolved: [] }] }))).toBeUndefined();
    expect(buildFfiReport(new Map())).toBeUndefined();
  });
});
