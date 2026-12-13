import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ciVerdict, judgeRun, loweredBy, parseBaseline, recallBelow, type AccuracyBaseline, type AccuracyRun } from './baseline.js';
import { fixtureDigest } from './digest.js';

const SHA = 'a'.repeat(40);
const DIGEST = 'd'.repeat(64);
const base = (over: Partial<AccuracyBaseline> = {}): AccuracyBaseline => ({
  snapshot: { sha: SHA, paths: ['src'], recallSample: 300, absenceSample: 200, seed: 1 },
  fixtureDigest: DIGEST,
  recall: { snap: { found: 776, total: 800 }, py: { found: 8, total: 9 } },
  precision: { snap: { found: 776, total: 846 }, py: { found: 8, total: 8 } },
  trueAbsence: { py: { found: 1, total: 1 } },
  absenceChecked: { snap: 200, py: 9 },
  population: { 'snap functions': 4000, 'py unknown': 1 },
  knownFailingEdits: { noisy: { reason: 'a reason', outcome: 'handed-back' } },
  ...over,
});
const run = (over: Partial<AccuracyRun> = {}): AccuracyRun => ({
  fixtureDigest: DIGEST,
  recall: { snap: { found: 776, total: 800 }, py: { found: 8, total: 9 } },
  precision: { snap: { found: 776, total: 846 }, py: { found: 8, total: 8 } },
  trueAbsence: { py: { found: 1, total: 1 } },
  absenceChecked: { snap: 200, py: 9 },
  population: { 'snap functions': 4000, 'py unknown': 1 },
  wrongAbsence: [],
  failedEdits: { noisy: 'handed-back' },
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
  it('fails a run that measured nothing, or a different ground truth than the baseline (round 1 review)', () => {
    expect(judgeRun(run({ recall: { snap: { found: 0, total: 0 }, py: { found: 8, total: 9 } } }), base()).failures)
      .toEqual(['recall for snap measured no call site']);
    // Deleting the missed call site would otherwise read as a raise: 14/15 to 14/14.
    expect(judgeRun(run({ recall: { snap: { found: 776, total: 800 }, py: { found: 8, total: 8 } } }), base()).failures[0])
      .toMatch(/^recall for py measured 8 call sites, the baseline 9: rerun with --write-baseline/);
    expect(judgeRun(run({ absenceChecked: { snap: 0, py: 9 } }), base()).failures).toEqual(['absence answers for snap checked no function']);
    expect(judgeRun(run({ absenceChecked: { snap: 150, py: 9 } }), base()).failures[0]).toMatch(/checked 150 functions, the baseline 200/);
    expect(judgeRun(run({ absenceChecked: { py: 9 } }), base()).failures).toEqual(['absence answers for snap were not checked']);
  });
  it('fails on false edges (lower precision) even when the edge count changes (round 1 review)', () => {
    expect(judgeRun(run({ precision: { snap: { found: 776, total: 3384 }, py: { found: 8, total: 8 } } }), base()).failures)
      .toEqual(['precision for snap is 776/3384, below the baseline 776/846']);
    // More edges at a rate no lower is fine: precision does not pin its total.
    expect(judgeRun(run({ precision: { snap: { found: 1552, total: 1692 }, py: { found: 8, total: 8 } } }), base()).pass).toBe(true);
  });
  it('fails an answer that stops confirming truly unused functions: silence is not accuracy (round 1 review)', () => {
    expect(judgeRun(run({ trueAbsence: { py: { found: 0, total: 1 } } }), base()).failures)
      .toEqual(['true absence answers for py is 0/1, below the baseline 1/1']);
  });
  it('fails when the fixtures, cases or checker code differ from the ones the baseline was measured with', () => {
    expect(judgeRun(run({ fixtureDigest: 'e'.repeat(64) }), base()).failures[0]).toMatch(/^the fixtures, edit cases or checker code changed/);
  });
  it('fails when a population the graph under test decides moves either way (round 2 review)', () => {
    expect(judgeRun(run({ population: { 'snap functions': 3990, 'py unknown': 1 } }), base()).failures)
      .toEqual([expect.stringMatching(/^snap functions is 3990, the baseline 4000: rerun/)]);
    expect(judgeRun(run({ population: { 'snap functions': 4000, 'py unknown': 2 } }), base()).failures)
      .toEqual([expect.stringMatching(/^py unknown is 2, the baseline 1/)]);
    expect(judgeRun(run({ population: { 'snap functions': 4000 } }), base()).failures).toEqual(['py unknown was not measured']);
    expect(judgeRun(run({ population: { 'snap functions': 4000, 'py unknown': 1, extra: 0 } }), base()).failures).toEqual(['extra has no baseline']);
  });
  it('fails on a new failing edit, and on a known failure that now passes', () => {
    expect(judgeRun(run({ failedEdits: { noisy: 'handed-back', 'export-removed': 'missing-code' } }), base()).failures)
      .toEqual(['edit case export-removed: missing-code']);
    expect(judgeRun(run({ failedEdits: {} }), base()).failures)
      .toEqual(['edit case noisy now passes: remove it from knownFailingEdits']);
  });
  it('fails a known failure that now fails in another way (round 1 review)', () => {
    expect(judgeRun(run({ failedEdits: { noisy: 'missing-code' } }), base()).failures)
      .toEqual(['edit case noisy fails in another way: was "handed-back", now "missing-code"']);
  });
  it('does not take an inherited key for a known failure', () => {
    expect(judgeRun(run({ failedEdits: { noisy: 'handed-back', toString: 'x' } }), base()).failures).toEqual(['edit case toString: x']);
  });
});

describe('loweredBy', () => {
  it('is empty for an equal or raised baseline', () => {
    expect(loweredBy(base(), base())).toEqual([]);
    expect(loweredBy(base(), base({ recall: { snap: { found: 790, total: 800 }, py: { found: 9, total: 9 } }, knownFailingEdits: {} }))).toEqual([]);
    // More ground truth at the same or a higher rate is not lower.
    expect(loweredBy(base(), base({ recall: { snap: { found: 1552, total: 1600 }, py: { found: 8, total: 9 } }, absenceChecked: { snap: 300, py: 9 } }))).toEqual([]);
  });
  it('names a lowered recall, a removed corpus, a new known failure, and a moved pin', () => {
    const next = base({
      snapshot: { sha: 'b'.repeat(40), paths: ['src'], recallSample: 100, absenceSample: 200, seed: 1 },
      recall: { snap: { found: 700, total: 800 } },
      knownFailingEdits: { noisy: { reason: 'a reason', outcome: 'missing-code' }, 'export-removed': { reason: 'r', outcome: 'handed-back' } },
    });
    expect(loweredBy(base(), next)).toEqual([
      'recall for snap lowered from 776/800 to 700/800',
      'recall for py was removed',
      'known failing edit noisy now fails in another way',
      'known failing edit added: export-removed',
      'the pinned snapshot moved from aaaaaaaaaaaa to bbbbbbbbbbbb',
      'the snapshot recallSample changed from 300 to 100',
    ]);
  });
  it('names a smaller ground truth, fewer checked functions, changed fixtures, and changed paths (round 1 review)', () => {
    const next = base({
      snapshot: { ...base().snapshot, paths: ['package.json'] },
      fixtureDigest: 'e'.repeat(64),
      recall: { snap: { found: 776, total: 800 }, py: { found: 8, total: 8 } },
      absenceChecked: { snap: 10, py: 9 },
      population: { 'snap functions': 4100 },
    });
    expect(loweredBy(base(), next)).toEqual([
      'recall for py measures fewer call sites: 9 to 8',
      'absence answers for snap check fewer functions: 200 to 10',
      'the fixtures, edit cases or checker code changed',
      'snap functions changed from 4000 to 4100',
      'py unknown changed from 1 to none',
      'the snapshot paths changed from [src] to [package.json]',
    ]);
  });
});

describe('loweredBy on every measure (round 3 review)', () => {
  it('names a lower precision and a lower true-absence count', () => {
    expect(loweredBy(base(), base({ precision: { snap: { found: 700, total: 846 }, py: { found: 8, total: 8 } } })))
      .toEqual(['precision for snap lowered from 776/846 to 700/846']);
    expect(loweredBy(base(), base({ trueAbsence: { py: { found: 0, total: 1 } } })))
      .toEqual(['true absence answers for py lowered from 1/1 to 0/1']);
  });
  it('does not take an inherited key for a population', () => {
    expect(judgeRun(run({ population: { 'snap functions': 4000, 'py unknown': 1, toString: 0 } }), base()).failures).toEqual(['toString has no baseline']);
  });
});

describe('ciVerdict', () => {
  const ctx = { lowered: [] as string[], labels: [] as string[], snapshotOnBase: true, sha: SHA };
  const ok = { pass: true, failures: [], raise: [] };
  it('passes a run that passes, with nothing lowered and the pin on the base', () => {
    expect(ciVerdict(ok, ctx)).toEqual(ok);
  });
  it('fails a measure above the baseline until it is written (round 2 review)', () => {
    expect(ciVerdict({ ...ok, raise: ['recall for py is 9/9, above the baseline 8/9: raise the baseline'] }, ctx).failures)
      .toEqual(['recall for py is 9/9, above the baseline 8/9: raise the baseline with --write-baseline in this pull request']);
  });
  it('fails a lowered baseline without the label, and passes it with the label alone on its line', () => {
    const lowered = { ...ctx, lowered: ['recall for py was removed'] };
    expect(ciVerdict(ok, lowered).pass).toBe(false);
    expect(ciVerdict(ok, { ...lowered, labels: ['accuracy-baseline-lowered, other'] }).pass).toBe(false);
    expect(ciVerdict(ok, { ...lowered, labels: ['bug', 'accuracy-baseline-lowered'] })).toEqual(ok);
  });
  it('fails a pin that is not on the base branch, label or not', () => {
    expect(ciVerdict(ok, { ...ctx, snapshotOnBase: false, labels: ['accuracy-baseline-lowered'] }).failures)
      .toEqual(['the pinned snapshot aaaaaaaaaaaa is not on the base branch']);
  });
  it('keeps the failures of the run', () => {
    expect(ciVerdict({ pass: false, failures: ['x'], raise: [] }, ctx)).toEqual({ pass: false, failures: ['x'], raise: [] });
  });
});

describe('parseBaseline', () => {
  it('reads the committed baseline', () => {
    const b = parseBaseline(readFileSync(join(import.meta.dirname, '../../../bench/accuracy/baseline.json'), 'utf8'));
    expect(Object.keys(b.recall).sort()).toEqual(['openlore-snapshot', 'py-call-shapes', 'ts-call-shapes']);
    expect(Object.keys(b.absenceChecked).sort()).toEqual(['openlore-snapshot', 'py-call-shapes', 'ts-call-shapes']);
    for (const f of Object.values(b.knownFailingEdits)) {
      expect(f.reason.length).toBeGreaterThan(20);
      expect(f.reason).not.toMatch(/^TODO/);
    }
  });
  it('refuses a short commit id, a path that could be an option or escape, and an impossible count', () => {
    const good = JSON.stringify(base());
    expect(() => parseBaseline(good)).not.toThrow();
    expect(() => parseBaseline(JSON.stringify(base({ snapshot: { ...base().snapshot, sha: 'abc123' } })))).toThrow(/full commit id/);
    expect(() => parseBaseline(JSON.stringify(base({ snapshot: { ...base().snapshot, paths: ['--output=x'] } })))).toThrow(/plain repository paths/);
    expect(() => parseBaseline(JSON.stringify(base({ snapshot: { ...base().snapshot, paths: ['../etc'] } })))).toThrow(/plain repository paths/);
    expect(() => parseBaseline(JSON.stringify(base({ recall: { snap: { found: 9, total: 8 } } })))).toThrow(/recall.snap/);
    expect(() => parseBaseline(JSON.stringify(base({ knownFailingEdits: { x: { reason: ' ', outcome: 'o' } } })))).toThrow(/needs a reason/);
    expect(() => parseBaseline(JSON.stringify(base({ knownFailingEdits: { x: { reason: 'r', outcome: '' } } })))).toThrow(/outcome/);
    expect(() => parseBaseline(JSON.stringify(base({ recall: { snap: { found: 0, total: 0 } } })))).toThrow(/total >= 1/);
    expect(() => parseBaseline(JSON.stringify(base({ fixtureDigest: 'x' })))).toThrow(/fixtureDigest/);
    expect(() => parseBaseline(JSON.stringify(base({ absenceChecked: { snap: 0 } })))).toThrow(/absenceChecked.snap/);
    expect(() => parseBaseline(JSON.stringify(base({ population: { x: -1 } })))).toThrow(/population.x/);
  });
});

describe('fixtureDigest', () => {
  // Kept apart: any edit to the checker fails this one test, and only this one.
  it('matches the committed baseline, which was measured with the committed fixtures and checker', () => {
    const b = parseBaseline(readFileSync(join(import.meta.dirname, '../../../bench/accuracy/baseline.json'), 'utf8'));
    expect(b.fixtureDigest).toBe(fixtureDigest());
  });
  it('covers the checker code, so a pull request cannot weaken an oracle with the baseline unchanged (round 2 review)', async () => {
    const { CHECKER_FILES } = await import('./digest.js');
    expect(CHECKER_FILES).toContain('scripts/check-python-call-sites.ts');
    expect(CHECKER_FILES).toContain('src/bench/accuracy/edit-cases.ts');
    expect(fixtureDigest()).toMatch(/^[0-9a-f]{64}$/);
  });
});
