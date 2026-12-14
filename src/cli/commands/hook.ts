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
import { createHash } from 'node:crypto';
import { sanitizeForTerminal, screenJsonText } from '../../utils/misc.js';
import { redactSecretString } from '../../core/services/secret-redaction.js';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { readStdin, takePreReadStdin } from '../../utils/stdin.js';
import { repoPath } from '../hook-target.js';
import { withLoggerOptions } from '../../utils/logger.js';
import { ARTIFACT_SLIM_DIGEST, OPENLORE_DIR } from '../../constants.js';
import { openloreProjectRoot } from '../../utils/project-root.js';
import { errorReason, recordHookRun, type HookOutcome } from '../../core/services/hook-health.js';
import { recordStopNotices, type StopNotice } from '../../core/services/stop-notices.js';
import { COVERED_CHECKS } from '../../core/services/mcp-handlers/check-coverage.js';
import { HOOK_MOMENTS, armWait, claimFirstTouch, findingIdentity, markBriefed, markFixed, markHandedBack, markOpen, markPushed, hasOpenFindings, markSettledAtStop, markShown, markUsed, momentDisabled, oldestUnusedSymbolLine, readSession, rearmWaits, releaseAwaitedEdits, testsStated, wasBriefed, wasHandedBack, wasShown, writeSession, type FindingProof, type HookMoment, type PushedKind, type PushedRefs, type SessionRecord } from '../../core/services/hook-session.js';

export { HOOK_MOMENTS, repoPath, type HookMoment };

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

/**
 * One fact for the receipt. `code`, `subject`, and `proof` give its identity for the per-session
 * dedupe (`findingIdentity`; without a code, the `key` is the identity); `key` is still recorded
 * for an older CLI reading the same session record.
 */
/**
 * What the agent does with a finding (change: reframe-governance-as-agent-evidence, design 4):
 * `fix` — the repair is in its own diff; `decide` — a trade-off it may take (and record);
 * `raise` — only a human can accept it.
 */
export type HookAction = 'fix' | 'decide' | 'raise';
// A disclosure (severity `info`: what was not observed) states a limit, not a problem, so it
// carries no action.
export interface HookItem {
  key: string; severity: string; text: string; next?: string; action?: HookAction; code?: string; subject?: string; proof?: FindingProof; id?: string; check?: string; file?: string;
  /** The fact behind the finding (verify_change's `nextAction`), printed as `fact:` beside its action. */
  fact?: string;
  /** The line's kind and what it names, for the evidence-yield record (change: add-pushed-evidence-yield). */
  pushed?: PushedRefs & { kind: PushedKind };
  /** A first-touch briefing line: stated once per file, never again, so it is not a shown finding. */
  once?: true;
  /**
   * The stop may hand it back to the agent: an exact, registered finding (or a still-set env key)
   * whose identity holds while the agent works. Everything else is the user's line.
   */
  handBack?: true;
}

/** A finding item states its evidence: a file, a cited line, or a receipt discriminator. */
export function hasProof(item: HookItem): boolean {
  return !!(item.proof && (item.proof.path || item.proof.lineText !== undefined || item.proof.discriminator));
}

/** The proof as printed: the file, and the cited line when the text does not already quote it. */
function proofLabel(item: HookItem): string | undefined {
  const p = item.proof;
  if (!p?.path) return undefined;
  const line = p.lineText?.trim();
  return line && !item.text.includes(line) ? `proof: ${p.path}: ${redactSecretString(line.length > 80 ? `${line.slice(0, 79)}…` : line)}` : `proof: ${p.path}`;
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
  edit?: { content?: string; edits?: Array<{ oldString: string; newString: string; replaceAll: boolean }> };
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

/** The files a Codex `apply_patch` patch adds, updates, deletes, or moves to, in order, once each. */
export function patchFiles(patch: string): string[] {
  const out = new Set<string>();
  for (const line of patch.split(/\r?\n/)) {
    const m = /^\s*\*\*\* (?:Add File|Update File|Delete File|Move to): (.+?)\s*$/.exec(line);
    if (m && m[1]) out.add(m[1]);
  }
  return [...out];
}

/** The pending change an edit tool call carries (Claude Code's Write, Edit, and MultiEdit inputs). */
function pendingEdit(input: Record<string, unknown>): Pick<HookPayload, 'edit'> {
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

/**
 * The text a pending edit would produce from `current` (null: the file does not exist), or undefined
 * when it cannot be told exactly — an old string that is absent or (without replace-all) not unique,
 * as the edit tool itself would refuse it.
 */
export function applyPendingEdit(current: string | null, edit: NonNullable<HookPayload['edit']>): string | undefined {
  if (edit.content !== undefined) return edit.content;
  if (!edit.edits) return undefined;
  // An Edit with an empty old string creates the file (or fills an empty one).
  if (edit.edits.length === 1 && !edit.edits[0].oldString && (current === null || current === '')) return edit.edits[0].newString;
  if (current === null) return undefined;
  const apply = (start: string): string | undefined => {
    let text = start;
    for (const e of edit.edits!) {
      if (!e.oldString) return undefined;
      // Occurrences as the tool counts them (non-overlapping).
      const parts = text.split(e.oldString);
      if (parts.length < 2 || (!e.replaceAll && parts.length > 2)) return undefined;
      text = parts.join(e.newString);
    }
    return text;
  };
  // The edit tool matches a CRLF file's text with LF line ends.
  return apply(current) ?? (current.includes('\r\n') ? apply(current.replace(/\r\n/g, '\n')) : undefined);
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

/** The text of line `line` of a repository path (`prefix` + root-relative), or undefined. */
async function citedLine(root: string, prefix: string, repoFile: string, line: number): Promise<string | undefined> {
  // A repository path below the root, or (as checks below a monorepo root give it) a root path.
  const rootFile = prefix && repoFile.startsWith(prefix) ? repoFile.slice(prefix.length) : repoFile;
  try {
    const { readFileConfined } = await import('../../utils/path-confinement.js');
    const text = await readFileConfined(root, rootFile, MAX_PENDING_BYTES);
    const cited = text.split(/\r?\n/)[line - 1];
    // A line that holds a credential is never a proof: it would print the value. The finding keeps
    // its source's discriminator instead.
    if (cited !== undefined) {
      const { detectSelfIdentifyingSecrets, redactSecretString } = await import('../../core/services/secret-redaction.js');
      if (detectSelfIdentifyingSecrets(cited).length || redactSecretString(cited) !== cited) return undefined;
    }
    return cited;
  } catch {
    return undefined;
  }
}

/** Where `root` sits in its git repository (`packages/app/`), so git-based checks get repo paths. */
async function repoPrefix(root: string): Promise<string> {
  const { getRepoPrefix } = await import('../../core/drift/git-diff.js');
  return (await getRepoPrefix(root)) ?? '';
}

/** `before-edit`: the target is generated, vendored, or a lockfile. Reads headers; writes nothing. */
async function beforeEdit(root: string, files: string[], edit?: HookPayload['edit']): Promise<HookItem[]> {
  const { classifyGeneratedFiles } = await import('../../core/services/generated-file-guard.js');
  const { facts } = await classifyGeneratedFiles(root, files);
  const items: HookItem[] = [...facts.values()].map(f => ({
    key: `generated:${f.file}`,
    code: 'generated-file', subject: f.file, proof: { path: f.file, discriminator: f.kind }, check: 'generated', file: f.file,
    severity: 'warning', action: 'fix' as const,
    // Followed by editing the source it names (editing the generated file again is not following
    // it): only a source the text prints that is a file at that path. A lockfile line names none.
    ...((src => (src.length ? { pushed: { kind: 'generated-file' as const, files: src } } : {}))(namedSources(root, f))),
    text: generatedText(f),
    ...(f.kind !== 'lockfile' ? { next: f.regenerateWith !== 'unknown' ? `regenerate with \`${f.regenerateWith}\`` : 'edit the source and regenerate' } : {}),
  }));
  if (edit && files.length === 1) {
    // Bounded on its own: the generated-file facts above never wait on it.
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<HookItem[]>(r => { timer = setTimeout(() => r([]), PENDING_CHECK_MS); timer.unref?.(); });
    items.push(...(await Promise.race([pendingReferences(root, files[0], edit).catch(() => []), limit])));
    if (timer) clearTimeout(timer);
  }
  return items;
}

/** Time for the pending-edit reference check, inside the before-edit moment's 3 s limit. */
const PENDING_CHECK_MS = 2_000;
/** Pending-edit facts per call: the budget keeps room for the generated-file facts. */
const MAX_PENDING_FACTS = 3;
/** The size the after-write check reads (`phantom-references` MAX_FILE_BYTES): the same files are graded. */
const MAX_PENDING_BYTES = 2 * 1024 * 1024;

/**
 * The references a pending edit would add that do not resolve, graded on the pending text in memory
 * before the tool writes it. Same finding keys as after-tools, so a fact is stated once.
 */
async function pendingReferences(root: string, file: string, edit: NonNullable<HookPayload['edit']>): Promise<HookItem[]> {
  const { readFileConfined } = await import('../../utils/path-confinement.js');
  let current: string | null;
  try { current = await readFileConfined(root, file, MAX_PENDING_BYTES); } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') return [];
    current = null;
  }
  const next = applyPendingEdit(current, edit);
  if (next === undefined || next === current || Buffer.byteLength(next) > MAX_PENDING_BYTES) return [];
  const prefix = await repoPrefix(root);
  const { classifyFile } = await import('../../core/drift/git-diff.js');
  const path = prefix + file;
  const changed = [{ path, status: current === null ? 'added' as const : 'modified' as const, additions: 0, deletions: 0, ...classifyFile(path) }];
  const { checkPhantomReferences } = await import('../../core/services/phantom-references.js');
  const r = await checkPhantomReferences(root, 'HEAD', changed, undefined, { head: new Map([[file, next]]), base: new Map([[file, current]]) }).catch(() => undefined);
  // Own keys: a denied or failed edit must not silence the after-write fact of a later, real one.
  // Identity: the cited line's text in the pending content (the line number is left out). A
  // pending fact keeps its own code: a denied edit must not silence the after-write fact.
  const lines = next.split(/\r?\n/);
  const ident = (f: { code: string; subject: string; location?: { path: string; line?: number } }) => ({
    code: `pending:${f.code}`, subject: f.subject,
    proof: { path: f.location?.path ?? path, ...(f.location?.line ? { lineText: lines[f.location.line - 1] ?? '' } : {}) },
  });
  const pushed = { kind: 'pending-reference' as const, files: [file] };
  return (r?.findings ?? []).slice(0, MAX_PENDING_FACTS).map(f => f.code === 'unresolved-internal-import'
    // The module may be the agent's next write: a pending state, not yet an error.
    ? { key: `pending:${f.code}:${f.location?.path ?? ''}:${f.subject}`, ...ident(f), pushed, action: 'fix' as const, severity: 'warning', text: `Before the write: ${f.message.replace(/, which is not a module in this repository/, ', which does not exist yet')}`, next: 'create that module, or fix the path' }
    : { key: `pending:${f.code}:${f.location?.path ?? ''}:${f.subject}`, ...ident(f), pushed, action: 'fix' as const, severity: f.severity, text: `Before the write: ${f.message}`, ...(f.remediation ? { next: f.remediation } : {}) });
}

/** The sources a generated-file line prints that are files at that root-relative path. */
function namedSources(root: string, f: { kind: string; generatedFrom: string[] | 'unknown'; sourceNotFound?: string[] }): string[] {
  if (f.kind === 'lockfile' || f.generatedFrom === 'unknown') return [];
  return f.generatedFrom.filter(s => !f.sourceNotFound?.includes(s) && !isAbsolute(s) && (() => {
    try { return statSync(join(root, s)).isFile(); } catch { return false; }
  })());
}

function generatedText(f: { file: string; kind: string; generatedFrom: string[] | 'unknown'; matched: string }): string {
  if (f.kind === 'lockfile') return `${f.file} is a lockfile; its manifest and the package manager produce it.`;
  const from = f.generatedFrom !== 'unknown' && f.generatedFrom.length ? `, from ${f.generatedFrom.join(', ')}` : ' (source not named)';
  return `${f.file} is ${f.kind === 'vendored' ? 'vendored' : 'generated'} (${f.matched})${from}; a hand edit is lost when it is regenerated.`;
}

/**
 * `after-tools`: record the agent's edit for the session ledger, then the facts new since the last
 * delivery — the live ledger's background changes and edit loops, and for the edited file its
 * generated-file, phantom-reference and check-weakening findings.
 */
async function afterTools(root: string, files: string[], baseline: string | undefined, ran: Set<string> = new Set()): Promise<HookItem[]> {
  const items: HookItem[] = [];
  const { recordAgentEdit, readLiveLedger } = await import('../../core/services/session-ledger.js');
  for (const f of files) recordAgentEdit(root, f);

  const live = readLiveLedger(root);
  if ('ledger' in live) {
    for (const c of live.ledger.backgroundChanges) {
      items.push({ key: `bg:${c.id}@${c.changedAt}`, code: 'background-change', subject: c.id, proof: { path: c.file, discriminator: String(c.changedAt) }, pushed: { kind: 'background-change', files: [c.file], symbols: [{ name: c.name, file: c.file }] }, action: 'decide', severity: 'warning', text: `${c.name} (${c.file}) changed since this session read it (another process's edit).` });
    }
    for (const o of live.ledger.editOscillation) {
      items.push({ key: `loop:${o.id}#${o.returns}`, code: 'edit-loop', subject: o.id, proof: { path: o.file, discriminator: String(o.returns) }, pushed: { kind: 'edit-loop', files: [o.file], symbols: [{ name: o.name, file: o.file }] }, action: 'decide', severity: 'warning', text: `${o.name} (${o.file}) returned to an earlier version ${o.returns} times this session.` });
    }
  }
  // A peer changed a symbol this worktree's agent declared it reads or was served (changes:
  // add-peer-change-notices, add-peer-notices-served-set-and-fleet-records).
  try {
    const { peerChangeNotices } = await import('../../core/services/peer-notices.js');
    const { emittedText: t } = await import('../../core/services/generated-file-guard.js');
    for (const n of await peerChangeNotices(root)) {
      items.push({
        key: `peer:${n.peer.actorId}:${n.repoPath}#${n.symbol}`,
        code: 'peer-change', subject: `${n.peer.actorId}:${n.repoPath}#${n.symbol}`,
        proof: { path: n.file, discriminator: n.at }, pushed: { kind: 'peer-change', files: [n.file], symbols: [{ name: n.symbol, file: n.file }] }, action: 'decide', severity: 'warning',
        // Board fields are peer-written: screened before they reach the agent.
        text: sanitizeForTerminal(`Peer ${t(n.peer.actorId)} (${t(n.peer.branch || 'detached')} in ${t(n.peer.worktree)}) changed ${t(n.symbol)} (${t(n.file)}), which ${n.via === 'served' ? 'was served in this worktree' : 'an agent in this worktree declared reading'} at ${t(n.at).slice(11, 16)} UTC.`),
        next: `re-read ${t(n.symbol)} before relying on it`,
      });
    }
  } catch { /* the board is optional */ }
  if (!files.length) return items;

  items.push(...(await beforeEdit(root, files)));
  ran.add('generated');

  if (!baseline) return items; // no commit to compare with (an unborn branch)
  // Compared with the commit this harness session started from: a finding in an earlier commit is
  // not this session's, and is not raised again in every session.
  const prefix = await repoPrefix(root);
  const repoFiles = files.map(f => prefix + f);
  const { classifyFile } = await import('../../core/drift/git-diff.js');
  const changed = repoFiles.map(path => ({ path, status: 'modified' as const, additions: 0, deletions: 0, ...classifyFile(path) }));
  const { checkPhantomReferences } = await import('../../core/services/phantom-references.js');
  const phantom = await checkPhantomReferences(root, baseline, changed).catch(() => undefined);
  // A run that skipped part of the files (a cap, path aliases) proves nothing about them.
  if (phantom && !phantom.incomplete?.length) ran.add('phantom');
  const rel = (p?: string) => (p && p.startsWith(prefix) ? p.slice(prefix.length) : p);
  for (const f of phantom?.findings ?? []) {
    // Identity: the cited line's text, not its number (the source's discriminator carries the number).
    const lineText = f.location?.line ? await citedLine(root, prefix, f.location.path, f.location.line) : undefined;
    items.push({
      key: `${f.code}:${f.location?.path ?? ''}:${f.subject}`, code: f.code, subject: f.subject, check: 'phantom', file: rel(f.location?.path),
      proof: lineText !== undefined ? { path: f.location!.path, lineText } : { path: f.location?.path, discriminator: f.discriminator },
      ...(rel(f.location?.path) ? { pushed: { kind: 'phantom-reference' as const, files: [rel(f.location?.path)!] } } : {}),
      action: 'fix', severity: f.severity, text: f.message, ...(f.remediation ? { next: f.remediation } : {}),
    });
  }

  const { checkWeakening } = await import('../../core/services/check-weakening.js');
  // The repository top, derived from this root and its prefix (git's own spelling of the path can
  // differ on Windows: forward slashes, a long name for an 8.3 one).
  const top = resolve(root, ...prefix.split('/').filter(Boolean).map(() => '..'));
  const weak = top ? await checkWeakening({ root: top, baseRef: baseline, files: repoFiles }).catch(() => undefined) : undefined;
  if (weak && !weak.incomplete?.length) ran.add('weakening');
  // Check-weakening discriminators are text-based (the added ignore line, the step), not line numbers.
  for (const f of weak?.findings ?? []) {
    const file = rel(f.location?.path);
    items.push({ key: `${f.code}:${f.subject}:${f.discriminator ?? ''}`, code: f.code, subject: f.subject, proof: { path: f.location?.path, discriminator: f.discriminator }, check: 'weakening', file, ...(file ? { pushed: { kind: 'check-weakening' as const, files: [file] } } : {}), action: 'decide', severity: f.severity, text: f.message });
  }
  return items;
}

/**
 * The symbols this session edited after its last observed test run, and the tests that reach them
 * (change: add-session-ledger-runs-contracts-tokens). OpenLore runs no test.
 */
async function testRunItem(root: string, sessionId: string | undefined): Promise<HookItem | undefined> {
  if (!sessionId) return undefined;
  const { editsAfterLastRun } = await import('../../core/services/test-run-ledger.js');
  const r = await editsAfterLastRun(root, sessionId);
  if (!r) return undefined;
  const when = (t: number) => new Date(t).toISOString().slice(11, 16);
  const shellNote = 'Edits made through shell commands are not tracked.';
  if (r.kind === 'not-observed') {
    return { key: 'test-runs:not-observed', code: 'test-runs', subject: 'not-observed', proof: { discriminator: 'no-shell-command-observed' }, severity: 'info', text: 'Test runs are not observed in this session (no shell command reached the after-tools hook), so edits after the last run are not stated.' };
  }
  if (r.kind === 'no-run') {
    const files = r.files!.slice(0, 5).join(', ');
    return {
      key: `test-runs:none:${r.files!.length}`, code: 'test-runs', subject: 'no-run', proof: { discriminator: String(r.files!.length) }, action: 'fix', severity: 'warning',
      text: `No completed test run was observed this session after editing ${files}${r.files!.length > 5 ? ` and ${r.files!.length - 5} more` : ''}${r.interruptedSince ? ` (${r.interruptedSince} run(s) were interrupted)` : ''}.`,
      next: 'run the tests that reach these files',
    };
  }
  const run = r.lastRun!;
  const runText = `\`${run.command.slice(0, 80)}\` at ${when(run.at)} UTC${run.exit !== undefined ? `, exit ${run.exit}` : ''}`;
  if (r.kind === 'clean') {
    return run.exit !== undefined && run.exit !== 0
      ? { key: `test-runs:failed:${run.at}`, code: 'test-runs', subject: 'failed', proof: { discriminator: String(run.at) }, action: 'fix', severity: 'warning', text: `The last test run (${runText}) failed, and nothing was edited after it.`, next: 'fix the failure and rerun' }
      : undefined;
  }
  const symbols = r.symbols ?? [];
  const parts: string[] = [];
  if (symbols.length) parts.push(`${symbols.slice(0, 8).map(s => `${s.name} (${s.file})${s.removed ? ' [removed]' : ''}`).join(', ')}${symbols.length > 8 ? ` and ${symbols.length - 8} more` : ''}`);
  if (r.undetermined?.length) parts.push(`${r.undetermined.slice(0, 5).join(', ')} (which symbols is not determined)`);
  // Only names the index knows exactly: a fuzzy name would seed tests for other symbols.
  let testText: string;
  let testFiles: string[] = [];
  try {
    const { readCachedContext } = await import('../../core/services/mcp-handlers/utils.js');
    const ctx = await readCachedContext(root);
    const known = new Set((ctx?.callGraph?.nodes ?? []).map(n => n.name));
    const names = [...new Set(symbols.filter(s => !s.removed).map(s => s.name))].filter(n => known.has(n));
    const unknown = symbols.filter(s => !s.removed && !known.has(s.name)).length;
    if (!ctx?.callGraph) testText = ' Tests that reach them are not computed (no index: run `openlore analyze`).';
    else if (!names.length) testText = unknown ? ' Tests that reach them are not computed (the symbols are not in the index yet).' : '';
    else {
      const { handleSelectTests } = await import('../../core/services/mcp-handlers/test-impact.js');
      const sel = await handleSelectTests({ directory: root, changedSymbols: names.slice(0, 50) }) as { selectedTests?: Array<{ test: string; file: string }>; error?: string };
      if (sel.error || !sel.selectedTests) testText = ` Tests that reach them are not computed (${sel.error ?? 'no result'}).`;
      else {
        const tests = [...new Set(sel.selectedTests.map(t => `${t.file} › ${t.test}`))];
        // The test files the printed line names: a later command that runs one follows it.
        testFiles = [...new Set(sel.selectedTests.filter(t => tests.slice(0, 6).includes(`${t.file} › ${t.test}`)).map(t => t.file))];
        testText = tests.length
          ? ` Tests that reach them: ${tests.slice(0, 6).join(', ')}${tests.length > 6 ? ` and ${tests.length - 6} more` : ''}.`
          : ' No indexed test reaches them.';
        if (unknown) testText += ` ${unknown} symbol(s) are not in the index yet.`;
      }
    }
  } catch (e) {
    testText = ` Tests that reach them are not computed (${e instanceof Error ? e.message.split('\n')[0] : String(e)}).`;
  }
  const keyBase = [...symbols.map(s => `${s.file}#${s.name}`), ...(r.undetermined ?? [])].join('\0');
  return {
    key: `test-runs:after:${run.at}:${createHash('sha256').update(keyBase).digest('hex').slice(0, 12)}`,
    code: 'test-runs', subject: 'edited-after-run', proof: { discriminator: `${run.at}:${createHash('sha256').update(keyBase).digest('hex')}` }, action: 'fix',
    ...(testFiles.length ? { pushed: { kind: 'test-runs' as const, tests: testFiles } } : {}),
    severity: 'warning',
    text: sanitizeForTerminal(`Edited after the last test run (${runText}): ${parts.join('; ')}.${testText}${r.interruptedSince ? ` ${r.interruptedSince} later run(s) were interrupted.` : ''} ${shellNote}`),
    next: 'rerun the tests that reach these edits',
  };
}

/** Each certificate's own limit inside before-stop, and its item cap (change:
 *  reframe-governance-as-agent-evidence, design section 3). */
export const CERTIFICATE_MS = 10_000;
const CERTIFICATE_ITEMS = 3;

/**
 * Run one certificate source. Its items (at most {@link CERTIFICATE_ITEMS}), or none when it throws,
 * rejects, or passes its limit: a certificate that did not finish says nothing, never "passed".
 */
export async function certificateSlice(run: () => Promise<HookItem[]>, ms = CERTIFICATE_MS): Promise<HookItem[]> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<HookItem[]>(r => { timer = setTimeout(() => r([]), ms); timer.unref?.(); });
  try {
    const work = Promise.resolve().then(run).catch(() => [] as HookItem[]);
    return (await Promise.race([work, limit])).slice(0, CERTIFICATE_ITEMS);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * The before-stop certificates (design section 3) beside verify_change: the change-impact
 * certificate, started only when surfaces are declared, limited by {@link certificateSlice}. Base
 * ref = the session baseline. The public-surface and service-contract verdicts are part of the
 * verify_change receipt (change: add-verification-feedback-loop).
 */
async function certificateItems(root: string, baseRef: string): Promise<HookItem[][]> {
  const slices: Array<Promise<HookItem[]>> = [];
  const { readOpenLoreConfig } = await import('../../core/services/config-manager.js');
  const config = await readOpenLoreConfig(root).catch(() => null);
  if (config?.impactCertificate?.surfaces?.length) {
    slices.push(certificateSlice(async () => {
      const { handleChangeImpactCertificate } = await import('../../core/services/mcp-handlers/impact-certificate.js');
      const r = await handleChangeImpactCertificate({ directory: root, baseRef, persist: false }) as {
        findings?: Array<{ code: string; severity: string; subject: string; message: string; remediation: string }>;
        newlyOpenedPaths?: Array<{ surface: string; openingEdge: { from: string; to: string } }>;
      };
      return (r.findings ?? []).filter(f => f.code === 'surface-critical' || f.code === 'surface-newly-reached').map(f => {
        const edge = r.newlyOpenedPaths?.find(p => p.surface === f.subject)?.openingEdge;
        return {
          key: `impact:${f.subject}`, code: f.code, subject: f.subject, check: 'impact_certificate', action: 'raise' as const,
          severity: f.severity === 'error' ? 'error' : 'warning',
          proof: { discriminator: edge ? `${edge.from}->${edge.to}` : f.message },
          text: sanitizeForTerminal(f.message), next: f.remediation,
        };
      });
    }));
  }
  return Promise.all(slices);
}

/** What the agent does with each verify_change check's items; any other check's is a fix. */
const VERIFY_CHANGE_ACTION: Record<string, HookAction> = {
  blast_radius: 'decide', check_weakening: 'decide', public_surface: 'decide', check_spec_drift: 'decide',
  // ADR-0038 item 5: only a human can accept these.
  secret_added: 'raise',
};
/** Finding codes only a human can accept (the ADR-0038 raise list): a broken service contract. */
const RAISE_CODES = new Set(['contract-breaking', 'secret-added']);

/**
 * The verify_change checks whose items the after-edit hook also states, under the check name it
 * records (so one problem keeps one identity and one outcome; change: hook-reliability, task 7.2).
 */
const SAME_FINDING: Record<string, string> = { phantom_references: 'phantom', check_weakening: 'weakening', test_evidence: 'test-evidence', generated_file_guard: 'generated' };
/** The checks whose finding line is a line the diff added (so the working tree holds it). */
const CITES_ADDED_LINE = new Set(['phantom_references']);

/**
 * The checks whose finding can only be caused by the content of the file it cites: a secret in
 * that file, a check relaxed in that file, a generated file edited by hand, a declaration removed
 * or re-signed in that file. Only these may be withheld when their file is somebody else's
 * pre-existing change.
 *
 * Every other check reports a finding a change ELSEWHERE can cause — a phantom reference to a
 * module this session deleted, a layer rule broken by a new import, a contract the session's
 * schema edit stopped covering — so its finding is kept whoever last wrote the file it names
 * (round 2 review). A check absent from this set is never withheld.
 */
const CAUSED_BY_ITS_FILE = new Set(['secret_added', 'generated_file_guard', 'check_weakening', 'weakening', 'generated', 'structural_diff', 'public_surface']);
const PUSHED_KIND: Record<string, PushedKind> = {
  phantom_references: 'phantom-reference', check_weakening: 'check-weakening', test_evidence: 'test-evidence',
  public_surface: 'public-surface', service_contract: 'service-contract',
};

/**
 * What the agent does with a changed export, from the evidence verify_change carries: the uses
 * checked against the new declaration, and whether the symbol is published (change:
 * make-stop-quiet-and-fast, task 2.1). ONE action, the first that applies:
 *
 * - `fix` — a known use is incompatible with the new declaration. The repair is in this diff.
 * - `raise` — every known use fits, but the symbol is published or is a declared contract, so
 *   consumers outside this repository may break and only a human can accept that (ADR-0038 item 5).
 * - `decide` — a use could not be checked (spread arguments, a changed parameter or return type, a
 *   binding with no call to attribute). The agent weighs it, and may record the decision.
 * - no action — every known use fits, nothing is unchecked, and the symbol is private: the line
 *   stays the user's and the stop never holds for it.
 *
 * Without the use check (it did not run) the item keeps the action its check gave it: silence must
 * never be read as "every use fits".
 */
function exportAction(i: {
  consumers?: string[];
  useCompatibility?: { incompatible: unknown[]; unchecked: unknown[]; fits: number };
  published?: { published: boolean };
}, oldNameAbsent = false): { action?: HookAction; handBack?: true } {
  const v = i.useCompatibility;
  // The check did not run: the item keeps the action its check gave it.
  if (!v) return {};
  if (v.incompatible.length) return { action: 'fix', handBack: true };
  if (i.published?.published !== false) return { action: 'raise', handBack: true };
  if (v.unchecked.length) return { action: 'decide', handBack: true };
  // All three empty means NO use was checked, not that every use fits: the consumer census is a
  // lower bound (no index, a const or type with no resolved call, an unresolved import), and its
  // emptiness proves nothing. Only a use actually checked and found to fit may clear the action.
  //
  // `fits` alone is not proof that the census ENUMERATED every use, which is why the ways it can
  // be short are each turned into an unchecked use above and caught by the branch before this one:
  // a capped census, a sibling-repository consumer, and a call the index knows only by name whose
  // argument count the new declaration refuses (round 2 review).
  //
  // The one exception is a second source that does not use the graph: a complete text search of
  // the working tree that finds the old name nowhere ({@link absentOldNames}). Then nothing in this
  // repository can still bind it, and the package is private, so nobody outside can either.
  if (!v.fits && !oldNameAbsent) return {};
  // Nothing to repair and nobody outside to warn. The finding is still stated, to the user: the
  // action and the hand-back the check gave it are CLEARED, so the stop never holds for it.
  return { action: undefined, handBack: undefined };
}

type ExportItem = {
  finding?: { code: string; subject: string; location?: { path: string } };
  useCompatibility?: { incompatible: unknown[]; unchecked: unknown[]; fits: number };
  published?: { published: boolean };
};

/** The old name of a private export renamed or removed with no use in its census, else undefined. */
function clearableName(i: ExportItem): string | undefined {
  const f = i.finding;
  const v = i.useCompatibility;
  if (!f || !['export-renamed', 'export-removed'].includes(f.code) || !f.location?.path) return undefined;
  if (!v || v.fits || v.incompatible.length || v.unchecked.length || i.published?.published !== false) return undefined;
  return f.subject.slice(f.subject.lastIndexOf('::') + 2) || undefined;
}

/**
 * The old names, of private exports renamed or removed with no use in their census, that are named
 * nowhere in the working tree: ONE complete word-bounded search for all of them (strings, re-exports,
 * dynamic access and plain imports count; comments do not), bounded by the stop's deadline. A
 * search that could not finish clears nothing, and nor does a root below the git top level, whose
 * search would not cover the rest of the repository (review round 1).
 */
async function absentOldNames(root: string, prefix: string, items: readonly ExportItem[], deadline?: number): Promise<Set<string>> {
  const targets = new Map<string, string>();
  for (const i of items) { const name = clearableName(i); if (name) targets.set(name, i.finding!.location!.path); }
  if (!targets.size || prefix) return new Set();
  const timeLimitMs = deadline ? deadline - Date.now() - STOP_MARGIN_MS : undefined;
  if (timeLimitMs !== undefined && timeLimitMs <= 0) return new Set();
  const { findUnexplainedUses } = await import('../../core/services/unexplained-uses.js');
  // The old declarations are gone from the working tree, so no span is skipped.
  const scan = await findUnexplainedUses(root, [...targets].map(([name, filePath]) => ({ id: name, name, filePath, startIndex: 0, endIndex: 0, explainedSites: [] })),
    { countImports: true, ...(timeLimitMs !== undefined ? { timeLimitMs: Math.min(timeLimitMs, 2_000) } : {}) }).catch(() => undefined);
  if (!scan?.complete) return new Set();
  return new Set([...targets.keys()].filter(n => !scan.uses.has(n)));
}

/** A stop's items, the policy block when there is one, and the checks that ran to completion. */
interface StopResult {
  items: HookItem[]; block?: string; settled?: Set<string>; off?: Set<string>; unread?: Set<string>;
  /**
   * Notices that state a limit of the run rather than a finding about the change: they leave the
   * user line and go to `openlore status` (change: make-stop-quiet-and-fast, task 1.5).
   */
  notices?: StopNotice[];
}

/** Time kept back from the before-stop limit for the record, the render, and the write. */
const STOP_MARGIN_MS = 4_000;

async function beforeStop(root: string, baseline: string | undefined, sessionId?: string, deadline?: number, preexisting?: ReadonlySet<string>, itemPrefix?: string): Promise<StopResult> {
  const runItem = await testRunItem(root, sessionId).catch(() => undefined);
  const { handleVerifyChange } = await import('../../core/services/mcp-handlers/verify-change.js');
  // The certificates start with verify_change and run beside it; a failure there costs only them.
  const certificates = certificateItems(root, baseline ?? 'HEAD').catch(() => [] as HookItem[][]);
  // Every check folded in after blast_radius answers before the hook's own limit, or is incomplete:
  // past the limit the hook prints nothing, and the whole hand-back would be lost.
  const r = await handleVerifyChange({ directory: root, ...(baseline ? { baseRef: baseline } : {}), ...(deadline ? { deadline: deadline - STOP_MARGIN_MS } : {}) }) as {
    error?: string;
    items?: Array<{ subject: string; check: string; severity: string; nextAction: string; finding?: { code: string; subject: string; discriminator?: string; location?: { path: string; line?: number } }; consumers?: string[]; env?: { name: string; files: string[] };
      /** The hand-back rule's evidence (change: make-stop-quiet-and-fast): see {@link exportAction}. */
      useCompatibility?: { incompatible: unknown[]; unchecked: unknown[]; fits: number }; published?: { published: boolean } }>;
    findings?: Array<{ code: string; subject: string; message: string; enforcementClass?: string; remediation?: string; discriminator?: string; location?: { path: string; line?: number } }>;
    gated?: boolean;
    checksIncomplete?: string[];
    checksNotApplicable?: string[];
    codesOff?: string[];
    notAssessedFiles?: string[];
    truncated?: { omitted: number };
  };
  const certified = (await certificates).flat();
  if (r.error) return { items: [...certified, ...(runItem ? [runItem] : [])] };
  // Given by the caller when it already resolved one, so the items and the pre-existing set are
  // always named in the same form: two independent reads could disagree and drop every item.
  const prefix = itemPrefix ?? await repoPrefix(root).catch(() => '');
  const rel = (p?: string) => (p && prefix && p.startsWith(prefix) ? p.slice(prefix.length) : p);
  const items: HookItem[] = [];
  const absent = await absentOldNames(root, prefix, (r.items ?? []).filter(i => i.check === 'public_surface'), deadline);
  for (const i of r.items ?? []) {
    // The verify_change receipt is the proof of its own items; a trade-off (who else this reaches)
    // is the agent's to weigh, everything else is repaired in its diff.
    const item: HookItem = {
      key: `${i.check}:${i.subject}`, code: i.check, subject: i.subject, severity: i.severity, text: `${i.subject} [${i.check}]`, fact: i.nextAction,
      proof: { discriminator: `verify_change:${i.check}` }, action: VERIFY_CHANGE_ACTION[i.check] ?? 'fix', check: i.check,
    };
    // An item that states a registered finding takes that finding's identity, the same one the
    // after-edit hook gave it: one problem is one finding, so its outcome is counted once.
    const f = i.finding;
    // A still-set env key is exact (file and line of each site); it is identified by its name alone,
    // so removing one of its sites leaves it the same finding until no site sets it.
    if (i.check === 'env_declarations' && i.env) {
      Object.assign(item, { subject: `env ${i.env.name}`, proof: { discriminator: `env:${i.env.name}` }, handBack: true as const });
    }
    if (f) {
      const check = SAME_FINDING[i.check] ?? i.check;
      // A finding located on a line the diff added (an import, a request body) is identified by the
      // text of that line, not its number, so lines added above it do not make it new; the
      // after-edit hook identifies a phantom reference the same way. Every other finding keeps its
      // source's discriminator, exactly as the after-edit hook does: a removed test or operation
      // cites a BASE line, which the working tree does not hold, and a credential's line is never
      // read back (its discriminator holds a hash of the line).
      const lineText = f.location?.line && CITES_ADDED_LINE.has(i.check) ? await citedLine(root, prefix, f.location.path, f.location.line) : undefined;
      // A request body is identified by what it lacks for which operation (an edit of the call line
      // that leaves it lacking is the same finding), not by the line's text.
      if (i.check === 'contract_payload') {
        Object.assign(item, { code: f.code, subject: f.location?.path ?? f.subject, check: i.check, file: rel(f.location?.path), handBack: true as const,
          proof: { path: f.location?.path, discriminator: `${f.discriminator ?? ''}|${i.subject.replace(/^\S+:\d+ /, '').replace(/:\d+\)/g, ')')}` } });
        items.push(item);
        continue;
      }
      const file = rel(f.location?.path);
      // An unproven export is not a break, so it stays the user's line.
      if (f.code !== 'signature-unprovable') item.handBack = true;
      const kind = PUSHED_KIND[i.check];
      // A file a public-surface line names: the export's own, then its consumers (at most three).
      const named = [...(file ? [file] : []), ...(i.consumers ?? []).slice(0, 3)];
      // A generated file edited by hand is the after-edit hook's `generated-file` finding.
      const sameCode = i.check === 'generated_file_guard' ? 'generated-file' : f.code;
      Object.assign(item, {
        // `file:12` subjects drop the number when the cited line stands for it.
        code: sameCode, subject: lineText !== undefined && f.subject === `${f.location!.path}:${f.location!.line}` ? f.location!.path : f.subject, check, file,
        ...(kind && named.length ? { pushed: { kind, files: named, ...(i.check === 'public_surface' && file ? { symbols: [{ name: f.subject.slice(f.subject.lastIndexOf('::') + 2), file }] } : {}) } } : {}),
        ...(RAISE_CODES.has(f.code) ? { action: 'raise' as const } : {}),
        // An export whose known uses were checked against the new declaration (change:
        // make-stop-quiet-and-fast, task 2.1): one action, the first that applies.
        ...(i.check === 'public_surface' ? exportAction(i, (n => !!n && absent.has(n))(clearableName(i))) : {}),
        // A finding that carries no location or discriminator keeps the receipt as its proof.
        proof: lineText !== undefined ? { path: f.location!.path, lineText }
          : i.check === 'generated_file_guard' ? { path: f.subject, discriminator: f.discriminator }
          : f.location?.path || f.discriminator ? { path: f.location?.path, discriminator: f.discriminator } : item.proof,
      });
    }
    items.push(item);
  }
  items.push(...certified);
  if (runItem) items.push(runItem);
  // Not this session's work (change: make-stop-quiet-and-fast, task 1.1): a file the tree already
  // held dirty when the session started, and whose content has not moved since, is somebody else's
  // change and is not reported as if it were the agent's.
  //
  // ONLY those files. A file the session never touched can still hold a finding the session caused
  // — the importer of a module it deleted, the call site of a schema it changed — so "not in the
  // changed set" is NOT a reason to drop an item. An item with no file of its own is always kept.
  //
  // And only the checks whose finding is caused by the content of the file it cites. A phantom
  // reference, a broken layer rule or an uncovered contract in somebody else's dirty file can be
  // the session's own doing — it deleted the module, moved the layer, changed the schema — so
  // those are kept whatever the file is. Dropping them was a false silence the round 2 review
  // proved: a session that deleted a module said nothing about the importer that was already
  // dirty. The cost of keeping them is a finding attributed to the wrong author, which the agent
  // can see is not its work; the cost of dropping them is a broken build nobody mentions.
  const dropped: HookItem[] = [];
  if (preexisting?.size) {
    for (let k = items.length - 1; k >= 0; k--) {
      const f = items[k].file;
      const check = items[k].check;
      if (f !== undefined && preexisting.has(f) && check !== undefined && CAUSED_BY_ITS_FILE.has(check)) {
        dropped.push(...items.splice(k, 1));
      }
    }
  }
  // A check that ran to completion over a receipt that was not cut proves its absent findings
  // fixed. A check that was not applicable to this diff proved nothing, and a check whose item was
  // dropped above was not allowed to speak: neither may settle anything (round 1 review).
  const notApplicable = new Set(r.checksNotApplicable ?? []);
  // An item that carries a finding holds that finding's check name, which is already mapped
  // through `SAME_FINDING`; `COVERED_CHECKS` holds the raw names. Comparing the two directly let
  // a dropped `phantom`, `weakening`, `test-evidence` or `generated` finding be marked fixed by
  // the very check that was not allowed to speak (round 2 review), so both forms are subtracted.
  const silenced = new Set(dropped.flatMap(d => (d.check ? [d.check, SAME_FINDING[d.check] ?? d.check] : [])));
  const settled = r.truncated?.omitted ? new Set<string>() : new Set(
    COVERED_CHECKS
      .filter(c => !(r.checksIncomplete ?? []).includes(c) && !notApplicable.has(c)
        && !silenced.has(c) && !silenced.has(SAME_FINDING[c] ?? c))
      .map(c => SAME_FINDING[c] ?? c),
  );
  const off = new Set(r.codesOff ?? []);
  const unread = new Set((r.notAssessedFiles ?? []).map(p => rel(p) ?? p));
  // What did not fully run is recorded for `openlore status`, not stated on the user line: a check
  // cut by the time limit or a cap reads as silence otherwise, but the user can act on none of it
  // (change: make-stop-quiet-and-fast, task 1.5). A check with no file of its own in this diff is
  // not named at all: verify_change reports it as not applicable.
  const notices: StopNotice[] = [];
  const incompleteChecks = [...new Set(r.checksIncomplete ?? [])].sort();
  if (incompleteChecks.length) {
    notices.push({
      code: 'notice', subject: `incomplete:${incompleteChecks.join(',')}`,
      text: `Not fully assessed at the last stop (failed, out of time, capped, or a file skipped), so their silence is not a clean result: ${incompleteChecks.join(', ')}.`,
    });
  }
  // A disclosure that states no finding about the change is a notice too: the test-run line that
  // only says runs were not observed. An item that carries a registered finding id is never one of
  // those, even with no action left: a settled export break is still stated (round 1 review).
  for (let k = items.length - 1; k >= 0; k--) {
    const it = items[k];
    if (it.severity !== 'info' || it.action || it.id) continue;
    notices.push({ code: it.code ?? it.key, subject: it.subject ?? it.key, text: it.text });
    items.splice(k, 1);
  }
  const blocking = (r.findings ?? []).filter(f => f.enforcementClass === 'blocking');
  if (!r.gated || !blocking.length) return { items, settled, off, unread, notices };
  const reason = [
    `[openlore before-stop] ${blocking.length} finding(s) are blocking under this repository's enforcement.policy:`,
    ...blocking.map(f => `- ${f.code}: ${f.message}${f.remediation ? ` (next action: ${f.remediation})` : ''}`),
  ].join('\n');
  return { items, block: reason, settled, off, unread, notices };
}

/** How a hand-back is read: what each action means, and that it holds the stop once. */
export const HAND_BACK_NOTE = 'These findings were not handed back before in this session. action fix: the repair is in this diff. action decide: a trade-off; a decision that cites the [f:id] records it (`openlore decisions record`). action raise: only a human can accept it, so it belongs in the final message or the pull-request body. This holds the stop once; it is not enforcement.';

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
    const cfg = JSON.parse(readFileSync(join(root, OPENLORE_DIR, 'config.json'), 'utf-8')) as { contextInjection?: { mode?: string } };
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
 * The first-touch briefing of `file` as receipt items (change: add-first-touch-file-briefing). A
 * symbol an OpenLore tool served in this worktree since the session started is left out.
 */
async function briefingItems(root: string, file: string, moment: 'after-read' | 'before-edit', session: SessionRecord, only?: 'tests'): Promise<HookItem[] | undefined> {
  const started = session.startedAt ? Date.parse(session.startedAt) : NaN;
  let served: Array<{ name: string; file: string; start?: number; end?: number }> = [];
  if (Number.isFinite(started)) {
    try {
      const { recentServedFunctions } = await import('../../core/services/lease-tokens.js');
      served = await recentServedFunctions(root, Math.max(0, Date.now() - started));
    } catch { /* no served set: nothing is left out */ }
  }
  const { renderFileBriefing } = await import('../../core/services/file-briefing.js');
  const lines = await renderFileBriefing(root, file, moment, { served, ...(only ? { only } : {}) });
  // Undefined: the index could not be read now (none yet, not ready): the file is tried again later.
  return lines?.map(l => ({
    key: `first-touch:${l.kind}:${file}`, code: `first-touch-${l.kind}`, subject: file,
    proof: { discriminator: `first-touch:${l.kind}` }, severity: 'info', text: l.text, once: true as const,
    ...(l.pushed ? { pushed: l.pushed } : {}),
  }));
}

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
    const items = await withinMs<HookItem[] | undefined | 'timeout'>(withLoggerOptions({ quiet: true }, () => briefingItems(root, file, 'after-read', session)).catch((e: unknown) => {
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

/** `p`, or `fallback` once `ms` pass. */
async function withinMs<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<T>(r => { timer = setTimeout(() => r(fallback), ms); timer.unref?.(); });
  try { return await Promise.race([p, limit]); } finally { if (timer) clearTimeout(timer); }
}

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

/**
 * The log-origin items for printed text (change: add-log-anchor-conclusions): per printed line that
 * matches a message template, its emitting call site, re-checked on disk. One origin, or up to three
 * tied ones with the tie named; a larger tie states nothing. The prompt-submitted moment states the
 * same {@link originStatements} with the same identity, so one origin is stated once per session.
 */
async function logOriginItems(root: string, text: string): Promise<HookItem[]> {
  const { originStatements } = await import('../../core/services/log-origin.js');
  return (await originStatements(root, text)).map(o => ({
    key: `log-origin:${o.subject}`, code: 'log-origin', subject: o.subject, proof: o.proof,
    severity: 'info', text: o.text, pushed: { kind: 'log-origin' as const, files: o.files },
  }));
}

/** `after-tools` for a failed shell command: the emitters of the log lines it printed, once per session. */
async function failedCommandOrigins(root: string, payload: HookPayload, timeoutMs: number, report: HookRunReport): Promise<HookRunResult> {
  const silent: HookRunResult = { stdout: '', exitCode: 0 };
  const items = await withinMs<HookItem[] | 'timeout'>(withLoggerOptions({ quiet: true }, () => logOriginItems(root, payload.outputTail!)).catch(() => []), timeoutMs, 'timeout');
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
    const r = await runHookUnscreened(moment, raw, opts, report);
    return r.stdout ? { ...r, stdout: screenJsonText(r.stdout) } : r;
  } catch (error) {
    report.outcome = 'error';
    report.reason = errorReason(error);
    return { stdout: '', exitCode: 0 };
  } finally {
    opts.onRun?.(report);
  }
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
    const { repoWiresStep } = await import('../install/hook-wiring-health.js');
    if (repoWiresStep([process.env.CLAUDE_PROJECT_DIR, root, start], `hook ${moment}`)) return silent;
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
        const [items, briefing] = await Promise.all([
          beforeEdit(root, files, payload.edit),
          brief ? withinMs<HookItem[] | undefined | 'timeout'>(briefingItems(root, files[0], 'before-edit', session, briefedAtRead ? 'tests' : undefined).catch(() => undefined), briefMs, 'timeout') : Promise.resolve(undefined),
        ]);
        // Undefined: the index could not be read; the file is briefed at a later touch.
        if (brief && briefing !== undefined) { markBriefed(session, files[0]); markBriefed(session, files[0], 'tests'); }
        return { items: [...items, ...(Array.isArray(briefing) ? briefing : [])] };
      }
      if (moment === 'after-tools') {
        if (payload.sessionId) await runs.recordEdits(root, payload.sessionId, files).catch(() => undefined);
        const ran = new Set<string>();
        return { items: await afterTools(root, files, baseline, ran), ran };
      }
      // The pre-existing set is named in repository paths (git's own spelling); the items are named
      // in root paths, so it is converted once, here, to the form the filter compares. One prefix
      // for both, so a transient git failure can never make the two disagree.
      const itemPrefix = await repoPrefix(root).catch(() => '');
      return beforeStop(root, baseline, payload.sessionId, deadline,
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
    else if (options.harness === 'codex' && moment === 'before-stop') write('{}\n');
    // Whole-process time, as the p95 targets are; after the output, so it never delays the agent.
    if (report?.root) await recordHookRun(report.root, { moment, ms: process.uptime() * 1000, outcome: report.outcome, shown: report.shown, ...(report.reason ? { reason: report.reason } : {}) });
    process.exit(0);
  });
