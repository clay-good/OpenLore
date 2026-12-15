/**
 * Open a temp file for writing without following a link planted at its path.
 *
 * Several writers under `.openlore/` name their temp file with the process id and a small counter.
 * A repository can commit a symbolic link at such a name (process ids are small and repeat in a
 * container or a CI job), and a plain truncating open (`'w'`) follows it and overwrites the link's
 * target, which can be outside the repository.
 *
 * These open the file with exclusive create instead, which fails on any existing entry, a dangling
 * link included. The entry is removed first, because a leftover temp file from a stopped run that
 * had the same process id must not block the write. `unlink` removes a link itself and never the
 * file it points to.
 *
 * Use them for a temp file whose name can be known in advance. A name that carries a random part
 * and is opened with `'wx'` needs nothing more.
 */
import { constants, openSync, unlinkSync } from 'node:fs';
import { open, unlink, type FileHandle } from 'node:fs/promises';

const EXCLUSIVE_WRITE = constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0);

function ignoreAbsent(error: unknown): void {
  if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
}

export function openTempExclusiveSync(path: string): number {
  try { unlinkSync(path); } catch (error) { ignoreAbsent(error); }
  return openSync(path, EXCLUSIVE_WRITE, 0o666);
}

export async function openTempExclusive(path: string): Promise<FileHandle> {
  await unlink(path).catch(ignoreAbsent);
  return open(path, EXCLUSIVE_WRITE, 0o666);
}
