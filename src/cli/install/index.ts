/**
 * `openlore install` — auto-configure popular agent surfaces so they call
 * `orient()` automatically.
 *
 * Dispatches to one or more adapters depending on `--agent` / detection,
 * supports `--dry-run`, `--force`, and `--uninstall`.
 */

import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { existsSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { Command } from 'commander';
import { logger } from '../../utils/logger.js';
import { buildManifest } from '../commands/setup.js';
import { FULL_PRESET, FULL_PRESET_ALIAS, LEAN_DEFAULT_PRESET } from '../../constants.js';
import { detect, ALL_AGENTS, type AgentName, type DetectedSurface } from './detect.js';
import type { Adapter, ApplyContext, ApplyResult, InstallScope, PlannedChange } from './adapters/types.js';
import { agentsMdAdapter } from './adapters/agents-md.js';
import { claudeCodeAdapter } from './adapters/claude-code.js';
import { cursorAdapter } from './adapters/cursor.js';
import { clineAdapter } from './adapters/cline.js';
import { continueAdapter } from './adapters/continue.js';
import { piAdapter } from './adapters/pi.js';
import { codexAdapter } from './adapters/codex.js';
import type { ProveEligibility } from '../../core/agent-eval/tasks.js';
import { presetToolNames } from '../../core/services/wired-preset.js';

const ADAPTERS: Record<AgentName, Adapter> = {
  'agents-md': agentsMdAdapter,
  'claude-code': claudeCodeAdapter,
  cursor: cursorAdapter,
  cline: clineAdapter,
  continue: continueAdapter,
  pi: piAdapter,
  codex: codexAdapter,
};

async function loadTemplate(): Promise<string> {
  // Template lives next to this file in the source tree, but at runtime we
  // resolve via the compiled dist path.
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(here, 'templates', 'agent-instructions.md'),
    // tsx / source-run fallback
    join(here, '..', '..', '..', 'src', 'cli', 'install', 'templates', 'agent-instructions.md'),
  ];
  for (const p of candidates) {
    try {
      return await readFile(p, 'utf8');
    } catch {
      /* try next */
    }
  }
  throw new Error(
    'openlore install: could not locate agent-instructions.md template (looked in dist + src)'
  );
}

/**
 * The managed instruction block for one wired preset (change: trim-standing-agent-instructions).
 *
 * The block is loaded on every turn, so it stays a few lines. It names the `orient` MCP tool
 * only when the wired surface exposes it (`tools === null` is the full surface); otherwise it
 * names the CLI form, which works on any preset. The last line names the surface, so the
 * block's fingerprint changes with the preset and a re-install with another preset rewrites it
 * (change: align-generated-guidance-with-installed-preset).
 */
export function renderInstructionBlock(
  template: string,
  preset: string,
  tools: ReadonlySet<string> | null,
  /** False for an agent OpenLore registers no MCP server for (Cline, a plain `AGENTS.md`). */
  mcp = true,
): string {
  const orient = mcp && (tools === null || tools.has('orient'))
    ? 'the `orient` tool (or `openlore orient "<task>"`)'
    : '`openlore orient "<task>"`';
  // LF on every platform, so a CRLF checkout writes the same block and the same fingerprint.
  const body = `${template.replace(/\r\n/g, '\n').trimEnd().replace('{{orient}}', orient)}\n`;
  // An agent with no OpenLore MCP server is not told about one: it uses the CLI (trust bar).
  return mcp
    ? `${body}Wired MCP surface: \`${preset}\`; \`openlore install --preset <name>\` changes it.\n`
    : `${body}These steps use the \`openlore\` CLI, which works whether or not an OpenLore MCP server is registered.\n`;
}

export interface InstallOptions {
  agent?: AgentName;
  /**
   * Explicit list of surfaces to wire (used by `openlore connect`'s multi-select).
   * Takes precedence over `agent` and over detection. Each is rooted at `cwd`.
   */
  agents?: AgentName[];
  /** MCP tool preset wired into the registered server (validated against TOOL_PRESETS). */
  preset?: string;
  /** Convenience full-surface selector (alias of `--preset full`), matching `openlore mcp --all-tools`. */
  allTools?: boolean;
  dryRun?: boolean;
  force?: boolean;
  uninstall?: boolean;
  cwd?: string;
  /**
   * After configuring agent surfaces, build the index so orient() works on the
   * very first session (init if needed, then analyze). Default true; set false
   * via `--no-analyze`. Skipped for --dry-run and --uninstall.
   */
  analyze?: boolean;
  /**
   * Confine wiring to the current repository — do NOT write the user-scope entries
   * that make every future repository reach OpenLore (change:
   * unify-onboarding-entrypoint). The escape hatch for users who want explicit
   * per-repo scope control; `--uninstall --repo-only` likewise leaves the user
   * scope alone.
   */
  repoOnly?: boolean;
  /**
   * Wire only the user scope: no repository file, git hook, or index is touched. The
   * remedy `doctor --fix` and `update` offer a repository wired before user scope
   * shipped (change: upgrade-repo-only-wiring).
   */
  userOnly?: boolean;
  /** User-scope root. Defaults to the user's home directory; a test seam, not a flag. */
  home?: string;
}

/**
 * Build the openlore index so the freshly-wired orient() returns results on the
 * user's first session instead of "No analysis found".
 *
 * - init: use the programmatic API (openloreInit), which is silent and returns
 *   created:false when config already exists. The init CLI command instead logs
 *   a scary "[error] Configuration exists. Use --force" on re-runs, which is
 *   misleading inside install where re-running is a clean no-op.
 * - analyze: drive the real CLI command — the searchable BM25 index orient reads
 *   is built by analyze's embed step, which only the CLI command runs. It reads
 *   process.cwd(), so we chdir into the target for the duration.
 *
 * Failures are non-fatal: the surfaces are already wired, so we warn and tell
 * the user to run analyze themselves rather than failing the whole install.
 */
export async function buildIndex(
  cwd: string,
  opts: { repair?: boolean; afterInit?: () => Promise<void> } = {},
): Promise<boolean> {
  const prevCwd = process.cwd();
  // analyze prints its own multi-line CLI output ("Next step: run generate",
  // etc.) via console.log — noise inside install. Capture it to stderr so
  // install shows its own concise summary; logger.error still surfaces.
  const origLog = console.log;
  const toStderr = (...args: unknown[]): void => {
    process.stderr.write(args.map(a => (typeof a === 'string' ? a : String(a))).join(' ') + '\n');
  };
  try {
    const { openloreInit } = await import('../../api/init.js');
    // Silent + idempotent: creates config if absent, no-ops (created:false) if present.
    await openloreInit({ rootPath: cwd });

    // Anything that writes into the analyzed corpus (the decisions guidance in CLAUDE.md and
    // AGENTS.md) must land BEFORE analyze fingerprints it, or the index is stale on arrival.
    await opts.afterInit?.();

    process.chdir(cwd);
    const { analyzeCommand } = await import('../commands/analyze.js');
    logger.discovery('Building search index (BM25; no network required)…');
    console.log = toStderr;
    // `--embedded`: install does the agent wiring (CLAUDE.md/.mcp.json/hooks) itself,
    // so analyze must NOT also print its agent-onboarding tips or the "run generate"
    // next-step — those contradict install's own output on the first-run path.
    // `--reanalyze` (background repair path): a mismatched/schema-reset index can have a
    // fingerprint that still matches source, so a plain analyze would skip the rebuild and
    // leave the index broken. `--reanalyze` guarantees the heal runs — and deliberately NOT
    // `--force`, which would additionally re-parse every file. What is broken here is the
    // STORE; the per-file extraction cache is keyed by content hash and is not implicated,
    // so re-parsing the repo would only make the most frequent repair path the slowest
    // (change: optimize-hash-keyed-analyze).
    // `analyzeCommand` is a module singleton that can be parsed more than once in a
    // process. Commander <13 RETAINED an option's value across parses, so a repair build
    // would leave `--reanalyze` set for every later cold-start build, silently defeating
    // the source-unchanged skip; Commander >=13 restores pre-parse state instead, which
    // fixes the leak but also DISCARDS anything set here before a second parse. Both lanes
    // are therefore driven by `analyzeArgs` below (the only mechanism both versions honor);
    // these two calls stay as the belt-and-braces guard for the first-parse case, where
    // they are still applied.
    analyzeCommand.setOptionValue('force', false);
    analyzeCommand.setOptionValue('reanalyze', opts.repair === true);
    const analyzeArgs = opts.repair ? ['--reanalyze', '--embedded'] : ['--embedded'];
    // `process.exitCode` BEFORE the call, so a value analyze set is distinguishable from one that
    // was already there (a warning from an earlier step).
    const exitCodeBefore = process.exitCode;
    await analyzeCommand.parseAsync(analyzeArgs, { from: 'user' });
    console.log = origLog;

    // analyze reports its own failures by SETTING `process.exitCode` and returning, not by
    // throwing — so `parseAsync` resolves and the `catch` below never runs. Claiming success here
    // meant a repository whose index had genuinely failed to build was told "Index built", after
    // which `orient` silently returned nothing. Observed on a read-only `.openlore/` and on a full
    // disk, where the error line and the success line printed one after the other.
    if (process.exitCode !== undefined && process.exitCode !== 0 && process.exitCode !== exitCodeBefore) {
      logger.warning('The index did NOT finish building — see the error above.');
      logger.info('Next step', 'Fix the cause, then run "openlore analyze" so orient() works');
      return false;
    } else {
      logger.success('Index built — orient() will return results in your next session.');
      return true;
    }
  } catch (err) {
    console.log = origLog;
    logger.warning(
      `Could not build the index automatically: ${(err as Error).message}`
    );
    logger.info('Next step', 'Run "openlore analyze" so orient() works in your next session');
    return false;
  } finally {
    console.log = origLog;
    process.chdir(prevCwd);
  }
}

/**
 * Where the user-scope footprint is written.
 *
 * Precedence: an explicit caller root, then `OPENLORE_HOME` (for sandboxes, CI
 * images, and containers whose real `$HOME` is not the profile to configure),
 * then the user's home directory.
 *
 * The test interlock is deliberate and load-bearing: under a test runner, writing
 * the user scope without an explicit root is a HARD ERROR rather than a silent
 * write into the developer's own `~/.claude.json`, `~/.claude/settings.json`, and
 * `~/.claude/CLAUDE.md`. That is not a hypothetical — it is what the first draft
 * of this change did, and no assertion in the suite would ever have noticed
 * (change: unify-onboarding-entrypoint).
 */
export function resolveUserScopeRoot(explicit?: string): string {
  if (explicit) return explicit;
  const configured = process.env.OPENLORE_HOME;
  if (configured) return configured;
  // Keyed on the test RUNNER, deliberately not on NODE_ENV: a devcontainer, CI
  // image, or Dockerfile that sets NODE_ENV=test and runs `openlore install` is a
  // real install, and refusing it there would be a crash, not a guardrail.
  if (process.env.VITEST) {
    throw new Error(
      'openlore install: refusing to write user-scope configuration into the real home directory '
      + 'from a test. Pass `home` to runInstall(), or set OPENLORE_HOME to a temporary directory.',
    );
  }
  return homedir();
}

/**
 * Wire the decisions commit gate in AUTOPILOT mode — one entrypoint, both faces.
 *
 * Autopilot means the gate records and syncs verified decisions and NEVER blocks a
 * commit (change: add-decision-autopilot). Blocking human review stays an explicit
 * opt-in, so a user who runs the one advertised command gains a decision trail and
 * loses nothing: the doctrine is advisory by default, blocking on request.
 *
 * Fail-soft in every direction. Not a git repository, no config yet, an explicit
 * `autopilot: false`, an unwritable hook path — each is a one-line note, never a
 * failed install (change: unify-onboarding-entrypoint).
 *
 * Returns the mode it ACTUALLY installed, not the mode it set out to install. The caller
 * prints the summary line from this value, so the summary cannot contradict the installed
 * state the way it did when `--no-analyze` installed a blocking gate under an unconditional
 * "no commit is blocked by default" (change: fix-install-never-blocks-by-default).
 */
export interface GovernanceGateOutcome {
  status: 'wired' | 'skipped';
  /** Whether the installed gate is non-blocking. Meaningless when `status` is `skipped`. */
  autopilot: boolean;
}

export async function wireGovernanceGate(cwd: string): Promise<GovernanceGateOutcome> {
  try {
    const { isGitRepository } = await import('../../core/drift/git-diff.js');
    if (!(await isGitRepository(cwd))) {
      logger.info('Decision trail', 'skipped — not a git repository, so there is no commit gate to wire');
      return { status: 'skipped', autopilot: true };
    }
    const { readProjectOpenLoreConfig, writeOpenLoreConfig } = await import('../../core/services/config-manager.js');
    const config = await readProjectOpenLoreConfig(cwd);
    // A missing config is not a reason to skip the HOOK — `openlore setup` never
    // runs `init` and has always installed it. Only the autopilot config write
    // needs a config to write into (change: unify-onboarding-entrypoint).
    // Autopilot is the mode for a gate this command is wiring for the FIRST time.
    //
    // An absent `autopilot` key means blocking review — that is what every gate
    // check reads — so writing `true` over it would silently downgrade a gate the
    // user already had, in a run they started for some unrelated reason (changing
    // `--preset`, say). A repository that already carries an OpenLore commit gate
    // keeps whatever mode it was configured with; only a repository with no gate
    // yet gets the non-blocking default (change: unify-onboarding-entrypoint).
    const { hasOpenLoreCommitGate } = await import('../commands/decisions.js');
    const alreadyGated = await hasOpenLoreCommitGate(cwd);
    // `governance.*` is read out of the CLONED repository's `.openlore/config.json`, so
    // the repository — not the operator — is choosing whether its own commit gate can
    // ever block. That is an advisory choice OpenLore honors, but it must be VISIBLE:
    // an operator who wires a gate is entitled to know the non-blocking mode came with
    // the checkout rather than from them. Once a gate is installed the note has been
    // shown (and a re-install may be reading back the value install itself wrote).
    if (config?.governance?.autopilot === true && !alreadyGated) {
      logger.info(
        'Decision trail',
        'this repository\'s .openlore/config.json requests autopilot — the gate records and syncs '
        + 'decisions but NEVER blocks a commit. That choice came from the repository, not from you; '
        + 'set { "governance": { "autopilot": false } } to require blocking review here.',
      );
    }
    if (config?.governance?.autopilot === false) {
      logger.info('Decision trail', 'governance.autopilot is explicitly false — installing the gate in blocking review mode, as configured');
    } else if (config && config.governance?.autopilot !== true) {
      if (alreadyGated) {
        logger.info(
          'Decision trail',
          'this repository already has an OpenLore commit gate — leaving it in blocking review mode. '
          + 'Set { "governance": { "autopilot": true } } to make it non-blocking.',
        );
      } else {
        await writeOpenLoreConfig(cwd, { ...config, governance: { ...config.governance, autopilot: true } });
      }
    } else if (!config) {
      // `--no-analyze` and `openlore setup` both reach here: no `init` ran, so there is no
      // config to RECORD the default in. The default itself does not depend on that file —
      // a gate with nowhere to read `governance.autopilot` from is non-blocking, because
      // blocking is a setting and nothing set it. Install deliberately does NOT create a
      // config here: writing one would be performing the `init` the user declined
      // (change: fix-install-never-blocks-by-default).
      logger.info(
        'Decision trail',
        'no .openlore/config.json to record the mode in, so the gate takes the non-blocking default: '
        + 'it records decisions and blocks no commit. Run "openlore init" and set '
        + '{ "governance": { "autopilot": false } } to require blocking review here.',
      );
    }
    // The ONE resolver every gate check reads, consulted on the config as it now stands and
    // with `gateRunning` set exactly as the hook will set it. Install's summary is printed
    // from this value rather than from a second, hand-rolled copy of the same rule — which is
    // how the summary came to contradict the gate (change: fix-install-never-blocks-by-default).
    const { resolveAutopilotMode } = await import('../../core/decisions/autopilot.js');
    const mode = await resolveAutopilotMode(cwd, await readProjectOpenLoreConfig(cwd), { gateRunning: true });
    const { resolveTrustedHookLauncher } = await import('../git-hooks.js');
    if (!(await resolveTrustedHookLauncher(cwd))) {
      // The hook installer would print a security-flavored ERROR here. On the
      // headline `openlore install` path — where the user asked for none of this —
      // that reads as a failure. It is a precondition, so state it as one.
      logger.info(
        'Decision trail',
        'skipped — OpenLore resolves inside this repository, and a commit gate must not execute '
        + 'code the repository can change. Install OpenLore globally, then re-run to wire it.',
      );
      return { status: 'skipped', autopilot: mode.autopilot };
    }
    const { installPreCommitHook } = await import('../commands/decisions.js');
    const exitCodeBefore = process.exitCode;
    // The installer REPORTS its own outcome. Inferring it from `process.exitCode`
    // was wrong in both directions: comparing against the prior value read a
    // genuine failure as success when something earlier had already failed, and
    // comparing against zero read a successful install as failed when an earlier
    // step (a failed index build, which now runs first) had set the code.
    const installed = await installPreCommitHook(cwd, { autopilot: mode.autopilot });
    if (!installed) {
      // A commit gate that could not be installed must not fail the whole install.
      process.exitCode = exitCodeBefore;
      logger.info('Decision trail', 'the commit gate could not be installed — see the message above; everything else is wired');
      return { status: 'skipped', autopilot: mode.autopilot };
    }
    return { status: 'wired', autopilot: mode.autopilot };
  } catch (error) {
    logger.info('Decision trail', `skipped — ${(error as Error).message}`);
    return { status: 'skipped', autopilot: true };
  }
}

/** Remove the decisions commit gate on `--uninstall`. Quiet when there is nothing to remove. */
export async function unwireGovernanceGate(cwd: string): Promise<void> {
  try {
    const { isGitRepository } = await import('../../core/drift/git-diff.js');
    if (!(await isGitRepository(cwd))) return;
    const { uninstallPreCommitHook } = await import('../commands/decisions.js');
    await uninstallPreCommitHook(cwd);
  } catch {
    // Never fail an uninstall over a hook we may not have installed.
  }
}

export interface SurfaceStatus {
  agent: AgentName;
  /** A marker for this agent was found in the project tree. */
  detected: boolean;
  /** OpenLore is already fully wired for this agent (a fresh apply would be a no-op). */
  connected: boolean;
  /** Does this agent have a user-scope surface OpenLore can wire? */
  supportsUserScope: boolean;
  /**
   * OpenLore's managed footprint is present at the USER scope, so every repository
   * reaches it (change: unify-onboarding-entrypoint). `false` for an agent with no
   * user scope.
   */
  userScope: boolean;
}

/**
 * Status of every supported surface for `openlore connect list`. "connected" is
 * computed by asking each adapter to plan a dry-run apply and checking that it
 * has nothing left to create or update — reusing the adapters' own logic instead
 * of duplicating per-agent file knowledge here.
 */
export async function surfaceStatus(cwd?: string, home?: string): Promise<SurfaceStatus[]> {
  const root = cwd ?? process.cwd();
  const detected = new Set((await detect(root)).map((s) => s.agent));
  const out: SurfaceStatus[] = [];
  for (const agent of ALL_AGENTS) {
    const adapter = ADAPTERS[agent];
    const connected = await adapter.isConnected(root);
    const supportsUserScope = adapter.supportsGlobal === true;
    let userScope = false;
    if (supportsUserScope) {
      // Never resolve (or fail on) a home directory for an agent that has no user
      // scope to report — and never let a status read throw.
      try {
        userScope = await adapter.isConnectedUserScope?.(resolveUserScopeRoot(home)) ?? false;
      } catch {
        userScope = false;
      }
    }
    out.push({ agent, detected: detected.has(agent), connected, supportsUserScope, userScope });
  }
  return out;
}

export async function runInstall(opts: InstallOptions): Promise<number> {
  const cwd = opts.cwd ?? process.cwd();
  const template = await loadTemplate();

  // Resolve the effective preset wired into the MCP server. `--all-tools` is the
  // convenience full-surface selector (matching `openlore mcp --all-tools`), and
  // the `all` alias is normalized to the canonical `full` so the wired arg in
  // .mcp.json is always the documented name — never two strings for one surface
  // (change: default-to-lean-tool-surface).
  const effectivePreset = opts.allTools
    ? FULL_PRESET
    : opts.preset === FULL_PRESET_ALIAS
      ? FULL_PRESET
      : opts.preset;

  // Validate the preset (only when given) against the real registry, without
  // pulling the heavy MCP module onto the common path. `full` is the opt-in
  // full-surface selector and is not an entry in TOOL_PRESETS (the full surface
  // is the registry itself), so accept it explicitly.
  if (effectivePreset && effectivePreset !== FULL_PRESET) {
    const { TOOL_PRESETS } = await import('../commands/mcp.js');
    if (!Object.hasOwn(TOOL_PRESETS, effectivePreset)) {
      logger.error(
        `Unknown --preset "${opts.preset}". Known presets: ${[...Object.keys(TOOL_PRESETS), FULL_PRESET].join(', ')}.`
      );
      return 2;
    }
  }

  if (opts.userOnly && opts.repoOnly) {
    logger.error('--user-only and --repo-only exclude each other.');
    return 2;
  }

  let surfaces: DetectedSurface[];
  if (opts.agents?.length) {
    const unknown = opts.agents.filter((a) => !ALL_AGENTS.includes(a));
    if (unknown.length) {
      logger.error(`Unknown agent surface(s) "${unknown.join(', ')}". Known: ${ALL_AGENTS.join(', ')}`);
      return 2;
    }
    surfaces = opts.agents.map((agent) => ({ agent, root: cwd, markers: ['(selected)'] }));
  } else if (opts.agent) {
    if (!ALL_AGENTS.includes(opts.agent)) {
      logger.error(`Unknown agent surface "${opts.agent}". Known: ${ALL_AGENTS.join(', ')}`);
      return 2;
    }
    surfaces = [{ agent: opts.agent, root: cwd, markers: ['(explicit --agent)'] }];
  } else {
    surfaces = await detect(cwd);
  }
  if (opts.userOnly) surfaces = [];

  logger.discovery(
    opts.userOnly
      ? `${opts.uninstall ? 'Uninstalling' : 'Installing'} the user scope only`
      : `${opts.uninstall ? 'Uninstalling' : 'Installing'} for ${surfaces.length} surface(s): ${surfaces
        .map((s) => s.agent)
        .join(', ')}`
  );

  let conflict = false;
  const allChanges: PlannedChange[] = [];
  const allWarnings: string[] = [];

  // The guidance block names the surface it was written for, so a reader can tell
  // which tools it assumes — and so the block's fingerprint changes when the
  // preset does, making a re-install with a different preset rewrite it rather
  // than leave stale instructions in place
  // (change: align-generated-guidance-with-installed-preset).
  const guidancePreset = effectivePreset ?? LEAN_DEFAULT_PRESET;
  const instructionTemplate = renderInstructionBlock(template, guidancePreset, await presetToolNames(guidancePreset));
  const cliOnlyTemplate = renderInstructionBlock(template, guidancePreset, null, false);

  // Adapters that de-duplicate against the user scope (Codex's proposal hook) must see it even
  // under --repo-only, which never WRITES there. Reading is fail-soft: no home, no de-duplication.
  const userScopeForReading = (): string => {
    try { return resolveUserScopeRoot(opts.home); } catch { return ''; }
  };
  const contextFor = (root: string, scope: InstallScope, adapter?: Adapter): ApplyContext => ({
    root,
    scope,
    userScopeRoot: home || userScopeForReading() || undefined,
    platform: process.platform,
    platformCommandRuntime: {
      nodeExecutable: process.execPath,
      npmExecPath: process.env.npm_execpath,
      pathValue: process.env.PATH,
      cwd: process.cwd(),
    },
    instructionTemplate: adapter?.registersMcp === false ? cliOnlyTemplate : instructionTemplate,
    dryRun: !!opts.dryRun,
    force: !!opts.force,
    preset: effectivePreset,
  });

  /**
   * Run one adapter in one scope.
   *
   * Returns whether the scope came through clean. Two rules, both learned from
   * adversarial review of this change (change: unify-onboarding-entrypoint):
   *
   * - A THROW in the USER scope is reported and contained. That scope writes into a
   *   home directory this process does not own — a `~/.claude` symlinked into a
   *   dotfiles repository is enough to make a confined write refuse — and an
   *   unhandled rejection there used to kill the whole command before the repo was
   *   wired or indexed. Nothing was written when it throws, so containment is safe.
   *   A throw in the REPO scope still propagates: a path-confinement refusal on the
   *   project the user is standing in must abort the command loudly, and the suite
   *   asserts exactly that.
   * - A CONFLICT (a hand-edited managed block, an unparseable managed file) fails
   *   the command only in the REPO scope. A user-scope conflict is machine-wide: if
   *   it were fatal, one hand-edit in `~/.claude/CLAUDE.md` would break
   *   `openlore install` in every repository on the machine, index included.
   */
  const runAdapter = async (adapter: Adapter, ctx: ApplyContext): Promise<boolean> => {
    let result: ApplyResult;
    try {
      result = opts.uninstall ? await adapter.uninstall(ctx) : await adapter.apply(ctx);
    } catch (error) {
      if (ctx.scope !== 'user') throw error;
      allWarnings.push(
        `${adapter.name} (user scope) could not be ${opts.uninstall ? 'removed' : 'wired'}: `
        + `${(error as Error).message}`,
      );
      return false;
    }
    // Tagged here, once, so every summary line can state its scope and absolute path.
    allChanges.push(...result.changes.map((change) => ({ ...change, scope: ctx.scope ?? 'repo' as const })));
    allWarnings.push(...result.warnings);
    if (result.conflict) {
      if (ctx.scope === 'user') {
        // Deliberately NOT "pass --force": most user-scope conflicts are refusals
        // (an unparseable file, a symlink, a concurrent write) that --force does not
        // and must not override. The adapter's own warning names the actual cause.
        allWarnings.push(`The user scope was left untouched — see the message(s) above.${opts.userOnly ? '' : ' This repository was still wired.'}`);
      } else {
        conflict = true;
      }
      return false;
    }
    return true;
  };

  // ── User scope first ───────────────────────────────────────────────────────
  // One install, every future repository (change: unify-onboarding-entrypoint).
  // Written BEFORE the repo pass so that a conflict in the user scope is visible
  // in the same summary; Claude Code resolves project scope over user scope, so
  // the repo entry written below still wins where both exist.
  //
  // The user-scope candidate set is CAPABILITY-driven, not detection-driven.
  //
  // Detection answers "which agents does this repository use", which is the right
  // question for the repo pass and the wrong one for the user pass: the promise is
  // "install once, and every repository you open works", and a repo that happens to
  // contain a `.cursor/` marker (which short-circuits the `~/.claude` fallback in
  // detect()) would silently not get it. An explicit `--agent` / `--agents` still
  // narrows both passes — including on uninstall, where honoring it matters more,
  // not less (change: unify-onboarding-entrypoint).
  const detectedAgents = [...new Set(surfaces.map(surface => surface.agent))];
  const explicitlySelected = opts.agents?.length ? opts.agents : opts.agent ? [opts.agent] : null;
  const userScopeCandidates = explicitlySelected ?? ALL_AGENTS;
  const globalAgents = userScopeCandidates.filter(agent => ADAPTERS[agent]?.supportsGlobal === true);
  const repoOnlyAgents = detectedAgents.filter(agent => ADAPTERS[agent].supportsGlobal !== true);
  let wiringUserScope = !opts.repoOnly && globalAgents.length > 0;
  // Resolved only when the user scope is actually written, so `--repo-only` never
  // consults (or fails on) a home directory it will not touch. A failure to resolve
  // it is contained for the same reason every other user-scope failure is: it must
  // not take the repository wiring down with it.
  let home = '';
  if (wiringUserScope) {
    try {
      home = resolveUserScopeRoot(opts.home);
    } catch (error) {
      allWarnings.push(`User-scope wiring skipped: ${(error as Error).message}`);
      wiringUserScope = false;
    }
  }
  let userScopeClean = wiringUserScope;
  if (wiringUserScope) {
    for (const agent of globalAgents) {
      const adapter = ADAPTERS[agent];
      if (!await runAdapter(adapter, contextFor(home, 'user', adapter))) {
        userScopeClean = false;
      }
    }
  }

  for (const surface of surfaces) {
    await runAdapter(ADAPTERS[surface.agent], contextFor(surface.root, 'repo', ADAPTERS[surface.agent]));
  }

  // The verdict comes BEFORE the summary. A conflict that is reachable on an otherwise
  // successful install — a `.mcp.json` someone else wired — printed "OpenLore install
  // complete.", then a "Wired surface" line claiming the guidance matches a preset no MCP
  // registration had been written for, and then "Install did not complete". Three conclusions,
  // two of them wrong (change: fix-install-conflict-verdict).
  printSummary(allChanges, allWarnings, !!opts.dryRun, !!opts.uninstall, conflict, cwd);
  if (conflict) {
    logger.error(
      'Install did not complete — the file(s) named above were left exactly as they are.'
    );
    return 1;
  }
  reportScopes({
    uninstall: !!opts.uninstall,
    dryRun: !!opts.dryRun,
    repoOnly: !!opts.repoOnly,
    attemptedUserScope: wiringUserScope,
    // Report what HAPPENED, not what was intended: a scope that refused or threw
    // must never be summarized as wired.
    wiredUserScope: wiringUserScope && userScopeClean,
    globalAgents,
    repoOnlyAgents,
    home,
  });

  if (!opts.uninstall) {
    logger.info(
      'Wired surface',
      `\`${guidancePreset}\` — the generated guidance prescribes only tools this preset exposes`
    );
  }

  // The decisions gate belongs to `openlore install`, not to any one agent
  // surface, so only a WHOLE-install removal takes it out. `connect remove cursor`
  // has nothing to do with git hooks, and used to delete a decisions gate the user
  // may have installed years ago through a different command entirely
  // (change: unify-onboarding-entrypoint).
  const removingEverything = opts.uninstall && !opts.agent && !opts.agents?.length && !opts.userOnly;
  if (!opts.dryRun && removingEverything) await unwireGovernanceGate(cwd);

  // One-command setup: build the index so orient() works on the first session.
  // Opt out with --no-analyze; never runs for dry-run or uninstall.
  // --user-only touches no repository, so it neither builds an index nor wires a gate.
  if (opts.userOnly) return wiringUserScope && userScopeClean ? 0 : 1;
  const shouldAnalyze = opts.analyze !== false && !opts.dryRun && !opts.uninstall;
  if (shouldAnalyze) {
    // AFTER init, which is what creates `.openlore/config.json` on a repository seeing
    // OpenLore for the first time — wiring the gate before it meant the headline flow always
    // reported "no config yet" and silently skipped the decision trail (change:
    // unify-onboarding-entrypoint). And BEFORE analyze: the gate appends decisions guidance to
    // CLAUDE.md / AGENTS.md, which the analysis fingerprints, so wiring it after the build left
    // a brand-new index stale and the next run re-analyzed an unchanged repository.
    let gateWired = false;
    const wireGate = async (): Promise<void> => {
      gateWired = true;
      reportGovernanceGate(await wireGovernanceGate(cwd));
    };
    const indexBuilt = await buildIndex(cwd, { afterInit: wireGate });
    if (!gateWired) await wireGate();
    if (indexBuilt) await printProveGuidance(cwd);
  } else if (!opts.dryRun && !opts.uninstall) {
    // `--no-analyze` skipped init, so there is no config to wire governance into.
    // Try anyway: a repository that already has one still gets its trail.
    reportGovernanceGate(await wireGovernanceGate(cwd));
    // --no-analyze skipped init too, so a bare "openlore analyze" would fail
    // ("Run openlore init first"). Advise a sequence that actually works.
    logger.info(
      'Next step',
      'Run "openlore init && openlore analyze" to build the index (or "openlore install" to do it in one step) so orient() works in your next session'
    );
  }

  return 0;
}

/**
 * Say, in one or two lines, which scopes were touched and which were not.
 *
 * The user-scope write is the behavior change people most need to see: it is what
 * makes every future repository work without another command, and it is what
 * `--repo-only` opts out of. An adapter with no user-scope surface is named as
 * per-repo-only — an honest note, never a failure (change:
 * unify-onboarding-entrypoint).
 */
function reportScopes(info: {
  uninstall: boolean;
  dryRun: boolean;
  repoOnly: boolean;
  attemptedUserScope: boolean;
  wiredUserScope: boolean;
  globalAgents: AgentName[];
  repoOnlyAgents: AgentName[];
  home: string;
}): void {
  const verb = info.dryRun ? 'would be' : 'was';
  if (info.wiredUserScope) {
    logger.info(
      'User scope',
      info.uninstall
        ? `OpenLore-managed ${info.globalAgents.join(', ')} entries under ${info.home} ${info.dryRun ? 'would be' : 'were'} removed`
        : `${info.globalAgents.join(', ')} ${verb} wired under ${info.home} — every git repository you open from now on reaches OpenLore, `
          + 'and builds its index in the background on first touch (opt out per repo with `"autoInit": false`)',
    );
    // Removal is symmetric with the install, which is exactly why it must be stated as loudly:
    // `openlore install --uninstall` run inside ONE repository unwires the user scope for ALL of
    // them. The install side has always said so ("every git repository you open from now on…");
    // the removal side said only "[did update] strip OpenLore entries from .claude.json", with no
    // path, no scope, and no consequence (change: fix-install-never-blocks-by-default).
    if (info.uninstall) {
      logger.warning(
        `This affects ALL repositories, not just this one: the user-scope entries under ${info.home} `
        + `${info.dryRun ? 'would be' : 'are'} gone, so every other repository on this machine stops `
        + 'reaching OpenLore until you run `openlore install` again. Use `--repo-only` to uninstall '
        + 'this repository and leave the user scope in place.',
      );
    }
  } else if (info.attemptedUserScope) {
    // Attempted and did not come through clean. Never claim it was wired.
    logger.warning(
      `User scope NOT ${info.uninstall ? 'removed' : 'wired'} under ${info.home} — see the message(s) above. `
      + 'Repositories you have not run install in will not reach OpenLore until this is resolved.',
    );
  } else if (info.repoOnly) {
    logger.info(
      'Repo scope only',
      info.uninstall
        ? '--repo-only: user-scope entries were left in place; only this repository was cleaned'
        : '--repo-only: no user-scope entry was written; only this repository is wired',
    );
  } else if (!info.uninstall) {
    // Only reachable when an explicit --agent named no user-scope-capable adapter.
    logger.info(
      'User scope',
      'not written — the selected agent(s) have no user-scope surface. '
      + 'Run "openlore install --agent claude-code" to wire it for every repository.',
    );
  }
  if (info.repoOnlyAgents.length > 0 && !info.uninstall) {
    logger.info(
      'Per-repo only',
      `${info.repoOnlyAgents.join(', ')} ${info.repoOnlyAgents.length === 1 ? 'has' : 'have'} no user-scope configuration surface — `
        + `${info.repoOnlyAgents.length === 1 ? 'it is' : 'they are'} wired for this repository only. Run "openlore install" in each repository you want them in.`,
    );
  }
}

/**
 * Report the decision trail using the mode the gate was ACTUALLY installed in.
 *
 * The non-blocking sentence used to be printed unconditionally, one line after the hook
 * installer had printed "Commits will be gated until decisions are approved" — two
 * conclusions, one of them false, about the same gate (change:
 * fix-install-never-blocks-by-default).
 */
export function reportGovernanceGate(outcome: GovernanceGateOutcome): void {
  if (outcome.status !== 'wired') return;
  if (outcome.autopilot) {
    logger.success('Decision trail on — architectural decisions are recorded and synced at commit; no commit is blocked by default.');
    return;
  }
  logger.warning(
    'Decision trail on in BLOCKING review mode — this repository sets governance.autopilot to false, '
    + 'so a commit with unreviewed decisions will fail. Set { "governance": { "autopilot": true } } in '
    + '.openlore/config.json for the non-blocking default, or commit with `git commit --no-verify`.',
  );
}

function printSummary(
  changes: PlannedChange[],
  warnings: string[],
  dryRun: boolean,
  uninstall: boolean,
  /** A refusal happened: the run is reported as incomplete, never as complete. */
  conflict = false,
  /** The repository, to name the skills `openlore setup` copied into it. */
  cwd?: string,
): void {
  const verb = dryRun ? 'would' : 'did';
  for (const c of changes) {
    const tag =
      c.kind === 'create'
        ? `[${verb} create]`
        : c.kind === 'update'
          ? `[${verb} update]`
          : c.kind === 'delete'
            ? `[${verb} delete]`
            : '[noop]';
    // A user-scope change is to a file outside this repository that every repository reads.
    // Name the absolute path so it can never be mistaken for the repo-local file of the same
    // name — a per-repo `--uninstall` reported stripping the GLOBAL `~/.claude.json` as a bare
    // "strip OpenLore entries from .claude.json" (change: fix-install-never-blocks-by-default).
    const line = c.scope === 'user' ? `${tag} ${c.summary} [user scope: ${c.path}]` : `${tag} ${c.summary}`;
    if (c.kind === 'noop') logger.discovery(line);
    else logger.success(line);
    if (dryRun && c.preview) {
      const indented = c.preview
        .split('\n')
        .map((l) => '    ' + l)
        .join('\n');
      process.stderr.write(indented + '\n');
    }
  }
  for (const w of warnings) logger.warning(w);
  if (conflict) {
    // Never "complete" when something was refused: the caller prints the reason next and
    // exits non-zero.
    logger.discovery(`OpenLore ${uninstall ? 'uninstall' : 'install'} incomplete — see below.`);
  } else if (dryRun) {
    logger.discovery('Dry run — no files were written.');
  } else if (!uninstall) {
    logger.success('OpenLore install complete.');
  } else {
    logger.success('OpenLore uninstall complete.');
    // Everything left behind, not just the one directory. `openspec/` and the `.gitignore`
    // line were both left in place silently, so `git status` came back dirty after an
    // uninstall that reported itself complete (change: fix-uninstall-leftovers).
    logger.info(
      'Kept data',
      'The ".openlore/" directory remains (index, decisions, and memories). From the repository '
      + 'root, remove it with `rm -rf -- ./.openlore/` if you no longer need that data.'
    );
    // Skills `openlore setup` copied may have been edited: kept, named, never deleted
    // (change: hook-reliability, task 8.4).
    const skills = cwd ? copiedSetupPaths(cwd) : [];
    if (skills.length) {
      logger.info(
        'Kept skills',
        `Copied by "openlore setup", possibly edited since: ${skills.join(', ')}. From the repository `
        + `root, remove them with \`rm -rf -- ${skills.map(p => `./${p}`).join(' ')}\` if you no longer need them.`,
      );
    }
    logger.info(
      'Also left in place',
      'The ".openlore/" line added to .gitignore, and your spec files (an "openspec/" directory, '
      + 'if the repository has one; install creates none) — both are yours to keep or remove. '
      + 'Neither is touched by uninstall, so `git status` may still show .gitignore as modified.'
    );
  }
}

/**
 * The paths `openlore setup` copied into this repository that still exist, relative to it: a skill's
 * directory, or a copied file. Read-only.
 */
export function copiedSetupPaths(cwd: string): string[] {
  const out = new Set<string>();
  for (const entries of Object.values(buildManifest(cwd))) {
    for (const { dest } of entries) {
      const rel = relative(cwd, dest);
      if (!rel || rel.startsWith('..') || isAbsolute(rel)) continue;
      const parts = rel.split(sep);
      const path = parts[0] === '_bmad' ? join(parts[0], parts[1] ?? '') : basename(dest) === 'SKILL.md' ? dirname(rel) : rel;
      if (existsSync(join(cwd, path))) out.add(path.split(sep).join('/'));
    }
  }
  return [...out].sort();
}

/** Render install's value-proof epilogue only after checking the built graph. */
export async function printProveGuidance(cwd: string): Promise<void> {
  const { loadProveEligibility } = await import('../commands/prove.js');
  let eligibility: Awaited<ReturnType<typeof loadProveEligibility>>;
  try {
    eligibility = await loadProveEligibility(cwd);
  } catch {
    return;
  }
  if (!eligibility) return;
  const guidance = formatProveGuidance(eligibility);
  logger.info(guidance.title, guidance.detail);
}

export function formatProveGuidance(eligibility: ProveEligibility): { title: string; detail: string } {
  if (eligibility.eligible) {
    return {
      title: 'Does it pay off?',
      detail: 'Run "openlore prove --estimate" for a no-API-key projection on this repo (or "openlore prove" for a measured pass).',
    };
  }
  return {
    title: 'Measured projection unavailable',
    detail: `${eligibility.eligibleFunctions} functions have ≥${eligibility.minCallers} callers; ` +
      `${eligibility.requiredEligibleFunctions} is required. Nothing is wrong with the installation — ` +
      'skip this projection for this repo, or run it on a larger repo.',
  };
}

export const installCommand = new Command('install')
  .description(
    'One-command setup: configure agent surfaces (Claude Code, Cursor, Cline, Continue, Pi, Codex, AGENTS.md) ' +
    'to call orient(), then build the index so orient works on your first session.'
  )
  .option('--agent <name>', 'Install only for a specific surface (claude-code, cursor, cline, continue, pi, codex, agents-md)')
  .option('--preset <name>', `Wire the registered MCP server to a tool preset (navigation, substrate, minimal, memory, verify, federation, coordination, or full). Default (no preset) wires the "${LEAN_DEFAULT_PRESET}" surface — the navigation core, prepare_spec_generation + prepare_spec_repair, and the governance reads recall + verify_claim + blast_radius; "navigation" is the lean navigate-only escape; pass "full" to wire the full surface (the prior default).`)
  .option('--all-tools', 'Wire the full surface (alias of --preset full). Matches `openlore mcp --all-tools`.')
  .option('--dry-run', 'Print the planned changes without writing any files', false)
  .option('--force', 'Overwrite OpenLore-managed blocks even if hand-edited', false)
  .option('--uninstall', 'Remove OpenLore-managed blocks and entries', false)
  .option(
    '--repo-only',
    'Wire only this repository — skip the user-scope entries that make every future repository reach OpenLore',
    false,
  )
  .option(
    '--user-only',
    'Wire only the user scope — leave this repository\'s files, git hooks, and index alone',
    false,
  )
  .option('--analyze', 'Build the index after configuring surfaces', true)
  .option('--no-analyze', 'Configure surfaces only; do not run init/analyze (run "openlore analyze" yourself later)')
  .addHelpText(
    'after',
    `
Examples:
  $ openlore install                 Detect agents, wire them up, build the index
  $ openlore install --agent claude-code
  $ openlore install --agent pi       Install the Pi extension (.pi/extensions/openlore.js)
  $ openlore install --no-analyze    Wire up surfaces only (skip index build)
  $ openlore install --dry-run       Preview changes without writing
  $ openlore install --repo-only     Wire this repository only (no user-scope entries)
  $ openlore install --user-only     Wire the user scope only (no repository files)
  $ openlore install --uninstall     Remove OpenLore-managed entries (both scopes)

Bare \`openlore install\` wires your USER scope as well as this repository: every
git repository you open afterwards reaches the OpenLore MCP server and builds its
index in the background on first touch. That background build never leaves a git
work tree, discloses itself once per repository, and is disabled per repository
with \`"autoInit": false\` in .openlore/config.json (or OPENLORE_NO_AUTO_ANALYZE=1).

Pi (pi.dev) loads a JS extension rather than MCP: the \`pi\` surface writes
\`.pi/extensions/openlore.js\`, which starts \`openlore serve\` on demand and injects
context itself. \`pi install npm:openlore\` and \`openlore setup --tools pi --global\`
(all projects, ~/.pi) are the equivalent host-side and global routes.

After install, orient() is available immediately — the configured MCP server
(\`openlore mcp\`) starts automatically when your agent launches, and the index
stays fresh as you edit (disable the file watcher with \`openlore mcp --no-watch-auto\`).
`
  )
  .action(async (opts: InstallOptions) => {
    const code = await runInstall(opts);
    if (code !== 0) process.exit(code);
  });
