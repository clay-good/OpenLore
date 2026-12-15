/**
 * Where a stop's no-action notices go (change: make-stop-quiet-and-fast, task 1.5).
 *
 * A notice states a limit of the run, not a finding about the change: which checks did not fully
 * assess the diff, that no shell command reached the hook so test runs were not observed. The user
 * reads the stop line every turn and can do nothing with those lines, so they leave it — but they
 * must not vanish, because a check's silence is only a clean result when its coverage is known.
 * The last stop records them here, and `openlore status` prints them.
 *
 * One record per worktree, not per session: `openlore status` asks "what did the last stop not
 * assess?". Writing is best-effort and never throws — a notice that cannot be stored costs the
 * status line, never the stop.
 */

import { join } from 'node:path';
import { OPENLORE_DIR } from '../../constants.js';
import { atomicWriteFile } from '../decisions/atomic-store.js';
import { plainDirs, readSmallRegularFile } from './hook-session.js';
import { existsSync } from 'node:fs';

/** One notice from the last stop. */
export interface StopNotice {
  /** Its registered code (`notice`, `test-runs`). */
  code: string;
  subject: string;
  text: string;
}

/** The last stop's notices in this worktree. */
export interface StopNoticeRecord {
  /** When the stop ran (ISO 8601). */
  at: string;
  notices: StopNotice[];
}

/** Notices kept; past it the rest are dropped (the stop states at most a handful). */
const MAX_NOTICES = 20;
/** Characters kept per notice text. */
const MAX_TEXT = 1000;
/** Bytes read back; a larger file is not a record this module wrote. */
const MAX_BYTES = 64 * 1024;

export function stopNoticesPath(root: string): string {
  return join(root, OPENLORE_DIR, 'session-ledger', 'stop-notices.json');
}

/**
 * Record this stop's no-action notices, replacing the previous stop's. Never throws. An empty list
 * writes an empty record, so a later clean stop does not leave the last noisy one standing.
 */
export async function recordStopNotices(root: string, notices: readonly StopNotice[], at = new Date()): Promise<void> {
  try {
    // Never the first writer of `.openlore/`, and never through a committed symlink.
    if (!existsSync(join(root, OPENLORE_DIR))) return;
    if (!plainDirs(root, [OPENLORE_DIR, 'session-ledger'])) return;
    const record: StopNoticeRecord = {
      at: at.toISOString(),
      notices: notices.slice(0, MAX_NOTICES).map(n => ({ code: n.code, subject: n.subject, text: n.text.slice(0, MAX_TEXT) })),
    };
    await atomicWriteFile(root, stopNoticesPath(root), JSON.stringify(record));
  } catch { /* the status line loses a notice; the stop loses nothing */ }
}

/** The last stop's notices, or undefined when none were recorded or the record is unusable. */
export function readStopNotices(root: string): StopNoticeRecord | undefined {
  // The same guard the write path applies: a repository can commit `.openlore/session-ledger` as a
  // symlink, and `O_NOFOLLOW` guards only the LAST component, so without this the read would serve
  // up to 64 KB from outside the repository (round 1 review).
  if (!plainDirs(root, [OPENLORE_DIR, 'session-ledger'])) return undefined;
  const text = readSmallRegularFile(stopNoticesPath(root), MAX_BYTES);
  if (text === undefined) return undefined;
  try {
    const v = JSON.parse(text) as { at?: unknown; notices?: unknown };
    if (typeof v.at !== 'string' || !Number.isFinite(Date.parse(v.at)) || !Array.isArray(v.notices)) return undefined;
    const notices = v.notices
      .filter((n): n is StopNotice => !!n && typeof n === 'object'
        && typeof (n as StopNotice).code === 'string' && typeof (n as StopNotice).subject === 'string' && typeof (n as StopNotice).text === 'string')
      .slice(0, MAX_NOTICES);
    // The write path caps each text; a record written by hand may not be capped, and one long line
    // would run across the user's terminal.
    return { at: v.at, notices: notices.map(n => (n.text.length > MAX_TEXT ? { ...n, text: n.text.slice(0, MAX_TEXT) } : n)) };
  } catch {
    return undefined;
  }
}
