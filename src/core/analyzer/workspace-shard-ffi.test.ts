/**
 * A shard-scoped rebuild re-joins cross-language bindings as a full analyze does (change:
 * add-ffi-boundary-edges, review rounds 3 and 4): a binding file deleted, a bound name renamed, a
 * `#[pymodule]` renamed, each with the caller in another workspace package.
 */
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { EdgeStore } from '../services/edge-store.js';
import { CallGraphBuilder, serializeCallGraph } from './call-graph.js';
import { writeEdgesToSQLite } from './artifact-generator.js';
import { runShardScopedAnalysis } from './workspace-shard-analysis.js';
import { detectWorkspaceShards } from './workspace-shards.js';
import { saveFfiSidecar } from './ffi-sidecar.js';

type Files = Record<string, string>;
const lang = (p: string) => (p.endsWith('.rs') ? 'Rust' : p.endsWith('.py') ? 'Python' : 'TypeScript');
const full = (s: Files) => new CallGraphBuilder().build(Object.entries(s).map(([path, content]) => ({ path, content, language: lang(path) })));
const roots: string[] = [];
afterEach(async () => { for (const r of roots.splice(0)) await rm(r, { recursive: true, force: true }); });

/** Seed a full index of `before`, apply `after` on disk, and rebuild the `native` shard only. */
async function rebuildNative(before: Files, after: Files): Promise<{ actual: string[]; expected: string[]; sidecar: string }> {
  const root = await mkdtemp(join(tmpdir(), 'ol-shard-ffi-'));
  roots.push(root);
  const output = join(root, '.openlore', 'analysis');
  await mkdir(output, { recursive: true });
  await writeFile(join(root, 'package.json'), JSON.stringify({ workspaces: ['packages/*'] }));
  for (const [path, source] of Object.entries(before)) {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), source);
    await writeFile(join(root, path.split('/').slice(0, 2).join('/'), 'package.json'), JSON.stringify({ name: path.split('/')[1] }));
  }
  const g = await full(before);
  await writeEdgesToSQLite(serializeCallGraph(g), EdgeStore.dbPath(output), root);
  await saveFfiSidecar(output, g.ffiByFile ?? new Map());
  const seeded = EdgeStore.open(EdgeStore.dbPath(output));
  for (const [p, c] of Object.entries(before)) seeded.setFileHash(p, createHash('sha256').update(c).digest('hex'));
  seeded.close();
  for (const path of Object.keys(before)) if (!(path in after)) await unlink(join(root, path));
  for (const [path, source] of Object.entries(after)) await writeFile(join(root, path), source);
  const files = ['package.json', ...Object.keys(after), 'packages/native/package.json', 'packages/app/package.json'];
  await runShardScopedAnalysis({ rootPath: root, outputPath: output, report: await detectWorkspaceShards(root, files), selectedNames: ['native'] });
  const key = (e: { callerId: string; calleeId: string; confidence: string }) => `${e.callerId}>${e.calleeId}:${e.confidence}`;
  const store = EdgeStore.open(EdgeStore.dbPath(output));
  try {
    return {
      actual: store.getAllEdges().filter(e => e.callerId.startsWith('packages/app')).map(key).sort(),
      expected: (await full(after)).edges.filter(e => e.callerId.startsWith('packages/app')).map(key).sort(),
      sidecar: await readFile(join(output, 'ffi-bindings.json'), 'utf8'),
    };
  } finally {
    store.close();
  }
}

const APP_TS = "import { addNumbers } from '../native';\nexport function run() { return addNumbers(1, 2) }\n";
const LIB = '#[napi]\npub fn add_numbers(a: i32, b: i32) -> i32 { a + b }\n';

describe('shard rebuild across a binding', () => {
  it('a deleted binding file joins nothing and leaves the binding file', async () => {
    const before = { 'packages/native/src/lib.rs': LIB, 'packages/native/src/other.rs': 'pub fn helper() -> i32 { 1 }\n', 'packages/app/app.ts': APP_TS };
    const after: Files = { ...before };
    delete after['packages/native/src/lib.rs'];
    const r = await rebuildNative(before, after);
    expect(r.actual).toEqual(r.expected);
    expect(r.actual.some(e => e.includes('add_numbers'))).toBe(false);
    expect(r.sidecar).not.toContain('add_numbers');
  });

  it('a renamed bound name drops the join to the caller in another package', async () => {
    const before = { 'packages/native/src/lib.rs': LIB, 'packages/app/app.ts': APP_TS };
    const r = await rebuildNative(before, { ...before, 'packages/native/src/lib.rs': LIB.replace('#[napi]', '#[napi(js_name = "sum")]') });
    expect(r.actual).toEqual(r.expected);
    expect(r.actual.some(e => e.includes('add_numbers'))).toBe(false);
  });

  it('a #[pymodule] renamed in another file of the crate drops the join', async () => {
    const before = {
      'packages/native/src/lib.rs': '#[pymodule]\nfn native(m: &PyModule) -> PyResult<()> { Ok(()) }\n',
      'packages/native/src/funcs.rs': '#[pyfunction]\npub fn compute(a: i32) -> i32 { a }\n',
      'packages/app/app.py': 'from native import compute\n\ndef run():\n    return compute(1)\n',
    };
    const r = await rebuildNative(before, { ...before, 'packages/native/src/lib.rs': before['packages/native/src/lib.rs'].replace('fn native', 'fn native2') });
    expect(r.actual).toEqual(r.expected);
    expect(r.actual.some(e => e.includes('compute:synthesized'))).toBe(false);
  });
});
