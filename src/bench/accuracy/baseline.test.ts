import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { judgeRun, loweredBy, parseBaseline, recallBelow, type AccuracyBaseline, type AccuracyRun } from './baseline.js';

const SHA = 'a'.repeat(40);
const base = (over: Partial<AccuracyBaseline> = {}): AccuracyBaseline => ({
  snapshot: { sha: SHA, paths: ['src'], recallSample: 300, absenceSample: 200, seed: 1 },
  recall: { snap: { found: 776, total: 800 }, py: { found: 8, total: 9 } },
  knownFailingEdits: { noisy: 'a reason' },
  ...over,
});
const run = (over: Partial<AccuracyRun> = {}): AccuracyRun => ({
  recall: { snap: { found: 776, total: 800 }, py: { found: 8, total: 9 } },
  wrongAbsence: [],
  failedEdits: { noisy: 'handed back' },
  ...over,
});

describe('recallBelow', () => {
  it('compares fractions exactly, with no rounding', () => {
    expect(recallBelow({ found: 775, total: 800 }, { found: 776, total: 800 })).toBe(true);
    expect(recallBelow({ found: 776, total: 800 }, { found: 776, total: 800 })).toBe(false);
    // 2/3 vs 0.6667: rounding would call these equal.
    expect(recallBelow({ found: 6666, total: 10000 }, { found: 2, total: 3 })).toBe(true);
    // A different total with the same ratio is not lower.
    expect(recallBelow({ found: 1552, total: 1600 }, { found: 776, total: 800 })).toBe(false);
  });
  it('counts an empty corpus as full recall', () => {
    expect(recallBelow({ found: 0, total: 0 }, { found: 9, total: 9 })).toBe(false);
    expect(recallBelow({ found: 8, total: 9 }, { found: 0, total: 0 })).toBe(true);
  });
});

describe('judgeRun', () => {
  it('passes a run equal to the baseline', () => {
    expect(judgeRun(run(), base())).toEqual({ pass: true, failures: [], raise: [] });
  });
  it('fails on any false absence answer, whatever the recall', () => {
    const v = judgeRun(run({ wrongAbsence: ['snap: f (dead confirmed, safe -): a.ts:3'] }), base());
    expect(v.pass).toBe(false);
    expect(v.failures[0]).toContain('false absence answer: snap: f');
  });
  it('fails when one corpus drops below its baseline, and names it', () => {
    const v = judgeRun(run({ recall: { snap: { found: 775, total: 800 }, py: { found: 8, total: 9 } } }), base());
    expect(v.pass).toBe(false);
    expect(v.failures).toEqual(['recall for snap is 775/800, below the baseline 776/800']);
  });
  it('asks for a raise, without failing, when recall goes up', () => {
    const v = judgeRun(run({ recall: { snap: { found: 780, total: 800 }, py: { found: 8, total: 9 } } }), base());
    expect(v.pass).toBe(true);
    expect(v.raise[0]).toContain('raise the baseline');
  });
  it('fails when a corpus was not measured, or has no baseline', () => {
    expect(judgeRun(run({ recall: { snap: { found: 776, total: 800 } } }), base()).failures).toContain('recall for py was not measured');
    expect(judgeRun(run({ recall: { ...run().recall, extra: { found: 1, total: 1 } } }), base()).failures).toContain('recall for extra has no baseline');
  });
  it('fails on a new failing edit, and on a known failure that now passes', () => {
    expect(judgeRun(run({ failedEdits: { noisy: 'x', 'export-removed': 'none reported' } }), base()).failures)
      .toEqual(['edit case export-removed: none reported']);
    expect(judgeRun(run({ failedEdits: {} }), base()).failures)
      .toEqual(['edit case noisy now passes: remove it from knownFailingEdits']);
  });
});

describe('loweredBy', () => {
  it('is empty for an equal or raised baseline', () => {
    expect(loweredBy(base(), base())).toEqual([]);
    expect(loweredBy(base(), base({ recall: { snap: { found: 790, total: 800 }, py: { found: 9, total: 9 } }, knownFailingEdits: {} }))).toEqual([]);
  });
  it('names a lowered recall, a removed corpus, a new known failure, and a moved pin', () => {
    const next = base({
      snapshot: { sha: 'b'.repeat(40), paths: ['src'], recallSample: 100, absenceSample: 200, seed: 1 },
      recall: { snap: { found: 700, total: 800 } },
      knownFailingEdits: { noisy: 'a reason', 'export-removed': 'new' },
    });
    expect(loweredBy(base(), next)).toEqual([
      'recall for snap lowered from 776/800 to 700/800',
      'recall for py was removed',
      'known failing edit added: export-removed',
      'the pinned snapshot moved from aaaaaaaaaaaa to bbbbbbbbbbbb',
      'the snapshot recallSample changed from 300 to 100',
    ]);
  });
});

describe('parseBaseline', () => {
  it('reads the committed baseline', () => {
    const b = parseBaseline(readFileSync(join(import.meta.dirname, '../../../bench/accuracy/baseline.json'), 'utf8'));
    expect(Object.keys(b.recall).sort()).toEqual(['openlore-snapshot', 'py-call-shapes', 'ts-call-shapes']);
    for (const why of Object.values(b.knownFailingEdits)) expect(why.length).toBeGreaterThan(20);
  });
  it('refuses a short commit id, a path that could be an option or escape, and an impossible count', () => {
    const good = JSON.stringify(base());
    expect(() => parseBaseline(good)).not.toThrow();
    expect(() => parseBaseline(JSON.stringify(base({ snapshot: { ...base().snapshot, sha: 'abc123' } })))).toThrow(/full commit id/);
    expect(() => parseBaseline(JSON.stringify(base({ snapshot: { ...base().snapshot, paths: ['--output=x'] } })))).toThrow(/plain repository paths/);
    expect(() => parseBaseline(JSON.stringify(base({ snapshot: { ...base().snapshot, paths: ['../etc'] } })))).toThrow(/plain repository paths/);
    expect(() => parseBaseline(JSON.stringify(base({ recall: { snap: { found: 9, total: 8 } } })))).toThrow(/recall.snap/);
    expect(() => parseBaseline(JSON.stringify(base({ knownFailingEdits: { x: ' ' } })))).toThrow(/needs a reason/);
  });
});
