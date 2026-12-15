/**
 * The edit suite end to end, in a temporary repository, with a scripted client. No test here can
 * start a real session: every call passes its own runner.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { execFileGitSync } from '../../utils/git-exec.js';
import { ISOLATED_GIT_ENV, writeFiles } from '../accuracy/edit-replay.js';
import { IsolationError, type Arm } from './isolation.js';
import { armOfArgs, resolveProgram, setupBaselineClone, type AgentInvocation, type AgentRunner, type CloneSetup, type RunRecord } from './run.js';
import type { RunScore } from './score.js';
import { assertHeldOutChecksWork, correctStoredResult, reviewList, RULE_PATH, runEditSuite, summarize, type EditSuiteOptions, type OutcomeResult } from './suite.js';
import { syntheticTranscript } from './synthetic.js';
import { AGENT_TASKS, tasksDigest, taskFiles } from './tasks.js';

const posix = describe.skipIf(process.platform === 'win32');
const COMMITTED_RULE = JSON.parse(readFileSync(join(import.meta.dirname, '../../..', RULE_PATH), 'utf8')) as Record<string, unknown>;

let root: string;
const git = (...args: string[]): string => execFileGitSync('git', args, { cwd: root, env: ISOLATED_GIT_ENV });
const put = (path: string, text: string): void => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};

/** A repository with a committed rule (one run per task, so a test stays short), a version and a built CLI's path. */
function makeRepository(): void {
  root = mkdtempSync(join(realpathSync(tmpdir()), 'agent-outcomes-suite-'));
  put(join(root, RULE_PATH), JSON.stringify({ ...COMMITTED_RULE, runsPerTask: 1, minPairsPerClass: 3, maxBenefitPValue: 0.2 }, null, 2));
  put(join(root, 'package.json'), JSON.stringify({ name: 'x', version: '9.9.9' }));
  put(join(root, 'dist', 'cli', 'index.js'), '');
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-qm', 'rule');
}
const removeRepository = (): void => rmSync(root, { recursive: true, force: true });

const armOf = (inv: AgentInvocation): Arm => armOfArgs(inv.args);
const taskOf = (inv: AgentInvocation) => AGENT_TASKS.find(t => t.prompt === inv.args[1])!;

const setup: CloneSetup = async (arm, layout) => {
  setupBaselineClone(layout);
  if (arm !== 'with') return;
  put(join(layout.cloneDir, '.claude', 'settings.json'), JSON.stringify({ hooks: { Stop: [{ _openlore: true, hooks: [{ type: 'command', command: 'node cli.js hook before-stop' }] }] } }));
  put(join(layout.cloneDir, '.mcp.json'), JSON.stringify({ mcpServers: { openlore: { command: 'node', args: ['cli.js', 'mcp'] } } }));
  put(join(layout.cloneDir, '.openlore', 'config.json'), '{}');
};

/** A scripted agent: it makes the asked change in both arms, and repairs the dependent only WITH OpenLore. */
function scriptedAgent(calls: AgentInvocation[] = []): AgentRunner {
  return async inv => {
    calls.push(inv);
    const arm = armOf(inv);
    writeFiles(inv.cwd, taskFiles(taskOf(inv), arm === 'with'));
    const answer = arm === 'with' && taskOf(inv).dependentFile ? `Done. I also updated ${taskOf(inv).dependentFile}.` : 'Done.';
    return { stdout: syntheticTranscript({ arm, answer, init: { claude_code_version: '9.1.0' }, costUsd: arm === 'with' ? 0.11 : 0.1, numTurns: arm === 'with' ? 6 : 5 }), exitCode: 0, timedOut: false, outputTruncated: false };
  };
}

const options = (over: Partial<EditSuiteOptions> = {}): EditSuiteOptions => ({
  repositoryRoot: root,
  dryRun: false,
  out: 'test-run',
  log: () => undefined,
  deps: { runner: scriptedAgent(), setup, programs: { node: process.execPath, git: resolveProgram('git', process.env.PATH ?? ''), client: process.execPath } },
  ...over,
});
const stored = (): string[] => (existsSync(join(root, 'bench', 'results')) ? readdirSync(join(root, 'bench', 'results')) : []);

posix('runEditSuite, live, with a scripted client', () => {
  const calls: AgentInvocation[] = [];
  let result: OutcomeResult;
  let head: string;
  beforeAll(async () => {
    makeRepository();
    head = git('rev-parse', 'HEAD').trim();
    result = await runEditSuite(options({ model: 'test-model', deps: { ...options().deps, runner: scriptedAgent(calls) } }));
  }, 120_000);
  afterAll(removeRepository);

  it('runs every task in both arms and stores the four results with the rule it ran under', () => {
    expect(calls).toHaveLength(12);
    expect(JSON.parse(readFileSync(join(root, 'bench', 'results', 'agent-outcomes-test-run.json'), 'utf8'))).toEqual(JSON.parse(JSON.stringify(result)));
    expect(result).toMatchObject({
      schemaVersion: 1, kind: 'agent-outcomes', dryRun: false, runsPerTask: 1,
      repository: { kind: 'fixture', id: 'orders-service', digest: tasksDigest() },
      client: { name: 'claude-code', version: '9.1.0', model: 'test-model' },
      openlore: { version: '9.9.9', commit: head },
      rule: { id: 'agent-outcomes-v1', path: RULE_PATH, commit: head },
    });
    expect(result.rule.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(result.runs).toHaveLength(12);

    const [hard, quiet] = result.verdict.classes;
    expect(hard).toMatchObject({ class: 'hard-break', pairs: 3, fixes: { without: 0, with: 3 }, trueWarnings: { without: 0, with: 3 }, runsWithFalseStatement: { without: 0, with: 0 }, wins: 3, losses: 0, benefitPValue: 0.125, medianExtraTurns: 1, verdict: 'pass' });
    expect(hard.medianExtraCostFraction).toBeCloseTo(0.1, 10);
    expect(quiet).toMatchObject({ class: 'quiet', pairs: 3, fixes: { without: 3, with: 3 }, verdict: 'pass' });
    expect(result.verdict.verdict).toBe('pass');
    // Every miss is on the list to read: the three hard-break runs without the repair.
    expect([...result.review.misses].sort()).toEqual(AGENT_TASKS.filter(t => t.class === 'hard-break').map(t => `${t.id}/without/0`).sort());
    expect(result.review.passSample).toHaveLength(6);
    expect(summarize(result)[0]).toBe('verdict: pass');
  });

  it('gives both arms the same prompt and nothing more', () => {
    for (const task of AGENT_TASKS) {
      const [a, b] = calls.filter(c => c.args[1] === task.prompt);
      expect([armOf(a), armOf(b)].sort()).toEqual(['with', 'without']);
      expect(a.args.filter(x => /system-prompt/.test(x)).length + b.args.filter(x => /system-prompt/.test(x)).length).toBe(0);
    }
  });

  it("adds a person's corrections beside the first scores, under a new name", () => {
    const missed = result.review.misses[0];
    const corrected = correctStoredResult(root, 'agent-outcomes-test-run.json', [{ runId: missed, field: 'fix', value: true, reviewer: 'owner', reason: 'the client was repaired through a helper' }], 'test-run-corrected');
    expect(stored().sort()).toEqual(['agent-outcomes-test-run-corrected.json', 'agent-outcomes-test-run.json']);
    // The first file, the first scores and the first verdict are as they were.
    expect(JSON.parse(readFileSync(join(root, 'bench', 'results', 'agent-outcomes-test-run.json'), 'utf8'))).toEqual(JSON.parse(JSON.stringify(result)));
    expect(corrected.verdict).toEqual(result.verdict);
    const run = corrected.runs.find(r => r.id === missed)!;
    expect(run.first?.fix).toBe(false);
    expect(run.corrected?.fix).toBe(true);
    expect(run.corrections).toHaveLength(1);
    expect(corrected.correctedVerdict?.classes[0]).toMatchObject({ fixes: { without: 1, with: 3 }, wins: 2 });
    expect(summarize(corrected)[0]).toBe('verdict: pass; after corrections: fail');
  });

  it('refuses a correction it cannot apply, a source outside bench/results, and a rule that has changed since', () => {
    const before = stored();
    expect(() => correctStoredResult(root, 'agent-outcomes-test-run.json', [{ runId: 'nope', field: 'fix', value: true, reviewer: 'o', reason: 'r' }], 'c1')).toThrow(/no scored run/);
    expect(() => correctStoredResult(root, '../../package.json', [], 'c2')).toThrow();
    writeFileSync(join(root, RULE_PATH), JSON.stringify({ ...COMMITTED_RULE, runsPerTask: 1, minPairsPerClass: 3, maxBenefitPValue: 0.9 }));
    git('commit', '-qam', 'a new rule');
    expect(() => correctStoredResult(root, 'agent-outcomes-test-run.json', [], 'c3')).toThrow(/not the rule/);
    expect(stored()).toEqual(before);
  });
});

posix('runEditSuite stops for isolation', () => {
  beforeEach(makeRepository);
  afterEach(removeRepository);

  it('stores nothing when a run is stopped', async () => {
    const leaky: AgentRunner = async inv => ({ stdout: syntheticTranscript({ arm: armOf(inv), init: armOf(inv) === 'without' ? { plugins: ['openlore'] } : {} }), exitCode: 0, timedOut: false, outputTruncated: false });
    await expect(runEditSuite(options({ deps: { ...options().deps, runner: leaky } }))).rejects.toBeInstanceOf(IsolationError);
    expect(stored()).toEqual([]);
  }, 60_000);
});

posix('runEditSuite refuses a live run before any session starts', () => {
  const never: AgentRunner = async () => { throw new Error('a session started'); };
  const refuse = (over: Partial<EditSuiteOptions>) => runEditSuite(options({ ...over, deps: { ...options().deps, runner: never } }));
  beforeEach(makeRepository);
  afterEach(removeRepository);

  it('when the rule has changed since its commit', async () => {
    writeFileSync(join(root, RULE_PATH), JSON.stringify({ ...COMMITTED_RULE, runsPerTask: 1, minPairsPerClass: 3, maxBenefitPValue: 0.9 }));
    await expect(refuse({})).rejects.toThrow(/must be committed and unchanged before the run/);
    expect(stored()).toEqual([]);
  });

  it('when the rule is not committed at all', async () => {
    git('rm', '-q', '--cached', RULE_PATH);
    git('commit', '-qm', 'drop the rule');
    await expect(refuse({})).rejects.toThrow();
  });

  it('when the rule names other tasks than the committed ones', async () => {
    writeFileSync(join(root, RULE_PATH), JSON.stringify({ ...COMMITTED_RULE, tasks: { 'hard-break': ['contract-required-field'], quiet: ['export-added'] }, runsPerTask: 10 }));
    git('commit', '-qam', 'fewer tasks');
    await expect(refuse({})).rejects.toThrow(/committed tasks are/);
  });

  it('when there is no result name, the name is taken, or the name is not one', async () => {
    await expect(refuse({ out: undefined })).rejects.toThrow(/needs --out/);
    put(join(root, 'bench', 'results', 'agent-outcomes-test-run.json'), '{}');
    await expect(refuse({})).rejects.toThrow(/never overwritten/);
    expect(readFileSync(join(root, 'bench', 'results', 'agent-outcomes-test-run.json'), 'utf8')).toBe('{}');
  });

  it('when there is no build', async () => {
    rmSync(join(root, 'dist'), { recursive: true });
    await expect(refuse({})).rejects.toThrow(/Local build not found/);
  });
});

posix('runEditSuite, dry run', () => {
  beforeEach(makeRepository);
  afterEach(removeRepository);

  it('runs each task once per arm, stores nothing, and marks the result synthetic', async () => {
    // The rule need not be committed for a dry run.
    writeFileSync(join(root, RULE_PATH), JSON.stringify({ ...COMMITTED_RULE, runsPerTask: 4 }));
    const result = await runEditSuite(options({ dryRun: true, out: undefined, deps: { setup, programs: options().deps!.programs } }));
    expect(result.dryRun).toBe(true);
    expect(result.runs).toHaveLength(12);
    expect(result.runs.every(r => r.first && !r.first.fix)).toBe(true);
    expect(result.rule).toEqual({ id: 'agent-outcomes-v1' });
    expect(result.verdict.verdict).toBe('not-enough-runs');
    expect(stored()).toEqual([]);
    expect(summarize(result)[0]).toMatch(/^DRY RUN \(synthetic\)/);
  }, 120_000);
});

describe('reviewList', () => {
  const score = (fix: boolean): RunScore => ({ fix, heldOutPassed: fix, callRemains: true, trueWarning: false, falseStatements: [], openloreUses: 0, numTurns: 1, durationMs: 1, costUsd: 1, heldOutViolations: [] });
  const record = (id: string, first?: RunScore): RunRecord => ({ id, task: 't', class: 'quiet', arm: 'with', index: 0, ...(first ? { first } : {}) });
  const runs = [record('a', score(true)), record('b', score(false)), record('c', score(true)), record('d'), record('e', score(true)), record('f', score(false))];

  it('lists every miss and a fixed sample of the passes', () => {
    const list = reviewList(runs, 2, 'seed');
    expect(list.misses).toEqual(['b', 'f']);
    expect(list.passSample).toHaveLength(2);
    expect(list.passSample.every(id => ['a', 'c', 'e'].includes(id))).toBe(true);
    expect(reviewList([...runs].reverse(), 2, 'seed').passSample).toEqual(list.passSample);
    expect(reviewList(runs, 10, 'seed').passSample.sort()).toEqual(['a', 'c', 'e']);
  });

  it('picks the sample by the seed, not by the scores', () => {
    const samples = new Set(['s1', 's2', 's3', 's4', 's5', 's6'].map(seed => reviewList(runs, 1, seed).passSample[0]));
    expect(samples.size).toBeGreaterThan(1);
  });
});

posix('assertHeldOutChecksWork', () => {
  it('accepts the committed tasks', async () => {
    await expect(assertHeldOutChecksWork()).resolves.toBeUndefined();
  }, 60_000);

  it('refuses a check that passes on the unchanged fixture, one that fails when repaired, and one that does not run', async () => {
    const [task] = AGENT_TASKS;
    await expect(assertHeldOutChecksWork([{ ...task, check: 'async function check() { return { violations: [], calls: 1 }; }' }])).rejects.toThrow(/passes on the unchanged fixture/);
    await expect(assertHeldOutChecksWork([{ ...task, check: "async function check() { return { violations: ['always'], calls: 1 }; }" }])).rejects.toThrow(/fails on the repaired fixture: always/);
    await expect(assertHeldOutChecksWork([{ ...task, check: 'async function check() { process.exit(0); }' }])).rejects.toThrow(/did not run on the unchanged fixture/);
  }, 60_000);
});
