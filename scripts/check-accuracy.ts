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
 *  4. The edit replay (17 breaking and 11 harmless edits) through the real `verify_change` and before-stop hook.
 *
 * It fails as `judgeRun` in `src/bench/accuracy/baseline.ts` says: a false absence answer, a
 * measure below `bench/accuracy/baseline.json`, a changed digest or population, or an edit case
 * that fails and is not a known failure. With `--base-ref <ref>` (CI mode: every part, nothing
 * written) it also fails, as `ciVerdict` says, on a measure above the baseline (write it in this
 * pull request), on a baseline lower than the one at `<ref>` (judged by `<ref>`'s own rule) unless
 * `ACCURACY_PR_LABELS` (one per line) holds the owner's label `accuracy-baseline-lowered`, and when
 * the pinned snapshot is not on `<ref>`. `--write-baseline` needs every part.
 *
 *   npx tsx scripts/check-accuracy.ts [--only snapshot,ts,py,edits] [--base-ref origin/main] [--json out.json] [--write-baseline] [--keep]
 *
 * The pinned commit must be in this clone (CI checks out with full history).
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { measureCallSiteRecall } from './check-call-site-recall.js';
import { checkAbsenceVerdicts } from './check-absence-verdicts.js';
import { checkPythonCallSites } from './check-python-call-sites.js';
import { buildFixtureRepo, ISOLATED_GIT_ENV, noConfigDirectory, runEditReplay } from '../src/bench/accuracy/edit-replay.js';
import { PY_CALL_SHAPES, TS_CALL_SHAPES } from '../src/bench/accuracy/fixtures.js';
import { fixtureDigest } from '../src/bench/accuracy/digest.js';
import { EDIT_CASES } from '../src/bench/accuracy/edit-cases.js';
import {
  ciVerdict, judgeRun, loweredBy, parseBaseline,
  type AccuracyBaseline, type AccuracyRun,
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
async function snapshotRepo(root: string, baseline: AccuracyBaseline): Promise<void> {
  const { sha, paths } = baseline.snapshot;
  try {
    execFileSync('git', ['cat-file', '-e', `${sha}^{commit}`], { cwd: REPO, stdio: 'ignore', env: ISOLATED_GIT_ENV });
  } catch {
    throw new Error(`The pinned commit ${sha} is not in this clone. Fetch it (git fetch origin ${sha}) or check out with full history.`);
  }
  const tar = execFileSync('git', ['archive', '--format=tar', sha, '--', ...paths], { cwd: REPO, env: ISOLATED_GIT_ENV, maxBuffer: 1 << 30 });
  execFileSync('tar', ['-x', '-f', '-', '-C', root], { input: tar });
  await buildFixtureRepo(root, {});
}

/** A new scratch directory, listed for cleanup before anything is written to it. */
const newRoot = (roots: string[], prefix: string): string => {
  const root = scratch(prefix);
  roots.push(root);
  return root;
};

const gitOut = (gitArgs: string[]): string =>
  execFileSync('git', gitArgs, { cwd: REPO, encoding: 'utf8', env: ISOLATED_GIT_ENV, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1 << 26 });

/**
 * How this checkout's baseline lowers the one at `ref`, judged by `ref`'s own copy of the rule, so a
 * pull request cannot change the rule that judges its own baseline. A ref that cannot be read
 * fails; only a ref with no baseline yet (the first one) compares nothing.
 */
async function loweredAgainst(ref: string, next: AccuracyBaseline): Promise<string[]> {
  try { gitOut(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]); } catch {
    throw new Error(`--base-ref ${ref} is not a commit in this clone (check out with full history).`);
  }
  const has = (path: string): boolean => { try { gitOut(['cat-file', '-e', `${ref}:${path}`]); return true; } catch { return false; } };
  if (!has(BASELINE_PATH)) { log(`No baseline at ${ref} yet: nothing to compare.`); return []; }
  // The base's rule judges; a base with a baseline but no rule is never this pull request's to fill.
  const RULE_PATH = 'src/bench/accuracy/baseline.ts';
  if (!has(RULE_PATH)) throw new Error(`${ref} has ${BASELINE_PATH} but not ${RULE_PATH}.`);
  const dir = scratch('olacc-rule-');
  let rule: { parseBaseline: typeof parseBaseline; loweredBy: typeof loweredBy };
  try {
    writeFileSync(join(dir, 'baseline.ts'), gitOut(['show', `${ref}:${RULE_PATH}`]));
    rule = await import(pathToFileURL(join(dir, 'baseline.ts')).href) as typeof rule;
  } finally { rmSync(dir, { recursive: true, force: true }); }
  // The base's file must parse under the base's own rule; a failure here fails the run.
  const prev = rule.parseBaseline(gitOut(['show', `${ref}:${BASELINE_PATH}`]));
  // A new baseline shape the base's rule cannot read is a change only the owner's label passes.
  try { return rule.loweredBy(prev, next); } catch (e) {
    return [`the base branch's rule cannot read this baseline: ${e instanceof Error ? e.message : String(e)}`];
  }
}

/**
 * With one file the second-source search cannot read, no absence claim may be confirmed: a search
 * that did not finish rules nothing out (round 4 review). Returns the claims that were confirmed.
 */
async function confirmedWithAnUnreadableFile(root: string): Promise<string[]> {
  const { handleVerifyClaim } = await import('../src/core/services/mcp-handlers/claim-verification.js');
  const blocked = join(root, 'src/handlers.ts');
  const subject = 'src/unused.ts::neverCalled';
  chmodSync(blocked, 0o000);
  try {
    // As root, or on a file system without modes, the file stays readable and nothing is shown.
    try { readFileSync(blocked); throw new Error('could not make a fixture file unreadable (running as root?)'); } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EACCES' && (e as NodeJS.ErrnoException).code !== 'EPERM') throw e;
    }
    const wrong: string[] = [];
    for (const kind of ['dead', 'safe-to-change'] as const) {
      const { verdict } = await handleVerifyClaim({ directory: root, kind, subject }) as { verdict: string };
      if (verdict === 'confirmed') wrong.push(`ts-call-shapes: ${subject} (${kind} confirmed although src/handlers.ts could not be searched)`);
    }
    return wrong;
  } finally { chmodSync(blocked, 0o644); }
}

async function main(): Promise<void> {
  // A developer's own settings must not change what a run measures: no OpenLore global config or
  // OPENLORE_* override (round 3 review), and OpenLore's own git calls get the isolated git
  // environment too, not only this script's (round 4 review).
  for (const k of Object.keys(process.env)) if (k.startsWith('OPENLORE_') || k.startsWith('GIT_')) delete process.env[k];
  Object.assign(process.env, ISOLATED_GIT_ENV);
  process.env.OPENLORE_GLOBAL_CONFIG = join(noConfigDirectory(), 'config.json');
  const baseRef = flag('--base-ref');
  // CI mode judges a pull request: it measures everything and writes nothing.
  if (baseRef && (flag('--only') !== undefined || args.includes('--write-baseline'))) {
    throw new Error('--base-ref runs every part and writes no baseline: drop --only and --write-baseline.');
  }
  // One digest covers every part, so a baseline is written from a run of every part.
  if (args.includes('--write-baseline') && flag('--only') !== undefined) throw new Error('--write-baseline runs every part: drop --only.');
  const only = (flag('--only')?.split(',') ?? [...PARTS]) as Part[];
  for (const p of only) if (!PARTS.includes(p)) throw new Error(`Unknown part "${p}". Use ${PARTS.join(', ')}.`);
  const baseline = parseBaseline(readFileSync(join(REPO, BASELINE_PATH), 'utf8'));
  const run: AccuracyRun = { fixtureDigest: fixtureDigest(), recall: {}, precision: {}, trueAbsence: {}, absenceChecked: {}, population: {}, wrongAbsence: [], failedEdits: {} };
  const report: Record<string, unknown> = {};
  const roots: string[] = [];
  const started = Date.now();

  try {
    if (only.includes('snapshot')) {
      log(`OpenLore source at ${baseline.snapshot.sha.slice(0, 12)}`);
      const root = newRoot(roots, 'olacc-snapshot-');
      await timed('analyze', () => snapshotRepo(root, baseline));
      const { recallSample: sample, absenceSample, seed } = baseline.snapshot;
      const recall = await timed('call-site recall', () => measureCallSiteRecall(root, { sample, seed }));
      const absence = await timed('absence answers', () => checkAbsenceVerdicts(root, { askableOnly: true, sample: absenceSample, seed }));
      run.recall['openlore-snapshot'] = { found: recall.found, total: recall.compilerCallSites };
      run.absenceChecked['openlore-snapshot'] = absence.functions;
      run.population['openlore-snapshot functions'] = recall.population;
      run.population['openlore-snapshot askable functions'] = absence.askable?.total ?? 0;
      run.population['openlore-snapshot not located'] = recall.notLocated + absence.notLocated;
      run.precision['openlore-snapshot'] = { found: recall.confirmed, total: recall.graphCallSites };
      for (const w of absence.confirmedAlthoughUsed) run.wrongAbsence.push(`openlore-snapshot: ${w.id} (dead ${w.dead ?? '-'}, safe ${w.safe ?? '-'}): ${w.uses.join(', ')}`);
      report.snapshot = { recall: { ...recall, root: undefined }, absence: { ...absence, root: undefined } };
    }
    if (only.includes('ts')) {
      log('TypeScript call shapes');
      const root = newRoot(roots, 'olacc-ts-');
      await timed('analyze', () => buildFixtureRepo(root, TS_CALL_SHAPES));
      const recall = await timed('call-site recall', () => measureCallSiteRecall(root, { sample: Number.MAX_SAFE_INTEGER }));
      const absence = await timed('absence answers', () => checkAbsenceVerdicts(root));
      run.recall['ts-call-shapes'] = { found: recall.found, total: recall.compilerCallSites };
      run.absenceChecked['ts-call-shapes'] = absence.functions;
      run.population['ts-call-shapes functions'] = recall.population;
      run.population['ts-call-shapes not located'] = recall.notLocated + absence.notLocated;
      run.precision['ts-call-shapes'] = { found: recall.confirmed, total: recall.graphCallSites };
      if (absence.unusedCounts) run.trueAbsence['ts-call-shapes'] = { found: absence.unusedCounts.confirmed, total: absence.unusedCounts.total };
      run.wrongAbsence.push(...await timed('absence answers with an unreadable file', () => confirmedWithAnUnreadableFile(root)));
      for (const w of absence.confirmedAlthoughUsed) run.wrongAbsence.push(`ts-call-shapes: ${w.id} (dead ${w.dead ?? '-'}, safe ${w.safe ?? '-'}): ${w.uses.join(', ')}`);
      report.ts = { recall: { ...recall, root: undefined }, absence: { ...absence, root: undefined } };
    }
    if (only.includes('py')) {
      log('Python call shapes');
      const root = newRoot(roots, 'olacc-py-');
      await timed('analyze', () => buildFixtureRepo(root, PY_CALL_SHAPES));
      const py = await timed('call sites and absence answers', () => checkPythonCallSites(root));
      run.recall['py-call-shapes'] = { found: py.found, total: py.astCallSites };
      run.absenceChecked['py-call-shapes'] = py.functions;
      run.population['py-call-shapes unknown'] = py.unknown;
      run.precision['py-call-shapes'] = { found: py.confirmed, total: py.graphCallSites };
      run.trueAbsence['py-call-shapes'] = { found: py.unusedCounts.confirmed, total: py.unusedCounts.total };
      for (const w of py.confirmedAlthoughUsed) run.wrongAbsence.push(`py-call-shapes: ${w.id} (dead ${w.dead ?? '-'}, safe ${w.safe ?? '-'}): ${w.uses.join(', ')}`);
      report.py = { ...py, root: undefined };
    }
    if (only.includes('edits')) {
      log('Edit replay');
      const root = newRoot(roots, 'olacc-edits-');
      const results = await timed(`${EDIT_CASES.length} edits`, () => runEditReplay(root));
      for (const r of results) {
        if (r.pass) continue;
        run.failedEdits[r.id] = r.failure ?? 'failed';
        log(`  ${r.id}: ${r.why}`);
      }
      report.edits = results;
    }
  } finally {
    // A temp tree a child process may still hold open: a failed cleanup must not fail the run.
    if (!args.includes('--keep')) for (const r of [...roots, noConfigDirectory()]) try { rmSync(r, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* left for the OS */ }
  }

  // A partial run is judged only on what it measured.
  const measured: AccuracyBaseline = {
    ...baseline,
    recall: Object.fromEntries(Object.entries(baseline.recall).filter(([k]) => only.some(p => CORPUS[p] === k))),
    absenceChecked: Object.fromEntries(Object.entries(baseline.absenceChecked).filter(([k]) => only.some(p => CORPUS[p] === k))),
    precision: Object.fromEntries(Object.entries(baseline.precision).filter(([k]) => only.some(p => CORPUS[p] === k))),
    trueAbsence: Object.fromEntries(Object.entries(baseline.trueAbsence).filter(([k]) => only.some(p => CORPUS[p] === k))),
    population: Object.fromEntries(Object.entries(baseline.population).filter(([k]) => only.some(p => CORPUS[p] !== undefined && k.startsWith(`${CORPUS[p]} `)))),
    knownFailingEdits: only.includes('edits') ? baseline.knownFailingEdits : {},
  };

  let lowered: string[] = [];
  let verdict = judgeRun(run, measured);
  if (baseRef) {
    lowered = await loweredAgainst(baseRef, baseline);
    let snapshotOnBase = true;
    try {
      execFileSync('git', ['merge-base', '--is-ancestor', baseline.snapshot.sha, baseRef], { cwd: REPO, stdio: 'ignore', env: ISOLATED_GIT_ENV });
    } catch { snapshotOnBase = false; }
    // One label per line: a comma inside a label name cannot forge a match.
    const labels = (process.env.ACCURACY_PR_LABELS ?? '').split('\n').map(s => s.trim());
    verdict = ciVerdict(verdict, { lowered, labels, snapshotOnBase, sha: baseline.snapshot.sha });
  }

  if (args.includes('--write-baseline')) {
    const next: AccuracyBaseline = {
      ...baseline,
      fixtureDigest: run.fixtureDigest,
      recall: run.recall,
      absenceChecked: run.absenceChecked,
      population: run.population,
      precision: run.precision,
      trueAbsence: run.trueAbsence,
      // A person's reason stays; the outcome is the run's own. A new failure gets a placeholder
      // reason the owner must rewrite, and it lowers the baseline, so it needs the owner's label.
      knownFailingEdits: Object.fromEntries(Object.entries(run.failedEdits).map(([id, failure]) => [id, {
        reason: Object.hasOwn(baseline.knownFailingEdits, id) ? baseline.knownFailingEdits[id].reason : `TODO: say why (${failure}).`,
        outcome: failure,
      }])),
    };
    writeFileSync(join(REPO, BASELINE_PATH), `${JSON.stringify(next, null, 2)}\n`);
    log(`Wrote ${BASELINE_PATH}.`);
  }

  const out = flag('--json');
  if (out) writeFileSync(out, `${JSON.stringify({ run, verdict, lowered, report }, null, 2)}\n`);

  log('');
  for (const [corpus, c] of Object.entries(run.recall)) log(`recall ${corpus}: ${c.found}/${c.total}`);
  for (const [corpus, c] of Object.entries(run.precision)) log(`precision ${corpus}: ${c.found}/${c.total}`);
  for (const [corpus, c] of Object.entries(run.trueAbsence)) log(`unused functions confirmed ${corpus}: ${c.found}/${c.total}`);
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
