import { constants } from 'node:fs';
import { lstat, open, readdir, realpath, type FileHandle } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { safeJoin } from '../../utils/path-confinement.js';

export const MAX_VIEW_SPEC_BYTES = 2 * 1024 * 1024;

export interface CollectedSpecMarkdown {
  content: string;
  bytes: number;
  truncated: boolean;
}

export interface CollectSpecOptions {
  maxBytes?: number;
  confinementRoot?: string;
}

function sameFile(a: { dev: number; ino: number }, b: { dev: number; ino: number }): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

/**
 * Read through a no-follow descriptor, bounded to `maxBytes`, and verify the
 * pathname still names the same confined inode after the read.
 */
export async function readConfinedFile(
  confinementRoot: string,
  filePath: string,
  maxBytes: number,
): Promise<Buffer> {
  safeJoin(confinementRoot, relative(confinementRoot, filePath));
  const handle = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = await handle.stat();
    if (!opened.isFile()) throw new Error('Refusing non-regular file');
    if (opened.size > maxBytes) throw new Error('File exceeds viewer byte limit');

    const content = await readBounded(handle, maxBytes);

    safeJoin(confinementRoot, relative(confinementRoot, filePath));
    const after = await lstat(filePath);
    if (!sameFile(opened, after) || after.isSymbolicLink()) {
      throw new Error('File changed during read');
    }
    return content;
  } finally {
    await handle.close();
  }
}

/** Read an open file to its end, and refuse it when it holds more than `maxBytes`. */
async function readBounded(handle: FileHandle, maxBytes: number): Promise<Buffer> {
  const buffer = Buffer.allocUnsafe(maxBytes + 1);
  let bytesRead = 0;
  while (bytesRead < buffer.byteLength) {
    const result = await handle.read(buffer, bytesRead, buffer.byteLength - bytesRead, null);
    if (result.bytesRead === 0) break;
    bytesRead += result.bytesRead;
  }
  if (bytesRead > maxBytes) throw new Error('File exceeds viewer byte limit');
  return buffer.subarray(0, bytesRead);
}

/**
 * Directories the viewer never serves a file from: OpenLore's own state, which holds the session
 * tokens of `view` and `serve`, and git's.
 */
const NEVER_SERVED_DIRS = new Set(['.openlore', '.git']);

/** Open for reading without following a link at the last path component, and without waiting on a FIFO. */
const READ_NO_FOLLOW = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

/**
 * The reader `/api/skeleton` uses. The viewer shows the skeleton of a file the dependency graph
 * lists, so that is all it reads. It returns the content, or `null` when the file is refused:
 *
 *  - the file is one the graph at `graphPath` lists (exact path, so a case or short-name variant
 *    of another file does not match), and
 *  - its real location is inside the project and not in a state directory, whatever the request
 *    or the graph calls it. The names are compared in lower case on the resolved path, because a
 *    case-insensitive file system opens `.OPENLORE/view.json` too.
 *
 * The checks and the read are bound to ONE file: the reader opens the resolved path once (no
 * follow), reads through that descriptor, and then confirms that the path still names the same
 * file and still resolves to itself. A file or folder swapped between the check and the read is
 * refused, not served.
 *
 * Anything that cannot be checked (no graph, an unreadable path) is refused. The parsed file list
 * is kept until the graph file changes, so a click does not parse a large graph again.
 */
export function createViewerSourceReader(
  rootPath: string,
  graphPath: string,
): (absFile: string, maxBytes: number) => Promise<Buffer | null> {
  let cached: { key: string; files: Set<string> } | undefined;
  const graphFiles = async (): Promise<Set<string>> => {
    // One open: the change key and the content come from the same descriptor.
    const handle = await open(graphPath, READ_NO_FOLLOW);
    try {
      const info = await handle.stat();
      const key = `${info.dev}:${info.ino}:${info.mtimeMs}:${info.size}`;
      if (cached?.key !== key) {
        const graph = JSON.parse(await handle.readFile('utf8')) as { nodes?: Array<{ file?: { path?: unknown } }> };
        const files = new Set<string>();
        for (const node of Array.isArray(graph.nodes) ? graph.nodes : []) {
          const path = node?.file?.path;
          if (typeof path === 'string') files.add(resolve(rootPath, path));
        }
        cached = { key, files };
      }
      return cached.files;
    } finally {
      await handle.close();
    }
  };
  /** The resolved path of a file the viewer may serve, or null. */
  const servablePath = async (absFile: string): Promise<string | null> => {
    try {
      const real = await realpath(absFile);
      const realRoot = await realpath(rootPath);
      const inProject = relative(realRoot, real);
      if (inProject === '' || inProject.startsWith('..') || isAbsolute(inProject)) return null;
      // Not through a link: the file the graph names must be the file itself, or a listed link
      // could stand for any other file of the project.
      if (real !== resolve(realRoot, relative(resolve(rootPath), resolve(absFile)))) return null;
      if (inProject.split(sep).some(part => NEVER_SERVED_DIRS.has(part.toLowerCase()))) return null;
      return (await graphFiles()).has(resolve(absFile)) ? real : null;
    } catch {
      return null;
    }
  };
  return async (absFile, maxBytes) => {
    const real = await servablePath(absFile);
    if (real === null) return null;
    let handle: FileHandle;
    try {
      handle = await open(real, READ_NO_FOLLOW);
    } catch {
      return null; // gone, or now a link
    }
    try {
      const opened = await handle.stat();
      if (!opened.isFile()) return null;
      if (opened.size > maxBytes) throw new Error('File exceeds viewer byte limit');
      const content = await readBounded(handle, maxBytes);
      // The checked path must still be this file, with no link on the way to it.
      const after = await lstat(real).catch(() => null);
      if (after === null || after.isSymbolicLink() || !sameFile(opened, after)) return null;
      if ((await realpath(real).catch(() => null)) !== real) return null;
      return content;
    } finally {
      await handle.close();
    }
  };
}

/**
 * Concatenate Markdown below `root` without following repository-controlled
 * symlinks. Traversal and reads stop at the byte ceiling.
 */
export async function collectSpecMarkdown(
  root: string,
  options: CollectSpecOptions = {},
): Promise<CollectedSpecMarkdown> {
  const maxBytes = options.maxBytes ?? MAX_VIEW_SPEC_BYTES;
  const confinementRoot = options.confinementRoot ?? root;
  let content = '';
  let bytes = 0;
  let truncated = false;

  const visit = async (dir: string): Promise<void> => {
    if (truncated) return;
    try {
      safeJoin(confinementRoot, relative(confinementRoot, dir));
    } catch {
      return;
    }

    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (truncated) break;
      if (entry.name.startsWith('.')) continue;

      const fullPath = join(dir, entry.name);
      let stats;
      try {
        stats = await lstat(fullPath);
      } catch {
        continue;
      }
      if (stats.isSymbolicLink()) continue;
      if (stats.isDirectory()) {
        await visit(fullPath);
        continue;
      }
      if (!stats.isFile() || !entry.name.endsWith('.md')) continue;

      const separatorBytes = bytes === 0 ? 0 : 2;
      const remaining = maxBytes - bytes - separatorBytes;
      if (stats.size > remaining) {
        truncated = true;
        break;
      }

      try {
        const file = await readConfinedFile(confinementRoot, fullPath, remaining);
        if (separatorBytes > 0) content += '\n\n';
        content += file.toString('utf8');
        bytes += file.byteLength + separatorBytes;
      } catch (err) {
        if (err instanceof Error && err.message.includes('byte limit')) truncated = true;
        // A file may disappear or be swapped between discovery and read; skip it.
      }
    }
  };

  const rootStats = await lstat(root).catch(() => null);
  if (rootStats?.isDirectory() && !rootStats.isSymbolicLink()) await visit(root);
  return { content, bytes, truncated };
}
