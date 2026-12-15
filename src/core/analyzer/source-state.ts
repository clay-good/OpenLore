import { dirname } from 'node:path';
import { execFileGit as execFileAsync } from '../../utils/git-exec.js';
import { OPENLORE_DIR } from '../../constants.js';
import { outputWriteRoot } from '../../utils/path-confinement.js';


export type SourceTreeState = 'clean' | 'dirty' | 'unknown';

/**
 * Capture the git identity of the source state an analysis is about to publish.
 * Failure is represented as `unknown`, never guessed as clean.
 */
export async function captureSourceState(
  rootPath: string,
): Promise<{ commit: string | null; treeState: SourceTreeState }> {
  try {
    // Keep these ordered: a concurrent ref update must not pair a status result captured
    // before the update with a commit captured after it. Analysis brackets its work with two
    // of these snapshots and only calls the result clean when both endpoints agree.
    const { stdout: commitOut } = await execFileAsync('git', ['rev-parse', '--verify', 'HEAD'], { cwd: rootPath });
    const { stdout: statusOut } = await execFileAsync(
      'git',
      // OpenLore's own output is not source. In a repository that does not ignore `.openlore/`,
      // counting it made every import and first analysis flip its own state to dirty mid-run.
      // `:/` keeps the whole-repository scope a bare `git status` has.
      ['status', '--porcelain=v1', '--untracked-files=all', '--', ':/', `:(exclude)${OPENLORE_DIR}`],
      { cwd: rootPath },
    );
    const { stdout: commitAfterOut } = await execFileAsync('git', ['rev-parse', '--verify', 'HEAD'], { cwd: rootPath });
    const commit = commitOut.trim();
    const commitAfter = commitAfterOut.trim();
    if (!commit || commit !== commitAfter) return { commit: commitAfter || null, treeState: 'unknown' };
    return {
      commit: commit.length > 0 ? commit : null,
      treeState: statusOut.length === 0 ? 'clean' : 'dirty',
    };
  } catch {
    return { commit: null, treeState: 'unknown' };
  }
}

/** Conservatively bind a published analysis to matching source-state endpoints. */
export function reconcileSourceStates(
  before: { commit: string | null; treeState: SourceTreeState },
  after: { commit: string | null; treeState: SourceTreeState },
): { commit: string | null; treeState: SourceTreeState } {
  if (!before.commit || !after.commit || before.commit !== after.commit) {
    return { commit: after.commit, treeState: 'unknown' };
  }
  return {
    commit: after.commit,
    treeState: before.treeState === 'clean' && after.treeState === 'clean' ? 'clean' : 'dirty',
  };
}

/**
 * Re-bind a published analysis to the CURRENT commit, when a skipped re-analysis has proven the
 * source identical to what the index holds.
 *
 * `analyze` short-circuits on an unchanged content fingerprint, but `commit` and `sourceTreeState`
 * were written only on the full path. Indexing a dirty tree and then committing those very edits
 * therefore left the OLD commit and `dirty` in `fingerprint.json` on a clean, current index, and
 * three commands read that as staleness against a commit the diff still shows two source files
 * away: `certify-public-surface` and `coverage-gaps` printed "2 source file(s) changed since.
 * Re-run analyze_codebase for a current answer", `review` printed "Blast radius reflects a stale
 * index", `status` printed "up to date" beside them — and the advised remedy did not work, because
 * `analyze` short-circuited again. An agent was left with an answer it had been told not to trust
 * and no way to get a trusted one, and each of those commands spent its disclosure budget on a gap
 * that did not exist.
 *
 * Safe exactly because the skip has already proven it: the fingerprint covers every source byte
 * AND git's tracked listing, so an identical fingerprint means the index describes this commit's
 * source as faithfully as it described the commit it was built at. Only the two git fields move.
 * `hash` is untouched (it did not change) and so is `computedAt`, which records when the analysis
 * ran — rewriting it would reset the age `status` reports and claim a build that did not happen.
 *
 * Fails silent and changes nothing when git cannot be read, the fingerprint is unreadable or is
 * not an object, or the fields already agree: a refresh is a convenience, never a reason to lose
 * a published record.
 */
export async function refreshPublishedSourceState(
  rootPath: string,
  fingerprintPath: string,
): Promise<{ refreshed: boolean; commit: string | null; treeState: SourceTreeState } | undefined> {
  try {
    const { readFile } = await import('node:fs/promises');
    const { atomicWriteFile } = await import('../decisions/atomic-store.js');
    const stored: unknown = JSON.parse(await readFile(fingerprintPath, 'utf-8'));
    if (stored === null || typeof stored !== 'object' || Array.isArray(stored)) return undefined;
    const record = stored as Record<string, unknown>;
    // Both endpoints, reconciled the same way the full path reconciles them: a commit that moves
    // mid-capture yields `unknown`, never a guessed `clean`.
    const state = reconcileSourceStates(
      await captureSourceState(rootPath),
      await captureSourceState(rootPath),
    );
    // Nothing is written on a git failure. Replacing a known commit with `null` would turn a
    // reader's answerable staleness question into an unanswerable one.
    if (state.commit === null) return undefined;
    if (record.commit === state.commit && record.sourceTreeState === state.treeState) {
      return { refreshed: false, commit: state.commit, treeState: state.treeState };
    }
    await atomicWriteFile(outputWriteRoot(dirname(fingerprintPath)), fingerprintPath, JSON.stringify({
      ...record,
      commit: state.commit,
      sourceTreeState: state.treeState,
    }, null, 2));
    return { refreshed: true, commit: state.commit, treeState: state.treeState };
  } catch {
    return undefined;
  }
}
