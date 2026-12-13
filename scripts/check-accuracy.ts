/**
 * check-accuracy.ts — the CI accuracy check (change: gate-releases-on-agent-outcomes, group 1).
 * No model, key, or network service: every answer is compared with a source that does not use
 * OpenLore's graph.
 *
 *  1. `openlore-snapshot`: OpenLore's own source at the pinned commit. Call-site recall against the
 *     TypeScript compiler on a seeded sample, and `dead` / `safe-to-change` answers against the
 *     compiler's references on a seeded sample of the functions those claims can be confirmed for.
 *  2. `ts-call-shapes`: the same two checks on every function of a committed TypeScript fixture.
 *  3. `py-call-shapes`: the same on a committed Python fixture, with Python's `ast` as the source.
 *  4. The 24-edit replay through the real `verify_change` and before-stop hook.
 *
 * It fails on a false absence answer, recall below `bench/accuracy/baseline.json`, or an edit case
 * that fails and is not a known failure. With `--base-ref <ref>` it also fails when this checkout's
 * baseline is lower than the one at `<ref>`, unless `ACCURACY_PR_LABELS` (comma-separated) holds
 * the owner's label `accuracy-baseline-lowered`.
 *
 *   npx tsx scripts/check-accuracy.ts [--only snapshot,ts,py,edits] [--base-ref origin/main] [--json out.json] [--write-baseline]
 *
 * The pinned commit must be in this clone (CI checks out with full history).
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { measureCallSiteRecall } from './check-call-site-recall.js';
import { checkAbsenceVerdicts } from './check-absence-verdicts.js';
import { checkPythonCallSites } from './check-python-call-sites.js';
import { buildFixtureRepo, ISOLATED_GIT_ENV, runEditReplay } from '../src/bench/accuracy/edit-replay.js';
import { PY_CALL_SHAPES, TS_CALL_SHAPES, type FixtureFiles } from '../src/bench/accuracy/fixtures.js';
import {
  BASELINE_LOWERED_LABEL, judgeRun, loweredBy, parseBaseline,
  type AccuracyBaseline, type AccuracyRun, type RecallCount,
} from '../src/bench/accuracy/baseline.js';

const REPO = resolve(import.meta.dirname, '..');
const BASELINE_PATH = 'bench/accuracy/baseline.json';
const PARTS = ['snapshot', 'ts', 'py', 'edits'] as const;
type Part = typeof PARTS[number];
/** The corpus each part measures recall on. */
const CORPUS: Partial<Record<Part, string>> = { snapshot: 'openlore-snapshot', ts: 'ts-call-shapes', py: 'py-call-shapes' };

const args = process.argv.slice(2);
const flag = (name: string): string | undefined => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };

function log(line: string): void { process.stderr.write(`${line}\n`); }

async function timed<T>(label: string, run: () => Promise<T>): Promise<T> {
  const t = Date.now();
  try { return await run(); } finally { log(`  ${label}: ${((Date.now() - t) / 1000).toFixed(1)} s`); }
}

function scratch(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

/** The pinned paths of `sha` as a fresh repository with one commit, analyzed. */
async function snapshotRepo(baseline: AccuracyBaseline): Promise<string> {
  const { sha, paths } = baseline.snapshot;
  try {
    execFileSync('git', ['cat-file', '-e', `${sha}^{commit}`], { cwd: REPO, stdio: 'ignore' });
  } catch {
    throw new Error(`The pinned commit ${sha} is not in this clone. Fetch it (git fetch origin ${sha}) or check out with full history.`);
  }
  const root = scratch('olacc-snapshot-');
  const tar = execFileSync('git', ['archive', '--format=tar', sha, '--', ...paths], { cwd: REPO, maxBuffer: 1 << 30 });
  execFileSync('tar', ['-x', '-f', '-', '-C', root], { input: tar });
  const files: FixtureFiles = {};
  await buildFixtureRepo(root, files);
  return root;
}

async function fixtureRepo(prefix: string, files: FixtureFiles): Promise<string> {
  const root = scratch(prefix);
  await buildFixtureRepo(root, files);
  return root;
}

const count = (r: { found: number; total?: number; compilerCallSites?: number; astCallSites?: number }): RecallCount =>
  ({ found: r.found, total: r.total ?? r.compilerCallSites ?? r.astCallSites ?? 0 });

async function main(): Promise<void> {
  const only = (flag('--only')?.split(',') ?? [...PARTS]) as Part[];
  for (const p of only) if (!PARTS.includes(p)) throw new Error(`Unknown part "${p}". Use ${PARTS.join(', ')}.`);
  const baseline = parseBaseline(readFileSync(join(REPO, BASELINE_PATH), 'utf8'));
  const run: AccuracyRun = { recall: {}, wrongAbsence: [], failedEdits: {} };
  const report: Record<string, unknown> = {};
  const roots: string[] = [];
  const started = Date.now();

  try {
    if (only.includes('snapshot')) {
      log(`OpenLore source at ${baseline.snapshot.sha.slice(0, 12)}`);
      const root = await timed('analyze', () => snapshotRepo(baseline));
      roots.push(root);
      const { recallSample: sample, absenceSample, seed } = baseline.snapshot;
      const recall = await timed('call-site recall', () => measureCallSiteRecall(root, { sample, seed }));
      const absence = await timed('absence answers', () => checkAbsenceVerdicts(root, { askableOnly: true, sample: absenceSample, seed }));
      run.recall['openlore-snapshot'] = count({ found: recall.found, total: recall.compilerCallSites });
      for (const w of absence.confirmedAlthoughUsed) run.wrongAbsence.push(`openlore-snapshot: ${w.id} (dead ${w.dead ?? '-'}, safe ${w.safe ?? '-'}): ${w.uses.join(', ')}`);
      report.snapshot = { recall: { ...recall, root: undefined }, absence: { ...absence, root: undefined } };
    }
    if (only.includes('ts')) {
      log('TypeScript call shapes');
      const root = await timed('analyze', () => fixtureRepo('olacc-ts-', TS_CALL_SHAPES));
      roots.push(root);
      const recall = await timed('call-site recall', () => measureCallSiteRecall(root, { sample: Number.MAX_SAFE_INTEGER }));
      const absence = await timed('absence answers', () => checkAbsenceVerdicts(root));
      run.recall['ts-call-shapes'] = count({ found: recall.found, total: recall.compilerCallSites });
      for (const w of absence.confirmedAlthoughUsed) run.wrongAbsence.push(`ts-call-shapes: ${w.id} (dead ${w.dead ?? '-'}, safe ${w.safe ?? '-'}): ${w.uses.join(', ')}`);
      report.ts = { recall: { ...recall, root: undefined }, absence: { ...absence, root: undefined } };
    }
    if (only.includes('py')) {
      log('Python call shapes');
      const root = await timed('analyze', () => fixtureRepo('olacc-py-', PY_CALL_SHAPES));
      roots.push(root);
      const py = await timed('call sites and absence answers', () => checkPythonCallSites(root));
      run.recall['py-call-shapes'] = count({ found: py.found, total: py.astCallSites });
      for (const w of py.confirmedAlthoughUsed) run.wrongAbsence.push(`py-call-shapes: ${w.id} (dead ${w.dead ?? '-'}, safe ${w.safe ?? '-'}): ${w.uses.join(', ')}`);
      report.py = { ...py, root: undefined };
    }
    if (only.includes('edits')) {
      log('Edit replay');
      const root = scratch('olacc-edits-');
      roots.push(root);
      const results = await timed('24 edits', () => runEditReplay(root));
      for (const r of results) if (!r.pass) run.failedEdits[r.id] = r.why ?? 'failed';
      report.edits = results;
    }
  } finally {
    // A temp tree a child process may still hold open: a failed cleanup must not fail the run.
    if (!args.includes('--keep')) for (const r of roots) try { rmSync(r, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* left for the OS */ }
  }

  // A partial run is judged only on what it measured.
  const measured: AccuracyBaseline = {
    ...baseline,
    recall: Object.fromEntries(Object.entries(baseline.recall).filter(([k]) => only.some(p => CORPUS[p] === k))),
    knownFailingEdits: only.includes('edits') ? baseline.knownFailingEdits : {},
  };
  const verdict = judgeRun(run, measured);

  let lowered: string[] = [];
  const baseRef = flag('--base-ref');
  if (baseRef) {
    let prev: AccuracyBaseline | undefined;
    try {
      prev = parseBaseline(execFileSync('git', ['show', `${baseRef}:${BASELINE_PATH}`], { cwd: REPO, encoding: 'utf8', env: ISOLATED_GIT_ENV, stdio: ['ignore', 'pipe', 'ignore'] }));
    } catch { log(`No baseline at ${baseRef}: nothing to compare.`); }
    if (prev) {
      lowered = loweredBy(prev, baseline);
      const labels = (process.env.ACCURACY_PR_LABELS ?? '').split(',').map(s => s.trim());
      if (lowered.length && !labels.includes(BASELINE_LOWERED_LABEL)) {
        for (const l of lowered) verdict.failures.push(`the baseline is lowered without the owner's "${BASELINE_LOWERED_LABEL}" label: ${l}`);
        verdict.pass = false;
      }
    }
  }

  if (args.includes('--write-baseline')) {
    const next: AccuracyBaseline = {
      ...baseline,
      recall: { ...baseline.recall, ...run.recall },
      knownFailingEdits: only.includes('edits')
        ? Object.fromEntries(Object.entries(run.failedEdits).map(([id, why]) => [id, baseline.knownFailingEdits[id] ?? why]))
        : baseline.knownFailingEdits,
    };
    writeFileSync(join(REPO, BASELINE_PATH), `${JSON.stringify(next, null, 2)}\n`);
    log(`Wrote ${BASELINE_PATH}.`);
  }

  const out = flag('--json');
  if (out) writeFileSync(out, `${JSON.stringify({ run, verdict, lowered, report }, null, 2)}\n`);

  log('');
  for (const [corpus, c] of Object.entries(run.recall)) log(`recall ${corpus}: ${c.found}/${c.total}`);
  log(`false absence answers: ${run.wrongAbsence.length}`);
  if (only.includes('edits')) log(`edit cases failed: ${Object.keys(run.failedEdits).length} (known: ${Object.keys(baseline.knownFailingEdits).length})`);
  for (const r of verdict.raise) log(`note: ${r}`);
  for (const f of verdict.failures) log(`FAIL ${f}`);
  log(`${verdict.pass ? 'PASS' : 'FAIL'} in ${((Date.now() - started) / 1000).toFixed(0)} s`);
  process.exitCode = verdict.pass ? 0 : 1;
}

main()
  .catch(err => { console.error(err instanceof Error ? err.stack ?? err.message : err); process.exitCode = 2; })
  // Handlers can leave timers or watchers open; the verdict is final here.
  .finally(() => process.exit(process.exitCode ?? 0));
