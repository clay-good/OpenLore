/**
 * One entrypoint yields both faces: `openlore install` wires the decisions commit
 * gate in non-blocking autopilot mode (change: unify-onboarding-entrypoint).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm, readFile, writeFile, mkdir, stat } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInstall, wireGovernanceGate } from './index.js';
import { resolveTrustedHookLauncher } from '../git-hooks.js';
import { OPENLORE_CONFIG_REL_PATH } from '../../constants.js';
import { getDefaultConfig } from '../../core/services/config-manager.js';
import { logger } from '../../utils/logger.js';

const execFileAsync = promisify(execFile);

/**
 * A commit gate must pin an EXTERNAL, immutable launcher — it must never execute
 * code the repository being committed to can change — so `installPreCommitHook`
 * refuses without a built `dist/`. The Linux unit job builds it first for exactly
 * this reason ("Build trusted hook launcher", .github/workflows/ci.yml); the
 * Windows job does not.
 *
 * Gated on that PRECONDITION rather than on the platform, so these tests run
 * wherever the launcher resolves and are honestly skipped where it cannot — on any
 * OS, including a developer machine that has not run `npm run build`.
 */
const launcherAvailable = (await resolveTrustedHookLauncher(tmpdir())) !== null;

async function exists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

async function writeConfig(dir: string, overrides: Record<string, unknown> = {}): Promise<void> {
  await mkdir(join(dir, '.openlore'), { recursive: true });
  await writeFile(
    join(dir, OPENLORE_CONFIG_REL_PATH),
    JSON.stringify({ ...getDefaultConfig('nodejs', 'openspec'), ...overrides }, null, 2),
  );
}

describe.skipIf(!launcherAvailable)('install wires the decision trail', () => {
  let dir: string;
  let home: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'openlore-gate-'));
    home = await mkdtemp(join(tmpdir(), 'openlore-gate-home-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  });

  const initGit = async (): Promise<void> => {
    await execFileAsync('git', ['init', '-q'], { cwd: dir });
  };

  it('installs the pre-commit gate and turns autopilot on, so no commit blocks', async () => {
    await initGit();
    await writeConfig(dir);

    expect(await wireGovernanceGate(dir)).toMatchObject({ status: 'wired' });

    const hook = await readFile(join(dir, '.git', 'hooks', 'pre-commit'), 'utf8');
    expect(hook).toContain('decisions');
    const config = JSON.parse(await readFile(join(dir, OPENLORE_CONFIG_REL_PATH), 'utf8'));
    expect(config.governance.autopilot).toBe(true);
  });

  // An existing hook is the user's script, not ours to edit. Theirs may end with `exit 0` to
  // swallow a non-zero status from a linter; an earlier version deleted that line so our
  // appended block could be reached, silently changing what their hook does. The gate goes in
  // first instead, and every other byte of their script survives.
  it("keeps an existing pre-commit hook byte for byte, including a trailing exit 0", async () => {
    await initGit();
    await writeConfig(dir);
    const hookPath = join(dir, '.git', 'hooks', 'pre-commit');
    await mkdir(join(dir, '.git', 'hooks'), { recursive: true });
    const theirs = '#!/bin/sh\n# my own hook\nnpm run lint\nexit 0\n';
    await writeFile(hookPath, theirs, { mode: 0o755 });

    expect(await wireGovernanceGate(dir)).toMatchObject({ status: 'wired' });

    const hook = await readFile(hookPath, 'utf8');
    expect(hook.startsWith('#!/bin/sh\n')).toBe(true);
    // Their script is intact — the trailing `exit 0` above all.
    expect(hook).toContain('# my own hook\nnpm run lint\nexit 0');
    // And the gate runs before it, so the `exit 0` cannot skip it.
    expect(hook.indexOf('openlore-decisions-hook')).toBeLessThan(hook.indexOf('npm run lint'));
  });

  it('writes autopilot into the project file without copying user-wide defaults into it', async () => {
    await initGit();
    await writeConfig(dir);
    const userPath = join(home, 'user-config.json');
    await writeFile(userPath, JSON.stringify({ embedding: { baseUrl: 'https://embed.example.com/v1', model: 'm', apiKey: 'user-secret' } }));
    const prior = process.env.OPENLORE_GLOBAL_CONFIG;
    process.env.OPENLORE_GLOBAL_CONFIG = userPath;
    try {
      expect(await wireGovernanceGate(dir)).toMatchObject({ status: 'wired' });
    } finally {
      if (prior === undefined) delete process.env.OPENLORE_GLOBAL_CONFIG;
      else process.env.OPENLORE_GLOBAL_CONFIG = prior;
    }
    const config = JSON.parse(await readFile(join(dir, OPENLORE_CONFIG_REL_PATH), 'utf8'));
    expect(config.governance.autopilot).toBe(true);
    expect(config).not.toHaveProperty('embedding');
  });

  it('respects an explicit autopilot:false — blocking review stays the configured mode', async () => {
    await initGit();
    await writeConfig(dir, { governance: { autopilot: false } });

    expect(await wireGovernanceGate(dir)).toMatchObject({ status: 'wired' });

    const config = JSON.parse(await readFile(join(dir, OPENLORE_CONFIG_REL_PATH), 'utf8'));
    expect(config.governance.autopilot).toBe(false);
    expect(await exists(join(dir, '.git', 'hooks', 'pre-commit'))).toBe(true);
  });

  it('skips quietly outside a git repository, and never fails the install', async () => {
    await writeConfig(dir);
    expect(await wireGovernanceGate(dir)).toMatchObject({ status: 'skipped' });
    expect(await exists(join(dir, '.git'))).toBe(false);
  });

  it('installs a NON-BLOCKING gate when there is no config yet, and says so', async () => {
    // DELIBERATELY INVERTED (change: fix-install-never-blocks-by-default). This used to assert
    // "in blocking review mode": `openlore install --no-analyze` and `openlore setup` both run no
    // init, so both installed a gate that blocked every commit, while the install summary printed
    // "no commit is blocked by default" one line later. A missing config means there is nowhere to
    // record a mode — not that the strictest mode applies.
    await initGit();
    expect(await wireGovernanceGate(dir)).toEqual({ status: 'wired', autopilot: true });
    expect(await exists(join(dir, '.git', 'hooks', 'pre-commit'))).toBe(true);
    // Still no init performed: install does not create a config the user declined.
    expect(await exists(join(dir, OPENLORE_CONFIG_REL_PATH))).toBe(false);
  });

  it('bare install wires the gate, and a whole-install uninstall removes it', async () => {
    await initGit();
    await writeConfig(dir);

    expect(await runInstall({ cwd: dir, agent: 'claude-code', analyze: false, home })).toBe(0);
    expect(await exists(join(dir, '.git', 'hooks', 'pre-commit'))).toBe(true);

    expect(await runInstall({ cwd: dir, analyze: false, home, uninstall: true })).toBe(0);
    const stillThere = await exists(join(dir, '.git', 'hooks', 'pre-commit'));
    if (stillThere) {
      expect(await readFile(join(dir, '.git', 'hooks', 'pre-commit'), 'utf8'))
        .not.toContain('openlore-decisions-hook');
    }
  });

  it('writes decisions guidance for the wired surface, not an unwired record_decision call', async () => {
    await initGit();
    await writeConfig(dir);
    expect(await runInstall({ cwd: dir, agent: 'claude-code', analyze: false, home })).toBe(0);

    const claude = await readFile(join(dir, 'CLAUDE.md'), 'utf8');
    expect(claude).toContain('openlore-decisions-instructions');
    expect(claude).not.toContain('call `record_decision` **before**');
    expect(claude).toContain('openlore decisions record --title');
  });

  it('writes the gate playbook only when the gate can block (trust bar)', async () => {
    await initGit();
    await writeConfig(dir);
    await runInstall({ cwd: dir, agent: 'claude-code', analyze: false, home });
    const auto = await readFile(join(dir, 'CLAUDE.md'), 'utf8');
    expect(auto).toContain('openlore decisions record --title');
    expect(auto).not.toContain('When git commit is blocked by the decisions gate');
    expect(auto).toContain('<!-- end-openlore-decisions-instructions -->');

    await writeConfig(dir, { governance: { autopilot: false } });
    await runInstall({ cwd: dir, agent: 'claude-code', analyze: false, home });
    const blocking = await readFile(join(dir, 'CLAUDE.md'), 'utf8');
    expect(blocking).toContain('When git commit is blocked by the decisions gate');
    expect(blocking.match(/<!-- openlore-decisions-instructions -->/g), "one block, rewritten in place").toHaveLength(1);
  });

  it('a re-install keeps user text after a decisions block whose end marker was removed', async () => {
    await initGit();
    await writeConfig(dir);
    await runInstall({ cwd: dir, agent: 'claude-code', analyze: false, home });
    const path = join(dir, 'CLAUDE.md');
    const cut = (await readFile(path, 'utf8')).replace('<!-- end-openlore-decisions-instructions -->', '') + '\nMY OWN NOTES\n';
    await writeFile(path, cut);
    await runInstall({ cwd: dir, agent: 'claude-code', analyze: false, home });
    await runInstall({ cwd: dir, agent: 'claude-code', analyze: false, home });
    expect(await readFile(path, 'utf8')).toContain('MY OWN NOTES');
  });

  it('uninstall deletes agent files it created instead of leaving empty stubs', async () => {
    await initGit();
    await writeConfig(dir);
    await runInstall({ cwd: dir, agent: 'claude-code', analyze: false, home });
    expect(await exists(join(dir, 'CLAUDE.md'))).toBe(true);

    expect(await runInstall({ cwd: dir, analyze: false, home, uninstall: true })).toBe(0);
    expect(await exists(join(dir, 'CLAUDE.md'))).toBe(false);
  });

  it('a re-install does not attribute the autopilot it wrote to the repository', async () => {
    await initGit();
    await writeConfig(dir);
    expect(await wireGovernanceGate(dir)).toMatchObject({ status: 'wired' });
    const info = vi.spyOn(logger, 'info');
    try {
      expect(await wireGovernanceGate(dir)).toMatchObject({ status: 'wired' });
      expect(info.mock.calls.flat().join(' ')).not.toContain('came from the repository');
    } finally {
      info.mockRestore();
    }
  });

  it('an agent-scoped removal leaves the commit gate alone', async () => {
    // The gate belongs to `openlore install`, not to any one agent surface.
    // `connect remove cursor` has nothing to do with git hooks, and must not
    // delete a decisions gate the user may have installed by another route.
    await initGit();
    await writeConfig(dir);
    await runInstall({ cwd: dir, agent: 'claude-code', analyze: false, home });

    expect(await runInstall({ cwd: dir, agent: 'cursor', analyze: false, home, uninstall: true })).toBe(0);

    expect(await readFile(join(dir, '.git', 'hooks', 'pre-commit'), 'utf8'))
      .toContain('openlore-decisions-hook');
  });

  it('never downgrades a commit gate that is already installed', async () => {
    // An absent `governance.autopilot` means BLOCKING review. A later install run
    // (to change a preset, say) must not silently flip an existing gate to
    // auto-accept.
    await initGit();
    await writeConfig(dir);
    await runInstall({ cwd: dir, agent: 'claude-code', analyze: false, home });
    // Simulate a gate configured for blocking review before this feature existed.
    await writeConfig(dir);
    expect(JSON.parse(await readFile(join(dir, OPENLORE_CONFIG_REL_PATH), 'utf8')).governance)
      .toBeUndefined();

    expect(await wireGovernanceGate(dir)).toMatchObject({ status: 'wired' });

    const config = JSON.parse(await readFile(join(dir, OPENLORE_CONFIG_REL_PATH), 'utf8'));
    expect(config.governance?.autopilot).not.toBe(true);
  });

  it('--dry-run writes no hook and no config change', async () => {
    await initGit();
    await writeConfig(dir);
    const before = await readFile(join(dir, OPENLORE_CONFIG_REL_PATH), 'utf8');

    expect(await runInstall({ cwd: dir, agent: 'claude-code', dryRun: true, home })).toBe(0);

    expect(await exists(join(dir, '.git', 'hooks', 'pre-commit'))).toBe(false);
    expect(await readFile(join(dir, OPENLORE_CONFIG_REL_PATH), 'utf8')).toBe(before);
  });
});

describe.skipIf(!launcherAvailable)('the gate reports honestly when it cannot be installed', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'openlore-gate-fail-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
    process.exitCode = undefined;
  });

  it('does not read a SUCCESSFUL install as failed because an earlier step failed', async () => {
    await execFileAsync('git', ['init', '-q'], { cwd: dir });
    await writeConfig(dir);
    // The index build runs before the gate and reports its own failure by setting
    // the exit code. That must not be mistaken for the gate's outcome.
    process.exitCode = 1;

    expect(await wireGovernanceGate(dir)).toMatchObject({ status: 'wired' });
    expect(await exists(join(dir, '.git', 'hooks', 'pre-commit'))).toBe(true);
  });

  it('does not read a hook failure as success when an earlier step already failed', async () => {
    await execFileAsync('git', ['init', '-q'], { cwd: dir });
    await writeConfig(dir);
    // Make the hook path unwritable so installPreCommitHook fails, and set the
    // exit code first: a delta comparison would see "1 before, 1 after" and call
    // that success.
    await rm(join(dir, '.git', 'hooks'), { recursive: true, force: true });
    await writeFile(join(dir, '.git', 'hooks'), 'not a directory');
    process.exitCode = 1;

    expect(await wireGovernanceGate(dir)).toMatchObject({ status: 'skipped' });
    // And the failure did not leak out as the command's exit code.
    expect(process.exitCode).toBe(1);
  });
});

describe('the trail is wired on a repository seeing OpenLore for the first time', () => {
  it('wires the gate between init (which creates the config) and analyze (which fingerprints it)', async () => {
    // Before init: a fresh repo has no `.openlore/config.json`, so the headline flow reported "no
    // config yet" and skipped the decision trail. After analyze: the gate's CLAUDE.md / AGENTS.md
    // guidance changed the fingerprinted corpus, so the index was stale on arrival.
    const source = readFileSync(fileURLToPath(new URL('./index.ts', import.meta.url)), 'utf8');
    const build = source.slice(source.indexOf('export async function buildIndex'));
    const initAt = build.indexOf('await openloreInit(');
    const hookAt = build.indexOf('await opts.afterInit?.()');
    const analyzeAt = build.indexOf('await analyzeCommand.parseAsync(');
    expect(initAt).toBeGreaterThan(-1);
    expect(hookAt).toBeGreaterThan(initAt);
    expect(analyzeAt).toBeGreaterThan(hookAt);
    const analyzeBlock = source.slice(source.indexOf('const shouldAnalyze'));
    expect(analyzeBlock).toContain('await buildIndex(cwd, { afterInit: wireGate })');
  });
});

describe.skipIf(!launcherAvailable)('a fresh install leaves a fresh index', () => {
  let dir: string;
  let home: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'openlore-gate-fresh-'));
    home = await mkdtemp(join(tmpdir(), 'openlore-gate-fresh-home-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it('does not change the analyzed corpus after the index is built', async () => {
    await execFileAsync('git', ['init', '-q'], { cwd: dir });
    await mkdir(join(dir, 'src'), { recursive: true });
    await writeFile(join(dir, 'src', 'index.ts'), 'export function greet(): string { return "hi"; }\n');
    expect(await runInstall({ cwd: dir, agent: 'claude-code', home, repoOnly: true })).toBe(0);
    // The gate did write its guidance…
    expect(await readFile(join(dir, 'CLAUDE.md'), 'utf8')).toMatch(/decision/i);
    // …and the index already accounts for it: a re-run would skip, not re-analyze.
    const { isCacheFresh } = await import('../../core/services/mcp-handlers/utils.js');
    expect(await isCacheFresh(dir)).toBe(true);
  }, 60_000);
});
