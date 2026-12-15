/**
 * Writes an agent-outcome result into `bench/results` (change: gate-releases-on-agent-outcomes,
 * task 2.4).
 *
 * `bench/results` is committed and public, so it takes a result for the committed fixture only. A
 * result for any other repository is refused here, whatever the caller meant: a private
 * repository's paths, answers and code must never reach git. The write is confined to
 * `bench/results/agent-outcomes-<name>.json`, is atomic, and never replaces a file.
 */
import { randomBytes } from 'node:crypto';
import { closeSync, fsyncSync, linkSync, mkdirSync, openSync, realpathSync, unlinkSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { resolveBenchmarkResultPath } from '../result-path.js';
import { FIXTURE_ID, tasksDigest, HELD_OUT_CANARY } from './tasks.js';

export interface ResultRepository {
  /** `fixture`: a repository committed in this source tree. Anything else is refused. */
  kind: string;
  id: string;
  /** The digest of the fixture and tasks the runs used. */
  digest: string;
}

export interface StorableResult {
  repository: ResultRepository;
  /** A dry run's numbers are synthetic and are never stored. */
  dryRun: boolean;
}

const RESULT_NAME = /^agent-outcomes-[a-z0-9][a-z0-9._-]{0,80}\.json$/;

/** Throws unless `result` is a real result for the committed fixture as it is in this checkout. */
export function assertStorable(result: StorableResult): void {
  const { repository } = result;
  if (repository?.kind !== 'fixture' || repository.id !== FIXTURE_ID) {
    throw new Error(`bench/results takes results for the committed fixture "${FIXTURE_ID}" only; refused a result for ${repository?.kind ?? 'unknown'} repository "${repository?.id ?? 'unknown'}". Write it to an ignored folder.`);
  }
  if (repository.digest !== tasksDigest()) {
    throw new Error('bench/results refused a result whose fixture digest is not the committed fixture and tasks.');
  }
  if (result.dryRun) throw new Error('bench/results refused a dry-run result: its numbers are synthetic.');
}

/**
 * Write `result` to `bench/results/<name>` under `repositoryRoot` and return the path. Throws when
 * the result is not storable, the name leaves the folder, the folder is reached through a symbolic
 * link, or the file exists. Of two writers of one name, exactly one succeeds.
 */
export function writeOutcomeResult(repositoryRoot: string, name: string, result: StorableResult): string {
  assertStorable(result);
  if (!RESULT_NAME.test(name)) throw new Error(`Result name must match ${RESULT_NAME}: ${name}`);
  const path = resolveBenchmarkResultPath(repositoryRoot, `bench/results/${name}`);
  const directory = dirname(path);
  mkdirSync(directory, { recursive: true });
  // `bench` itself could be a link out of the repository: compare real locations.
  if (realpathSync(directory) !== join(realpathSync(repositoryRoot), 'bench', 'results')) {
    throw new Error('bench/results must be a real directory inside the repository.');
  }
  const text = `${JSON.stringify(result, null, 2)}\n`;
  if (text.includes(HELD_OUT_CANARY)) throw new Error('bench/results refused a result that contains a held-out check.');
  const temporary = join(directory, `.${name}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  const fd = openSync(temporary, 'wx', 0o644);
  try {
    try {
      writeSync(fd, text);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    try {
      // A hard link fails when the name exists, so it places the whole file or nothing.
      linkSync(temporary, path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error(`Result exists and is never overwritten: bench/results/${name}`, { cause: error });
      throw error;
    }
  } finally {
    unlinkSync(temporary);
  }
  return path;
}
