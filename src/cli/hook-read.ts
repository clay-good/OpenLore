#!/usr/bin/env node
/**
 * The `after-read` fast entry (change: add-first-touch-file-briefing, design "Latency").
 *
 * A repeat read of a file already briefed this session must not pay the CLI's cold start. This
 * entry does not load the CLI or the graph: it reads the session record (and `.openlore/config.json`
 * for the off switch). When the file is already briefed it marks the pushed lines the read follows,
 * records the run, and exits 0 with nothing printed; so it does when there is no file to brief or
 * the moment is off. A first touch, or an unexpected error, hands the payload to the full CLI.
 */
import { readStdin, setPreReadStdin } from '../utils/stdin.js';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { ARTIFACT_CALL_GRAPH_DB, OPENLORE_ANALYSIS_SUBDIR, OPENLORE_DIR } from '../constants.js';
import { readTarget } from './hook-target.js';
import { openloreProjectRoot } from '../utils/project-root.js';
import { markUsed, momentDisabled, readSession, wasBriefed, writeSession } from '../core/services/hook-session.js';
import { hookHarness, recordHookRun } from '../core/services/hook-health.js';

const STDIN_MAX_BYTES = 8 * 1024 * 1024;
/** The client that runs this entry: its wired command carries no `--harness` flag. */
const harness = hookHarness(undefined);

const args = process.argv.slice(2);
// When this read's event began: a read follows only lines pushed before it (a parallel read's not).
const startedAt = Date.now() - process.uptime() * 1000;
let raw = '';
try { raw = await readStdin(process.stdin, 1500, STDIN_MAX_BYTES); } catch { /* no payload: the CLI says nothing */ }

/**
 * Whether this run is settled here: no file to brief (the CLI would print nothing either), the
 * moment turned off, or a repeat touch.
 */
async function settledHere(): Promise<boolean> {
  if (args.length !== 2 || args[0] !== 'hook' || args[1] !== 'after-read') return false;
  const t = readTarget(raw);
  if (!t) {
    // Nothing to brief (another tool, no session id, outside the project): recorded where the CLI
    // would record it, in the project the payload names.
    const root = payloadRoot(raw);
    if (root) await recordHookRun(root, { moment: 'after-read', ms: process.uptime() * 1000, outcome: 'ok', shown: 0, harness });
    return true;
  }
  if (momentDisabled(t.root, 'after-read')) {
    await recordHookRun(t.root, { moment: 'after-read', ms: process.uptime() * 1000, outcome: 'ok', shown: 0, harness });
    return true;
  }
  const session = readSession(t.root, t.sessionId);
  // No index yet: the CLI would say nothing either, and must not pay its start on every read.
  if (!wasBriefed(session, t.file) && existsSync(join(t.root, OPENLORE_DIR, OPENLORE_ANALYSIS_SUBDIR, ARTIFACT_CALL_GRAPH_DB))) return false;
  // A repeat read still follows the lines pushed since the first one.
  if (session.pushed && markUsed(session, { kind: 'read', files: [t.file], before: startedAt })) await writeSession(t.root, t.sessionId, session);
  await recordHookRun(t.root, { moment: 'after-read', ms: process.uptime() * 1000, outcome: 'ok', shown: 0, harness });
  return true;
}

/** The OpenLore project of the payload's working directory (or of its file), or undefined. */
function payloadRoot(text: string): string | undefined {
  try {
    const p = JSON.parse(text) as { cwd?: unknown; tool_input?: { file_path?: unknown } };
    const start = resolve(typeof p.cwd === 'string' && p.cwd ? p.cwd : process.cwd());
    const file = typeof p.tool_input?.file_path === 'string' ? p.tool_input.file_path : undefined;
    return openloreProjectRoot(start) ?? (file ? openloreProjectRoot(dirname(resolve(start, file))) : undefined);
  } catch {
    return undefined;
  }
}

const done = await settledHere().catch(() => false);
if (done) process.exit(0);
setPreReadStdin(raw);
await import('./index.js');
