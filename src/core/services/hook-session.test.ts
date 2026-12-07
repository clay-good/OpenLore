import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import {
  HOOK_MOMENTS, LOOP_MOMENTS, PUSHED_KINDS, LAST_SESSION_FILE, deliveredDir, previousSessionHead, previousSessionMark, commandNamesPath, deliveredPath, findingIdentity, markPushed, markShown, markUsed,
  armWait, awaitsEdit, markBriefed, readEvidenceYield, readSession, rearmWaits, releaseAwaitedEdits, wasBriefed, wasShown, writeSession,
  handBackOutcome, markFixed, markHandedBack, markSettledAtStop, wasHandedBack,
  type SessionRecord,
} from './hook-session.js';

const dirs: string[] = [];
const fresh = () => { const d = mkdtempSync(join(tmpdir(), 'olhooksession-')); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const HEAD = 'a'.repeat(40);
const rec = (keys: string[], startHead?: string): SessionRecord => ({ keys: new Set(keys), findings: {}, ...(startHead ? { startHead } : {}) });

describe('hook session record', () => {
  it('lists the prompt-submitted moment first, then every hook moment', () => {
    expect(LOOP_MOMENTS).toEqual(['prompt-submitted', ...HOOK_MOMENTS]);
  });

  it('round-trips the delivered keys and the start commit', async () => {
    const root = fresh();
    await writeSession(root, 's1', rec(['a', 'b'], HEAD));
    const { startedAt, ...read } = readSession(root, 's1');
    expect(read).toEqual(rec(['a', 'b'], HEAD));
    // The first write stamps when the session's record started (change: add-first-touch-file-briefing).
    expect(Number.isFinite(Date.parse(startedAt!))).toBe(true);
  });

  it('keeps the briefed files and the first start time across writes (change: add-first-touch-file-briefing)', async () => {
    const root = fresh();
    const a = rec(['a']);
    markBriefed(a, 'src/a.ts');
    a.startedAt = '2026-11-28T10:00:00.000Z';
    await writeSession(root, 's1', a);
    const b = rec(['b']);
    markBriefed(b, 'src/b.ts');
    markBriefed(b, 'src/a.ts');
    b.startedAt = '2026-11-28T11:00:00.000Z';
    await writeSession(root, 's1', b);
    const r = readSession(root, 's1');
    expect(r.briefed).toEqual(['src/a.ts', 'src/b.ts']);
    expect(r.startedAt).toBe('2026-11-28T10:00:00.000Z');
    expect(wasBriefed(r, 'src/a.ts') && wasBriefed(r, 'src/b.ts') && !wasBriefed(r, 'src/c.ts')).toBe(true);
  });

  it('merges with what a parallel hook of the same session wrote, and keeps the first start commit', async () => {
    const root = fresh();
    await writeSession(root, 's1', rec(['a'], HEAD));
    await writeSession(root, 's1', rec(['b'], 'b'.repeat(40)));
    const read = readSession(root, 's1');
    delete read.startedAt;
    expect(read).toEqual(rec(['a', 'b'], HEAD));
  });

  it('never writes or prunes through a symlinked record directory (a repository can commit one)', async () => {
    const root = fresh();
    const victim = fresh();
    writeFileSync(join(victim, 'precious-old.txt'), 'keep');
    const old = new Date(Date.now() - 30 * 24 * 3600 * 1000);
    utimesSync(join(victim, 'precious-old.txt'), old, old);
    mkdirSync(join(root, '.openlore', 'session-ledger'), { recursive: true });
    symlinkSync(victim, join(root, '.openlore', 'session-ledger', 'hook-delivered'));
    await writeSession(root, 's1', rec(['a']));
    expect(readdirSync(victim)).toEqual(['precious-old.txt']);
    // A symlinked session-ledger folder is refused the same way.
    const root1 = fresh();
    mkdirSync(join(root1, '.openlore'));
    symlinkSync(victim, join(root1, '.openlore', 'session-ledger'));
    await writeSession(root1, 's1', rec(['a']));
    expect(readdirSync(victim)).toEqual(['precious-old.txt']);
    // A symlinked .openlore itself is refused the same way.
    const root2 = fresh();
    symlinkSync(victim, join(root2, '.openlore'));
    await writeSession(root2, 's1', rec(['a']));
    expect(readdirSync(victim)).toEqual(['precious-old.txt']);
  });

  it('prunes only its own old records, never another file in the folder', async () => {
    const root = fresh();
    await writeSession(root, 'old', rec(['a']));
    const dir = dirname(deliveredPath(root, 'old'));
    const tmp = join(dir, `.${'a'.repeat(24)}.json.tmp-999-0`);
    writeFileSync(join(dir, 'notes.txt'), 'keep');
    writeFileSync(join(dir, 'config.json'), '{}');
    writeFileSync(tmp, 'partial');
    const old = new Date(Date.now() - 30 * 24 * 3600 * 1000);
    for (const f of [deliveredPath(root, 'old'), join(dir, 'notes.txt'), join(dir, 'config.json'), tmp]) utimesSync(f, old, old);
    await writeSession(root, 'new', rec(['b']));
    expect(existsSync(deliveredPath(root, 'old'))).toBe(false);
    // A stale temp file of an interrupted write is cleaned up too.
    expect(existsSync(tmp)).toBe(false);
    expect(existsSync(join(dir, 'notes.txt'))).toBe(true);
    expect(existsSync(join(dir, 'config.json'))).toBe(true);
  });

  it('without a session id, reads nothing and writes nothing', async () => {
    const root = fresh();
    await writeSession(root, undefined, rec(['a']));
    expect(existsSync(join(root, '.openlore'))).toBe(false);
    expect(readSession(root, undefined)).toEqual(rec([]));
  });

  it('reads an older array-shaped record, and fails open on a corrupt one', () => {
    const root = fresh();
    mkdirSync(dirname(deliveredPath(root, 'old')), { recursive: true });
    writeFileSync(deliveredPath(root, 'old'), JSON.stringify(['k1', 7, 'k2']));
    expect(readSession(root, 'old')).toEqual(rec(['k1', 'k2']));
    writeFileSync(deliveredPath(root, 'bad'), '{"keys": [');
    expect(readSession(root, 'bad')).toEqual(rec([]));
    writeFileSync(deliveredPath(root, 'head'), JSON.stringify({ keys: [], startHead: 'not-a-sha' }));
    expect(readSession(root, 'head')).toEqual(rec([]));
  });

  it('reads a record written by the current release (keys and start commit, no findings)', () => {
    const root = fresh();
    mkdirSync(dirname(deliveredPath(root, 's')), { recursive: true });
    writeFileSync(deliveredPath(root, 's'), JSON.stringify({ startHead: HEAD, keys: ['generated:gen/a.go'] }));
    expect(readSession(root, 's')).toEqual(rec(['generated:gen/a.go'], HEAD));
  });

  it('removes records untouched for a week when it writes', async () => {
    const root = fresh();
    await writeSession(root, 'old', rec(['x']));
    const weekAgo = (Date.now() - 8 * 24 * 3600 * 1000) / 1000;
    utimesSync(deliveredPath(root, 'old'), weekAgo, weekAgo);
    await writeSession(root, 'new', rec(['y']));
    expect(existsSync(deliveredPath(root, 'old'))).toBe(false);
    expect(JSON.parse(readFileSync(deliveredPath(root, 'new'), 'utf8')).keys).toEqual(['y']);
  });
});

describe('finding identity (design section 3)', () => {
  const unresolved = (lineText: string) => findingIdentity('unresolved-internal-import', './missing', { path: 'src/a.ts', lineText });

  it('is code + subject + proof; its id is the first 8 hex characters', () => {
    const { identity, id } = unresolved("import { x } from './missing';");
    expect(identity).toMatch(/^[0-9a-f]{64}$/);
    expect(id).toBe(identity.slice(0, 8));
    expect(findingIdentity('other-code', './missing', { path: 'src/a.ts', lineText: "import { x } from './missing';" }).identity).not.toBe(identity);
  });

  it('a line shift keeps the identity: the line number is not part of it, and whitespace is normalized', () => {
    expect(unresolved("import { x } from './missing';").identity).toBe(unresolved("  import {  x }  from './missing';  ").identity);
  });

  it('a changed cited line is a new identity', () => {
    expect(unresolved("import { x } from './missing';").identity).not.toBe(unresolved("import { x, y } from './missing';").identity);
  });

  it('without a cited line, the discriminator is the proof', () => {
    const a = findingIdentity('test-disabled', 'src/f.test.ts', { path: 'src/f.test.ts', discriminator: 'b' });
    expect(findingIdentity('test-disabled', 'src/f.test.ts', { path: 'src/f.test.ts', discriminator: 'b' }).identity).toBe(a.identity);
    expect(findingIdentity('test-disabled', 'src/f.test.ts', { path: 'src/f.test.ts', discriminator: 'c' }).identity).not.toBe(a.identity);
  });
});

describe('shown findings in the session record', () => {
  const f = { code: 'test-disabled', subject: 'src/f.test.ts' };
  const id = findingIdentity(f.code, f.subject).identity;

  it('is shown once per audience, and the record round-trips', async () => {
    const root = fresh();
    const r = rec([]);
    expect(wasShown(r, id, 'agent')).toBe(false);
    markShown(r, id, f, 'after-tools', 'agent');
    expect(wasShown(r, id, 'agent')).toBe(true);
    expect(wasShown(r, id, 'user')).toBe(false);
    await writeSession(root, 's1', r);
    const back = readSession(root, 's1');
    expect(wasShown(back, id, 'agent')).toBe(true);
    expect(back.findings[id]).toMatchObject({ code: 'test-disabled', subject: 'src/f.test.ts', moment: 'after-tools', audiences: ['agent'] });
  });

  it('merges the audiences parallel hooks recorded', async () => {
    const root = fresh();
    const a = rec([]);
    markShown(a, id, f, 'after-tools', 'agent');
    await writeSession(root, 's1', a);
    const b = rec([]);
    markShown(b, id, f, 'before-stop', 'user');
    await writeSession(root, 's1', b);
    expect(readSession(root, 's1').findings[id].audiences.sort()).toEqual(['agent', 'user']);
  });

  it('a new session starts clean', async () => {
    const root = fresh();
    const r = rec([]);
    markShown(r, id, f, 'after-tools', 'agent');
    await writeSession(root, 's1', r);
    expect(wasShown(readSession(root, 's2'), id, 'agent')).toBe(false);
  });

  it('drops malformed finding entries instead of failing', () => {
    const root = fresh();
    mkdirSync(dirname(deliveredPath(root, 's')), { recursive: true });
    writeFileSync(deliveredPath(root, 's'), JSON.stringify({ keys: [], findings: { nothex: {}, [id]: { code: 1 }, ['b'.repeat(64)]: { code: 'c', subject: 's', audiences: ['agent', 'bot'] } } }));
    expect(Object.keys(readSession(root, 's').findings)).toEqual(['b'.repeat(64)]);
    expect(readSession(root, 's').findings['b'.repeat(64)].audiences).toEqual(['agent']);
  });
});

describe('pushed evidence (change: add-pushed-evidence-yield)', () => {
  const at = (iso: string) => new Date(iso);
  const line = (r: SessionRecord) => Object.values(r.pushed ?? {})[0];

  it('stores a pushed line with its moment, kind, and references, never its text', async () => {
    const root = fresh();
    const r = rec([]);
    expect(markPushed(r, 'prompt-submitted', 'briefing-function', { files: ['./src/api/routes.ts'], symbols: [{ name: 'route', file: 'src/api/routes.ts' }] })).toBeDefined();
    await writeSession(root, 's1', r);
    const raw = readFileSync(deliveredPath(root, 's1'), 'utf-8');
    const stored = Object.values((JSON.parse(raw) as { pushed: Record<string, Record<string, unknown>> }).pushed)[0];
    expect(Object.keys(stored).sort()).toEqual(['at', 'files', 'kind', 'moment', 'symbols', 'tests']);
    expect(stored).toMatchObject({ moment: 'prompt-submitted', kind: 'briefing-function', files: ['src/api/routes.ts'], symbols: [{ name: 'route', file: 'src/api/routes.ts' }], tests: [] });
    expect(line(readSession(root, 's1'))).toMatchObject({ kind: 'briefing-function', files: ['src/api/routes.ts'] });
  });

  it('records nothing for a line that names nothing, and the kind list is closed', () => {
    const r = rec([]);
    expect(markPushed(r, 'after-tools', 'edit-loop', { files: [], symbols: [], tests: [] })).toBeUndefined();
    expect(r.pushed).toBeUndefined();
    // @ts-expect-error an unknown kind is rejected by the type
    markPushed(r, 'after-tools', 'made-up-kind', { files: ['a.ts'] });
    expect(PUSHED_KINDS).not.toContain('made-up-kind');
  });

  it('a later read or edit of a named file marks the line used; another file does not', () => {
    const r = rec([]);
    markPushed(r, 'prompt-submitted', 'briefing-files', { files: ['src/api/routes.ts'] }, at('2026-11-28T10:00:00Z'));
    expect(markUsed(r, { kind: 'read', files: ['src/api/other.ts'] })).toBe(0);
    expect(line(r).usedAt).toBeUndefined();
    expect(markUsed(r, { kind: 'read', files: ['src/api/routes.ts'] }, at('2026-11-28T10:01:00Z'))).toBe(1);
    expect(line(r)).toMatchObject({ usedAt: '2026-11-28T10:01:00.000Z', usedBy: 'read' });
    // Counted once, at its first use.
    expect(markUsed(r, { kind: 'edit', files: ['src/api/routes.ts'] })).toBe(0);
    expect(line(r).usedBy).toBe('read');
  });

  it('a command marks the line used only when it holds a named test path as a whole path', () => {
    const r = rec([]);
    markPushed(r, 'before-stop', 'test-runs', { tests: ['src/f.test.ts'] });
    expect(markUsed(r, { kind: 'command', text: 'npx vitest run src/f.test.tsx' })).toBe(0);
    expect(markUsed(r, { kind: 'command', text: 'npx vitest run lib/src/f.test.ts.bak' })).toBe(0);
    expect(markUsed(r, { kind: 'command', text: 'echo src/f.ts' })).toBe(0);
    expect(markUsed(r, { kind: 'command', text: 'npx vitest run "./src/f.test.ts" -t a' })).toBe(1);
    expect(line(r).usedBy).toBe('command');
    expect(commandNamesPath('vitest run mysrc/f.test.ts', 'src/f.test.ts')).toBe(false);
    // Another directory's file of the same relative path is not the named test (round 1).
    expect(commandNamesPath('cat vendor/src/f.test.ts', 'src/f.test.ts')).toBe(false);
    expect(commandNamesPath('vitest run /elsewhere/src/f.test.ts', 'src/f.test.ts', '/repo')).toBe(false);
    // The repository's own absolute path, `./`, and Windows separators name it.
    expect(commandNamesPath('vitest run /repo/src/f.test.ts', 'src/f.test.ts', '/repo')).toBe(true);
    expect(commandNamesPath('vitest run /repo/src/f.test.ts', 'src/f.test.ts', '/repo/')).toBe(true);
    expect(commandNamesPath('vitest run ./src/f.test.ts:12', 'src/f.test.ts')).toBe(true);
    expect(commandNamesPath('vitest run src\\f.test.ts', 'src/f.test.ts')).toBe(true);
    expect(commandNamesPath('vitest run C:\\repo\\src\\f.test.ts', 'src/f.test.ts', 'C:\\repo')).toBe(true);
    expect(commandNamesPath('vitest run c:\\repo\\src\\f.test.ts', 'src/f.test.ts', 'C:\\repo')).toBe(true);
    // Only the first 64 KB of a command is read for test paths.
    const r2 = rec([]);
    markPushed(r2, 'before-stop', 'test-runs', { tests: ['src/f.test.ts'] });
    expect(markUsed(r2, { kind: 'command', text: `${'x'.repeat(70_000)} src/f.test.ts` })).toBe(0);
  });

  it('an OpenLore tool call marks the line used only for a named symbol served after the push', () => {
    const r = rec([]);
    markPushed(r, 'after-tools', 'background-change', { files: ['src/f.ts'], symbols: [{ name: 'f', file: 'src/f.ts' }] }, at('2026-11-28T10:00:00Z'));
    expect(markUsed(r, { kind: 'tool', served: [{ name: 'f', file: 'src/f.ts', servedAt: '2026-11-28T09:59:00Z' }] })).toBe(0);
    expect(markUsed(r, { kind: 'tool', served: [{ name: 'g', file: 'src/f.ts', servedAt: '2026-11-28T10:05:00Z' }] })).toBe(0);
    expect(markUsed(r, { kind: 'tool', served: [{ name: 'f', file: 'src/f.ts', servedAt: '2026-11-28T10:05:00Z' }] })).toBe(1);
    expect(line(r)).toMatchObject({ usedAt: '2026-11-28T10:05:00.000Z', usedBy: 'tool' });
  });

  it('a line pushed before an edit is not followed by that edit, only by a later one (rounds 1, 2)', async () => {
    const r = rec([]);
    armWait(markPushed(r, 'before-edit', 'pending-reference', { files: ['src/main.ts'] })!);
    // The landed edit clears the wait and is counted as a change, not a use.
    expect(markUsed(r, { kind: 'edit', files: ['src/main.ts'] })).toBe(1);
    expect(line(r).usedAt).toBeUndefined();
    expect(awaitsEdit(line(r))).toBe(false);
    expect(markUsed(r, { kind: 'edit', files: ['src/main.ts'] })).toBe(1);
    expect(line(r).usedBy).toBe('edit');
    // A denied call never lands: the next call's before-edit releases the wait...
    const d = rec([]);
    armWait(markPushed(d, 'before-edit', 'pending-reference', { files: ['src/main.ts'] })!);
    expect(releaseAwaitedEdits(d, ['src/other.ts'])).toBe(0);
    expect(awaitsEdit(line(d))).toBe(true);
    expect(releaseAwaitedEdits(d, ['src/main.ts'])).toBe(1);
    // ...unless that call states the same line again: then it waits for this call's edit too.
    expect(rearmWaits(d, 'pending-reference', ['src/main.ts'])).toBe(1);
    expect(markUsed(d, { kind: 'edit', files: ['src/main.ts'] })).toBe(1);
    expect(line(d).usedAt).toBeUndefined();
    expect(rearmWaits(d, 'generated-file', ['src/main.ts'])).toBe(0);
    // The wait survives the record.
    const root = fresh();
    const w = rec([]);
    armWait(markPushed(w, 'before-edit', 'pending-reference', { files: ['src/main.ts'] })!);
    await writeSession(root, 's1', w);
    expect(awaitsEdit(line(readSession(root, 's1')))).toBe(true);
  });

  it('a merge keeps the later of two wait changes (round 2)', async () => {
    const root = fresh();
    const w = rec([]);
    armWait(markPushed(w, 'before-edit', 'pending-reference', { files: ['src/main.ts'] })!, new Date(Date.now() - 10_000));
    await writeSession(root, 's1', w);
    const stale = readSession(root, 's1');
    const fresh1 = readSession(root, 's1');
    markUsed(fresh1, { kind: 'edit', files: ['src/main.ts'] }); // clears the wait
    await writeSession(root, 's1', fresh1);
    await writeSession(root, 's1', stale); // a parallel hook that read before the clear
    expect(awaitsEdit(line(readSession(root, 's1')))).toBe(false);
    // And a later re-arm wins over the earlier clear.
    const again = readSession(root, 's1');
    rearmWaits(again, 'pending-reference', ['src/main.ts'], new Date(Date.now() + 1000));
    await writeSession(root, 's1', again);
    expect(awaitsEdit(line(readSession(root, 's1')))).toBe(true);
  });

  it('a command event stays bounded at the record\'s caps (round 4)', () => {
    const r = rec([]);
    for (let i = 0; i < 2000; i++) markPushed(r, 'before-stop', 'test-runs', { tests: Array.from({ length: 20 }, (_, k) => 'x'.repeat(k + 1)) });
    const start = Date.now();
    markUsed(r, { kind: 'command', text: 'x'.repeat(64 * 1024), root: '/r', cwd: '/r' });
    expect(Date.now() - start).toBeLessThan(1500);
  });

  it('a bare test path is read from the command\'s working directory (round 2)', () => {
    expect(commandNamesPath('npx vitest run src/f.test.ts', 'src/f.test.ts', '/r', '/r/pkg/a')).toBe(false);
    expect(commandNamesPath('npx vitest run src/f.test.ts', 'pkg/a/src/f.test.ts', '/r', '/r/pkg/a')).toBe(true);
    expect(commandNamesPath('npx vitest run ./src/f.test.ts', 'pkg/a/src/f.test.ts', '/r', '/r/pkg/a')).toBe(true);
    expect(commandNamesPath('npx vitest run /r/src/f.test.ts', 'src/f.test.ts', '/r', '/r/pkg/a')).toBe(true);
    expect(commandNamesPath('npx vitest run src/f.test.ts', 'src/f.test.ts', '/r', '/r')).toBe(true);
    expect(commandNamesPath('npx vitest run src/f.test.ts', 'src/f.test.ts', '/r', '/elsewhere')).toBe(false);
    // A command that changes directory first reads a bare path from elsewhere (round 4).
    expect(commandNamesPath('cd packages/web && npx vitest run src/f.test.ts', 'src/f.test.ts', '/r', '/r')).toBe(false);
    expect(commandNamesPath('cd /x && npx vitest run ./src/f.test.ts', 'src/f.test.ts', '/r', '/r')).toBe(false);
    expect(commandNamesPath('pushd web; vitest src/f.test.ts', 'src/f.test.ts', '/r', '/r')).toBe(false);
    expect(commandNamesPath('npm --prefix web test -- src/f.test.ts', 'src/f.test.ts', '/r', '/r')).toBe(false);
    expect(commandNamesPath('git -C web log src/f.test.ts', 'src/f.test.ts', '/r', '/r')).toBe(false);
    expect(commandNamesPath('cd web && npx vitest run /r/src/f.test.ts', 'src/f.test.ts', '/r', '/r')).toBe(true);
    // A word that only contains "cd" does not.
    expect(commandNamesPath('abcd src/f.test.ts', 'src/f.test.ts', '/r', '/r')).toBe(true);
  });

  it('a leading cd moves the directory a bare path is read from; other directory changes refuse it (round 5)', () => {
    const N = (cmd: string, path: string, cwd = '/r') => commandNamesPath(cmd, path, '/r', cwd);
    // The agent's usual form: cd to the root, then run.
    expect(N('cd /r && npx vitest run src/a.test.ts', 'src/a.test.ts')).toBe(true);
    expect(N('cd "/r" ; npx vitest run ./src/a.test.ts', 'src/a.test.ts', '/elsewhere')).toBe(true);
    // cd into a package: its own bare path is re-based.
    expect(N('cd packages/web && npx vitest run src/index.test.ts', 'packages/web/src/index.test.ts')).toBe(true);
    expect(N('cd packages/web && npx vitest run src/index.test.ts', 'src/index.test.ts')).toBe(false);
    // From a subfolder cwd, a cd to a sibling package runs that package's test (the round-5 false use).
    expect(N('cd ../web && npx vitest run src/index.test.ts', 'packages/api/src/index.test.ts', '/r/packages/api')).toBe(false);
    expect(N('cd ../web && npx vitest run src/index.test.ts', 'packages/web/src/index.test.ts', '/r/packages/api')).toBe(true);
    // A cd above the root, or to a place it cannot read (a variable), counts nothing bare.
    expect(N('cd .. && vitest run src/a.test.ts', 'src/a.test.ts')).toBe(false);
    expect(N('cd $DIR && vitest run src/a.test.ts', 'src/a.test.ts')).toBe(false);
    // Directory changes elsewhere in the command refuse bare matches.
    for (const cmd of [
      'bash -c "cd pkg && vitest run src/a.test.ts"', "sh -c 'cd pkg && vitest run src/a.test.ts'",
      'make -Cpkg test src/a.test.ts', 'pnpm --filter pkg exec vitest run src/a.test.ts', 'pnpm -F pkg exec vitest run src/a.test.ts',
      'popd; vitest run src/a.test.ts', 'yarn workspace pkg vitest run src/a.test.ts', 'npm -w pkg test -- src/a.test.ts',
      'vitest run x; cd pkg && vitest run src/a.test.ts',
    ]) expect(N(cmd, 'src/a.test.ts')).toBe(false);
    // Flags that do not change directory do not refuse it.
    expect(N('npx playwright test src/a.test.ts --project=chromium', 'src/a.test.ts')).toBe(true);
    expect(N('npx vitest run src/a.test.ts --project unit', 'src/a.test.ts')).toBe(true);
  });

  it('a parallel hook\'s use survives the merge', async () => {
    const root = fresh();
    const r = rec([]);
    markPushed(r, 'after-tools', 'phantom-reference', { files: ['src/g.ts'] });
    await writeSession(root, 's1', r);
    const a = readSession(root, 's1');
    const b = readSession(root, 's1');
    markUsed(a, { kind: 'edit', files: ['src/g.ts'] });
    await writeSession(root, 's1', a);
    await writeSession(root, 's1', b); // b read the record before a's use
    expect(line(readSession(root, 's1')).usedBy).toBe('edit');
  });

  it('drops a malformed or foreign pushed entry', () => {
    const root = fresh();
    mkdirSync(dirname(deliveredPath(root, 's')), { recursive: true });
    const ok = { moment: 'after-tools', kind: 'edit-loop', at: '2026-11-28T10:00:00Z', files: ['a.ts'], symbols: [], tests: [] };
    writeFileSync(deliveredPath(root, 's'), JSON.stringify({ keys: [], findings: {}, pushed: {
      '0123456789abcdef': ok, 'not-an-id': ok, 'aaaaaaaaaaaaaaaa': { ...ok, kind: 'made-up' }, 'bbbbbbbbbbbbbbbb': { ...ok, moment: 'nope' },
      'cccccccccccccccc': { ...ok, files: [] }, 'dddddddddddddddd': { ...ok, usedAt: 'x', usedBy: 'edit' },
    } }));
    const p = readSession(root, 's').pushed!;
    expect(Object.keys(p).sort()).toEqual(['0123456789abcdef', 'dddddddddddddddd']);
    expect(p.dddddddddddddddd.usedAt).toBeUndefined();
  });

  it('counts pushed and used lines per moment and kind over the last 7 days', async () => {
    const root = fresh();
    const now = Date.now();
    const r1 = rec([]);
    markPushed(r1, 'after-tools', 'phantom-reference', { files: ['a.ts'] }, new Date(now - 3600_000));
    markPushed(r1, 'after-tools', 'phantom-reference', { files: ['b.ts'] }, new Date(now - 3600_000));
    markPushed(r1, 'after-tools', 'phantom-reference', { files: ['c.ts'] }, new Date(now - 8 * 24 * 3600_000)); // before the window
    markUsed(r1, { kind: 'edit', files: ['a.ts'] });
    await writeSession(root, 's1', r1);
    const r2 = rec([]);
    markPushed(r2, 'prompt-submitted', 'briefing-files', { files: ['a.ts'] }, new Date(now - 60_000));
    await writeSession(root, 's2', r2);
    expect(readEvidenceYield(root, now)).toEqual([
      { moment: 'prompt-submitted', kind: 'briefing-files', pushed: 1, used: 0 },
      { moment: 'after-tools', kind: 'phantom-reference', pushed: 2, used: 1 },
    ]);
    expect(readEvidenceYield(fresh(), now)).toEqual([]);
  });

  it('status skips a FIFO, an oversized record, and a symlinked record folder (round 2)', async () => {
    const root = fresh();
    const r1 = rec([]);
    markPushed(r1, 'after-tools', 'edit-loop', { files: ['a.ts'] });
    await writeSession(root, 's1', r1);
    const dir = dirname(deliveredPath(root, 's1'));
    if (process.platform !== 'win32') execFileSync('mkfifo', [join(dir, 'a'.repeat(24) + '.json')]);
    // An oversized record holding a real line is skipped whole.
    const big = { pushed: { '0123456789abcdef': { moment: 'after-tools', kind: 'edit-loop', at: new Date().toISOString(), files: ['z.ts'], symbols: [], tests: [] } } };
    writeFileSync(join(dir, 'b'.repeat(24) + '.json'), JSON.stringify(big) + ' '.repeat(33 * 1024 * 1024));
    // Returns (a FIFO would block a plain open) and counts the one real record.
    expect(readEvidenceYield(root)).toEqual([{ moment: 'after-tools', kind: 'edit-loop', pushed: 1, used: 0 }]);
    const linked = fresh();
    mkdirSync(join(linked, '.openlore'));
    symlinkSync(join(root, '.openlore', 'session-ledger'), join(linked, '.openlore', 'session-ledger'));
    expect(readEvidenceYield(linked)).toEqual([]);
  });
});

describe('a read follows only lines pushed before it began (change: add-first-touch-file-briefing)', () => {
  it('a line pushed by a parallel read after this read began is not marked used', () => {
    const r = rec([]);
    const line = markPushed(r, 'after-read', 'first-touch-callers', { files: ['src/a.ts'] }, new Date('2026-11-28T10:00:05Z'))!;
    expect(markUsed(r, { kind: 'read', files: ['src/a.ts'], before: Date.parse('2026-11-28T10:00:04Z') })).toBe(0);
    expect(line.usedAt).toBeUndefined();
    expect(markUsed(r, { kind: 'read', files: ['src/a.ts'], before: Date.parse('2026-11-28T10:00:06Z') })).toBe(1);
    expect(line.usedBy).toBe('read');
  });

  it('keeps a briefed path as written, however long', async () => {
    const root = fresh();
    const r = rec([]);
    const long = `src/${'d/'.repeat(400)}f.ts`;
    markBriefed(r, long);
    markBriefed(r, 'src\\odd.ts');
    await writeSession(root, 's1', r);
    const back = readSession(root, 's1');
    expect(wasBriefed(back, long) && wasBriefed(back, 'src\\odd.ts')).toBe(true);
  });
});

describe.skipIf(process.platform === 'win32')('the off switch never hangs on a hostile config (review round 2)', () => {
  it('a config.json that is a symlink to a device is not read: the moment is on, at once', async () => {
    const { symlinkSync, mkdirSync: mk } = await import('node:fs');
    const { momentDisabled, readSmallRegularFile } = await import('./hook-session.js');
    const root = fresh();
    mk(join(root, '.openlore'), { recursive: true });
    symlinkSync('/dev/zero', join(root, '.openlore', 'config.json'));
    const t = Date.now();
    expect(momentDisabled(root, 'after-read')).toBe(false);
    expect(readSmallRegularFile(join(root, '.openlore', 'config.json'), 1024)).toBeUndefined();
    expect(Date.now() - t).toBeLessThan(1_000);
  });

  it('a config.json that is a symlink to a real config is read (a shared or managed config)', async () => {
    const { symlinkSync, mkdirSync: mk } = await import('node:fs');
    const { momentDisabled } = await import('./hook-session.js');
    const root = fresh();
    const shared = fresh();
    writeFileSync(join(shared, 'config.json'), JSON.stringify({ hooks: { 'before-stop': false } }));
    mk(join(root, '.openlore'), { recursive: true });
    symlinkSync(join(shared, 'config.json'), join(root, '.openlore', 'config.json'));
    expect(momentDisabled(root, 'before-stop')).toBe(true);
    expect(momentDisabled(root, 'after-read')).toBe(false);
  });
});

describe('the record lock is bounded (review round 3)', () => {
  const lockOf = (root: string, sid: string) => join(dirname(deliveredPath(root, sid)), `.${deliveredPath(root, sid).slice(-29, -5)}.lock`);

  it('a lock left by a killed writer is taken over at once', async () => {
    const root = fresh();
    await writeSession(root, 's1', rec(['a']));
    writeFileSync(lockOf(root, 's1'), '');
    // Comfortably past the stale threshold, rather than just past the value it had when this test
    // was written: the threshold is now well above the longest plausible hold, because a takeover
    // while the holder is still live puts two writers on the record.
    const old = new Date(Date.now() - 120_000);
    utimesSync(lockOf(root, 's1'), old, old);
    const t = Date.now();
    await writeSession(root, 's1', rec(['b']));
    expect(Date.now() - t).toBeLessThan(150);
    expect([...readSession(root, 's1').keys].sort()).toEqual(['a', 'b']);
    expect(existsSync(lockOf(root, 's1'))).toBe(false);
  });

  it('a live lock is waited for a bounded time, then the write is dropped rather than made unlocked', async () => {
    // This case used to assert the opposite — that past the wait "the write goes ahead". It went
    // ahead WITHOUT the lock, which is the lost-update case the lock exists to prevent: the
    // read-merge-write of a hook that skipped the lock can drop what a sibling merged between its
    // own read and its rename. Dropping this hook's own update is the lesser loss, and is the same
    // best-effort degradation writeSession already takes for a record it cannot read.
    // What is still asserted here is the property this case was added for: the wait is BOUNDED, so
    // a hook never hangs behind another's lock.
    const root = fresh();
    await writeSession(root, 's1', rec(['a']));
    writeFileSync(lockOf(root, 's1'), '');
    const t = Date.now();
    await writeSession(root, 's1', rec(['b']));
    const ms = Date.now() - t;
    expect(ms).toBeGreaterThanOrEqual(950);
    expect(ms).toBeLessThan(15_000);
    expect([...readSession(root, 's1').keys].sort()).toEqual(['a']);
    // Not ours: the other holder's lock stays.
    expect(existsSync(lockOf(root, 's1'))).toBe(true);
  }, 30_000);
});

describe('the previous session\'s last commit (change: add-session-catch-up-briefing)', () => {
  /** A git repository with one commit; returns its sha. */
  const repo = (root: string): string => {
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: root, encoding: 'utf8' }).trim();
    git('init', '-q');
    writeFileSync(join(root, 'a.txt'), '1');
    git('add', '.');
    git('commit', '-q', '-m', 'one');
    return git('rev-parse', 'HEAD');
  };
  const commit = (root: string, file: string): string => {
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: root, encoding: 'utf8' }).trim();
    writeFileSync(join(root, file), String(Math.random()));
    git('add', '.');
    git('commit', '-q', '-m', file);
    return git('rev-parse', 'HEAD');
  };
  const lastFile = (root: string) => join(deliveredDir(root), LAST_SESSION_FILE);

  it('each write records the head at that write and the ledger size', async () => {
    const root = fresh();
    const one = repo(root);
    await writeSession(root, 's1', rec(['a']));
    const first = JSON.parse(readFileSync(lastFile(root), 'utf8'));
    expect(first.last.head).toBe(one);
    expect(first.last.ledgerBytes).toBe(0);
    const two = commit(root, 'b.txt');
    mkdirSync(join(root, '.openlore', 'decisions'), { recursive: true });
    writeFileSync(join(root, '.openlore', 'decisions', 'ledger.jsonl'), '{"id":"abcd1234"}\n');
    await writeSession(root, 's1', rec(['b']));
    const second = JSON.parse(readFileSync(lastFile(root), 'utf8'));
    expect(second.last.head).toBe(two);
    expect(second.last.ledgerBytes).toBe(18);
    // The ledger's identity: a hash of its first line, so a replaced ledger is told apart.
    expect(second.last.ledgerId).toMatch(/^[0-9a-f]{16}$/);
    expect(first.last.ledgerId).toBeUndefined();
    // The same session writing again keeps no prior of itself.
    expect(second.prior).toBeUndefined();
  });

  it('a prune of week-old records leaves the file in place', async () => {
    const root = fresh();
    const one = repo(root);
    await writeSession(root, 'old', rec(['x']));
    const monthAgo = (Date.now() - 30 * 24 * 3600 * 1000) / 1000;
    utimesSync(deliveredPath(root, 'old'), monthAgo, monthAgo);
    utimesSync(lastFile(root), monthAgo, monthAgo);
    // A different session's write prunes; a read for a third session still finds a base.
    const raw = readFileSync(lastFile(root), 'utf8');
    await writeSession(root, 'new', rec(['y']));
    expect(existsSync(deliveredPath(root, 'old'))).toBe(false);
    expect(existsSync(lastFile(root))).toBe(true);
    expect(JSON.parse(raw).last.head).toBe(one);
    expect(previousSessionHead(root, 'new')).toBe(one);
  });

  it('a new session gets the old head; the same session gets nothing', async () => {
    const root = fresh();
    const one = repo(root);
    await writeSession(root, 's1', rec(['a']));
    commit(root, 'b.txt');
    expect(previousSessionHead(root, 's2')).toBe(one);
    expect(previousSessionHead(root, 's1')).toBeUndefined();
    expect(previousSessionHead(root, undefined)).toBeUndefined();
  });

  it('a session whose first write came before its first prompt still finds the session before it', async () => {
    const root = fresh();
    const one = repo(root);
    await writeSession(root, 's1', rec(['a']));
    const two = commit(root, 'b.txt');
    await writeSession(root, 's2', rec(['b']));
    expect(previousSessionHead(root, 's2')).toBe(one);
    // A third session sees the newest writer.
    expect(previousSessionHead(root, 's3')).toBe(two);
    expect(previousSessionMark(root, 's3')?.ledgerBytes).toBe(0);
  });

  it('a missing or malformed file gets nothing', async () => {
    const root = fresh();
    repo(root);
    expect(previousSessionHead(root, 's2')).toBeUndefined();
    mkdirSync(deliveredDir(root), { recursive: true });
    for (const bad of ['{', '[]', '{"last":{"session":"x","head":"' + 'a'.repeat(40) + '"}}', JSON.stringify({ last: { session: 'f'.repeat(24), head: 'HEAD~1' } })]) {
      writeFileSync(lastFile(root), bad);
      expect(previousSessionHead(root, 's2')).toBeUndefined();
    }
  });

  it('outside a git repository the mark has no head', async () => {
    const root = fresh();
    await writeSession(root, 's1', rec(['a']));
    expect(previousSessionMark(root, 's2')).toBeDefined();
    expect(previousSessionHead(root, 's2')).toBeUndefined();
  });

  it('is never read through a symlinked record directory', async () => {
    const root = fresh();
    const elsewhere = fresh();
    writeFileSync(join(elsewhere, LAST_SESSION_FILE), JSON.stringify({ last: { session: 'f'.repeat(24), head: 'a'.repeat(40) } }));
    mkdirSync(join(root, '.openlore', 'session-ledger'), { recursive: true });
    symlinkSync(elsewhere, join(root, '.openlore', 'session-ledger', 'hook-delivered'));
    expect(previousSessionHead(root, 's2')).toBeUndefined();
  });
});

describe('hand-backs at stop (change: add-verification-feedback-loop, task 4.2)', () => {
  const id = (n: string) => findingIdentity('cycle-introduced', n).identity;
  const meta = (n: string) => ({ code: 'cycle-introduced', subject: n, check: 'import_cycles', file: 'src/a.ts' });

  it('records the hand-back, and round-trips it through the session file', async () => {
    const root = fresh();
    const r = rec([]);
    markHandedBack(r, id('x'), meta('x'), new Date('2026-11-28T10:00:00Z'));
    expect(wasHandedBack(r, id('x'))).toBe(true);
    expect(wasHandedBack(r, id('y'))).toBe(false);
    expect(r.findings[id('x')]).toMatchObject({ moment: 'before-stop', audiences: ['agent'], state: 'open', handedBackAt: '2026-11-28T10:00:00.000Z' });
    await writeSession(root, 's1', r);
    expect(readSession(root, 's1').findings[id('x')].handedBackAt).toBe('2026-11-28T10:00:00.000Z');
  });

  it('a parallel write without the hand-back does not erase it', async () => {
    const root = fresh();
    const a = rec([]);
    markHandedBack(a, id('x'), meta('x'));
    await writeSession(root, 's1', a);
    // Another hook read the record before the hand-back and writes the finding without it.
    const b = rec([]);
    markShown(b, id('x'), meta('x'), 'after-tools', 'agent');
    await writeSession(root, 's1', b);
    expect(wasHandedBack(readSession(root, 's1'), id('x'))).toBe(true);
  });

  it('outcomes: fixed once a completed check no longer reports it, decided when a decision cites its id, else open', () => {
    const r = rec([]);
    for (const n of ['fixed', 'decided', 'open', 'unsettled']) markHandedBack(r, id(n), { ...meta(n), check: n === 'unsettled' ? 'architecture' : 'import_cycles' });
    // The stop's receipt still reports `decided` and `open`; `unsettled`'s check did not run.
    const n = markSettledAtStop(r, new Set(['import_cycles']), new Set([id('decided'), id('open')]));
    expect(n).toBe(1);
    const text = `Accepted as f:${id('decided').slice(0, 8)}.`;
    expect(['fixed', 'decided', 'open', 'unsettled'].map(k => handBackOutcome(id(k), r.findings[id(k)], text))).toEqual(['fixed', 'decided', 'open', 'open']);
    // A finding never handed back has no hand-back outcome.
    markShown(r, id('shown'), meta('shown'), 'after-tools', 'agent');
    expect(handBackOutcome(id('shown'), r.findings[id('shown')], text)).toBeUndefined();
  });

  it('a fixed finding that comes back is handed back again', () => {
    const r = rec([]);
    markHandedBack(r, id('x'), meta('x'));
    markFixed(r, 'import_cycles', ['src/a.ts'], new Set());
    expect(wasHandedBack(r, id('x'))).toBe(false);
    markHandedBack(r, id('x'), meta('x'));
    expect(r.findings[id('x')].state).toBe('open');
    expect(wasHandedBack(r, id('x'))).toBe(true);
  });
});

describe('lastStop (review round 2)', () => {
  it('only a stop sets it: a writer that read an older value does not restore it', async () => {
    const root = fresh();
    const held: SessionRecord = { keys: new Set(), findings: {}, lastStop: 'held', lastStopSet: true };
    await writeSession(root, 's1', held);
    // A hook (say after-tools) reads the record while it says held...
    const stale = readSession(root, 's1');
    expect(stale.lastStop).toBe('held');
    // ...the next stop sets free...
    const stop = readSession(root, 's1');
    stop.lastStop = 'free';
    stop.lastStopSet = true;
    await writeSession(root, 's1', stop);
    // ...and the older reader writes last.
    stale.keys.add('k');
    await writeSession(root, 's1', stale);
    expect(readSession(root, 's1').lastStop).toBe('free');
    expect(readSession(root, 's1').keys.has('k')).toBe(true);
  });
});

describe('settling per file (review round 4)', () => {
  it('a handed-back finding in a file the check could not read this time stays open', () => {
    const r = rec([]);
    const id = findingIdentity('test-disabled', 'spec/a_spec.rb::x').identity;
    markHandedBack(r, id, { code: 'test-disabled', subject: 'spec/a_spec.rb::x', check: 'weakening', file: 'spec/a_spec.rb' });
    expect(markSettledAtStop(r, new Set(['weakening']), new Set(), new Set(), new Set(['spec/a_spec.rb']))).toBe(0);
    expect(r.findings[id].state).toBe('open');
    expect(markSettledAtStop(r, new Set(['weakening']), new Set())).toBe(1);
  });
});
