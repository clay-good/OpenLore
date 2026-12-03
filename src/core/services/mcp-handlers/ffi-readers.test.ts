/**
 * The readers of cross-language binding edges (change: add-ffi-boundary-edges): `verify_claim`
 * (`dead`, `safe-to-change`), `find_dead_code`, and the crossing `blast_radius` carries. The graph is
 * built by the real builder; only the cached-context read is stubbed.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('./utils.js', async (orig) => ({
  ...(await orig() as object),
  validateDirectory: vi.fn(async (d: string) => d),
  readCachedContext: vi.fn(),
}));

import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { handleVerifyClaim } from './claim-verification.js';
import { handleFindDeadCode } from './reachability.js';
import { readCachedContext } from './utils.js';
import { __resetStalenessMemo } from './confidence-boundary.js';
import { CallGraphBuilder, serializeCallGraph } from '../../analyzer/call-graph.js';
import { buildFfiReport } from '../../analyzer/ffi-bindings.js';
import { ffiCrossingForSet, loadFfiIndex } from './ffi-disclosure.js';

let root: string;
// A git repository with no source on disk: the graph is the only evidence, so the second source for
// absence claims (fix-unproven-absence-verdicts) finds no other use and leaves the verdict to the graph.
beforeEach(async () => { __resetStalenessMemo(); root = await mkdtemp(join(tmpdir(), 'ol-ffi-readers-')); execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'ignore' }); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

/** Build `files`, serve the graph, and (unless `noSidecar`) write `ffi-bindings.json`. */
async function index(files: Array<{ path: string; language: string; content: string }>, noSidecar = false): Promise<void> {
  const r = await new CallGraphBuilder().build(files);
  vi.mocked(readCachedContext).mockResolvedValue({ callGraph: serializeCallGraph(r) } as never);
  await mkdir(join(root, '.openlore', 'analysis'), { recursive: true });
  const report = buildFfiReport(r.ffiByFile);
  const sidecar = join(root, '.openlore', 'analysis', 'ffi-bindings.json');
  if (report && !noSidecar) await writeFile(sidecar, JSON.stringify(report)); else await rm(sidecar, { force: true });
}
type R = { verdict: string; reason: string; confidenceBoundary: { complete: boolean; knownUnknowable?: Array<{ kind: string; detail: string }> } };
const claim = async (kind: string, subject: string) => (await handleVerifyClaim({ directory: root, kind: kind as never, subject })) as R;

const LIB = { path: 'native/src/lib.rs', language: 'Rust', content: '#[napi]\npub fn add_numbers(a: i32) -> i32 { a }\n#[napi]\npub fn exported_only(a: i32) -> i32 { a }\npub fn private_orphan() -> i32 { 1 }\n#[no_mangle]\npub extern "C" fn plugin_entry() -> i32 { 2 }\n' };
const APP = { path: 'src/main.ts', language: 'TypeScript', content: "import { addNumbers } from '../native';\nexport function main() { return addNumbers(1); }\n" };

describe('verify_claim across a binding', () => {
  it('a bound function called from TypeScript is not confirmed dead: its only caller is the ffi-napi edge', async () => {
    await index([LIB, APP]);
    const r = await claim('dead', 'add_numbers');
    expect(r.verdict).toBe('unverifiable');
    expect(r.reason).toContain('add_numbers');
  });

  it('a bound function with no in-repo caller is not confirmed dead or safe to change, and the boundary says why', async () => {
    await index([LIB, APP]);
    for (const kind of ['dead', 'safe-to-change']) {
      const r = await claim(kind, 'exported_only');
      expect(r.verdict, kind).toBe('unverifiable');
      expect(r.reason, kind).toContain('declared as a cross-language binding (ffi-napi, bound name "exportedOnly")');
      expect(r.confidenceBoundary.complete, kind).toBe(false);
      expect(r.confidenceBoundary.knownUnknowable?.map(k => k.kind), kind).toContain('ffi-boundary');
    }
    // Without the binding index the same function reads as dead: the index is what changes the verdict.
    await index([LIB, APP], true);
    expect((await claim('dead', 'exported_only')).verdict).toBe('confirmed');
  });

  it('a #[pymodule] init function is not confirmed dead: Python imports call it (review round 2)', async () => {
    const PY = { path: 'pyext/src/lib.rs', language: 'Rust', content: '#[pymodule]\nfn native(m: &Bound<PyModule>) -> PyResult<()> { Ok(()) }\n#[pyfunction]\nfn compute(x: i64) -> i64 { x }\nfn native_helper() {}\n' };
    // A Python call named like the module joins nothing: the entry is disclosed, never an edge target.
    const CALLER = { path: 'app/use.py', language: 'Python', content: 'import native\ndef go():\n    return native(1)\n' };
    await index([PY, CALLER]);
    const r = await claim('dead', 'native');
    expect(r.verdict).toBe('unverifiable');
    expect(r.reason).toContain('the init function of Python module "native"');
    expect((await claim('dead', 'native_helper')).verdict).toBe('confirmed');
  });

    it('a computed foreign name bounds only what it can reach: a C-ABI export (review round 1)', async () => {
    const loader = { path: 'c/loader.c', language: 'C', content: '#include <dlfcn.h>\nvoid* load(void* h, const char* n) { return dlsym(h, n); }\nvoid exported_c(void) {}\nstatic void hidden_c(void) {}\n' };
    const tsOrphan = { path: 'src/unused.ts', language: 'TypeScript', content: 'export function unusedTs() { return 1; }\n' };
    await index([LIB, APP, loader, tsOrphan]);
    const rust = await claim('dead', 'plugin_entry');
    expect(rust.verdict).toBe('unverifiable');
    expect(rust.reason).toContain('1 site(s) load a foreign function by a name computed at run time (c/loader.c:2 (dlsym))');
    expect((await claim('dead', 'exported_c')).reason).toContain('computed at run time');
    // Not exported under a C symbol: `dlsym` cannot find them, so nothing is said.
    for (const name of ['private_orphan', 'hidden_c', 'unusedTs']) {
      expect((await claim('dead', name)).reason, name).not.toContain('computed at run time');
    }
  });
});

describe('find_dead_code across a binding', () => {
  it('a bound function is never a high-confidence candidate, and the reason names the rule', async () => {
    await index([LIB, APP]);
    const r = await handleFindDeadCode({ directory: root }) as { candidateDead: Array<{ name: string; confidence: string; reason?: string }> };
    const exported = r.candidateDead.find(c => c.name === 'exported_only');
    expect(exported?.confidence).toBe('low');
    expect(exported?.reason).toContain('ffi-napi');
    // Called from TypeScript through the binding: live, not listed.
    expect(r.candidateDead.map(c => c.name)).not.toContain('add_numbers');
  });

  it('the hedge is a declared crossing, not prose only, in both modes (review round 3)', async () => {
    type B = { confidenceBoundary: { complete: boolean; knownUnknowable?: Array<{ kind: string; detail: string }> } };
    const ffiKinds = (r: B) => (r.confidenceBoundary.knownUnknowable ?? []).filter(k => k.kind === 'ffi-boundary');
    await index([LIB, APP]);
    const listed = await handleFindDeadCode({ directory: root }) as B;
    expect(listed.confidenceBoundary.complete).toBe(false);
    expect(ffiKinds(listed)[0]?.detail).toContain('listed symbol(s) are cross-language bindings ("exported_only" (ffi-napi))');
    // Delete-impact: a binding orphaned in-repo may still be called from another language.
    const RS = { path: 'native/src/lib.rs', language: 'Rust', content: 'pub fn wrapper(a: i32) -> i32 { compute(a) }\n#[pyfunction]\npub fn compute(a: i32) -> i32 { a }\n#[pymodule]\nfn native(m: &PyModule) {}\n' };
    const MAIN = { path: 'native/src/main.rs', language: 'Rust', content: 'fn main() { wrapper(1); }\n' };
    await index([RS, MAIN]);
    const del = await handleFindDeadCode({ directory: root, ifDeleted: 'wrapper' }) as B & { becomesDeadIfDeleted: Array<{ name: string }> };
    expect(del.becomesDeadIfDeleted.map(n => n.name)).toEqual(['compute']);
    expect(del.confidenceBoundary.complete).toBe(false);
    expect(ffiKinds(del)[0]?.detail).toContain('"compute" (ffi-pyo3)');
    // Without the binding index the same answer claims to be complete: the index is what changes it.
    await index([RS, MAIN], true);
    const bare = await handleFindDeadCode({ directory: root, ifDeleted: 'wrapper' }) as B;
    expect(ffiKinds(bare)).toEqual([]);
  });
});

describe('analyze_impact across a binding (review round 4)', () => {
  it('a bound seed makes the upstream count a lower bound, as a declared crossing', async () => {
    const { EdgeStore } = await import('../edge-store.js');
    const { writeEdgesToSQLite } = await import('../../analyzer/artifact-generator.js');
    const { handleAnalyzeImpact } = await import('./graph.js');
    const serve = async (withSidecar: boolean) => {
      await index([LIB, APP], !withSidecar);
      const r = await new CallGraphBuilder().build([LIB, APP]);
      const db = EdgeStore.dbPath(join(root, '.openlore', 'analysis'));
      await rm(db, { force: true });
      await writeEdgesToSQLite(serializeCallGraph(r), db, root);
      const edgeStore = EdgeStore.open(db);
      vi.mocked(readCachedContext).mockResolvedValue({ callGraph: serializeCallGraph(r), edgeStore } as never);
      try {
        return await handleAnalyzeImpact(root, 'exported_only', 2) as { confidenceBoundary: { complete: boolean; knownUnknowable?: Array<{ kind: string; detail: string }> } };
      } finally {
        edgeStore.close();
      }
    };
    const withIndex = await serve(true);
    expect(withIndex.confidenceBoundary.complete).toBe(false);
    expect(withIndex.confidenceBoundary.knownUnknowable?.find(k => k.kind === 'ffi-boundary')?.detail)
      .toContain('symbol(s) in this impact set are cross-language bindings ("exported_only" (ffi-napi))');
    // Without the binding index there is no such crossing: the index is what adds it.
    const without = await serve(false);
    expect(without.confidenceBoundary.knownUnknowable?.some(k => k.kind === 'ffi-boundary') ?? false).toBe(false);
  });
});

describe('the crossing a change carries', () => {
  it('names the changed bound symbols and the computed-name sites that may reach exported ones', async () => {
    const loader = { path: 'c/loader.c', language: 'C', content: '#include <dlfcn.h>\nvoid* load(void* h, const char* n) { return dlsym(h, n); }\n' };
    await index([LIB, APP, loader]);
    const idx = await loadFfiIndex(root);
    const c = ffiCrossingForSet(idx, [
      { id: 'native/src/lib.rs::add_numbers', name: 'add_numbers', language: 'Rust' },
      { id: 'native/src/lib.rs::plugin_entry', name: 'plugin_entry', language: 'Rust' },
      { id: 'native/src/lib.rs::private_orphan', name: 'private_orphan', language: 'Rust' },
      { id: 'src/main.ts::main', name: 'main', language: 'TypeScript' },
    ]);
    expect(c?.kind).toBe('ffi-boundary');
    expect(c?.count).toBe(2);
    expect(c?.detail).toContain('1 changed symbol(s) are cross-language bindings ("add_numbers" (ffi-napi))');
    expect(c?.detail).toContain('may reach 1 changed symbol(s)');
    expect(ffiCrossingForSet(idx, [{ id: 'src/main.ts::main', name: 'main', language: 'TypeScript' }])).toBeUndefined();
  });
});
