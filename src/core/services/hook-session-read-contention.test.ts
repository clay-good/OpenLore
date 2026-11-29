/**
 * Windows: a read of the session record that races a sibling hook's atomic replace fails for a
 * moment with EPERM/EBUSY. Taken as "no record", the merge dropped every sibling's entries (the
 * parallel-reads hook test failed on Windows CI with 2 of 7 briefed files kept).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const fail = vi.hoisted(() => ({ left: 0, code: 'EPERM', lockPending: false }));

vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>();
  return {
    ...real,
    readFileSync: ((path: unknown, ...rest: unknown[]) => {
      if (fail.left > 0 && String(path).includes('hook-delivered') && String(path).endsWith('.json')) {
        fail.left--;
        throw Object.assign(new Error(`${fail.code}: operation not permitted`), { code: fail.code });
      }
      return (real.readFileSync as (...a: unknown[]) => unknown)(path, ...rest);
    }) as typeof real.readFileSync,
    // A lock a sibling just removed is "delete pending" on Windows: its create fails with EPERM.
    openSync: ((path: unknown, ...rest: unknown[]) => {
      if (fail.lockPending && String(path).endsWith('.lock')) {
        throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
      }
      return (real.openSync as (...a: unknown[]) => unknown)(path, ...rest);
    }) as typeof real.openSync,
  };
});

const { markBriefed, readSession, writeSession } = await import('./hook-session.js');

describe('session record read contention', () => {
  let root = '';
  afterEach(() => { fail.left = 0; fail.lockPending = false; if (root) rmSync(root, { recursive: true, force: true }); });

  it('a read that fails for a moment is retried, so the merge keeps what siblings wrote', async () => {
    root = mkdtempSync(join(tmpdir(), 'ol-session-contention-'));
    const a = readSession(root, 's1');
    markBriefed(a, 'src/a.ts');
    await writeSession(root, 's1', a);
    const b = { keys: new Set<string>(), findings: {} };
    markBriefed(b, 'src/b.ts');
    fail.left = 3;
    await writeSession(root, 's1', b);
    expect(fail.left).toBe(0);
    expect(readSession(root, 's1').briefed).toEqual(['src/a.ts', 'src/b.ts']);
  });

  it('a record that stays unreadable is not overwritten with this write alone', async () => {
    root = mkdtempSync(join(tmpdir(), 'ol-session-contention-'));
    const a = readSession(root, 's1');
    markBriefed(a, 'src/a.ts');
    await writeSession(root, 's1', a);
    const b = { keys: new Set<string>(), findings: {} };
    markBriefed(b, 'src/b.ts');
    fail.left = 1_000;
    await writeSession(root, 's1', b);
    fail.left = 0;
    expect(readSession(root, 's1').briefed).toEqual(['src/a.ts']);
  });

  it('a lock whose create fails with EPERM (delete pending) is waited for, not skipped', async () => {
    root = mkdtempSync(join(tmpdir(), 'ol-session-contention-'));
    const a = readSession(root, 's1');
    markBriefed(a, 'src/a.ts');
    await writeSession(root, 's1', a);
    const dir = join(root, '.openlore', 'session-ledger', 'hook-delivered');
    const record = readdirSync(dir).find(n => n.endsWith('.json') && n !== 'last-session.json')!;
    const before = readSession(root, 's1');
    const b = { keys: new Set<string>(), findings: {} };
    markBriefed(b, 'src/b.ts');
    fail.lockPending = true;
    const write = writeSession(root, 's1', b);
    await new Promise(r => setTimeout(r, 150));
    // Still waiting for the lock: the record holds only the first write.
    expect(readSession(root, 's1').briefed).toEqual(before.briefed);
    fail.lockPending = false;
    await write;
    expect(existsSync(join(dir, record))).toBe(true);
    expect(readSession(root, 's1').briefed).toEqual(['src/a.ts', 'src/b.ts']);
  });
});
