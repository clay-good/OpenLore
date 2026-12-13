/**
 * The committed accuracy baseline and the rules that judge a run against it (change:
 * gate-releases-on-agent-outcomes, tasks 1.2-1.5). Pure: no file, git, or network access.
 * Keep it free of imports: `scripts/check-accuracy.ts` loads the base branch's copy of this file
 * alone, from a temp directory, to judge whether a pull request lowers the baseline.
 *
 * The baseline can only go up. A run fails on any false absence answer, on recall, precision or
 * true-absence answers below the baseline, and on any edit case that fails and is not a known
 * failure; and on any population (`AccuracyBaseline.population`) that differs. A pull request that
 * lowers the baseline (a lower count, a new known failure, changed fixtures or checker code, a
 * changed population, a moved pin) fails unless it carries the owner's label.
 */

/** The label the owner puts on a pull request that may lower the baseline. */
export const BASELINE_LOWERED_LABEL = 'accuracy-baseline-lowered';

/** A count of call sites: `found` of `total` recorded. */
export interface RecallCount { found: number; total: number }

export interface AccuracyBaseline {
  /** The OpenLore source the compiler comparison reads, pinned so its numbers move only with the analyzer. */
  snapshot: { sha: string; paths: string[]; recallSample: number; absenceSample: number; seed: number };
  /**
   * A digest of the committed fixtures and the edit-case table: a change to them changes what is
   * measured, so it is a baseline change like any other.
   */
  fixtureDigest: string;
  /** Call-site recall per corpus. Its `total` is the ground truth's size, and must match a run's. */
  recall: Record<string, RecallCount>;
  /**
   * Call-site precision per corpus: graph call sites the independent source confirms, of all the
   * graph's call sites into the checked functions. A lower bound (the sources resolve no dynamic
   * dispatch), but fixed for a pinned input, so false edges cannot grow unnoticed.
   */
  precision: Record<string, RecallCount>;
  /**
   * Per fixture corpus: functions the independent source finds unused that `verify_claim` still
   * confirms dead or safe to change, of all such functions. The other side of "exact or silent":
   * an answer that never confirms anything must not pass either.
   */
  trueAbsence: Record<string, RecallCount>;
  /** Functions whose absence answers were checked, per corpus. Must match a run's. */
  absenceChecked: Record<string, number>;
  /**
   * The sizes the samples are drawn from and what the oracles could not judge, per named count
   * (`openlore-snapshot functions`, `py-call-shapes unknown`, …). They come from the graph under
   * test, so a run must match them, and any change needs the owner's label (round 2 review).
   */
  population: Record<string, number>;
  /**
   * Edit cases that fail today: a human reason, and the failure as the run states it. The list can
   * only shrink, and a known case that fails in another way fails the gate (round 1 review).
   */
  knownFailingEdits: Record<string, KnownFailure>;
}

/** One edit case that fails today. */
export interface KnownFailure {
  /** Why it fails, written by a person. */
  reason: string;
  /** The run's own statement of the failure; a run whose statement differs fails the gate. */
  outcome: string;
}

/** What one run measured. */
export interface AccuracyRun {
  fixtureDigest: string;
  recall: Record<string, RecallCount>;
  precision: Record<string, RecallCount>;
  trueAbsence: Record<string, RecallCount>;
  absenceChecked: Record<string, number>;
  population: Record<string, number>;
  /** False absence answers: `corpus: id (dead …, safe …): use sites`. */
  wrongAbsence: string[];
  /** Edit cases that failed, each with its failure class (`EditFailure`). */
  failedEdits: Record<string, string>;
}

/** `a` is below `b`, exactly: the fractions are cross-multiplied (both totals are at least 1). */
export function recallBelow(a: RecallCount, b: RecallCount): boolean {
  return a.found * b.total < b.found * a.total;
}

export interface Verdict {
  pass: boolean;
  /** Why the run fails. */
  failures: string[];
  /** Measures above the baseline: notes in a local run, failures in CI mode (`ciVerdict`). */
  raise: string[];
}

/** Judge one run against the committed baseline. */
export function judgeRun(run: AccuracyRun, baseline: AccuracyBaseline): Verdict {
  const failures: string[] = [];
  const raise: string[] = [];
  const stale = 'rerun with --write-baseline (a smaller measure needs the owner\'s label)';
  for (const w of run.wrongAbsence) failures.push(`false absence answer: ${w}`);
  if (run.fixtureDigest !== baseline.fixtureDigest) failures.push(`the fixtures, edit cases or checker code changed (digest ${run.fixtureDigest.slice(0, 12)}, baseline ${baseline.fixtureDigest.slice(0, 12)}): ${stale}`);
  // `sameTotal`: the total is the ground truth's size, so a different one is a different measure.
  const ratchet = (metric: string, unit: string, got: Record<string, RecallCount>, want: Record<string, RecallCount>, sameTotal: boolean) => {
    for (const [corpus, base] of Object.entries(want)) {
      const g = Object.hasOwn(got, corpus) ? got[corpus] : undefined;
      if (!g) { failures.push(`${metric} for ${corpus} was not measured`); continue; }
      // A run that measures nothing proves nothing.
      if (g.total === 0) failures.push(`${metric} for ${corpus} measured no ${unit}`);
      else if (sameTotal && g.total !== base.total) failures.push(`${metric} for ${corpus} measured ${g.total} ${unit}s, the baseline ${base.total}: ${stale}`);
      else if (recallBelow(g, base)) failures.push(`${metric} for ${corpus} is ${g.found}/${g.total}, below the baseline ${base.found}/${base.total}`);
      else if (recallBelow(base, g)) raise.push(`${metric} for ${corpus} is ${g.found}/${g.total}, above the baseline ${base.found}/${base.total}: raise the baseline`);
    }
    for (const corpus of Object.keys(got)) if (!Object.hasOwn(want, corpus)) failures.push(`${metric} for ${corpus} has no baseline`);
  };
  ratchet('recall', 'call site', run.recall, baseline.recall, true);
  ratchet('precision', 'graph call site', run.precision, baseline.precision, false);
  ratchet('true absence answers', 'unused function', run.trueAbsence, baseline.trueAbsence, true);
  for (const [corpus, base] of Object.entries(baseline.absenceChecked)) {
    const got = Object.hasOwn(run.absenceChecked, corpus) ? run.absenceChecked[corpus] : undefined;
    if (got === undefined) failures.push(`absence answers for ${corpus} were not checked`);
    else if (got === 0) failures.push(`absence answers for ${corpus} checked no function`);
    else if (got !== base) failures.push(`absence answers for ${corpus} checked ${got} functions, the baseline ${base}: ${stale}`);
  }
  for (const corpus of Object.keys(run.absenceChecked)) {
    if (!Object.hasOwn(baseline.absenceChecked, corpus)) failures.push(`absence answers for ${corpus} have no baseline`);
  }
  for (const [name, base] of Object.entries(baseline.population)) {
    const got = Object.hasOwn(run.population, name) ? run.population[name] : undefined;
    if (got === undefined) failures.push(`${name} was not measured`);
    else if (got !== base) failures.push(`${name} is ${got}, the baseline ${base}: ${stale}`);
  }
  for (const name of Object.keys(run.population)) {
    if (!Object.hasOwn(baseline.population, name)) failures.push(`${name} has no baseline`);
  }
  for (const [id, why] of Object.entries(run.failedEdits)) {
    const known = Object.hasOwn(baseline.knownFailingEdits, id) ? baseline.knownFailingEdits[id] : undefined;
    if (!known) failures.push(`edit case ${id}: ${why}`);
    else if (known.outcome !== why) failures.push(`edit case ${id} fails in another way: was "${known.outcome}", now "${why}"`);
  }
  for (const id of Object.keys(baseline.knownFailingEdits)) {
    // A known failure that now passes leaves the list, so it cannot come back unnoticed.
    if (!Object.hasOwn(run.failedEdits, id)) failures.push(`edit case ${id} now passes: remove it from knownFailingEdits`);
  }
  return { pass: failures.length === 0, failures, raise };
}

/**
 * How `next` lowers `prev`: a lower or removed measure, a smaller ground truth, a new or changed
 * known failure, changed fixtures or checker code, a changed population, a moved pin or sample.
 * Empty when it does not.
 */
export function loweredBy(prev: AccuracyBaseline, next: AccuracyBaseline): string[] {
  const out: string[] = [];
  const lowered = (metric: string, unit: string, a: Record<string, RecallCount> | undefined, b: Record<string, RecallCount> | undefined, sameTotal: boolean) => {
    for (const [corpus, before] of Object.entries(a ?? {})) {
      const after = b?.[corpus];
      if (!after) out.push(`${metric} for ${corpus} was removed`);
      else if (recallBelow(after, before)) out.push(`${metric} for ${corpus} lowered from ${before.found}/${before.total} to ${after.found}/${after.total}`);
      else if (sameTotal && after.total < before.total) out.push(`${metric} for ${corpus} measures fewer ${unit}s: ${before.total} to ${after.total}`);
    }
  };
  lowered('recall', 'call site', prev.recall, next.recall, true);
  lowered('precision', 'graph call site', prev.precision, next.precision, false);
  lowered('true absence answers', 'unused function', prev.trueAbsence, next.trueAbsence, true);
  for (const [corpus, before] of Object.entries(prev.absenceChecked ?? {})) {
    const after = next.absenceChecked?.[corpus];
    if (after === undefined) out.push(`absence answers for ${corpus} were removed`);
    else if (after < before) out.push(`absence answers for ${corpus} check fewer functions: ${before} to ${after}`);
  }
  if (prev.fixtureDigest !== next.fixtureDigest) out.push('the fixtures, edit cases or checker code changed');
  for (const name of new Set([...Object.keys(prev.population ?? {}), ...Object.keys(next.population ?? {})])) {
    const a = prev.population?.[name], b = next.population?.[name];
    if (a !== b) out.push(`${name} changed from ${a ?? 'none'} to ${b ?? 'none'}`);
  }
  if (JSON.stringify(prev.snapshot.paths) !== JSON.stringify(next.snapshot.paths)) out.push(`the snapshot paths changed from [${prev.snapshot.paths.join(', ')}] to [${next.snapshot.paths.join(', ')}]`);
  for (const [id, known] of Object.entries(next.knownFailingEdits)) {
    const before = Object.hasOwn(prev.knownFailingEdits, id) ? prev.knownFailingEdits[id] : undefined;
    if (!before) out.push(`known failing edit added: ${id}`);
    else if (before.outcome !== known.outcome) out.push(`known failing edit ${id} now fails in another way`);
  }
  if (prev.snapshot.sha !== next.snapshot.sha) out.push(`the pinned snapshot moved from ${prev.snapshot.sha.slice(0, 12)} to ${next.snapshot.sha.slice(0, 12)}`);
  for (const k of ['recallSample', 'absenceSample', 'seed'] as const) {
    if (prev.snapshot[k] !== next.snapshot[k]) out.push(`the snapshot ${k} changed from ${prev.snapshot[k]} to ${next.snapshot[k]}`);
  }
  return out;
}

/** Parse a baseline file, or throw a message naming the first field that is wrong. */
export function parseBaseline(text: string): AccuracyBaseline {
  const v = JSON.parse(text) as Partial<AccuracyBaseline>;
  const s = v.snapshot;
  if (!s || typeof s.sha !== 'string' || !/^[0-9a-f]{40}$/.test(s.sha)) throw new Error('baseline: snapshot.sha must be a full commit id');
  if (!Array.isArray(s.paths) || !s.paths.length || !s.paths.every(p => typeof p === 'string' && p && !p.startsWith('-') && !p.includes('..'))) throw new Error('baseline: snapshot.paths must be plain repository paths');
  for (const k of ['recallSample', 'absenceSample', 'seed'] as const) {
    if (!Number.isInteger(s[k]) || (s[k] as number) < 0) throw new Error(`baseline: snapshot.${k} must be a whole number`);
  }
  if (typeof v.fixtureDigest !== 'string' || !/^[0-9a-f]{64}$/.test(v.fixtureDigest)) throw new Error('baseline: fixtureDigest must be a sha256 hex digest');
  if (!v.absenceChecked || typeof v.absenceChecked !== 'object') throw new Error('baseline: absenceChecked is missing');
  for (const [k, n] of Object.entries(v.absenceChecked)) {
    if (!Number.isInteger(n) || n < 1) throw new Error(`baseline: absenceChecked.${k} must be a positive whole number`);
  }
  if (!v.population || typeof v.population !== 'object') throw new Error('baseline: population is missing');
  for (const [k, n] of Object.entries(v.population)) {
    if (!Number.isInteger(n) || n < 0) throw new Error(`baseline: population.${k} must be a whole number`);
  }
  for (const metric of ['recall', 'precision', 'trueAbsence'] as const) {
    const m = v[metric];
    if (!m || typeof m !== 'object') throw new Error(`baseline: ${metric} is missing`);
    for (const [k, c] of Object.entries(m)) {
      if (!c || !Number.isInteger(c.found) || !Number.isInteger(c.total) || c.found < 0 || c.found > c.total || c.total < 1) throw new Error(`baseline: ${metric}.${k} must be { found, total } with 0 <= found <= total and total >= 1`);
    }
  }
  if (!v.knownFailingEdits || typeof v.knownFailingEdits !== 'object') throw new Error('baseline: knownFailingEdits is missing');
  for (const [k, f] of Object.entries(v.knownFailingEdits as Record<string, Partial<KnownFailure>>)) {
    if (!f || typeof f.reason !== 'string' || !f.reason.trim()) throw new Error(`baseline: knownFailingEdits.${k} needs a reason`);
    if (typeof f.outcome !== 'string' || !f.outcome.trim()) throw new Error(`baseline: knownFailingEdits.${k} needs the run's outcome`);
  }
  return v as AccuracyBaseline;
}

/** What CI mode adds to a run's verdict. */
export interface CiContext {
  /** How this baseline lowers the base branch's (`loweredBy`, by the base's own rule). */
  lowered: readonly string[];
  /** The pull request's labels. */
  labels: readonly string[];
  /** The pinned snapshot is on the base branch, so it survives a squash merge. */
  snapshotOnBase: boolean;
  /** The pinned snapshot, for the message. */
  sha: string;
}

/**
 * The verdict in CI mode: a higher measure must be written by the pull request that reaches it, so
 * a later one cannot fall back unnoticed (round 2 review); a lowered baseline needs the owner's
 * label; the pinned snapshot must be on the base branch.
 */
export function ciVerdict(v: Verdict, ctx: CiContext): Verdict {
  const failures = [...v.failures];
  for (const r of v.raise) failures.push(`${r} with --write-baseline in this pull request`);
  if (!ctx.labels.includes(BASELINE_LOWERED_LABEL)) {
    for (const l of ctx.lowered) failures.push(`the baseline is lowered without the owner's "${BASELINE_LOWERED_LABEL}" label: ${l}`);
  }
  if (!ctx.snapshotOnBase) failures.push(`the pinned snapshot ${ctx.sha.slice(0, 12)} is not on the base branch`);
  return { pass: failures.length === 0, failures, raise: v.raise };
}
