/**
 * `openlore update` — upgrade openlore to the latest published version
 * (change: add-zero-interaction-onboarding).
 *
 * The explicit companion to the passive update notifier. It detects HOW openlore
 * was installed (Homebrew / global npm / npx) and runs the correct upgrade, or
 * with --check just reports whether a newer version exists. Deterministic, no
 * LLM. The only network call is the npm dist-tag lookup (shared with the
 * notifier), and it fails soft.
 */

import { Command } from 'commander';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { logger } from '../../utils/logger.js';
import { hideConsoleWindow } from '../../utils/console-window.js';
import {
  formatPlatformCommand,
  resolvePlatformCommand,
  type PlatformCommandRuntime,
} from '../../utils/platform-command.js';
import { fetchLatestVersion, isNewer } from '../../core/services/update-notifier.js';
import { execFileGit as execFileAsync, spawnGit as spawn } from '../../utils/git-exec.js';
import { assessWiring } from '../install/wiring-scope.js';

const require = createRequire(import.meta.url);

export type InstallMethod = 'homebrew' | 'npm-global' | 'npm-local' | 'npx' | 'unknown';

/**
 * Deterministic local evidence used to tell a global npm install apart from a
 * project-local one — the one distinction the module path alone cannot make
 * (a Windows global prefix and a project's `node_modules/openlore/` are
 * path-shaped alike). Every field is gathered from a local command or file read;
 * absent fields mean "no evidence", never "false".
 */
export interface InstallEvidence {
  /** Global `node_modules` root(s) from `npm root -g` (normalized). */
  npmGlobalRoots?: string[];
  /** True iff the project enclosing this install declares an `openlore` dependency. */
  declaredAsProjectDependency?: boolean;
}

/** Lowercase and collapse both path separators so Windows paths match POSIX ones. */
function normalizePath(p: string): string {
  return p.replace(/\\/g, '/').toLowerCase();
}

/**
 * Infer how the running openlore was installed from the executing module path
 * plus deterministic local evidence. Pure function of its inputs so it is
 * unit-testable; the impure evidence gathering lives in `gatherInstallEvidence`.
 *
 * Global-vs-local is decided by evidence, not a substring guess: a path under a
 * proven `npm root -g` (or a POSIX `lib/node_modules` global prefix) is global; a
 * `node_modules/openlore/` whose enclosing project declares the dependency is
 * local. Contradictory or absent evidence yields `'unknown'` — the command then
 * defers to the human rather than mutating the wrong install.
 */
export function detectInstallMethod(
  modulePath: string,
  evidence: InstallEvidence = {}
): InstallMethod {
  const p = normalizePath(modulePath);
  // Only the Cellar (or its stable `opt/<formula>/libexec` alias) is a Homebrew formula
  // install. The prefix alone is not: a Homebrew node puts `npm i -g` packages under
  // `<prefix>/lib/node_modules`.
  if (p.includes('/cellar/') || p.includes('/opt/openlore/libexec/')) return 'homebrew';
  // npx caches under .../_npx/<hash>/node_modules/... (npm) — transient, auto-floats.
  if (p.includes('/_npx/') || p.includes('/npm-cache/_npx/')) return 'npx';

  // A POSIX global npm prefix always nests the package under `lib/node_modules`;
  // a proven `npm root -g` covers every platform (incl. the Windows prefix, which
  // has no `lib/` segment and so is indistinguishable from a project by path alone).
  const underGlobalRoot = (evidence.npmGlobalRoots ?? []).some(
    (root) => root && p.startsWith(normalizePath(root))
  );
  const looksGlobal = underGlobalRoot || p.includes('/lib/node_modules/');
  const looksLocal = evidence.declaredAsProjectDependency === true;

  // Contradictory evidence is disclosed, never guessed.
  if (looksGlobal && looksLocal) return 'unknown';
  if (looksGlobal) return 'npm-global';
  if (looksLocal) return 'npm-local';
  return 'unknown';
}

/**
 * Derive the project root that ENCLOSES this install (the directory containing
 * `node_modules/openlore/`) and report whether its `package.json` declares an
 * `openlore` dependency. Anchored to the install location, not `cwd`, so a global
 * openlore run inside a project that also depends on it locally is not misread as
 * local. Fail-soft: any read/parse problem is "no evidence".
 */
function enclosingProjectDeclaresOpenlore(modulePath: string): boolean {
  const norm = modulePath.replace(/\\/g, '/');
  const marker = '/node_modules/openlore/';
  const idx = norm.toLowerCase().indexOf(marker);
  if (idx < 0) return false;
  const projectRoot = norm.slice(0, idx);
  const pkgPath = `${projectRoot}/package.json`;
  try {
    if (!existsSync(pkgPath)) return false;
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as Record<string, unknown>;
    for (const field of [
      'dependencies',
      'devDependencies',
      'optionalDependencies',
      'peerDependencies',
    ]) {
      const deps = pkg[field];
      if (deps && typeof deps === 'object' && 'openlore' in (deps as Record<string, unknown>)) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

/** The global `node_modules` root reported by `npm root -g` ([] if npm is absent/slow). */
async function queryNpmGlobalRoots(
  platform: NodeJS.Platform,
  runtime: PlatformCommandRuntime,
): Promise<string[]> {
  try {
    const invocation = resolvePlatformCommand('npm', ['root', '-g'], platform, runtime);
    const { stdout } = await execFileAsync(invocation.command, invocation.args, {
      timeout: 3000,
      windowsHide: true,
    });
    const line = stdout.trim();
    return line ? [line] : [];
  } catch {
    // npm missing, offline, or timed out — the evidence is simply absent.
    return [];
  }
}

/**
 * Gather the deterministic local evidence `detectInstallMethod` needs. Impure
 * (one local subprocess + one file read), fail-soft, no network.
 */
export async function gatherInstallEvidence(
  modulePath: string,
  platform: NodeJS.Platform = process.platform,
  runtime: PlatformCommandRuntime = {},
): Promise<InstallEvidence> {
  return {
    npmGlobalRoots: await queryNpmGlobalRoots(platform, runtime),
    declaredAsProjectDependency: enclosingProjectDeclaresOpenlore(modulePath),
  };
}

/**
 * The shell command that upgrades each install method (null = nothing to run).
 * `npm-local` returns the per-project command, but `runUpdate` only PRINTS it —
 * a local dependency is never mutated for the user.
 */
export function upgradeCommandFor(
  method: InstallMethod,
  platform: NodeJS.Platform = process.platform,
  runtime: PlatformCommandRuntime = {},
): { cmd: string; args: string[] } | null {
  let command: { command: string; args: string[] } | null;
  switch (method) {
    case 'homebrew':
      command = resolvePlatformCommand('brew', ['upgrade', 'openlore'], platform, runtime);
      break;
    case 'npm-global':
      command = resolvePlatformCommand('npm', ['install', '-g', 'openlore@latest'], platform, runtime);
      break;
    case 'npm-local':
      command = resolvePlatformCommand('npm', ['install', 'openlore@latest'], platform, runtime);
      break;
    default:
      command = null;
  }
  return command ? { cmd: command.command, args: command.args } : null;
}

/**
 * The version `openlore` on PATH reports, or null when it cannot be read. On Windows
 * the PATH entry is a `.cmd` shim that cannot be executed without a shell, so the
 * answer there is always null (unverified), never a guess.
 */
async function versionOnPath(platform: NodeJS.Platform): Promise<string | null> {
  if (platform === 'win32') return null;
  try {
    const { stdout } = await execFileAsync('openlore', ['--version'], {
      timeout: 10_000,
      windowsHide: true,
    });
    return /\d+\.\d+\.\d+[^\s]*/.exec(stdout)?.[0] ?? null;
  } catch {
    return null;
  }
}

function runCommand(cmd: string, args: string[]): Promise<number> {
  return new Promise((resolve) => {
    try {
      const child = spawn(cmd, args, { stdio: 'inherit', windowsHide: hideConsoleWindow() });
      child.on('error', () => resolve(127));
      child.on('close', (code) => resolve(code ?? 1));
    } catch {
      resolve(127); // No safe external executable is the same unavailable-command result.
    }
  });
}

/**
 * The plain, hand-typable upgrade command for each install method.
 *
 * These are the package-manager invocations, NOT the resolved absolute-path form. The resolved
 * form exists so OpenLore can SPAWN an upgrade without a shell; as an INSTRUCTION on Windows
 * it is unusable, because its first token is a quoted path and PowerShell parses a statement
 * that starts with `"` in expression mode — the line becomes a string literal and the next
 * token is a syntax error, rather than a command. (`&` would invoke it, but telling a user to
 * paste a call operator is worse than telling them the command they actually meant.) The same
 * strings already back the "could not determine how openlore was installed" message below.
 */
const PLAIN_UPGRADE_INSTRUCTION: Record<InstallMethod, string> = {
  homebrew: 'brew upgrade openlore',
  'npm-global': 'npm install -g openlore@latest',
  'npm-local': 'npm install openlore@latest',
  npx: 'npx --yes openlore@latest',
  unknown: 'npm install -g openlore@latest',
};

/**
 * The command to SHOW the user for `method`.
 *
 * `update` only ever REPORTS a command — the upgrade itself runs through `spawn` with an argv
 * and no shell — so what matters here is that the line is runnable if a user pastes it, not
 * that it is character-for-character what was spawned.
 *
 * On Windows it therefore prints the plain package-manager command rather than the resolved
 * invocation: the resolved form is not a command in PowerShell (see
 * PLAIN_UPGRADE_INSTRUCTION), and it is the same upgrade either way. That also means this
 * function cannot throw — a path that `formatPlatformCommand` refuses never reaches it — and
 * that no `$`-shaped path is ever printed into a shell whose expansion rules differ from the
 * POSIX ones the refusal models (change: harden-windows-hook-quoting).
 *
 * POSIX keeps the resolved, single-quoted form, which is both exact and paste-safe there.
 *
 * Exported as a test seam: `runUpdate` reaches this only after a network round-trip.
 */
export function printableCommand(
  invocation: { command: string; args: string[] },
  platform: NodeJS.Platform,
  method: InstallMethod,
): string {
  if (platform === 'win32') return PLAIN_UPGRADE_INSTRUCTION[method];
  return formatPlatformCommand(invocation, platform);
}

interface UpdateOpts {
  check?: boolean;
  dryRun?: boolean;
  /** Accept the post-upgrade user-scope wiring offer without asking. */
  yes?: boolean;
}

/** Ask one yes/no question on the attached terminal. */
async function confirmOnTty(question: string): Promise<boolean> {
  const { createInterface } = await import('node:readline/promises');
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await rl.question(`${question} [y/N] `)).trim().toLowerCase();
    return answer === 'y' || answer === 'yes';
  } finally {
    rl.close();
  }
}

export interface WiringOffer {
  rootPath: string;
  home: string;
  isTTY: boolean;
  yes: boolean;
  confirm: (question: string) => Promise<boolean>;
  /** Runs the user-scope install; resolves to its exit code. */
  rewire: () => Promise<number>;
  currentEntry?: string | null;
}

/**
 * After a successful upgrade, offer once to wire the user scope when only this
 * repository is wired or the user-scope entry is an older shape (change:
 * upgrade-repo-only-wiring). Only on an interactive terminal: a script or an agent
 * running `update` never writes `~`, and is told the command that would.
 */
export async function offerUserScopeWiring(offer: WiringOffer): Promise<'not-needed' | 'not-offered' | 'declined' | 'wired' | 'failed'> {
  const wiring = await assessWiring(offer.rootPath, offer.home, offer.currentEntry);
  if (wiring.scope !== 'repo only' && wiring.userOutdated === null) return 'not-needed';
  const gap = wiring.scope === 'repo only'
    ? 'Only this repository is wired; new repositories and worktrees will not reach OpenLore.'
    : 'Your user-scope OpenLore wiring is an older shape.';
  if (!offer.isTTY) {
    logger.info('Wiring', `${gap} Run "openlore doctor --fix" to wire the user scope.`);
    return 'not-offered';
  }
  if (!offer.yes && !await offer.confirm(`${gap} Wire the user scope now (openlore install --user-only)?`)) {
    return 'declined';
  }
  const code = await offer.rewire();
  if (code !== 0) {
    logger.warning(`Could not wire the user scope (exit ${code}). Run "openlore install" yourself.`);
    return 'failed';
  }
  return 'wired';
}

export async function runUpdate(
  opts: UpdateOpts,
  platform: NodeJS.Platform = process.platform,
  runtime: PlatformCommandRuntime = {},
): Promise<number> {
  const { version: current } = require('../../../package.json') as { version: string };

  logger.discovery('Checking npm for the latest openlore…');
  const latest = await fetchLatestVersion();
  if (!latest) {
    logger.warning('Could not reach the npm registry. Check your connection and try again.');
    return 1;
  }

  if (!isNewer(current, latest)) {
    logger.success(`openlore is up to date (${current}).`);
    return 0;
  }

  logger.info('Update', `${current} → ${latest}`);
  if (opts.check) return 0;

  const modulePath = fileURLToPath(import.meta.url);
  const method = detectInstallMethod(
    modulePath,
    await gatherInstallEvidence(modulePath, platform, runtime),
  );
  if (method === 'npx') {
    logger.info(
      'npx',
      'You run openlore via npx (`npx --yes openlore`), which already floats to the latest ' +
        'version on each run. Nothing to upgrade.'
    );
    return 0;
  }

  // A project-local dependency is never upgraded for the user — mutating the
  // project's lockfile is the user's call. Report the newer version and the
  // exact per-project command; run nothing global.
  if (method === 'npm-local') {
    const local = upgradeCommandFor(method, platform, runtime)!;
    logger.info(
      'Project dependency',
      `openlore is a project-local dependency here. Upgrade it in your project with:\n  ` +
        printableCommand({ command: local.cmd, args: local.args }, platform, method)
    );
    return 0;
  }

  const upgrade = upgradeCommandFor(method, platform, runtime);
  if (!upgrade) {
    logger.warning(
      `Could not determine how openlore was installed. Upgrade manually with one of:\n` +
        `  npm install -g openlore@latest\n` +
        `  brew upgrade openlore`
    );
    return 1;
  }

  const printable = printableCommand({ command: upgrade.cmd, args: upgrade.args }, platform, method);
  if (opts.dryRun) {
    // "Would upgrade with", not "Would run": on Windows the line shown is the plain
    // package-manager command rather than the resolved argv this would actually spawn (see
    // printableCommand), so promising it verbatim would be a small lie in the one output whose
    // entire job is to say what happens.
    logger.info('Would upgrade with', printable);
    return 0;
  }

  logger.discovery(`Upgrading: ${printable}`);
  const code = await runCommand(upgrade.cmd, upgrade.args);
  if (code !== 0) {
    logger.error(
      `Upgrade command exited with code ${code}. Try running it yourself: ${printable}\n` +
        `If openlore was installed another way, use one of:\n` +
        `  npm install -g openlore@latest\n` +
        `  brew upgrade openlore`
    );
    return code;
  }

  // Exit code 0 only proves the package manager was content. A second install that is
  // first on PATH leaves the user on the old version, so read back what PATH resolves to.
  const onPath = await versionOnPath(platform);
  if (onPath && isNewer(onPath, latest)) {
    logger.error(
      `The upgrade command succeeded, but \`openlore\` on your PATH still reports ${onPath}. ` +
        `Another install is first on PATH. List them with:\n  which -a openlore`
    );
    return 1;
  }
  logger.success(`Upgraded openlore to ${latest}.`);
  await offerUserScopeWiring({
    rootPath: process.cwd(),
    home: process.env.OPENLORE_HOME || homedir(),
    isTTY: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    yes: !!opts.yes,
    confirm: confirmOnTty,
    // The UPGRADED `openlore` on PATH writes the wiring, not this process: a Homebrew
    // upgrade moves the build this process runs from, and the new version owns the shape.
    rewire: () => {
      const install = resolvePlatformCommand('openlore', ['install', '--user-only'], platform, runtime);
      return runCommand(install.command, install.args);
    },
  });
  return 0;
}

export const updateCommand = new Command('update')
  .description('Upgrade openlore to the latest published version (detects npm / Homebrew / npx)')
  .option('--check', 'Only report whether a newer version exists; do not upgrade', false)
  .option('--dry-run', 'Print the upgrade command without running it', false)
  .option('--yes', 'After the upgrade, wire the user scope without asking (interactive terminal only)', false)
  .addHelpText(
    'after',
    `
Examples:
  $ openlore update            Upgrade to the latest version
  $ openlore update --check    Report whether an update is available
  $ openlore update --dry-run  Show the upgrade command without running it

Disable the passive "update available" banner with OPENLORE_NO_UPDATE_NOTIFIER=1.
`
  )
  .action(async (opts: UpdateOpts) => {
    const code = await runUpdate(opts);
    if (code !== 0) process.exit(code);
  });
