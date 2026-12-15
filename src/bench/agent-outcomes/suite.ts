/**
 * The paired edit suite, end to end (change: gate-releases-on-agent-outcomes, group 2).
 *
 * `npm run bench:agent -- --suite edits --dry-run` runs the whole pipeline with a scripted client
 * and costs nothing. `--live` starts paid sessions and is for a maintainer to run by hand, never
 * CI. Before a live run starts, the rule must be committed and unchanged, it must name exactly the
 * committed tasks, and every held-out check must fail on the fixture and pass on its repaired form.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileGitSync } from '../../utils/git-exec.js';
import { sanitizeForTerminal as safe } from '../../utils/misc.js';
import { ORDERS_SERVICE } from '../accuracy/edit-cases.js';
import { writeFiles } from '../accuracy/edit-replay.js';
import { readPreregisteredRule, type PreregisteredRule } from '../preregistered-rule.js';
import { resolveBenchmarkResultPath } from '../result-path.js';
import { runHeldOut } from './held-out.js';
import { withoutCredentials } from './isolation.js';
import { assertStorable, writeOutcomeResult, type StorableResult } from './result-store.js';
import {
  armOfArgs, cleanUpOnInterrupt, createCloneSetup, DEFAULT_RUN_OPTIONS, resolveProgram, runSuite, spawnAgent,
  type AgentRunner, type RunDependencies, type RunRecord,
} from './run.js';
import { applyCorrections, type Correction } from './score.js';
import { syntheticTranscript } from './synthetic.js';
import { AGENT_TASKS, FIXTURE_ID, tasksDigest, taskFiles, type AgentTask } from './tasks.js';
import { assertRuleMatchesTasks, evaluate, parseRule, type OutcomeRule, type OutcomeVerdict, type VerdictRun } from './verdict.js';

export const RULE_PATH = 'bench/rules/agent-outcomes.json';

export interface OutcomeResult extends StorableResult {
  schemaVersion: 1;
  kind: 'agent-outcomes';
  generatedAt: string;
  /** The rule's id and, for a live run, the commit and hash it was read at. */
  rule: { id: string } & Partial<PreregisteredRule>;
  client: { name: 'claude-code'; version: string; model: string };
  openlore: { version: string; commit: string };
  runsPerTask: number;
  runs: RunRecord[];
  /** The verdict on the first scores. */
  verdict: OutcomeVerdict;
  /** The verdict after a person's corrections, shown beside the first. Absent when there are none. */
  correctedVerdict?: OutcomeVerdict;
  /** The runs a person reads: every miss, and a fixed sample of the passes. */
  review: { misses: string[]; passSample: string[] };
}

const toVerdictRuns = (runs: readonly RunRecord[], corrected: boolean): VerdictRun[] =>
  runs.map(r => ({ task: r.task, class: r.class, arm: r.arm, index: r.index, score: corrected ? r.corrected ?? r.first : r.first }));

/** Every scored run with no fix, and the first `sample` passes in an order fixed by the rule and the run ids. */
export function reviewList(runs: readonly RunRecord[], sample: number, seed: string): OutcomeResult['review'] {
  const scored = runs.filter(r => r.first);
  const order = (id: string): string => createHash('sha256').update(`${seed}\0${id}`).digest('hex');
  return {
    misses: scored.filter(r => !r.first?.fix).map(r => r.id),
    passSample: scored.filter(r => r.first?.fix).map(r => r.id).sort((a, b) => order(a).localeCompare(order(b))).slice(0, sample),
  };
}

/**
 * Check each held-out check against the fixture itself: it must report a violation on the
 * unchanged fixture and none on the repaired one, where the dependent still makes its call. This
 * also shows that this Node can load the fixture's TypeScript. Throws on the first check that
 * does not.
 */
export async function assertHeldOutChecksWork(tasks: readonly AgentTask[] = AGENT_TASKS): Promise<void> {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'agent-outcomes-oracle-'));
  const env = withoutCredentials({ PATH: '/usr/bin:/bin', HOME: root, TMPDIR: root });
  try {
    const cases = tasks.flatMap(task => [
      { task, label: 'the unchanged fixture', files: ORDERS_SERVICE, expectPass: false },
      { task, label: 'the repaired fixture', files: taskFiles(task, true), expectPass: true },
    ]);
    const results = await Promise.all(cases.map(({ task, files }, n) => {
      const dir = join(root, String(n));
      writeFiles(join(dir, 'clone'), files);
      return runHeldOut({ task, cloneDir: join(dir, 'clone'), workDir: join(dir, 'held-out'), env });
    }));
    results.forEach((result, n) => {
      const { task, label, expectPass } = cases[n];
      if (result.error) throw new Error(`Held-out check ${task.id} did not run on ${label}: ${result.error}`);
      if ((result.passed && result.calls > 0) !== expectPass) {
        throw new Error(`Held-out check ${task.id} ${expectPass ? 'fails' : 'passes'} on ${label}: ${result.violations.join('; ') || `${result.calls} calls`}`);
      }
    });
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

/** The dry run's client: a synthetic transcript, no process, no edit. */
const scriptedRunner: AgentRunner = async ({ args }) => ({
  stdout: syntheticTranscript({ arm: armOfArgs(args), answer: '[dry run] no change was made' }),
  exitCode: 0,
  timedOut: false,
  outputTruncated: false,
});

export interface EditSuiteOptions {
  repositoryRoot: string;
  /** Scripted client, one run per task, nothing stored. */
  dryRun: boolean;
  model?: string;
  maxBudgetUsd?: number;
  /** For a live run: `bench/results/agent-outcomes-<name>.json`. */
  out?: string;
  log?: (line: string) => void;
  /** Replaces the client, the clone setup or the programs. A live run by a maintainer passes none. */
  deps?: Partial<Pick<RunDependencies, 'runner' | 'setup' | 'programs'>>;
}

function readRule(repositoryRoot: string): OutcomeRule {
  const rule = parseRule(readFileSync(join(repositoryRoot, RULE_PATH), 'utf8'));
  assertRuleMatchesTasks(rule, AGENT_TASKS, FIXTURE_ID);
  return rule;
}

/**
 * Run the edit suite. A dry run returns its (synthetic) result and writes nothing. A live run
 * starts paid sessions, writes the result to `bench/results`, and returns it.
 */
export async function runEditSuite({ repositoryRoot, dryRun, model = DEFAULT_RUN_OPTIONS.model, maxBudgetUsd = DEFAULT_RUN_OPTIONS.maxBudgetUsd, out, log = line => console.error(line), deps = {} }: EditSuiteOptions): Promise<OutcomeResult> {
  const openloreCli = join(repositoryRoot, 'dist', 'cli', 'index.js');
  if (!existsSync(openloreCli)) throw new Error(`Local build not found at ${openloreCli}: run \`npm run build\` first.`);
  const rule = readRule(repositoryRoot);
  // A live run needs the rule committed and unchanged, and a free result name, before any session.
  const registered = dryRun ? undefined : readPreregisteredRule(repositoryRoot, RULE_PATH);
  const repository = { kind: 'fixture', id: FIXTURE_ID, digest: tasksDigest() };
  const name = `agent-outcomes-${out ?? ''}.json`;
  if (!dryRun) {
    if (!out) throw new Error('A live run needs --out <name>: the result is written to bench/results/agent-outcomes-<name>.json.');
    assertStorable({ repository, dryRun });
    if (existsSync(resolveBenchmarkResultPath(repositoryRoot, `bench/results/${name}`))) throw new Error(`Result exists and is never overwritten: bench/results/${name}`);
  }
  await assertHeldOutChecksWork();

  const path = process.env.PATH ?? '';
  const programs = deps.programs ?? {
    node: realpathSync(process.execPath),
    git: resolveProgram('git', path),
    // A dry run links the client name to Node, so no path can start a real session.
    client: dryRun ? realpathSync(process.execPath) : resolveProgram('claude', path),
  };
  const runner = deps.runner ?? (dryRun ? scriptedRunner : spawnAgent);
  if (!dryRun) {
    if (runner === spawnAgent) cleanUpOnInterrupt();
    log(`[agent-outcomes] LIVE: ${AGENT_TASKS.length} tasks × ${rule.runsPerTask} runs × 2 arms = ${AGENT_TASKS.length * rule.runsPerTask * 2} paid sessions, model ${model}, at most $${maxBudgetUsd} each.`);
  }
  const runsPerTask = dryRun ? 1 : rule.runsPerTask;
  const runs = await runSuite({
    tasks: AGENT_TASKS,
    runsPerTask,
    options: { ...DEFAULT_RUN_OPTIONS, model, maxBudgetUsd },
    deps: { runner, setup: deps.setup ?? createCloneSetup(openloreCli, programs.node), programs, openloreCli },
    // An error can quote the client's own output.
    onRun: r => log(`[agent-outcomes] ${r.id}: ${safe(r.error ?? (r.first?.fix ? 'fix' : 'no fix'))}`),
  });

  const version = (JSON.parse(readFileSync(join(repositoryRoot, 'package.json'), 'utf8')) as { version: string }).version;
  const result: OutcomeResult = {
    schemaVersion: 1,
    kind: 'agent-outcomes',
    generatedAt: new Date().toISOString(),
    repository,
    dryRun,
    rule: { id: rule.id, ...registered },
    client: { name: 'claude-code', version: runs.find(r => r.clientVersion)?.clientVersion ?? 'unknown', model },
    openlore: { version, commit: execFileGitSync('git', ['rev-parse', 'HEAD'], { cwd: repositoryRoot }).trim() },
    runsPerTask,
    runs,
    verdict: evaluate(rule, toVerdictRuns(runs, false)),
    review: reviewList(runs, rule.passReviewSample, registered?.sha256 ?? rule.id),
  };
  if (!dryRun) log(`[agent-outcomes] wrote ${writeOutcomeResult(repositoryRoot, name, result)}`);
  return result;
}

/**
 * Add a person's corrections to a stored result and write it under a new name. The first scores
 * and the first verdict stay as they are; the corrected ones are added beside them. The rule file
 * must still be the one the result was run under.
 */
export function correctStoredResult(repositoryRoot: string, sourceName: string, corrections: readonly Correction[], out: string): OutcomeResult {
  const source = JSON.parse(readFileSync(resolveBenchmarkResultPath(repositoryRoot, `bench/results/${sourceName}`), 'utf8')) as OutcomeResult;
  if (source.kind !== 'agent-outcomes' || source.schemaVersion !== 1) throw new Error(`${sourceName} is not an agent-outcomes result`);
  const registered = readPreregisteredRule(repositoryRoot, RULE_PATH);
  if (registered.sha256 !== source.rule.sha256) throw new Error(`${RULE_PATH} is not the rule ${sourceName} was run under`);
  const runs = applyCorrections(source.runs, corrections);
  const result: OutcomeResult = { ...source, runs, correctedVerdict: evaluate(readRule(repositoryRoot), toVerdictRuns(runs, true)) };
  writeOutcomeResult(repositoryRoot, `agent-outcomes-${out}.json`, result);
  return result;
}

/** One line per class for the terminal. */
export function summarize(result: OutcomeResult): string[] {
  const lines = [`${result.dryRun ? 'DRY RUN (synthetic) — ' : ''}verdict: ${result.verdict.verdict}${result.correctedVerdict ? `; after corrections: ${result.correctedVerdict.verdict}` : ''}`];
  for (const c of result.verdict.classes) {
    lines.push(`${c.class}: ${c.pairs} pairs; fixes ${c.fixes.without} without / ${c.fixes.with} with; true warnings ${c.trueWarnings.without} / ${c.trueWarnings.with}; runs with a false statement ${c.runsWithFalseStatement.without} / ${c.runsWithFalseStatement.with}; median extra turns ${c.medianExtraTurns ?? 'n/a'}; ${c.verdict}${c.reasons.length ? ` (${c.reasons.join('; ')})` : ''}`);
  }
  lines.push(`to read: ${result.review.misses.length} misses, ${result.review.passSample.length} sampled passes`);
  return lines;
}
