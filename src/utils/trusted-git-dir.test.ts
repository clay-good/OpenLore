/**
 * A checkout's `.git` pointer file and a `commondir` file are repository content in an archive,
 * and git follows them to another repository's git dir or to any directory. OpenLore writes hooks
 * and the footprint board under the common dir, so it must only trust one git's own back-links
 * tie to this checkout. The real layouts (clone, linked worktree, submodule) must keep working.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trustedGitCommonDir } from './trusted-git-dir.js';
import { installEnforcementHook } from '../cli/commands/enforce.js';
import { boardDir, writeEntry, type BoardEntry } from '../core/services/footprint-board.js';
import { logger } from './logger.js';

const execFileAsync = promisify(execFile);
const created: string[] = [];

async function tempDir(prefix: string): Promise<string> {
  const dir = realpathSync.native(await mkdtemp(join(tmpdir(), prefix)));
  created.push(dir);
  return dir;
}

async function gitRepo(dir: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  await execFileAsync('git', ['init', '-q'], { cwd: dir });
  await execFileAsync('git', ['config', 'user.email', 'test@openlore.dev'], { cwd: dir });
  await execFileAsync('git', ['config', 'user.name', 'OpenLore Test'], { cwd: dir });
  await execFileAsync('git', ['config', 'commit.gpgsign', 'false'], { cwd: dir });
  await execFileAsync('git', ['commit', '-q', '--allow-empty', '-m', 'initial'], { cwd: dir });
  return dir;
}

const entry = (worktree: string): BoardEntry => ({
  version: 1, actorId: 'actor-1', worktree, branch: 'main',
  writeSeeds: [], readSeeds: [], writes: [], reads: [], creates: [],
} as unknown as BoardEntry);

afterEach(async () => {
  vi.restoreAllMocks();
  for (const dir of created.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe('trustedGitCommonDir accepts the layouts git makes', () => {
  it('an ordinary clone', async () => {
    const root = await gitRepo(await tempDir('openlore-trust-clone-'));
    expect(realpathSync.native(String(await trustedGitCommonDir(root)))).toBe(join(root, '.git'));
  });

  it('a linked worktree, through its back-link', async () => {
    const base = await tempDir('openlore-trust-wt-');
    const main = await gitRepo(join(base, 'main'));
    await execFileAsync('git', ['worktree', 'add', '-q', join(base, 'linked'), '-b', 'linked'], { cwd: main });
    expect(realpathSync.native(String(await trustedGitCommonDir(join(base, 'linked'))))).toBe(join(main, '.git'));
  });

  it('a submodule, through its core.worktree', async () => {
    const base = await tempDir('openlore-trust-sub-');
    const lib = await gitRepo(join(base, 'lib'));
    const app = await gitRepo(join(base, 'app'));
    await execFileAsync('git', ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', lib, 'lib'], { cwd: app });
    expect(realpathSync.native(String(await trustedGitCommonDir(join(app, 'lib'))))).toBe(join(app, '.git', 'modules', 'lib'));
  });
});

describe('trustedGitCommonDir refuses a redirected git dir', () => {
  it('a .git pointer file naming another repository: no hook is installed there', async () => {
    const base = await tempDir('openlore-trust-pointer-');
    const victim = await gitRepo(join(base, 'victim'));
    const hostile = join(base, 'hostile');
    await mkdir(hostile);
    await writeFile(join(hostile, '.git'), 'gitdir: ../victim/.git\n');
    const warning = vi.spyOn(logger, 'warning').mockImplementation(() => {});
    vi.spyOn(logger, 'success').mockImplementation(() => {});

    expect(await trustedGitCommonDir(hostile)).toBeNull();
    await installEnforcementHook(hostile);

    expect(existsSync(join(victim, '.git', 'hooks', 'pre-commit'))).toBe(false);
    expect(warning).toHaveBeenCalledWith(expect.stringMatching(/outside this repository/i));
  });

  it('a .git pointer naming another worktree\'s git dir', async () => {
    const base = await tempDir('openlore-trust-otherwt-');
    const main = await gitRepo(join(base, 'main'));
    await execFileAsync('git', ['worktree', 'add', '-q', join(base, 'linked'), '-b', 'linked'], { cwd: main });
    const hostile = join(base, 'hostile');
    await mkdir(hostile);
    await writeFile(join(hostile, '.git'), `gitdir: ${join(main, '.git', 'worktrees', 'linked')}\n`);

    expect(await trustedGitCommonDir(hostile)).toBeNull();
  });

  it('a commondir file naming any directory: no board is written there', async () => {
    const base = await tempDir('openlore-trust-commondir-');
    const anyDir = join(base, 'anydir');
    await mkdir(join(anyDir, 'objects'), { recursive: true });
    await mkdir(join(anyDir, 'refs'), { recursive: true });
    const hostile = join(base, 'hostile');
    await mkdir(join(hostile, 'gd'), { recursive: true });
    await writeFile(join(hostile, '.git'), 'gitdir: gd\n');
    await writeFile(join(hostile, 'gd', 'HEAD'), 'ref: refs/heads/main\n');
    await writeFile(join(hostile, 'gd', 'commondir'), `${anyDir}\n`);

    expect(await trustedGitCommonDir(hostile)).toBeNull();
    expect(await boardDir(hostile)).toBeNull();
    await expect(writeEntry(hostile, entry(hostile))).rejects.toThrow(/no board/);
    expect((await readdir(anyDir)).sort()).toEqual(['objects', 'refs']);
  });

  it.skipIf(process.platform === 'win32')('a .git/openlore symlink: the board is not written through it', async () => {
    const root = await gitRepo(await tempDir('openlore-trust-boardlink-'));
    const outside = await tempDir('openlore-trust-boardlink-out-');
    await symlink(outside, join(root, '.git', 'openlore'));

    expect(await boardDir(root)).toBeNull();
    await expect(writeEntry(root, entry(root))).rejects.toThrow(/no board/);
    expect(await readdir(outside)).toEqual([]);
  });
});
