/**
 * Every path that CREATES a repository's `.openlore/config.json` must record the governance
 * default explicitly (issue #878).
 *
 * `resolveAutopilotMode` reads an ABSENT `governance.autopilot` as blocking review, and
 * `autopilot.ts` justifies that by stating "Auto-init records `true` when it creates a
 * repository's config (recordAutoInitAutopilot), so the default for a repository nobody
 * configured is an explicit value, never an inference". That was true of exactly one caller —
 * the BACKGROUND auto-init in `cold-start-bootstrap.ts`. `openlore init`, the command the README
 * tells a person to run, created the config and recorded nothing, so an `init`-only repository
 * silently got blocking review while the resolver's own reasoning said otherwise.
 *
 * These tests drive the REAL entry points against a real temporary git repository, with no
 * mocked config manager, so they fail if a create path stops recording the default — or if a
 * forced overwrite starts discarding a posture the operator chose.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { realpath } from 'node:fs/promises';
import { DECISIONS_HOOK_MARKER } from './autopilot.js';

const CONFIG_REL = join('.openlore', 'config.json');

async function governanceOf(dir: string): Promise<{ autopilot?: boolean } | undefined> {
  const raw = JSON.parse(await readFile(join(dir, CONFIG_REL), 'utf8')) as {
    governance?: { autopilot?: boolean };
  };
  return raw.governance;
}

describe('every config-creating path records the governance default', () => {
  let dir: string;
  let originalCwd: string;

  beforeEach(async () => {
    originalCwd = process.cwd();
    // realpath: macOS /var is a symlink to /private/var, and path confinement compares resolved
    // paths, so an unresolved tmpdir makes the write refuse.
    dir = await realpath(await mkdtemp(join(tmpdir(), 'openlore-init-autopilot-')));
    execFileSync('git', ['init', '-q'], { cwd: dir });
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'fixture', version: '0.0.0' }));
  });
  afterEach(async () => {
    process.chdir(originalCwd);
    await rm(dir, { recursive: true, force: true });
  });

  it('the programmatic API records autopilot explicitly', async () => {
    const { openloreInit } = await import('../../api/init.js');
    const result = await openloreInit({ rootPath: dir });
    expect(result.created).toBe(true);
    expect(await governanceOf(dir)).toEqual({ autopilot: true });
  });

  it('the CLI command records autopilot explicitly', async () => {
    process.chdir(dir);
    const { initCommand } = await import('../../cli/commands/init.js');
    await initCommand.parseAsync([], { from: 'user' });
    expect(await governanceOf(dir)).toEqual({ autopilot: true });
  });

  it('a forced overwrite keeps an explicit blocking-review choice', async () => {
    const { openloreInit } = await import('../../api/init.js');
    await openloreInit({ rootPath: dir });
    const config = JSON.parse(await readFile(join(dir, CONFIG_REL), 'utf8')) as Record<string, unknown>;
    await writeFile(join(dir, CONFIG_REL), JSON.stringify({ ...config, governance: { autopilot: false } }));

    await openloreInit({ rootPath: dir, force: true });
    // The one setting that decides whether a commit can be blocked must survive an overwrite:
    // `getDefaultConfig` carries no `governance` key, so it was silently dropped before.
    expect(await governanceOf(dir)).toEqual({ autopilot: false });
  });

  it('records nothing where a blocking decisions gate is already installed', async () => {
    await writeFile(
      join(dir, '.git', 'hooks', 'pre-commit'),
      `#!/bin/sh\n${DECISIONS_HOOK_MARKER}\nopenlore decisions --gate\n`,
      { mode: 0o755 },
    );
    const { openloreInit } = await import('../../api/init.js');
    await openloreInit({ rootPath: dir });
    // An absent key is what the gate reads as blocking review; writing `true` here would
    // silently downgrade a gate the repository already had.
    expect(await governanceOf(dir)).toBeUndefined();
  });
});
