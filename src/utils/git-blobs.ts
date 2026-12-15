/**
 * Reading many file blobs at a git ref, in one subprocess.
 *
 * `git show ref:path` per file is the obvious way and the slow one: on a real repository the spawns
 * dominate everything else. `git cat-file --batch` answers the whole list over one pipe, correlating
 * each reply to the fed path BY ORDER (a `missing` reply advances the cursor with no body). The
 * batch read rejects on any protocol or size violation, and the per-file reader stays as the
 * correctness fallback, so the fast path is never load-bearing.
 *
 * Shared by the merge-semantic certificate (a whole tree at a ref) and the phantom-reference check
 * (the base revision of a diff's files).
 */

import { execFileGit, spawnGit } from './git-exec.js';
import { gitPathArgs } from './git-args.js';

const GIT_READ_TIMEOUT_MS = 20_000;
/** Total bytes one batch read may return before it is refused. */
const MAX_BLOB_BYTES_TOTAL = 512 * 1024 * 1024;

/**
 * Read many blobs at a ref in ONE `git cat-file --batch`, correlating each reply to the fed path by
 * ORDER (a `missing` reply advances the cursor with no body). Replaces one `git show` subprocess
 * per file, the dominant cost on a real repo. Rejects on a protocol or size violation, which the
 * caller turns into a per-file fallback, so this fast path is never load-bearing for correctness.
 */
export function readBlobsAtRef(absDir: string, ref: string, paths: readonly string[]): Promise<Map<string, string>> {
  // Nothing to read: no subprocess (one would outlive the call, holding its directory on Windows).
  if (paths.length === 0) return Promise.resolve(new Map());
  return new Promise((resolve, reject) => {
    // Specs are fed one per line and replies are correlated BY ORDER, so a path containing a
    // newline would be two requests and shift every later reply onto the wrong file. Such a path is
    // legal in a repository, so the batch refuses the whole call and the per-file reader takes over.
    const newline = paths.find(p => p.includes('\n'));
    if (newline !== undefined) {
      reject(new Error('git cat-file --batch cannot address a path containing a newline'));
      return;
    }
    const child = spawnGit('git', gitPathArgs('cat-file', '--batch'), { cwd: absDir, stdio: ['pipe', 'pipe', 'pipe'] });
    const out = new Map<string, string>();
    const decoder = new TextDecoder('utf-8');
    let pending: Buffer = Buffer.alloc(0);
    let idx = 0;
    let need: number | null = null;
    let total = 0;
    let settled = false;
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.kill(); } catch { /* already exited */ }
      fn();
    };
    const fail = (e: Error): void => finish(() => reject(e));
    const timer = setTimeout(() => fail(new Error('git cat-file --batch timed out')), GIT_READ_TIMEOUT_MS);
    child.on('error', fail);
    child.stdin.on('error', fail);
    child.stdout.on('error', fail);
    child.stdout.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BLOB_BYTES_TOTAL) { fail(new Error('git cat-file --batch output exceeded the size bound')); return; }
      pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
      try {
        while (idx < paths.length) {
          if (need === null) {
            const nl = pending.indexOf(0x0a);
            if (nl === -1) return; // header incomplete; wait for more
            const header = pending.subarray(0, nl).toString('ascii').trim();
            pending = pending.subarray(nl + 1);
            const tok = header.split(/\s+/);
            if (tok[tok.length - 1] === 'missing') { idx++; continue; } // path absent at this ref
            const size = Number(tok[tok.length - 1]);
            if (!Number.isSafeInteger(size) || size < 0) throw new Error(`unexpected cat-file header: ${header}`);
            need = size;
          }
          if (pending.length < need + 1) return; // body + trailing newline not yet buffered
          if (pending[need] !== 0x0a) throw new Error('cat-file blob was not newline-terminated');
          out.set(paths[idx], decoder.decode(pending.subarray(0, need)));
          pending = pending.subarray(need + 1);
          need = null;
          idx++;
        }
        finish(() => resolve(out));
      } catch (e) {
        fail(e instanceof Error ? e : new Error(String(e)));
      }
    });
    // Git closes stdout when stdin ends. A stream that ended before every path was answered is a
    // TRUNCATED read, not an empty one: resolving the partial map would hand the caller "this file
    // did not exist at the base", which reads as a change the diff made. Reject so the per-file
    // reader answers instead.
    child.stdout.on('end', () => finish(() => {
      if (idx < paths.length) reject(new Error(`git cat-file --batch answered ${idx} of ${paths.length} paths`));
      else resolve(out);
    }));
    child.stdin.end(paths.map(p => `${ref}:${p}`).join('\n') + '\n');
  });
}

/** Per-file `git show` — the correctness fallback when the batch read fails. */
export async function readBlobsPerFile(absDir: string, ref: string, paths: readonly string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (ref.startsWith('-')) return out; // never an option
  for (const path of paths) {
    try {
      const { stdout } = await execFileGit('git', gitPathArgs('show', `${ref}:${path}`), { cwd: absDir, timeout: GIT_READ_TIMEOUT_MS });
      out.set(path, stdout);
    } catch { /* unreadable at this ref — skipped, disclosed via the overall boundary */ }
  }
  return out;
}

/** Stdout one single-file read may return before it is refused (the read then yields `''`). */
const MAX_SINGLE_BLOB_BYTES = 32 * 1024 * 1024;

/**
 * Content of one file at a git ref, or `''` when it cannot be read there (the path did not exist
 * at the ref, the ref is unknown, or the blob is over the size bound). An absent file and an empty
 * file are the same answer, which is what a differential wants for an added file. A caller that
 * must tell the two apart needs its own reader.
 */
export async function fileAtRef(rootPath: string, ref: string, path: string): Promise<string> {
  if (ref.startsWith('-')) return ''; // never an option
  try {
    const { stdout } = await execFileGit('git', ['show', `${ref}:${path}`], {
      cwd: rootPath, maxBuffer: MAX_SINGLE_BLOB_BYTES,
    });
    return stdout;
  } catch {
    return '';
  }
}
