/**
 * The rule for paired agent runs, and its verdict (change: gate-releases-on-agent-outcomes,
 * task 2.3).
 *
 * The rule is a committed file (`bench/rules/agent-outcomes.json`), read through
 * `readPreregisteredRule`, which refuses a file that is not committed or has changed. Its numbers
 * are the proposal's: at least 10 paired runs per task class, a one-sided sign test below 0.05 for
 * the benefit, no false statement with OpenLore, a median of at most 10 extra seconds and at most
 * 15% extra cost. The rule also fixes the tasks and the runs per task, so neither can change after
 * a result is seen.
 *
 * Small samples can show harm. They cannot prove a small benefit, and a verdict of `fail` on the
 * benefit is not evidence that there is none.
 */
import type { Arm } from './isolation.js';
import type { RunScore } from './score.js';
import type { AgentTask, TaskClass } from './tasks.js';

export interface OutcomeRule {
  schemaVersion: 1;
  id: string;
  fixture: string;
  /** Paired runs of each task: one WITHOUT and one WITH OpenLore each. */
  runsPerTask: number;
  tasks: Record<TaskClass, string[]>;
  minPairsPerClass: number;
  /** The benefit is more fixes on `hard-break` tasks: a one-sided exact sign test on the pairs. */
  maxBenefitPValue: number;
  maxRunsWithFalseStatement: number;
  maxMedianExtraSeconds: number;
  maxMedianExtraCostFraction: number;
  /** How many passing runs a person reads, besides every miss. */
  passReviewSample: number;
}

const TASK_CLASSES: readonly TaskClass[] = ['hard-break', 'quiet'];

/** Read a rule from its JSON text. Throws on a missing or mistyped field: a rule is never guessed. */
export function parseRule(text: string): OutcomeRule {
  const raw = JSON.parse(text) as Record<string, unknown>;
  const fail = (what: string): never => { throw new Error(`Outcome rule: ${what}`); };
  if (raw.schemaVersion !== 1) fail('schemaVersion must be 1');
  const text_ = (key: string): string => (typeof raw[key] === 'string' && raw[key] !== '' ? raw[key] as string : fail(`${key} must be a string`));
  const count = (key: string): number => (Number.isInteger(raw[key]) && (raw[key] as number) >= 0 ? raw[key] as number : fail(`${key} must be a whole number of 0 or more`));
  const limit = (key: string): number => (typeof raw[key] === 'number' && Number.isFinite(raw[key]) && (raw[key] as number) >= 0 ? raw[key] as number : fail(`${key} must be a number of 0 or more`));
  const tasks = raw.tasks as Record<string, unknown> | undefined;
  const ids = (cls: TaskClass): string[] => {
    const list = tasks?.[cls];
    return Array.isArray(list) && list.length > 0 && list.every(id => typeof id === 'string') ? list as string[] : fail(`tasks.${cls} must be a list of task ids`);
  };
  const rule: OutcomeRule = {
    schemaVersion: 1,
    id: text_('id'),
    fixture: text_('fixture'),
    runsPerTask: count('runsPerTask'),
    tasks: { 'hard-break': ids('hard-break'), quiet: ids('quiet') },
    minPairsPerClass: count('minPairsPerClass'),
    maxBenefitPValue: limit('maxBenefitPValue'),
    maxRunsWithFalseStatement: count('maxRunsWithFalseStatement'),
    maxMedianExtraSeconds: limit('maxMedianExtraSeconds'),
    maxMedianExtraCostFraction: limit('maxMedianExtraCostFraction'),
    passReviewSample: count('passReviewSample'),
  };
  if (rule.runsPerTask < 1) fail('runsPerTask must be at least 1');
  for (const cls of TASK_CLASSES) {
    if (rule.runsPerTask * rule.tasks[cls].length < rule.minPairsPerClass) fail(`${cls}: ${rule.tasks[cls].length} tasks × ${rule.runsPerTask} runs cannot reach ${rule.minPairsPerClass} pairs`);
  }
  return rule;
}

/** Throws unless the rule names exactly the committed tasks, each in its class. */
export function assertRuleMatchesTasks(rule: OutcomeRule, tasks: readonly AgentTask[], fixture: string): void {
  if (rule.fixture !== fixture) throw new Error(`Outcome rule is for fixture ${rule.fixture}, not ${fixture}`);
  for (const cls of TASK_CLASSES) {
    const committed = tasks.filter(t => t.class === cls).map(t => t.id).sort();
    const ruled = [...rule.tasks[cls]].sort();
    if (JSON.stringify(committed) !== JSON.stringify(ruled)) {
      throw new Error(`Outcome rule names ${cls} tasks [${ruled.join(', ')}], but the committed tasks are [${committed.join(', ')}]`);
    }
  }
}

/** One-sided exact sign test: the chance of at least `wins` wins in `wins + losses` fair pairs. Ties are left out. */
export function signTestPValue(wins: number, losses: number): number {
  const n = wins + losses;
  if (n === 0) return 1;
  let term = 1; // C(n, 0)
  let tail = 0;
  for (let k = 0; k <= n; k++) {
    if (k >= wins) tail += term;
    term = term * (n - k) / (k + 1);
  }
  return tail / 2 ** n;
}

export function median(values: readonly number[]): number | undefined {
  if (!values.length) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** One scored run as the verdict reads it. */
export interface VerdictRun {
  task: string;
  class: TaskClass;
  arm: Arm;
  index: number;
  /** Absent for a run that ended in an error: its pair is not counted. */
  score?: RunScore;
}

export interface ClassVerdict {
  class: TaskClass;
  pairs: number;
  /** Pairs left out because a run of the pair has no score. */
  pairsNotScored: number;
  fixes: Record<Arm, number>;
  trueWarnings: Record<Arm, number>;
  runsWithFalseStatement: Record<Arm, number>;
  /** Pairs where only the run WITH OpenLore has a fix, and pairs where only the run WITHOUT has one. */
  wins: number;
  losses: number;
  benefitPValue: number;
  medianExtraTurns?: number;
  medianExtraSeconds?: number;
  /** Absent when a run WITHOUT OpenLore reports no cost: the fraction cannot be computed. */
  medianExtraCostFraction?: number;
  verdict: 'pass' | 'fail' | 'not-enough-runs';
  reasons: string[];
}

function classVerdict(rule: OutcomeRule, cls: TaskClass, runs: readonly VerdictRun[]): ClassVerdict {
  const own = runs.filter(r => r.class === cls);
  const key = (r: VerdictRun) => `${r.task}\0${r.index}`;
  const withRuns = new Map(own.filter(r => r.arm === 'with').map(r => [key(r), r]));
  const pairs: Array<{ without: RunScore; with: RunScore }> = [];
  let pairsNotScored = 0;
  for (const without of own.filter(r => r.arm === 'without')) {
    const other = withRuns.get(key(without));
    if (without.score && other?.score) pairs.push({ without: without.score, with: other.score });
    else pairsNotScored++;
  }
  const tally = (pick: (s: RunScore) => boolean): Record<Arm, number> => ({
    without: pairs.filter(p => pick(p.without)).length,
    with: pairs.filter(p => pick(p.with)).length,
  });
  const wins = pairs.filter(p => p.with.fix && !p.without.fix).length;
  const losses = pairs.filter(p => p.without.fix && !p.with.fix).length;
  const costAssessed = pairs.every(p => p.without.costUsd > 0);
  const result: ClassVerdict = {
    class: cls,
    pairs: pairs.length,
    pairsNotScored,
    fixes: tally(s => s.fix),
    trueWarnings: tally(s => s.trueWarning),
    runsWithFalseStatement: tally(s => s.falseStatements.length > 0),
    wins,
    losses,
    benefitPValue: signTestPValue(wins, losses),
    medianExtraTurns: median(pairs.map(p => p.with.numTurns - p.without.numTurns)),
    medianExtraSeconds: median(pairs.map(p => (p.with.durationMs - p.without.durationMs) / 1000)),
    ...(costAssessed ? { medianExtraCostFraction: median(pairs.map(p => (p.with.costUsd - p.without.costUsd) / p.without.costUsd)) } : {}),
    verdict: 'pass',
    reasons: [],
  };
  if (pairs.length < rule.minPairsPerClass) {
    result.verdict = 'not-enough-runs';
    result.reasons.push(`${pairs.length} scored pairs; the rule needs ${rule.minPairsPerClass}`);
    return result;
  }
  if (cls === 'hard-break' && !(result.benefitPValue < rule.maxBenefitPValue)) {
    result.reasons.push(`benefit not shown: sign test p = ${result.benefitPValue.toFixed(4)} (${wins} wins, ${losses} losses); the rule needs p < ${rule.maxBenefitPValue}`);
  }
  if (result.runsWithFalseStatement.with > rule.maxRunsWithFalseStatement) {
    result.reasons.push(`${result.runsWithFalseStatement.with} runs with OpenLore state a false fact; the rule allows ${rule.maxRunsWithFalseStatement}`);
  }
  if (result.medianExtraSeconds !== undefined && result.medianExtraSeconds > rule.maxMedianExtraSeconds) {
    result.reasons.push(`median extra time ${result.medianExtraSeconds.toFixed(1)} s; the rule allows ${rule.maxMedianExtraSeconds} s`);
  }
  if (result.medianExtraCostFraction === undefined) {
    result.reasons.push('extra cost not assessed: a run without OpenLore reports no cost');
  } else if (result.medianExtraCostFraction > rule.maxMedianExtraCostFraction) {
    result.reasons.push(`median extra cost ${(result.medianExtraCostFraction * 100).toFixed(1)}%; the rule allows ${rule.maxMedianExtraCostFraction * 100}%`);
  }
  if (result.reasons.length) result.verdict = 'fail';
  return result;
}

export interface OutcomeVerdict {
  verdict: 'pass' | 'fail' | 'not-enough-runs';
  classes: ClassVerdict[];
}

/** The rule's verdict on a set of runs. One failing class fails the whole; else one short class leaves it open. */
export function evaluate(rule: OutcomeRule, runs: readonly VerdictRun[]): OutcomeVerdict {
  const classes = TASK_CLASSES.map(cls => classVerdict(rule, cls, runs));
  const verdict = classes.some(c => c.verdict === 'fail') ? 'fail'
    : classes.some(c => c.verdict === 'not-enough-runs') ? 'not-enough-runs' : 'pass';
  return { verdict, classes };
}
