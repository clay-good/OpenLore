import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { captureSourceState, reconcileSourceStates, refreshPublishedSourceState } from './source-state.js';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

function git(root: string, ...args: string[]): string {
  return execFileSync(
    'git',
    ['-c', 'user.email=test@example.com', '-c', 'user.name=Test', '-c', 'commit.gpgsign=false', ...args],
    { cwd: root },
  ).toString().trim();
}

describe('captureSourceState', () => {
  it('distinguishes clean and dirty analyzed trees at the same commit', async () => {
    const root = await mkdtemp(join(tmpdir(), 'openlore-source-state-'));
    roots.push(root);
    git(root, 'init', '-q');
    await writeFile(join(root, 'a.ts'), 'export const a = 1;\n');
    git(root, 'add', 'a.ts');
    git(root, 'commit', '-q', '-m', 'initial');

    const clean = await captureSourceState(root);
    expect(clean).toMatchObject({ treeState: 'clean' });
    expect(clean.commit).toBe(git(root, 'rev-parse', '--verify', 'HEAD'));

    await writeFile(join(root, 'a.ts'), 'export const a = 2;\n');
    expect(await captureSourceState(root)).toMatchObject({ commit: clean.commit, treeState: 'dirty' });

    git(root, 'add', 'a.ts');
    expect(await captureSourceState(root)).toMatchObject({ commit: clean.commit, treeState: 'dirty' });

    git(root, 'restore', '--staged', 'a.ts');
    git(root, 'restore', 'a.ts');
    await writeFile(join(root, 'untracked.ts'), 'export const b = 1;\n');
    expect(await captureSourceState(root)).toMatchObject({ commit: clean.commit, treeState: 'dirty' });
  });

  it("does not count OpenLore's own unignored output directory as a source change", async () => {
    const root = await mkdtemp(join(tmpdir(), 'openlore-source-state-own-'));
    roots.push(root);
    git(root, 'init', '-q');
    await writeFile(join(root, 'a.ts'), 'export const a = 1;\n');
    git(root, 'add', 'a.ts');
    git(root, 'commit', '-q', '-m', 'initial');
    await mkdir(join(root, '.openlore', 'analysis'), { recursive: true });
    await writeFile(join(root, '.openlore', 'analysis', 'llm-context.json'), '{}');
    expect(await captureSourceState(root)).toMatchObject({ treeState: 'clean' });
    // A real change elsewhere still counts.
    await writeFile(join(root, 'b.ts'), 'export const b = 1;\n');
    expect(await captureSourceState(root)).toMatchObject({ treeState: 'dirty' });
  });

  it('never calls a changed analysis interval clean', () => {
    expect(reconcileSourceStates(
      { commit: 'a'.repeat(40), treeState: 'clean' },
      { commit: 'b'.repeat(40), treeState: 'clean' },
    )).toEqual({ commit: 'b'.repeat(40), treeState: 'unknown' });
    expect(reconcileSourceStates(
      { commit: 'a'.repeat(40), treeState: 'dirty' },
      { commit: 'a'.repeat(40), treeState: 'clean' },
    )).toEqual({ commit: 'a'.repeat(40), treeState: 'dirty' });
  });

  it('uses unknown rather than guessing clean when git identity is unavailable', async () => {
    const root = await mkdtemp(join(tmpdir(), 'openlore-source-state-nongit-'));
    roots.push(root);
    expect(await captureSourceState(root)).toEqual({ commit: null, treeState: 'unknown' });
  });
});

describe('refreshPublishedSourceState (issue #877)', () => {
  // `analyze` short-circuits on an unchanged content fingerprint, but `commit` and
  // `sourceTreeState` were written only on the FULL path. Indexing a dirty tree and then
  // committing those very edits left the OLD commit and `dirty` in `fingerprint.json` on a clean,
  // current index. Three commands then read that as staleness — "2 source file(s) changed since.
  // Re-run analyze_codebase for a current answer" — and the remedy did not work, because `analyze`
  // short-circuited again. An agent was left with an answer it had been told not to trust and no
  // way to get a trusted one.
  // Under `.openlore/analysis/`, where the real artifact lives: `captureSourceState` excludes that
  // directory, so the record is not itself counted as the dirt it is reporting on.
  const fpPath = (root: string): string => join(root, '.openlore', 'analysis', 'fingerprint.json');
  const fingerprint = async (root: string): Promise<Record<string, unknown>> =>
    JSON.parse(await readFile(fpPath(root), 'utf-8')) as Record<string, unknown>;

  const repo = async (): Promise<string> => {
    const root = await mkdtemp(join(tmpdir(), 'openlore-refresh-state-'));
    roots.push(root);
    git(root, 'init', '-q', '.');
    await writeFile(join(root, 'a.ts'), 'export const a = 1;\n');
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'base');
    await mkdir(join(root, '.openlore', 'analysis'), { recursive: true });
    return root;
  };

  it('re-binds a stale commit and tree state to the current ones', async () => {
    const root = await repo();
    const stale = git(root, 'rev-parse', 'HEAD');
    // Written the way the full path writes it: the commit the index was built at, and `dirty`,
    // because the edits were in the working tree when the analysis ran.
    await writeFile(fpPath(root), JSON.stringify({
      hash: 'unchanged', commit: stale, sourceTreeState: 'dirty',
      computedAt: '2026-01-01T00:00:00.000Z', fileCount: 1,
    }));
    await writeFile(join(root, 'a.ts'), 'export const a = 2;\n');
    git(root, 'commit', '-qam', 'the very edits the index holds');
    const head = git(root, 'rev-parse', 'HEAD');
    expect(head).not.toBe(stale);

    const out = await refreshPublishedSourceState(root, fpPath(root));
    expect(out).toEqual({ refreshed: true, commit: head, treeState: 'clean' });
    const after = await fingerprint(root);
    expect(after.commit).toBe(head);
    expect(after.sourceTreeState).toBe('clean');
    // `hash` did not change, so it is not rewritten; `computedAt` records when the analysis RAN,
    // and resetting it would claim a build that did not happen and reset the age `status` reports.
    expect(after.hash).toBe('unchanged');
    expect(after.computedAt).toBe('2026-01-01T00:00:00.000Z');
    expect(after.fileCount).toBe(1);
  });

  it('reports no refresh, and writes nothing, when the fields already agree', async () => {
    const root = await repo();
    const head = git(root, 'rev-parse', 'HEAD');
    const record = JSON.stringify({ hash: 'h', commit: head, sourceTreeState: 'clean' });
    await writeFile(fpPath(root), record);
    const out = await refreshPublishedSourceState(root, fpPath(root));
    expect(out).toEqual({ refreshed: false, commit: head, treeState: 'clean' });
    // Byte-identical: a no-op refresh must not rewrite the artifact, which would move its mtime
    // and with it the age every "index built …" line reports.
    expect(await readFile(fpPath(root), 'utf-8')).toBe(record);
  });

  it('changes nothing when git, or the record, cannot be read', async () => {
    // A refresh is a convenience and is never a reason to lose a published record. Replacing a
    // known commit with `null` would also turn a reader's answerable staleness question into an
    // unanswerable one, which reads as "cannot assess" rather than as "current".
    const notGit = await mkdtemp(join(tmpdir(), 'openlore-refresh-nogit-'));
    roots.push(notGit);
    await mkdir(join(notGit, '.openlore', 'analysis'), { recursive: true });
    const kept = JSON.stringify({ hash: 'h', commit: 'deadbeef', sourceTreeState: 'dirty' });
    await writeFile(fpPath(notGit), kept);
    expect(await refreshPublishedSourceState(notGit, fpPath(notGit))).toBeUndefined();
    expect(await readFile(fpPath(notGit), 'utf-8')).toBe(kept);

    const root = await repo();
    // Absent, unparseable, and not an object: each leaves the file exactly as it was.
    expect(await refreshPublishedSourceState(root, join(root, 'nope.json'))).toBeUndefined();
    for (const junk of ['{ not json', '[]', 'null', '"a string"']) {
      await writeFile(fpPath(root), junk);
      expect(await refreshPublishedSourceState(root, fpPath(root)), junk).toBeUndefined();
      expect(await readFile(fpPath(root), 'utf-8'), junk).toBe(junk);
    }
  });
});
