/**
 * Windows: a read of the session record that races a sibling hook's atomic replace fails for a
 * moment with EPERM/EBUSY. Taken as "no record", the merge dropped every sibling's entries (the
 * parallel-reads hook test failed on Windows CI with 2 of 7 briefed files kept).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const fail = vi.hoisted(() => ({ left: 0, code: 'EPERM' }));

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
  };
});

const { markBriefed, readSession, writeSession } = await import('./hook-session.js');

describe('session record read contention', () => {
  let root = '';
  afterEach(() => { fail.left = 0; if (root) rmSync(root, { recursive: true, force: true }); });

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
});
