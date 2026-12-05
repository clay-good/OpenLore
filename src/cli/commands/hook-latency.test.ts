/**
 * Hook latency budget (change: hook-reliability, task 5.2; design section 2).
 *
 * On the fixed fixture (200 files, 2,000 functions, one index build), each moment's handler is
 * timed in-process: 3 warm-up runs, then 30 runs, each with a new session (no dedupe shortcut).
 * The p95 must stay within (target − 450 ms cold-start share) × multiplier. The multiplier is 1.5
 * locally and 3 when `CI` is set; `OPENLORE_LATENCY_MULTIPLIER` overrides it.
 *
 * Run by `npm run test:budgets` (no file parallelism) and excluded from `test:unit`. Skipped on
 * Windows, where the design records latency and does not assert it.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fixtureFile, writeHookFixture } from './hook-fixture.js';
import { runHook } from './hook.js';
import { readSession, writeSession } from '../../core/services/hook-session.js';
import { dirtySnapshot } from '../../core/services/session-changes.js';
import { buildInjection } from './orient-inject.js';
import { withLoggerOptions } from '../../utils/logger.js';
import { openloreInit } from '../../api/init.js';
import { openloreAnalyze } from '../../api/analyze.js';

const COLD_START_MS = 450;
const MULTIPLIER = Number(process.env.OPENLORE_LATENCY_MULTIPLIER ?? (process.env.CI ? 3 : 1.5));
const WARMUP = 3;
const RUNS = 30;
const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@e', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@e' };

/** The confirmed whole-process p95 targets (design section 2, measured 2026-11-14). */
const TARGET_MS = {
  'prompt-submitted': 1_000,
  // Change add-first-touch-file-briefing: the first read of a file in a session (its briefing).
  'after-read (first touch)': 1_200,
  'before-edit': 800,
  'after-tools (edit)': 1_500,
  'after-tools (shell)': 600,
  'before-stop': 5_000,
  // Change make-stop-quiet-and-fast, task 3.2: a stop whose session changed nothing never loads
  // the graph, so it is held to a much tighter target than the one-file-edit stop above.
  'before-stop (no change)': 1_500,
} as const;
type Moment = keyof typeof TARGET_MS;

let root = '';
let file = '';
/** The working tree as it stands with the session's one added function. */
let dirtyNow: Record<string, string> | undefined;

beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'olhooklatency-')));
  writeHookFixture(root);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root, env: GIT_ENV });
  await openloreInit({ rootPath: root });
  execFileSync('git', ['add', '-A'], { cwd: root, env: GIT_ENV });
  execFileSync('git', ['commit', '-qm', 'fixture'], { cwd: root, env: GIT_ENV });
  await openloreAnalyze({ rootPath: root });
  // The session's change: one added function.
  file = join(root, fixtureFile(0));
  appendFileSync(file, '\nexport function benchAdded(n: number): number {\n  return n + 1;\n}\n');
  dirtyNow = await dirtySnapshot(root);
}, 180_000);

afterAll(() => { if (root) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

/**
 * Seed the session record a moment needs before it is timed.
 *
 * `before-stop` is held to its budget while it does REAL work: an empty `dirtyAtStart` means the
 * appended function counts as the session's own change, so the stop runs every check. The no-change
 * case seeds the tree as it already stands, so the session changed nothing and the stop may exit
 * before the graph is loaded (change: make-stop-quiet-and-fast, task 3.2).
 */
async function seed(moment: Moment, session: string): Promise<void> {
  if (moment !== 'before-stop' && moment !== 'before-stop (no change)') return;
  const rec = readSession(root, session);
  rec.dirtyAtStart = moment === 'before-stop' ? {} : { ...(dirtyNow ?? {}) };
  rec.startedAt = new Date().toISOString();
  await writeSession(root, session, rec);
}

function run(moment: Moment, session: string): Promise<unknown> {
  const base = { session_id: session, cwd: root };
  switch (moment) {
    case 'prompt-submitted':
      return withLoggerOptions({ quiet: true }, () => buildInjection(root, 'change how f0_3 computes its base value and update its callers'));
    case 'after-read (first touch)':
      return runHook('after-read', JSON.stringify({ ...base, tool_name: 'Read', tool_input: { file_path: join(root, fixtureFile(2)) }, tool_response: {} }));
    case 'before-edit':
      return runHook('before-edit', JSON.stringify({ ...base, tool_name: 'Edit', tool_input: { file_path: file, old_string: 'export function f0_0', new_string: 'export function f0_0x' } }));
    case 'after-tools (edit)':
      return runHook('after-tools', JSON.stringify({ ...base, tool_name: 'Edit', tool_input: { file_path: file }, tool_response: {} }));
    case 'after-tools (shell)':
      return runHook('after-tools', JSON.stringify({ ...base, tool_name: 'Bash', tool_input: { command: 'npm test' }, tool_response: { exit_code: 0 } }));
    case 'before-stop':
    case 'before-stop (no change)':
      return runHook('before-stop', JSON.stringify({ ...base, stop_hook_active: false }));
  }
}

/** Each moment's measured p95, so a later check can compare two of them. */
const measured = new Map<Moment, number>();

function p95(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.ceil(0.95 * s.length) - 1];
}

describe.skipIf(process.platform === 'win32')('hook latency on the fixed fixture (p95, in-process)', () => {
  it('the fixture index is built and used (the budgets time real work)', async () => {
    const block = await run('prompt-submitted', 'latency-probe') as string;
    expect(block).toContain('f0_3');
    // The first-touch budget times a briefing that is printed, not an empty one.
    const read = await run('after-read (first touch)', 'latency-probe-read') as { stdout: string };
    expect(read.stdout).toContain('Callers in other files: f2_0');
  }, 60_000);

  for (const moment of Object.keys(TARGET_MS) as Moment[]) {
    it(`${moment} stays within its budget`, async () => {
      const times: number[] = [];
      for (let k = 0; k < WARMUP + RUNS; k++) {
        await seed(moment, `latency-${moment}-${k}`);
        const t = performance.now();
        await run(moment, `latency-${moment}-${k}`);
        if (k >= WARMUP) times.push(performance.now() - t);
      }
      measured.set(moment, p95(times));
      const budget = (TARGET_MS[moment] - COLD_START_MS) * MULTIPLIER;
      expect(p95(times), `${moment} p95 ${p95(times).toFixed(0)} ms, budget ${budget.toFixed(0)} ms`).toBeLessThanOrEqual(budget);
    }, 120_000);
  }

  // The budgets above are generous enough that a no-change stop could pass them while still doing
  // all the work. This compares the two stops instead: the early exit has to be the reason
  // (change: make-stop-quiet-and-fast, task 3.2).
  it('a stop that changed nothing is far cheaper than the same stop with one edit', () => {
    const quiet = measured.get('before-stop (no change)')!;
    const working = measured.get('before-stop')!;
    expect([quiet, working].every(Number.isFinite)).toBe(true);
    expect(quiet, `no-change p95 ${quiet?.toFixed(0)} ms vs one-edit p95 ${working?.toFixed(0)} ms`).toBeLessThanOrEqual(working / 2);
  });
});

/**
 * A repeat read, as the harness runs it: the built fast entry (`dist/cli/hook-read.js`) as a whole
 * process, which settles before the CLI loads (change: add-first-touch-file-briefing, task 2.1).
 * Target: p95 ≤ 150 ms, times the multiplier.
 */
const REPEAT_TOUCH_MS = 150;
const BUILT_ENTRY = fileURLToPath(new URL('../../../dist/cli/hook-read.js', import.meta.url));

describe.skipIf(process.platform === 'win32')('after-read repeat touch, whole process (p95)', () => {
  it('stays within its budget and prints nothing', async () => {
    expect(existsSync(BUILT_ENTRY), 'run `npm run build` first: this budget times the built entry').toBe(true);
    const sid = 'latency-repeat';
    const input = JSON.stringify({ session_id: sid, cwd: root, tool_name: 'Read', tool_input: { file_path: join(root, fixtureFile(2)) }, tool_response: {} });
    const first = await runHook('after-read', input);
    expect(first.stdout).toContain('Callers in other files'); // briefed once: every run below is a repeat
    const times: number[] = [];
    for (let k = 0; k < WARMUP + RUNS; k++) {
      const t = performance.now();
      const r = spawnSync(process.execPath, [BUILT_ENTRY, 'hook', 'after-read'], { cwd: root, input, encoding: 'utf8' });
      const ms = performance.now() - t;
      expect([r.status, r.stdout, r.stderr]).toEqual([0, '', '']);
      if (k >= WARMUP) times.push(ms);
    }
    // The time budget is scaled for slow CI hosts; this check is not: a repeat read must never
    // resolve the CLI entry (a resolve hook records every module the run loads).
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'olrepeatprobe-')));
    try {
      const marker = join(dir, 'loaded');
      const probe = join(dir, 'probe.mjs');
      writeFileSync(probe, `import { registerHooks } from 'node:module';\nimport { appendFileSync } from 'node:fs';\nregisterHooks({ resolve(s, c, next) { const r = next(s, c); if (/\\/cli\\/index\\.js$/.test(r.url)) appendFileSync(${JSON.stringify(marker)}, r.url); return r; } });\n`);
      const probed = spawnSync(process.execPath, ['--import', pathToFileURL(probe).href, BUILT_ENTRY, 'hook', 'after-read'], { cwd: root, input, encoding: 'utf8' });
      expect([probed.status, probed.stdout]).toEqual([0, '']);
      expect(existsSync(marker), 'a repeat read loaded the CLI').toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    const budget = REPEAT_TOUCH_MS * MULTIPLIER;
    expect(p95(times), `repeat touch p95 ${p95(times).toFixed(0)} ms, budget ${budget.toFixed(0)} ms`).toBeLessThanOrEqual(budget);
  }, 120_000);
});
