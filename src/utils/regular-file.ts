/**
 * Read a file that a repository controls by name (a config, a manifest, an ignore file).
 *
 * Git stores symbolic links, so any of these names may be a link to `/dev/zero`, which never ends,
 * or to a FIFO, whose open waits for a writer: a plain `readFile` then hangs the command or hook.
 * The open does not block, and only a regular file of a bounded size is read, through the one
 * descriptor that was checked.
 */
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';

/** Far above any real config, manifest or ignore file. */
const MAX_PROJECT_FILE_BYTES = 16 * 1024 * 1024;

export interface RegularFileOptions {
  maxBytes?: number;
  /** Refuse a symbolic link at the last path component. Links are followed by default, as `readFile` does. */
  refuseLink?: boolean;
}

/** The file's text. Throws as `readFileSync` does, and for anything that is not a regular file within the limit. */
export function readRegularFileSync(path: string, { maxBytes = MAX_PROJECT_FILE_BYTES, refuseLink = false }: RegularFileOptions = {}): string {
  // Windows has neither flag; it has no FIFO or device behind an ordinary path either.
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (refuseLink ? (constants.O_NOFOLLOW ?? 0) : 0));
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error(`not a regular file: ${path}`);
    if (st.size > maxBytes) throw new Error(`larger than ${maxBytes} bytes: ${path}`);
    const buf = Buffer.alloc(st.size);
    let read = 0;
    while (read < st.size) {
      const n = readSync(fd, buf, read, st.size - read, read);
      if (n === 0) break;
      read += n;
    }
    return buf.toString('utf-8', 0, read);
  } finally {
    closeSync(fd);
  }
}

/** {@link readRegularFileSync} for a caller that awaits its reads. */
export async function readRegularFile(path: string, options?: RegularFileOptions): Promise<string> {
  return readRegularFileSync(path, options);
}
