/**
 * Hook state: for each client, whether an installed hook was seen to run (change:
 * serve-every-client-from-one-core, task 4.2; spec cli `DoctorSeparatesInstalledFromRunning`).
 *
 * `openlore doctor` reads three things: the hooks a client has installed, the run record
 * (`hook-health.ts`, which names the client of each run), and, for Codex, the record of the hook
 * commands `openlore install` wrote. Codex skips a hook whose command changed until the user
 * reviews it again, so a command that replaced another one, with no run seen since, is reported as
 * needing that review. OpenLore never trusts a hook for the user.
 *
 * The command record holds a SHA-256 of each command, never the command: a command line can hold
 * a path or an argument the user would not want printed. Other sessions and peers can write both
 * records, so every field is checked when read, and nothing read from them is printed as text:
 * only moment names this version knows, and counts.
 */
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { OPENLORE_DIR } from '../../constants.js';
import { confinedAtomicWriteFile, confinedMkdirSync } from '../../utils/path-confinement.js';
import { HOOK_MOMENTS, LOOP_MOMENTS, plainDirs, readSmallRegularFile, type LoopMoment } from './hook-session.js';
import { HARNESS_NAME, type HookHarness, type HookRun } from './hook-health.js';

/** What `openlore install` knows about one Codex hook command it wrote. */
export interface HookCommandEntry {
  /** SHA-256 of the command. */
  hash: string;
  /** When this command was first written. */
  since: string;
  /** It replaced a different command, so Codex must review the hook again. */
  replaced: boolean;
}
export type HookCommandRecord = Partial<Record<LoopMoment, HookCommandEntry>>;

/** A hook a client has installed. */
export interface InstalledHook { moment: LoopMoment; command: string }

const MAX_RECORD_BYTES = 64 * 1024;

export function codexHookCommandsPath(root: string): string {
  return join(root, OPENLORE_DIR, 'session-ledger', 'codex-hook-commands.json');
}

const commandHash = (command: string): string => createHash('sha256').update(command).digest('hex');

/** The loop moment an OpenLore hook step runs (`hook before-edit`, `orient --inject`), or undefined. */
export function momentOfStep(step: string): LoopMoment | undefined {
  if (step === 'orient --inject') return 'prompt-submitted';
  return step.startsWith('hook ') ? HOOK_MOMENTS.find(m => m === step.slice(5)) : undefined;
}

/** The recorded Codex hook commands; empty when there is no readable record. Every field is checked. */
export function readCodexHookCommands(root: string): HookCommandRecord {
  let parsed: unknown;
  try {
    const text = readSmallRegularFile(codexHookCommandsPath(root), MAX_RECORD_BYTES);
    if (text === undefined) return {};
    parsed = JSON.parse(text);
  } catch {
    return {};
  }
  const hooks = (parsed as { hooks?: unknown } | null)?.hooks;
  if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) return {};
  const out: HookCommandRecord = {};
  for (const moment of LOOP_MOMENTS) {
    const e = (hooks as Record<string, unknown>)[moment] as Record<string, unknown> | null | undefined;
    if (!e || typeof e !== 'object') continue;
    if (typeof e.hash !== 'string' || !/^[0-9a-f]{64}$/.test(e.hash)) continue;
    if (typeof e.since !== 'string' || e.since.length > 40 || !Number.isFinite(Date.parse(e.since))) continue;
    if (typeof e.replaced !== 'boolean') continue;
    out[moment] = { hash: e.hash, since: e.since, replaced: e.replaced };
  }
  return out;
}

/**
 * Record the Codex hook commands install has just written. `before` holds the commands the hooks
 * file had: a moment whose command differs from the one before it is marked `replaced`. A command
 * that did not change keeps its entry. Never the first writer of `.openlore/`, and never throws:
 * an install does not fail over this record.
 */
export async function recordCodexHookCommands(root: string, now: readonly InstalledHook[], before: ReadonlyMap<string, string>, at: Date = new Date()): Promise<void> {
  try {
    if (!existsSync(join(root, OPENLORE_DIR)) || !plainDirs(root, [OPENLORE_DIR, 'session-ledger'])) return;
    const prior = readCodexHookCommands(root);
    const next: HookCommandRecord = {};
    for (const { moment, command } of now) {
      const hash = commandHash(command);
      const was = prior[moment];
      const earlier = before.get(moment);
      next[moment] = was?.hash === hash
        ? was
        : { hash, since: at.toISOString(), replaced: was !== undefined || (earlier !== undefined && earlier !== command) };
    }
    if (JSON.stringify(next) === JSON.stringify(prior)) return;
    confinedMkdirSync(root, join(root, OPENLORE_DIR, 'session-ledger'), { recursive: true });
    await confinedAtomicWriteFile(root, codexHookCommandsPath(root), `${JSON.stringify({ version: 1, hooks: next }, null, 2)}\n`);
  } catch { /* the record is best-effort */ }
}

/**
 * When the installed command replaced a different one, in epoch milliseconds; undefined when no
 * change is known. A command that is not the one install recorded was changed by something else
 * (a hand edit, another OpenLore version) no later than the hooks file's own last change.
 */
export function codexCommandChangedAt(command: string, entry: HookCommandEntry | undefined, hooksFileMtimeMs: number): number | undefined {
  if (!entry) return undefined;
  if (entry.hash !== commandHash(command)) return hooksFileMtimeMs;
  return entry.replaced ? Date.parse(entry.since) : undefined;
}

export type HookSeenState = 'seen' | 'not-seen' | 'review-again';

export interface ClientHookState {
  harness: HookHarness;
  hooks: Array<{ moment: LoopMoment; state: HookSeenState }>;
}

/**
 * The state of each installed moment of one client, in loop order, one line per moment.
 * `changedAt` gives, per moment, when its command replaced another one: with no run of this client
 * at or after that time, the hook needs the client's review again. Otherwise a run of this client
 * is `seen`, and none is `not-seen`. A run that names no client counts for no client.
 */
export function clientHookState(harness: HookHarness, installed: readonly LoopMoment[], runs: readonly HookRun[], changedAt: ReadonlyMap<LoopMoment, number> = new Map()): ClientHookState {
  const last = new Map<LoopMoment, number>();
  for (const r of runs) {
    if (r.harness !== harness) continue;
    const t = Date.parse(r.t);
    if (t > (last.get(r.moment) ?? -Infinity)) last.set(r.moment, t);
  }
  return {
    harness,
    hooks: LOOP_MOMENTS.filter(m => installed.includes(m)).map(moment => {
      const ran = last.get(moment);
      const changed = changedAt.get(moment);
      const state: HookSeenState = changed !== undefined && (ran === undefined || ran < changed) ? 'review-again' : ran !== undefined ? 'seen' : 'not-seen';
      return { moment, state };
    }),
  };
}

/**
 * The doctor line for the clients' hook states. It warns when a hook needs review again, and when
 * a client has hooks installed and none was seen to run. `unnamed` holds the moments that have a
 * run with no client named (a record written before clients were named has only such runs): Claude
 * Code is not warned about over those, because its runs could not name it then.
 */
export function describeHookState(clients: readonly ClientHookState[], unnamed: ReadonlySet<LoopMoment> = new Set()): { status: 'ok' | 'warn'; detail: string; fix?: string } {
  const parts: string[] = [];
  const fixes: string[] = [];
  for (const { harness, hooks } of clients) {
    if (!hooks.length) continue;
    const name = HARNESS_NAME[harness];
    const of = (state: HookSeenState) => hooks.filter(h => h.state === state).map(h => h.moment);
    const seen = of('seen');
    const again = of('review-again');
    const notSeen = of('not-seen');
    const earlier = harness === 'claude-code' ? notSeen.filter(m => unnamed.has(m)) : [];
    parts.push([
      `${name}: ${seen.length} of ${hooks.length} installed hook moments seen to run`,
      ...(again.length ? [`its command changed after the last run seen, so ${name} must review it again: ${again.join(', ')}`] : []),
      ...(notSeen.length ? [`not seen: ${notSeen.join(', ')}`] : []),
      ...(earlier.length ? [`${earlier.length} of those have a run that names no client`] : []),
    ].join('; '));
    // Codex runs a hook only after the user reviewed it: a hook never seen there may be waiting for that.
    if (again.length || (harness === 'codex' && !seen.length)) {
      fixes.push(`Open ${name} in this repository, review and trust the OpenLore hooks${again.length ? ' again' : ''}, then run a turn; OpenLore does not trust a hook for you`);
    } else if (!seen.length && !earlier.length) {
      fixes.push(`Start a ${name} session here; if no run is seen after it, run 'openlore install'`);
    }
  }
  return { status: fixes.length ? 'warn' : 'ok', detail: parts.join('. '), ...(fixes.length ? { fix: fixes.join('. ') } : {}) };
}
