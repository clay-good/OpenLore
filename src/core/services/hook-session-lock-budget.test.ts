/**
 * What a hook does when it cannot take the session record's lock inside its budget.
 *
 * It used to write anyway. That is the lost-update case the lock exists to prevent: two hooks of
 * one session read the same record, each merges its own view onto it, and the second rename drops
 * what the first had merged. It is the known shape of the parallel-reads hook test failing on
 * Windows with 1 or 2 of 7 briefed files kept, which a read retry (see
 * hook-session-read-contention.test.ts) addressed one cause of without removing this one.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { markBriefed, readSession, writeSession } from './hook-session.js';

const deliveredDir = (root: string): string =>
  join(root, '.openlore', 'session-ledger', 'hook-delivered');

/** The lock path writeSession derives for a session, found by name rather than recomputed. */
function lockPathFor(root: string): string {
  const record = readdirSync(deliveredDir(root))
    .find(n => n.endsWith('.json') && n !== 'last-session.json');
  if (record === undefined) throw new Error('no record written yet');
  return join(deliveredDir(root), `.${record.slice(-29, -5)}.lock`);
}

describe('session record lock budget', () => {
  let root = '';
  afterEach(() => { if (root) rmSync(root, { recursive: true, force: true }); root = ''; });

  it('drops its own update rather than overwriting a record a sibling holds the lock on', async () => {
    root = mkdtempSync(join(tmpdir(), 'ol-session-lock-budget-'));
    mkdirSync(deliveredDir(root), { recursive: true });

    // A first hook's write, so there is something a second could destroy.
    const first = readSession(root, 's1');
    markBriefed(first, 'src/first.ts');
    await writeSession(root, 's1', first);
    expect(readSession(root, 's1').briefed).toEqual(['src/first.ts']);

    // Stand in for a sibling that holds the lock for longer than the waiter's whole budget. Its
    // mtime is fresh, so it is not taken over as stale.
    writeFileSync(lockPathFor(root), '');

    const second = { keys: new Set<string>(), findings: {} };
    markBriefed(second, 'src/second.ts');
    await writeSession(root, 's1', second);

    // The sibling's record is intact, and the blocked hook added nothing. Before this change the
    // blocked hook wrote unlocked, which is what allowed a real sibling's merged entries to be
    // dropped between its read and its rename.
    expect(readSession(root, 's1').briefed).toEqual(['src/first.ts']);
  }, 20_000);

  it('still writes when the lock is free, so the guard above is not simply refusing every write', async () => {
    // Non-vacuity: the same sequence without a planted lock keeps BOTH files, which is what proves
    // the assertion above is about the lock and not about the merge having stopped working.
    root = mkdtempSync(join(tmpdir(), 'ol-session-lock-budget-'));
    const first = readSession(root, 's1');
    markBriefed(first, 'src/first.ts');
    await writeSession(root, 's1', first);
    const second = { keys: new Set<string>(), findings: {} };
    markBriefed(second, 'src/second.ts');
    await writeSession(root, 's1', second);
    expect(readSession(root, 's1').briefed).toEqual(['src/first.ts', 'src/second.ts']);
  });

  it('keeps every entry across a parallel batch of writers', async () => {
    // The invariant the Windows failure violated, exercised in-process: each writer starts from a
    // record it read before any of them wrote, which is exactly the interleaving the lock has to
    // serialize.
    root = mkdtempSync(join(tmpdir(), 'ol-session-lock-budget-'));
    const files = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map(n => `src/${n}.ts`);
    await Promise.all(files.map(file => {
      const rec = { keys: new Set<string>(), findings: {} };
      markBriefed(rec, file);
      return writeSession(root, 's1', rec);
    }));
    expect([...(readSession(root, 's1').briefed ?? [])].sort()).toEqual([...files].sort());
  }, 20_000);
});
