/**
 * The catch-up's worker process (change: add-session-catch-up-briefing).
 *
 * Ranking what changed since the previous session parses every changed file twice (at the base and
 * at HEAD). That is synchronous CPU work and on a large diff it takes seconds, past the
 * prompt-submitted moment's 3 s limit. So the prompt hook hands it to a detached
 * `openlore orient --background-catch-up` process (hidden, like `--background-build`) and waits for
 * its result file without blocking. A result not ready in time is printed at a later prompt of the
 * same session, once.
 */
import { spawn } from 'node:child_process';
import { closeSync, constants as fsConstants, lstatSync, mkdirSync, openSync, unlinkSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { basename, dirname, join, resolve } from 'node:path';
import { atomicWriteFile } from '../decisions/atomic-store.js';
import { deliveredDir, plainDirs, readSmallRegularFile, type SessionMark } from './hook-session.js';
import { OPENLORE_DIR } from '../../constants.js';
import { childEnvWithoutScopedTlsRelaxation } from './tls-scope.js';

/** The environment variables that hand the worker its job (never repository-controlled). */
export const CATCH_UP_ENV = { base: 'OPENLORE_CATCH_UP_BASE', ledger: 'OPENLORE_CATCH_UP_LEDGER', ledgerId: 'OPENLORE_CATCH_UP_LEDGER_ID', out: 'OPENLORE_CATCH_UP_OUT' } as const;

/** A worker that has not written its result after this long is not coming back. */
export const CATCH_UP_WORKER_STALE_MS = 120_000;

const COMMIT_RE = /^[0-9a-f]{40,64}$/;
const MAX_LINES = 6;
const MAX_LINE_CHARS = 2_000;

/** The start marker and the result file of one session's catch-up, beside its record. */
export function catchUpPaths(directory: string, sessionId: string): { start: string; result: string } {
  // Resolved here and in the worker alike, so a relative `--directory` names the same files.
  const root = resolve(directory);
  const id = createHash('sha256').update(sessionId).digest('hex').slice(0, 24);
  return { start: join(deliveredDir(root), `.${id}.catch-up.start`), result: join(deliveredDir(root), `.${id}.catch-up.json`) };
}

/** True when the record folder may be written: each component absent or a real directory. */
function recordDirIsPlain(root: string): boolean {
  return plainDirs(root, [OPENLORE_DIR, 'session-ledger', 'hook-delivered']);
}

/** The worker's lines, or undefined when there is no result (yet) or it is not one this module wrote. */
export function readCatchUpResult(path: string): string[] | undefined {
  const raw = readSmallRegularFile(path, 64 * 1024);
  if (raw === undefined) return undefined;
  try {
    const v = JSON.parse(raw) as { lines?: unknown };
    if (!Array.isArray(v?.lines) || v.lines.length > MAX_LINES) return undefined;
    if (!v.lines.every((l): l is string => typeof l === 'string' && l.length <= MAX_LINE_CHARS)) return undefined;
    return v.lines;
  } catch {
    return undefined;
  }
}

/** Age of the start marker in ms, or undefined when there is none. */
export function startMarkerAge(path: string, now = Date.now()): number | undefined {
  try { return now - lstatSync(path).mtimeMs; } catch { return undefined; }
}

/**
 * Claim this session's catch-up (an exclusive-create start marker) and start the worker. Returns
 * false when another hook of the session claimed it first, or nothing could be started.
 */
export function startCatchUpWorker(directory: string, sessionId: string, mark: SessionMark, cliPath = process.argv[1]): boolean {
  const root = resolve(directory);
  if (!cliPath || !mark.head || !COMMIT_RE.test(mark.head) || !recordDirIsPlain(root)) return false;
  const { start, result } = catchUpPaths(root, sessionId);
  try {
    mkdirSync(deliveredDir(root), { recursive: true });
    closeSync(openSync(start, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | (fsConstants.O_NOFOLLOW ?? 0), 0o600));
  } catch {
    return false;
  }
  try {
    const child = spawn(process.execPath, [cliPath, 'orient', '--background-catch-up', '--directory', root], {
      cwd: root,
      stdio: 'ignore',
      detached: true,
      windowsHide: true,
      env: {
        ...childEnvWithoutScopedTlsRelaxation(),
        [CATCH_UP_ENV.base]: mark.head,
        [CATCH_UP_ENV.ledger]: mark.ledgerBytes === undefined ? '' : String(mark.ledgerBytes),
        [CATCH_UP_ENV.ledgerId]: mark.ledgerId ?? '',
        [CATCH_UP_ENV.out]: result,
      },
    });
    child.once('error', () => { /* the stale marker ends the wait */ });
    child.unref();
    return true;
  } catch {
    try { unlinkSync(start); } catch { /* gone */ }
    return false;
  }
}

/**
 * The worker's whole job: compute the catch-up and write its result. The result path must be a
 * catch-up file in this root's record folder; anything else is refused. Never throws.
 */
export async function runCatchUpWorker(directory: string, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  try {
    const root = resolve(directory);
    const base = env[CATCH_UP_ENV.base] ?? '';
    const ledgerRaw = env[CATCH_UP_ENV.ledger] ?? '';
    const out = env[CATCH_UP_ENV.out] ?? '';
    if (!COMMIT_RE.test(base) || !recordDirIsPlain(root)) return;
    if (dirname(out) !== deliveredDir(root) || !/^\.[0-9a-f]{24}\.catch-up\.json$/.test(basename(out))) return;
    const ledgerBytes = /^\d{1,15}$/.test(ledgerRaw) ? Number(ledgerRaw) : undefined;
    const ledgerId = /^[0-9a-f]{16}$/.test(env[CATCH_UP_ENV.ledgerId] ?? '') ? env[CATCH_UP_ENV.ledgerId] : undefined;
    const { renderCatchUp } = await import('./session-catch-up.js');
    const lines = await renderCatchUp(root, { session: '0'.repeat(24), head: base, ...(ledgerBytes !== undefined ? { ledgerBytes } : {}), ...(ledgerId ? { ledgerId } : {}) });
    await atomicWriteFile(out, JSON.stringify({ lines }));
  } catch { /* no result: the stale marker ends the wait */ }
}
