import { afterEach, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const execFileAsync = promisify(execFile);
const GATE = resolve('scripts/windows-unit-report.mjs');
const created: string[] = [];

interface Entry {
  file: string;
  reason?: string;
  tests?: unknown;
  flaky?: boolean;
  failingTests?: number;
}

/**
 * The gate reads its deny-list and resolves every listed file from `process.cwd()`, so each case
 * gets a throwaway cwd holding just that list, empty placeholders for the files it names, and the
 * report under judgement. Driving the real script this way keeps the verdict the script's own —
 * importing its internals would test a copy of the logic rather than the file CI runs.
 */
async function runGate(
  exclusions: Entry[],
  report: unknown,
): Promise<{ code: number; output: string }> {
  const cwd = await mkdtemp(join(tmpdir(), 'openlore-windows-unit-report-'));
  created.push(cwd);
  await mkdir(join(cwd, '.github'), { recursive: true });
  await writeFile(
    join(cwd, '.github', 'windows-unit-exclusions.json'),
    JSON.stringify({ exclusions }),
  );
  for (const entry of exclusions) {
    await mkdir(join(cwd, dirname(entry.file)), { recursive: true });
    await writeFile(join(cwd, entry.file), '');
  }
  const reportPath = join(cwd, 'report.json');
  await writeFile(reportPath, JSON.stringify(report));
  try {
    const result = await execFileAsync(process.execPath, [GATE, reportPath], { cwd });
    return { code: 0, output: result.stdout + result.stderr };
  } catch (error) {
    const failure = error as { code?: number; stdout?: string; stderr?: string };
    return { code: failure.code ?? 1, output: (failure.stdout ?? '') + (failure.stderr ?? '') };
  }
}

/** vitest reports absolute paths; the gate slices from `/src/`, so the prefix is arbitrary. */
function suite(
  file: string,
  cases: { name: string; failed: boolean }[],
  status?: 'failed' | 'passed',
) {
  return {
    name: `D:/a/OpenLore/OpenLore/${file}`,
    status: status ?? (cases.some(c => c.failed) ? 'failed' : 'passed'),
    assertionResults: cases.map(c => ({
      fullName: c.name,
      status: c.failed ? 'failed' : 'passed',
      failureMessages: c.failed ? ['boom'] : [],
    })),
  };
}

function report(suites: ReturnType<typeof suite>[]) {
  const all = suites.flatMap(s => s.assertionResults);
  return {
    numTotalTests: all.length,
    numFailedTests: all.filter(a => a.status === 'failed').length,
    testResults: suites,
  };
}

const FLAKE = 'src/cli/commands/hook.test.ts';
const TOLERATED = 'the briefing keeps every briefed file';
const SIBLING = 'the briefing refuses a path outside the repo';

const scopedEntry: Entry = {
  file: FLAKE,
  reason: 'observed failing then passing on a rerun of the same commit',
  tests: [TOLERATED],
  flaky: true,
};

afterEach(async () => {
  for (const path of created.splice(0)) await rm(path, { recursive: true, force: true });
});

describe('windows-unit-report deny-list gate', () => {
  it('tolerates a flaky case the entry names', async () => {
    const result = await runGate(
      [scopedEntry],
      report([suite(FLAKE, [{ name: TOLERATED, failed: true }, { name: SIBLING, failed: false }])]),
    );
    expect(result.code).toBe(0);
    expect(result.output).toContain('flaky (tolerated, tracked)');
    expect(result.output).toContain('1 of 1 tolerated case(s) failing');
  });

  it('keeps a flaky entry green when its named case passes', async () => {
    // Rule 2 would call a listed-and-passing file stale; an oscillating one is exempt, otherwise
    // it fails the build on exactly the runs where it behaves.
    const result = await runGate(
      [scopedEntry],
      report([suite(FLAKE, [{ name: TOLERATED, failed: false }])]),
    );
    expect(result.code).toBe(0);
    expect(result.output).toContain('(all passed)');
  });

  // THE CONTROL for the scoping. Without it, "the flaky entry works" would hold just as well for a
  // file-wide mute, which is the behaviour this change exists to remove.
  it('still fails on a case the flaky entry does not name', async () => {
    const result = await runGate(
      [scopedEntry],
      report([suite(FLAKE, [{ name: TOLERATED, failed: true }, { name: SIBLING, failed: true }])]),
    );
    expect(result.code).toBe(1);
    expect(result.output).toContain('not covered by its flaky entry');
    expect(result.output).toContain(SIBLING);
    // The tolerated case must not be reported as the regression.
    expect(result.output).not.toContain(`      ${TOLERATED}`);
  });

  it('never tolerates a suite that could not be collected', async () => {
    // An import or syntax error reports no assertions, so there is no name to match against
    // `tests`. Tolerating it would hide a file that does not even load.
    const result = await runGate(
      [scopedEntry],
      report([suite(FLAKE, [], 'failed')]),
    );
    expect(result.code).toBe(1);
    expect(result.output).toContain('suite could not be collected');
  });

  it('refuses a flaky entry that names no cases', async () => {
    const result = await runGate(
      [{ file: FLAKE, reason: 'observed oscillating', flaky: true }],
      report([suite(FLAKE, [{ name: TOLERATED, failed: true }])]),
    );
    expect(result.code).toBe(1);
    expect(result.output).toContain('do not name the failing cases');
  });

  it('refuses a flaky entry whose tests array is empty or blank', async () => {
    for (const tests of [[], [''], ['  ']]) {
      const result = await runGate(
        [{ file: FLAKE, reason: 'observed oscillating', tests, flaky: true }],
        report([suite(FLAKE, [{ name: TOLERATED, failed: true }])]),
      );
      expect(result.code).toBe(1);
      expect(result.output).toContain('do not name the failing cases');
    }
  });

  it('reports an unlisted failing file as a new regression', async () => {
    const result = await runGate([], report([suite(FLAKE, [{ name: TOLERATED, failed: true }])]));
    expect(result.code).toBe(1);
    expect(result.output).toContain('NEW Windows failure(s) in 1 file(s)');
  });

  it('fails when a plain deny-listed file has started passing', async () => {
    const result = await runGate(
      [{ file: FLAKE, reason: 'not yet passing on Windows', failingTests: 1 }],
      report([suite(FLAKE, [{ name: TOLERATED, failed: false }])]),
    );
    expect(result.code).toBe(1);
    expect(result.output).toContain('now pass on Windows');
  });

  it('accepts a run with nothing failing and nothing listed', async () => {
    const result = await runGate([], report([suite(FLAKE, [{ name: TOLERATED, failed: false }])]));
    expect(result.code).toBe(0);
    expect(result.output).toContain('windows-unit-report: OK');
  });

  it('refuses a report that was never written', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'openlore-windows-unit-report-'));
    created.push(cwd);
    await mkdir(join(cwd, '.github'), { recursive: true });
    await writeFile(
      join(cwd, '.github', 'windows-unit-exclusions.json'),
      JSON.stringify({ exclusions: [] }),
    );
    const result = await execFileAsync(process.execPath, [GATE, join(cwd, 'absent.json')], { cwd })
      .then(r => ({ code: 0, output: r.stdout + r.stderr }))
      .catch((error: { code?: number; stdout?: string; stderr?: string }) => ({
        code: error.code ?? 1,
        output: (error.stdout ?? '') + (error.stderr ?? ''),
      }));
    expect(result.code).toBe(1);
    expect(result.output).toContain('did not run to completion');
  });
});

describe('the tracked deny-list itself', () => {
  it('scopes every flaky entry to named cases', async () => {
    // The gate enforces this for the list in its own cwd; assert it for the committed list too, so
    // a file-wide `flaky` cannot be added without a Linux-visible failure.
    const { exclusions } = (await import('../../.github/windows-unit-exclusions.json', {
      with: { type: 'json' },
    }).then(m => m.default)) as { exclusions: Entry[] };
    for (const entry of exclusions.filter(e => e.flaky)) {
      expect(Array.isArray(entry.tests), `${entry.file} needs a tests array`).toBe(true);
      expect((entry.tests as string[]).length, `${entry.file} names no cases`).toBeGreaterThan(0);
    }
  });
});
