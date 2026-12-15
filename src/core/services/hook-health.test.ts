import { afterEach, describe, expect, it } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { errorReason, hookHarness, hookRunsPath, readFindingOutcomes, readHookHealth, readHookRuns, recordHookRun } from './hook-health.js';

const dirs: string[] = [];
const readOnly: string[] = [];
const fresh = (withStore = true) => {
  const d = mkdtempSync(join(tmpdir(), 'olhookhealth-'));
  dirs.push(d);
  if (withStore) mkdirSync(join(d, '.openlore'));
  return d;
};
afterEach(() => {
  for (const d of readOnly.splice(0)) { try { chmodSync(d, 0o755); } catch { /* gone */ } }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const NOW = Date.parse('2026-11-14T12:00:00Z');
const at = (msAgo: number) => new Date(NOW - msAgo).toISOString();

describe('recordHookRun', () => {
  it('20 parallel appends give 20 readable lines', async () => {
    const root = fresh();
    await Promise.all(Array.from({ length: 20 }, (_, i) => recordHookRun(root, { moment: 'after-tools', ms: i, outcome: 'ok', shown: 0 })));
    const lines = readFileSync(hookRunsPath(root), 'utf8').trim().split('\n');
    expect(lines).toHaveLength(20);
    for (const l of lines) expect(() => JSON.parse(l)).not.toThrow();
  });

  it('writes nothing into a repository without .openlore/', async () => {
    const root = fresh(false);
    await recordHookRun(root, { moment: 'before-edit', ms: 1, outcome: 'ok', shown: 0 });
    expect(existsSync(join(root, '.openlore'))).toBe(false);
  });

  it('never throws on an unwritable store', async () => {
    const root = fresh();
    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      chmodSync(join(root, '.openlore'), 0o555);
      readOnly.push(join(root, '.openlore'));
    }
    writeFileSync(join(root, 'blocker'), 'x');
    await expect(recordHookRun(root, { moment: 'before-edit', ms: 1, outcome: 'ok', shown: 0 })).resolves.toBeUndefined();
    await expect(recordHookRun(join(root, 'blocker'), { moment: 'before-edit', ms: 1, outcome: 'ok', shown: 0 })).resolves.toBeUndefined();
  });

  it('cuts the file to its newest half past 1 MB', async () => {
    const root = fresh();
    mkdirSync(join(root, '.openlore', 'session-ledger'));
    const old = `${JSON.stringify({ t: at(0), moment: 'old', ms: 1, outcome: 'ok', shown: 0, pad: 'x'.repeat(1000) })}\n`;
    writeFileSync(hookRunsPath(root), old.repeat(1100));
    await recordHookRun(root, { moment: 'after-tools', ms: 2, outcome: 'ok', shown: 0 });
    const lines = readFileSync(hookRunsPath(root), 'utf8').trim().split('\n');
    expect(statSync(hookRunsPath(root)).size).toBeLessThan(1024 * 1024);
    expect(lines.length).toBe(Math.ceil(1101 / 2));
    expect(JSON.parse(lines.at(-1)!).moment).toBe('after-tools');
  });
});

describe('readHookHealth', () => {
  const write = (root: string, runs: object[], extra = '') => {
    mkdirSync(join(root, '.openlore', 'session-ledger'), { recursive: true });
    writeFileSync(hookRunsPath(root), runs.map(r => JSON.stringify(r)).join('\n') + '\n' + extra);
  };

  it('is empty when no hook ran', () => {
    expect(readHookHealth(fresh(), NOW)).toEqual([]);
  });

  it('per moment over 7 days: runs, last run, p95, errors, overruns, shown; in loop order', () => {
    const root = fresh();
    const runs = [
      ...Array.from({ length: 19 }, (_, i) => ({ t: at(60_000 * (i + 1)), moment: 'after-tools', ms: 100, outcome: 'ok', shown: 1 })),
      { t: at(30_000), moment: 'after-tools', ms: 900, outcome: 'overrun', shown: 0 },
      { t: at(10_000), moment: 'prompt-submitted', ms: 400, outcome: 'error', shown: 0 },
      { t: at(8 * 24 * 3600 * 1000), moment: 'before-stop', ms: 5, outcome: 'ok', shown: 0 },
    ];
    write(root, runs, 'not json\n{"t": 1}\n');
    expect(readHookHealth(root, NOW)).toEqual([
      { moment: 'prompt-submitted', runs: 1, lastRun: at(10_000), p95Ms: 400, errors: 1, overruns: 0, shown: 0 },
      { moment: 'after-tools', runs: 20, lastRun: at(30_000), p95Ms: 100, errors: 0, overruns: 1, shown: 19 },
    ]);
  });
});

describe('hook run error reasons', () => {
  it('records why a run failed, as one bounded line, and reports the newest per moment', async () => {
    const root = fresh();
    await recordHookRun(root, { moment: 'prompt-submitted', ms: 10, outcome: 'error', shown: 0, reason: errorReason(new TypeError('x is not a function\n    at f (a.ts:1)')), t: at(20_000) });
    await recordHookRun(root, { moment: 'prompt-submitted', ms: 10, outcome: 'error', shown: 0, reason: `Error: \u001b[31m${'y'.repeat(500)}`, t: at(10_000) });
    // Only an error carries a reason: an ok run's reason is not written.
    await recordHookRun(root, { moment: 'after-tools', ms: 10, outcome: 'ok', shown: 0, reason: 'ignored', t: at(5_000) });
    const lines = readFileSync(hookRunsPath(root), 'utf8').trim().split('\n').map(l => JSON.parse(l) as { reason?: string });
    expect(lines[0].reason).toBe('TypeError: x is not a function');
    expect(lines[1].reason).toMatch(/^Error: \S*y+$/);
    expect(lines[1].reason!.length).toBeLessThanOrEqual(160);
    expect(lines[1].reason).not.toContain('\u001b');
    expect(lines[2].reason).toBeUndefined();
    const health = readHookHealth(root, NOW);
    expect(health.find(h => h.moment === 'prompt-submitted')!.lastError).toEqual({ t: at(10_000), reason: lines[1].reason });
    expect(health.find(h => h.moment === 'after-tools')!.lastError).toBeUndefined();
  });
});

describe('the harness in the run record (change: serve-every-client-from-one-core, task 4.2)', () => {
  it('names the client from its flag, or from the variable Claude Code sets; never guesses', () => {
    expect(hookHarness('codex', {})).toBe('codex');
    expect(hookHarness('pi', { CLAUDE_PROJECT_DIR: '/r' })).toBe('pi');
    expect(hookHarness(undefined, { CLAUDE_PROJECT_DIR: '/r' })).toBe('claude-code');
    expect(hookHarness(undefined, {})).toBeUndefined();
    // A flag that names no known client is not replaced by a guess from the environment.
    expect(hookHarness('made-up', { CLAUDE_PROJECT_DIR: '/r' })).toBeUndefined();
  });

  it('writes the harness, reads it back, and writes none when it is not known', async () => {
    const root = fresh();
    await recordHookRun(root, { moment: 'before-edit', ms: 3, outcome: 'ok', shown: 0, harness: 'codex', t: at(3_000) });
    await recordHookRun(root, { moment: 'before-edit', ms: 3, outcome: 'ok', shown: 0, t: at(2_000) });
    await recordHookRun(root, { moment: 'before-edit', ms: 3, outcome: 'ok', shown: 0, harness: 'made-up' as never, t: at(1_000) });
    const lines = readFileSync(hookRunsPath(root), 'utf8').trim().split('\n').map(l => JSON.parse(l) as Record<string, unknown>);
    expect(lines.map(l => l.harness)).toEqual(['codex', undefined, undefined]);
    expect(readHookRuns(root).map(r => r.harness)).toEqual(['codex', undefined, undefined]);
  });
});

describe('a record other sessions and peers can write (task 4.2)', () => {
  const write = (root: string, text: string) => {
    mkdirSync(join(root, '.openlore', 'session-ledger'), { recursive: true });
    writeFileSync(hookRunsPath(root), text);
  };
  const good = { t: at(1_000), moment: 'before-edit', ms: 4, outcome: 'ok', shown: 1, harness: 'codex' };

  it('keeps a well-formed line and drops each malformed one, field by field', () => {
    const root = fresh();
    const bad: object[] = [
      { ...good, moment: 'made-up\u001b[31m' },        // not a moment this version knows
      { ...good, moment: 'x'.repeat(5000) },
      { ...good, t: 'yesterday' },                     // not a date
      { ...good, t: `2026-11-14T12:00:00Z${' '.repeat(60)}` },
      { ...good, ms: -1 },
      { ...good, ms: '4' },
      { ...good, ms: 1e12 },
      { ...good, outcome: 'fine' },
      { ...good, pad: 'x'.repeat(4000) },              // a line longer than any this code writes
    ];
    write(root, [...bad.map(b => JSON.stringify(b)), 'null', '[]', '"text"', '{', JSON.stringify(good)].join('\n') + '\n');
    expect(readHookRuns(root)).toEqual([good]);
  });

  it('an unknown harness, a wrong count and a hostile reason are made safe, not trusted', () => {
    const root = fresh();
    write(root, [
      JSON.stringify({ ...good, harness: '\u001b]0;owned\u0007', shown: 1e9 }),
      JSON.stringify({ ...good, outcome: 'error', shown: -3, reason: `\u001b[2J${'r'.repeat(900)}\u001b[0m` }),
    ].join('\n') + '\n');
    const runs = readHookRuns(root);
    expect(runs).toHaveLength(2);
    expect(runs[0]).toEqual({ t: good.t, moment: 'before-edit', ms: 4, outcome: 'ok', shown: 0 });
    expect(runs[1].shown).toBe(0);
    expect(runs[1].reason).not.toContain('\u001b');
    expect(runs[1].reason!.length).toBeLessThanOrEqual(160);
    // Nothing read from the record reaches a caller with a terminal escape in it.
    expect(JSON.stringify(runs)).not.toMatch(/\\u001b|\\u0007/);
    expect(JSON.stringify(readHookHealth(root, NOW))).not.toMatch(/\\u001b|\\u0007/);
  });

  it('reads only the end of an oversized record, as whole lines', () => {
    const root = fresh();
    const line = `${JSON.stringify({ ...good, harness: 'pi' })}\n`;
    const count = Math.ceil((5 * 1024 * 1024) / line.length);
    write(root, line.repeat(count) + `${JSON.stringify(good)}\n`);
    const runs = readHookRuns(root);
    expect(runs.length).toBeGreaterThan(1000);
    expect(runs.length).toBeLessThanOrEqual(Math.ceil((2 * 1024 * 1024) / line.length));
    expect(runs.at(-1)).toEqual(good);
  });

  it.skipIf(process.platform === 'win32')('a sparse record of many gigabytes is neither read whole nor rewritten whole', async () => {
    const root = fresh();
    write(root, '');
    truncateSync(hookRunsPath(root), 8 * 1024 * 1024 * 1024);
    expect(readHookRuns(root)).toEqual([]);
    const before = process.memoryUsage().rss;
    await recordHookRun(root, { moment: 'before-edit', ms: 1, outcome: 'ok', shown: 0, harness: 'codex' });
    expect(process.memoryUsage().rss - before).toBeLessThan(512 * 1024 * 1024);
    expect(statSync(hookRunsPath(root)).size).toBeLessThan(1024 * 1024);
    expect(readHookRuns(root).map(r => r.harness)).toEqual(['codex']);
  });

  it.skipIf(process.platform === 'win32')('a record that is a link is not followed', () => {
    const root = fresh();
    const outside = fresh(false);
    writeFileSync(join(outside, 'runs.jsonl'), `${JSON.stringify(good)}\n`);
    mkdirSync(join(root, '.openlore', 'session-ledger'), { recursive: true });
    symlinkSync(join(outside, 'runs.jsonl'), hookRunsPath(root));
    expect(readHookRuns(root)).toEqual([]);
  });

  it('a record that is a folder reads as no record', () => {
    const root = fresh();
    mkdirSync(hookRunsPath(root), { recursive: true });
    expect(readHookRuns(root)).toEqual([]);
    expect(readHookHealth(root, NOW)).toEqual([]);
  });
});

describe('readFindingOutcomes (task 7.2)', () => {
  const ids = ['a', 'b', 'c', 'd', 'e'].map(ch => ch.repeat(64));
  const writeRecord = (root: string, name: string, findings: Record<string, object>) => {
    mkdirSync(join(root, '.openlore', 'session-ledger', 'hook-delivered'), { recursive: true });
    writeFileSync(join(root, '.openlore', 'session-ledger', 'hook-delivered', `${name}.json`), JSON.stringify({ keys: [], findings }));
  };
  const f = (state?: string) => ({ code: 'c', subject: 's', moment: 'after-tools', shownAt: '', audiences: ['agent'], ...(state ? { state } : {}) });

  it('counts each distinct finding once; the four counts sum to the total', async () => {
    const root = fresh();
    writeRecord(root, 'one', { [ids[0]]: f('fixed'), [ids[1]]: f('open'), [ids[2]]: f(), [ids[3]]: f('open') });
    writeRecord(root, 'two', { [ids[2]]: f('open'), [ids[4]]: f() });
    const { saveDecisionStore } = await import('../decisions/store.js');
    await saveDecisionStore(root, {
      version: '1', sessionId: 's', updatedAt: new Date().toISOString(),
      decisions: [{ id: 'dec00001', status: 'approved', title: 'Keep the skip', rationale: `Flaky upstream; accepted as f:${ids[3].slice(0, 8)}.`, consequences: '', proposedRequirement: null, affectedDomains: [], affectedFiles: [] } as never],
    });
    const o = await readFindingOutcomes(root);
    expect(o).toEqual({ total: 5, fixed: 1, decided: 1, open: 2, notAssessed: 1 });
    expect(o.fixed + o.decided + o.open + o.notAssessed).toBe(o.total);
  });

  it('counts the findings handed back at stop by outcome: fixed, decided, still open', async () => {
    const root = fresh();
    const back = (state?: string) => ({ ...f(state), moment: 'before-stop', handedBackAt: '2026-11-28T10:00:00.000Z' });
    writeRecord(root, 'one', { [ids[0]]: back('fixed'), [ids[1]]: back('open'), [ids[2]]: back('open'), [ids[3]]: f('open') });
    const { saveDecisionStore } = await import('../decisions/store.js');
    await saveDecisionStore(root, {
      version: '1', sessionId: 's', updatedAt: new Date().toISOString(),
      decisions: [{ id: 'dec00002', status: 'approved', title: 'Keep the cycle', rationale: `Accepted as f:${ids[2].slice(0, 8)}.`, consequences: '', proposedRequirement: null, affectedDomains: [], affectedFiles: [] } as never],
    });
    const o = await readFindingOutcomes(root);
    expect(o.handedBack).toEqual({ total: 3, fixed: 1, decided: 1, open: 1 });
    // A rejected decision decided nothing (round 3).
    await saveDecisionStore(root, {
      version: '1', sessionId: 's', updatedAt: new Date().toISOString(),
      decisions: [{ id: 'dec00002', status: 'rejected', title: 'Keep the cycle', rationale: `Accepted as f:${ids[2].slice(0, 8)}.`, consequences: '', proposedRequirement: null, affectedDomains: [], affectedFiles: [] } as never],
    });
    expect((await readFindingOutcomes(root)).handedBack).toEqual({ total: 3, fixed: 1, decided: 0, open: 2 });
    // Not handed back: counted among all findings only.
    expect(o.total).toBe(4);
    // No hand-back recorded: no hand-back counts.
    const plain = fresh();
    writeRecord(plain, 'one', { [ids[0]]: f('open') });
    expect((await readFindingOutcomes(plain)).handedBack).toBeUndefined();
  });

  it('a once-per-session notice is not a finding, even when marked fixed', async () => {
    const root = fresh();
    const notice = (state?: string) => ({ ...f(state), code: 'notice', subject: 'slim-digest' });
    writeRecord(root, 'one', { [ids[0]]: notice('fixed'), [ids[1]]: notice(), [ids[2]]: f('open') });
    expect(await readFindingOutcomes(root)).toEqual({ total: 1, fixed: 0, decided: 0, open: 1, notAssessed: 0 });
  });

  it('a stated log origin is evidence, not a finding (change: add-log-anchor-conclusions)', async () => {
    const root = fresh();
    const origin = { ...f(), code: 'log-origin', subject: 'src/pay.ts:3' };
    writeRecord(root, 'one', { [ids[0]]: origin, [ids[1]]: f('open') });
    expect(await readFindingOutcomes(root)).toEqual({ total: 1, fixed: 0, decided: 0, open: 1, notAssessed: 0 });
  });

  it('a proven-neutral statement is a fact, not a finding (change: add-behavior-neutral-change-verdict)', async () => {
    const root = fresh();
    const neutral = { ...f(), code: 'proven_neutral', subject: '14 touched symbol(s) are proven behavior-neutral (comments or layout only)' };
    writeRecord(root, 'one', { [ids[0]]: neutral, [ids[1]]: f('open') });
    expect(await readFindingOutcomes(root)).toEqual({ total: 1, fixed: 0, decided: 0, open: 1, notAssessed: 0 });
  });

  it('with no records, all zero; a corrupt record counts nothing', async () => {
    const root = fresh();
    expect(await readFindingOutcomes(root)).toEqual({ total: 0, fixed: 0, decided: 0, open: 0, notAssessed: 0 });
    mkdirSync(join(root, '.openlore', 'session-ledger', 'hook-delivered'), { recursive: true });
    writeFileSync(join(root, '.openlore', 'session-ledger', 'hook-delivered', 'bad.json'), '{"findings": {');
    expect((await readFindingOutcomes(root)).total).toBe(0);
  });
});

describe.skipIf(process.platform === 'win32')('a hostile repository cannot redirect the run record (change: add-first-touch-file-briefing, review round 2)', () => {
  it('a committed symlink at hook-runs.jsonl or session-ledger/ is not written through', async () => {
    const { symlinkSync } = await import('node:fs');
    const root = mkdtempSync(join(tmpdir(), 'olhealth-link-'));
    const outside = mkdtempSync(join(tmpdir(), 'olhealth-outside-'));
    try {
      mkdirSync(join(root, '.openlore', 'session-ledger'), { recursive: true });
      writeFileSync(join(outside, 'victim.txt'), 'precious\n');
      symlinkSync(join(outside, 'victim.txt'), hookRunsPath(root));
      await recordHookRun(root, { moment: 'after-read', ms: 1, outcome: 'ok', shown: 0 });
      expect(readFileSync(join(outside, 'victim.txt'), 'utf8')).toBe('precious\n');
      rmSync(join(root, '.openlore', 'session-ledger'), { recursive: true });
      symlinkSync(outside, join(root, '.openlore', 'session-ledger'));
      await recordHookRun(root, { moment: 'after-read', ms: 1, outcome: 'ok', shown: 0 });
      expect(existsSync(join(outside, 'hook-runs.jsonl'))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('a committed FIFO at hook-runs.jsonl is not written or waited on', async () => {
    const { execFileSync } = await import('node:child_process');
    const root = mkdtempSync(join(tmpdir(), 'olhealth-fifo-'));
    try {
      mkdirSync(join(root, '.openlore', 'session-ledger'), { recursive: true });
      execFileSync('mkfifo', [hookRunsPath(root)], { windowsHide: true });
      const t = Date.now();
      await recordHookRun(root, { moment: 'after-read', ms: 1, outcome: 'ok', shown: 0 });
      expect(Date.now() - t).toBeLessThan(1_000);
      expect(statSync(hookRunsPath(root)).isFIFO()).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

it('a run dated in the future is not counted: a committed record could not be outlived', async () => {
  const root = fresh();
  await recordHookRun(root, { moment: 'after-tools', ms: 1, outcome: 'ok', shown: 0 });
  const forged = { t: '2099-01-01T00:00:00.000Z', moment: 'before-stop', ms: 1, outcome: 'ok', shown: 0 };
  writeFileSync(hookRunsPath(root), `${JSON.stringify(forged)}\n`, { flag: 'a' });
  expect(readHookRuns(root).map(r => r.moment)).toEqual(['after-tools']);
});
