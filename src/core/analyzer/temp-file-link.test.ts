/**
 * A repository is untrusted input and can commit a symbolic link at any path under `.openlore/`.
 * Three writers there opened a file whose name is a fixed prefix plus the process id (and a small
 * counter) with a plain truncating open, which follows a link. Process ids are small and repeat in
 * a container or a CI job, so the name can be planted in advance. Each case plants links over a
 * range of names, runs the real writer, and checks that the file the links point to is unchanged.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { writeJsonAtomicStreaming } from './json-stream.js';
import { CfgSpill, _setOverflowThresholdBytesForTesting } from './cfg-spill.js';
import { VectorIndex, _resetVectorIndexCachesForTesting } from './vector-index.js';
import type { FunctionNode } from './call-graph.js';

const VICTIM = 'victim content\n';
let dir: string;
let victim: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'openlore-temp-link-'));
  const outside = await mkdtemp(join(tmpdir(), 'openlore-temp-link-outside-'));
  victim = join(outside, 'target');
  await writeFile(victim, VICTIM);
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
  await rm(join(victim, '..'), { recursive: true, force: true });
});

const fn = (id: string, name: string, filePath: string): FunctionNode =>
  ({ id, name, filePath, language: 'TypeScript', isAsync: false, startIndex: 0, endIndex: 10, fanIn: 1, fanOut: 0 });
const NODES = [fn('src/users.ts::getUserById', 'getUserById', 'src/users.ts'), fn('src/db.ts::connect', 'connect', 'src/db.ts')];

// Windows needs elevation to create symlinks; the open flags are platform-neutral.
describe.skipIf(process.platform === 'win32')('a planted link at a process-id-named temp path is not written through', () => {
  it('streamed JSON artifact (dependency-graph.json on every analyze)', async () => {
    const target = join(dir, 'dependency-graph.json');
    for (let counter = 0; counter < 64; counter++) {
      await symlink(victim, join(dir, `.dependency-graph.json.tmp-${process.pid}-${counter}`));
    }
    await writeJsonAtomicStreaming(dirname(target), target, { nodes: [1, 2, 3] });
    expect(await readFile(victim, 'utf-8')).toBe(VICTIM);
    expect(JSON.parse(await readFile(target, 'utf-8'))).toEqual({ nodes: [1, 2, 3] });
  });

  it('streamed JSON artifact: a stale temp file from a stopped run with the same process id does not block the write', async () => {
    const target = join(dir, 'dependency-graph.json');
    for (let counter = 0; counter < 64; counter++) {
      await writeFile(join(dir, `.dependency-graph.json.tmp-${process.pid}-${counter}`), 'stale');
    }
    await writeJsonAtomicStreaming(dirname(target), target, { ok: true });
    expect(JSON.parse(await readFile(target, 'utf-8'))).toEqual({ ok: true });
  });

  it('control-flow overlay spill (large repositories)', async () => {
    const previous = _setOverflowThresholdBytesForTesting(0);
    try {
      const spill = await CfgSpill.open(dir);
      await symlink(victim, spill.path);
      spill.write('src/a.ts', [['src/a.ts::f', { blocks: [] } as never]]);
      await spill.dispose();
      expect(await readFile(victim, 'utf-8')).toBe(VICTIM);
    } finally {
      _setOverflowThresholdBytesForTesting(previous);
    }
  });

  it('keyword corpus: the build temp file and the rebuild on read', async () => {
    _resetVectorIndexCachesForTesting();
    const indexDir = join(dir, 'vector-index');
    await mkdir(indexDir, { recursive: true });
    for (let counter = 0; counter < 64; counter++) {
      await symlink(victim, join(indexDir, `bm25-corpus.json.tmp-${process.pid}-${counter}`));
    }
    await VectorIndex.build(dir, NODES, [], new Set(), new Set(), null);
    expect(await readFile(victim, 'utf-8')).toBe(VICTIM);

    // The read path rebuilds a sidecar it cannot use. A link in its place is not usable, and the
    // rebuild must not write the new one through it.
    const sidecar = join(indexDir, 'bm25-corpus.json');
    await rm(sidecar, { force: true });
    await symlink(victim, sidecar);
    _resetVectorIndexCachesForTesting();
    const hits = await VectorIndex.search(dir, 'getUserById', null, { limit: 5 });
    expect(hits.length).toBeGreaterThan(0);
    expect(await readFile(victim, 'utf-8')).toBe(VICTIM);
  });
});
