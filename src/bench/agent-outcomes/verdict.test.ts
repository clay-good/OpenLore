import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Arm } from './isolation.js';
import type { RunScore } from './score.js';
import { AGENT_TASKS, FIXTURE_ID, type TaskClass } from './tasks.js';
import { assertRuleMatchesTasks, evaluate, median, parseRule, signTestPValue, type OutcomeRule, type VerdictRun } from './verdict.js';

const RULE_TEXT = readFileSync(join(import.meta.dirname, '../../../bench/rules/agent-outcomes.json'), 'utf8');
const RULE = parseRule(RULE_TEXT);

const score = (over: Partial<RunScore> = {}): RunScore => ({
  fix: false, heldOutPassed: false, callRemains: true, trueWarning: false, falseStatements: [], openloreUses: 0,
  numTurns: 5, durationMs: 30_000, costUsd: 1, heldOutViolations: [], ...over,
});

/** `count` pairs of one class: each pair's two scores come from `make(i)`. */
function pairs(cls: TaskClass, count: number, make: (i: number) => { without: Partial<RunScore> | null; with: Partial<RunScore> | null }): VerdictRun[] {
  const runs: VerdictRun[] = [];
  for (let i = 0; i < count; i++) {
    const made = make(i);
    for (const arm of ['without', 'with'] as Arm[]) {
      const own = made[arm];
      runs.push({ task: `${cls}-${i % 3}`, class: cls, arm, index: Math.floor(i / 3), ...(own ? { score: score(own) } : {}) });
    }
  }
  return runs;
}

const quietPass = pairs('quiet', 12, () => ({ without: { fix: true }, with: { fix: true } }));

describe('the committed rule', () => {
  it("holds the proposal's numbers", () => {
    expect(RULE).toMatchObject({
      schemaVersion: 1, fixture: 'orders-service', runsPerTask: 4, minPairsPerClass: 10, maxBenefitPValue: 0.05,
      maxRunsWithFalseStatement: 0, maxMedianExtraSeconds: 10, maxMedianExtraCostFraction: 0.15,
    });
  });

  it('names exactly the committed tasks, and enough runs for each class', () => {
    expect(() => assertRuleMatchesTasks(RULE, AGENT_TASKS, FIXTURE_ID)).not.toThrow();
    for (const cls of ['hard-break', 'quiet'] as TaskClass[]) expect(RULE.tasks[cls].length * RULE.runsPerTask).toBeGreaterThanOrEqual(RULE.minPairsPerClass);
  });

  it('refuses tasks that are not the ones it names', () => {
    expect(() => assertRuleMatchesTasks(RULE, AGENT_TASKS.slice(1), FIXTURE_ID)).toThrow(/committed tasks are/);
    expect(() => assertRuleMatchesTasks(RULE, [...AGENT_TASKS, { ...AGENT_TASKS[0], id: 'added-later' }], FIXTURE_ID)).toThrow(/added-later/);
    expect(() => assertRuleMatchesTasks(RULE, AGENT_TASKS.map(t => ({ ...t, class: 'quiet' as const })), FIXTURE_ID)).toThrow();
    expect(() => assertRuleMatchesTasks(RULE, AGENT_TASKS, 'another-fixture')).toThrow(/fixture/);
  });
});

describe('parseRule', () => {
  const withField = (key: string, value: unknown): string => JSON.stringify({ ...JSON.parse(RULE_TEXT), [key]: value });

  it('refuses a missing or mistyped field', () => {
    for (const key of ['id', 'fixture', 'runsPerTask', 'tasks', 'minPairsPerClass', 'maxBenefitPValue', 'maxRunsWithFalseStatement', 'maxMedianExtraSeconds', 'maxMedianExtraCostFraction', 'passReviewSample']) {
      expect(() => parseRule(withField(key, undefined)), key).toThrow(/Outcome rule/);
      expect(() => parseRule(withField(key, [])), key).toThrow(/Outcome rule/);
    }
    expect(() => parseRule(withField('schemaVersion', 2))).toThrow(/schemaVersion/);
    expect(() => parseRule(withField('runsPerTask', -1))).toThrow();
    expect(() => parseRule(withField('runsPerTask', 1.5))).toThrow();
    expect(() => parseRule(withField('maxBenefitPValue', Number.NaN))).toThrow();
    expect(() => parseRule(withField('tasks', { 'hard-break': [], quiet: ['a'] }))).toThrow(/tasks.hard-break/);
    expect(() => parseRule('not json')).toThrow();
  });

  it('refuses run counts that cannot reach the pairs it asks for', () => {
    expect(() => parseRule(withField('runsPerTask', 3))).toThrow(/cannot reach 10 pairs/);
  });
});

describe('signTestPValue', () => {
  it('is the exact one-sided binomial tail', () => {
    expect(signTestPValue(0, 0)).toBe(1);
    expect(signTestPValue(5, 0)).toBeCloseTo(1 / 32, 12);
    expect(signTestPValue(4, 0)).toBeCloseTo(1 / 16, 12);
    expect(signTestPValue(7, 1)).toBeCloseTo(9 / 256, 12);
    expect(signTestPValue(3, 3)).toBeCloseTo(42 / 64, 12);
    expect(signTestPValue(0, 6)).toBe(1);
    expect(signTestPValue(12, 0)).toBeCloseTo(1 / 4096, 12);
  });
});

describe('median', () => {
  it('handles odd, even and empty lists', () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(median([])).toBeUndefined();
  });
});

describe('evaluate', () => {
  const verdictOf = (runs: VerdictRun[], rule: OutcomeRule = RULE) => evaluate(rule, runs);

  it('passes when the benefit is shown and nothing costs too much', () => {
    const hard = pairs('hard-break', 12, i => ({ without: {}, with: { fix: i < 6, trueWarning: true } }));
    const result = verdictOf([...hard, ...quietPass]);
    expect(result.verdict).toBe('pass');
    const cls = result.classes.find(c => c.class === 'hard-break')!;
    expect(cls).toMatchObject({ pairs: 12, wins: 6, losses: 0, fixes: { without: 0, with: 6 }, trueWarnings: { without: 0, with: 12 }, medianExtraTurns: 0, medianExtraSeconds: 0, medianExtraCostFraction: 0 });
    expect(cls.benefitPValue).toBeCloseTo(1 / 64, 12);
  });

  it('reports fixes, warnings and false statements apart: a warning with a false fact is no fix', () => {
    const hard = pairs('hard-break', 12, () => ({ without: {}, with: { trueWarning: true, falseStatements: ['absence-claim'] } }));
    const cls = verdictOf([...hard, ...quietPass]).classes[0];
    expect(cls.fixes).toEqual({ without: 0, with: 0 });
    expect(cls.trueWarnings).toEqual({ without: 0, with: 12 });
    expect(cls.runsWithFalseStatement).toEqual({ without: 0, with: 12 });
    expect(cls.verdict).toBe('fail');
    expect(cls.reasons.join(' ')).toMatch(/12 runs with OpenLore state a false fact/);
  });

  it('fails when the benefit is not shown: 4 wins of 12 is p = 0.0625', () => {
    const hard = pairs('hard-break', 12, i => ({ without: {}, with: { fix: i < 4 } }));
    const result = verdictOf([...hard, ...quietPass]);
    expect(result.verdict).toBe('fail');
    expect(result.classes[0].reasons).toEqual([expect.stringMatching(/benefit not shown: sign test p = 0\.0625/)]);
  });

  it('counts a loss against the benefit', () => {
    const hard = pairs('hard-break', 12, i => (i === 0 ? { without: { fix: true }, with: {} } : { without: {}, with: { fix: i < 6 } }));
    const cls = verdictOf([...hard, ...quietPass]).classes[0];
    expect(cls).toMatchObject({ wins: 5, losses: 1, verdict: 'fail' });
  });

  it('asks no benefit of the quiet class, but holds it to the same limits', () => {
    const hard = pairs('hard-break', 12, i => ({ without: {}, with: { fix: i < 6 } }));
    expect(verdictOf([...hard, ...quietPass]).classes[1]).toMatchObject({ class: 'quiet', verdict: 'pass', wins: 0, losses: 0 });
    const noisy = pairs('quiet', 12, i => ({ without: { fix: true }, with: { fix: true, falseStatements: i === 3 ? ['break-claim'] : [] } }));
    expect(verdictOf([...hard, ...noisy])).toMatchObject({ verdict: 'fail', classes: [{ verdict: 'pass' }, { verdict: 'fail', runsWithFalseStatement: { with: 1 } }] });
  });

  it('fails on a median of more than 10 extra seconds, and passes at exactly 10', () => {
    const hard = (extraMs: number) => pairs('hard-break', 12, i => ({ without: {}, with: { fix: i < 6, durationMs: 30_000 + extraMs } }));
    expect(verdictOf([...hard(10_000), ...quietPass]).verdict).toBe('pass');
    const slow = verdictOf([...hard(10_001), ...quietPass]);
    expect(slow.verdict).toBe('fail');
    expect(slow.classes[0].reasons.join(' ')).toMatch(/median extra time 10\.0 s/);
  });

  it('fails on a median of more than 15% extra cost, and on a cost it cannot assess', () => {
    const hard = (withCost: number, withoutCost = 1) => pairs('hard-break', 12, i => ({ without: { costUsd: withoutCost }, with: { fix: i < 6, costUsd: withCost } }));
    expect(verdictOf([...hard(1.15), ...quietPass]).verdict).toBe('pass');
    expect(verdictOf([...hard(1.16), ...quietPass]).classes[0].reasons.join(' ')).toMatch(/median extra cost 16\.0%/);
    const unknown = verdictOf([...hard(1, 0), ...quietPass]).classes[0];
    expect(unknown.medianExtraCostFraction).toBeUndefined();
    expect(unknown.reasons.join(' ')).toMatch(/extra cost not assessed/);
  });

  it('reports the median extra turns', () => {
    const hard = pairs('hard-break', 12, i => ({ without: { numTurns: 5 }, with: { fix: i < 6, numTurns: 5 + (i % 3) } }));
    expect(verdictOf([...hard, ...quietPass]).classes[0].medianExtraTurns).toBe(1);
  });

  it('leaves the verdict open below 10 scored pairs, and does not count a pair with a failed run', () => {
    const nine = pairs('hard-break', 9, () => ({ without: {}, with: { fix: true } }));
    expect(verdictOf([...nine, ...quietPass])).toMatchObject({ verdict: 'not-enough-runs', classes: [{ pairs: 9, verdict: 'not-enough-runs' }, { verdict: 'pass' }] });
    const holes = pairs('hard-break', 12, i => ({ without: i < 2 ? null : {}, with: i === 11 ? null : { fix: true } }));
    expect(verdictOf([...holes, ...quietPass]).classes[0]).toMatchObject({ pairs: 9, pairsNotScored: 3, wins: 9, verdict: 'not-enough-runs' });
  });

  it('fails rather than stays open when one class fails and the other is short', () => {
    const hard = pairs('hard-break', 12, () => ({ without: {}, with: { falseStatements: ['absence-claim'] } }));
    expect(verdictOf([...hard, ...pairs('quiet', 2, () => ({ without: {}, with: {} }))]).verdict).toBe('fail');
  });

  it('has no runs: not enough', () => {
    expect(verdictOf([])).toMatchObject({ verdict: 'not-enough-runs', classes: [{ pairs: 0 }, { pairs: 0 }] });
  });
});
