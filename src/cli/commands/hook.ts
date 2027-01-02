/**
 * `openlore hook <moment>` (change: add-agent-loop-hook-surfaces).
 *
 * One command per moment of the agent loop, wired by `openlore install` into the harness's hook
 * events, so the agent receives OpenLore's deterministic receipts without having to call a tool:
 *
 * | Moment        | Claude Code event            | Receipt                                                     |
 * |---------------|------------------------------|-------------------------------------------------------------|
 * | `after-read`  | `PostToolUse` (`Read`)       | the first read of a file this session: its first-touch      |
 * |               |                              | briefing (`file-briefing.ts`); a repeat read is settled by  |
 * |               |                              | the `hook-read.ts` fast entry before the CLI loads          |
 * | `before-edit` | `PreToolUse` (edit tools)    | the target is a generated file: its source and command;     |
 * |               |                              | a file not read (Read tool) or edited this session: its     |
 * |               |                              | briefing; a file read but not yet edited: its tests line    |
 * | `after-tools` | `PostToolUse` (edit tools)   | the edit recorded for the session ledger; new ledger facts; |
 * |               |                              | generated-file, phantom-reference and check-weakening facts |
 * |               |                              | for the edited file                                         |
 * | `before-stop` | `Stop`                       | the `verify_change` receipt for the session's diff: open    |
 * |               |                              | findings new since the last stop are handed back to the     |
 * |               |                              | agent once (a `block` reason); the rest is the user's line  |
 * | `after-compact` | `SessionStart` (`compact`)  | the handoff briefing of the in-flight change                |
 * | `before-subagent` | `PreToolUse` (`Agent|Task`) | nothing: queues the sub-agent's task                      |
 * | `subagent-start` | `SubagentStart`            | the sub-agent's task-scoped briefing and the board's peers  |
 *
 * Every hook reads the harness payload from stdin and prints at most one budgeted receipt as the
 * event's `additionalContext`; it prints nothing when it has nothing new. A fact already delivered
 * under the payload's `session_id` is not repeated. Hooks are advisory: they exit 0, and on a
 * timeout or an error they print nothing. Only `before-stop` holds the agent: once for findings new
 * since the last stop (the hand-back, never on a stop it already held), and for a finding code the
 * repository's `enforcement.policy` makes blocking. A moment is turned off with
 * `hooks.<moment>: false` in `.openlore/config.json`.
 */

import { Command } from 'commander';
import { sanitizeForTerminal, screenJsonText } from '../../utils/misc.js';
import { redactSecretString } from '../../core/services/secret-redaction.js';
import { realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { readStdin, takePreReadStdin } from '../../utils/stdin.js';
import { repoPath } from '../hook-target.js';
import { withLoggerOptions } from '../../utils/logger.js';
import { ARTIFACT_SLIM_DIGEST, OPENLORE_DIR } from '../../constants.js';
import { openloreProjectRoot } from '../../utils/project-root.js';
import { errorReason, hookHarness, recordHookRun, type HookOutcome } from '../../core/services/hook-health.js';
import { recordStopNotices } from '../../core/services/stop-notices.js';
import { HOOK_MOMENTS, armWait, claimFirstTouch, findingIdentity, markBriefed, markFixed, markHandedBack, markOpen, markPushed, hasOpenFindings, markSettledAtStop, markShown, markUsed, momentDisabled, oldestUnusedSymbolLine, readSession, rearmWaits, releaseAwaitedEdits, testsStated, wasBriefed, wasHandedBack, wasShown, writeSession, type HookMoment, type PushedKind, type PushedRefs, type SessionRecord } from '../../core/services/hook-session.js';
import { HAND_BACK_NOTE, STOP_MARGIN_MS, afterEditFindings, beforeEditFindings, briefingFindings, logOriginFindings, repoPrefix, stopFindings, withinMs, type PendingSource, type StatedFinding } from '../../core/services/loop-findings.js';
import type { PendingEdit } from '../../core/services/pending-edits.js';
import { readRegularFileSync } from '../../utils/regular-file.js';

export { HOOK_MOMENTS, repoPath, type HookMoment };
// The findings, their actions and their proof are decided in the shared core (change:
// serve-every-client-from-one-core). This adapter translates the harness's events, removes repeats,
// fits the budget and chooses what to hand back; `one-core.test.ts` holds it to that.
export { HAND_BACK_NOTE, CERTIFICATE_MS, certificateSlice } from '../../core/services/loop-findings.js';
export { applyPendingEdit } from '../../core/services/pending-edits.js';
/** A finding as the shared core states it. */
export type HookItem = StatedFinding;

/** The harness event each moment is wired to (Claude Code). */
export const HOOK_EVENT: Record<HookMoment, string> = {
  // After the Read tool returns: the briefing arrives beside the text the agent asked for.
  'after-read': 'PostToolUse',
  'before-edit': 'PreToolUse',
  'after-tools': 'PostToolUse',
  'before-stop': 'Stop',
  'after-compact': 'SessionStart',
  // The parent's Agent/Task call queues the sub-agent's task; SubagentStart briefs the sub-agent.
  'before-subagent': 'PreToolUse',
  'subagent-start': 'SubagentStart',
};

/** Per-moment budget, in characters of the printed receipt (about four characters a token). */
const BUDGET_CHARS: Record<HookMoment, number> = { 'after-read': 1600, 'before-edit': 1600, 'after-tools': 4800, 'before-stop': 8000, 'after-compact': 8000, 'before-subagent': 0, 'subagent-start': 6000 };
/**
 * Hard time limit per moment, timed in-process; past it the hook prints nothing. before-edit,
 * after-tools, and before-stop were set from measurement (hook-reliability design section 2,
 * `npm run bench:hooks`); each stays below its harness timeout in `MANAGED_HOOKS`.
 */
export const TIMEOUT_MS: Record<HookMoment, number> = { 'after-read': 3_000, 'before-edit': 3_000, 'after-tools': 6_000, 'before-stop': 20_000, 'after-compact': 30_000, 'before-subagent': 5_000, 'subagent-start': 10_000 };
const STDIN_MAX_BYTES = 8 * 1024 * 1024;

const SEVERITY_RANK: Record<string, number> = { critical: 0, error: 1, warning: 2, info: 3 };


/** A finding item states its evidence: a file, a cited line, or a receipt discriminator. */
export function hasProof(item: HookItem): boolean {
  return !!(item.proof && (item.proof.path || item.proof.lineText !== undefined || item.proof.discriminator));
}

/** Longest line redacted for a proof; only its first 80 characters are printed. */
const MAX_PROOF_CHARS = 4_096;

/** A proof line as printed. Redacted before it is cut: a key cut in two is not recognized any more. */
function shortProof(line: string): string {
  const clean = redactSecretString(line.slice(0, MAX_PROOF_CHARS));
  return clean.length > 80 ? `${clean.slice(0, 79)}…` : clean;
}

/** The proof as printed: the file, and the cited line when the text does not already quote it. */
function proofLabel(item: HookItem): string | undefined {
  const p = item.proof;
  if (!p?.path) return undefined;
  const line = p.lineText?.trim();
  return line && !item.text.includes(line) ? `proof: ${p.path}: ${shortProof(line)}` : `proof: ${p.path}`;
}

export interface HookPayload {
  sessionId?: string;
  cwd?: string;
  toolName?: string;
  /** Files the tool call writes, as given (absolute or relative). */
  files: string[];
  /** The shell command of a shell tool call, and its exit status when the payload carries one. */
  command?: string;
  exit?: number;
  /** The shell call was interrupted before it finished. */
  interrupted?: boolean;
  /**
   * The last {@link MAX_OUTPUT_TAIL_CHARS} characters of a FAILED shell call's output (non-zero
   * exit): Claude Code's `PostToolUseFailure` `error` text, or the `tool_response` text. Absent for
   * a successful call, so nothing is matched for it (change: add-log-anchor-conclusions).
   */
  outputTail?: string;
  /** The harness event that ran the hook (`PostToolUseFailure` for a failed Claude Code shell call). */
  hookEvent?: string;
  stopHookActive: boolean;
  /** Whether the payload carries `stop_hook_active` at all (a harness may not send it). */
  stopHookActiveKnown?: boolean;
  /** An Agent/Task tool call: the sub-agent's task and type. */
  agentPrompt?: string;
  subagentType?: string;
  /** A SubagentStart event: the starting sub-agent's type. */
  agentType?: string;
  /** An edit tool call's pending change: Write's content, or Edit/MultiEdit's replacements. */
  edit?: PendingEdit;
  /** A Codex `apply_patch` call's patch text, as sent (the shared core bounds and reads it). */
  patch?: string;
}

/** Read the fields OpenLore uses from a harness hook payload (Claude Code's shape). */
export function parseHookPayload(raw: string): HookPayload {
  let p: Record<string, unknown> = {};
  try {
    const v = JSON.parse(raw) as unknown;
    if (v && typeof v === 'object') p = v as Record<string, unknown>;
  } catch { /* an unreadable payload is an empty one */ }
  const input = p.tool_input && typeof p.tool_input === 'object' ? (p.tool_input as Record<string, unknown>) : {};
  // Codex edits through `apply_patch`: its `command` is the patch text, naming every file it touches.
  const patch = p.tool_name === 'apply_patch' && typeof input.command === 'string' ? input.command : undefined;
  const files = patch !== undefined
    ? patchFiles(patch)
    : [input.file_path, input.path, input.notebook_path].filter((f): f is string => typeof f === 'string' && f.length > 0);
  const response = p.tool_response && typeof p.tool_response === 'object' ? (p.tool_response as Record<string, unknown>) : {};
  let exit = [response.exit_code, response.exitCode, response.returncode, response.code].find((x): x is number => typeof x === 'number' && Number.isInteger(x));
  // Codex sends a shell result as text: its exit status line, when present, heads the text.
  if (exit === undefined && typeof p.tool_response === 'string') {
    const m = /^(?:Exit code: |Process exited with code )(\d+)\b/m.exec(p.tool_response.split('\n', 3).join('\n'));
    if (m) exit = Number(m[1]);
  }
  // Claude Code reports a non-zero shell exit as a tool failure (PostToolUseFailure, `error` text).
  if (exit === undefined && p.hook_event_name === 'PostToolUseFailure') {
    const m = typeof p.error === 'string' ? /exit code (\d+)/i.exec(p.error) : null;
    exit = m ? Number(m[1]) : 1;
  }
  const command = patch === undefined && typeof input.command === 'string' && input.command ? input.command : undefined;
  const outputTail = command !== undefined && exit !== undefined && exit !== 0 ? failedOutputTail(p, response) : undefined;
  return {
    ...(outputTail ? { outputTail } : {}),
    ...(response.interrupted === true || p.is_interrupt === true ? { interrupted: true } : {}),
    ...(command !== undefined ? { command } : {}),
    ...(typeof p.hook_event_name === 'string' && p.hook_event_name ? { hookEvent: p.hook_event_name } : {}),
    ...(exit !== undefined ? { exit } : {}),
    ...(typeof p.session_id === 'string' && p.session_id ? { sessionId: p.session_id } : {}),
    ...(typeof p.cwd === 'string' && p.cwd ? { cwd: p.cwd } : {}),
    ...(typeof p.tool_name === 'string' ? { toolName: p.tool_name } : {}),
    files: files.slice(0, patch !== undefined ? MAX_PATCH_FILES : 1),
    stopHookActive: p.stop_hook_active === true,
    stopHookActiveKnown: typeof p.stop_hook_active === 'boolean',
    ...(typeof input.prompt === 'string' && input.prompt ? { agentPrompt: input.prompt } : {}),
    ...(typeof input.subagent_type === 'string' && input.subagent_type ? { subagentType: input.subagent_type } : {}),
    ...(typeof p.agent_type === 'string' && p.agent_type ? { agentType: p.agent_type } : {}),
    ...pendingEdit(input),
    ...(patch !== undefined ? { patch } : {}),
  };
}

/** Characters of a failed shell call's output kept (its end, where the failure is printed). */
const MAX_OUTPUT_TAIL_CHARS = 32_768;

/** The output text of a failed shell call, bounded to its tail; undefined when the payload has none. */
function failedOutputTail(p: Record<string, unknown>, response: Record<string, unknown>): string | undefined {
  const texts: string[] = [];
  if (typeof p.error === 'string') texts.push(p.error);
  if (typeof p.tool_response === 'string') texts.push(p.tool_response);
  for (const k of ['stdout', 'stderr', 'output']) if (typeof response[k] === 'string') texts.push(response[k] as string);
  const text = texts.filter(Boolean).join('\n');
  if (!text) return undefined;
  return text.length > MAX_OUTPUT_TAIL_CHARS ? text.slice(text.length - MAX_OUTPUT_TAIL_CHARS) : text;
}

/** Files of one patch recorded and checked (a larger patch is a bulk change). */
const MAX_PATCH_FILES = 200;

const PATCH_FILE_MARKS = ['*** Add File: ', '*** Update File: ', '*** Delete File: ', '*** Move to: '];

/**
 * The files a Codex `apply_patch` patch adds, updates, deletes, or moves to, in order, once each.
 * One pass with no regular expression: the patch is untrusted text of any length.
 */
export function patchFiles(patch: string): string[] {
  const out = new Set<string>();
  for (const raw of patch.split('\n')) {
    const line = raw.trimStart();
    const mark = PATCH_FILE_MARKS.find(m => line.startsWith(m));
    const path = mark ? line.slice(mark.length).trim() : '';
    if (path) out.add(path);
    if (out.size > MAX_PATCH_FILES) break;
  }
  return [...out];
}

/** The pending change an edit tool call carries (Claude Code's Write, Edit, and MultiEdit inputs). */
function pendingEdit(input: Record<string, unknown>): { edit?: PendingEdit } {
  if (typeof input.content === 'string') return { edit: { content: input.content } };
  const one = (e: unknown) => {
    const x = e as Record<string, unknown> | null;
    return x && typeof x.old_string === 'string' && typeof x.new_string === 'string'
      ? { oldString: x.old_string, newString: x.new_string, replaceAll: x.replace_all === true } : null;
  };
  const list = Array.isArray(input.edits) ? input.edits.map(one) : [one(input)];
  if (!list.length || list.some(e => e === null)) return {};
  return { edit: { edits: list as Array<{ oldString: string; newString: string; replaceAll: boolean }> } };
}


/** Keep the most severe items within the budget; the rest are counted. */
export function renderReceipt(moment: HookMoment, items: HookItem[], budgetChars = BUDGET_CHARS[moment]): string | null {
  return renderShown(moment, items, budgetChars).text;
}

/** The receipt and the keys of the items it shows (only those count as delivered). */
function renderShown(moment: HookMoment, items: HookItem[], budgetChars = BUDGET_CHARS[moment]): { text: string | null; shown: HookItem[] } {
  if (!items.length) return { text: null, shown: [] };
  const sorted = [...items].sort((a, b) => (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9));
  const header = `[openlore ${moment}]`;
  const lines: string[] = [];
  let used = header.length;
  let omitted = 0;
  let omittedOnce = 0;
  const shown: HookItem[] = [];
  for (const it of sorted) {
    // Proof and action are labeled data beside the next action, never an imperative of the hook's own.
    const labels = [it.next && `next action: ${it.next}`, it.fact && `fact: ${it.fact}`, it.action && `action: ${it.action}`, proofLabel(it)].filter(Boolean);
    const line = sanitizeForTerminal(`- ${it.text}${labels.length ? ` (${labels.join('; ')})` : ''}${it.id && !it.once ? ` [f:${it.id}]` : ''}`);
    if (used + line.length + 1 > budgetChars) { if (it.once) omittedOnce++; else omitted++; continue; }
    lines.push(line);
    shown.push(it);
    used += line.length + 1;
  }
  if (!lines.length) return { text: null, shown: [] };
  if (omitted) lines.push(`- ${omitted} more fact(s) not shown (budget); they are stated on a later call.`);
  if (omittedOnce) lines.push(`- ${omittedOnce} first-touch line(s) not shown (budget).`);
  return { text: `${header}\n${lines.join('\n')}`, shown };
}

const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf899d15f71049056';

/**
 * What this session's facts compare with: its start commit, when every move of HEAD since then was
 * a commit (the session's own work). A checkout, pull, merge, reset, or rebase since then brings in
 * work that is not the session's, so the facts compare with HEAD from that point. Unknown (no HEAD
 * yet): the empty tree.
 */
async function sessionBaseline(root: string, startHead: string): Promise<string | undefined> {
  const head = await headSha(root);
  if (!head) return startHead === EMPTY_TREE ? EMPTY_TREE : undefined;
  if (startHead === EMPTY_TREE || startHead === head) return startHead;
  try {
    const { execFileGit } = await import('../../utils/git-exec.js');
    const log = String((await execFileGit('git', ['reflog', '--format=%H %gs', '-n', '500', 'HEAD'], { cwd: root })).stdout).split('\n');
    for (const line of log) {
      const [sha, ...rest] = line.split(' ');
      if (sha === startHead) return startHead; // reached the start: only commits since
      if (!/^commit\b/.test(rest.join(' '))) return head;
    }
  } catch { /* no reflog: compare with HEAD */ }
  return head;
}

async function headSha(root: string): Promise<string | undefined> {
  try {
    const { execFileGit } = await import('../../utils/git-exec.js');
    const sha = String((await execFileGit('git', ['rev-parse', '--verify', 'HEAD^{commit}'], { cwd: root })).stdout).trim();
    return /^[0-9a-f]{40,64}$/.test(sha) ? sha : undefined;
  } catch {
    return undefined;
  }
}

/** The item's identity and printed id; an item with no code is identified by its key. */
function withIdentity(i: HookItem): { identity: string; id: string } {
  return i.code ? findingIdentity(i.code, i.subject ?? '', i.proof) : findingIdentity(i.key, '');
}


/**
 * The items a stop hands back to the agent (design.md): an exact, registered finding (or a
 * still-set env key) with an action, not handed back before in this session (or fixed since and
 * back). The risk summary, removed or re-signed functions whose callers the receipt does not check,
 * spec drift, the test-run line, the impact certificate, and disclosures stay the user's line.
 */
export function handBackItems<T extends HookItem & { identity: string }>(session: SessionRecord, items: readonly T[]): T[] {
  return items.filter(i => i.handBack && !i.once && i.action && i.severity !== 'info' && !wasHandedBack(session, i.identity));
}

/**
 * `subagent-start`: the starting sub-agent's task-scoped briefing (its task as queued by
 * `before-subagent`) and the live peers on the footprint board. Not deduplicated: each sub-agent is
 * a fresh context.
 */
async function subagentStart(root: string, payload: HookPayload, timeoutMs: number, report: HookRunReport): Promise<HookRunResult> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<'timeout'>(r => { timer = setTimeout(() => r('timeout'), timeoutMs); timer.unref?.(); });
  try {
    const work = withLoggerOptions({ quiet: true }, async () => {
      const { takeSubagentTask, subagentBriefing } = await import('../../core/services/subagent-briefing.js');
      const prompt = await takeSubagentTask(root, { sessionId: payload.sessionId, agentType: payload.agentType }).catch(() => undefined);
      return subagentBriefing(root, prompt, BUDGET_CHARS['subagent-start']);
    });
    const text = await Promise.race([work, timeout]);
    if (text === 'timeout') report.outcome = 'overrun';
    if (text === 'timeout' || !text) return { stdout: '', exitCode: 0 };
    const capped = sanitizeForTerminal(text, { keepNewlines: true }).slice(0, BUDGET_CHARS['subagent-start']).replace(/[\uD800-\uDBFF]$/, '');
    return { stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: 'SubagentStart', additionalContext: capped } }), exitCode: 0 };
  } catch (error) {
    report.outcome = 'error';
    report.reason = errorReason(error);
    return { stdout: '', exitCode: 0 };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * `after-compact`: the handoff briefing, so the agent resumes from the computed state of its change
 * rather than the compaction summary alone. Stated after every compaction (not deduplicated).
 */
async function afterCompact(root: string, timeoutMs: number, report: HookRunReport, lines: Array<PushedRefs & { kind: PushedKind }> = []): Promise<HookRunResult> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<'timeout'>(r => { timer = setTimeout(() => r('timeout'), timeoutMs); timer.unref?.(); });
  try {
    const work = withLoggerOptions({ quiet: true }, async () => {
      const handoff = await import('../../core/services/mcp-handlers/handoff.js');
      const b = await handoff.handleGetHandoffBriefing({ directory: root });
      return { text: handoff.renderHandoff(b, { boundaries: 'summary' }), b, handoff };
    });
    const done = await Promise.race([work, timeout]);
    if (done === 'timeout') report.outcome = 'overrun';
    if (done === 'timeout' || !done.text) return { stdout: '', exitCode: 0 };
    const text = done.text.slice(0, BUDGET_CHARS['after-compact']).replace(/[\uD800-\uDBFF]$/, '');
    // The record is best-effort: it never costs the agent its briefing.
    try { lines.push(...done.handoff.handoffPushed(done.b, text)); } catch { /* not recorded */ }
    return { stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: text } }), exitCode: 0 };
  } catch (error) {
    report.outcome = 'error';
    report.reason = errorReason(error);
    return { stdout: '', exitCode: 0 };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Whether task-scoped context injection is turned off (`contextInjection.mode: "off"`). */
function injectionOff(root: string): boolean {
  try {
    const cfg = JSON.parse(readRegularFileSync(join(root, OPENLORE_DIR, 'config.json'))) as { contextInjection?: { mode?: string } };
    return cfg?.contextInjection?.mode === 'off';
  } catch { return false; }
}

/** Time for the first-touch briefing inside the before-edit moment's limit (beside the pending check). */
const BRIEFING_MS = 2_000;
/** Time the before-edit moment keeps after its briefing, for the receipt and the record. */
const BRIEFING_MARGIN_MS = 500;
/** Less time left than this, and the before-edit briefing is not started (it is tried at a later touch). */
const MIN_BRIEFING_MS = 300;


/**
 * `after-read`: the first read of a file this session gets its briefing; a repeat read gets nothing.
 * Either way the read first follows the pushed lines that name the file (task 2.5).
 */
async function afterRead(root: string, sessionId: string | undefined, files: readonly string[], timeoutMs: number, report: HookRunReport, startedAt: number): Promise<HookRunResult> {
  const silent: HookRunResult = { stdout: '', exitCode: 0 };
  // Once per session: without a session id there is no record to keep it once.
  if (!sessionId || files.length !== 1) return silent;
  const file = files[0];
  const session = readSession(root, sessionId);
  // Only lines pushed before this read began: a sibling read's briefing in the same batch was not seen.
  const used = session.pushed ? markUsed(session, { kind: 'read', files: [file], before: startedAt }) : 0;
  if (wasBriefed(session, file) || momentDisabled(root, 'after-read')) {
    if (used) await writeSession(root, sessionId, session);
    return silent;
  }
  // One of several parallel reads of the file (a batch reading it in chunks) states the briefing:
  // the one that holds the claim. A read that finds a live claim, or (once it holds the claim) finds
  // the file briefed by a sibling that finished first, says nothing.
  const release = claimFirstTouch(root, sessionId, file);
  if (!release || wasBriefed(readSession(root, sessionId), file)) {
    release?.();
    if (used) await writeSession(root, sessionId, session);
    return silent;
  }
  try {
    // Read before `startedAt` is stamped: that stamp is what says a hook already ran.
    const firstHook = session.startedAt === undefined && !session.startHead;
    session.startedAt ??= new Date().toISOString();
    // The first read is usually the session's first hook: its dirty files are recorded here, so a
    // later stop can tell the agent's own edits from a tree that was already dirty. It shares this
    // moment's limit with the briefing rather than adding to it: the two were separate budgets, so
    // the worst case was the sum of both, past the moment's own timeout (round 4 review).
    const until = Date.now() + timeoutMs;
    await ensureDirtyRecord(root, session, Math.min(DIRTY_RECORD_MS, until - Date.now()), firstHook);
    const items = await withinMs<HookItem[] | undefined | 'timeout'>(withLoggerOptions({ quiet: true }, () => briefingFindings(root, file, 'after-read', session)).catch((e: unknown) => {
      report.outcome = 'error';
      report.reason = errorReason(e);
      return undefined;
    }), Math.max(0, until - Date.now()), 'timeout' as const);
    // Briefed once, shown or not: a briefing that did not finish is not tried on every later read.
    // One that could not read the index (none yet, not ready, an error) is tried at the next read.
    if (items !== undefined) markBriefed(session, file);
    // A briefing that said the file is stale has said all an edit would: its tests are not assessed.
    if (Array.isArray(items) && items.some(i => i.code === 'first-touch-stale')) markBriefed(session, file, 'tests');
    if (items === 'timeout') report.outcome = 'overrun';
    const { text, shown } = items === 'timeout' || items === undefined ? { text: null, shown: [] } : renderShown('after-read', items.filter(hasProof));
    // Briefing lines are facts, not findings: the run reports no finding shown.
    if (text) recordPushed(session, 'after-read', shown, files);
    await writeSession(root, sessionId, session);
    return text ? { stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: HOOK_EVENT['after-read'], additionalContext: text } }), exitCode: 0 } : silent;
  } finally {
    release();
  }
}

/**
 * Mark the session's pushed lines whose symbol an OpenLore tool served after the line was pushed
 * (the session ledger's served set, as its lease tokens record it). Returns how many it marked.
 */
async function markServedUse(root: string, session: SessionRecord): Promise<number> {
  const oldest = oldestUnusedSymbolLine(session);
  if (oldest === undefined) return 0;
  try {
    const { recentServedFunctions } = await import('../../core/services/lease-tokens.js');
    const served = await recentServedFunctions(root, Math.max(0, Date.now() - oldest));
    return served.length ? markUsed(session, { kind: 'tool', served }) : 0;
  } catch {
    return 0;
  }
}

/**
 * Record the content hash of each dirty file, once per session, at its first hook that can
 * (change: make-stop-quiet-and-fast, task 1.1). Returns true when this call took the record.
 *
 * An EMPTY record is a real answer (the tree was clean); only `undefined` means none was taken,
 * and then the stop attributes nothing to this session. Bounded by `ms`: a tree with many dirty
 * files must never cost a moment its budget.
 *
 * ONLY the session's first hook may take it (`first`). A later moment's snapshot would already hold
 * whatever the session did through the shell before it, and recording that as the starting state
 * would launder a real edit into the baseline (round 1 review). The start commit is stamped with
 * it, so a session that commits its work still has the commits counted.
 */
async function ensureDirtyRecord(root: string, session: SessionRecord, ms: number, first: boolean): Promise<boolean> {
  if (!first || session.dirtyAtStart !== undefined || ms <= 0) return false;
  const { dirtySnapshot } = await import('../../core/services/session-changes.js');
  const snapshot = await withinMs(dirtySnapshot(root).catch(() => undefined), ms, undefined);
  if (snapshot === undefined) return false;
  session.dirtyAtStart = snapshot;
  session.startHead ??= (await headSha(root)) ?? EMPTY_TREE;
  return true;
}

/** Time a dirty-file record may take inside one moment. */
const DIRTY_RECORD_MS = 2_000;

/** Time the stop may spend working out what this session changed, before its own clock starts. */
const SESSION_CHANGES_MS = 3_000;

/**
 * Record the printed lines that name something (change: add-pushed-evidence-yield). A before-edit
 * line that names a file of the pending edit waits for that edit: it does not follow the line.
 */
function recordPushed(session: SessionRecord, moment: HookMoment, shown: readonly HookItem[], files: readonly string[]): void {
  for (const i of shown) {
    if (!i.pushed) continue;
    const line = markPushed(session, moment, i.pushed.kind, i.pushed);
    if (line && moment === 'before-edit' && line.files.some(f => files.includes(f))) armWait(line);
  }
}


/** `after-tools` for a failed shell command: the emitters of the log lines it printed, once per session. */
async function failedCommandOrigins(root: string, payload: HookPayload, timeoutMs: number, report: HookRunReport): Promise<HookRunResult> {
  const silent: HookRunResult = { stdout: '', exitCode: 0 };
  const items = await withinMs<HookItem[] | 'timeout'>(withLoggerOptions({ quiet: true }, () => logOriginFindings(root, payload.outputTail!)).catch(() => []), timeoutMs, 'timeout');
  if (items === 'timeout') { report.outcome = 'overrun'; return silent; }
  if (!items.length) return silent;
  const session = readSession(root, payload.sessionId);
  const fresh = items.filter(hasProof).map(i => ({ ...i, ...withIdentity(i) })).filter(i => !wasShown(session, i.identity, 'agent'));
  const { text, shown } = renderShown('after-tools', fresh);
  if (!text) return silent;
  report.shown = shown.length;
  for (const i of shown as Array<HookItem & { identity: string }>) {
    session.keys.add(i.key);
    markShown(session, i.identity, { code: i.code ?? i.key, subject: i.subject ?? '' }, 'after-tools', 'agent');
  }
  recordPushed(session, 'after-tools', shown, []);
  await writeSession(root, payload.sessionId, session);
  // The event's own name: a failed Claude Code shell call is a PostToolUseFailure.
  const hookEventName = payload.hookEvent === 'PostToolUseFailure' ? 'PostToolUseFailure' : HOOK_EVENT['after-tools'];
  return { stdout: JSON.stringify({ hookSpecificOutput: { hookEventName, additionalContext: text } }), exitCode: 0 };
}

export interface HookRunResult { stdout: string; exitCode: 0 }

/** What one run did, for the hook-health record (change: hook-reliability, task 6.1). */
export interface HookRunReport { root?: string; outcome: HookOutcome; shown: number; reason?: string }

/**
 * Run one moment over a payload, then SCREEN the result.
 *
 * Never throws and always exits 0: a timeout or an error prints nothing. Exported for tests; the
 * CLI prints `stdout`.
 *
 * Screening happens here rather than in each moment, because every moment's payload is
 * repository-derived text going straight into model context and only `subagent-start` screened its
 * own. The class only removes characters inside the JSON's string literals, so the harness still
 * parses exactly one object.
 */
export async function runHook(
  moment: HookMoment, raw: string,
  opts: {
    cwd?: string; timeoutMs?: number; userScope?: boolean; onRun?: (report: HookRunReport) => void;
    /** The harness that runs the hook (`--harness`); the first-touch briefing is Claude Code's only. */
    harness?: string;
    /** When this hook's event began (the CLI: its process start); a read follows only lines pushed before it. */
    startedAt?: number;
  } = {},
): Promise<HookRunResult> {
  const report: HookRunReport = { outcome: 'ok', shown: 0 };
  // The last line of the fail-open contract: a check module that does not load, or a throw on any
  // path outside a moment's own guard, still ends in silence (change: hook-reliability).
  try {
    if (opts.harness === 'gemini') raw = normalizeGeminiPayload(raw);
    const r = await runHookUnscreened(moment, raw, opts, report);
    if (opts.harness === 'gemini' && r.stdout) {
      const output = JSON.parse(r.stdout);
      // Gemini's AfterAgent uses deny for retry; AfterTool accepts context without a Claude event name.
      if (output.decision === 'block') output.decision = 'deny';
      if (output.hookSpecificOutput) delete output.hookSpecificOutput.hookEventName;
      r.stdout = JSON.stringify(output);
    }
    return r.stdout ? { ...r, stdout: screenJsonText(r.stdout) } : r;
  } catch (error) {
    report.outcome = 'error';
    report.reason = errorReason(error);
    return { stdout: '', exitCode: 0 };
  } finally {
    opts.onRun?.(report);
  }
}

/** Normalize only Gemini's documented tool names and response fields; the findings stay shared. */
export function normalizeGeminiPayload(raw: string): string {
  const payload = JSON.parse(raw);
  const tools: Record<string, string> = { read_file: 'Read', write_file: 'Write', replace: 'Edit', run_shell_command: 'Bash' };
  payload.tool_name = tools[payload.tool_name] ?? payload.tool_name;
  if (payload.tool_response && typeof payload.tool_response === 'object') {
    const response = payload.tool_response;
    payload.tool_response = { ...response, ...(typeof response.llmContent === 'string' ? { output: response.llmContent } : {}) };
  }
  return JSON.stringify(payload);
}

async function runHookUnscreened(moment: HookMoment, raw: string, opts: { cwd?: string; timeoutMs?: number; userScope?: boolean; harness?: string; startedAt?: number }, report: HookRunReport): Promise<HookRunResult> {
  const silent: HookRunResult = { stdout: '', exitCode: 0 };
  const payload = parseHookPayload(raw);
  // The OpenLore root: the nearest directory at or above the session's working directory (the agent
  // may have `cd`-ed into a subdirectory) that has `.openlore`. None: nothing to say.
  const start = resolve(payload.cwd ?? opts.cwd ?? process.cwd());
  // The working directory first; when it is above the project (a monorepo top), the edited file's.
  const root = openloreProjectRoot(start) ?? (payload.files[0] ? openloreProjectRoot(dirname(resolve(start, payload.files[0]))) : undefined);
  if (!root) return silent;
  // The user-scope wiring stands down where the repository wires this moment itself: one receipt,
  // and one hook-health record, per event (change: user-scope-loop-hooks).
  if (opts.userScope) {
    // Set before the check loads: a failure to load it is this hook's own run, and is recorded.
    report.root = root;
    const { repoWiresStep } = await import('../install/hook-wiring-health.js');
    if (repoWiresStep([process.env.CLAUDE_PROJECT_DIR, root, start], `hook ${moment}`)) { report.root = undefined; return silent; }
  }
  report.root = root;
  if (momentDisabled(root, moment)) return silent;
  // The stop the hand-back held: never held again, and its lines were given with the hold. A harness
  // that does not say (`stop_hook_active` absent) is taken at its word only through the record: the
  // stop right after a held one is the held one's retry.
  if (moment === 'before-stop') {
    if (payload.stopHookActive) return silent;
    if (!payload.stopHookActiveKnown && payload.sessionId) {
      const rec = readSession(root, payload.sessionId);
      if (rec.lastStop === 'held') { rec.lastStop = 'free'; rec.lastStopSet = true; await writeSession(root, payload.sessionId, rec); return silent; }
    }
  }
  if (moment === 'after-compact') {
    // A compaction drops the slim digest and the silence contract from the agent's context: the
    // next prompt states them again (change: adopt-agent-context-interop). Best-effort.
    if (payload.sessionId) {
      const session = readSession(root, payload.sessionId);
      markFixed(session, 'slim-digest', [ARTIFACT_SLIM_DIGEST], new Set());
      for (const f of Object.values(session.findings)) if (f.code === 'notice' && f.subject === 'silence-contract') f.state = 'fixed';
      await writeSession(root, payload.sessionId, session);
    }
    const lines: Array<PushedRefs & { kind: PushedKind }> = [];
    const r = await afterCompact(root, opts.timeoutMs ?? TIMEOUT_MS[moment], report, lines);
    if (r.stdout && payload.sessionId && lines.length) {
      const session = readSession(root, payload.sessionId);
      for (const l of lines) markPushed(session, moment, l.kind, l);
      await writeSession(root, payload.sessionId, session);
    }
    return r;
  }
  if (moment === 'before-subagent') {
    // Nothing reads the queue when sub-agent briefings or task injection are off: nothing is stored.
    if ((payload.toolName === 'Agent' || payload.toolName === 'Task') && payload.agentPrompt && !momentDisabled(root, 'subagent-start') && !injectionOff(root)) {
      const { queueSubagentTask } = await import('../../core/services/subagent-briefing.js');
      let timer: NodeJS.Timeout | undefined;
      // Bounded: a held queue lock must never stall the parent's Agent call.
      const limit = new Promise<void>(r => { timer = setTimeout(r, opts.timeoutMs ?? TIMEOUT_MS[moment]); timer.unref?.(); });
      await Promise.race([withLoggerOptions({ quiet: true }, async () => queueSubagentTask(root, { sessionId: payload.sessionId, agentType: payload.subagentType, prompt: payload.agentPrompt! })).catch(() => undefined), limit]);
      if (timer) clearTimeout(timer);
    }
    return silent; // only queues: the parent's tool call gets no output
  }
  if (moment === 'subagent-start') return subagentStart(root, payload, opts.timeoutMs ?? TIMEOUT_MS[moment], report);
  // A relative path is the harness's, from its working directory (Codex patches), not the root's.
  const files = payload.files.map(f => repoPath(root, resolve(start, f))).filter((f): f is string => !!f);
  // A shell command (after-tools sees them too): count it and record a test run, nothing else, so a
  // shell call stays cheap.
  if (moment === 'after-tools' && payload.command !== undefined && !files.length) {
    // One time limit for the whole moment: the origins get what the record keeping left.
    const shellDeadline = Date.now() + (opts.timeoutMs ?? TIMEOUT_MS[moment]);
    if (payload.sessionId) {
      const { recordShellCommand } = await import('../../core/services/test-run-ledger.js');
      await withLoggerOptions({ quiet: true }, async () => recordShellCommand(root, payload.sessionId!, payload.command!, payload.exit, payload.interrupted === true)).catch(() => undefined);
      // A command that names a test path a pushed line named follows that line. Bounded by the
      // moment's limit: a shell call is never held up past it.
      const session = readSession(root, payload.sessionId);
      // A shell command runs BEFORE this hook, so a dirty record taken here could already hold its
      // edit and would under-report. The session is only MARKED as having had a hook, so a later
      // stop knows it is not the session's first and leaves what changed unknown — which reports
      // every finding, as it did before (change: make-stop-quiet-and-fast).
      if (session.startedAt === undefined && !session.startHead) await writeSession(root, payload.sessionId, session);
      if (session.pushed) {
        // The command may spell the root through a link (`/tmp` for `/private/tmp`): both forms count.
        const real = (p: string) => { try { return realpathSync(p); } catch { return p; } };
        const changed = markUsed(session, { kind: 'command', text: payload.command, root, cwd: start })
          + (real(root) !== root || real(start) !== start ? markUsed(session, { kind: 'command', text: payload.command, root: real(root), cwd: real(start) }) : 0)
          + await withinMs(markServedUse(root, session), opts.timeoutMs ?? TIMEOUT_MS[moment], 0);
        if (changed) await writeSession(root, payload.sessionId, session);
      }
    }
    // A failed command: the log lines it printed, resolved to the code that emits them. A
    // successful one has no output tail, so nothing is matched (change: add-log-anchor-conclusions).
    if (payload.outputTail) return failedCommandOrigins(root, payload, Math.max(0, shellDeadline - Date.now()), report);
    return silent;
  }
  if (moment === 'before-edit' && !files.length) return silent;
  // Only the Read tool is a read (a Bash `cat` or a Grep is not); the fast entry applies the same rule.
  if (moment === 'after-read') return payload.toolName === undefined || payload.toolName === 'Read' ? afterRead(root, payload.sessionId, files, opts.timeoutMs ?? TIMEOUT_MS[moment], report, opts.startedAt ?? Date.now()) : silent;

  let timer: NodeJS.Timeout | undefined;
  const deadline = Date.now() + (opts.timeoutMs ?? TIMEOUT_MS[moment]);
  const timeout = new Promise<'timeout'>(r => { timer = setTimeout(() => r('timeout'), opts.timeoutMs ?? TIMEOUT_MS[moment]); timer.unref?.(); });
  // A before-edit briefing that started: on an overrun the file still counts as briefed, so the
  // next edit of it does not pay (and overrun) again.
  let briefStarted: string | undefined;
  try {
    const session = readSession(root, payload.sessionId);
    // Use first, then this run's own lines: a line is followed only by what comes after it. An
    // edit follows the lines that name the edited file; a before-edit is only an intent.
    const used = session.pushed
      ? (moment === 'after-tools' ? markUsed(session, { kind: 'edit', files }) : 0)
        + await Promise.race([markServedUse(root, session), timeout.then(() => 0)])
      : 0;
    // The commit this session started from: recorded by its first hook (git's empty tree on an
    // unborn branch), reused by every later one.
    // This session's first hook writes the record (writeSession always stamps `startedAt`), so an
    // absent one at a later moment means the first hook could not take it.
    const firstHook = session.startedAt === undefined && !session.startHead;
    if (!session.startHead) session.startHead = (await headSha(root)) ?? EMPTY_TREE;
    const baseline = await sessionBaseline(root, session.startHead);
    // What this session changed, against the record its first hook took. `undefined`: not known,
    // and then the stop reports as it did before — silence is never read as "nothing changed".
    let changes: Awaited<ReturnType<typeof import('../../core/services/session-changes.js').sessionChanges>>;
    if (moment === 'before-stop' && payload.sessionId) {
      // A stop that IS the session's first hook takes NO record. The tree it would record is the
      // tree AFTER whatever this session already did, so comparing it with itself says "nothing
      // changed" about this stop, and keeping it would launder every one of those edits into the
      // baseline of the NEXT stop as well (round 2 review). What this session changed stays not
      // known for the whole session, and every stop reports everything it computes. A session whose
      // other moments are wired records the tree at the first of them, before any edit.
      if (!firstHook && session.dirtyAtStart !== undefined) {
        const { sessionChanges } = await import('../../core/services/session-changes.js');
        // Bounded like the record it compares against: this runs BEFORE the stop's own race, so an
        // unbounded read here would spend the whole budget before the receipt starts. Past the
        // limit what changed is not known, and the stop reports everything (round 1 review).
        changes = await withinMs(sessionChanges(root, session.dirtyAtStart, session.startHead, {
          sessionId: payload.sessionId,
          ...(session.startedAt ? { startedAt: Date.parse(session.startedAt) } : {}),
        }).catch(() => undefined), Math.max(0, Math.min(SESSION_CHANGES_MS, deadline - Date.now() - STOP_MARGIN_MS)), undefined);
      }
      // Nothing changed and nothing is open: the stop says nothing and never opens the index. The
      // run is still recorded (`report.root` is set), so `openlore status` counts it.
      if (changes && !changes.files.length && !changes.commits && !hasOpenFindings(session)) {
        session.lastStop = 'free';
        session.lastStopSet = true;
        await writeSession(root, payload.sessionId, session);
        // The notices of the last stop that DID assess something are left standing: this stop
        // assessed nothing, so it has nothing to say about what was not assessed, and the record
        // carries its own date for `openlore status` to show (round 4 review).
        return silent;
      }
    } else if (moment === 'before-edit') {
      // Before the edit lands: the record is of the tree as the agent found it. `after-tools` runs
      // AFTER its edit, so a record taken there would hold that edit and under-report; it only
      // marks the session (writeSession below), leaving what changed unknown.
      await ensureDirtyRecord(root, session, Math.min(DIRTY_RECORD_MS, deadline - Date.now() - BRIEFING_MARGIN_MS), firstHook);
    }
    // Quiet: the hook's stdout is the harness's JSON channel, so no log line may reach it.
    const work = withLoggerOptions({ quiet: true }, async () => {
      const runs = await import('../../core/services/test-run-ledger.js');
      if (moment === 'before-edit') {
        if (payload.sessionId) await runs.recordEditIntent(root, payload.sessionId, files).catch(() => undefined);
        // An edit of a file not read (or edited) before in this session: its first-touch briefing,
        // bounded on its own beside the edit's own checks. `hooks.after-read: false` turns it off too.
        // Bounded by the time this moment has left (a margin kept for the receipt and the record).
        // Claude Code only (the proposal's scope): another harness gets the edit's own checks.
        const briefMs = Math.min(BRIEFING_MS, deadline - Date.now() - BRIEFING_MARGIN_MS);
        // A file read first (Claude Code requires it for an existing file) was briefed at its read:
        // its edit still gets the edit moment's own line, the asserting tests, once.
        const briefedAtRead = files.length === 1 && wasBriefed(session, files[0]);
        const brief = payload.sessionId && files.length === 1 && opts.harness !== 'codex' && briefMs >= MIN_BRIEFING_MS
          && !(briefedAtRead && testsStated(session, files[0])) && !momentDisabled(root, 'after-read');
        if (brief) { session.startedAt ??= new Date().toISOString(); briefStarted = files[0]; }
        // The pending change as this client gives it. A patch path is the harness's, from its
        // working directory, and is confined to the repository before anything reads it.
        const pending: PendingSource | undefined = payload.patch !== undefined
          ? { kind: 'patch', text: payload.patch, resolve: f => repoPath(root, resolve(start, f)) }
          : payload.edit && files.length === 1 ? { kind: 'edit', file: files[0], edit: payload.edit } : undefined;
        const [items, briefing] = await Promise.all([
          beforeEditFindings(root, files, pending),
          brief ? withinMs<HookItem[] | undefined | 'timeout'>(briefingFindings(root, files[0], 'before-edit', session, briefedAtRead ? 'tests' : undefined).catch(() => undefined), briefMs, 'timeout') : Promise.resolve(undefined),
        ]);
        // Undefined: the index could not be read; the file is briefed at a later touch.
        if (brief && briefing !== undefined) { markBriefed(session, files[0]); markBriefed(session, files[0], 'tests'); }
        return { items: [...items, ...(Array.isArray(briefing) ? briefing : [])] };
      }
      if (moment === 'after-tools') {
        if (payload.sessionId) await runs.recordEdits(root, payload.sessionId, files).catch(() => undefined);
        const ran = new Set<string>();
        return { items: await afterEditFindings(root, files, baseline, ran), ran };
      }
      // The pre-existing set is named in repository paths (git's own spelling); the items are named
      // in root paths, so it is converted once, here, to the form the filter compares. One prefix
      // for both, so a transient git failure can never make the two disagree.
      const itemPrefix = await repoPrefix(root).catch(() => '');
      return stopFindings(root, baseline, payload.sessionId, deadline,
        changes ? new Set(changes.preexisting.map(f => (itemPrefix && f.startsWith(itemPrefix) ? f.slice(itemPrefix.length) : f))) : undefined,
        itemPrefix);
    });
    const done = await Promise.race([work, timeout]);
    if (done === 'timeout') {
      report.outcome = 'overrun';
      if (briefStarted) { markBriefed(session, briefStarted); markBriefed(session, briefStarted, 'tests'); }
      if (used || briefStarted) await writeSession(root, payload.sessionId, session);
      // A stop that ran out of time assessed nothing, and it is the run most likely to have had
      // incomplete checks. Writing nothing left the PREVIOUS stop's notices standing under "Last
      // stop" in `openlore status`, where they read as this stop's (round 3 review).
      if (moment === 'before-stop') {
        await recordStopNotices(root, [{
          code: 'notice', subject: 'overrun',
          text: 'The last stop ran out of time, so nothing it computes was assessed and its silence is not a clean result.',
        }]);
      }
      return silent;
    }
    // Once per session per audience: the before-stop receipt is the user's, every other moment
    // speaks to the agent (design section 3).
    const audience = moment === 'before-stop' ? 'user' : 'agent';
    // A finding with no proof is not stated (design section 4); briefings are other moments.
    const all = done.items.filter(hasProof).map(i => ({ ...i, ...withIdentity(i) }));
    // A completed before-edit starts a new edit call: a line an earlier call never landed is released,
    // and a line this call states again (shown now or before) waits for this call's edit. An
    // overrun changes no wait: it cannot tell which lines this call repeats.
    if (moment === 'before-edit' && session.pushed) {
      releaseAwaitedEdits(session, files);
      for (const i of all) if (i.pushed?.files?.some(f => files.includes(f))) rearmWaits(session, i.pushed.kind, i.pushed.files);
    }
    const reported = new Set(all.map(i => i.identity));
    // Acted-on states (design section 4): after an agent edit, a check that ran to completion and
    // no longer reports a finding on the edited file fixed it; the stop receipt marks what is open.
    if ('ran' in done) for (const check of done.ran) markFixed(session, check, files, reported);
    if (moment === 'before-stop') {
      // The limits of this run go to `openlore status`, not to the user's line (task 1.5).
      await recordStopNotices(root, 'notices' in done ? done.notices ?? [] : []);
      // A finding handed back at an earlier stop that a completed check no longer reports is fixed.
      if ('settled' in done && done.settled) markSettledAtStop(session, done.settled, reported, 'off' in done ? done.off : undefined, 'unread' in done ? done.unread : undefined);
      markOpen(session, reported);
      // The hand-back (design.md): open findings new since the last stop go to the agent once, as
      // the reason of a block; a policy block joins it. The stop it holds returns at once (above).
      // "Once" needs a record: with no session id there is nothing to remember a hand-back by, so
      // every stop would hold again. Then nothing is handed back (the policy block stays).
      const back = payload.sessionId ? renderShown(moment, handBackItems(session, all)) : { text: null, shown: [] as HookItem[] };
      const policy = 'block' in done ? done.block : undefined;
      if (back.text || policy) {
        const handed = new Set<string>();
        for (const i of back.shown as Array<HookItem & { identity: string }>) {
          session.keys.add(i.key);
          markHandedBack(session, i.identity, { code: i.code ?? i.key, subject: i.subject ?? '', check: i.check, file: i.file });
          handed.add(i.identity);
        }
        // The user's line rides with the block: the held stop prints nothing more. What is handed
        // back is in the block's reason, which the user sees too, so it is not repeated.
        for (const i of back.shown as Array<HookItem & { identity: string }>) {
          markShown(session, i.identity, { code: i.code ?? i.key, subject: i.subject ?? '', check: i.check, file: i.file }, moment, 'user');
        }
        const user = renderShown(moment, all.filter(i => !handed.has(i.identity) && !wasShown(session, i.identity, 'user')));
        for (const i of user.shown as Array<HookItem & { identity: string }>) {
          session.keys.add(i.key);
          markShown(session, i.identity, { code: i.code ?? i.key, subject: i.subject ?? '', check: i.check, file: i.file }, moment, 'user');
        }
        // A finding first shown in this receipt is open too.
        markOpen(session, reported);
        // One pushed record per line, whoever it was shown to.
        recordPushed(session, moment, [...back.shown, ...user.shown.filter(i => !handed.has((i as HookItem & { identity: string }).identity))], files);
        session.lastStop = 'held';
        session.lastStopSet = true;
        await writeSession(root, payload.sessionId, session);
        // The record could not be written (a linked folder, a full disk): handing back now would
        // hand the same set back at every stop. Then the hand-back waits; the user's line is kept.
        const kept = !back.shown.length || wasHandedBack(readSession(root, payload.sessionId), (back.shown[0] as HookItem & { identity: string }).identity);
        const handBack = kept && back.text ? `${back.text}\n${HAND_BACK_NOTE}` : undefined;
        if (!handBack && !policy) return user.text ? { stdout: JSON.stringify({ systemMessage: user.text }), exitCode: 0 } : silent;
        report.shown = handBack ? back.shown.length : 0;
        const reason = [policy, handBack].filter(Boolean).join('\n');
        return { stdout: JSON.stringify({ decision: 'block', reason, ...(user.text ? { systemMessage: user.text } : {}) }), exitCode: 0 };
      }
      session.lastStop = 'free';
      session.lastStopSet = true;
    }
    const fresh = all.filter(i => !wasShown(session, i.identity, audience));
    const { text, shown } = renderShown(moment, fresh);
    if (!text) { await writeSession(root, payload.sessionId, session); return silent; }
    report.shown = shown.filter(i => !i.once).length; // findings only: a briefing line is a fact
    for (const i of shown as Array<HookItem & { identity: string }>) {
      if (i.once) continue; // a briefing line is not a finding: kept once by the briefed list
      session.keys.add(i.key);
      markShown(session, i.identity, { code: i.code ?? i.key, subject: i.subject ?? '', check: i.check, file: i.file }, moment, audience);
    }
    recordPushed(session, moment, shown, files);
    // A finding first shown in this stop receipt is open too.
    if (moment === 'before-stop') markOpen(session, reported);
    await writeSession(root, payload.sessionId, session);
    // At Stop, context for the model makes it continue working; what is not handed back is the
    // user's line (design.md).
    if (moment === 'before-stop') return { stdout: JSON.stringify({ systemMessage: text }), exitCode: 0 };
    return { stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: HOOK_EVENT[moment], additionalContext: text } }), exitCode: 0 };
  } catch (error) {
    report.outcome = 'error';
    report.reason = errorReason(error);
    return silent;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export const hookCommand = new Command('hook')
  .description('Print the receipt for one moment of the agent loop (wired by `openlore install` into harness hooks)')
  .argument('<moment>', `one of: ${HOOK_MOMENTS.join(', ')}`)
  .option('--harness <name>', 'the harness that runs the hook (claude-code, codex); wired by install')
  .option('--scope <scope>', 'the install scope that wired it; `user` stands down where the repository wires the moment itself')
  .addHelpText('after', `
Reads the harness hook payload on stdin and prints at most one receipt as the event's
additionalContext. Prints nothing when there is nothing new; always exits 0. Turn a moment off with
"hooks": { "<moment>": false } in .openlore/config.json.
`)
  .action(async (moment: string, options: { harness?: string; scope?: string }) => {
    if (!(HOOK_MOMENTS as readonly string[]).includes(moment)) process.exit(0);
    let raw = '';
    // The after-read fast entry read stdin already when it handed this run over.
    const preRead = takePreReadStdin();
    if (preRead !== undefined) raw = preRead;
    else try { raw = await readStdin(process.stdin, 1500, STDIN_MAX_BYTES); } catch { /* no payload */ }
    // Anything a dependency prints while the receipt is computed is dropped: stdout must carry
    // exactly one JSON object (or nothing) for the harness to parse.
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = (() => true) as typeof process.stdout.write;
    let r: HookRunResult;
    let report: HookRunReport | undefined;
    const startedAt = Date.now() - process.uptime() * 1000;
    try { r = await runHook(moment as HookMoment, raw, { userScope: options.scope === 'user', harness: options.harness, startedAt, onRun: rep => { report = rep; } }); } finally { process.stdout.write = write; }
    // The hook's one stdout write is also its screening choke point: every moment's
    // additionalContext is repository-derived text headed straight into model context, and only
    // 'subagent-start' sanitized its own. The class only removes characters inside the JSON's
    // string literals, so the harness still parses one object.
    if (r.stdout) write(sanitizeForTerminal(r.stdout, { keepNewlines: true }) + '\n');
    // Codex expects JSON from a Stop hook that exits 0; an empty object says nothing.
    else if (options.harness === 'gemini' || (options.harness === 'codex' && moment === 'before-stop')) write('{}\n');
    // Whole-process time, as the p95 targets are; after the output, so it never delays the agent.
    if (report?.root) await recordHookRun(report.root, { moment, ms: process.uptime() * 1000, outcome: report.outcome, shown: report.shown, harness: hookHarness(options.harness), ...(report.reason ? { reason: report.reason } : {}) });
    process.exit(0);
  });
