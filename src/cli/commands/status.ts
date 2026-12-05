/**
 * `openlore status` — what this repository's index IS, right now
 * (change: make-index-self-state-honest).
 *
 * The product could already answer "can I reach the embedding endpoint" (`doctor`) and
 * "what is in the graph" (`orient`), but not the question an agent asks constantly and a
 * human asks after every upgrade: what mode am I actually being served, how old is the
 * index, and is it behind what I just edited. On 2026-09-20 answering it meant opening
 * `.openlore/analysis/vector-index-meta.json` by hand in two repositories.
 *
 * Read-only by construction: it opens no lock, writes no artifact, and starts no build.
 */

import { readSettingsJson } from '../../core/services/hook-session.js';
import { claudeSettingsFiles, wiredOpenloreSteps } from '../install/hook-wiring-health.js';
import { Command } from 'commander';
import { formatAge } from '../../utils/command-helpers.js';
import { lstatSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { OPENLORE_ANALYSIS_SUBDIR, OPENLORE_DIR } from '../../constants.js';
import { OPENLORE_BLOCK_BEGIN, OPENLORE_BLOCK_END } from '../../utils/openlore-managed-file.js';
import { digestPointerLine } from '../../core/analyzer/ai-config-generator.js';
import { LOOP_MOMENTS, readEvidenceYield, type EvidenceYield } from '../../core/services/hook-session.js';
import { formatBuildProgress, readBuildProgress, type BuildProgress } from '../../core/services/build-progress.js';
import { readFindingOutcomes, readHookHealth, type FindingOutcomes, type MomentHealth } from '../../core/services/hook-health.js';
import { readStopNotices, type StopNoticeRecord } from '../../core/services/stop-notices.js';
import { logger } from '../../utils/logger.js';
import { palette } from '../../utils/colors.js';
import { readLiveLedger, type LedgerSnapshot } from '../../core/services/session-ledger.js';
import { readOpenLoreConfig } from '../../core/services/config-manager.js';
import type { OpenLoreConfig } from '../../types/index.js';
import type { Embedder } from '../../core/analyzer/embedding-service.js';
import {
  backgroundSemanticAllowed,
  indexCapabilityAgreement,
  resolveEmbedder,
  semanticProviderConfigured,
  servedRetrievalMode,
  SEMANTIC_UPGRADE_HINT,
  type RetrievalMode,
} from '../../core/analyzer/embedder.js';
import { readIndexReceipt, type IndexEmbedFailure } from '../../core/analyzer/analysis-indexes.js';
import { VectorIndex } from '../../core/analyzer/vector-index.js';
import { readFileConfined, safeJoin } from '../../utils/path-confinement.js';
import { sanitizeForTerminal as safe } from '../../utils/misc.js';
import { execFileGit } from '../../utils/git-exec.js';
import { gitPathArgs } from '../../utils/git-args.js';
import { assessWiring, type WiringScope } from '../install/wiring-scope.js';
import { collectGovernanceStatus, type GovernanceStatus } from '../../core/decisions/autopilot.js';
import { jsonOutput } from '../output.js';


/** Bound on the working-tree comparison: a status command must stay instant. */
const MAX_CHANGED_FILES_INSPECTED = 500;

/**
 * Why keyword retrieval is being served. The distinction the config spec draws: an
 * unconfigured keyword index is the first-class default, a configured-but-unrealized one
 * is a finding.
 */
export type KeywordCause = 'no-provider-configured' | 'configured-provider-unrealized' | 'keyword-by-configuration' | null;

export interface IndexStatus {
  indexPresent: boolean;
  /** An index build or repair running now, from `.openlore/build-progress.json` (change: hook-reliability, group 9). */
  building?: BuildProgress;
  /** The mode a query would actually be served right now. */
  retrievalMode: RetrievalMode | null;
  /** Set only when the served mode is a keyword one. */
  keywordCause: KeywordCause;
  /** Provider named by configuration, if any. */
  configuredProvider: string | null;
  builtAt: string | null;
  /** Files changed in the working tree since the index was built. */
  staleFiles: string[];
  /** True when the count was capped rather than complete. */
  staleFilesTruncated: boolean;
  /** Git or the index build time was unavailable, so freshness cannot be asserted. */
  staleFilesUnknown?: true;
  /** A failure recorded outside a full build (the watcher's incremental embed). */
  embedFailure?: IndexEmbedFailure;
  /** Degradations recorded by the last build. */
  degraded: Array<{ index: string; reason: string }>;
  /** Present when the configuration could not be read at all. */
  configUnreadable?: true;
  /**
   * Where OpenLore is wired: the user scope (every repository), this repository only, or
   * nowhere. Set by `openlore status` only, so the status line never reads `~/.claude.json`.
   */
  wiringScope?: WiringScope;
  /** Decision autopilot mode and its trail (change: default-decision-autopilot-with-visible-trace). */
  governance?: GovernanceStatus;
  /**
   * Agent-loop hook moments (change: add-agent-loop-hook-surfaces): each moment, whether this
   * repository's `.claude/settings.json` wires it, and whether `hooks.<moment>` leaves it on.
   * Set by `openlore status` only.
   */
  hookMoments?: Array<{ moment: string; wired: boolean; enabled: boolean }>;
  /** Hook runs of the last 7 days, per moment (change: hook-reliability, task 6.2). Absent when none ran. */
  hookHealth?: MomentHealth[];
  /** What happened to the findings the hooks showed (change: hook-reliability, task 7.2). Absent with no hook run. */
  hookOutcomes?: FindingOutcomes;
  /**
   * What the LAST before-stop did not fully assess (change: make-stop-quiet-and-fast, task 1.5).
   * These notices state a limit of that run, not a finding about the change, so they leave the
   * stop's user line and are read here instead. Absent when the last stop recorded none.
   */
  stopNotices?: StopNoticeRecord;
  /**
   * Pushed lines per moment and kind over the last 7 days, and how many the agent followed (change:
   * add-pushed-evidence-yield). Absent when no line was recorded.
   */
  evidenceYield?: EvidenceYieldStatus;
  /**
   * The live MCP session's ledger (change: add-session-structural-ledger): raw counts, named
   * background changes and edit loops — or why they are withheld. Set by `openlore status` only.
   */
  session?: SessionStatus;
  /**
   * A `CLAUDE.md` line, outside the managed markers, that `@`-imports the full digest on every
   * turn while the slim digest already reaches the agent once per session (change:
   * trim-standing-agent-instructions). Set by `openlore status` only; status never edits the file.
   */
  legacyDigestImport?: LegacyDigestImport;
  /**
   * A generated `CLAUDE.md` pointer line (no import) while the slim digest does not reach the
   * agent, for example after injection was turned off. Set by `openlore status` only.
   */
  unservedDigestPointer?: UnservedDigestPointer;
}

export interface UnservedDigestPointer {
  file: 'CLAUDE.md';
  /** 1-based line numbers of each generated pointer line outside the managed block. */
  lines: number[];
  /** The configured setting that keeps the prompt hook from printing the slim digest. */
  reason: string;
}

export interface LegacyDigestImport {
  file: 'CLAUDE.md';
  /** 1-based line numbers of each import line outside the managed block. */
  lines: number[];
  /** Size of the imported `CODEBASE.md`, in bytes: what each turn loads. */
  digestBytes: number;
}

/** The full digest `generateCodebaseDigest` writes. */
const ARTIFACT_DIGEST = 'CODEBASE.md';
/** The import line an older `openlore analyze --ai-configs` wrote into `CLAUDE.md`. */
const LEGACY_DIGEST_IMPORT = `@${OPENLORE_DIR}/${OPENLORE_ANALYSIS_SUBDIR}/${ARTIFACT_DIGEST}`;
const CLAUDE_MD_MAX_BYTES = 1_048_576;
const ANY_DIGEST_IMPORT = /@\S*codebase\.md/i;

/**
 * Lines of the repository's `CLAUDE.md` that the agent loads (outside the managed block, code
 * fences, and HTML comments) and that are exactly the legacy import or the generated pointer.
 */
function scanClaudeMd(text: string): { imports: number[]; pointers: number[]; anyImport: boolean } {
  // Any other import of the digest in this file (any path or case, even in a fence) means the agent
  // may already load it, so the pointer note stays silent.
  const anyImport = ANY_DIGEST_IMPORT.test(text);
  const imports: number[] = [];
  const pointers: number[] = [];
  const pointer = digestPointerLine(`${OPENLORE_DIR}/${OPENLORE_ANALYSIS_SUBDIR}`);
  let inBlock = false;
  let inComment = false;
  let fence: string | null = null;
  text.split(/\r?\n/).forEach((line, i) => {
    // CommonMark fences: up to 3 spaces of indent; a closing fence repeats the opening character
    // at least as many times, with nothing after it but spaces.
    if (fence === null && !inComment) {
      const open = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
      if (open) { fence = open; return; }
    } else if (fence !== null) {
      const close = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(line)?.[1];
      if (close && close[0] === fence[0] && close.length >= fence.length) fence = null;
      return;
    }
    if (line.includes(OPENLORE_BLOCK_BEGIN)) inBlock = true;
    // A multi-line HTML comment: whether Claude Code reads an import there is not assumed.
    const wasComment = inComment;
    const open = line.lastIndexOf('<!--');
    const close = line.lastIndexOf('-->');
    if (open > close) inComment = true;
    else if (close >= 0 && inComment) inComment = false;
    // Only the exact unindented line counts: an indented one may be a code block, where Claude
    // Code does not evaluate an import, so it is left unreported (the safe direction).
    if (!inBlock && !wasComment && !inComment) {
      const exact = line.trimEnd();
      if (exact === LEGACY_DIGEST_IMPORT) imports.push(i + 1);
      else if (exact === pointer) pointers.push(i + 1);
    }
    if (line.includes(OPENLORE_BLOCK_END)) inBlock = false;
  });
  return { imports, pointers, anyImport };
}

export interface DigestNotes {
  legacyDigestImport?: LegacyDigestImport;
  unservedDigestPointer?: UnservedDigestPointer;
}

/**
 * The two `CLAUDE.md` notes `openlore status` gives about the full digest:
 * - a legacy `@`-import while the slim digest reaches the agent (`reaches`): dead weight on
 *   every turn;
 * - a generated pointer line, with no import of the digest anywhere in the file, while a setting
 *   the user chose (`withheld`) stops the prompt hook from printing the slim digest.
 * Read-only and fail-soft: no full digest, or an unreadable or oversized file, gives no note.
 */
export async function findDigestNotes(
  rootPath: string,
  // Loaded lazily: the status line imports this module on every render and never needs it.
  reaches: (rootPath: string) => Promise<boolean> = async root => (await import('./slim-digest-delivery.js')).slimDigestReachesAgent(root),
  withheld: (rootPath: string) => Promise<string | null> = async root => (await import('./slim-digest-delivery.js')).slimDigestWithheldByConfig(root),
): Promise<DigestNotes> {
  let digestBytes: number;
  try {
    // lstat: a CODEBASE.md that links elsewhere is not the digest analyze wrote.
    const digest = lstatSync(join(rootPath, OPENLORE_DIR, OPENLORE_ANALYSIS_SUBDIR, ARTIFACT_DIGEST));
    if (!digest.isFile()) return {};
    digestBytes = digest.size;
  } catch {
    return {};
  }
  let text: string;
  try {
    text = await readFileConfined(rootPath, 'CLAUDE.md', CLAUDE_MD_MAX_BYTES);
  } catch {
    return {};
  }
  const { imports, pointers, anyImport } = scanClaudeMd(text);
  if (imports.length) {
    return (await reaches(rootPath)) ? { legacyDigestImport: { file: 'CLAUDE.md', lines: imports, digestBytes } } : {};
  }
  // CLAUDE.local.md is loaded beside CLAUDE.md; an import there also feeds the agent.
  let localImport = false;
  try { localImport = ANY_DIGEST_IMPORT.test(await readFileConfined(rootPath, 'CLAUDE.local.md', CLAUDE_MD_MAX_BYTES)); } catch { /* absent */ }
  if (pointers.length && !anyImport && !localImport) {
    const reason = await withheld(rootPath);
    if (reason) return { unservedDigestPointer: { file: 'CLAUDE.md', lines: pointers, reason } };
  }
  return {};
}

/** The legacy-import note alone (see `findDigestNotes`). */
export async function findLegacyDigestImport(
  rootPath: string,
  reaches?: (rootPath: string) => Promise<boolean>,
): Promise<LegacyDigestImport | null> {
  return (await findDigestNotes(rootPath, reaches, async () => null)).legacyDigestImport ?? null;
}

/** Line numbers for a status line: the first ten, then a count of the rest. */
const lineList = (lines: number[]): string =>
  lines.length > 10 ? `${lines.slice(0, 10).join(', ')} and ${lines.length - 10} more` : lines.join(', ');
const where = (file: string, lines: number[]): string =>
  lines.length === 1 ? `${file}:${lines[0]}` : `${file} lines ${lineList(lines)}`;

/** The one status line for a legacy import, naming the lines to delete. */
export function formatLegacyDigestImport(found: LegacyDigestImport): string {
  const which = found.lines.length === 1 ? `line ${found.lines[0]}` : `lines ${lineList(found.lines)}`;
  return `${where(found.file, found.lines)} ${found.lines.length === 1 ? 'imports' : 'import'} ${LEGACY_DIGEST_IMPORT.slice(1)} ` +
    `(${found.digestBytes.toLocaleString('en-US')} bytes) on every turn; ` +
    `the prompt hook already gives the agent the slim digest once per session. Delete ${which} of ${found.file}.`;
}

/** The one status line for a pointer the slim digest does not back up. */
export function formatUnservedDigestPointer(found: UnservedDigestPointer): string {
  return `${where(found.file, found.lines)} names ${LEGACY_DIGEST_IMPORT.slice(1)} instead of importing it, and ${found.reason}, ` +
    `so the prompt hook does not print the slim digest either. Replace the line with ${LEGACY_DIGEST_IMPORT}, or undo that setting.`;
}

export type SessionStatus =
  | { pid: number; startedAt: string; updatedAt: string; editSource: 'watcher' | 'sampled'; agentEditsReported: boolean;
      counts: LedgerSnapshot['counts']; changeKinds?: LedgerSnapshot['changeKinds']; bulkBatches?: number; backgroundChanges: LedgerSnapshot['backgroundChanges'];
      editOscillation: LedgerSnapshot['editOscillation']; withheld?: string }
  | { withheld: string };

/**
 * The loop moments wired in this repository's Claude Code settings, and the config opt-outs. The
 * prompt-submitted moment (`openlore orient --inject`) is the plain `_openlore` group on
 * `UserPromptSubmit`; the others carry their moment in `_openloreHook` (change: hook-reliability).
 */
export function collectHookMoments(rootPath: string, home: string = process.env.OPENLORE_HOME || homedir()): Array<{ moment: string; wired: boolean; enabled: boolean }> {
  // The same settings files and the same reading as `doctor`'s hook check (user scope, project,
  // project-local), so the two never disagree about what is wired.
  const wired = new Set<string>();
  for (const step of wiredOpenloreSteps(claudeSettingsFiles(rootPath, home))) {
    if (step === 'orient --inject') wired.add('prompt-submitted');
    else if (step.startsWith('hook ')) wired.add(step.slice('hook '.length));
  }
  let cfg: { hooks?: Record<string, unknown>; contextInjection?: { mode?: unknown } } = {};
  try {
    cfg = (readSettingsJson(join(rootPath, OPENLORE_DIR, 'config.json')) as typeof cfg | undefined) ?? {};
  } catch { /* unreadable config: every moment on */ }
  const off = cfg.hooks ?? {};
  const injectionOff = cfg.contextInjection?.mode === 'off';
  return LOOP_MOMENTS.map(moment => ({
    moment,
    wired: wired.has(moment),
    enabled: off[moment] !== false && !(moment === 'prompt-submitted' && injectionOff),
  }));
}

function collectSessionStatus(rootPath: string): SessionStatus {
  const live = readLiveLedger(rootPath);
  if (!('ledger' in live)) return { withheld: live.withheld };
  const l = live.ledger;
  return {
    pid: l.pid, startedAt: l.startedAt, updatedAt: l.updatedAt, editSource: l.editSource,
    agentEditsReported: l.agentEditsReported, counts: l.counts, ...(l.changeKinds ? { changeKinds: l.changeKinds } : {}), ...(l.bulkBatches ? { bulkBatches: l.bulkBatches } : {}),
    backgroundChanges: l.backgroundChanges, editOscillation: l.editOscillation,
    ...(l.withheld ? { withheld: l.withheld } : {}),
  };
}

interface IndexMetaShape {
  hasEmbeddings?: boolean;
  dim?: number;
  model?: string | null;
  builtAt?: string;
}

function readMetaSidecar(analysisDir: string): IndexMetaShape | null {
  try {
    // The sidecar is small and repository-local; a parse failure is simply "unknown".
    return JSON.parse(readFileSync(join(analysisDir, 'vector-index-meta.json'), 'utf-8')) as IndexMetaShape;
  } catch {
    return null;
  }
}

/**
 * Files the working tree has changed since the index was built.
 *
 * Derived from git's own view plus each file's mtime, so a file the watcher already
 * re-indexed is not counted. Bounded, and never fatal: a repository without git, or a
 * git call that fails, reports no stale files rather than failing the command.
 */
async function changedSinceIndex(rootPath: string, builtAtMs: number | null): Promise<{ files: string[]; truncated: boolean; unknown?: true }> {
  if (builtAtMs === null) return { files: [], truncated: false, unknown: true };
  let stdout: string;
  try {
    ({ stdout } = await execFileGit('git', ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all'], {
      cwd: rootPath,
      maxBuffer: 4 * 1024 * 1024,
    }));
  } catch {
    return { files: [], truncated: false, unknown: true };
  }
  // NUL output preserves filenames containing newlines, quotes, or backslashes. A
  // rename has a second NUL field containing its old path, which can still be in
  // the index even when the renamed file's mtime predates the build.
  const entries = stdout.split('\0');
  const candidates: Array<{ path: string; removed: boolean }> = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (entry.length < 4) continue;
    const status = entry.slice(0, 2);
    const path = entry.slice(3);
    if (!path.endsWith('/') && !path.startsWith(`${OPENLORE_DIR}/`)) {
      candidates.push({ path, removed: status.includes('D') || status.includes('R') });
    }
    if (status.includes('R') || status.includes('C')) {
      const oldPath = entries[++i];
      if (status.includes('R') && oldPath && !oldPath.startsWith(`${OPENLORE_DIR}/`)) {
        candidates.push({ path: oldPath, removed: true });
      }
    }
  }
  const truncated = candidates.length > MAX_CHANGED_FILES_INSPECTED;
  const files: string[] = [];
  for (const { path: relative, removed } of candidates.slice(0, MAX_CHANGED_FILES_INSPECTED)) {
    try {
      // Confinement: a path from `git status` is repository data, not a trusted input.
      const absolute = safeJoin(rootPath, relative);
      if (removed || statSync(absolute).mtimeMs > builtAtMs) files.push(relative);
    } catch { /* Outside the repo or unreadable. Deletions are handled above. */ }
  }
  return { files, truncated };
}

/**
 * One line of hook health: each moment's last run and p95 (whole-process time), then the error and
 * overrun totals and the findings shown, over the last 7 days.
 */
export function formatHookHealth(health: MomentHealth[], now = Date.now(), outcomes?: FindingOutcomes): string {
  const secs = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
  const moments = health.map(h => `${h.moment} ${formatAge(now - Date.parse(h.lastRun))}, p95 ${secs(h.p95Ms)}`);
  const errors = health.reduce((n, h) => n + h.errors, 0);
  const overruns = health.reduce((n, h) => n + h.overruns, 0);
  const shown = health.reduce((n, h) => n + h.shown, 0);
  // The outcome counts are per distinct finding, so they say how many were shown as well.
  const findings = outcomes
    ? `${outcomes.total} finding(s) shown: ${outcomes.fixed} fixed, ${outcomes.decided} decided, ${outcomes.open} open, ${outcomes.notAssessed} not assessed`
      + (outcomes.handedBack ? `; ${outcomes.handedBack.total} handed back at stop: ${outcomes.handedBack.fixed} fixed, ${outcomes.handedBack.decided} decided, ${outcomes.handedBack.open} still open` : '')
    : `${shown} finding(s) shown`;
  // The newest recorded failure, so an error count can be acted on.
  const last = health.filter(h => h.lastError).sort((a, b) => b.lastError!.t.localeCompare(a.lastError!.t))[0];
  const lastError = last ? `; last error: ${last.moment} ${formatAge(now - Date.parse(last.lastError!.t))}: ${last.lastError!.reason}` : '';
  return `${moments.join('; ')} — ${errors} error(s), ${overruns} overrun(s), ${findings} (last 7 days)${lastError}`;
}

/** What `openlore status` reports about pushed evidence (change: add-pushed-evidence-yield). */
export interface EvidenceYieldStatus {
  windowDays: 7;
  /** What counts as use. */
  usedMeans: string;
  kinds: Array<EvidenceYield & { share: number }>;
  /** Kinds pushed {@link CUT_CANDIDATE_PUSHES} times or more and never followed: cut or fix them. */
  cutCandidates: Array<{ moment: string; kind: string; pushed: number }>;
}

/** A kind pushed this often with no use is named as a candidate to cut or fix. */
export const CUT_CANDIDATE_PUSHES = 20;

const USED_MEANS = 'later in the session, a read (the Read tool) or an edit of a file it names, a shell command naming a test path it names, or `orient`/`recall` in this worktree (any session) serving a symbol it names';

/** The yield report, or undefined when no pushed line was recorded. */
export async function collectEvidenceYield(rootPath: string, now = Date.now()): Promise<EvidenceYieldStatus | undefined> {
  // A record git tracks came with the repository, not from a session here: it is not counted.
  const kinds = readEvidenceYield(rootPath, now, await trackedRecords(rootPath));
  if (!kinds.length) return undefined;
  return {
    windowDays: 7,
    usedMeans: USED_MEANS,
    kinds: kinds.map(k => ({ ...k, share: Math.round((k.used / k.pushed) * 10_000) / 10_000 })),
    cutCandidates: kinds.filter(k => k.pushed >= CUT_CANDIDATE_PUSHES && k.used === 0).map(k => ({ moment: k.moment, kind: k.kind, pushed: k.pushed })),
  };
}

/** A share as a whole percent; a nonzero share that rounds to 0 is "<1%", never "0%". */
function percent(used: number, pushed: number): string {
  const p = Math.round((used / pushed) * 100);
  return used > 0 && p === 0 ? '<1%' : used < pushed && p === 100 ? '>99%' : `${p}%`;
}

/** File names of session records git tracks in this repository (none outside a git work tree). */
async function trackedRecords(rootPath: string): Promise<Set<string>> {
  try {
    const out = String((await execFileGit('git', gitPathArgs('ls-files', '-z', '--', join(OPENLORE_DIR, 'session-ledger', 'hook-delivered')), { cwd: rootPath })).stdout);
    return new Set(out.split('\0').filter(Boolean).map(p => p.slice(p.lastIndexOf('/') + 1)));
  } catch {
    return new Set();
  }
}

/** The text lines: one per moment and kind, then the cut candidates when there are any. */
export function formatEvidenceYield(y: EvidenceYieldStatus): { kinds: string[]; candidates?: string } {
  return {
    kinds: y.kinds.map(k => `${k.moment} ${k.kind}: ${k.used} of ${k.pushed} followed by use (${percent(k.used, k.pushed)})`),
    ...(y.cutCandidates.length
      ? { candidates: `${y.cutCandidates.map(k => `${k.moment} ${k.kind} (${k.pushed} pushed)`).join(', ')}: never followed by use — cut or fix` }
      : {}),
  };
}

/** Collect the index's self-state without mutating anything. */
/**
 * "3 minutes ago (2026-11-01 20:30)" for an ISO timestamp, or the raw value when it cannot be
 * parsed. Relative first, because that is the question a reader has; the local absolute time
 * second, because a precise one is sometimes what they need.
 */
function describeBuiltAt(iso: string): string {
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return iso;
  const local = new Date(at).toLocaleString(undefined, {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  });
  const delta = Date.now() - at;
  return delta < 0 ? local : `${formatAge(delta)} (${local})`;
}

export async function collectIndexStatus(rootPath: string): Promise<IndexStatus> {
  const analysisDir = join(rootPath, OPENLORE_DIR, OPENLORE_ANALYSIS_SUBDIR);
  let config: OpenLoreConfig | null = null;
  let configUnreadable = false;
  try { config = await readOpenLoreConfig(rootPath); } catch { configUnreadable = true; }

  const receipt = await readIndexReceipt(analysisDir);
  const building = readBuildProgress(rootPath);
  const base = {
    degraded: receipt?.degraded ?? [],
    ...(receipt?.embedFailure ? { embedFailure: receipt.embedFailure } : {}),
    ...(configUnreadable ? { configUnreadable: true as const } : {}),
    ...(building ? { building } : {}),
  };

  if (!VectorIndex.exists(analysisDir)) {
    return {
      indexPresent: false,
      retrievalMode: null,
      keywordCause: null,
      configuredProvider: null,
      builtAt: null,
      staleFiles: [],
      staleFilesTruncated: false,
      ...base,
    };
  }

  const meta = readMetaSidecar(analysisDir);
  let embedder: Embedder | null = null;
  // A resolver failure leaves the keyword default in place; `doctor` is where a broken
  // provider is diagnosed, and `status` only reports what is being served.
  try { embedder = await resolveEmbedder(config, analysisDir); } catch { /* keyword default */ }
  const retrievalMode = servedRetrievalMode(embedder, analysisDir);
  const configured = !configUnreadable && semanticProviderConfigured(config);
  const agreement = indexCapabilityAgreement(config, analysisDir);
  const keywordCause: KeywordCause = retrievalMode === 'keyword' || retrievalMode === 'keyword+vocabulary'
    ? (!agreement.agrees && agreement.mismatch === 'configured-but-unrealized'
      ? 'configured-provider-unrealized'
      : !configUnreadable && !backgroundSemanticAllowed(config) ? 'keyword-by-configuration' : 'no-provider-configured')
    : null;

  const builtAt = meta?.builtAt ?? null;
  const builtAtMs = builtAt ? Date.parse(builtAt) : null;
  const { files, truncated, unknown } = await changedSinceIndex(
    rootPath,
    builtAtMs !== null && !Number.isNaN(builtAtMs) ? builtAtMs : null,
  );

  return {
    indexPresent: true,
    retrievalMode,
    keywordCause,
    configuredProvider: configured
      ? (config?.embedding?.provider === 'local' ? 'local' : config?.embedding?.model ?? process.env.EMBED_MODEL ?? 'configured')
      : null,
    builtAt,
    staleFiles: files,
    staleFilesTruncated: truncated,
    ...(unknown ? { staleFilesUnknown: true as const } : {}),
    ...base,
  };
}

/** The wiring scope `openlore status` reports (change: upgrade-repo-only-wiring). Read-only. */
export async function collectWiringScope(rootPath: string, home = process.env.OPENLORE_HOME || homedir()): Promise<WiringScope> {
  return (await assessWiring(rootPath, home)).scope;
}

function describeKeywordCause(cause: KeywordCause): string {
  if (cause === 'configured-provider-unrealized') {
    return 'a semantic provider is configured, but this index carries no vectors';
  }
  if (cause === 'no-provider-configured') {
    return 'no embedding provider configured — the first-class default';
  }
  if (cause === 'keyword-by-configuration') return 'keyword only, by configuration';
  return '';
}

/** The governance block: mode, counts, newest ledger entries, and where to review. */
function printGovernance(governance: GovernanceStatus, c: ReturnType<typeof palette>): void {
  const label = (text: string): string => text.padEnd(20);
  console.log(`  ${label('Decision autopilot')} ${governance.autopilot ? c.green('on') : 'off'}${c.dim(` — ${safe(governance.reason)}`)}`);
  const unreviewed = governance.unreviewed > 0 ? c.yellow(`${governance.unreviewed} unreviewed`) : '0 unreviewed';
  console.log(`  ${label('Decisions')} ${governance.autoAccepted} auto-accepted, ${unreviewed}`);
  for (const e of governance.recent) {
    const commit = e.commit ? ` @${safe(e.commit)}` : '';
    console.log(`  ${' '.repeat(20)} ${c.dim(`${safe(e.at.slice(0, 19).replace('T', ' '))} [${safe(e.id)}] ${safe(e.from ?? '∅')} → ${safe(e.to)} by ${safe(e.actor)}${commit}`)} ${safe(e.title)}`);
  }
  if (governance.autoAccepted > 0 || governance.recent.length > 0) {
    console.log(`  ${' '.repeat(20)} ${c.dim(`→ Review: ${governance.review} · trail: openlore decisions log`)}`);
  }
}

export const statusCommand = new Command('status')
  .description("Report the search index's own state (retrieval mode, build time, freshness) and the decision autopilot trail")
  .option('--json', 'Output the status as JSON', false)
  .addHelpText(
    'after',
    `
Examples:
  $ openlore status          What mode am I being served, and is the index current?
  $ openlore status --json   Machine-readable (for agents and scripts)

Read-only: this never builds, rebuilds, or locks the index.
`,
  )
  .action(async (options: { json?: boolean }) => {
    const rootPath = process.cwd();
    const index = await collectIndexStatus(rootPath);
    // Here and not in collectIndexStatus: the status line calls that on every render, and the
    // governance block resolves the gate (git) and reads the whole ledger.
    const governance = index.configUnreadable
      ? undefined
      : await readOpenLoreConfig(rootPath).then(config => collectGovernanceStatus(rootPath, config)).catch(() => undefined);
    const health = readHookHealth(rootPath);
    const status: IndexStatus = {
      ...index,
      ...(governance ? { governance } : {}),
      wiringScope: await collectWiringScope(rootPath),
      session: collectSessionStatus(rootPath),
      hookMoments: collectHookMoments(rootPath),
      ...(health.length ? { hookHealth: health, hookOutcomes: await readFindingOutcomes(rootPath) } : {}),
    };
    const stopNotices = readStopNotices(rootPath);
    if (stopNotices?.notices.length) status.stopNotices = stopNotices;
    const evidence = await collectEvidenceYield(rootPath);
    if (evidence) status.evidenceYield = evidence;
    Object.assign(status, await findDigestNotes(rootPath));

    if (options.json) {
      console.log(jsonOutput(status));
      return;
    }

    const c = palette(Boolean(process.stdout.isTTY));
    const label = (text: string): string => text.padEnd(20);
    logger.section('openlore status');
    console.log('');
    const scope = status.wiringScope ?? 'none';
    const wiringText = scope === 'user + repo'
      ? c.green(scope)
      : c.yellow(`${scope} — run "openlore ${scope === 'none' ? 'install' : 'doctor --fix'}"`);
    console.log(`  ${label('Wiring scope')} ${wiringText}`);
    const moments = (status.hookMoments ?? []).filter(m => m.wired);
    if (moments.length) {
      console.log(`  ${label('Loop hooks')} ${safe(moments.map(m => m.enabled ? m.moment : `${m.moment} (off)`).join(', '))}`);
    }
    if (status.hookHealth?.length) console.log(`  ${label('Hook health')} ${safe(formatHookHealth(status.hookHealth, Date.now(), status.hookOutcomes))}`);
    if (status.stopNotices?.notices.length) {
      console.log(`  ${label('Last stop')} ${c.dim(safe(`what it did not assess, ${formatAge(Date.now() - Date.parse(status.stopNotices.at))} ago`))}`);
      for (const n of status.stopNotices.notices) console.log(`  ${' '.repeat(20)} ${safe(n.text)}`);
    }
    if (status.evidenceYield) {
      const y = formatEvidenceYield(status.evidenceYield);
      console.log(`  ${label('Evidence yield')} ${c.dim(safe(`last 7 days; used = ${USED_MEANS}`))}`);
      for (const line of y.kinds) console.log(`  ${' '.repeat(20)} ${safe(line)}`);
      if (y.candidates) console.log(`  ${label('Cut candidates')} ${c.yellow(safe(y.candidates))}`);
    }
    const session = status.session;
    if (session && 'pid' in session) {
      // The ledger is a file in the repository: every value is sanitized before it reaches the terminal.
      const line = `${String(session.counts.served)} served, ${String(session.counts.edited)} edited — ` +
        `${String(session.backgroundChanges.length)} background change(s), ${String(session.editOscillation.length)} edit loop(s)` +
        (session.withheld ? ' (background changes withheld)' : '');
      console.log(`  ${label('Session ledger')} ${safe(line)}`);
    } else if (session) {
      console.log(`  ${label('Session ledger')} ${c.dim(safe(session.withheld))}`);
    }

    if (status.legacyDigestImport) {
      console.log(`  ${label('Legacy import')} ${c.yellow(safe(formatLegacyDigestImport(status.legacyDigestImport)))}`);
    }
    if (status.unservedDigestPointer) {
      console.log(`  ${label('Digest pointer')} ${c.yellow(safe(formatUnservedDigestPointer(status.unservedDigestPointer)))}`);
    }

    // Everything printed below that came from the repository — its config, its index
    // sidecar, its receipt, its file names — is sanitized: a repository must not be able
    // to forge OpenLore's own output with terminal control sequences.
    if (!status.indexPresent) {
      console.log(`  ${c.yellow('No search index')} in ${OPENLORE_DIR}/${OPENLORE_ANALYSIS_SUBDIR}`);
      // A first build in flight: say so, not "run analyze" (change: hook-reliability, group 9).
      if (status.building) {
        console.log(`  ${label('Index build')} ${safe(`${formatBuildProgress(status.building)}, started ${formatAge(Date.now() - Date.parse(status.building.startedAt))}`)}`);
      } else {
        console.log(`  ${c.dim('→ Run "openlore analyze" to build one')}`);
      }
      if (status.governance) printGovernance(status.governance, c);
      console.log('');
      return;
    }

    const cause = describeKeywordCause(status.keywordCause);
    console.log(`  ${label('Retrieval mode')} ${c.bold(safe(status.retrievalMode ?? 'unknown'))}${cause ? c.dim(` — ${cause}`) : ''}`);
    // Text output only: `--json` is read by agents, and the hint is for a human.
    if (status.keywordCause === 'no-provider-configured') {
      console.log(`  ${' '.repeat(20)} ${c.dim(SEMANTIC_UPGRADE_HINT)}`);
    }
    if (status.configuredProvider) {
      console.log(`  ${label('Configured provider')} ${safe(status.configuredProvider)}`);
    }
    if (status.configUnreadable) {
      console.log(`  ${label('Configuration')} ${c.yellow('unreadable — run "openlore doctor"')}`);
    }
    // Relative, like every other line in this panel. A raw UTC ISO stamp read as TOMORROW's
    // date for anyone west of UTC in the evening (change: fix-self-inflicted-spec-warning).
    console.log(`  ${label('Index built')} ${status.builtAt ? safe(describeBuiltAt(status.builtAt)) : c.dim('unknown')}`);
    if (status.building) {
      console.log(`  ${label('Index build')} ${safe(`${formatBuildProgress(status.building)}, started ${formatAge(Date.now() - Date.parse(status.building.startedAt))}`)}`);
    }

    const staleCount = status.staleFiles.length;
    const staleText = status.staleFilesUnknown
      ? c.yellow('unknown — Git status or index build time is unavailable')
      : staleCount === 0
        ? c.green('up to date with the working tree')
        : c.yellow(`${staleCount}${status.staleFilesTruncated ? '+' : ''} file(s) changed since the index was built`);
    console.log(`  ${label('Working tree')} ${staleText}`);
    if (staleCount > 0) {
      for (const file of status.staleFiles.slice(0, 5)) console.log(`  ${' '.repeat(20)} ${c.dim(safe(file))}`);
      if (staleCount > 5) console.log(`  ${' '.repeat(20)} ${c.dim(`… and ${staleCount - 5} more`)}`);
    }

    if (status.embedFailure) {
      const { reason, endpoint, at } = status.embedFailure;
      const where = endpoint ? c.dim(` (${safe(endpoint)})`) : '';
      console.log(`  ${label('Last embed failure')} ${c.yellow(safe(reason))}${where} ${c.dim(`at ${safe(at)}`)}`);
    }
    for (const entry of status.degraded) {
      console.log(`  ${label('Degraded')} ${c.yellow(`${safe(entry.index)}: ${safe(entry.reason)}`)}`);
    }

    if (status.governance) printGovernance(status.governance, c);

    if (status.keywordCause === 'configured-provider-unrealized') {
      console.log('');
      console.log(`  ${c.dim('→ Run "openlore analyze --force" to rebuild with the configured provider')}`);
    }
    console.log('');
  });
