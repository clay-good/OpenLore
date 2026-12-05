/**
 * What a session changed, against the record its first hook took (change:
 * make-stop-quiet-and-fast, task 1.1).
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, realpathSync, renameSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { dirtySnapshot, otherSessionsSince, sessionChanges, MAX_DIRTY_FILES } from './session-changes.js';

const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@e', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@e' };
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

function write(root: string, rel: string, content: string): void {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), content);
}

function repo(files: Record<string, string> = {}): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'olsesschange-')));
  dirs.push(root);
  for (const [rel, c] of Object.entries({ 'README.md': '# x\n', ...files })) write(root, rel, c);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root, env: GIT_ENV });
  execFileSync('git', ['add', '-A'], { cwd: root, env: GIT_ENV });
  execFileSync('git', ['commit', '-qm', 'init'], { cwd: root, env: GIT_ENV });
  return root;
}
const head = (root: string): string => execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, env: GIT_ENV, encoding: 'utf8' }).trim();

describe('dirtySnapshot', () => {
  it('is empty on a clean tree, and holds a hash per dirty path', async () => {
    const root = repo({ 'src/a.ts': 'a\n' });
    expect(await dirtySnapshot(root)).toEqual({});
    write(root, 'src/a.ts', 'b\n');
    write(root, 'src/new.ts', 'c\n');
    const snap = (await dirtySnapshot(root))!;
    expect(Object.keys(snap).sort()).toEqual(['src/a.ts', 'src/new.ts']);
    expect(snap['src/a.ts']).toMatch(/^[0-9a-f]{64}$/);
  });

  it('reads both halves of a staged rename, so neither path is missed', async () => {
    const root = repo({ 'src/a.ts': 'a\n' });
    renameSync(join(root, 'src/a.ts'), join(root, 'src/b.ts'));
    execFileSync('git', ['add', '-A'], { cwd: root, env: GIT_ENV });
    const snap = (await dirtySnapshot(root))!;
    expect(Object.keys(snap).sort()).toEqual(['src/a.ts', 'src/b.ts']);
    // The old path is gone from the tree, which is itself a recorded state.
    expect(snap['src/a.ts']).toBe('absent');
  });

  it('never counts OpenLore own bookkeeping', async () => {
    const root = repo();
    write(root, '.openlore/session-ledger/hook-delivered/x.json', '{}');
    expect(await dirtySnapshot(root)).toEqual({});
  });

  it('is undefined outside git, so nothing is attributed', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'olnogit-')));
    dirs.push(dir);
    expect(await dirtySnapshot(dir)).toBeUndefined();
  });

  it('is undefined past its path cap: a half snapshot would mis-attribute', async () => {
    const root = repo();
    for (let i = 0; i <= MAX_DIRTY_FILES; i++) write(root, `f/${i}.txt`, 'x');
    expect(await dirtySnapshot(root)).toBeUndefined();
  }, 60_000);
});

describe('sessionChanges', () => {
  it('is undefined with no record: not known is never "nothing changed"', async () => {
    expect(await sessionChanges(repo(), undefined)).toBeUndefined();
  });

  it('a file dirty before the session and untouched is not a change', async () => {
    const root = repo({ 'src/a.ts': 'a\n' });
    write(root, 'src/a.ts', 'b\n');
    const atStart = (await dirtySnapshot(root))!;
    expect(await sessionChanges(root, atStart, head(root))).toMatchObject({ files: [], commits: 0 });
  });

  it('an edit of a file that was already dirty is a change', async () => {
    const root = repo({ 'src/a.ts': 'a\n' });
    write(root, 'src/a.ts', 'b\n');
    const atStart = (await dirtySnapshot(root))!;
    write(root, 'src/a.ts', 'c\n');
    expect((await sessionChanges(root, atStart, head(root)))!.files).toEqual(['src/a.ts']);
  });

  it('a new file, a deletion, and a revert are all changes', async () => {
    const root = repo({ 'src/a.ts': 'a\n', 'src/b.ts': 'b\n' });
    write(root, 'src/a.ts', 'edited\n');
    const atStart = (await dirtySnapshot(root))!;
    write(root, 'src/a.ts', 'a\n'); // reverted to the committed content: no longer dirty
    unlinkSync(join(root, 'src/b.ts'));
    write(root, 'src/c.ts', 'c\n');
    expect((await sessionChanges(root, atStart, head(root)))!.files).toEqual(['src/a.ts', 'src/b.ts', 'src/c.ts']);
  });

  it('counts the commits the session made, and the files they touched', async () => {
    const root = repo({ 'src/a.ts': 'a\n' });
    const atStart = (await dirtySnapshot(root))!;
    const start = head(root);
    write(root, 'src/a.ts', 'b\n');
    execFileSync('git', ['commit', '-aqm', 'work'], { cwd: root, env: GIT_ENV });
    const changes = (await sessionChanges(root, atStart, start))!;
    expect(changes).toMatchObject({ files: ['src/a.ts'], commits: 1 });
  });

  it('discloses another session that wrote a hook record in this worktree', async () => {
    const root = repo();
    const dir = join(root, '.openlore/session-ledger/hook-delivered');
    write(root, '.openlore/session-ledger/hook-delivered/' + 'a'.repeat(24) + '.json', '{}');
    expect(otherSessionsSince(root, 'mine', 0)).toBe(1);
    // Its own record does not count as another session.
    const own = createHash('sha256').update('mine').digest('hex').slice(0, 24);
    writeFileSync(join(dir, `${own}.json`), '{}');
    expect(otherSessionsSince(root, 'mine', 0)).toBe(1);
    // Nor does one written before the session started.
    expect(otherSessionsSince(root, 'mine', Date.now() + 60_000)).toBe(0);
  });
});

describe('what is NOT this session work (round 1 review)', () => {
  it('names only the files dirty at the start whose content has not moved', async () => {
    const root = repo({ 'src/a.ts': 'export const a = 1;\n', 'src/b.ts': 'export const b = 1;\n' });
    // Dirty before the session: one of them is edited in it, the other is not.
    write(root, 'src/a.ts', 'export const a = 2;\n');
    write(root, 'src/b.ts', 'export const b = 2;\n');
    const atStart = (await dirtySnapshot(root))!;
    write(root, 'src/a.ts', 'export const a = 3;\n');
    const changes = (await sessionChanges(root, atStart, head(root)))!;
    expect(changes.files).toEqual(['src/a.ts']);
    // Not the session's work, so its findings are not the agent's. A file that was CLEAN at the
    // start is never here, even when the session did not touch it: a finding on it can still be
    // the session's doing (a deleted module's importer).
    expect(changes.preexisting).toEqual(['src/b.ts']);
  });

  it('a file untouched and clean at the start is neither changed nor pre-existing', async () => {
    const root = repo({ 'src/a.ts': 'export const a = 1;\n', 'src/untouched.ts': 'export const u = 1;\n' });
    const atStart = (await dirtySnapshot(root))!;
    write(root, 'src/a.ts', 'export const a = 2;\n');
    const changes = (await sessionChanges(root, atStart, head(root)))!;
    expect([changes.files, changes.preexisting]).toEqual([['src/a.ts'], []]);
  });

  it('withholds the whole answer when git cannot list what the commits touched', async () => {
    const root = repo({ 'src/a.ts': 'export const a = 1;\n' });
    const atStart = (await dirtySnapshot(root))!;
    write(root, 'src/a.ts', 'export const a = 2;\n');
    execFileSync('git', ['commit', '-aqm', 'work'], { cwd: root, env: GIT_ENV });
    // A start commit this repository does not hold (an unborn start, a reset to an unrelated
    // history): `git diff <that>..HEAD` fails, so the committed files are NOT KNOWN. An empty list
    // would read as "no file changed" and filter every finding away.
    expect(await sessionChanges(root, atStart, '0'.repeat(40))).toBeUndefined();
  });

  it('an unreadable path never compares equal to itself, so it counts as changed', async () => {
    const root = repo({ 'src/a.ts': 'export const a = 1;\n' });
    write(root, 'src/gone.ts', 'export const g = 1;\n');
    const atStart = (await dirtySnapshot(root))!;
    // Recorded as a path whose content could not be read on either side.
    const unknown = { ...atStart, 'src/unknown.ts': 'unreadable' };
    write(root, 'src/unknown.ts', 'export const u = 1;\n');
    const changes = (await sessionChanges(root, unknown, head(root)))!;
    expect(changes.files).toContain('src/unknown.ts');
    expect(changes.preexisting).not.toContain('src/unknown.ts');
  });

  it('hashes a monorepo project against the REPOSITORY root, not the project root', async () => {
    // git reports porcelain paths relative to the repository root, so a project analyzed at
    // `packages/app` sees `packages/app/src/a.ts`. Resolving that against the project root found
    // nothing, so every dirty path read as absent: no file was ever pre-existing, no stop was ever
    // quiet, and somebody else's change was handed back as the agent's (round 2 review).
    const repoRoot = repo({ 'packages/app/src/a.ts': 'export const a = 1;\n', 'packages/app/src/b.ts': 'export const b = 1;\n' });
    const project = join(repoRoot, 'packages/app');
    write(repoRoot, 'packages/app/src/a.ts', 'export const a = 2;\n');
    write(repoRoot, 'packages/app/src/b.ts', 'export const b = 2;\n');
    const atStart = (await dirtySnapshot(project))!;
    // A real hash, not the absent sentinel.
    expect(atStart['packages/app/src/a.ts']).toMatch(/^[0-9a-f]{64}$/);
    write(repoRoot, 'packages/app/src/a.ts', 'export const a = 3;\n');
    const changes = (await sessionChanges(project, atStart, head(repoRoot)))!;
    expect(changes.files).toEqual(['packages/app/src/a.ts']);
    expect(changes.preexisting).toEqual(['packages/app/src/b.ts']);
  });

  it('ignores OpenLore own bookkeeping below a repository root', async () => {
    const root = repo({ 'src/a.ts': 'export const a = 1;\n' });
    // git reports from the REPOSITORY root, so the directory can arrive with a prefix.
    const atStart = { 'packages/app/.openlore/session-ledger/x.json': 'abc' };
    const changes = (await sessionChanges(root, atStart, head(root)))!;
    expect(changes.files).toEqual([]);
  });
});
