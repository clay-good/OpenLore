import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, writeFile, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  GENERATION_MANIFEST_FILE,
  describeUnpublishableArtifacts,
  REQUIRED_ANALYSIS_ARTIFACTS,
  discardGeneration,
  publishGeneration,
  readCurrentGeneration,
  readGenerationSnapshot,
} from './analysis-generation.js';
import { ARTIFACT_REFACTOR_PRIORITIES } from '../../constants.js';

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

const required = [...REQUIRED_ANALYSIS_ARTIFACTS];

async function analysisDir(contents: Record<string, string> = {}): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'openlore-generation-'));
  roots.push(root);
  const dir = join(root, '.openlore', 'analysis');
  await mkdir(dir, { recursive: true });
  for (const name of required) {
    await writeFile(join(dir, name), contents[name] ?? JSON.stringify({ name, v: 1 }), 'utf8');
  }
  return dir;
}

describe('publishGeneration', () => {
  it('binds every required artifact to one identity and content digest', async () => {
    const dir = await analysisDir();
    const manifest = await publishGeneration(dir, required);

    expect(manifest).not.toBeNull();
    expect(manifest!.compatibility).toBe('manifest');
    expect(manifest!.artifacts.map(entry => entry.path).sort()).toEqual([...required].sort());
    for (const entry of manifest!.artifacts) {
      expect(entry.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(entry.bytes).toBeGreaterThan(0);
    }
  });

  it('binds refactor priorities when present without requiring them when absent', async () => {
    const dir = await analysisDir();
    await writeFile(join(dir, ARTIFACT_REFACTOR_PRIORITIES), JSON.stringify({ priorities: ['hotspot'] }));

    const manifest = await publishGeneration(dir, required);

    expect(manifest?.artifacts.map(entry => entry.path)).toContain(ARTIFACT_REFACTOR_PRIORITIES);
    expect(await readCurrentGeneration(dir, required)).not.toBeNull();
  });

  it('refuses to publish when a required artifact is missing', async () => {
    const dir = await analysisDir();
    await rm(join(dir, 'dependency-graph.json'));
    expect(await publishGeneration(dir, required)).toBeNull();
    // No manifest was written, so the previous state is untouched.
    await expect(readFile(join(dir, GENERATION_MANIFEST_FILE), 'utf8')).rejects.toThrow();
  });

  it('gives each publication a distinct identity even for identical content', async () => {
    const dir = await analysisDir();
    const first = await publishGeneration(dir, required);
    const second = await publishGeneration(dir, required);
    expect(second!.generationId).not.toBe(first!.generationId);
  });

  it('discloses watcher-patched generations as incremental', async () => {
    const dir = await analysisDir();
    const manifest = await publishGeneration(dir, required, { coherence: 'incremental' });
    expect(manifest?.coherence).toBe('incremental');
    expect((await readCurrentGeneration(dir, required))?.coherence).toBe('incremental');
  });
});

describe('artifact records are platform-independent', () => {
  it('records the bare artifact name, never a joined path', async () => {
    // The recorded name is what the digest re-check joins against. Deriving it from
    // the joined path with a POSIX separator kept the whole absolute path on
    // Windows, where `join` emits backslashes — the re-check then resolved a
    // nonexistent file and every snapshot read reported `analysis-changed`.
    const dir = await analysisDir();
    const manifest = await publishGeneration(dir, required);
    expect(manifest!.artifacts.map(a => a.path)).toEqual([...required].sort());
    for (const record of manifest!.artifacts) {
      expect(record.path).not.toContain('/');
      expect(record.path).not.toContain('\\');
    }
  });
});

describe('readCurrentGeneration', () => {
  it('reads a published manifest', async () => {
    const dir = await analysisDir();
    const published = await publishGeneration(dir, required);
    const current = await readCurrentGeneration(dir, required);
    expect(current?.generationId).toBe(published!.generationId);
  });

  it('synthesizes a DISCLOSED legacy identity for a pre-manifest analysis', async () => {
    const dir = await analysisDir();
    const current = await readCurrentGeneration(dir, required);
    expect(current?.compatibility).toBe('legacy');
    expect(current?.generationId).toMatch(/^legacy-/);
  });

  it('changes the legacy identity when an artifact is rewritten', async () => {
    const dir = await analysisDir();
    const before = await readCurrentGeneration(dir, required);
    await writeFile(join(dir, 'llm-context.json'), JSON.stringify({ changed: true, padding: 'x'.repeat(64) }), 'utf8');
    const after = await readCurrentGeneration(dir, required);
    expect(after?.generationId).not.toBe(before?.generationId);
  });

  it('returns null when there is no analysis at all', async () => {
    const root = await mkdtemp(join(tmpdir(), 'openlore-generation-empty-'));
    roots.push(root);
    expect(await readCurrentGeneration(root, required)).toBeNull();
  });

  it('fails closed rather than trusting or downgrading a corrupt manifest', async () => {
    const dir = await analysisDir();
    await publishGeneration(dir, required);
    await writeFile(join(dir, GENERATION_MANIFEST_FILE), '{not json', 'utf8');
    const current = await readCurrentGeneration(dir, required);
    expect(current).toBeNull();
  });

  it('rejects manifest artifact paths that escape the analysis directory', async () => {
    const dir = await analysisDir();
    const published = await publishGeneration(dir, required);
    await writeFile(join(dir, GENERATION_MANIFEST_FILE), JSON.stringify({
      ...published,
      artifacts: [{ path: '../outside.json', sha256: 'a'.repeat(64), bytes: 1 }],
    }), 'utf8');

    expect(await readCurrentGeneration(dir, required)).toBeNull();
  });

  it('does not downgrade a malformed manifest to legacy when artifacts exist', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'openlore-generation-invalid-'));
    roots.push(dir);
    await writeFile(join(dir, 'a.json'), '{"old":true}');
    await writeFile(join(dir, GENERATION_MANIFEST_FILE), '{not-json');

    expect(await readCurrentGeneration(dir, ['a.json'])).toBeNull();
  });

  it('rejects a manifest that omits a required artifact', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'openlore-generation-partial-'));
    roots.push(dir);
    await writeFile(join(dir, 'a.json'), 'a');
    await writeFile(join(dir, 'b.json'), 'b');
    await publishGeneration(dir, ['a.json']);

    expect(await readCurrentGeneration(dir, ['a.json', 'b.json'])).toBeNull();
  });

  it('rejects a manifest that adds undeclared artifact membership', async () => {
    const dir = await analysisDir();
    await writeFile(join(dir, 'surprise.json'), '{}');
    await publishGeneration(dir, [...required, 'surprise.json']);
    expect(await readCurrentGeneration(dir, required)).toBeNull();
  });
});

describe('readGenerationSnapshot', () => {
  it('returns the read value bound to the generation it was read under', async () => {
    const dir = await analysisDir();
    const published = await publishGeneration(dir, required);

    const snapshot = await readGenerationSnapshot(dir, required, async () => 'evidence');
    expect(snapshot).toMatchObject({
      state: 'ok', value: 'evidence', generationId: published!.generationId, compatibility: 'manifest',
    });
  });

  it('never accepts a mixture: a publication mid-read yields analysis-changed', async () => {
    const dir = await analysisDir();
    await publishGeneration(dir, required);

    // Every read is interrupted by a new publication, so no attempt can validate.
    const snapshot = await readGenerationSnapshot(dir, required, async () => {
      await publishGeneration(dir, required);
      return 'possibly-mixed';
    });
    expect(snapshot.state).toBe('analysis-changed');
  });

  it('rejects an in-place overwrite that has not published its manifest yet', async () => {
    // The gap the identity check alone cannot see: a full analyze overwrites the
    // artifacts and publishes LAST, so during that window the manifest is still the
    // old one. Both identity reads agree while the bytes underneath have already
    // changed — a mixture that used to be labelled `ok`.
    const dir = await analysisDir();
    await publishGeneration(dir, required);

    const snapshot = await readGenerationSnapshot(dir, required, async () => {
      await writeFile(join(dir, required[0]), JSON.stringify({ rewritten: true }), 'utf8');
      return 'read-across-an-overwrite';
    });
    expect(snapshot.state).toBe('analysis-changed');
  });

  it('rejects refactor evidence rewritten while a generation snapshot is consumed', async () => {
    const dir = await analysisDir();
    await writeFile(join(dir, ARTIFACT_REFACTOR_PRIORITIES), '{"priorities":["before"]}', 'utf8');
    await publishGeneration(dir, required);

    const snapshot = await readGenerationSnapshot(dir, required, async () => {
      await writeFile(join(dir, ARTIFACT_REFACTOR_PRIORITIES), '{"priorities":["after"]}', 'utf8');
      return 'mixed-refactor-evidence';
    });

    expect(snapshot.state).toBe('analysis-changed');
  });

  it('allows one explicitly degraded artifact while verifying every other real-manifest artifact', async () => {
    const dir = await analysisDir();
    const published = await publishGeneration(dir, required);
    await rm(join(dir, 'dependency-graph.json'));

    const snapshot = await readGenerationSnapshot(
      dir,
      required,
      async () => ({ degraded: 'dependency-graph.json' }),
      value => [value.degraded],
    );
    expect(snapshot).toMatchObject({
      state: 'ok',
      value: { degraded: 'dependency-graph.json' },
      generationId: published!.generationId,
      compatibility: 'manifest',
    });
  });

  it('still rejects an unlisted artifact mismatch when another artifact is degraded', async () => {
    const dir = await analysisDir();
    await publishGeneration(dir, required);
    await rm(join(dir, 'dependency-graph.json'));
    await writeFile(join(dir, 'llm-context.json'), '{"tampered":true}', 'utf8');
    const snapshot = await readGenerationSnapshot(
      dir,
      required,
      async () => ({ degraded: 'dependency-graph.json' }),
      value => [value.degraded],
    );
    expect(snapshot.state).toBe('analysis-changed');
  });

  it('accepts a read whose artifacts are byte-identical throughout', async () => {
    const dir = await analysisDir();
    await publishGeneration(dir, required);
    // Rewriting the SAME bytes is not a change: the digest still matches, so this
    // must not degrade into a spurious analysis-changed.
    const original = await readFile(join(dir, required[0]), 'utf8');
    const snapshot = await readGenerationSnapshot(dir, required, async () => {
      await writeFile(join(dir, required[0]), original, 'utf8');
      return 'stable';
    });
    expect(snapshot).toMatchObject({ state: 'ok', value: 'stable' });
  });

  it('retries once and succeeds when only the first attempt was interrupted', async () => {
    const dir = await analysisDir();
    await publishGeneration(dir, required);

    let attempt = 0;
    const snapshot = await readGenerationSnapshot(dir, required, async () => {
      attempt++;
      if (attempt === 1) await publishGeneration(dir, required);
      return `attempt-${attempt}`;
    });
    expect(snapshot).toMatchObject({ state: 'ok', value: 'attempt-2' });
  });

  it('reports unavailable rather than changed when there is no analysis', async () => {
    const root = await mkdtemp(join(tmpdir(), 'openlore-generation-none-'));
    roots.push(root);
    const snapshot = await readGenerationSnapshot(root, required, async () => 'never');
    expect(snapshot.state).toBe('analysis-unavailable');
  });

  it('retains the prior manifest but refuses its overwritten artifacts after interruption', async () => {
    const dir = await analysisDir();
    const committed = await publishGeneration(dir, required);

    // A replacement analysis writes artifacts but dies before publishing.
    await writeFile(join(dir, 'llm-context.json'), JSON.stringify({ halfWritten: true }), 'utf8');

    const current = await readCurrentGeneration(dir, required);
    expect(current?.generationId).toBe(committed!.generationId);
    expect(current?.compatibility).toBe('manifest');
    expect((await readGenerationSnapshot(dir, required, async () => 'stale')).state).toBe('analysis-changed');
  });

  it('degrades to legacy when the manifest is discarded', async () => {
    const dir = await analysisDir();
    await publishGeneration(dir, required);
    await discardGeneration(dir);
    expect((await readCurrentGeneration(dir, required))?.compatibility).toBe('legacy');
  });
});

describe('legacy identity stability', () => {
  it('is stable while nothing changes', async () => {
    const dir = await analysisDir();
    const first = await readCurrentGeneration(dir, required);
    const second = await readCurrentGeneration(dir, required);
    expect(second?.generationId).toBe(first?.generationId);
  });

  it('changes when an artifact mtime advances', async () => {
    const dir = await analysisDir();
    const before = await readCurrentGeneration(dir, required);
    const later = new Date(Date.now() + 60_000);
    await utimes(join(dir, 'repo-structure.json'), later, later);
    const after = await readCurrentGeneration(dir, required);
    expect(after?.generationId).not.toBe(before?.generationId);
  });
});


describe('describeUnpublishableArtifacts', () => {
  it('names the oversized artifact, its size, and the ceiling it had to clear', async () => {
    // The real case: `llm-context.json` on a 134k-node repository came out at 642 MB against a
    // 512 MB ceiling, and the only thing the user was told was "incomplete required artifact set".
    const dir = await analysisDir({ 'llm-context.json': 'x'.repeat(3 * 1024 * 1024) });

    const cause = await describeUnpublishableArtifacts(dir, required, 1024 * 1024);

    expect(cause).toContain('llm-context.json is 3.0 MB, over the 1.0 MB artifact ceiling');
    expect(cause).toContain('--exclude');
    // The artifacts that DID clear the ceiling are not reported as causes.
    expect(cause).not.toContain('fingerprint.json');
  });

  it('names a missing artifact rather than blaming a size', async () => {
    const dir = await analysisDir();
    await rm(join(dir, 'dependency-graph.json'));

    expect(await describeUnpublishableArtifacts(dir, required)).toBe('dependency-graph.json is missing');
  });

  it('says so plainly when it cannot name a cause', async () => {
    const dir = await analysisDir();

    expect(await describeUnpublishableArtifacts(dir, required)).toContain('no required artifact could be named');
  });
});
