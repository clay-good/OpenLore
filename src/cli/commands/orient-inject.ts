/**
 * Task-scoped context injection (change: add-task-scoped-context-injection).
 *
 * `openlore orient --inject` is wired by `openlore install` as a per-task
 * pre-turn hook (Claude Code `UserPromptSubmit`). It runs `orient` for the
 * user's submitted prompt and emits a bounded, OpenLore-attributed, explicitly
 * ignorable orientation block to stdout, so the agent's first turn begins
 * already oriented to the task — amortizing the per-task `orient` round-trip to
 * zero rather than optimizing it.
 *
 * The block is a presentation-and-gating wrapper over the existing lean `orient`
 * output (Spec 27); there is no second orientation code path. It is deterministic
 * (no LLM), framed as facts-not-coercion (Epistemic Lease, decision 8e95746d),
 * and capped by a token budget so it can never dominate the context it economizes.
 *
 * Fail-open is load-bearing: a hook must never break the user's turn. Any
 * failure — missing graph, parse error, empty match, weak match, or empty
 * prompt — degrades to a single pointer line and exits 0.
 */

import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { ARTIFACT_LLM_CONTEXT, ARTIFACT_SLIM_DIGEST, OPENLORE_ANALYSIS_REL_PATH } from '../../constants.js';
import { isWellFormedSlimDigest } from '../../core/analyzer/codebase-digest.js';
import { readAnalysisContentProvenance } from '../../core/services/served-content.js';
import { readFileConfined } from '../../utils/path-confinement.js';
import { handleOrient } from '../../core/services/mcp-handlers/orient.js';
import { withProvenanceRequestScope } from '../../core/services/provenance-request.js';
import { presetToolNames, resolveUserScopePreset, resolveWiredPreset } from '../../core/services/wired-preset.js';
import { readOpenLoreConfig } from '../../core/services/config-manager.js';
import { emit } from '../../core/services/telemetry.js';
import { proposalContextForPrompt } from './proposal-context.js';
import { errorReason } from '../../core/services/hook-health.js';
import {
  INJECTION_DEFAULTS,
  classifyTurnIntent,
  extractCodeAnchors,
  userWords,
  isHarnessEvent,
  keepExactAnchors,
  pointerLineFor,
  resolveInjectionConfig,
  evaluateRelevanceGate,
  renderInjectionBlock,
  type BriefingPushed,
  type LeanOrientResult,
  type RelevanceGateEvaluation,
  type WithholdReason,
} from './orient-inject-render.js';

// The pure presentation + gating layer lives in `orient-inject-render.ts` so a
// host that must not load the analyzer in-process (the Pi extension) can reuse
// it (decision abee8e3e). Re-export the public surface so existing importers and
// tests continue to resolve everything from this module.
export {
  INJECTION_DEFAULTS,
  MIN_INJECTION_TOKEN_BUDGET,
  POINTER_LINE,
  classifyTurnIntent,
  isHarnessEvent,
  pointerLineFor,
  resolveInjectionConfig,
  evaluateRelevanceGate,
  passesRelevanceGate,
  renderInjectionBlock,
} from './orient-inject-render.js';
export type {
  BriefingPushed,
  ResolvedInjectionConfig,
  LeanOrientResult,
  RelevanceGateEvaluation,
  TurnIntent,
  WithholdReason,
  PointerReason,
} from './orient-inject-render.js';

/**
 * Extract the user's prompt from a hook stdin payload. Claude Code's
 * `UserPromptSubmit` hook passes a JSON object with a `prompt` field; other
 * harnesses may pass the raw prompt text. Returns '' when no usable prompt is
 * present (→ pointer line).
 */
export function extractPrompt(stdin: string): string {
  const raw = (stdin ?? '').trim();
  if (!raw) return '';
  if (raw.startsWith('{') || raw.startsWith('[')) {
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const p = parsed.prompt ?? parsed.user_prompt ?? parsed.message;
        return typeof p === 'string' ? p.trim() : '';
      }
    } catch {
      // Not JSON after all — fall through and treat as raw text.
    }
  }
  return raw;
}

/**
 * `orient --proposal-only` (the Codex prompt hook): the proposal instruction for a recognized
 * OpenSpec propose prompt, or ''. Honors the same `contextInjection.mode: "off"` opt-out as
 * `buildInjection`. Never throws.
 */
export async function buildProposalOnlyInjection(directory: string, prompt: string): Promise<string> {
  try {
    const loaded = await readOpenLoreConfig(directory);
    if (resolveInjectionConfig(loaded?.contextInjection).mode === 'off') return '';
  } catch {
    // An unreadable config falls back to the defaults, as buildInjection does.
  }
  return proposalContextForPrompt(prompt) ?? '';
}

export { isWellFormedSlimDigest };

/**
 * The slim digest to print at the prompt-submitted moment, with its content hash and the injection
 * token budget it must share with the task block; `undefined` when injection is off, there is no
 * index, or the file is absent, unreadable, a symlink, or not in the shape `openlore analyze`
 * writes. Never throws.
 */
export async function readSlimDigest(directory: string): Promise<{ text: string; hash: string; tokenBudget: number } | undefined> {
  try {
    // The same fallback as `buildInjection`: an unreadable config means the defaults.
    let cfg: ReturnType<typeof resolveInjectionConfig>;
    try { cfg = resolveInjectionConfig((await readOpenLoreConfig(directory))?.contextInjection); } catch { cfg = INJECTION_DEFAULTS; }
    if (cfg.mode === 'off') return undefined;
    const analysisDir = join(directory, OPENLORE_ANALYSIS_REL_PATH);
    // No index on this machine, no digest: its facts would be stated as current while nothing here
    // computed them (a committed file, or one left after the index was removed).
    if (!existsSync(join(analysisDir, ARTIFACT_LLM_CONTEXT)) || !existsSync(join(analysisDir, ARTIFACT_SLIM_DIGEST))) return undefined;
    // An index imported from a bundle was not computed here; its digest is not stated as source-derived.
    if (await readAnalysisContentProvenance(directory) !== 'source-derived') return undefined;
    const raw = await readFileConfined(analysisDir, ARTIFACT_SLIM_DIGEST, 16_384, true, true);
    if (!isWellFormedSlimDigest(raw)) return undefined;
    const text = raw.replace(/\n$/, '');
    // Keyed on what it names, not its numbers: the agent's own edits change the counts, and that
    // is not news worth reprinting the digest for. A new top function, language, or intent is.
    const named = text.replace(/<<<OPENLORE_DATA_[0-9a-f]{8}>>>/g, '<<<FRAME>>>').replace(/[0-9]+/g, '#');
    const hash = createHash('sha256').update(named).digest('hex').slice(0, 16);
    return { text, hash, tokenBudget: cfg.tokenBudget };
  } catch {
    return undefined;
  }
}

/**
 * How long the first prompt waits for the catch-up's worker. The moment as a whole has 3 s, and the
 * index bootstrap, the digest, and the record writes share it.
 */
export const CATCH_UP_WAIT_MS = 1_500;

/** The notice that marks the catch-up as given in a session. */
export const CATCH_UP_NOTICE = 'session-catch-up';

/**
 * The catch-up since the previous session (change: add-session-catch-up-briefing) for a prompt of
 * session `sessionId`, with the token budget it shares:
 *   - `undefined` when there is nothing to print or decide now: injection off, no session id, the
 *     catch-up already given, or its worker still running (a later prompt prints it);
 *   - `{ lines }` when it is settled for this session: the worker's lines (possibly none), or none
 *     because there is no previous session or the worker did not come back.
 * The first prompt starts the worker and waits up to `waitMs` for it, without blocking; a later
 * prompt only looks for its result. Never throws.
 */
export async function buildCatchUp(
  directory: string,
  sessionId: string | undefined,
  waitMs = CATCH_UP_WAIT_MS,
): Promise<{ lines: string[]; tokenBudget: number } | undefined> {
  if (!sessionId) return undefined;
  try {
    let cfg: ReturnType<typeof resolveInjectionConfig>;
    try { cfg = resolveInjectionConfig((await readOpenLoreConfig(directory))?.contextInjection); } catch { cfg = INJECTION_DEFAULTS; }
    if (cfg.mode === 'off') return undefined;
    const { currentHead, findingIdentity, ledgerSize, previousSessionMark, readSession, wasShown } = await import('../../core/services/hook-session.js');
    if (wasShown(readSession(directory, sessionId), findingIdentity('notice', CATCH_UP_NOTICE).identity, 'agent')) return undefined;
    const worker = await import('../../core/services/session-catch-up-worker.js');
    const { start, result } = worker.catchUpPaths(directory, sessionId);
    const settled = (lines: string[]) => ({ lines, tokenBudget: cfg.tokenBudget });
    // Only the prompt that starts the worker waits for it; a later prompt only looks for its result.
    let wait = 0;
    if (worker.startMarkerAge(start) === undefined) {
      // Read before this invocation writes the session record.
      const mark = previousSessionMark(directory, sessionId);
      if (!mark?.head) return settled([]);
      // Nothing moved since then (no commit, no decision): there is nothing to rank. No worker.
      if (await currentHead(directory) === mark.head && ledgerSize(directory) === mark.ledgerBytes) return settled([]);
      // False when another hook of this session claimed it first: then this one only looks.
      if (worker.startCatchUpWorker(directory, sessionId, mark)) wait = waitMs;
    }
    const deadline = Date.now() + wait;
    for (;;) {
      const lines = worker.readCatchUpResult(result);
      if (lines) {
        const { withLivePeers } = await import('../../core/services/session-catch-up.js');
        return settled(await withLivePeers(directory, lines));
      }
      const age = worker.startMarkerAge(start);
      // No marker (nothing could be started), or a worker that never came back: settled, silent.
      if (age === undefined || age > worker.CATCH_UP_WORKER_STALE_MS) return settled([]);
      if (Date.now() >= deadline) return undefined;
      await new Promise(r => setTimeout(r, 50));
    }
  } catch {
    return undefined;
  }
}

/**
 * What the prompt-submitted moment's log origins need from the caller (change:
 * add-log-anchor-conclusions): the session, whose already-stated origins are not stated again, and
 * a list that collects the identities of the origins this block states. The caller marks them shown
 * only once the block is printed ({@link markOriginsShown}).
 */
export interface LogOriginDelivery { sessionId?: string; shown: Array<{ identity: string; subject: string }> }

/**
 * Top-level injection builder. Returns the string to emit on stdout:
 *   - '' when injection is disabled (`mode: "off"`) — the caller emits nothing,
 *   - the full block when both gates pass,
 *   - a reason-bearing pointer line on every gate withhold (management intent,
 *     weak match, no graph, or empty prompt),
 *   - '' when the lookup fails.
 *
 * Every gate withhold emits a line that names its cause and the manual `orient`
 * call, so the agent can always tell "nothing relevant was found" from "no
 * lookup was performed" (change: scope-advisory-noise-to-touched-code). A failed
 * lookup is silent instead: the agent is told nothing about OpenLore's own
 * failure, and the operator sees it in the hook's health (change: hook-reliability).
 *
 * Never throws, so a hook that invokes it cannot break the user's turn.
 */
export async function buildInjection(
  directory: string,
  prompt: string,
  onGateEvaluation?: (evaluation: RelevanceGateEvaluation) => void,
  pushed?: BriefingPushed[],
  /** `false`: no log origins (a sub-agent's task). Otherwise they are added, deduped by `sessionId`. */
  logOrigins?: LogOriginDelivery | false,
): Promise<string> {
  // A propose prompt keeps its normal task orientation; the proposal instruction is appended. The
  // log origins are looked up beside the task block, so they do not lengthen the moment.
  const [taskBlock, proposal, origins] = await Promise.all([
    buildTaskInjection(directory, prompt, onGateEvaluation, pushed),
    buildProposalOnlyInjection(directory, prompt),
    logOrigins === false ? Promise.resolve(undefined) : promptOrigins(directory, prompt),
  ]);
  const task = origins ? await withLogOrigins(directory, taskBlock, origins.statements, origins.tokenBudget, pushed, logOrigins || undefined) : taskBlock;
  if (!proposal) return task;
  return task ? `${task}\n\n${proposal}` : proposal;
}

type OriginStatements = Awaited<ReturnType<typeof import('../../core/services/log-origin.js').originStatements>>;

/**
 * The origins of the prompt's log lines, with the token budget they share; undefined when injection
 * is off, the prompt is a harness notice, or nothing matched. Never throws.
 */
async function promptOrigins(directory: string, prompt: string): Promise<{ statements: OriginStatements; tokenBudget: number } | undefined> {
  try {
    const task = prompt.trim();
    if (!task || isHarnessEvent(task)) return undefined;
    let cfg: ReturnType<typeof resolveInjectionConfig>;
    try { cfg = resolveInjectionConfig((await readOpenLoreConfig(directory))?.contextInjection); } catch { cfg = INJECTION_DEFAULTS; }
    if (cfg.mode === 'off') return undefined;
    const { originStatements } = await import('../../core/services/log-origin.js');
    const statements = await originStatements(directory, task);
    return statements.length ? { statements, tokenBudget: cfg.tokenBudget } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The prompt's log origins (change: add-log-anchor-conclusions), added after the task block inside
 * the same token budget. With no origin to state, `block` comes back unchanged. Never throws.
 */
async function withLogOrigins(
  directory: string,
  block: string,
  statements: OriginStatements,
  tokenBudget: number,
  pushed?: BriefingPushed[],
  delivery?: LogOriginDelivery,
): Promise<string> {
  try {
    const { findingIdentity, readSession, wasShown } = await import('../../core/services/hook-session.js');
    const session = readSession(directory, delivery?.sessionId);
    const fresh = statements
      .map(o => ({ o, identity: findingIdentity('log-origin', o.subject, o.proof).identity }))
      .filter(x => !wasShown(session, x.identity, 'agent'));
    const { estimateTokens } = await import('../../core/services/llm-service.js');
    const { frameServedContent } = await import('../../core/services/served-content.js');
    const assemble = (xs: typeof fresh) => {
      const origins = frameServedContent(['Log origins [source-derived]:', ...xs.map(x => `  • ${x.o.text}`)].join('\n'), ['source-derived'], 'log origin');
      return block ? `${block}\n\n${origins}` : origins;
    };
    // Whole lines only: the strongest-first order is kept, and a line that does not fit is dropped.
    let kept = fresh;
    while (kept.length && estimateTokens(assemble(kept)) > tokenBudget) kept = kept.slice(0, -1);
    if (!kept.length) return block;
    for (const x of kept) {
      delivery?.shown.push({ identity: x.identity, subject: x.o.subject });
      pushed?.push({ kind: 'log-origin', files: x.o.files });
    }
    return assemble(kept);
  } catch {
    return block;
  }
}

/** Mark the stated log origins shown in the session, once the block holding them is printed. Never throws. */
export async function markOriginsShown(directory: string, sessionId: string | undefined, shown: LogOriginDelivery['shown']): Promise<void> {
  if (!sessionId || !shown.length) return;
  try {
    const { markShown, readSession, writeSession } = await import('../../core/services/hook-session.js');
    const session = readSession(directory, sessionId);
    for (const o of shown) markShown(session, o.identity, { code: 'log-origin', subject: o.subject }, 'prompt-submitted', 'agent');
    await writeSession(directory, sessionId, session);
  } catch { /* best-effort, like the delivery record */ }
}

async function buildTaskInjection(
  directory: string,
  prompt: string,
  onGateEvaluation?: (evaluation: RelevanceGateEvaluation) => void,
  pushed?: BriefingPushed[],
): Promise<string> {
  let cfg: ReturnType<typeof resolveInjectionConfig>;
  try {
    const loaded = await readOpenLoreConfig(directory);
    cfg = resolveInjectionConfig(loaded?.contextInjection);
  } catch {
    cfg = INJECTION_DEFAULTS;
  }

  if (cfg.mode === 'off') return '';

  const withhold = (reason: WithholdReason, failedCriteria: string[], error?: string): string => {
    const evaluation: RelevanceGateEvaluation = { passes: false, passedCriteria: [], failedCriteria, reason, ...(error ? { error } : {}) };
    onGateEvaluation?.(evaluation);
    recordInjectionVerdict(directory, evaluation);
    // Only a missing index is said here (once per session, by the caller); every other withhold is
    // silent, and the meaning of silence is stated once per session (change:
    // anchor-gated-prompt-briefing).
    return reason === 'no-graph' ? pointerLineFor('no-graph') : '';
  };

  const task = prompt.trim();
  if (!task) return withhold('empty-prompt', ['empty-prompt']);
  // A harness notice is not a turn: no lookup, and nothing said (change: hook-reliability).
  if (isHarnessEvent(task)) return withhold('harness-event', ['harness-event']);

  // The intent gate runs BEFORE any structural lookup: a turn about pushing,
  // merging, or releasing needs no briefing, so orienting it is pure cost. It
  // fails open — only positive management evidence with no code-work signal
  // withholds — so a misjudged turn loses the pre-computed briefing, never the
  // ability to ask for one.
  if (cfg.intentGate && classifyTurnIntent(task) === 'repository-management') {
    return withhold('management-intent', ['turn-intent']);
  }

  // Brief only the code the prompt names: an anchor (a symbol, a path, a `backticked` name). Prose
  // alone is never searched — a keyword search over a request matched unrelated hubs on real
  // prompts (change: anchor-gated-prompt-briefing).
  // The anchor gate decides before any lookup, so check for an index first: a missing one is still
  // stated (the caller says it once per session).
  if (!existsSync(join(directory, OPENLORE_ANALYSIS_REL_PATH, 'llm-context.json'))) return withhold('no-graph', ['no-graph']);
  const anchors = extractCodeAnchors(userWords(task));
  if (anchors.length === 0) return withhold('no-anchor', ['no-anchor']);

  try {
    // One provenance read for the whole injection (change: bound-orient-git-work). This moment
    // calls `handleOrient` directly rather than through `dispatchTool`, so it has to open the
    // scope itself — and it is the moment with the least latency to spare.
    const found = (await withProvenanceRequestScope(() => handleOrient(
      directory, anchors.join(' '), 8, undefined, true, 'distance',
      { pushMemories: true, repoWideParseHealth: false },
    ))) as LeanOrientResult;
    if (found.error) {
      const evaluation = evaluateRelevanceGate(found, cfg);
      onGateEvaluation?.(evaluation);
      recordInjectionVerdict(directory, evaluation);
      return evaluation.reason === 'no-graph' ? pointerLineFor('no-graph') : '';
    }
    const exact = keepExactAnchors(found, anchors);
    if (!exact) {
      // Silence means "no such code" only while the index is current: a name added since the last
      // analyze does not resolve either, so say that the index is behind (trust bar).
      const withheld = withhold('no-anchor', ['anchor-unresolved']);
      const { computeStaleness } = await import('../../core/services/mcp-handlers/confidence-boundary.js');
      const stale = await computeStaleness(directory).catch(() => undefined);
      return stale ? staleAnchorLine(anchors, stale.detail) : withheld;
    }
    const result = exact;
    result.suggestedTools = found.suggestedTools;
    // Suggest only tools the wired MCP surface exposes (default surface when unwired).
    const wired = await resolveWiredPreset(directory);
    const preset = wired.source === 'default' ? (await resolveUserScopePreset()) ?? wired.preset : wired.preset;
    const available = await presetToolNames(preset);
    if (available && result.suggestedTools) {
      result.suggestedTools = result.suggestedTools.filter((t) => available.has(t));
    }
    // An exact anchor is the relevance evidence: nothing else is shown.
    const evaluation: RelevanceGateEvaluation = { passes: true, passedCriteria: ['exact-anchor'], failedCriteria: [] };
    onGateEvaluation?.(evaluation);
    recordInjectionVerdict(directory, evaluation);
    return renderInjectionBlock(result, cfg, pushed);
  } catch (error) {
    // A failed lookup is silent: a hook says nothing about OpenLore's own failure, and the agent
    // keeps its turn (change: hook-reliability). The verdict is still recorded for telemetry, and
    // what failed goes to hook health.
    return withhold('error', ['orient-error'], errorReason(error));
  }
}

/** The line for names that did not resolve against an index that is behind the working tree. */
export function staleAnchorLine(anchors: readonly string[], detail: string): string {
  const one = (t: string) => t.replace(/\s+/g, ' ').trim();
  const shown = anchors.slice(0, 3).map(a => `\`${one(a).slice(0, 60)}\``).join(', ');
  return `[OpenLore] ${shown}${anchors.length > 3 ? ` and ${anchors.length - 3} more` : ''} did not resolve, but the index is behind the working tree (${one(detail)}): the code may exist. Search for it, or run \`openlore analyze\`.`;
}

/**
 * Attribute the injection verdict (opt-in telemetry only — a no-op unless
 * OPENLORE_TELEMETRY=1). Records WHY a briefing was withheld so the gate's own
 * error rate is measurable rather than assumed: a rising `management-intent`
 * share on a repo where users complain about missing context is the signal that
 * the classifier is wrong. Never throws.
 */
function recordInjectionVerdict(directory: string, evaluation: RelevanceGateEvaluation): void {
  emit(directory, 'inject', {
    event: 'injection_verdict',
    verdict: evaluation.passes ? 'injected' : 'withheld',
    reason: evaluation.reason ?? null,
    passed_criteria: evaluation.passedCriteria,
    failed_criteria: evaluation.failedCriteria,
  });
}
