/**
 * The git common directory of a checkout, but only when git's own files prove it belongs to it.
 *
 * `git rev-parse --git-common-dir` is NOT a trustworthy write root on its own. In a repository
 * delivered as an archive, the checkout's `.git` can be a FILE (`gitdir: ../other/.git`), and the
 * git dir it names can hold a `commondir` file naming any directory that has `objects/` and
 * `refs/`. Git follows both, so the "common dir" can be another repository's `.git` or an
 * arbitrary directory. Writing hooks or shared state there is a write outside the repository.
 *
 * Accepted only when one of these holds:
 *  - the operator chose it, through `GIT_DIR` or `GIT_COMMON_DIR` in OpenLore's own environment;
 *  - the git dir and the common dir both lie inside the checkout (an ordinary clone);
 *  - a linked worktree: the git dir is `<common>/worktrees/<name>`, and its `gitdir` back-link,
 *    which `git worktree add` writes inside the common dir, names this checkout's `.git`;
 *  - a submodule: the git dir is its own common dir, and its `core.worktree`, kept in that git
 *    dir's config, names this checkout.
 * The last two are files inside the target directory, which the checkout cannot write.
 */
import { existsSync, realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { execFileGit } from './git-exec.js';

/**
 * `.native`: the JS `realpathSync` keeps a Windows 8.3 short name (`RUNNER~1`) that git reports
 * in long form, so the two would never compare equal.
 */
function canonical(path: string): string | null {
  try {
    return realpathSync.native(path);
  } catch {
    return null;
  }
}

function inside(root: string, path: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
}

/** The nearest directory at or above `start` holding a `.git` entry: where git found the checkout. */
function checkoutRoot(start: string): string | null {
  let dir = start;
  for (;;) {
    if (existsSync(join(dir, '.git'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * The git common dir of the checkout at `root` as git reports it (absolute, not canonicalized, so
 * it compares lexically with other paths git reports), or null when it cannot be proven its own.
 */
export async function trustedGitCommonDir(root: string): Promise<string | null> {
  let gitDir: string | null;
  let commonDir: string | null;
  let reported: string;
  try {
    const { stdout } = await execFileGit('git', ['rev-parse', '--absolute-git-dir', '--git-common-dir'], { cwd: root });
    const [rawGitDir, rawCommon] = String(stdout).split(/\r?\n/);
    if (!rawGitDir || !rawCommon) return null;
    gitDir = canonical(rawGitDir);
    reported = isAbsolute(rawCommon) ? rawCommon : resolve(root, rawCommon);
    commonDir = canonical(reported);
  } catch {
    return null;
  }
  if (!gitDir || !commonDir) return null;

  if (process.env.GIT_DIR || process.env.GIT_COMMON_DIR) return reported;

  const realRoot = canonical(root);
  const checkout = realRoot ? checkoutRoot(realRoot) : null;
  if (!checkout) return null;
  if (inside(checkout, gitDir) && inside(checkout, commonDir)) return reported;

  const ownDotGit = canonical(join(checkout, '.git'));
  if (dirname(gitDir) === join(commonDir, 'worktrees')) {
    try {
      const backLink = (await readFile(join(gitDir, 'gitdir'), 'utf-8')).trim();
      const named = backLink ? canonical(isAbsolute(backLink) ? backLink : resolve(gitDir, backLink)) : null;
      if (named !== null && named === ownDotGit) return reported;
    } catch { /* no back-link: not a worktree git made */ }
    return null;
  }

  if (gitDir === commonDir) {
    try {
      const { stdout } = await execFileGit('git', ['config', '--file', join(gitDir, 'config'), '--get', 'core.worktree'], { cwd: root });
      const worktree = String(stdout).trim();
      const named = worktree ? canonical(isAbsolute(worktree) ? worktree : resolve(gitDir, worktree)) : null;
      if (named !== null && named === checkout) return reported;
    } catch { /* unset: not a submodule's git dir */ }
  }
  return null;
}
