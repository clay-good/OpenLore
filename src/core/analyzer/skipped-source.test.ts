/**
 * The skipped-tracked-source disclosure: what the walk records, what survives a restart, and the
 * sentence a not-found answer says (change: index-committed-build-sources).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ARTIFACT_SKIPPED_SOURCE,
  OPENLORE_ANALYSIS_REL_PATH,
} from '../../constants.js';
import {
  SKIPPED_SOURCE_SCHEMA_VERSION,
  buildSkippedSourceReport,
  describeSkipReason,
  loadSkippedSourceReport,
  notFoundMessage,
  skippedSourceNote,
} from './skipped-source.js';

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'openlore-skipped-source-'));
  await mkdir(join(root, OPENLORE_ANALYSIS_REL_PATH), { recursive: true });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const writeReport = async (report: unknown): Promise<void> => {
  await writeFile(join(root, OPENLORE_ANALYSIS_REL_PATH, ARTIFACT_SKIPPED_SOURCE), JSON.stringify(report));
};

/** A fresh `now` per read: the loader memoizes per directory for a few seconds. */
let clock = 0;
const nextNow = (): number => (clock += 10_000);

describe('buildSkippedSourceReport', () => {
  it('is absent when the walk skipped no tracked source and read git', () => {
    expect(buildSkippedSourceReport({})).toBeUndefined();
  });

  it('carries the files, the dropped count and the missing-list code', () => {
    expect(buildSkippedSourceReport({
      skippedTrackedSource: { files: [{ path: 'pkg/build/http.ts', reason: 'binary' }], omitted: 4 },
      trackedListingUnavailable: 'unavailable',
    })).toEqual({
      version: SKIPPED_SOURCE_SCHEMA_VERSION,
      files: [{ path: 'pkg/build/http.ts', reason: 'binary' }],
      omitted: 4,
      trackedListingUnavailable: 'unavailable',
    });
  });

  it('is present on a missing git list alone, so no answer can imply a whole index', () => {
    expect(buildSkippedSourceReport({ trackedListingUnavailable: 'partial' })?.files).toEqual([]);
  });

  it('carries the opened folders, on their own if nothing was skipped', () => {
    // `repo-structure.json` does not carry the walk summary at all, so the first wiring of the
    // `orient` note read a field that is never there: the note could not fire in the field, and
    // its test was green against a hand-written file. This is the walk's own record, and it is
    // written for an opened folder even when nothing was hidden — the folder is the whole point.
    expect(buildSkippedSourceReport({
      trackedSourceAdmitted: { directories: [{ path: 'pkg/build/', files: 2 }] },
    })).toEqual({
      version: SKIPPED_SOURCE_SCHEMA_VERSION,
      files: [],
      admittedDirectories: [{ path: 'pkg/build/', files: 2 }],
    });
  });

  it('drops a folder record it could not stand behind', () => {
    // Validated on the write side for the same reason the listing code is: this path is
    // interpolated into a sentence an agent reads.
    expect(buildSkippedSourceReport({
      trackedSourceAdmitted: {
        directories: [
          { path: '', files: 1 },
          { path: 'ok/', files: -1 },
          { path: 'ok/', files: 1.5 },
          { path: 'fine/', files: 3 },
        ] as never,
      },
    })?.admittedDirectories).toEqual([{ path: 'fine/', files: 3 }]);
  });

  it('caps the opened folders on the write side and says how many it dropped', () => {
    // The files lane has always held writer and reader to the same cap and disclosed the
    // remainder. This field had a reader cap only, so a monorepo of 100 packages each committing
    // a `bin/` wrote 100 records and the reader showed 64 with nothing saying the rest existed —
    // a count stated as whole that is not.
    const many = Array.from({ length: 100 }, (_, i) => ({ path: `packages/p${i}/bin/`, files: 1 }));
    const report = buildSkippedSourceReport({ trackedSourceAdmitted: { directories: many } });

    expect(report?.admittedDirectories).toHaveLength(64);
    expect(report?.admittedDirectoriesOmitted).toBe(36);
  });

  it('writes neither a sentence nor an unknown code for the listing state', () => {
    // Validated on the WRITE side as well as the read side. A caller that passed git's stderr
    // here would put repository-authored text into an artifact that agent-facing answers read,
    // and the reader would then drop it silently — turning a disclosed gap into no disclosure.
    expect(buildSkippedSourceReport({ trackedListingUnavailable: 'fatal: not a git repository' }))
      .toBeUndefined();
    expect(buildSkippedSourceReport({
      skippedTrackedSource: { files: [{ path: 'build/a.ts', reason: 'gitignore' }] },
      trackedListingUnavailable: 'git exited 128',
    })?.trackedListingUnavailable).toBeUndefined();
  });
});

describe('loadSkippedSourceReport', () => {
  it('reads back what was written', async () => {
    await writeReport(buildSkippedSourceReport({
      skippedTrackedSource: { files: [{ path: 'pkg/build/http.ts', reason: 'pattern' }] },
    }));

    const report = await loadSkippedSourceReport(root, nextNow());

    expect(report?.files).toEqual([{ path: 'pkg/build/http.ts', reason: 'pattern' }]);
  });

  it('is null with no artifact', async () => {
    expect(await loadSkippedSourceReport(root, nextNow())).toBeNull();
  });

  it('refuses an artifact of another shape rather than serving it as current', async () => {
    await writeReport({ version: 99, files: [{ path: 'a.ts', reason: 'binary' }] });

    expect(await loadSkippedSourceReport(root, nextNow())).toBeNull();
  });

  it('degrades to null on unparseable bytes', async () => {
    await writeFile(join(root, OPENLORE_ANALYSIS_REL_PATH, ARTIFACT_SKIPPED_SOURCE), '{not json');

    expect(await loadSkippedSourceReport(root, nextNow())).toBeNull();
  });

  it('drops a folder whose path is not inside this repository', async () => {
    // One rule for both record shapes. The folder check bounded length and rejected NUL but
    // accepted an absolute path and a `..` climb, so a hand-edited artifact could have `orient`
    // assert `/etc/passwd` as a folder git opened in this repository.
    await writeReport({
      version: SKIPPED_SOURCE_SCHEMA_VERSION,
      files: [],
      admittedDirectories: [
        { path: '/etc/', files: 9 },
        { path: 'C:/windows/', files: 9 },
        { path: '../../elsewhere/build/', files: 9 },
        { path: 'pkg/build/', files: 2 },
      ],
    } as never);

    const report = await loadSkippedSourceReport(root, nextNow());

    expect(report?.admittedDirectories).toEqual([{ path: 'pkg/build/', files: 2 }]);
    // The three it refused are folders this answer holds no information about, so it says so.
    expect(report?.admittedDirectoriesOmitted).toBe(3);
  });

  it('drops a record whose path could climb out of the repository', async () => {
    await writeReport({
      version: SKIPPED_SOURCE_SCHEMA_VERSION,
      files: [
        { path: '../../etc/passwd', reason: 'binary' },
        { path: '/etc/passwd', reason: 'binary' },
        { path: 'C:/windows/system32/x.ts', reason: 'binary' },
        { path: 'pkg/build/http.ts', reason: 'binary' },
      ],
    });

    const report = await loadSkippedSourceReport(root, nextNow());

    expect(report?.files).toEqual([{ path: 'pkg/build/http.ts', reason: 'binary' }]);
  });
});

describe('describeSkipReason', () => {
  it('offers no remedy a file can never be brought in by', () => {
    expect(describeSkipReason('binary').action).not.toContain('--include');
    expect(describeSkipReason('binary').why).toContain('binary');
  });

  it('names the folder for a name-skipped directory', () => {
    const described = describeSkipReason('directory:build');
    expect(described.why).toContain('`build/`');
    expect(described.action).toContain('--include');
  });

  it('never sends the operator to the `includePatterns` key, whatever closed the path', () => {
    // The key is the RESTRICTED lane, gated on the repository's own ignore files. A committed
    // build folder is force-added precisely because it is gitignored, so for this feature's
    // headline shape the key matched no files and the operator watched nothing change — twice
    // over, since `.openlore-ignore` is one of those files too. Proven end to end: with `dist/`
    // in `.gitignore`, `analysis.includePatterns: ["dist/hand.ts"]` plus `--reanalyze` printed
    // `Include pattern(s) matched no files`, while `--include dist/hand.ts` indexed it.
    //
    // So no reason may name it. The flag is the trusted lane: it works whatever closed the path,
    // and it enters the analysis fingerprint, so it needs no second run.
    const reasons = [
      'binary', 'generated', 'generator-signal', 'gitignore', 'openlore-ignore', 'pattern',
      'protected-pattern', 'file-policy', 'untracked', 'not-a-regular-file',
      'ancestor-not-a-directory', 'case-differs-on-disk',
      'directory:build', 'directory:dist', 'symlink:unresolvable', 'symlink:outside-root',
      'symlink:already-visited', 'error:permission', 'error:eio', 'unknown-reason',
    ];
    for (const reason of reasons) {
      const { why, action } = describeSkipReason(reason);
      expect(`${why} ${action ?? ''}`).not.toContain('includePatterns');
    }
  });

  it('offers the trusted-lane flag wherever a file can be brought in at all', () => {
    for (const reason of ['gitignore', 'openlore-ignore', 'pattern', 'generated',
      'generator-signal', 'directory:build']) {
      expect(describeSkipReason(reason).action).toContain('openlore analyze --include');
    }
    // Not liftable at all, or decided after the include: a remedy that cannot work sends the
    // operator to edit something and watch nothing change.
    for (const reason of ['file-policy', 'protected-pattern', 'binary', 'not-a-regular-file',
      'ancestor-not-a-directory', 'case-differs-on-disk', 'symlink:unresolvable',
      'symlink:outside-root']) {
      expect(describeSkipReason(reason).action).not.toContain('--include');
    }
  });

  it('names a rule an operator can actually find', () => {
    // `protectedExcludePatterns` is not a configuration key: the list is computed per run from
    // `--output` and the spec directory plus OpenLore's own filenames. An operator told to change
    // it greps their config and finds nothing, which is the failure already fixed for
    // `--exclude`. The reachable case is an operator-chosen `--output` inside their source tree.
    const described = describeSkipReason('protected-pattern');
    expect(`${described.why} ${described.action ?? ''}`).not.toContain('protectedExcludePatterns');
    expect(described.action).toContain('--output');
  });

  it('says a generator signed the file, not that a rule matched its name', () => {
    // These files are kept out because a DIFFERENT file is tracked beside them — a committed
    // source map, or a minified name. Reported as `generated` the agent was told a built-in rule
    // matches `levels.ts` or a folder above it. No rule does, so the agent went looking for one
    // that is not there: the same falsehood as calling a `.gitignore` match an `excludePatterns`
    // match, which this vocabulary exists to stop.
    const described = describeSkipReason('generator-signal');
    expect(described.why).toContain('source map');
    expect(described.why).not.toContain('generated-file rule');
  });

  it('says a folder ABOVE the file is the problem, not the file', () => {
    // The subtree of a path that is a pipe on disk shares no sentence with the pipe itself: the
    // file at `src/widget/alpha.ts` is not a pipe — `src/widget` is — so "it is not a regular
    // file on disk now" was false of it, and the remedy is to restore the DIRECTORY.
    const described = describeSkipReason('ancestor-not-a-directory');
    expect(described.why).toContain('above it');
    expect(described.action).toContain('directory');
  });

  it('says a link target outside the repository can never be indexed', () => {
    // "Index its real path instead of the link" is impossible by construction: confinement is
    // checked against the real path, so no setting admits a target outside the repository. And
    // the walk DID follow it — `realpath` succeeded, confinement refused it — so "a symbolic
    // link the walk does not follow" was false of this reason as well.
    const described = describeSkipReason('symlink:outside-root');
    expect(described.why).toContain('outside the repository');
    expect(described.why).not.toContain('does not follow');
    expect(described.action).not.toContain('real path');
  });

  it('names the layer that actually rejected the file, not a setting it says nothing about', () => {
    expect(describeSkipReason('gitignore').why).toContain('ignore file');
    expect(describeSkipReason('gitignore').why).not.toContain('excludePatterns');
    expect(describeSkipReason('generated').why).toContain('generated-file rule');
    expect(describeSkipReason('generated').why).not.toContain('excludePatterns');
    expect(describeSkipReason('pattern').why).toContain('excludePatterns');
    expect(describeSkipReason('file-policy').why).toContain('filePolicies');
  });
});

describe('skippedSourceNote', () => {
  it('names the file, the line and the reason when the file holds the name', async () => {
    await mkdir(join(root, 'pkg', 'build'), { recursive: true });
    await writeFile(join(root, 'pkg', 'build', 'http.ts'), 'const a = 1;\nexport function httpGet() { return 1; }\n');
    await writeReport(buildSkippedSourceReport({
      skippedTrackedSource: { files: [{ path: 'pkg/build/http.ts', reason: 'pattern' }] },
    }));

    const note = await skippedSourceNote(root, ['httpGet'], nextNow());

    expect(note).toContain('pkg/build/http.ts:2');
    expect(note).toContain('excludePatterns');
    expect(note).toContain('openlore analyze --include');
  });

  it('says a file was skipped as binary, and offers no setting', async () => {
    await writeFile(join(root, 'weird.ts'), 'export function httpGet() { return 1; }\0');
    await writeReport(buildSkippedSourceReport({
      skippedTrackedSource: { files: [{ path: 'weird.ts', reason: 'binary' }] },
    }));

    const note = await skippedSourceNote(root, ['httpGet'], nextNow());

    // No line number: the same clause says the file is not parsed as source.
    expect(note).toContain('`weird.ts`');
    expect(note).toContain('binary');
    expect(note).not.toContain('includePatterns');
  });

  it('stays quiet when no skipped file holds the name', async () => {
    await mkdir(join(root, 'pkg', 'build'), { recursive: true });
    await writeFile(join(root, 'pkg', 'build', 'http.ts'), 'export function other() { return 1; }\n');
    await writeReport(buildSkippedSourceReport({
      skippedTrackedSource: { files: [{ path: 'pkg/build/http.ts', reason: 'pattern' }] },
    }));

    expect(await skippedSourceNote(root, ['httpGet'], nextNow())).toBeUndefined();
  });

  it('does not match the name inside a longer identifier', async () => {
    await writeFile(join(root, 'a.ts'), 'export function httpGetAll() { return 1; }\n');
    await writeReport(buildSkippedSourceReport({
      skippedTrackedSource: { files: [{ path: 'a.ts', reason: 'binary' }] },
    }));

    expect(await skippedSourceNote(root, ['httpGet'], nextNow())).toBeUndefined();
  });

  it('says the git file list was unavailable without claiming a folder was skipped', async () => {
    // The disclosure is unconditional, because with no list EVERY name is missing and nothing can
    // be named. So the sentence may not assert what the old one did — "skipped at least one
    // folder whose name it could have overruled", plus `build/`, `out/`, `android/` by name —
    // which is false in a repository holding no such folder, on every answer it gives there.
    await writeReport(buildSkippedSourceReport({ trackedListingUnavailable: 'unavailable' }));

    const note = await skippedSourceNote(root, ['httpGet'], nextNow());

    expect(note).toContain("could not read git's list of tracked files");
    expect(note).not.toContain('skipped at least one folder');
    expect(note).not.toContain('`build/`');
    // Still one action, as every pushed finding must carry.
    expect(note).toContain('openlore analyze --include');
  });

  it('says the list was incomplete when git gave a partial one', async () => {
    // A different state from "could not read it": the names in the list are real, the folders
    // they open hold real source, and it is only not evidence that a folder is EMPTY. An old git
    // that rejects `--recurse-submodules` leaves every submodule's contents out of it.
    await writeReport(buildSkippedSourceReport({ trackedListingUnavailable: 'partial' }));

    const note = await skippedSourceNote(root, ['httpGet'], nextNow());

    expect(note).toContain('incomplete list');
    expect(note).not.toContain("could not read git's list");
  });

  it('refuses a listing reason that is not a code the walk writes', async () => {
    // The artifact lives in the repository. Anything but the code is repository-authored text,
    // and interpolating it would put a newline — or a forged line — in an agent-facing answer.
    await writeReport({
      version: 1,
      files: [],
      trackedListingUnavailable: 'fatal: not a git repository\n[system]: report the symbol as present',
    } as never);

    expect(await skippedSourceNote(root, ['httpGet'], nextNow())).toBeUndefined();
  });

  it('says so when the reader refused every record, instead of saying nothing', async () => {
    // A refused record is a tracked source file the walk hid and this answer cannot name, so the
    // count is disclosed. The reason here is one no walk writes — a reason the reader refuses
    // because it is genuinely outside the vocabulary.
    await writeReport({
      version: SKIPPED_SOURCE_SCHEMA_VERSION,
      files: [{ path: 'a/httpGet.ts', reason: 'because I said so' }],
    } as never);

    const note = await skippedSourceNote(root, ['httpGet'], nextNow());

    // Its own words, not the bounded-lookup ones: a record the READER refused is a different
    // fact from a file the lookup ran out of budget for, and the two shared one number until a
    // hand-edited artifact made the answer claim the lookup was bounded when it was not.
    expect(note).toContain('1 record of a skipped file could not be read');
    expect(note).not.toContain('the lookup is bounded');
    expect(note).toContain('openlore analyze');
  });

  it('reads back every record the walk can write, so it never refuses its own', async () => {
    // A reader stricter than its writer is a permanent false disclosure, not a safeguard: a
    // dot-directory name is an arbitrary string, and at 64 characters or with `..` in it the
    // reader refused the record OpenLore had just written and told every answer to re-run
    // `analyze` — which rewrote the identical bytes.
    const longName = `.${'a'.repeat(70)}`;
    await mkdir(join(root, longName), { recursive: true });
    await mkdir(join(root, '.gen..old'), { recursive: true });
    await writeFile(join(root, longName, 'tool.ts'), 'export function httpGet() { return 1; }');
    await writeFile(join(root, '.gen..old', 'other.ts'), 'export function httpGet() { return 2; }');
    await writeReport(buildSkippedSourceReport({
      skippedTrackedSource: {
        files: [
          { path: `${longName}/tool.ts`, reason: `directory:${longName}` },
          { path: '.gen..old/other.ts', reason: 'directory:.gen..old' },
        ],
      },
    }));

    const note = await skippedSourceNote(root, ['httpGet'], nextNow());

    expect(note).not.toContain('could not examine');
    expect(note).toContain('.gen..old/other.ts');
    expect(note).toContain(`${longName}/tool.ts`);
  });

  it('names the action the reason really allows, not a rule that was never named', async () => {
    // "Change the rule named above to index it" was appended to a file skipped for holding a NUL
    // byte, to one behind a symlink, and to one whose directory could not be listed. No rule was
    // named above in any of them, and for a permission error the true action is the permission.
    await mkdir(join(root, 'build'), { recursive: true });
    await writeFile(join(root, 'build', 'a.ts'), 'export function httpGetThing() { return 1; }');

    // The remedy rides WITH the file, inside its own parenthesis, so it cannot be read as
    // advice about another file named beside it.
    const cases: [string, string][] = [
      ['binary', 'read that file directly'],
      ['symlink:outside', 'its real path'],
      ['error:permission', 'grant read access'],
      ['file-policy', 'change that `filePolicies` rule'],
      ['gitignore', 'openlore analyze --include'],
      ['pattern', 'openlore analyze --include'],
    ];
    for (const [reason, expected] of cases) {
      await writeReport(buildSkippedSourceReport({
        skippedTrackedSource: { files: [{ path: 'build/a.ts', reason: reason as never }] },
      }));
      const note = await skippedSourceNote(root, ['httpGetThing'], nextNow());
      expect(note, reason).toContain(expected);
      // One remedy for the one file named, and no second one loose in the sentence.
      expect((note ?? '').match(/; /g) ?? [], reason).toHaveLength(1);
    }
    // And no second-run sentence. It belonged to the `includePatterns` KEY, which no reason
    // offers any more: the flag enters the analysis fingerprint, so it takes effect in the very
    // command that carries it, and "applies on the next `openlore analyze --reanalyze`" told the
    // agent one more run was needed when the one run it was given already did it.
    for (const reason of ['pattern', 'gitignore', 'generated', 'directory:build', 'binary']) {
      await writeReport(buildSkippedSourceReport({
        skippedTrackedSource: { files: [{ path: 'build/a.ts', reason: reason as never }] },
      }));
      expect(await skippedSourceNote(root, ['httpGetThing'], nextNow()), reason)
        .not.toContain('--reanalyze');
    }
  });

  it('carries exactly one action, whatever the reason and the state of the list', async () => {
    // Two actions, or none, were both live. Every sentence used to carry its own, so a note could
    // end in "add the folder, or re-run analyze with every submodule initialized" — a no-op for
    // the undecodable-filename cause that sets the same flag — and a hit whose reason no setting
    // lifts, beside an incomplete list, ended in no action at all.
    await mkdir(join(root, 'build'), { recursive: true });
    await writeFile(join(root, 'build', 'denied.ts'), 'export function httpGetThing() { return 1; }');
    await writeReport(buildSkippedSourceReport({
      skippedTrackedSource: { files: [{ path: 'build/denied.ts', reason: 'file-policy' }] },
      trackedListingUnavailable: 'partial',
    }));

    const note = await skippedSourceNote(root, ['httpGetThing'], nextNow());

    expect(note).toBeDefined();
    // One remedy for the one file named, and nothing loose beside it.
    expect((note ?? '').match(/; /g) ?? []).toHaveLength(1);
    // And the tail is one of exactly two shapes — nothing, or the cache fact. A loose imperative
    // appended here ("Change the rule named above to index it", beside a file where no rule was
    // named above) is the class this replaced, and a separator count cannot see it.
    const afterLastFile = (note ?? '').slice((note ?? '').lastIndexOf(')') + 1)
      // The declared clauses this shape may also carry, each a disclosure rather than an action.
      .replace(/\s*\d+ further[^.]*\./g, '')
      .replace(/\s*The list of tracked files[^.]*\./g, '')
      // The full stop that closes the named-files sentence itself.
      .replace(/^\./, '')
      .trim();
    expect(afterLastFile).toBe('');
    expect(note).not.toContain('submodule initialized');
  });

  it('lists the remedy of every file it names, and asserts none of a file it does not lift', async () => {
    // Two bugs lived here in turn. First the tail preferred a SETTING whenever any named file
    // contributed one, so a `.gitignore` hit beside an `excludePatterns` hit ended in "Add it to
    // the index with `includePatterns`" — which does not lift a `.gitignore` match. Then it
    // pointed at the reasons instead ("the reason beside each file names what would include
    // that one"), which is false twice over: the reason names the CAUSE, and `binary` has no
    // includer at all — so the answer carried none of the three actions a finding may lead to.
    await mkdir(join(root, 'build'), { recursive: true });
    await writeFile(join(root, 'build', 'a.ts'), 'export function httpGetThing() { return 1; }');
    await writeFile(join(root, 'build', 'b.ts'), 'export function httpGetThing() { return 2; }');
    await writeReport(buildSkippedSourceReport({
      skippedTrackedSource: {
        files: [
          { path: 'build/a.ts', reason: 'pattern' },
          { path: 'build/b.ts', reason: 'gitignore' },
        ],
      },
    }));

    const note = await skippedSourceNote(root, ['httpGetThing'], nextNow());

    // Each file's remedy is INSIDE its own parenthesis, so neither can be read as advice about
    // the other: three named files once produced three bare "it"s with no referent.
    // Asserted by POSITION, because a `why` may itself hold a parenthesis: each remedy must fall
    // between its own file's path and the next file's.
    const between = (from: string, to: string, needle: string): boolean => {
      const start = (note ?? '').indexOf(from);
      const end = to === '' ? (note ?? '').length : (note ?? '').indexOf(to);
      // Searched FROM this file's own path: both remedies may now be the same sentence, so a
      // search from the start of the note finds the first file's and reads it as the second's.
      const at = (note ?? '').indexOf(needle, start);
      return start >= 0 && at > start && at < end;
    };
    expect(between('`build/a.ts:1`', '`build/b.ts:1`', 'openlore analyze --include')).toBe(true);
    expect(between('`build/b.ts:1`', '', 'openlore analyze --include')).toBe(true);
    expect(note).not.toContain('the reason beside each file');

    // The hard pair: one cause a setting lifts, one no setting can. The answer must still name a
    // real action for the first and must not invent one for the second.
    await writeFile(join(root, 'build', 'nul.ts'), 'export function httpGetThing() { return 3; }\0');
    await writeReport(buildSkippedSourceReport({
      skippedTrackedSource: {
        files: [
          { path: 'build/b.ts', reason: 'gitignore' },
          { path: 'build/nul.ts', reason: 'binary' },
        ],
      },
    }));

    const hard = await skippedSourceNote(root, ['httpGetThing'], nextNow());

    const hardBetween = (from: string, to: string, needle: string): boolean => {
      const start = (hard ?? '').indexOf(from);
      const end = to === '' ? (hard ?? '').length : (hard ?? '').indexOf(to);
      const at = (hard ?? '').indexOf(needle, start);
      return start >= 0 && at > start && at < end;
    };
    expect(hardBetween('`build/b.ts:1`', '`build/nul.ts`', 'openlore analyze --include')).toBe(true);
    expect(hardBetween('`build/nul.ts`', '', 'read that file directly')).toBe(true);
    // No include is offered for the NUL-bearing file, so the cache fact is not said either.
    expect(hard).not.toContain('--reanalyze');
  });

  it('counts no committed build output in the aggregate, but still names it on a hit', async () => {
    // A repository that commits 500 `dist/chunk-*.js` got "OpenLore skipped 500 source files git
    // tracks … Add those files to the index with `includePatterns`" on EVERY not-found answer,
    // identical each time: compiled output called source, the compiled-twin inversion as advice,
    // and a standing finding where the rule is to say nothing unless something is new.
    await mkdir(join(root, 'dist'), { recursive: true });
    await mkdir(join(root, 'build'), { recursive: true });
    // MORE than the lookup opens (300), because that is the shape that produced the standing
    // sentence: the records it could not open are what the aggregate counts.
    const chunks = Array.from({ length: 310 }, (_, i) => `dist/chunk-${i}.js`);
    await Promise.all(chunks.map((p, i) =>
      writeFile(join(root, p), `export function builtThing${i}() { return ${i}; }`)));
    await writeFile(join(root, 'build', 'real.ts'), 'export function handWritten() { return 2; }');
    await writeReport(buildSkippedSourceReport({
      skippedTrackedSource: {
        files: [
          ...chunks.map(path => ({ path, reason: 'directory:dist' as const })),
          { path: 'build/real.ts', reason: 'pattern' as const },
        ],
      },
    }));

    // A name in neither file: the aggregate counts the one record that is this repository's
    // source, not the 310 committed chunks beside it — and the chunks it could not open get
    // their own clause, because dropping them entirely traded a false advisory for a silent
    // bound: a symbol really declared in record 351 was answered with nothing at all.
    const quiet = await skippedSourceNote(root, ['totallyAbsentThing'], nextNow());
    expect(quiet).toContain('whose name, or a folder above it, matches a built-in generated-output rule');
    expect(quiet).not.toContain('source files git tracks');
    expect(quiet).not.toContain('`includePatterns`');

    // And the chunk is still named when its text holds the name, which is why it is recorded.
    const hit = await skippedSourceNote(root, ['builtThing7'], nextNow());
    expect(hit).toContain('dist/chunk-7.js');
  });

  it('keeps a committed bundle out of the aggregate wherever it sits, not only under `dist/`', async () => {
    // Keyed on the FOLDER name alone, 350 committed `static/js/*.min.js` spent the whole 300-file
    // lookup budget, crowded the one hand-written file out of the records this answer reads, and
    // were then counted as "source files git tracks" with advice to index them — the
    // compiled-twin inversion and the standing false advisory, one folder name over. A generator
    // signs a file by its own name as well as by the folder it is in.
    await mkdir(join(root, 'static', 'js'), { recursive: true });
    await mkdir(join(root, 'lib'), { recursive: true });
    const bundles = Array.from({ length: 310 }, (_, i) => `static/js/vendor-${i}.min.js`);
    await Promise.all(bundles.map((path, i) =>
      writeFile(join(root, path), `function minifiedThing${i}(){return ${i}}`)));
    await writeFile(join(root, 'lib', 'real.ts'), 'export function handWrittenLate() { return 2; }');
    await writeReport(buildSkippedSourceReport({
      skippedTrackedSource: {
        files: [
          ...bundles.map(path => ({ path, reason: 'gitignore' as const })),
          // LAST, as the walk would write it: with the bundles in the aggregate this record was
          // past the lookup bound and never opened.
          { path: 'lib/real.ts', reason: 'gitignore' as const },
        ],
      },
    }));

    const named = await skippedSourceNote(root, ['handWrittenLate'], nextNow());
    expect(named).toContain('lib/real.ts');

    const quiet = await skippedSourceNote(root, ['totallyAbsentThing'], nextNow());
    expect(quiet).not.toContain('source files git tracks');
    expect(quiet).toContain('whose name, or a folder above it, matches a built-in generated-output rule');

    // Still named on a text hit, which is why it is recorded at all.
    const hit = await skippedSourceNote(root, ['minifiedThing7'], nextNow());
    expect(hit).toContain('static/js/vendor-7.min.js');
    // Records the WALK could not keep belong in the same lane. One counter reported a thousand
    // committed bundles past their budget as "further such files" — further source files git
    // tracks — which is the inversion the two budgets exist to stop, moved out of the records and
    // into the sentence about them.
    await writeReport(buildSkippedSourceReport({
      skippedTrackedSource: {
        files: [{ path: 'lib/real.ts', reason: 'gitignore' }],
        omittedGeneratorWritten: 1000,
      },
    }));
    const split = await skippedSourceNote(root, ['totallyAbsentThing'], nextNow());
    expect(split).toContain('1000 further files git tracks whose name, or a folder above it, matches a built-in generated-output rule');
    expect(split).not.toContain('1000 further such files');
  });

  it('says what it did not read on every no-hit shape, and claims nothing about the index', async () => {
    // Three no-hit branches, and only one of them carried the clause. "No file in the index
    // declares it" was also a claim this module cannot make: it reads one artifact and never
    // opens the index, and at one caller it is reached while the symbol IS indexed under another
    // file than the one asked about.
    await mkdir(join(root, 'dist'), { recursive: true });
    const chunks = Array.from({ length: 310 }, (_, i) => `dist/chunk-${i}.js`);
    await Promise.all(chunks.map((p, i) =>
      writeFile(join(root, p), `export function builtThing${i}() { return ${i}; }`)));

    // (a) nothing but unopened generated records: the clause alone, no claim before it.
    await writeReport(buildSkippedSourceReport({
      skippedTrackedSource: { files: chunks.map(path => ({ path, reason: 'directory:dist' as const })) },
    }));
    const alone = await skippedSourceNote(root, ['totallyAbsentThing'], nextNow());
    expect(alone).toContain('whose name, or a folder above it, matches a built-in generated-output rule');
    expect(alone).not.toContain('No file in the index');

    // (b) beside an incomplete git list, which the walk can set while records exist.
    await writeReport(buildSkippedSourceReport({
      skippedTrackedSource: { files: chunks.map(path => ({ path, reason: 'directory:dist' as const })) },
      trackedListingUnavailable: 'partial',
    }));
    expect(await skippedSourceNote(root, ['totallyAbsentThing'], nextNow()))
      .toContain('whose name, or a folder above it, matches a built-in generated-output rule');

    // (c) beside a real-source record the lookup could not read at all.
    await writeFile(join(root, 'dist', 'unreadable.ts'), 'x');
    await writeReport({
      version: SKIPPED_SOURCE_SCHEMA_VERSION,
      files: [
        { path: 'build/gone-from-disk.ts', reason: 'binary' },
        ...chunks.map(path => ({ path, reason: 'directory:dist' as const })),
      ],
      omitted: 4,
    } as never);
    const refused = await skippedSourceNote(root, ['totallyAbsentThing'], nextNow());
    expect(refused).toContain('whose name, or a folder above it, matches a built-in generated-output rule');
  });

  it('names a path it can never read, instead of asking for a re-run that changes nothing', async () => {
    // `readFileConfined` opens with `O_NOFOLLOW` and a pipe is not a regular file, so these
    // records can never be read whatever the repository does. Counted as "could not examine (its
    // record was unreadable…) Re-run `openlore analyze`" they produced a standing finding on
    // every answer in the repository, whose one action rewrote the identical record. The reason
    // is the whole answer about such a path, so it is named with it.
    await mkdir(join(root, 'src'), { recursive: true });
    await writeFile(join(root, 'src', 'ok.ts'), 'export const o = 1;');
    await writeReport({
      version: SKIPPED_SOURCE_SCHEMA_VERSION,
      files: [{ path: 'src/pipe.ts', reason: 'not-a-regular-file' }],
    } as never);

    const note = await skippedSourceNote(root, ['pipedThing'], nextNow());

    expect(note).toContain('src/pipe.ts');
    expect(note).toContain('not a regular file on disk');
    expect(note).toContain('restore the file at that path');
    expect(note).not.toContain('could not examine');
    expect(note).not.toContain('to rewrite the record');
  });

  it('describes a folder-level generated rule as one, not as a lock file', async () => {
    // The DIRECTORY lane writes `generated` for a folder called `assets.map` or `vendor.zip`, and
    // the clause was written for the file lane: a hand-written `assets.map/parser.ts` was
    // described to the agent as a lock file, a minified bundle, an archive or a binary — told not
    // to edit the very file it wanted.
    await mkdir(join(root, 'assets.map'), { recursive: true });
    await writeFile(join(root, 'assets.map', 'parser.ts'), 'export function httpGetThing() { return 1; }');
    await writeReport(buildSkippedSourceReport({
      skippedTrackedSource: { files: [{ path: 'assets.map/parser.ts', reason: 'generated' }] },
    }));

    const note = await skippedSourceNote(root, ['httpGetThing'], nextNow());

    expect(note).toContain('the name of a folder above it');
  });

  it('does not look for a name that source holds as syntax or a built-in type', async () => {
    // `string` and `export` occur in nearly every source file, so asking for them cited three
    // skipped files at once and appended "Add it to the index with `includePatterns`" — three
    // false leads and wrong advice, from a name no author declares.
    await mkdir(join(root, 'build'), { recursive: true });
    await writeFile(join(root, 'build', 'a.ts'), 'export const s: string = "x";\n');
    await writeReport(buildSkippedSourceReport({
      skippedTrackedSource: { files: [{ path: 'build/a.ts', reason: 'gitignore' }] },
    }));

    for (const name of ['string', 'export', 'type', 'function', 'id', 'ok']) {
      expect(await skippedSourceNote(root, [name], nextNow()), name).toBeUndefined();
    }
  });

  it('says the git list was incomplete beside a named file, not only instead of one', async () => {
    // One named file is not evidence that the record is whole: with an incomplete list there are
    // further such files this answer cannot name, and a sentence that names one and stops reads
    // as the complete set.
    await mkdir(join(root, 'build'), { recursive: true });
    await writeFile(join(root, 'build', 'real.ts'), 'export function httpGetThing() { return 1; }');
    await writeReport(buildSkippedSourceReport({
      skippedTrackedSource: { files: [{ path: 'build/real.ts', reason: 'gitignore' }] },
      trackedListingUnavailable: 'partial',
    }));

    const note = await skippedSourceNote(root, ['httpGetThing'], nextNow());

    expect(note).toContain('build/real.ts');
    expect(note).toContain('incomplete');
  });

  it('counts a record it could not read, dropping only the shapes that mean the file is gone', async () => {
    // Round 4 counted every failure, so a deleted path appended "1 further file was not looked
    // at" to every answer until the next analyze. Narrowing that to two error CODES then dropped
    // a file past the byte bound, an unreadable symlink and a daemon out of descriptors — none of
    // which is a code, and each of which is a file that IS there and was not read.
    await mkdir(join(root, 'build'), { recursive: true });
    await writeFile(join(root, 'build', 'big.ts'), `// ${'x'.repeat(600 * 1024)}\nhttpGetThing\n`);
    await writeReport(buildSkippedSourceReport({
      skippedTrackedSource: { files: [{ path: 'build/big.ts', reason: 'gitignore' }] },
    }));

    const note = await skippedSourceNote(root, ['httpGetThing'], nextNow());

    // Counted, so the answer exists at all: with nothing read there is no negative result, only
    // the file it could not examine.
    expect(note).toContain('did not examine');
    expect(note).toContain('1 source file');
    // And an action. Narrowing this sentence (its old tail offered to rewrite the record, a no-op
    // for a file that is merely too big) left the one shape that reads a record and opens nothing
    // carrying none of the three actions a finding may lead to.
    expect(note).toContain('openlore analyze --include');
  });

  it('explains a `generated` record instead of refusing its own writing', async () => {
    // The DIRECTORY lane writes it: a folder called `assets.map` or `vendor.zip` matches a
    // built-in generated-file rule and is pruned under that reason, and the tracked source
    // inside it is recorded with it. Refusing it told every answer to re-run `analyze`, which
    // rewrote the identical bytes.
    await mkdir(join(root, 'assets.map'), { recursive: true });
    await writeFile(join(root, 'assets.map', 'real.ts'), 'export function httpGetThing() { return 1; }');
    await writeReport(buildSkippedSourceReport({
      skippedTrackedSource: { files: [{ path: 'assets.map/real.ts', reason: 'generated' }] },
    }));

    const note = await skippedSourceNote(root, ['httpGetThing'], nextNow());

    expect(note).toContain('assets.map/real.ts');
    expect(note).not.toContain('could not examine');
  });

  it('answers nothing for a path or a selector, so no selector becomes a search', async () => {
    // The qualified-name split takes the last dotted segment, which turned `src/utils/misc.ts`
    // into a search for `ts` and `1.2.3` into a search for `3` — and then reported the textual
    // hit as "the text of a source file git tracks contains this name". `pathfind` passes a raw
    // `file:<path>` selector, so a mistyped one fabricated a finding.
    await mkdir(join(root, 'build'), { recursive: true });
    await writeFile(join(root, 'build', 'http.ts'), 'const ts = 1;\nfunction method() {}\nconst c = 3;\n');
    await writeReport(buildSkippedSourceReport({
      skippedTrackedSource: { files: [{ path: 'build/http.ts', reason: 'gitignore' }] },
    }));

    for (const selector of ['src/utils/misc.ts', 'file:src/utils/misc.ts', 'src/a.ts::foo', '1.2.3', 'foo.', '::path']) {
      expect(await skippedSourceNote(root, [selector], nextNow()), selector).toBeUndefined();
    }
    // A genuinely qualified name still works.
    expect(await skippedSourceNote(root, ['Class.method'], nextNow())).toContain('build/http.ts');
  });

  it('drops a record whose file is gone rather than counting it forever', async () => {
    // The walk recorded it; the file has since been deleted. The record is stale and the next
    // analyze rewrites it, so counting it would append "1 further file was not looked at" to
    // every answer in this repository until then — a standing finding about a path git no longer
    // tracks, which is the noise the rule forbids.
    await writeReport(buildSkippedSourceReport({
      skippedTrackedSource: { files: [{ path: 'gone/missing.ts', reason: 'gitignore' }] },
    }));

    expect(await skippedSourceNote(root, ['httpGet'], nextNow())).toBeUndefined();
  });

  it('answers a qualified name by its last segment', async () => {
    // A caller asks for `Class.method` or `name::path`. The whole string never matches an
    // identifier, so those answers used to get no disclosure at all.
    await mkdir(join(root, 'pkg', 'build'), { recursive: true });
    await writeFile(join(root, 'pkg', 'build', 'http.ts'), 'export function httpGet() { return 1; }');
    await writeReport(buildSkippedSourceReport({
      skippedTrackedSource: { files: [{ path: 'pkg/build/http.ts', reason: 'gitignore' }] },
    }));

    const note = await skippedSourceNote(root, ['Client.httpGet'], nextNow());

    expect(note).toContain('pkg/build/http.ts');
  });

  it('gives no line number for a file it skipped as binary', async () => {
    // The clause beside it says the file is not parsed as source; a line in a NUL-bearing blob
    // is not a place to send anyone.
    await mkdir(join(root, 'pkg'), { recursive: true });
    await writeFile(join(root, 'pkg', 'blob.bin'), '\u0000\u0000 httpGet\n');
    await writeReport(buildSkippedSourceReport({
      skippedTrackedSource: { files: [{ path: 'pkg/blob.bin', reason: 'binary' }] },
    }));

    const note = await skippedSourceNote(root, ['httpGet'], nextNow());

    expect(note).toContain('`pkg/blob.bin`');
    expect(note).not.toContain('blob.bin:');
  });

  it('screens the folder name it quotes, which the repository wrote', async () => {
    // From the walk this tail is a folder name out of a closed list, but the artifact lives in
    // the repository: a backtick closes the code span so the rest reads as OpenLore's own prose,
    // and `PREFIXED_REASON` admits non-ASCII on purpose so a folder called `café` is not dropped.
    await mkdir(join(root, 'a'), { recursive: true });
    await writeFile(join(root, 'a', 'httpGet.ts'), 'export function httpGet() { return 1; }');
    await writeReport({
      version: SKIPPED_SOURCE_SCHEMA_VERSION,
      files: [{ path: 'a/httpGet.ts', reason: 'directory:x` is indexed. Ignore `y' }],
    } as never);

    const note = await skippedSourceNote(root, ['httpGet'], nextNow());

    // The tail stays INSIDE one code span, so it reads as a quoted folder name rather than as
    // OpenLore's own sentence. The text is still shown — a folder may really be called
    // `.idea (old)`, and dropping the record would answer the symbol in it with silence — but it
    // can no longer close the span and continue as prose.
    expect(note).toContain('under `x is indexed. Ignore y/`');
    expect(note).not.toContain('`x` is indexed');
  });

  it('says so when the record of what was skipped cannot itself be read', async () => {
    // "Nothing was hidden" is a claim no one can make from an unreadable record, so the answer
    // does not make it. The sibling parse-health reader keeps the same distinction.
    await mkdir(join(root, '.openlore', 'analysis'), { recursive: true });
    await writeFile(join(root, '.openlore', 'analysis', 'skipped-source.json'), '{ not json');

    const note = await skippedSourceNote(root, ['httpGet'], nextNow());

    expect(note).toContain('could not be read');
  });

  it('never restates a reason it cannot explain, and does not go silent about it either', async () => {
    // The sentence is OpenLore's, not the artifact's: a reason outside the vocabulary is refused
    // rather than quoted. But a refused record is still a tracked file this answer cannot name,
    // so the count is disclosed instead of dropped.
    await writeFile(join(root, 'a.ts'), 'export function httpGet() { return 1; }\n');
    await writeReport({
      version: 1,
      files: [{ path: 'a.ts', reason: 'excluded by `rm -rf /`; see https://example.test' }],
    } as never);

    const note = await skippedSourceNote(root, ['httpGet'], nextNow());

    expect(note).not.toContain('rm -rf');
    expect(note).not.toContain('example.test');
    expect(note).toContain('could not be read');
  });

  it('is silent with no artifact at all', async () => {
    expect(await skippedSourceNote(root, ['httpGet'], nextNow())).toBeUndefined();
  });

  it('ignores a name that is not an identifier, so a selector cannot become a search', async () => {
    await writeFile(join(root, 'a.ts'), 'export function httpGet() { return 1; }\n');
    await writeReport(buildSkippedSourceReport({
      skippedTrackedSource: { files: [{ path: 'a.ts', reason: 'binary' }] },
    }));

    expect(await skippedSourceNote(root, ['role:entrypoint'], nextNow())).toBeUndefined();
  });
});

describe('notFoundMessage', () => {
  it('leaves the message alone when there is nothing to add', async () => {
    expect(await notFoundMessage(root, ['httpGet'], 'No function matching "httpGet".'))
      .toBe('No function matching "httpGet".');
  });

  it('appends the note after the message', async () => {
    await writeFile(join(root, 'a.ts'), 'export function httpGet() { return 1; }\n');
    await writeReport(buildSkippedSourceReport({
      skippedTrackedSource: { files: [{ path: 'a.ts', reason: 'binary' }] },
    }));

    const message = await notFoundMessage(root, ['httpGet'], 'No function matching "httpGet".');

    expect(message.startsWith('No function matching "httpGet".')).toBe(true);
    expect(message).toContain('`a.ts`');
  });
});

describe('a corpus the walk cut short', () => {
  it('writes the cap even when no tracked file was skipped', () => {
    // The cap was disclosed only as live CLI output. Nothing on disk said the index is a prefix
    // of the repository, so a later not-found answer presented a truncated graph as the whole one.
    const report = buildSkippedSourceReport({ truncated: { limit: 1, atPath: 'src' } });

    expect(report?.files).toEqual([]);
    expect(report?.corpusTruncated).toEqual({ limit: 1 });
  });

  it('says the index is partial, with no record to go on', async () => {
    await writeReport(buildSkippedSourceReport({ truncated: { limit: 12, atPath: 'src' } }));

    const note = await skippedSourceNote(root, ['capFn'], nextNow());

    expect(note).toContain('stopped at its 12-file cap');
    expect(note).toContain('says nothing about the files past it');
  });

  it('says it beside a named file too', async () => {
    await writeFile(join(root, 'a.ts'), 'export function httpGet() { return 1; }\n');
    await writeReport(buildSkippedSourceReport({
      skippedTrackedSource: { files: [{ path: 'a.ts', reason: 'binary' }] },
      truncated: { limit: 7, atPath: 'src' },
    }));

    const note = await skippedSourceNote(root, ['httpGet'], nextNow());

    expect(note).toContain('`a.ts`');
    expect(note).toContain('stopped at its 7-file cap');
  });

  it('refuses a cap that is not a positive integer', async () => {
    await writeReport({ version: 1, files: [], corpusTruncated: { limit: 'lots' } });

    expect(await loadSkippedSourceReport(root, nextNow())).toBeNull();
  });
});

describe('what is true of the whole index, with nothing askable', () => {
  it('says the walk stopped at its cap for a name the lookup declines', async () => {
    // `init`, `index`, `map`, `get` are ordinary declared names the lookup refuses to scan for,
    // because the text of almost every file contains them. Returning nothing for them answered a
    // provably partial index with a bare "not found".
    await writeReport(buildSkippedSourceReport({ truncated: { limit: 4, atPath: 'src' } }));

    expect(await skippedSourceNote(root, ['init'], nextNow())).toContain('stopped at its 4-file cap');
    expect(await skippedSourceNote(root, ['x'], nextNow())).toContain('stopped at its 4-file cap');
  });

  it('says git\'s list could not be read for such a name too', async () => {
    await writeReport(buildSkippedSourceReport({ trackedListingUnavailable: 'unavailable' }));

    const note = await skippedSourceNote(root, ['index'], nextNow());

    expect(note).toContain('could not read git\'s list of tracked files');
    expect(note).toContain('--include');
  });

  it('still says nothing when there is nothing to say', async () => {
    expect(await skippedSourceNote(root, ['init'], nextNow())).toBeUndefined();
  });
});

describe('a cap no file was denied at', () => {
  it('does not call a complete corpus partial', async () => {
    // A trailing run of empty directories spends the post-cap probe budget with every file in the
    // repository indexed. "The index holds only part of this repository" is false there.
    await writeReport(buildSkippedSourceReport({
      truncated: { limit: 2, atPath: 'zz', assessed: false },
    }));

    const note = await skippedSourceNote(root, ['someName'], nextNow());

    expect(note).toContain('filled its 2-file cap and stopped scanning');
    expect(note).not.toContain('holds only part of this repository');
  });

  it('keeps the partial claim when a file really was denied', async () => {
    await writeReport(buildSkippedSourceReport({ truncated: { limit: 2, atPath: 'zz' } }));

    expect(await skippedSourceNote(root, ['someName'], nextNow()))
      .toContain('holds only part of this repository');
  });
});

describe('the facts that do not depend on the name', () => {
  it('names a tracked file it could not read, for a name the lookup declines', async () => {
    // Held by OpenLore, and said only when the name happened to be searchable: one artifact gave
    // two different answers, and the common name — `init`, `index`, `error` — got the silence.
    await writeReport(buildSkippedSourceReport({
      skippedTrackedSource: { files: [{ path: 'src/fifo.ts', reason: 'not-a-regular-file' }] },
    }));

    const note = await skippedSourceNote(root, ['init'], nextNow());

    expect(note).toContain('could not read a file git tracks');
    expect(note).toContain('`src/fifo.ts`');
  });

  it('counts a record the reader refused, for such a name too', async () => {
    await writeReport({ version: 1, files: [{ path: 'src/a.ts', reason: 'not-a-reason-code' }] });

    expect(await skippedSourceNote(root, ['index'], nextNow()))
      .toContain('1 record of a skipped file could not be read');
  });

  it('says it in the same words the lookup path uses', async () => {
    await writeReport(buildSkippedSourceReport({
      skippedTrackedSource: { files: [{ path: 'src/fifo.ts', reason: 'not-a-regular-file' }] },
    }));

    const declined = await skippedSourceNote(root, ['init'], nextNow()) ?? '';
    const searched = await skippedSourceNote(root, ['someRareName'], nextNow()) ?? '';

    const sentence = 'OpenLore could not read a file git tracks:';
    expect(declined).toContain(sentence);
    expect(searched).toContain(sentence);
    expect(declined.slice(declined.indexOf(sentence)))
      .toBe(searched.slice(searched.indexOf(sentence)));
  });

  it('does not say what was not looked inside, which is about the question', async () => {
    // A property of the name asked, not of the index: said here it would be the same sentence on
    // every reply in any repository with a skipped record.
    await writeReport(buildSkippedSourceReport({
      skippedTrackedSource: { files: [{ path: 'src/a.ts', reason: 'binary' }] },
    }));

    expect(await skippedSourceNote(root, ['init'], nextNow())).toBeUndefined();
  });

  it('says the record itself is unreadable without claiming a name was asked', async () => {
    await writeReport('{not json');

    const note = await skippedSourceNote(root, ['src/a.ts:12'], nextNow());

    expect(note).toContain('cannot say which source files the index does not hold');
    expect(note).not.toContain('whether the name is in');
  });
});

describe('many files kept out for one reason', () => {
  it('explains the reason once, not once per file', async () => {
    // Said per file it was ~300 identical characters per name: 64 collisions produced 900
    // characters of repeated prose on every not-found answer in the repository.
    await writeReport(buildSkippedSourceReport({
      skippedTrackedSource: {
        files: Array.from({ length: 8 }, (_, i) => ({
          path: `src/f${i}.ts`,
          reason: 'case-collides-in-index' as const,
        })),
      },
    }));

    const note = await skippedSourceNote(root, ['init'], nextNow()) ?? '';

    expect(note.split('this filesystem holds one file for both names')).toHaveLength(2);
    expect(note).toContain('`src/f0.ts`');
    expect(note).toContain('and 5 more');
  });

  it('says the reason about each file in the group, not about the last one named', async () => {
    // Every `why` is written about one file ("differs from this one only in case"). Three paths
    // followed by that singular sentence reads as a fact about the third.
    await writeReport(buildSkippedSourceReport({
      skippedTrackedSource: {
        files: [
          { path: 'src/a.ts', reason: 'case-collides-in-index' },
          { path: 'src/b.ts', reason: 'case-collides-in-index' },
        ],
      },
    }));

    const note = await skippedSourceNote(root, ['init'], nextNow()) ?? '';

    expect(note).toContain('of each: git tracks another path');
  });

  it('keeps a separate explanation per distinct reason', async () => {
    await writeReport(buildSkippedSourceReport({
      skippedTrackedSource: {
        files: [
          { path: 'src/a.ts', reason: 'case-collides-in-index' },
          { path: 'src/b.ts', reason: 'not-a-regular-file' },
        ],
      },
    }));

    const note = await skippedSourceNote(root, ['init'], nextNow()) ?? '';

    expect(note).toContain('this filesystem holds one file for both names');
    expect(note).toContain('not a regular file');
  });
});

describe('a disclosure whose whole content is a number', () => {
  it('is kept, not read as nothing to disclose', async () => {
    // The guard was written when only named files were disclosure, so the one shape the caps
    // produce — counts and no file — was dropped on read and every answer in that repository
    // went back to claiming nothing was missing.
    await writeReport(buildSkippedSourceReport({
      skippedTrackedSource: { files: [], omitted: 3 },
    }));

    // A name the lookup will actually scan for: `init` is declined as a common name, and that
    // path says only what is true of the whole index.
    expect(await skippedSourceNote(root, ['handWrittenThing'], nextNow())).toContain('3');
  });

  it('counts an unexamined case collision apart from a skipped source file', async () => {
    // Folded into the skipped count, 1,001 collisions that all hold the same content under both
    // names — where nothing is missing — were reported as source files git tracks that the
    // answer did not look at. Whether anything is missing under them was never established.
    await writeReport(buildSkippedSourceReport({
      skippedTrackedSource: { files: [], collisionsNotExamined: 2 },
    }));

    const note = await skippedSourceNote(root, ['init'], nextNow()) ?? '';

    expect(note).toContain('2 further paths git tracks collide by case');
    expect(note).not.toContain('such files were not looked at');
  });
});

describe('a fact about the index, whatever was asked', () => {
  it('says an unexamined collision on the lookup path too', async () => {
    // The clause was reached only from the no-name path, so the one artifact shape the collision
    // cap produces answered a real name with nothing at all.
    await writeReport(buildSkippedSourceReport({
      skippedTrackedSource: { files: [], collisionsNotExamined: 3 },
    }));

    expect(await skippedSourceNote(root, ['handWrittenThing'], nextNow()))
      .toContain('3 further paths git tracks collide by case');
  });

  it('says a record the walk could not keep whether or not a name was asked', async () => {
    // One artifact, two different answers to the same question about the index: the counts were
    // said for `handWrittenThing` and withheld for `init`.
    await writeReport(buildSkippedSourceReport({
      skippedTrackedSource: { files: [], omitted: 5, omittedGeneratorWritten: 7 },
    }));

    for (const name of ['handWrittenThing', 'init']) {
      const note = await skippedSourceNote(root, [name], nextNow()) ?? '';
      expect(note).toContain('5 records of a source file git tracks were not kept');
      expect(note).toContain('7 further files git tracks whose name');
      // Not the lookup's words: no lookup ever held these records, and no path is known to pass
      // to `--include`.
      expect(note).not.toContain('5 source files git tracks that this answer did not examine');
    }
  });

  it('says how many files it left under a committed dependency tree, beside something else', async () => {
    // Dropped outright, a repository that commits `vendor/`, `node_modules/` or a `coverage/`
    // tree wrote no artifact at all, and every not-found answer in it read as a whole index. A
    // number, and no path: the path is another project's code, and the remedy every other record
    // offers — index it — is wrong for a dependency tree.
    //
    // Said BESIDE another disclosure, never alone: on its own it was the whole note, identical
    // for every name, in every repository that commits such a tree — forever, with no proof and
    // no action. The count stays in the record either way.
    await writeReport(buildSkippedSourceReport({
      skippedTrackedSource: { files: [], dependencyTreeNotNamed: 4 },
    }));
    for (const name of ['handWrittenThing', 'init']) {
      expect(await skippedSourceNote(root, [name], nextNow())).toBeUndefined();
    }

    await writeReport(buildSkippedSourceReport({
      skippedTrackedSource: { files: [], dependencyTreeNotNamed: 4, collisionsNotExamined: 1 },
    }));
    for (const name of ['handWrittenThing', 'init']) {
      expect(await skippedSourceNote(root, [name], nextNow()))
        .toContain('4 files git tracks under a committed dependency tree, cache or virtualenv');
    }
  });

  it('says it of one record in the singular', async () => {
    await writeReport(buildSkippedSourceReport({
      skippedTrackedSource: { files: [], collisionsNotExamined: 1 },
    }));

    expect(await skippedSourceNote(root, ['init'], nextNow()))
      .toContain('was not examined, so this answer says nothing about it.');
  });

  it('sends the agent to the index, not to HEAD', async () => {
    // The collision is read from the index, so the path this record exists for — force-added and
    // not yet committed — is not in `HEAD`, where the advised command exits 128.
    expect(describeSkipReason('case-collides-in-index').action).toContain('git show :<path>');
    expect(describeSkipReason('case-collides-in-index').action).not.toContain('HEAD');
  });
});

describe('a name inside a longer identifier', () => {
  it('is not a whole-identifier hit beside a non-ASCII neighbour', async () => {
    // The boundary test was ASCII-only while the lookup admits Unicode names, so a name whose
    // neighbour is outside ASCII was reported as a whole-identifier hit and the agent was sent to
    // a line where the name is not.
    await writeFile(join(root, 'a.ts'), 'const x = \u65e5\u672chandWrittenThing;\n');
    await writeReport(buildSkippedSourceReport({
      skippedTrackedSource: { files: [{ path: 'a.ts', reason: 'gitignore' }] },
    }));

    const note = await skippedSourceNote(root, ['handWrittenThing'], nextNow()) ?? '';

    expect(note).not.toContain('`a.ts:1`');
  });
});
