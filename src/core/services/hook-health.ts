/**
 * Hook health: one line per hook run in `.openlore/session-ledger/hook-runs.jsonl`, read back by
 * `openlore status` (change: hook-reliability, task 6.1; design section 4).
 *
 * Append-only lines survive hooks that run in parallel. The file is cut to its newest half past
 * 1 MB. Local only: nothing here is sent anywhere. Recording never throws and never changes what a
 * hook prints.
 */
import { closeSync, constants as fsConstants, existsSync, fstatSync, openSync, readdirSync, readSync, statSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFile } from '../decisions/atomic-store.js';
import { OPENLORE_DIR } from '../../constants.js';
import { LOOP_MOMENTS, deliveredDir, handBackOutcome, isStatement, plainDirs, type LoopMoment } from './hook-session.js';
import { sanitizeForTerminal } from '../../utils/misc.js';
import { confinedMkdirSync, confinedOpenSync } from '../../utils/path-confinement.js';
import { readRegularFileSync } from '../../utils/regular-file.js';

export type HookOutcome = 'ok' | 'error' | 'overrun';
const HOOK_OUTCOMES: readonly HookOutcome[] = ['ok', 'error', 'overrun'];

/** The clients whose hooks name themselves in the run record (change: serve-every-client-from-one-core, task 4.2). */
export const HOOK_HARNESSES = ['claude-code', 'codex', 'pi', 'gemini'] as const;
export type HookHarness = typeof HOOK_HARNESSES[number];
/** Each client's name as printed. */
export const HARNESS_NAME: Record<HookHarness, string> = { 'claude-code': 'Claude Code', codex: 'Codex', pi: 'Pi', gemini: 'Gemini CLI' };

/**
 * The client that ran this hook process. Codex and Pi say so (`--harness`). Claude Code's wired
 * commands carry no flag: it is named by `CLAUDE_PROJECT_DIR`, which Claude Code sets for the hook
 * commands it runs. A flag naming no known client, or neither sign: not known, and never guessed.
 */
export function hookHarness(flag: string | undefined, env: NodeJS.ProcessEnv = process.env): HookHarness | undefined {
  if (flag !== undefined) return HOOK_HARNESSES.find(h => h === flag);
  return env.CLAUDE_PROJECT_DIR ? 'claude-code' : undefined;
}

/**
 * One recorded run: time, moment, whole-process milliseconds, outcome, findings shown, the client
 * that ran it when known, and for an `error`, what failed: without it a failed run cannot be
 * diagnosed afterwards.
 */
export interface HookRun { t: string; moment: LoopMoment; ms: number; outcome: HookOutcome; shown: number; harness?: HookHarness; reason?: string }

/** Longest `reason` kept in a record. */
const MAX_REASON_CHARS = 160;

/** A thrown value as one bounded line: `TypeError: x is not a function`. */
export function errorReason(error: unknown): string {
  const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return boundedReason(text);
}

function boundedReason(text: string): string {
  return sanitizeForTerminal(text.split('\n')[0]).replace(/\s+/g, ' ').trim().slice(0, MAX_REASON_CHARS);
}

export interface MomentHealth {
  moment: string;
  runs: number;
  lastRun: string;
  p95Ms: number;
  errors: number;
  overruns: number;
  shown: number;
  /** The most recent failed run's reason, when one was recorded. */
  lastError?: { t: string; reason: string };
}

const MAX_BYTES = 1024 * 1024;
/** The most of the record ever read: its end. A peer can grow the file; no reader follows it. */
const MAX_READ_BYTES = 2 * MAX_BYTES;
/** A longer line was not written by {@link recordHookRun}. */
const MAX_LINE_CHARS = 2048;
/** No hook runs longer: its harness stops it first. */
const MAX_RUN_MS = 24 * 3600 * 1000;
/** How far a run's time may be ahead of this machine's clock. */
const CLOCK_SKEW_MS = 5 * 60 * 1000;
const WINDOW_MS = 7 * 24 * 3600 * 1000;

export function hookRunsPath(root: string): string {
  return join(root, OPENLORE_DIR, 'session-ledger', 'hook-runs.jsonl');
}

/** Append one run. Never throws: a record that cannot be written changes nothing. */
export async function recordHookRun(root: string, run: Omit<HookRun, 't' | 'moment'> & { moment: string; t?: string }): Promise<void> {
  try {
    // Never the first writer of `.openlore/`: a repository without one gets no record.
    if (!existsSync(join(root, OPENLORE_DIR))) return;
    // A committed symlink at `.openlore/` or `session-ledger/` would put the record outside the repository.
    if (!plainDirs(root, [OPENLORE_DIR, 'session-ledger'])) return;
    const path = hookRunsPath(root);
    confinedMkdirSync(root, join(root, OPENLORE_DIR, 'session-ledger'), { recursive: true });
    const reason = run.outcome === 'error' && run.reason ? boundedReason(run.reason) : undefined;
    const line = JSON.stringify({ t: run.t ?? new Date().toISOString(), moment: run.moment, ms: Math.round(run.ms), outcome: run.outcome, shown: run.shown, ...(run.harness && HOOK_HARNESSES.includes(run.harness) ? { harness: run.harness } : {}), ...(reason ? { reason } : {}) });
    // One descriptor for the append, the size, and the read: no check-then-use on the path.
    // Never through a link, and only into a regular file (a committed FIFO or device is not one).
    const fd = confinedOpenSync(root, path, fsConstants.O_RDWR | fsConstants.O_APPEND | fsConstants.O_CREAT | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0), 0o644);
    let text: string | undefined;
    try {
      if (!fstatSync(fd).isFile()) return;
      writeSync(fd, `${line}\n`);
      const size = fstatSync(fd).size;
      if (size > MAX_BYTES) text = tailText(fd, size);
    } finally {
      closeSync(fd);
    }
    if (text !== undefined) {
      // A line longer than any this code writes is a peer's, and is not carried over.
      const lines = text.split('\n').filter(l => l && l.length <= MAX_LINE_CHARS);
      const kept = lines.slice(Math.floor(lines.length / 2));
      // This run's own line is lost when a peer left the record without a final newline.
      if (!kept.includes(line)) kept.push(line);
      await atomicWriteFile(root, path, `${kept.join('\n')}\n`);
    }
  } catch { /* health is best-effort */ }
}

/**
 * The end of the open record, as whole lines: at most {@link MAX_READ_BYTES}. A file cut short
 * loses the line the cut fell in.
 */
function tailText(fd: number, size: number): string {
  const length = Math.min(size, MAX_READ_BYTES);
  const buf = Buffer.alloc(length);
  const text = buf.subarray(0, readSync(fd, buf, 0, length, size - length)).toString('utf8');
  return size > length ? text.slice(text.indexOf('\n') + 1) : text;
}

/**
 * One line of the record, or undefined. Other sessions and peers write this file, so every field is
 * checked: its type, its length, and for a name, that it is one this version knows.
 */
function parseRun(line: string): HookRun | undefined {
  if (line.length > MAX_LINE_CHARS) return undefined;
  try {
    const r = JSON.parse(line) as Record<string, unknown> | null;
    if (!r || typeof r !== 'object') return undefined;
    if (typeof r.t !== 'string' || r.t.length > 40 || !Number.isFinite(Date.parse(r.t))) return undefined;
    // No run ends in the future: such a line would count as recent until that date comes.
    if (Date.parse(r.t) > Date.now() + CLOCK_SKEW_MS) return undefined;
    const moment = LOOP_MOMENTS.find(m => m === r.moment);
    const outcome = HOOK_OUTCOMES.find(o => o === r.outcome);
    if (!moment || !outcome) return undefined;
    if (typeof r.ms !== 'number' || !(r.ms >= 0 && r.ms <= MAX_RUN_MS)) return undefined;
    const harness = HOOK_HARNESSES.find(h => h === r.harness);
    return {
      t: r.t, moment, ms: r.ms, outcome, shown: typeof r.shown === 'number' && Number.isInteger(r.shown) && r.shown >= 0 && r.shown <= 10_000 ? r.shown : 0,
      ...(harness ? { harness } : {}),
      ...(typeof r.reason === 'string' && r.reason ? { reason: boundedReason(r.reason) } : {}),
    };
  } catch {
    return undefined;
  }
}

/**
 * Every readable run in the record, oldest first. One descriptor for the kind check, the size and
 * the read; never through a link, and only a regular file. Empty when there is no record.
 */
export function readHookRuns(root: string): HookRun[] {
  let fd: number;
  try { fd = openSync(hookRunsPath(root), fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0)); } catch { return []; }
  let text: string;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return [];
    text = tailText(fd, stat.size);
  } catch {
    return [];
  } finally {
    closeSync(fd);
  }
  const runs: HookRun[] = [];
  for (const line of text.split('\n')) {
    const r = line.trim() ? parseRun(line.trim()) : undefined;
    if (r) runs.push(r);
  }
  return runs;
}

function p95(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.max(0, Math.ceil(0.95 * s.length) - 1)];
}

/** Per moment, over the last 7 days: runs, last run, p95, errors, overruns, findings shown. */
export function readHookHealth(root: string, now = Date.now()): MomentHealth[] {
  const byMoment = new Map<LoopMoment, HookRun[]>();
  for (const r of readHookRuns(root)) {
    if (now - Date.parse(r.t) > WINDOW_MS) continue;
    const runs = byMoment.get(r.moment);
    if (runs) runs.push(r); else byMoment.set(r.moment, [r]);
  }
  return [...byMoment.entries()]
    .sort(([a], [b]) => LOOP_MOMENTS.indexOf(a) - LOOP_MOMENTS.indexOf(b))
    .map(([moment, runs]) => {
      const failed = runs.filter(r => r.outcome === 'error' && r.reason).sort((a, b) => a.t.localeCompare(b.t)).at(-1);
      return {
      moment,
      runs: runs.length,
      lastRun: runs.map(r => r.t).sort().at(-1)!,
      p95Ms: p95(runs.map(r => r.ms)),
      errors: runs.filter(r => r.outcome === 'error').length,
      overruns: runs.filter(r => r.outcome === 'overrun').length,
      shown: runs.reduce((n, r) => n + r.shown, 0),
      ...(failed ? { lastError: { t: failed.t, reason: failed.reason! } } : {}),
      };
    });
}

/** What happened to the findings the hooks showed (design section 4); the four counts sum to `total`. */
export interface FindingOutcomes {
  total: number; fixed: number; decided: number; open: number; notAssessed: number;
  /** Of those, the ones a stop handed back to the agent, by outcome (change: add-verification-feedback-loop). */
  handedBack?: { total: number; fixed: number; decided: number; open: number };
}

/**
 * Over the session records touched in the last 7 days: each distinct finding shown, counted once,
 * as fixed, decided (a decision's title, rationale, or consequences cites its id, `f:1a2b3c4d`),
 * open (still in the last stop receipt), or not assessed. Precedence in that order. Read-only.
 */
export async function readFindingOutcomes(root: string, now = Date.now()): Promise<FindingOutcomes> {
  const out: FindingOutcomes = { total: 0, fixed: 0, decided: 0, open: 0, notAssessed: 0 };
  const dir = deliveredDir(root);
  let names: string[];
  try { names = readdirSync(dir).filter(n => n.endsWith('.json')); } catch { return out; }
  const findings = new Map<string, { state?: string; handedBackAt?: string }>();
  for (const n of names) {
    try {
      const path = join(dir, n);
      if (now - statSync(path).mtimeMs > WINDOW_MS) continue;
      const text = readRegularFileSync(path);
      const rec = JSON.parse(text) as { findings?: Record<string, { state?: unknown; code?: unknown; handedBackAt?: unknown }> };
      for (const [identity, f] of Object.entries(rec.findings ?? {})) {
        if (!/^[0-9a-f]{64}$/.test(identity) || !f || typeof f !== 'object') continue;
        // A once-per-session notice (the no-index line, the silence contract, the slim digest) is
        // not a finding: counting it would report deliveries as findings shown or fixed.
        // A log origin (change: add-log-anchor-conclusions) is evidence, not a fault to fix: no check
        // settles it, so counting it would report it as a finding forever "not assessed".
        // A proven-neutral statement is a fact about the change: there is nothing in it to fix.
        if (f.code === 'notice' || f.code === 'log-origin' || (typeof f.code === 'string' && isStatement(f.code))) continue;
        const prior = findings.get(identity);
        const state = typeof f.state === 'string' ? f.state : undefined;
        const handedBackAt = typeof f.handedBackAt === 'string' ? f.handedBackAt : prior?.handedBackAt;
        // One finding in two sessions: its best outcome counts; handed back in either is handed back.
        if (!prior || (state === 'fixed') || (state === 'open' && !prior.state)) findings.set(identity, { state, ...(handedBackAt ? { handedBackAt } : {}) });
        else if (handedBackAt && !prior.handedBackAt) prior.handedBackAt = handedBackAt;
      }
    } catch { /* an unreadable record counts nothing */ }
  }
  let decisionText = '';
  try {
    const { loadDecisionStore } = await import('../decisions/store.js');
    const store = await loadDecisionStore(root, { readOnly: true });
    // A rejected decision decided nothing.
    decisionText = store.decisions.filter(d => d.status !== 'rejected').map(d => `${d.title}\n${d.rationale}\n${d.consequences}`).join('\n');
  } catch { /* no decisions to join */ }
  for (const [identity, f] of findings) {
    const back = handBackOutcome(identity, { code: '', subject: '', moment: '', shownAt: '', audiences: [], ...(f.state === 'fixed' || f.state === 'open' ? { state: f.state } : {}), ...(f.handedBackAt ? { handedBackAt: f.handedBackAt } : {}) }, decisionText);
    if (back) {
      out.handedBack ??= { total: 0, fixed: 0, decided: 0, open: 0 };
      out.handedBack.total++;
      out.handedBack[back]++;
    }
    out.total++;
    if (f.state === 'fixed') out.fixed++;
    else if (decisionText.includes(`f:${identity.slice(0, 8)}`)) out.decided++;
    else if (f.state === 'open') out.open++;
    else out.notAssessed++;
  }
  return out;
}
