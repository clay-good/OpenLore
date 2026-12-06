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

  it('carries the files, the dropped count and the missing-list reason', () => {
    expect(buildSkippedSourceReport({
      skippedTrackedSource: { files: [{ path: 'pkg/build/http.ts', reason: 'binary' }], omitted: 4 },
      trackedListingUnavailable: 'not a git work tree',
    })).toEqual({
      version: SKIPPED_SOURCE_SCHEMA_VERSION,
      files: [{ path: 'pkg/build/http.ts', reason: 'binary' }],
      omitted: 4,
      trackedListingUnavailable: 'not a git work tree',
    });
  });

  it('is present on a missing git list alone, so no answer can imply a whole index', () => {
    expect(buildSkippedSourceReport({ trackedListingUnavailable: 'git exited 128' })?.files).toEqual([]);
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
  it('offers no setting for a file no setting can bring in', () => {
    expect(describeSkipReason('binary').setting).toBeUndefined();
    expect(describeSkipReason('binary').why).toContain('binary');
  });

  it('names the folder for a name-skipped directory', () => {
    const described = describeSkipReason('directory:build');
    expect(described.why).toContain('`build/`');
    expect(described.setting).toBe('includePatterns');
  });

  it('names includePatterns for every exclusion a setting can lift', () => {
    for (const reason of ['gitignore', 'pattern', 'file-policy']) {
      expect(describeSkipReason(reason).setting).toBe('includePatterns');
    }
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
    expect(note).toContain('includePatterns');
  });

  it('says a file was skipped as binary, and offers no setting', async () => {
    await writeFile(join(root, 'weird.ts'), 'export function httpGet() { return 1; }\0');
    await writeReport(buildSkippedSourceReport({
      skippedTrackedSource: { files: [{ path: 'weird.ts', reason: 'binary' }] },
    }));

    const note = await skippedSourceNote(root, ['httpGet'], nextNow());

    expect(note).toContain('weird.ts:1');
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

  it('says the git file list was unavailable when it was', async () => {
    await writeReport(buildSkippedSourceReport({ trackedListingUnavailable: 'not a git work tree' }));

    const note = await skippedSourceNote(root, ['httpGet'], nextNow());

    expect(note).toContain('not a git work tree');
    expect(note).toContain('build/');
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
    expect(message).toContain('a.ts:1');
  });
});
