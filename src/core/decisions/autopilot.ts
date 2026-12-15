/**
 * Decision autopilot mode and its visible trail
 * (change: default-decision-autopilot-with-visible-trace).
 *
 * One resolver for "is autopilot on here, and why", read by every surface that
 * acts on or reports the mode. An absent `governance.autopilot` means ON, except
 * where a human wired a blocking decisions gate (the explicit `openlore install`
 * path) — there it keeps meaning blocking review, today's rule.
 *
 * Kept dependency-light (heavier modules load lazily): the Pi footer imports the
 * unreviewed count from here into the Pi host process.
 */

import { readFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { readArtifactBytesBounded } from '../../utils/bounded-artifact-read.js';
import {
  DECISIONS_PENDING_FILE,
  OPENLORE_CONFIG_REL_PATH,
  OPENLORE_DECISIONS_SUBDIR,
  OPENLORE_DIR,
} from '../../constants.js';
import { confinedAtomicWriteFile, safeJoin } from '../../utils/path-confinement.js';
import type { OpenLoreConfig } from '../../types/index.js';
import type { LedgerEntry } from './ledger.js';

/** The marker line the decisions pre-commit hook carries. */
export const DECISIONS_HOOK_MARKER = '# openlore-decisions-hook';

/** Where a human reviews what autopilot accepted. */
export const DECISIONS_REVIEW_COMMAND = 'openlore decisions review';

export interface AutopilotMode {
  autopilot: boolean;
  /** Why, in words a user can act on. */
  reason: string;
  source: 'config-on' | 'config-off' | 'main-checkout' | 'no-config' | 'blocking-gate' | 'unset';
}

/**
 * Does this repository carry an OpenLore decisions commit gate?
 * (change: unify-onboarding-entrypoint)
 */
export async function hasOpenLoreCommitGate(rootPath: string): Promise<boolean> {
  try {
    // Lazy: git-hooks reaches node:child_process, which several suites mock partially.
    const { resolveGitHookTarget } = await import('../../cli/git-hooks.js');
    const { hookPath, manager } = await resolveGitHookTarget(rootPath, 'pre-commit');
    if (manager === 'unconfined') return false; // outside the repository: not a gate of ours
    return (await readFile(hookPath, 'utf-8')).includes(DECISIONS_HOOK_MARKER);
  } catch {
    return false; // no hook, or unreadable — either way, no gate we must preserve
  }
}

/** Read a small git metadata file, or undefined. Bounded: these paths are repository-controlled. */
async function readSmallFile(path: string): Promise<string | undefined> {
  const read = await readArtifactBytesBounded(path, 64 * 1024).catch(() => undefined);
  return read?.state === 'ok' ? read.bytes.toString('utf8').trim() : undefined;
}

/**
 * The main checkout of the repository `rootPath` is a linked worktree of, or undefined when it is
 * not one. Read from git's own files (`.git` names the worktree's git dir, whose `commondir` names
 * the shared one), so no git process starts.
 */
async function mainCheckoutOf(rootPath: string): Promise<string | undefined> {
  const pointer = await readSmallFile(join(rootPath, '.git'));
  const gitDir = pointer?.match(/^gitdir:[ \t]*(.+)$/m)?.[1];
  if (!gitDir) return undefined;
  const worktreeGitDir = isAbsolute(gitDir) ? gitDir : resolve(rootPath, gitDir);
  const common = await readSmallFile(join(worktreeGitDir, 'commondir'));
  if (!common) return undefined;
  const commonDir = isAbsolute(common) ? common : resolve(worktreeGitDir, common);
  return basename(commonDir) === '.git' ? dirname(commonDir) : undefined;
}

/**
 * The main checkout's `governance.autopilot` for a linked worktree. Governance is a choice about the
 * repository, and the commit gate lives in the hooks every worktree shares, while
 * `.openlore/config.json` is per checkout: without this, a worktree created after the user chose
 * autopilot in the main checkout got a fresh config and a blocking gate.
 */
async function mainCheckoutAutopilot(rootPath: string): Promise<{ value: boolean; checkout: string } | undefined> {
  const checkout = await mainCheckoutOf(rootPath);
  if (!checkout || resolve(checkout) === resolve(rootPath)) return undefined;
  const raw = await readSmallFile(join(checkout, OPENLORE_CONFIG_REL_PATH));
  try {
    const value = raw ? (JSON.parse(raw) as Pick<OpenLoreConfig, 'governance'>).governance?.autopilot : undefined;
    return typeof value === 'boolean' ? { value, checkout } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Resolve the autopilot mode. `gateRunning` is set by the gate itself: a gate run
 * (hook or CI `decisions --gate`) is evidence of an explicit gate, so an absent key
 * keeps meaning blocking review there, exactly as before.
 */
export async function resolveAutopilotMode(
  rootPath: string,
  config: Pick<OpenLoreConfig, 'governance'> | null | undefined,
  opts: { gateRunning?: boolean } = {},
): Promise<AutopilotMode> {
  const configured = config?.governance?.autopilot;
  if (configured === true) {
    return { autopilot: true, reason: 'governance.autopilot is true — set it to false to require review', source: 'config-on' };
  }
  if (configured === false) {
    return { autopilot: false, reason: 'governance.autopilot is false — decisions wait for review', source: 'config-off' };
  }
  const inherited = await mainCheckoutAutopilot(rootPath);
  if (inherited) {
    return {
      autopilot: inherited.value,
      reason: `governance.autopilot is ${inherited.value} in the main checkout (${inherited.checkout})`,
      source: 'main-checkout',
    };
  }
  if (!config) {
    // NON-BLOCKING, deliberately. Governance is advisory evidence and never blocks by default
    // (openspec/specs/overview — the deterministic-substrate north star), and "blocking" is a
    // SETTING: a gate with nowhere to read that setting from cannot have been configured to
    // block. Returning `false` here made the absence of a file the strictest posture on the
    // machine, which is how `openlore install --no-analyze` (no init, so no config) installed a
    // blocking gate while printing "no commit is blocked by default", and how a fresh clone of a
    // repository whose `.openlore/` is gitignored inherited a blocking gate nobody chose. Opt in
    // with { "governance": { "autopilot": false } } (change: fix-install-never-blocks-by-default).
    //
    // Scoped to `gateRunning` on purpose. The question a GATE asks is "may I block this
    // commit", and the answer with no config is no. The question `record_decision` asks is
    // "may I auto-ACCEPT this decision", and the answer with no config stays no: an
    // unconfigured repository has no spec corpus to sync an accepted decision into, so
    // auto-accepting there would be a different and much wider change than unblocking a
    // commit. The reason names both facts, so a reader is never told only half of it.
    return {
      autopilot: !!opts.gateRunning,
      reason: 'no .openlore/config.json to configure a blocking gate in — the commit gate blocks nothing, '
        + 'and a recorded decision waits as a draft; run "openlore init" (then set '
        + 'governance.autopilot: false to require blocking review)',
      source: 'no-config',
    };
  }
  if (opts.gateRunning || (await hasOpenLoreCommitGate(rootPath))) {
    return {
      autopilot: false,
      reason: 'a blocking decisions gate is installed; set governance.autopilot: true to auto-accept',
      source: 'blocking-gate',
    };
  }
  // Absent means blocking review, as it always has: a gate OpenLore cannot see (a CI-only
  // `--gate`, a hook manager, a fresh clone with empty hooks) must not flip to auto-accept.
  //
  // That is safe as a DEFAULT only because every path that creates a repository's config records
  // `true` through `recordAutoInitAutopilot`, so an unconfigured repository reaches here with an
  // explicit value rather than an inference. For a long time that was true of one caller only —
  // the background auto-init — while `openlore init` and `openloreInit` created the config and
  // recorded nothing, so an `init`-only repository silently got blocking review (issue #878).
  // `autopilot-init-default.test.ts` drives each create path and fails if one stops recording.
  return {
    autopilot: false,
    reason: 'governance.autopilot is not set — decisions wait for review; set it to true to auto-accept',
    source: 'unset',
  };
}

/**
 * Record autopilot for a repository whose config background auto-init just created, so the
 * default is an explicit, visible choice. Leaves the config alone when it already chooses, when
 * this is a linked worktree whose main checkout chooses (it follows that), or when a blocking
 * decisions gate is installed. Returns whether it wrote. Never throws.
 */
export async function recordAutoInitAutopilot(rootPath: string): Promise<boolean> {
  try {
    const { readProjectOpenLoreConfig, writeOpenLoreConfig } = await import('../services/config-manager.js');
    const config = await readProjectOpenLoreConfig(rootPath);
    if (!config || typeof config.governance?.autopilot === 'boolean') return false;
    if (await mainCheckoutAutopilot(rootPath)) return false;
    if (await hasOpenLoreCommitGate(rootPath)) return false;
    await writeOpenLoreConfig(rootPath, { ...config, governance: { ...config.governance, autopilot: true } });
    return true;
  } catch {
    return false;
  }
}

/**
 * Unreviewed auto-accepted decisions, read straight from the store file. A cheap,
 * fail-soft read for the status line and the Pi footer: 0 when there is no store.
 */
export async function countUnreviewedDecisions(rootPath: string): Promise<number> {
  try {
    const path = safeJoin(resolve(rootPath), join(OPENLORE_DIR, OPENLORE_DECISIONS_SUBDIR, DECISIONS_PENDING_FILE));
    const store = JSON.parse(await readFile(path, 'utf-8')) as { decisions?: unknown };
    if (!Array.isArray(store.decisions)) return 0;
    return store.decisions.filter((d: { status?: unknown; humanReviewedAt?: unknown } | null) =>
      d?.status === 'auto-approved' && !d.humanReviewedAt).length;
  } catch {
    return 0;
  }
}

export interface GovernanceStatus {
  autopilot: boolean;
  reason: string;
  /** Decisions ever auto-accepted, from the ledger. */
  autoAccepted: number;
  /** Auto-accepted decisions no human has reviewed yet. */
  unreviewed: number;
  /** Newest ledger entries, newest first (at most 3). */
  recent: LedgerEntry[];
  review: string;
}

/** The governance block `openlore status` reports. Read-only. */
export async function collectGovernanceStatus(
  rootPath: string,
  config: Pick<OpenLoreConfig, 'governance'> | null | undefined,
): Promise<GovernanceStatus> {
  const { readLedger } = await import('./ledger.js');
  const [mode, ledger, unreviewed] = await Promise.all([
    resolveAutopilotMode(rootPath, config),
    readLedger(rootPath),
    countUnreviewedDecisions(rootPath),
  ]);
  return {
    autopilot: mode.autopilot,
    reason: mode.reason,
    autoAccepted: ledger.filter((e) => e.to === 'auto-approved').length,
    unreviewed,
    recent: ledger.slice(-3).reverse(),
    review: DECISIONS_REVIEW_COMMAND,
  };
}

const SESSION_CURSOR_FILE = 'decisions-session-cursor.json';

/**
 * Decisions auto-accepted since the previous session start, then advance the
 * cursor. Without a `.openlore/` directory nothing is written and nothing is new.
 */
export async function takeAutoAcceptsSinceLastSession(rootPath: string): Promise<LedgerEntry[]> {
  try {
    // The file, not only its directory: a committed link at the cursor must be neither read nor
    // written through.
    const cursorPath = safeJoin(resolve(rootPath), join(OPENLORE_DIR, 'runtime', SESSION_CURSOR_FILE));
    let since = 0;
    try {
      const parsed = Date.parse((JSON.parse(await readFile(cursorPath, 'utf-8')) as { at?: string }).at ?? '');
      if (!Number.isNaN(parsed)) since = parsed;
    } catch { /* first session: everything in the ledger is new */ }
    const { readLedger } = await import('./ledger.js');
    const fresh = (await readLedger(rootPath)).filter((e) => e.to === 'auto-approved' && Date.parse(e.at) > since);
    const { stat } = await import('node:fs/promises');
    if ((await stat(safeJoin(resolve(rootPath), OPENLORE_DIR))).isDirectory()) {
      await confinedAtomicWriteFile(resolve(rootPath), cursorPath, JSON.stringify({ at: new Date().toISOString() }) + '\n');
    }
    return fresh;
  } catch {
    return [];
  }
}
