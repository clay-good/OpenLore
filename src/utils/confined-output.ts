/**
 * Write a generated output file (a report, a stage cache) without following a repository symlink.
 *
 * A repository can commit a link at the output file's own path. A plain `writeFile` follows it and
 * overwrites the link's target. This writes through the shared confined writer instead: a link that
 * leaves the confinement root is refused (`Path escape blocked`), and the data is written to a new
 * temp file and renamed into place.
 *
 * The confinement root is `rootPath` when the file is inside it (the usual `.openlore/...` output),
 * so a linked parent directory is refused too. An output folder the operator placed outside the
 * repository is confined to itself.
 */
import { dirname, resolve, sep } from 'node:path';
import { confinedAtomicWriteFile } from './path-confinement.js';

export async function writeOutputFileConfined(rootPath: string | undefined, absPath: string, data: string): Promise<void> {
  const target = resolve(absPath);
  const root = rootPath === undefined ? undefined : resolve(rootPath);
  const confinementRoot = root !== undefined && target.startsWith(root + sep) ? root : dirname(target);
  await confinedAtomicWriteFile(confinementRoot, target, data);
}
