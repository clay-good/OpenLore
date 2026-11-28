#!/usr/bin/env node
/**
 * The `after-read` fast entry (change: add-first-touch-file-briefing, design "Latency").
 *
 * A repeat read of a file already briefed this session must not pay the CLI's cold start. This
 * entry loads only Node built-ins and the session record: when the file is already briefed it marks
 * the pushed lines the read follows, records the run, and exits 0 with nothing printed; so it does
 * when there is no file to brief or the moment is off. A first touch, or an unexpected error, hands
 * the payload to the full CLI.
 */
import { readStdin, setPreReadStdin } from '../utils/stdin.js';
import { readTarget } from './hook-target.js';
import { markUsed, momentDisabled, readSession, wasBriefed, writeSession } from '../core/services/hook-session.js';
import { recordHookRun } from '../core/services/hook-health.js';

const STDIN_MAX_BYTES = 8 * 1024 * 1024;

const args = process.argv.slice(2);
let raw = '';
try { raw = await readStdin(process.stdin, 1500, STDIN_MAX_BYTES); } catch { /* no payload: the CLI says nothing */ }

/**
 * Whether this run is settled here: no file to brief (the CLI would print nothing either), the
 * moment turned off, or a repeat touch.
 */
async function settledHere(): Promise<boolean> {
  if (args.length !== 2 || args[0] !== 'hook' || args[1] !== 'after-read') return false;
  const t = readTarget(raw);
  if (!t) return true;
  if (momentDisabled(t.root, 'after-read')) {
    await recordHookRun(t.root, { moment: 'after-read', ms: process.uptime() * 1000, outcome: 'ok', shown: 0 });
    return true;
  }
  const session = readSession(t.root, t.sessionId);
  if (!wasBriefed(session, t.file)) return false;
  // A repeat read still follows the lines pushed since the first one.
  if (session.pushed && markUsed(session, { kind: 'read', files: [t.file] })) await writeSession(t.root, t.sessionId, session);
  await recordHookRun(t.root, { moment: 'after-read', ms: process.uptime() * 1000, outcome: 'ok', shown: 0 });
  return true;
}

const done = await settledHere().catch(() => false);
if (done) process.exit(0);
setPreReadStdin(raw);
await import('./index.js');
