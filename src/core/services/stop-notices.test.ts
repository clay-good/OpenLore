/**
 * Where a stop's no-action notices go (change: make-stop-quiet-and-fast, task 1.5).
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, realpathSync, symlinkSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readStopNotices, recordStopNotices, stopNoticesPath } from './stop-notices.js';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

function root(withOpenlore = true): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'olstopnotice-')));
  dirs.push(dir);
  if (withOpenlore) mkdirSync(join(dir, '.openlore'));
  return dir;
}

const notice = { code: 'notice', subject: 'incomplete:a,b', text: 'Not fully assessed: a, b.' };

describe('stop notices', () => {
  it('records and reads back the last stop notices', async () => {
    const dir = root();
    await recordStopNotices(dir, [notice]);
    const read = readStopNotices(dir)!;
    expect(read.notices).toEqual([notice]);
    expect(Date.parse(read.at)).toBeGreaterThan(0);
  });

  it('a later stop replaces the record, so a clean stop does not leave the last noisy one', async () => {
    const dir = root();
    await recordStopNotices(dir, [notice]);
    await recordStopNotices(dir, []);
    expect(readStopNotices(dir)!.notices).toEqual([]);
  });

  it('is undefined with no record', () => {
    expect(readStopNotices(root())).toBeUndefined();
  });

  it('never creates .openlore, so a repository without one gets no record', async () => {
    const dir = root(false);
    await recordStopNotices(dir, [notice]);
    expect(existsSync(stopNoticesPath(dir))).toBe(false);
  });

  it('writes nothing through a symlinked session-ledger', async () => {
    const dir = root();
    const outside = realpathSync(mkdtempSync(join(tmpdir(), 'oloutside-')));
    dirs.push(outside);
    symlinkSync(outside, join(dir, '.openlore', 'session-ledger'));
    await recordStopNotices(dir, [notice]);
    expect(existsSync(join(outside, 'stop-notices.json'))).toBe(false);
  });

  it('a record that does not parse, or has a foreign shape, reads as none', async () => {
    const dir = root();
    mkdirSync(join(dir, '.openlore', 'session-ledger'), { recursive: true });
    writeFileSync(stopNoticesPath(dir), '{oops');
    expect(readStopNotices(dir)).toBeUndefined();
    writeFileSync(stopNoticesPath(dir), JSON.stringify({ notices: [] }));
    expect(readStopNotices(dir)).toBeUndefined();
    writeFileSync(stopNoticesPath(dir), JSON.stringify({ at: new Date().toISOString(), notices: ['x', { code: 'c', subject: 's', text: 't' }] }));
    expect(readStopNotices(dir)!.notices).toEqual([{ code: 'c', subject: 's', text: 't' }]);
  });

  it('caps the notices and each text, so the record stays bounded', async () => {
    const dir = root();
    await recordStopNotices(dir, Array.from({ length: 50 }, (_, i) => ({ code: 'notice', subject: `s${i}`, text: 'x'.repeat(5_000) })));
    const read = readStopNotices(dir)!;
    expect(read.notices).toHaveLength(20);
    expect(read.notices[0].text).toHaveLength(1_000);
  });
});
