/**
 * The committed accuracy baseline and the rules that judge a run against it (change:
 * gate-releases-on-agent-outcomes, tasks 1.2-1.5). Pure: no file, git, or network access.
 *
 * The baseline can only go up. A run fails on any false absence answer, on recall below the
 * baseline for any corpus, and on any edit case that fails and is not a known failure. A pull
 * request that lowers the baseline (a lower recall, or a new known failure) fails unless it carries
 * the owner's label.
 */

/** The label the owner puts on a pull request that may lower the baseline. */
export const BASELINE_LOWERED_LABEL = 'accuracy-baseline-lowered';

/** A count of call sites: `found` of `total` recorded. */
export interface RecallCount { found: number; total: number }

export interface AccuracyBaseline {
  /** The OpenLore source the compiler comparison reads, pinned so its numbers move only with the analyzer. */
  snapshot: { sha: string; paths: string[]; recallSample: number; absenceSample: number; seed: number };
  /** Call-site recall per corpus. */
  recall: Record<string, RecallCount>;
  /** Edit cases that fail today, each with the reason. The list can only shrink. */
  knownFailingEdits: Record<string, string>;
}

/** What one run measured. */
export interface AccuracyRun {
  recall: Record<string, RecallCount>;
  /** False absence answers: `corpus: id (dead …, safe …): use sites`. */
  wrongAbsence: string[];
  /** Edit cases that failed, with why. */
  failedEdits: Record<string, string>;
}

/** `a` is below `b` (exact, with no rounding). An empty corpus counts as full recall. */
export function recallBelow(a: RecallCount, b: RecallCount): boolean {
  const fa = a.total === 0 ? 1 : a.found / a.total;
  const fb = b.total === 0 ? 1 : b.found / b.total;
  // Cross-multiply to compare the fractions exactly.
  if (a.total === 0 || b.total === 0) return fa < fb;
  return a.found * b.total < b.found * a.total;
}

export interface Verdict {
  pass: boolean;
  /** Why the run fails. */
  failures: string[];
  /** What should change in the baseline: a recall above it, or a known failure that now passes. */
  raise: string[];
}

/** Judge one run against the committed baseline. */
export function judgeRun(run: AccuracyRun, baseline: AccuracyBaseline): Verdict {
  const failures: string[] = [];
  const raise: string[] = [];
  for (const w of run.wrongAbsence) failures.push(`false absence answer: ${w}`);
  for (const [corpus, base] of Object.entries(baseline.recall)) {
    const got = run.recall[corpus];
    if (!got) { failures.push(`recall for ${corpus} was not measured`); continue; }
    if (recallBelow(got, base)) failures.push(`recall for ${corpus} is ${got.found}/${got.total}, below the baseline ${base.found}/${base.total}`);
    else if (recallBelow(base, got)) raise.push(`recall for ${corpus} is ${got.found}/${got.total}, above the baseline ${base.found}/${base.total}: raise the baseline`);
  }
  for (const corpus of Object.keys(run.recall)) {
    if (!baseline.recall[corpus]) failures.push(`recall for ${corpus} has no baseline`);
  }
  for (const [id, why] of Object.entries(run.failedEdits)) {
    if (!(id in baseline.knownFailingEdits)) failures.push(`edit case ${id}: ${why}`);
  }
  for (const id of Object.keys(baseline.knownFailingEdits)) {
    // A known failure that now passes leaves the list, so it cannot come back unnoticed.
    if (!(id in run.failedEdits)) failures.push(`edit case ${id} now passes: remove it from knownFailingEdits`);
  }
  return { pass: failures.length === 0, failures, raise };
}

/** How `next` lowers `prev`: each recall that dropped, and each new known failure. Empty when it does not. */
export function loweredBy(prev: AccuracyBaseline, next: AccuracyBaseline): string[] {
  const out: string[] = [];
  for (const [corpus, before] of Object.entries(prev.recall)) {
    const after = next.recall[corpus];
    if (!after) out.push(`recall for ${corpus} was removed`);
    else if (recallBelow(after, before)) out.push(`recall for ${corpus} lowered from ${before.found}/${before.total} to ${after.found}/${after.total}`);
  }
  for (const id of Object.keys(next.knownFailingEdits)) {
    if (!(id in prev.knownFailingEdits)) out.push(`known failing edit added: ${id}`);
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
  if (!v.recall || typeof v.recall !== 'object') throw new Error('baseline: recall is missing');
  for (const [k, c] of Object.entries(v.recall)) {
    if (!c || !Number.isInteger(c.found) || !Number.isInteger(c.total) || c.found < 0 || c.found > c.total) throw new Error(`baseline: recall.${k} must be { found, total } with 0 <= found <= total`);
  }
  if (!v.knownFailingEdits || typeof v.knownFailingEdits !== 'object') throw new Error('baseline: knownFailingEdits is missing');
  for (const [k, why] of Object.entries(v.knownFailingEdits)) {
    if (typeof why !== 'string' || !why.trim()) throw new Error(`baseline: knownFailingEdits.${k} needs a reason`);
  }
  return v as AccuracyBaseline;
}
