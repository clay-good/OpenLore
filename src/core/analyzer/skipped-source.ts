/**
 * The source files git tracks that the index does not hold, and the sentence a not-found answer
 * says about them (change: index-committed-build-sources).
 *
 * The walk already knew this. It counted its skips by reason and kept no paths, so when a tool was
 * asked about a symbol declared only in such a file the answer was "No function matching
 * \"httpGet\" found in call graph" — which an agent reads as "there is no such function", and acts
 * on. The file existed, git tracked it, and OpenLore had decided not to open it.
 *
 * So the walk keeps the paths, this module persists them beside the call graph, and every answer
 * that can report a symbol as not found reads them back and names the file, the reason, and the
 * action that reaches it. Nothing here is a guess: a path is listed only because the walk
 * skipped it, and a file is only named for a symbol when its text holds that name as a whole
 * identifier.
 *
 * Freshness: unlike `parse-health.json`, this artifact is NOT maintained by the watcher's
 * incremental lane — what a walk pruned is a property of the whole walk, not of one changed file.
 * It therefore reflects the last full `analyze`. That cannot make the note false: it is appended
 * only to an answer that already failed to find the symbol in the index, so "the index does not
 * hold it" is the caller's own finding, not this module's claim. A stale record can at worst name
 * a file that no longer explains anything, and a path that has since gone is dropped when the
 * lookup cannot read it.
 */
import { join } from 'node:path';
import {
  ARTIFACT_SKIPPED_SOURCE,
  OPENLORE_ANALYSIS_SUBDIR,
  OPENLORE_DIR,
} from '../../constants.js';
import { readArtifactBytesBounded } from '../../utils/bounded-artifact-read.js';
import { readFileConfined } from '../../utils/path-confinement.js';
import { isGeneratorWrittenPath } from '../../utils/skip-directories.js';
import { sanitizeForTerminal } from '../../utils/misc.js';
import { EXTENSION_TO_LANGUAGE } from './language-detection.js';
import type { SkipReason } from './file-walker.js';

/** The artifact's shape. Stamped, so a stale shape is read as "not recorded", never as current. */
export const SKIPPED_SOURCE_SCHEMA_VERSION = 1;

/** One tracked source file the walk did not index. */
export interface SkippedSourceFile {
  /** Repository-relative, POSIX-separated. */
  path: string;
  /** One of the walk's closed reason vocabulary; see {@link SkipReason}. */
  reason: SkipReason;
}

/**
 * The reasons this module can explain, which is the set the walk writes. Validated on READ, not
 * only on write: the artifact lives in the repository, so its `reason` is repository-controlled
 * text that ends up in an agent-facing sentence. An allow-list means a record can only ever say
 * one of the things below, whoever wrote the file.
 */
const EXPLAINED_REASONS: ReadonlySet<string> = new Set<SkipReason>([
  'pattern', 'protected-pattern', 'openlore-ignore', 'gitignore', 'file-policy', 'binary',
  // `generated` is written by the DIRECTORY lane: a folder called `assets.map`, `vendor.zip` or
  // `bundle.min.js` matches a built-in generated-file rule and is pruned under that reason, and
  // the tracked source inside it is recorded with it. Refusing it here made OpenLore refuse its
  // own freshly-written record and tell every answer to re-run `analyze`, which rewrote the
  // identical bytes.
  'generated',
  // Written by BOTH ambiguous-folder lanes: the file branch for a file the generator signed, the
  // directory branch for a subtree whose only tracked source is signed that way.
  'generator-signal',
  // Both written for a path git tracks that is not a readable regular file now. Their own codes,
  // because "reached through a symbolic link the walk does not follow" is false of each: the walk
  // followed the first one, and the second has no file at the end of it to read.
  'not-a-regular-file',
  // The SUBTREE of such a path. Not the same sentence: the file at this path is not itself the
  // pipe — its parent is — so naming it "not a regular file on disk now" would be false of it,
  // and the remedy is to restore the directory above it.
  'ancestor-not-a-directory',
  // Only reachable on a case-insensitive filesystem, and its own code because no include lifts it.
  'case-differs-on-disk',
  // git's index holds two spellings of one name and the checkout can hold only one file. Its own
  // code: no rule of the walk's kept this content out, and the remedy is a rename in git.
  'case-collides-in-index',
  // A real record again: a file the walk could not reach under the path it indexed this directory
  // by. Explained, because the generic `symlink:` sentence is false of it.
  'symlink:already-visited',
]);
/**
 * `directory:<name>`, `symlink:<why>` and `error:<why>`, with the tail held to one path segment.
 *
 * The tail is bounded to a FILENAME's length and must hold no separator and no control
 * character. It is not held to an ASCII charset, and `..` inside it is allowed: a real directory
 * is called `.idea (old)`, `café` or `.gen..old`, and `/` and `\` are already excluded, so the
 * tail cannot be a path and cannot climb whatever is in it.
 *
 * Both bounds exist to admit everything the WALK can write and nothing else. They were tighter
 * (64 characters, no `..`) and the walk could write past them — a dot-directory name is an
 * arbitrary string — so OpenLore refused its own freshly-written record and told every answer
 * the record was unreadable and to re-run `analyze`, which rewrote the identical bytes. A reader
 * stricter than its writer is a permanent false disclosure, not a safeguard.
 *
 * `untracked` is deliberately absent: `recordSkippedTrackedSource` requires a path git tracks AND
 * one the walk would index, which is exactly what that reason denies, so the walk cannot write it.
 * Accepting it would let a repository-authored artifact say "untracked output" about a file the
 * lookup only names because it is tracked. (`generated` is not in that bind — the directory lane
 * writes it — so it is accepted in {@link EXPLAINED_REASONS}, not here.)
 */
// The control characters are what it must reject: this tail is interpolated into an agent-facing
// sentence, and a NUL or an ESC in it is the injection the screen exists to stop.
// eslint-disable-next-line no-control-regex
const PREFIXED_REASON = /^(?:directory|symlink|error):[^/\\\u0000-\u001f\u007f]{1,255}$/;

export interface SkippedSourceReport {
  version: number;
  files: SkippedSourceFile[];
  /** How many more the walk dropped at its cap. Absent means none. */
  omitted?: number;
  /**
   * Records a GENERATOR wrote that the walk could not keep, counted apart: a thousand committed
   * bundles are not a thousand of this repository's source files, and one counter said they were.
   */
  omittedGeneratorWritten?: number;
  /**
   * Present when git's file list was not whole. `unavailable`: the walk could not read it at all,
   * so it could not tell committed source under `build/`, `android/` and the other ambiguous
   * folder names from build output. `partial`: it read a list that is missing names — an old git
   * that rejected `--recurse-submodules`, so no submodule's contents are in it, or a filename that
   * did not survive the UTF-8 decode. Either way the list is not evidence that a folder is empty,
   * and an answer must say so rather than imply the index is whole.
   */
  trackedListingUnavailable?: TrackedListingState;
  /**
   * The build-named folders git opened, each with the files admitted from it. NOT a gap: it says
   * what the corpus HOLDS. It rides in this artifact because this is the walk's own record and is
   * already read on every not-found path; `repo-structure.json` does not carry the walk summary at
   * all, so a reader that looked for it there found nothing in the field, however green its test
   * was against a hand-written file.
   */
  admittedDirectories?: AdmittedDirectory[];
  /**
   * How many more folders were opened past the cap. Absent means none. The files lane has always
   * carried this; without it the reader showed 64 of a monorepo's 100 opened folders and nothing
   * said the rest existed — a count stated as whole that is not.
   */
  admittedDirectoriesOmitted?: number;
  /**
   * The walk stopped at its `maxFiles` cap, so the index is a PREFIX of the repository. Carried
   * here because this artifact is the one every not-found answer already reads: the cap was
   * disclosed only as live CLI output, so a later answer could neither name the files past it nor
   * say the corpus is partial — the index simply looked complete and small. Absent means the walk
   * finished within the cap.
   */
  corpusTruncated?: { limit: number; assessed?: false };
  /**
   * Paths git tracks that collide by case with a file the index holds and were not examined. Its
   * own number, and its own sentence: whether anything is missing under them was never
   * established, so counting them as skipped source files asserted a skip that did not happen.
   */
  collisionsNotExamined?: number;
  /**
   * Tracked source under a committed dependency tree, cache or virtualenv. Counted, never named:
   * the path is another project's code, so naming it is a false lead and the remedy every other
   * record offers — index it — is wrong for it. Dropped entirely, a repository that commits one
   * wrote no artifact at all and every answer in it read as a whole index.
   */
  dependencyTreeNotNamed?: number;
}

/** One build-named folder git opened, and how many files the walk admitted from it. */
export interface AdmittedDirectory {
  path: string;
  files: number;
}

/** The two codes the walk may write, and the only two an answer will explain. */
export type TrackedListingState = 'unavailable' | 'partial';

/** The walk summary fields this module reads. */
interface WalkSkipSummary {
  skippedTrackedSource?: {
    files: SkippedSourceFile[];
    omitted?: number;
    omittedGeneratorWritten?: number;
    collisionsNotExamined?: number;
    dependencyTreeNotNamed?: number;
  };
  trackedListingUnavailable?: string;
  trackedSourceAdmitted?: { directories: AdmittedDirectory[] };
  truncated?: { limit: number; atPath: string; assessed?: false };
}

/**
 * The report for one walk, or undefined when there is nothing at all to disclose: no tracked
 * source skipped, no dropped count, no case collision or dependency tree counted, no build-named
 * folder opened, no `maxFiles` cap hit, and git's list readable. Undefined deletes the artifact,
 * so a repository that stops hiding a folder stops telling agents it is hidden.
 */
export function buildSkippedSourceReport(summary: WalkSkipSummary): SkippedSourceReport | undefined {
  const files = summary.skippedTrackedSource?.files ?? [];
  const omitted = summary.skippedTrackedSource?.omitted ?? 0;
  const omittedGenerated = summary.skippedTrackedSource?.omittedGeneratorWritten ?? 0;
  // Validated on the WRITE side too, not only on the read side: this field is interpolated into
  // nothing, but a caller that passed git's stderr here would put repository-authored text into
  // an artifact that agent-facing answers read, and the reader would then drop it silently —
  // turning a disclosed gap into no disclosure at all.
  const state: TrackedListingState | undefined =
    summary.trackedListingUnavailable === 'unavailable' ? 'unavailable'
      : summary.trackedListingUnavailable === 'partial' ? 'partial'
        : undefined;
  const collisions = summary.skippedTrackedSource?.collisionsNotExamined ?? 0;
  const dependencyTrees = summary.skippedTrackedSource?.dependencyTreeNotNamed ?? 0;
  const usable = (summary.trackedSourceAdmitted?.directories ?? []).filter(isAdmittedDirectory);
  const admitted = usable.slice(0, ADMITTED_DIRECTORY_MAX_RECORDS);
  const admittedOmitted = usable.length - admitted.length;
  // The cap is a gap of its own, so it alone is reason enough to write the artifact: a walk that
  // stopped early and skipped no tracked file would otherwise leave nothing on disk saying so.
  const limit = summary.truncated?.limit;
  const truncated = typeof limit === 'number' && Number.isInteger(limit) && limit > 0
    ? { limit, ...(summary.truncated?.assessed === false ? { assessed: false as const } : {}) }
    : undefined;
  if (files.length === 0 && state === undefined && admitted.length === 0 && truncated === undefined
    && omitted === 0 && omittedGenerated === 0 && collisions === 0 && dependencyTrees === 0) {
    return undefined;
  }
  return {
    version: SKIPPED_SOURCE_SCHEMA_VERSION,
    files,
    ...(omitted > 0 ? { omitted } : {}),
    ...(omittedGenerated > 0 ? { omittedGeneratorWritten: omittedGenerated } : {}),
    ...(state !== undefined ? { trackedListingUnavailable: state } : {}),
    ...(admitted.length > 0 ? { admittedDirectories: admitted } : {}),
    ...(admittedOmitted > 0 ? { admittedDirectoriesOmitted: admittedOmitted } : {}),
    ...(truncated !== undefined ? { corpusTruncated: truncated } : {}),
    ...(collisions > 0 ? { collisionsNotExamined: collisions } : {}),
    ...(dependencyTrees > 0 ? { dependencyTreeNotNamed: dependencyTrees } : {}),
  };
}

/**
 * The byte ceiling on the artifact. Matched to the walk's own cap (10,000 records) with room for
 * long paths, so OpenLore cannot write a file it then refuses to read — a refusal that would
 * silently restore the very answer this change exists to fix.
 */
const SKIPPED_SOURCE_MAX_BYTES = 8 * 1024 * 1024;
/** Records kept from one artifact, the walk's own cap: the reader does not accept more than the writer emits. */
const SKIPPED_SOURCE_MAX_RECORDS = 10_000;
/**
 * Opened folders kept — the SAME cap on both sides, as the files lane has. A repository has a
 * handful; a monorepo of 100 packages each committing a `bin/` has more than this, and a hostile
 * artifact may claim thousands.
 */
const ADMITTED_DIRECTORY_MAX_RECORDS = 64;
const REPORT_TTL_MS = 5_000;
/** Directories remembered. Bounded: this map lives for the life of a `serve` daemon. */
const REPORT_MEMO_MAX = 64;
const reportMemo = new Map<string, { at: number; value: SkippedSourceLoad }>();

/**
 * One read of the artifact, with the distinction a bare `null` cannot carry — the same shape as
 * `parse-health-boundary.ts`, for the same reason.
 *
 * An ABSENT artifact means the walk skipped no tracked source: "nothing was hidden" is then a
 * claim OpenLore can make. An artifact that is PRESENT and unreadable — refused (symlink, FIFO,
 * oversized), truncated or malformed — means the record of what was hidden is itself unreadable,
 * so that claim is one no one can make. Collapsing the two lets a hostile or corrupt file silence
 * the disclosure it exists to carry.
 */
export interface SkippedSourceLoad {
  report: SkippedSourceReport | null;
  /** The artifact exists and could not be read or parsed. */
  artifactUnreadable: boolean;
  /**
   * How many records the reader REFUSED — a reason it cannot explain, a path that climbs or is
   * too long, a malformed entry. Counted rather than ignored: a refused record is a tracked
   * source file the walk hid and the answer is now unable to name, and dropping it silently
   * restored the bare "no such function" with nothing said. A 70-character directory name is
   * enough to trip the reason's length bound, which is not exotic.
   */
  refusedRecords: number;
}

/**
 * Read the artifact, saying whether a present one was unreadable.
 *
 * Fail-soft in every branch, like every other `.openlore` disclosure reader: a missing,
 * truncated, hand-edited or hostile file never throws, because this annotates a conclusion and
 * must never be able to take one down. The read is bounded and refuses to follow a symlink or
 * block on a FIFO.
 */
export async function loadSkippedSource(
  absDir: string,
  now: number = Date.now(),
): Promise<SkippedSourceLoad> {
  const hit = reportMemo.get(absDir);
  if (hit && now - hit.at < REPORT_TTL_MS) return hit.value;
  const value = await readSkippedSourceReport(absDir);
  if (reportMemo.size >= REPORT_MEMO_MAX && !reportMemo.has(absDir)) {
    const oldest = reportMemo.keys().next();
    if (!oldest.done) reportMemo.delete(oldest.value);
  }
  reportMemo.set(absDir, { at: now, value });
  return value;
}

/** The report, or null when there is none or it could not be read. */
export async function loadSkippedSourceReport(
  absDir: string,
  now: number = Date.now(),
): Promise<SkippedSourceReport | null> {
  return (await loadSkippedSource(absDir, now)).report;
}

async function readSkippedSourceReport(absDir: string): Promise<SkippedSourceLoad> {
  const path = join(absDir, OPENLORE_DIR, OPENLORE_ANALYSIS_SUBDIR, ARTIFACT_SKIPPED_SOURCE);
  let raw: Awaited<ReturnType<typeof readArtifactBytesBounded>>;
  try {
    raw = await readArtifactBytesBounded(path, SKIPPED_SOURCE_MAX_BYTES);
  } catch {
    return { report: null, artifactUnreadable: true, refusedRecords: 0 };
  }
  if (raw.state === 'absent') return { report: null, artifactUnreadable: false, refusedRecords: 0 };
  if (raw.state !== 'ok') return { report: null, artifactUnreadable: true, refusedRecords: 0 };
  try {
    const parsed = JSON.parse(raw.bytes.toString('utf8')) as Partial<SkippedSourceReport>;
    if (!parsed || typeof parsed !== 'object') return { report: null, artifactUnreadable: true, refusedRecords: 0 };
    // The version is stamped on write, so it is CHECKED on read: otherwise the stamp exists in
    // name only and an older shape is served as current.
    if (parsed.version !== SKIPPED_SOURCE_SCHEMA_VERSION) {
      return { report: null, artifactUnreadable: true, refusedRecords: 0 };
    }
    const listed = Array.isArray(parsed.files) ? parsed.files : [];
    const kept = listed.filter(isSkippedFile);
    const files = kept.slice(0, SKIPPED_SOURCE_MAX_RECORDS);
    // Refused, plus any past the reader's own record cap: both are records this answer holds no
    // information about, and the note says how many there are.
    const refusedRecords = (listed.length - kept.length) + (kept.length - files.length);
    const omitted = typeof parsed.omitted === 'number' && Number.isInteger(parsed.omitted) && parsed.omitted > 0
      ? parsed.omitted
      : undefined;
    const omittedGenerated = typeof parsed.omittedGeneratorWritten === 'number'
      && Number.isInteger(parsed.omittedGeneratorWritten) && parsed.omittedGeneratorWritten > 0
      ? parsed.omittedGeneratorWritten
      : undefined;
    // A code, never a sentence: the only values this field may hold are the ones the walk writes.
    const unavailable: TrackedListingState | undefined =
      parsed.trackedListingUnavailable === 'unavailable' ? 'unavailable'
        : parsed.trackedListingUnavailable === 'partial' ? 'partial'
          : undefined;
    const listedAdmitted = Array.isArray(parsed.admittedDirectories) ? parsed.admittedDirectories : [];
    const admitted = listedAdmitted.filter(isAdmittedDirectory).slice(0, ADMITTED_DIRECTORY_MAX_RECORDS);
    // Dropped by the filter, plus any past the cap, plus what the writer already dropped: all of
    // them are folders this answer holds no information about, and the sentence says how many.
    // Deliberately INCLUDING the entries the shape filter rejected, which a later review
    // questioned: a rejected entry is unparseable input rather than evidence a folder exists, so
    // it does let a hand-edited artifact move the number. Kept anyway, because the walk's own
    // writer never emits one — in the field only the cap fires — and a corrupted record of a real
    // folder is a gap worth counting. No path from a rejected entry ever reaches the sentence.
    const admittedOmitted = (listedAdmitted.length - admitted.length)
      + (typeof parsed.admittedDirectoriesOmitted === 'number'
        && Number.isInteger(parsed.admittedDirectoriesOmitted)
        && parsed.admittedDirectoriesOmitted > 0
        ? parsed.admittedDirectoriesOmitted
        : 0);
    const cap = (parsed.corpusTruncated as { limit?: unknown } | undefined)?.limit;
    const assessed = (parsed.corpusTruncated as { assessed?: unknown } | undefined)?.assessed;
    const truncated = typeof cap === 'number' && Number.isInteger(cap) && cap > 0
      ? { limit: cap, ...(assessed === false ? { assessed: false as const } : {}) }
      : undefined;
    const claimedTrees = parsed.dependencyTreeNotNamed;
    const dependencyTrees = typeof claimedTrees === 'number' && Number.isInteger(claimedTrees)
      && claimedTrees > 0
      ? claimedTrees
      : undefined;
    const claimed = parsed.collisionsNotExamined;
    const collisions = typeof claimed === 'number' && Number.isInteger(claimed) && claimed > 0
      ? claimed
      : undefined;
    // The COUNTS are disclosure too. This guard was written when only named files were, so an
    // artifact whose whole content was a count — the one shape the collision cap produces — was
    // read as "nothing to disclose" and every answer went back to silence.
    if (files.length === 0 && unavailable === undefined && refusedRecords === 0 && admitted.length === 0
      && truncated === undefined && omitted === undefined && omittedGenerated === undefined
      && collisions === undefined && dependencyTrees === undefined) {
      return { report: null, artifactUnreadable: false, refusedRecords: 0 };
    }
    return {
      report: {
        version: SKIPPED_SOURCE_SCHEMA_VERSION,
        files,
        ...(omitted !== undefined ? { omitted } : {}),
        ...(omittedGenerated !== undefined ? { omittedGeneratorWritten: omittedGenerated } : {}),
        ...(unavailable !== undefined ? { trackedListingUnavailable: unavailable } : {}),
        ...(admitted.length > 0 ? { admittedDirectories: admitted } : {}),
        ...(admittedOmitted > 0 ? { admittedDirectoriesOmitted: admittedOmitted } : {}),
        ...(truncated !== undefined ? { corpusTruncated: truncated } : {}),
        ...(collisions !== undefined ? { collisionsNotExamined: collisions } : {}),
        ...(dependencyTrees !== undefined ? { dependencyTreeNotNamed: dependencyTrees } : {}),
      },
      artifactUnreadable: false,
      refusedRecords,
    };
  } catch {
    return { report: null, artifactUnreadable: true, refusedRecords: 0 };
  }
}

/**
 * A usable folder record, or dropped. Validated on both sides for the same reason every other
 * field here is: this one is INTERPOLATED into a sentence an agent reads, so a path is bounded and
 * sanitized and a count must be a non-negative integer.
 */
function isAdmittedDirectory(value: unknown): value is AdmittedDirectory {
  if (!value || typeof value !== 'object') return false;
  const { path, files } = value as { path?: unknown; files?: unknown };
  // The SAME path shape the files lane enforces. This one accepted an absolute path and a `..`
  // climb, so a hand-edited artifact could have `orient` assert `/etc/passwd` as a folder git
  // opened in this repository. The trailing `/` the walk writes is allowed, nothing else is.
  return typeof path === 'string'
    && isRepositoryRelativePath(path.endsWith('/') ? path.slice(0, -1) : path)
    && typeof files === 'number'
    && Number.isInteger(files)
    && files >= 0;
}

/**
 * A usable record, or dropped. The path must be repository-relative and POSIX-separated and must
 * not climb: it is handed to a confined read, and a `..` or absolute path has no business here
 * whoever wrote the artifact. The reason must be one this module can explain.
 */
function isSkippedFile(value: unknown): value is SkippedSourceFile {
  if (!value || typeof value !== 'object') return false;
  const record = value as Partial<SkippedSourceFile>;
  if (typeof record.path !== 'string' || typeof record.reason !== 'string') return false;
  if (!isRepositoryRelativePath(record.path)) return false;

  return EXPLAINED_REASONS.has(record.reason) || PREFIXED_REASON.test(record.reason);
}

/**
 * Is this a path inside this repository? One rule, shared by both record shapes: a path here is
 * handed to a confined read or interpolated into a sentence about this repository, and an
 * absolute path or a `..` climb has no business in either, whoever wrote the artifact.
 */
function isRepositoryRelativePath(path: string): boolean {
  // git's own path limit, not a round number: a shorter cap refuses a record the walk writes.
  if (path.length === 0 || path.length > 4096) return false;
  if (path.includes('\0')) return false;
  if (path.startsWith('/') || /^[A-Za-z]:/.test(path)) return false;
  return !path.split(/[/\\]/).some(segment => segment === '..');
}

/**
 * The phrase for a skip reason, and the action that reaches the file past it.
 *
 * Two rules, and both are the point of the function. The phrase names the layer that ACTUALLY
 * rejected the file: reporting a `.gitignore` match, a minified bundle and a `filePolicies` denial
 * all as "a configured exclusion (`excludePatterns`)" told the operator their own setting excluded
 * a file it says nothing about. And a remedy is offered only where it works: the `includePatterns`
 * KEY is offered nowhere, because a repository-authored include lands in the restricted lane,
 * which is gated on the repository's own ignore files — and a committed build folder is
 * force-added precisely BECAUSE it is gitignored, so for this feature's headline shape the key
 * silently matched no files. The `--include` flag is the trusted lane; it works whatever closed
 * the path, and it re-analyzes in the same command. A record does not carry whether its path is
 * gitignored, so the flag is the only remedy true of every one of them. The old `setting` field
 * is gone with it: a remedy an operator can follow to no effect is worse than none.
 */
export function describeSkipReason(reason: string): { why: string; action?: string } {
  switch (reason) {
    case 'binary':
      // No rule to change: a NUL byte is not a setting. The action is the agent's own decision,
      // which is one of the three a finding may lead to.
      return {
        why: 'it was skipped as binary: the bytes OpenLore sampled contain a NUL, so it is not parsed as source',
        action: 'Read that file directly to decide whether it holds the declaration.',
      };
    case 'generated':
      // "or of a folder above it" is the half that was missing, and the only half a walk can
      // actually write: the DIRECTORY lane records tracked source under a folder called
      // `assets.map` or `vendor.zip`. The clause was written for the file lane, so a
      // hand-written `assets.map/parser.ts` was described to the agent as a lock file, a
      // minified bundle, an archive or a binary — told not to edit the very file it wanted,
      // which is the inversion this whole change exists to prevent.
      return {
        why: 'a built-in generated-file rule matches its name or the name of a folder above it (a lock file, a minified or bundled file, an archive or a binary)',
        action: 'Index it with `openlore analyze --include <path>`.',
      };
    case 'generator-signal':
      // Its own sentence, because the cause is a DIFFERENT file: naming a built-in rule here told
      // the agent a rule matched `levels.ts` when none does, and sent them to look for it.
      return {
        why: 'a generator signed it as output: a source map is committed beside it, or its name is minified',
        action: 'Index it with `openlore analyze --include <path>`.',
      };
    case 'gitignore':
      // NOT `includePatterns`. A repository-authored include lands in the restricted lane, which
      // is gated on the repository's own ignore files, so it cannot lift a `.gitignore` on either
      // a folder or a file: the operator edits the one key they were told to and nothing changes.
      // The flag is the trusted lane, and it does work.
      return {
        why: 'an ignore file (`.gitignore` or a nested one) excludes it',
        action: 'Index it with `openlore analyze --include <path>`.',
      };
    case 'openlore-ignore':
      // NOT `includePatterns`, for the reason `gitignore` is not: a repository-authored include
      // lands in the restricted lane, which is gated on the repository's own ignore files —
      // `.openlore-ignore` among them. The offered setting was gated on the very file it was
      // offered to lift. The flag is the trusted lane, and it does work.
      return {
        why: '`.openlore-ignore` excludes it',
        action: 'Index it with `openlore analyze --include <path>`.',
      };
    case 'pattern':
      // "configured" alone was false for `--exclude`, which writes nothing: the operator read
      // "a configured exclusion (`excludePatterns`)", grepped their config and found an empty
      // array. The walk is not told which of the two put the pattern there, so the answer names
      // both rather than asserting one.
      return {
        why: 'an exclusion pattern excludes it (`excludePatterns`, or `--exclude` on the last run)',
        action: 'Index it with `openlore analyze --include <path>`.',
      };
    case 'protected-pattern':
      // Tested before `includePatterns`, so no setting lifts it: the exclusion is the answer.
      return {
        why: "OpenLore's own output and spec folders are excluded, and this path is inside one",
        // There is no `protectedExcludePatterns` key to change: the list is computed per run from
        // `--output` and the spec directory plus OpenLore's own filenames. An operator told to
        // change a key that does not exist greps their config and finds nothing, which is the
        // failure already fixed for `--exclude`. The reachable case is an operator-chosen
        // `--output` inside their own source tree, so the answer names that.
        action: 'Write the analysis output somewhere outside it (`--output`), then re-run `openlore analyze`.',
      };
    case 'file-policy':
      // Enforced after `includePatterns` in the walk, so an include does not rescue it.
      return {
        why: 'a `filePolicies` rule excludes it',
        action: 'Change that `filePolicies` rule to index it.',
      };
    default:
      break;
  }
  if (reason.startsWith('directory:')) {
    return {
      // Screened here. From the walk this tail comes from a closed vocabulary of folder names,
      // but the artifact lives in the repository: a hand-written or hostile one can put a
      // backtick (closing the code span, so the rest reads as OpenLore's own prose) or a C1
      // control into it, and `PREFIXED_REASON` deliberately admits non-ASCII so a folder really
      // called `café` is not dropped.
      why: `it is under \`${forCodeSpan(reason.slice('directory:'.length))}/\`, a folder the walk skips by name`,
      // The flag, not the key. `dist/` in `.gitignore` plus a force-added source file is this
      // feature's most common shape, and there a repository-authored include is gated on the
      // same `.gitignore` line: the operator edits what they were told to, re-runs, and gets
      // the identical answer. The walk is not told which rule closed the folder, so the answer
      // names the one remedy that works either way.
      action: 'Index it with `openlore analyze --include <path>`.',
    };
  }
  if (reason === 'symlink:unresolvable') {
    // The walk DID follow it — the `stat` that failed is what decided this — so "a link the walk
    // does not follow" was false, and "index its real path instead" names a path that is not
    // there. There is nothing to read and nothing to include.
    return {
      why: 'it is a symbolic link whose target could not be read: the link is broken, or its target cannot be examined',
      action: 'Repoint the link, or commit the file itself.',
    };
  }
  if (reason === 'case-collides-in-index') {
    return {
      why: 'git tracks another path that differs from this one only in case, and this filesystem'
        + ' holds one file for both names, so what git tracks under this spelling is in no file'
        + ' the walk could open',
      // `:<path>`, the INDEX, not `HEAD:<path>`: the collision is read from the index, so a path
      // force-added and not yet committed — this feature's headline shape — is in it and not in
      // `HEAD`, where the advised command exits 128.
      action: 'Read it with `git show :<path>`, and give the two files names that differ by'
        + ' more than case (`git mv`), then re-run `openlore analyze`.',
    };
  }
  if (reason === 'case-differs-on-disk') {
    // No include. The pattern is matched against the path the walk built from the DISK, and this
    // record names the path git tracks — the two differ by case, which is the whole reason the
    // file is here, so the one remedy every other folder reason offers is a no-op for it.
    return {
      why: 'git spells it, or a folder above it, with different case than the disk does, so the walk never matched the path git tracks',
      action: 'Make git\'s spelling and the disk\'s agree (`git mv`), then re-run `openlore analyze`.',
    };
  }
  if (reason === 'ancestor-not-a-directory') {
    return {
      why: 'a folder above it is not a directory OpenLore can enter: a pipe, a device, a regular file, or a link that leads nowhere',
      action: 'Restore the directory on that path, then re-run `openlore analyze`.',
    };
  }
  if (reason === 'not-a-regular-file' || reason === 'symlink:not-a-regular-file') {
    return {
      why: 'it is not a regular file on disk now: a pipe, a socket or a device',
      action: 'Restore the file at that path, then re-run `openlore analyze`.',
    };
  }
  if (reason === 'symlink:outside-root') {
    // "Index its real path" is impossible by construction here: confinement is checked against
    // the real path, so no setting — `includePatterns` included — admits a target outside the
    // repository. "The walk does not follow" was false too: `realpath` succeeded, and
    // confinement is what refused it.
    return {
      why: "it is a symbolic link whose target is outside the repository, which OpenLore does not index",
      action: 'Commit the file inside the repository, or read it directly.',
    };
  }
  if (reason === 'symlink:already-visited') {
    // Written only for a file that did NOT arrive under the path the walk met this directory by
    // first — the rules ran against that path, where an ignore line may match a name git
    // force-added under this one. So "the walk does not follow it" is false (it followed it, and
    // indexed its siblings), and the remedy is the path the walk actually used.
    return {
      why: 'this directory was indexed under another path that reaches it, and this file was not admitted there',
      action: 'Index it with `openlore analyze --include <path>`, or read it directly.',
    };
  }
  if (reason.startsWith('symlink:')) {
    return {
      why: 'it was reached through a symbolic link the walk does not follow',
      action: 'Read that file directly, or index its real path instead of the link.',
    };
  }
  if (reason === 'error:permission') {
    return {
      why: 'its directory could not be listed: permission denied',
      action: 'Grant read access to that directory and re-run `openlore analyze`.',
    };
  }
  if (reason.startsWith('error:')) {
    return {
      why: 'its directory could not be listed',
      action: 'Re-run `openlore analyze` once that directory can be listed.',
    };
  }
  // Unreachable through `loadSkippedSourceReport`, which drops a record whose reason is not one of
  // the above. Kept so a direct caller gets a true sentence rather than an invented cause.
  return { why: 'the walk skipped it', action: 'Read that file directly.' };
}

// ── the sentence a not-found answer says ────────────────────────────────────────

/** At most this many skipped files are opened for one lookup. */
const LOOKUP_MAX_FILES = 300;
/** At most this many bytes are read from one file. */
const LOOKUP_MAX_FILE_BYTES = 512 * 1024;
/** The whole lookup gives up after this long; a not-found answer must stay quick. */
const LOOKUP_TIME_LIMIT_MS = 1_500;
/** Files named in the sentence; the rest are a count. */
const LOOKUP_FILES_SHOWN = 3;

/**
 * Did a generator write this file — by the folder it sits in (`dist/`, `storybook-static/`,
 * `cdk.out/`) or by its own name (a committed `.min.js` or bundle, wherever it sits)? Such a file
 * IS named when its text holds the symbol — a hand-written file in a committed `dist/` is the case
 * that naming them was added for — but it is read LAST and never counted in the aggregate
 * sentence, which would otherwise call 500 compiled chunks "source files git tracks".
 *
 * The NAME half matters as much as the folder half. Keyed on the folder alone, 350 committed
 * `static/js/*.min.js` spent the whole 300-file lookup budget, crowded the one hand-written file
 * out of the records this answer reads, and were then described to the agent as its own source
 * with advice to index them — the compiled-twin inversion, one folder name over.
 *
 * POSIX separators only: `toRepositoryPath` is the only writer of these paths. Splitting on `\`
 * too reclassified a file literally named `dist\\a.ts` — a legal POSIX filename — as build
 * output, which counted it in no lane at all.
 */
function isUnderGeneratedOutput(path: string): boolean {
  return isGeneratorWrittenPath(path);
}

/**
 * Can the lookup never read this record, whatever the repository does? A pipe, socket or device,
 * or a symbolic link — `readFileConfined` opens with `O_NOFOLLOW`, so a link always fails. Such a
 * record is NAMED with its reason rather than counted as "could not examine", which invited a
 * re-run that rewrote the identical record.
 */
function isUnreadableByDesign(reason: string): boolean {
  // `symlink:already-visited` is the exception among the `symlink:` reasons: the path is an
  // ordinary file the lookup opens without trouble — the walk simply indexed this directory under
  // another path that reaches it. Reading its text is how the name is found, so it belongs in the
  // lane that looks, not in the one that says OpenLore could not read it.
  if (reason === 'symlink:already-visited') return false;
  // The lookup must not open this path: on a case-folding filesystem it resolves to the OTHER
  // spelling's file, so a text hit there would say this file's text contains the name when the
  // text read belongs to the file the index already holds. Named with its reason instead.
  if (reason === 'case-collides-in-index') return true;
  return reason === 'not-a-regular-file' || reason === 'ancestor-not-a-directory'
    || reason.startsWith('symlink:');
}

/**
 * Identifier characters, so a name is only matched whole. `\p{L}\p{N}`, not `\w`: the lookup
 * admits Unicode names, and an ASCII-only boundary test is vacuous beside a non-ASCII neighbour —
 * `café` inside `日本café` was reported as a whole-identifier hit, sending the agent to a line
 * where the name is not.
 */
const IDENTIFIER = /[\p{L}\p{N}_$]/u;

/** Does `text` hold `name` as a whole identifier? Returns the 1-based line, or 0. */
function lineOfName(text: string, pattern: RegExp): number {
  pattern.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    const start = match.index;
    const end = start + match[0].length;
    const before = start > 0 ? text[start - 1] : '';
    const after = end < text.length ? text[end] : '';
    if (IDENTIFIER.test(before) || IDENTIFIER.test(after)) continue;
    // One newline count per hit, only for a hit that survived the boundary check.
    let line = 1;
    for (let i = 0; i < start; i++) if (text.charCodeAt(i) === 10) line++;
    return line;
  }
  return 0;
}

/**
 * The sentence to append to a "not found" answer for `names`, or undefined when there is nothing
 * true to say.
 *
 * What it claims, exactly: the TEXT of a file git tracks and the index does not hold contains that
 * name as a whole identifier, at that line. It does not claim the symbol is DECLARED there —
 * OpenLore never parsed the file, which is the whole reason it is being named — so the sentence
 * says "the text of", and an agent is told to go and look.
 *
 * What it does when it cannot look at everything: it says so. The scan is bounded (a record cap, a
 * byte cap and a deadline, because this runs inside a request), and a bounded scan that finds
 * nothing is NOT the same as a repository with nothing to find. Returning `undefined` there would
 * hand back the bare "no such function" the change exists to remove, with nothing said about the
 * files it never opened.
 */
export async function skippedSourceNote(
  absDir: string,
  names: readonly string[],
  now: number = Date.now(),
): Promise<string | undefined> {
  const wanted = [...new Set(names.map(lastSegment).filter(isLookupWorthy))];
  // Nothing was asked that could be looked up — a selector, an address, or an ordinary short or
  // common name the lookup declines. No record is scanned and nothing is said about files, but
  // what is true of the whole index does not depend on the name.
  if (wanted.length === 0) return wholeIndexNote(absDir, now);

  const memoKey = `${absDir}\u0000${[...wanted].sort().join(',')}`;
  const cached = noteMemo.get(memoKey);
  if (cached && now - cached.at < REPORT_TTL_MS) return cached.value;
  const value = await buildNote(absDir, wanted, now);
  if (noteMemo.size >= REPORT_MEMO_MAX && !noteMemo.has(memoKey)) {
    const oldest = noteMemo.keys().next();
    if (!oldest.done) noteMemo.delete(oldest.value);
  }
  noteMemo.set(memoKey, { at: now, value });
  return value;
}

/**
 * The answers for one lookup are memoized, the NEGATIVE one included: a composite that asks
 * several handlers in one request would otherwise pay the whole scan budget once per inner answer,
 * and recompute the same "nothing found" each time.
 */
const noteMemo = new Map<string, { at: number; value: string | undefined }>();

/** Said when the record of what was skipped is itself unreadable, whatever was asked. */
const ARTIFACT_UNREADABLE_NOTE =
  'OpenLore\'s record of the source files it skipped (`.openlore/analysis/skipped-source.json`)'
  + ' could not be read, so this answer cannot say whether the name is in a file the index does'
  + ' not hold. Re-run `openlore analyze` to rewrite it.';

/**
 * What is true of the WHOLE index, with no name to look up: the record unreadable, git's file list
 * missing or partial, or a walk that stopped at its cap.
 *
 * Its own path because the lookup is skipped when nothing askable was requested — a selector, an
 * address, or an ordinary short name like `init`, `index` or `map`, which the lookup declines
 * because scanning for it would match everywhere. None of these facts depends on the name, and
 * returning nothing for them answered a provably partial index with a bare "not found": the
 * silence this change exists to remove, reachable with any common name.
 */
async function wholeIndexNote(absDir: string, now: number): Promise<string | undefined> {
  const { report, artifactUnreadable, refusedRecords } = await loadSkippedSource(absDir, now);
  // Its own wording. The sentence the lookup path uses says the answer "cannot say whether the
  // NAME is in a file the index does not hold", and here no name was asked that could be.
  if (artifactUnreadable) {
    return 'OpenLore\'s record of the source files it skipped'
      + ' (`.openlore/analysis/skipped-source.json`) could not be read, so this answer cannot say'
      + ' which source files the index does not hold. Re-run `openlore analyze` to rewrite it.';
  }
  if (!report) return undefined;
  // Everything the record says that does not depend on the name: a file it could not read, a
  // record it refused, how many it holds and never looked inside, and the cap. Leaving these to
  // the lookup path meant one artifact produced two different answers — a query for `init` or
  // `index` was told nothing while OpenLore was holding an unreadable tracked file.
  const said = unreadableFilesClause(report)
    + refusedRecordsClause(refusedRecords)
    + collisionsNotExaminedClause(report)
    + walkDroppedClause(report)
    + truncatedCorpusClause(report);
  const clauses = said + dependencyTreeClause(report, said);
  // Not the count of records held and never opened. That one is a property of the QUESTION — the
  // name cannot be searched for — not of the index, so it is the same sentence on every reply in
  // any repository that has skipped records, which is the standing noise the north star forbids;
  // and for a selector its reason would be false. The facts above are about the index itself.
  if (report.trackedListingUnavailable === 'unavailable') {
    return NO_TRACKED_LISTING_NOTE + clauses + TRACKED_LISTING_ACTION;
  }
  if (report.trackedListingUnavailable === 'partial') {
    return PARTIAL_TRACKED_LISTING_NOTE + clauses + TRACKED_LISTING_ACTION;
  }
  return clauses.trim() === '' ? undefined : clauses.trim();
}

/**
 * Named, not counted: what is wrong with the path is the whole answer about it.
 *
 * Grouped by REASON, with the explanation and the remedy said once per group. Said once per file
 * it was ~300 identical characters per name — 64 collisions produced 900 characters of thrice-
 * repeated prose on every not-found answer in the repository, which is the standing noise this
 * module refuses elsewhere. One copy per distinct reason keeps every fact and drops the echo.
 */
function unreadableFilesClause(report: SkippedSourceReport): string {
  const unreadable = report.files.filter(f => isUnreadableByDesign(f.reason));
  if (unreadable.length === 0) return '';
  const byReason = new Map<string, string[]>();
  for (const file of unreadable) {
    const held = byReason.get(file.reason);
    if (held === undefined) byReason.set(file.reason, [file.path]);
    else held.push(file.path);
  }
  const groups = [...byReason].map(([reason, paths]) => {
    const shown = paths.slice(0, LOOKUP_FILES_SHOWN);
    const more = paths.length - shown.length;
    const { why, action } = describeSkipReason(reason);
    const named = `${shown.map(path => `\`${forCodeSpan(path)}\``).join(', ')}`
      + `${more > 0 ? `, and ${more} more` : ''}`;
    // `of each` when the group names more than one path: every `why` is written about one file
    // ("differs from this one only in case"), so a bare list of three paths followed by a
    // singular sentence reads as a fact about the last one named.
    return `${named} (${paths.length === 1 ? '' : 'of each: '}${why}; ${
      (action ?? 'Read it directly.').replace(/\.$/, '').replace(/^./, c => c.toLowerCase())})`;
  });
  return ` OpenLore could not read ${unreadable.length === 1 ? 'a file' : 'files'} git tracks:`
    + ` ${groups.join('; ')}.`;
}

/**
 * A record the READER refused — a reason code the walk does not write, a path shape it will not
 * interpolate. Its own clause: folded into the bounded count it was reported as a file the lookup
 * ran out of budget for, which is a different fact with a different remedy.
 */
function refusedRecordsClause(refusedRecords: number): string {
  if (refusedRecords === 0) return '';
  return ` ${refusedRecords} record${refusedRecords === 1 ? '' : 's'} of a skipped file could not be`
    + ' read, so this answer says nothing about'
    + ` ${refusedRecords === 1 ? 'it' : 'them'}; re-run \`openlore analyze\` to rewrite the record.`;
}

/**
 * Tracked source under a committed dependency tree. A number and no path: the path is another
 * project's code, so naming it is a false lead, and the remedy every other record offers — index
 * it — is wrong for a dependency tree. Counted all the same, because an index that does not hold
 * it is not whole, and dropping the record outright meant a repository committing one wrote no
 * artifact at all, so every not-found answer in it read as a whole index.
 */
function dependencyTreeClause(report: SkippedSourceReport, beside: string): string {
  const n = report.dependencyTreeNotNamed ?? 0;
  // Only BESIDE something else. Said on its own it was the whole note, identical for every name,
  // in every repository that commits a dependency tree — forever, with no proof and no action:
  // the standing noise the north star forbids, and the very defect the cap's clause was fixed for
  // one round earlier. The count stays in the artifact, where anything reading the record sees
  // it; it rides an answer only when that answer already had something to disclose.
  if (n === 0 || beside.trim() === '') return '';
  // "under those paths", not "not indexed": a committed symlink into the tree can put the same
  // bytes in the index under another name.
  return ` ${n} file${n === 1 ? '' : 's'} git tracks under a committed dependency tree, cache or`
    + ' virtualenv (`node_modules/`, `vendor/`, `coverage/`, `__pycache__/`, `.venv/` and the'
    + ` like) ${n === 1 ? 'was' : 'were'} not indexed under those paths and ${n === 1 ? 'is' : 'are'}`
    + ` not named here, so this answer says nothing about ${n === 1 ? 'it' : 'them'}.`;
}

/**
 * Collisions the walk did not examine. Not "skipped source files": whether anything is missing
 * under them was never established, and saying it was would assert a skip that did not happen.
 */
function collisionsNotExaminedClause(report: SkippedSourceReport): string {
  const n = report.collisionsNotExamined ?? 0;
  if (n === 0) return '';
  return ` ${n} further path${n === 1 ? '' : 's'} git tracks collide${n === 1 ? 's' : ''} by case`
    + ` with a file the index holds and ${n === 1 ? 'was' : 'were'} not examined, so this answer`
    + ` says nothing about ${n === 1 ? 'it' : 'them'}.`;
}

/**
 * Records the WALK did not keep, at its own budgets. A property of the index, so it is said
 * whatever was asked: folded into the lookup's count it carried that count's words — "the lookup
 * is bounded", and `--include <path>` for a path nobody holds — about records no lookup ever had,
 * and it was said only when an askable name was given, so one artifact answered the same question
 * about the index two different ways.
 */
function walkDroppedClause(report: SkippedSourceReport): string {
  const source = report.omitted ?? 0;
  const generated = report.omittedGeneratorWritten ?? 0;
  let out = '';
  if (source > 0) {
    out += ` ${source} record${source === 1 ? '' : 's'} of a source file git tracks`
      + ` ${source === 1 ? 'was' : 'were'} not kept (the walk's record is bounded), so this answer`
      + ` says nothing about ${source === 1 ? 'it' : 'them'}.`;
  }
  if (generated > 0) {
    out += ` ${generated} further file${generated === 1 ? '' : 's'} git tracks whose name, or a`
      + ' folder above it, matches a built-in generated-output rule'
      + ` ${generated === 1 ? 'was' : 'were'} not looked at, so this answer says nothing about`
      + ` ${generated === 1 ? 'it' : 'them'}.`;
  }
  return out;
}

/** The cap, in the words each of its two causes earns. */
function truncatedCorpusClause(report: SkippedSourceReport): string {
  if (report.corpusTruncated === undefined) return '';
  // Two different facts. A file that passed every check and could not be added is a repository
  // the index genuinely holds part of. A probe or entry budget that ran out first denied nothing:
  // a trailing run of empty directories is enough to reach it with every file in the repository
  // indexed, and "the index holds only part of this repository" is then false.
  // With the remedy. The cap was the one finding here that named its proof and offered no
  // action at all: `BOUNDED_LOOKUP_ACTION` is appended only when the LOOKUP ran short, so a
  // repository whose only gap is the cap got a fact and a dead end. Not the `analysis.maxFiles`
  // config key, which `analyze` does not read.
  const action = ` Raise it with \`openlore analyze --max-files <n>\` to index the rest.`;
  return (report.corpusTruncated.assessed === false
    ? ` The walk filled its ${report.corpusTruncated.limit}-file cap and stopped scanning before`
      + ' it could tell whether any further source file lies past that point, so this answer says'
      + ' nothing about them.'
    : ` The walk stopped at its ${report.corpusTruncated.limit}-file cap, so the index holds only`
      + ' part of this repository and this answer says nothing about the files past it.') + action;
}

async function buildNote(
  absDir: string,
  wanted: readonly string[],
  now: number,
): Promise<string | undefined> {
  const { report, artifactUnreadable, refusedRecords } = await loadSkippedSource(absDir, now);
  if (artifactUnreadable) {
    // The record of what was hidden is itself unreadable, so "nothing was hidden" is a claim
    // OpenLore cannot make. No file is named, because none is known.
    return ARTIFACT_UNREADABLE_NOTE;
  }
  // No `refusedRecords` branch here: every path that returns a null report returns 0 with it, and
  // the reader's own "nothing to say" return is gated on there being none. The branch that stood
  // here was unreachable, and had it ever fired it would have called a record the READER refused
  // one the lookup ran out of budget for — the conflation split apart one branch below.
  if (!report) return undefined;

  const hits: { file: SkippedSourceFile; line: number }[] = [];
  // A record under a generated-output name is named on a TEXT HIT — that is the case naming them
  // was added for — and is left out of the aggregate "OpenLore skipped N source files" sentence.
  // A repository that commits 500 `dist/chunk-*.js` got that sentence on every not-found answer,
  // identical each time, calling compiled output "source files git tracks" and advising the
  // operator to index all 500 — the compiled-twin inversion this change exists to prevent, and a
  // standing finding where the rule is to say nothing unless something is new.
  // A record the lookup can NEVER read, because of what the path is rather than where it is: a
  // pipe, socket or device, or a symbolic link (`readFileConfined` opens with `O_NOFOLLOW`).
  // Held apart from both counts: folded into "could not examine … Re-run `openlore analyze`"
  // these produced a standing finding on every answer in the repository whose one action rewrote
  // the identical record. The reason IS the finding, so they are named with it instead.
  const aggregated = report.files
    .filter(f => !isUnderGeneratedOutput(f.path) && !isUnreadableByDesign(f.reason));
  // The scan still READS generated-output records, so a hand-written file in a committed `dist/`
  // is still named on a hit — but this repository's OWN source is read FIRST. In the other order
  // 310 committed `dist/chunk-*.js` filled the 300-file lookup and crowded out the one record
  // that was real source, so the answer could not say whether the name was in it.
  const generated = report.files
    .filter(f => isUnderGeneratedOutput(f.path) && !isUnreadableByDesign(f.reason));
  const scanned = new Set([...aggregated, ...generated].slice(0, LOOKUP_MAX_FILES));
  /**
   * Generated-output records the lookup never opened. Counted apart, and SAID apart: leaving them
   * out of the aggregate was right — calling 500 committed chunks "source files git tracks" and
   * advising the operator to index them is the compiled-twin inversion — but dropping them
   * entirely turned a false advisory into a silent bound. A repository whose only skipped records
   * are under `dist/` then answered a symbol that really is in record 351 with nothing at all.
   */
  let generatedNotLookedAt = generated.filter(f => !scanned.has(f)).length;
  /** Files the scan never opened: past the cap, past the deadline, or unreadable just now. */
  let notLookedAt = aggregated.filter(f => !scanned.has(f)).length;
  /** Did the scan actually open and read a file? "The ones it read" is false when it did not. */
  let read = 0;
  if (report.files.length > 0) {
    const pattern = new RegExp(
      wanted.map(escapeIdentifier).sort((a, b) => b.length - a.length).join('|'), 'g',
    );
    // From the real clock, not `now`: `now` is the cache key the caller may inject, and a test or
    // a caller that passes a fixed one would otherwise set a deadline already in the past and read
    // no file at all.
    const deadline = Date.now() + LOOKUP_TIME_LIMIT_MS;
    const candidates = [...scanned];
    for (let i = 0; i < candidates.length; i++) {
      if (Date.now() > deadline) {
        const left = candidates.slice(i);
        notLookedAt += left.filter(f => !isUnderGeneratedOutput(f.path)).length;
        generatedNotLookedAt += left.length - left.filter(f => !isUnderGeneratedOutput(f.path)).length;
        break;
      }
      const file = candidates[i];
      let text: string;
      try {
        // `rejectSymlinkPath` is deliberately left off: it rejects a symlink ANYWHERE above the
        // file, so a repository under `/var/...` on macOS, or under a symlinked home, would never
        // read a file. Confinement here is the canonical-path check, `O_NOFOLLOW` and the identity
        // re-check inside `readFileConfined`, which a symlinked ancestor does not weaken.
        text = await readFileConfined(absDir, file.path, LOOKUP_MAX_FILE_BYTES);
      } catch (e) {
        // Dropped ONLY for the shapes that mean the file is gone — deleted, or an ancestor that
        // is now a file. There the record is stale and the next `analyze` rewrites it, and
        // counting it appended "1 further file was not looked at" to every answer in that
        // repository until then, about a path git no longer tracks: a standing finding, which is
        // the noise the rule forbids.
        //
        // Everything else is COUNTED, because the file is there and this answer did not read it:
        // a permission denial, a file past the byte bound, a tracked symlink (`O_NOFOLLOW` gives
        // `ELOOP`), `EIO`, and a loaded daemon out of descriptors (`EMFILE`) — which would
        // otherwise read nothing at all and say nothing. Not all of these are codes: the
        // confinement and byte-bound checks throw a plain `Error`, and an un-coded failure is
        // exactly a case to count, so the list to DROP is the closed one.
        const code = (e as { code?: string } | null)?.code;
        if (code !== 'ENOENT' && code !== 'ENOTDIR') {
          if (isUnderGeneratedOutput(file.path)) generatedNotLookedAt++;
          else notLookedAt++;
        }
        continue;
      }
      if (!isUnderGeneratedOutput(file.path)) read++;
      const line = lineOfName(text, pattern);
      if (line > 0) hits.push({ file, line });
    }
  }

  // Its own clause, in the words that are true of it: a NAME matched, which is all that is
  // known. The files were never opened, so "a generator wrote them" is a claim about provenance
  // the lane cannot make — a hand-written file in a committed `dist/` is in this count, and it is
  // the very case these records were added for. No setting is advised for all of them, and the
  // answer says it did not look.
  const unlookedGenerated = generatedNotLookedAt > 0
    ? ` ${generatedNotLookedAt} further file${generatedNotLookedAt === 1 ? '' : 's'} git tracks`
      + ' whose name, or a folder above it, matches a built-in generated-output rule'
      + ` ${generatedNotLookedAt === 1 ? 'was' : 'were'} not looked at, so this answer says nothing`
      + ' about them.'
    : '';
  // The same sentence the no-name path gives, from one builder: two copies of it drifted apart
  // once already, and a disclosure that differs by which question was asked is not one fact.
  const onDiskClause = unreadableFilesClause(report);
  const unlooked = notLookedAt > 0
    ? ` ${notLookedAt} further ${notLookedAt === 1 ? 'such file was' : 'such files were'} not`
      + ' looked at (the lookup is bounded), so this is not a complete answer about them.'
    : '';
  // Its own clause. Folded into the bounded count, a record the reader REFUSED — a reason code
  // the walk does not write, a path shape it will not interpolate — was reported as a file the
  // lookup ran out of budget for, which is a different fact with a different remedy. The two were
  // one number, so a hand-edited artifact made the answer say the lookup was bounded when it was
  // not.
  const unreadableRecords = refusedRecordsClause(refusedRecords);

  // Evidence about the WHOLE index, so it rides beside every shape, hit or no hit: the graph is a
  // prefix of the repository and an answer drawn from it cannot be complete about anything past
  // the cap. The only value interpolated is an integer the reader validated.
  // Every fact about the INDEX itself, from the same three builders the no-name path uses: a
  // collision never examined, a record the walk could not keep, and the cap. Said on this path
  // too — the collision count reached no sentence here at all, so the one artifact shape the
  // collision cap produces answered a real name with nothing.
  const indexWideSaid = collisionsNotExaminedClause(report)
    + walkDroppedClause(report)
    + truncatedCorpusClause(report);
  const indexWide = indexWideSaid + dependencyTreeClause(report, indexWideSaid)

  if (hits.length === 0) {
    // Fixed sentences with nothing interpolated into them. The code is the only thing the
    // artifact may carry for this: git's stderr, or a filename from the repository, would put
    // repository-authored text — newlines included — inside an agent-facing answer.
    if (report.trackedListingUnavailable === 'unavailable') {
      // No claim about a folder. The disclosure is unconditional now — with no list every name
      // is missing, so nothing can be named — and the old sentence asserted "skipped at least one
      // folder whose name it could have overruled", which is false in a repository that holds no
      // such folder, on every answer it gives.
      return NO_TRACKED_LISTING_NOTE
        + `${unlooked}${unreadableRecords}${unlookedGenerated}${onDiskClause}${indexWide}`
        + TRACKED_LISTING_ACTION;
    }
    if (report.trackedListingUnavailable === 'partial') {
      // No folder named, for the reason the sibling branch above no longer names one: a
      // repository holding no `build/`, `out/` or `android/` got those three names in an answer
      // about a decision that was never made there. "May have been" hedges the skipping, not the
      // existence of the folder.
      return PARTIAL_TRACKED_LISTING_NOTE
        + `${unlooked}${unreadableRecords}${unlookedGenerated}${onDiskClause}${indexWide}`
        // Not "initialize your submodules": `partial` is set by three disjoint causes — an
        // undecodable filename, a missing submodule subtree, an old git — and the walk does not
        // say which. An action that fits one of three is a cycle spent on a no-op.
        + TRACKED_LISTING_ACTION;
    }
    // The scan read every record it holds and none contains the name: there is nothing to say —
    // unless there are generated-output records it never opened, which is a gap, not silence.
    //
    // The clause ALONE, with no sentence before it. "No file in the index declares it" was a
    // claim this function cannot make: it has read one artifact and never opened the index, the
    // call graph or any node list — and at one caller it was simply false, because that caller
    // reaches here when the symbol IS indexed under a different file than the one asked about.
    if (notLookedAt === 0) {
      const only = `${unreadableRecords}${unlookedGenerated}${onDiskClause}${indexWide}`.trim();
      return only === '' ? undefined : only;
    }
    // "The ones it read" only when it read some. With none read there is no negative result at
    // all, just files it could not look at — plus any generated-output records it never opened,
    // which is the same silent bound one branch over.
    // With the action, which round 16 took away with the no-op it removed: the old sentence ended
    // in "re-run `openlore analyze` to rewrite the record", wrong for a file that is merely too
    // big, and narrowing it left the one shape that reads a record and opens nothing carrying no
    // action at all — the defect rounds 11 and 13 each named.
    if (read === 0) {
      return refusedRecordsNote(notLookedAt) + unreadableRecords + unlookedGenerated + onDiskClause
        + indexWide + BOUNDED_LOOKUP_ACTION;
    }
    return `OpenLore skipped ${read + notLookedAt} source`
      + ` ${read + notLookedAt === 1 ? 'file' : 'files'} git tracks, and did not find this name in`
      + ` the ${read === 1 ? 'one' : read} it read.${unlooked}`
      // The one shape that carried no action at all, and a reachable one: over 300 records, or
      // any one of them unreadable, on a repository whose git list was whole.
      + unreadableRecords
      + unlookedGenerated
      + onDiskClause
      + indexWide
      + (notLookedAt > 0 ? BOUNDED_LOOKUP_ACTION : '');
  }

  // Said BESIDE a hit as well. One named file does not make the record whole: with an incomplete
  // list, or none, there are further such files this answer cannot name, and a sentence that
  // names one and stops reads as the complete set.
  // Only `partial`. A walk cannot produce `unavailable` BESIDE a named file — with no list at
  // all `recordSkippedTrackedSource` records nothing — so that branch existed only for a
  // hand-written artifact, where it contradicted itself: the file is named because git tracks it,
  // read from the very list the next clause said could not be read.
  const shortRecord = report.trackedListingUnavailable === 'partial'
    ? ' The list of tracked files OpenLore read was incomplete, so other such files may not be'
      + ' named here.'
    : '';
  const shown = hits.slice(0, LOOKUP_FILES_SHOWN);
  const parts = shown.map(({ file, line }) => {
    const { why, action } = describeSkipReason(file.reason);
    // The remedy rides WITH the file it is true of. Collected into one tail it was false of
    // every other file named beside it, in both shapes that were tried: picking one file's
    // setting asserted it of the rest, and listing all of them produced three bare "it"s with
    // no referent, the first true of the first file and false of the other two.
    const remedy = action
      // Lowercased and stripped of its full stop, so one vocabulary serves both the standalone
      // sentence other callers use and this clause; a parallel set of short phrases drifted.
      ? action.replace(/\.$/, '').replace(/^./, c => c.toLowerCase())
      : 'read it directly';
    // Screened HERE, not only at the dispatch boundary: the path is a repository-authored value,
    // POSIX filenames allow a newline or an ESC in them, and the outer screen deliberately keeps
    // newlines in an assembled message. The sibling disclosure readers sanitize in-module for the
    // same reason; a value that reaches the agent should be screened where it is interpolated.
    // No line number for a file skipped as binary: the clause beside it says the file is not
    // parsed as source, and a line in a NUL-bearing blob is not a place to send anyone.
    const at = file.reason === 'binary' ? '' : `:${line}`;
    return `\`${forCodeSpan(file.path)}${at}\` (${why}; ${remedy})`;
  });
  const more = hits.length - shown.length;

  // "The text of" and not "the name is in": OpenLore did not parse these files, so a hit is a
  // textual match at a line worth reading, not a declaration it can vouch for.
  return `The text of ${hits.length === 1 ? 'a source file' : `${hits.length} source files`}`
    + ` git tracks that the index does not hold contains this name: `
    + `${parts.join(', ')}${more > 0 ? `, and ${more} more` : ''}.${unlooked}${unreadableRecords}${unlookedGenerated}${onDiskClause}${indexWide}${shortRecord}`;
}

/**
 * The sentence for records the lookup could not examine at all — refused by the reader, or beyond
 * its bounds. It names no file, because none is known; it exists so the answer does not imply the
 * index is whole.
 */
/** Said wherever the answer rests on a bounded lookup: one action, in one place, for both shapes. */
/**
 * No claim about a folder. The disclosure is unconditional — with no list every name is missing,
 * so nothing can be named — and the sentence that asserted "skipped at least one folder whose
 * name it could have overruled" is false in a repository that holds no such folder.
 */
const NO_TRACKED_LISTING_NOTE =
  'OpenLore could not read git\'s list of tracked files for this repository, so a file committed'
  + ' under a folder the walk skips by name is not in the index and cannot be named here.';
/** "May have been" hedges the skipping, not the existence of the folder. */
const PARTIAL_TRACKED_LISTING_NOTE =
  'OpenLore read an incomplete list of the files git tracks for this repository (a submodule\'s'
  + ' contents, or a name it could not decode), so a file committed under a folder the walk skips'
  + ' by name may have been skipped without being named here.';
const TRACKED_LISTING_ACTION =
  ' Open such a folder with `openlore analyze --include <path>` to index what git tracks in it.';
const BOUNDED_LOOKUP_ACTION = ' Index those files with `openlore analyze --include <path>` so this'
  + ' answer does not depend on a bounded lookup.';

function refusedRecordsNote(count: number): string {
  // "Past the lookup's bounds" only. A record the reader REFUSED has its own clause now, with its
  // own remedy; naming both causes here said one of them of files for which it was false, and
  // "re-run `openlore analyze`" rewrote the identical bytes for a file that is merely too big.
  return `OpenLore skipped ${count} source ${count === 1 ? 'file' : 'files'} git tracks that this`
    + ' answer did not examine (the lookup is bounded), so it cannot say whether the name is in'
    + ` ${count === 1 ? 'it' : 'one of them'}.`;
}

/**
 * The identifier a caller is asking about, or `''` when what they passed is not one.
 *
 * A bare name, `name::path`, or a qualified `Class.method` — and NOTHING else. The whole string
 * is tested first, so a path, a `file:<path>` selector or a version number is rejected before
 * any splitting: taking the last dotted segment of whatever arrived turned `src/utils/misc.ts`
 * into a search for `ts` and `1.2.3` into a search for `3`, and then reported a textual hit on a
 * skipped file as "the text of a source file git tracks contains this name". Fabricating a
 * finding from a mistyped selector is worse than saying nothing.
 */
function lastSegment(name: string): string {
  const whole = name.trim().split('::')[0].trim();
  // A path, a `file:<path>` selector, or anything holding whitespace is not a symbol name.
  if (whole.length === 0 || /[/\\:\s]/.test(whole)) return '';
  const dot = whole.lastIndexOf('.');
  const tail = dot === -1 ? whole : whole.slice(dot + 1);
  // A bare FILENAME is the shape that fabricated findings: `misc.ts` became a search for `ts`
  // and matched `const ts = 1`, reported as "the text of a source file git tracks contains this
  // name". Rejected from the one extension table language detection itself uses, so the test is
  // this repository's own vocabulary rather than a second list to keep in step. A symbol truly
  // named `ts` or `go` behind a dot is lost with it; saying nothing is the cheaper error.
  if (dot > 0 && isFileExtensionTail(tail)) return '';
  // Unicode identifiers, so a non-ASCII name (`café`, a CJK name) is not silently undisclosable
  // — `\w` is ASCII-only. A hyphen is admitted because the projected node names this repository
  // ships carry them (`ci.build-and-test`). An all-digit tail never is: that is what turned
  // `1.2.3` into a search for `3`.
  if (!/^[\p{L}\p{N}_$][\p{L}\p{N}_$-]*$/u.test(tail)) return '';
  if (/^\p{Nd}+$/u.test(tail)) return '';
  return tail;
}

/**
 * Is this dotted tail a file extension rather than a symbol name? Read from the language table
 * and the data/document extensions a repository holds beside its code.
 */
function isFileExtensionTail(tail: string): boolean {
  const lower = `.${tail.toLowerCase()}`;
  if (Object.hasOwn(EXTENSION_TO_LANGUAGE, lower)) return true;
  return NON_CODE_EXTENSIONS.has(lower);
}

const NON_CODE_EXTENSIONS: ReadonlySet<string> = new Set([
  '.md', '.mdx', '.txt', '.json', '.jsonc', '.yml', '.yaml', '.toml', '.ini', '.cfg', '.conf',
  '.xml', '.csv', '.tsv', '.lock', '.log', '.html', '.htm', '.css', '.scss', '.less', '.svg',
  '.png', '.jpg', '.jpeg', '.gif', '.pdf', '.zip', '.tar', '.gz', '.env', '.sql', '.proto',
  '.graphql', '.gql', '.sh', '.bash', '.zsh', '.bat', '.ps1',
]);

/**
 * Is this name worth looking for in a file's text?
 *
 * A textual match is only evidence when the name identifies something. `string`, `export` and
 * `type` occur in nearly every source file, so asking for them cited three skipped files at once
 * and appended "Add it to the index with `includePatterns`" — three false leads and wrong advice,
 * from a name no author declares. Two characters are the same problem (`id`, `ok`, `fs`).
 *
 * This is a lookup filter, not a language model: a name on the list that really is declared
 * somewhere loses its disclosure, which costs one true sentence and removes a class of standing
 * false ones.
 */
function isLookupWorthy(name: string): boolean {
  if (name.length < 3) return false;
  return !COMMON_WORDS.has(name.toLowerCase());
}

/**
 * Words that appear in source as syntax or as a built-in type, not as something an author
 * declared and an agent could be sent to.
 */
const COMMON_WORDS: ReadonlySet<string> = new Set([
  'abstract', 'and', 'any', 'array', 'async', 'await', 'bool', 'boolean', 'break', 'byte', 'case',
  'catch', 'char', 'class', 'const', 'constructor', 'continue', 'declare', 'def', 'default',
  'delete', 'dict', 'div', 'does', 'double', 'elif', 'else', 'end', 'enum', 'error', 'exception',
  'export', 'extends', 'false', 'final', 'finally', 'float', 'for', 'from', 'func', 'function',
  'get', 'global', 'goto', 'has', 'if', 'impl', 'implements', 'import', 'in', 'index', 'init',
  'instanceof', 'int', 'integer', 'interface', 'is', 'lambda', 'let', 'list', 'long', 'map',
  'match', 'module', 'mut', 'name', 'new', 'nil', 'none', 'not', 'null', 'number', 'object',
  'operator', 'option', 'or', 'package', 'pass', 'print', 'private', 'protected', 'public',
  'raise', 'readonly', 'record', 'ref', 'require', 'result', 'return', 'self', 'set', 'short',
  'size', 'static', 'str', 'string', 'struct', 'super', 'switch', 'sync', 'template', 'test',
  'then', 'this', 'throw', 'throws', 'trait', 'true', 'try', 'type', 'typedef', 'typeof', 'union',
  'unsafe', 'use', 'using', 'val', 'value', 'var', 'void', 'where', 'while', 'with', 'yield',
]);

/**
 * A repository-authored value on its way into a backtick code span in an agent-facing sentence.
 * `sanitizeForTerminal` strips the control characters; the BACKTICKS have to go too, because one
 * of them closes the span and everything after it reads as OpenLore's own prose ("`x` is indexed.
 * All names are present.").
 */
function forCodeSpan(value: string): string {
  return sanitizeForTerminal(value).replaceAll('`', '');
}

/** Escape a name for the identifier pattern. `lastSegment` already holds a name to
 * `[\p{L}\p{N}_$]` plus interior `-`, so this is belt and braces. */
function escapeIdentifier(name: string): string {
  return name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * A "not found" message with the skipped-source note appended, when there is one.
 *
 * Every tool that can report a symbol as not found calls this instead of returning the bare
 * message, so none of them can say "no such symbol" about a file OpenLore chose not to open.
 */
export async function notFoundMessage(
  absDir: string,
  names: readonly string[],
  message: string,
): Promise<string> {
  const note = await skippedSourceNote(absDir, names);
  if (!note) return message;
  // An empty `message` is a caller whose answer carries its conclusion in a field of its own (a
  // `verdict`), not in a sentence: it wants the note alone, not a leading space.
  return message.length > 0 ? `${message} ${note}` : note;
}
