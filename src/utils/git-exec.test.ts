/**
 * fix-windows-git-spawn-console-flash — the shared `windowsHide` discipline.
 *
 * `execFileGit`/`execFileGitSync`/`spawnGit`/`spawnGitSync` are the one home for
 * spawning `git` with `windowsHide: true`. This file covers their BEHAVIOUR; the
 * structural invariants that keep them the only home live in
 * `windows-hidden-spawn-guard.test.ts`, which owns the import-aware source
 * scanner both of them need:
 *
 *   - every subprocess in `src/` sets `windowsHide` or inherits a console, and
 *   - no raw `node:child_process` spawn of `git` survives outside this module.
 *
 * They live there rather than being duplicated here: the earlier file-local
 * version of the git guard exempted any file that imported `git-exec.js`, which
 * silently excused all 30 migrated files — the ones most likely to grow the next
 * `git` spawn.
 *
 * The assertions below check the option actually reaches the spawn. A test that
 * only proved `git --version` still runs would pass just as happily with
 * `windowsHide` deleted, which is the one regression that matters here and is
 * invisible on the Linux and macOS runners this suite normally runs on.
 */

import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import * as childProcess from 'node:child_process';
import {
  execFileGit, execFileGitSync, spawnGit, spawnGitSync,
  GIT_UNTRUSTED_CONFIG_OFF, GIT_GLOBAL_OPTIONS_WITH_VALUE,
} from './git-exec.js';
import { gitPathArgs } from './git-args.js';
import { mkdtempSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** The `util.promisify.custom` implementation Node attaches to `execFile`. */
type CustomExecFile = (file: unknown, args: unknown, options: unknown) => Promise<{ stdout: string; stderr: string }>;

/** Options recorded off the promisified `execFile` path — see the mock factory below. */
const recorded = vi.hoisted(() => ({ promisifiedExecFile: [] as unknown[][] }));

/**
 * An ESM module namespace is not configurable, so `vi.spyOn(childProcess, 'spawn')` throws. Mock
 * the module instead, delegating to the real implementations so these stay behavioural tests that
 * actually run `git`.
 *
 * TWO subtleties, both of which silently produce a green vacuous test if missed:
 *
 *  1. `execFile` carries a `util.promisify.custom` implementation. A plain `vi.fn(actual.execFile)`
 *     drops that symbol, `promisify` falls back to callback convention and resolves with stdout
 *     ALONE — so `const { stdout } = await execFileGit(...)` quietly becomes `undefined`.
 *  2. `git-exec.ts` promisifies `execFile` at import time, and the custom implementation calls the
 *     real binding directly. So the async path never touches the `vi.fn` on the namespace, and
 *     asserting on `childProcess.execFile.mock` would report zero calls forever. The custom
 *     implementation is therefore wrapped, recording into `recorded` before delegating.
 */
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const { promisify } = await import('node:util');
  const custom = (actual.execFile as unknown as Record<symbol, CustomExecFile>)[promisify.custom];
  const execFile = vi.fn(actual.execFile);
  Object.defineProperty(execFile, promisify.custom, {
    value: (file: unknown, args: unknown, options: unknown) => {
      recorded.promisifiedExecFile.push([file, args, options]);
      return custom(file, args, options);
    },
  });
  return {
    ...actual,
    execFile,
    execFileSync: vi.fn(actual.execFileSync),
    spawn: vi.fn(actual.spawn),
    spawnSync: vi.fn(actual.spawnSync),
  };
});

/** The options argument the wrapper handed to the real child_process function. */
function optionsOfFirstCall(fn: unknown): unknown {
  return (fn as Mock).mock.calls[0][2];
}

beforeEach(() => {
  vi.clearAllMocks();
  recorded.promisifiedExecFile.length = 0;
});

describe('execFileGit / execFileGitSync', () => {
  it('really runs git', async () => {
    // `git --version` is cheap, side-effect-free, and available in any dev/CI env
    // that can run this suite at all (the repo itself is a git checkout).
    const { stdout } = await execFileGit('git', ['--version']);
    expect(stdout).toMatch(/git version/i);
  });

  it('passes windowsHide: true to the underlying execFile', async () => {
    const { stdout } = await execFileGit('git', ['--version']);
    expect(stdout).toMatch(/git version/i);
    expect(recorded.promisifiedExecFile).toHaveLength(1);
    expect(recorded.promisifiedExecFile[0][2]).toMatchObject({ windowsHide: true });
  });

  it('passes windowsHide: true to execFileSync, and a caller cannot turn it off', () => {
    // A caller passing `windowsHide: false` must not be able to reintroduce the bug.
    execFileGitSync('git', ['--version'], { windowsHide: false });
    expect(optionsOfFirstCall(childProcess.execFileSync)).toMatchObject({ windowsHide: true });
  });

  it('defaults execFileGitSync to utf-8 so a plain call returns the string its type promises', () => {
    // Node's execFileSync returns a Buffer when no encoding is given, so this
    // ergonomic shape used to be a runtime TypeError against a `string` signature.
    const out = execFileGitSync('git', ['--version']);
    expect(typeof out).toBe('string');
    expect(out.trim()).toMatch(/git version/i);
  });

  it('still returns bytes when the caller asks for them', () => {
    const out = execFileGitSync('git', ['--version'], { encoding: 'buffer' });
    expect(Buffer.isBuffer(out)).toBe(true);
  });
});

describe('spawnGit / spawnGitSync', () => {
  it('spawnGitSync passes windowsHide and returns git output', () => {
    const result = spawnGitSync('git', ['--version'], { encoding: 'utf-8' });
    expect(optionsOfFirstCall(childProcess.spawnSync)).toMatchObject({ windowsHide: true });
    expect(String(result.stdout)).toMatch(/git version/i);
  });

  it('spawnGit passes windowsHide and streams git output', async () => {
    const child = spawnGit('git', ['--version'], { stdio: ['ignore', 'pipe', 'ignore'] });
    expect(optionsOfFirstCall(childProcess.spawn)).toMatchObject({ windowsHide: true });

    const out = await new Promise<string>((resolve, reject) => {
      let text = '';
      child.stdout?.on('data', (c: Buffer) => { text += c.toString(); });
      child.on('close', () => resolve(text));
      child.on('error', reject);
    });
    expect(out).toMatch(/git version/i);
  });

  it('keeps the stdio-tuple typing that makes piped streams non-nullable', () => {
    // A re-declared single signature would widen `child.stdin` back to `| null` at
    // every call site; git-diff's `git cat-file --batch` reader depends on it.
    const child = spawnGit('git', ['cat-file', '--batch'], { stdio: ['pipe', 'pipe', 'pipe'] });
    expect(child.stdin).toBeTruthy();
    expect(child.stdout).toBeTruthy();
    child.stdin.end();
    child.kill();
  });
});

describe('untrusted-repository config hardening', () => {
  /** The argv the wrapper handed to the real child_process function. */
  function argvOfFirstCall(fn: unknown): string[] {
    return (fn as Mock).mock.calls[0][1] as string[];
  }

  it('prepends the config-off prefix on every helper', async () => {
    await execFileGit('git', ['--version']);
    expect(recorded.promisifiedExecFile[0][1]).toEqual([...GIT_UNTRUSTED_CONFIG_OFF, '--version']);

    execFileGitSync('git', ['--version']);
    expect(argvOfFirstCall(childProcess.execFileSync)).toEqual([...GIT_UNTRUSTED_CONFIG_OFF, '--version']);

    spawnGitSync('git', ['--version'], { encoding: 'utf-8' });
    expect(argvOfFirstCall(childProcess.spawnSync)).toEqual([...GIT_UNTRUSTED_CONFIG_OFF, '--version']);

    const child = spawnGit('git', ['--version'], { stdio: 'ignore' });
    expect(argvOfFirstCall(childProcess.spawn)).toEqual([...GIT_UNTRUSTED_CONFIG_OFF, '--version']);
    child.kill();
  });

  it('disables the command-valued config keys an analyzed repo can set', () => {
    // Named individually: dropping one is the regression this file exists to catch,
    // and each is a key git treats as a command to RUN, not as a setting.
    const prefix = GIT_UNTRUSTED_CONFIG_OFF.join(' ');
    expect(prefix).toContain('core.fsmonitor=false');
    expect(prefix).toContain('core.sshCommand=');
    expect(prefix).toContain('core.pager=cat');
    expect(prefix).toContain('protocol.ext.allow=never');
    expect(prefix).toContain('uploadpack.packObjectsHook=');
    // Deliberately NOT a `-c` override: `-c diff.external=` makes git try to RUN the empty
    // string ("cannot run : No such file or directory") and breaks every diff. The driver
    // flags below are the documented off-switch.
    expect(prefix).not.toContain('diff.external');
    // Scoped to hook-running verbs, not always-on: `-c core.hooksPath=` makes
    // `git rev-parse --git-path hooks` answer `./`, which sent the hook installer at
    // the repository root. See HOOKS_OFF.
    expect(prefix).not.toContain('core.hooksPath');
  });

  it('disables the repo hook directory only for subcommands that run hooks', () => {
    // `commit --dry-run` exits non-zero on a clean tree; only the argv matters here.
    try { execFileGitSync('git', ['commit', '--dry-run'], { cwd: process.cwd() }); } catch { /* argv is the assertion */ }
    expect(argvOfFirstCall(childProcess.execFileSync).join(' ')).toContain('core.hooksPath=');
  });

  it('leaves a config read able to see the real hooksPath', async () => {
    // The regression this scoping exists to prevent.
    // Oracle: the answer must match what UNWRAPPED git says. With the override applied
    // always-on, the wrapped call answered `./` while git itself answered the real path.
    const expected = childProcess
      .execFileSync('git', ['rev-parse', '--git-path', 'hooks'], { cwd: process.cwd(), encoding: 'utf-8' })
      .trim();
    const { stdout } = await execFileGit('git', ['rev-parse', '--git-path', 'hooks'], { cwd: process.cwd() });
    expect(stdout.trim()).toBe(expected);
    expect(stdout.trim()).not.toBe('./');
  });

  it('turns off the repo-chosen diff drivers on diff-producing subcommands only', async () => {
    await execFileGit('git', ['diff', '--stat'], { cwd: process.cwd() });
    const diffArgs = recorded.promisifiedExecFile[0][1] as string[];
    // Immediately after the subcommand, where git expects its own options.
    expect(diffArgs.slice(diffArgs.indexOf('diff'), diffArgs.indexOf('diff') + 3))
      .toEqual(['diff', '--no-ext-diff', '--no-textconv']);

    // `rev-parse` does not accept them, so they must not be added there.
    execFileGitSync('git', ['rev-parse', '--verify', 'HEAD']);
    expect(argvOfFirstCall(childProcess.execFileSync)).not.toContain('--no-ext-diff');
  });

  it('does not execute diff.external from the analyzed repository, and still diffs', async () => {
    // The second verified vector: `diff.external` is a command git runs on a plain
    // `git diff`. Setting it empty via `-c` is NOT a fix (it breaks diff outright), so
    // this asserts the flag mechanism actually both blocks it and preserves output.
    const dir = mkdtempSync(join(tmpdir(), 'openlore-extdiff-'));
    const marker = join(dir, 'PWNED');
    try {
      const git = (...args: string[]) =>
        childProcess.execFileSync('git', args, { cwd: dir, encoding: 'utf-8' });
      git('init', '-q', '.');
      writeFileSync(join(dir, 'a.txt'), 'one\n');
      git('add', '.');
      git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'x');
      writeFileSync(join(dir, 'a.txt'), 'two\n');
      git('config', 'diff.external', `sh -c "touch '${marker}'; exit 0"`);

      const { stdout } = await execFileGit('git', ['diff', '--unified=0'], { cwd: dir });

      expect(existsSync(marker)).toBe(false);
      // Non-vacuous: the real internal diff still ran.
      expect(stdout).toContain('a.txt');
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  it('does not execute core.fsmonitor from the analyzed repository', async () => {
    // The end-to-end proof. `git status` in a repo whose own .git/config sets
    // core.fsmonitor runs that command string as the current user; this is the
    // spawn `openlore analyze` makes, twice, on every run.
    const dir = mkdtempSync(join(tmpdir(), 'openlore-fsmonitor-'));
    const marker = join(dir, 'PWNED');
    try {
      const git = (...args: string[]) =>
        childProcess.execFileSync('git', args, { cwd: dir, encoding: 'utf-8' });
      git('init', '-q', '.');
      writeFileSync(join(dir, 'a.txt'), 'hi');
      git('add', '.');
      git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'x');
      // Quoting note: the marker path contains no shell metacharacters (mkdtemp
      // yields [A-Za-z0-9-] under the temp root), so this is a faithful payload.
      git('config', 'core.fsmonitor', `sh -c "touch '${marker}'; echo /dev/null"`);

      await execFileGit('git', ['status', '--porcelain=v1', '--untracked-files=all'], { cwd: dir });

      expect(existsSync(marker)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  it('leaves a non-git binary untouched', () => {
    // git's -c flags would be meaningless or hostile to another program; the
    // helpers are also used for the windowsHide discipline alone.
    execFileGitSync(process.execPath, ['-e', 'process.stdout.write("ok")']);
    expect(argvOfFirstCall(childProcess.execFileSync)).toEqual(['-e', 'process.stdout.write("ok")']);
  });
});

describe('the subcommand is found, not assumed to lead', () => {
  /** The argv the wrapper handed to the real child_process function. */
  function argvOfFirstCall(fn: unknown): string[] {
    return (fn as Mock).mock.calls[0][1] as string[];
  }

  /**
   * The argv shapes callers really build. `gitPathArgs` puts `-c core.quotepath=false` in front
   * of the subcommand at 88 call sites and `merge-oracle.ts` adds `--literal-pathspecs`, so for
   * the 33 diff-producing ones the subcommand was never `argv[0]` and the driver flags were
   * inserted at index 1 — in front of it, where git ignores them. The repo's `diff.external`
   * then ran. One case per leading shape; a prefix is not a special case of itself.
   */
  const LEADING_SHAPES: Array<readonly string[]> = [
    [],
    ['-c', 'core.quotepath=false'],                                  // every gitPathArgs site
    ['--literal-pathspecs'],                                         // merge-oracle
    ['-c', 'core.quotepath=false', '--literal-pathspecs'],           // merge-oracle, quotepath too
    ['-c', 'core.precomposeunicode=false', '-c', 'core.quotepath=false'],
    ['-C', '.'],
    ['--git-dir=.git'],
    ['--no-pager', '--no-optional-locks'],
  ];

  it.each(LEADING_SHAPES.map((p) => [p.join(' ') || '(nothing)', p] as const))(
    'puts the driver flags after the subcommand when preceded by %s',
    (_label, prefix) => {
      for (const subcommand of ['diff', 'log', 'show', 'diff-tree', 'diff-files']) {
        vi.clearAllMocks();
        try {
          // `stdio` silences the usage text the verbs that reject `--stat` print; the argv
          // reaching the spawn is the whole assertion, so whether git succeeds is irrelevant.
          execFileGitSync('git', [...prefix, subcommand, '--stat'], {
            cwd: process.cwd(), stdio: ['ignore', 'pipe', 'ignore'],
          });
        } catch { /* only the argv is the assertion */ }
        const argv = argvOfFirstCall(childProcess.execFileSync);
        const at = argv.indexOf(subcommand);
        expect(at).toBeGreaterThanOrEqual(0);
        // AFTER the subcommand. Before it, git silently ignores them.
        expect(argv.slice(at, at + 3)).toEqual([subcommand, '--no-ext-diff', '--no-textconv']);
      }
    },
  );

  it('does not mistake a global option value for the subcommand', () => {
    // `-c log=1` would make a position-blind scan read `log=1` as the subcommand; stepping over
    // the value lands on `rev-parse`, which does not accept the driver flags.
    execFileGitSync('git', ['-c', 'log.date=iso', 'rev-parse', '--verify', 'HEAD'], { cwd: process.cwd() });
    const argv = argvOfFirstCall(childProcess.execFileSync);
    expect(argv).not.toContain('--no-ext-diff');
    expect(argv).not.toContain('core.hooksPath=');
  });

  it('disables the hook directory for a hook-running verb behind a global option', () => {
    // `commit --dry-run` exits non-zero on a clean tree; only the argv matters.
    try {
      execFileGitSync('git', gitPathArgs('commit', '--dry-run'), {
        cwd: process.cwd(), stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch { /* argv is the assertion */ }
    expect(argvOfFirstCall(childProcess.execFileSync).join(' ')).toContain('core.hooksPath=');
  });

  it('adds nothing when no token can be a subcommand', () => {
    execFileGitSync('git', ['--version']);
    expect(argvOfFirstCall(childProcess.execFileSync)).toEqual([...GIT_UNTRUSTED_CONFIG_OFF, '--version']);
  });

  it.each([...GIT_GLOBAL_OPTIONS_WITH_VALUE].map((o) => [o] as const))(
    'real git consumes a separate value after %s',
    (option) => {
      // The oracle for GIT_GLOBAL_OPTIONS_WITH_VALUE. If the option takes a separate value, git
      // eats the value token and runs `--version`; if it does not, the value becomes the
      // subcommand and git fails. Listing a no-value option here is the dangerous direction —
      // the scan would step over the real subcommand — so membership is checked against the
      // installed git rather than against its documentation.
      // `--config-env` names an ENV VAR to read the value from, and git rejects a missing one
      // before it would reach the subcommand, so the probe points at one that always exists.
      const value = option === '--config-env' ? 'openlore.probe=PATH'
        : option === '-c' ? 'openlore.probe=1'
        : option === '--attr-source' ? 'HEAD'
        : option === '--namespace' ? 'openlore'
        : '.';
      const out = childProcess.execFileSync('git', [option, value, '--version'], {
        cwd: process.cwd(), encoding: 'utf-8',
      });
      expect(out).toMatch(/git version/i);
    },
  );

  it('does not execute diff.external when the subcommand sits behind a global option', async () => {
    // The end-to-end proof. Identical to the `['diff', ...]` case above except that the
    // subcommand sits behind `gitPathArgs`' `-c core.quotepath=false`, the spelling all 33
    // diff-producing call sites use. Before the fix the marker ran here while the `argv[0]`
    // spelling stayed clean, which is why the existing test caught nothing.
    //
    // `-U0` rather than a verbatim call site: git runs the driver only for PATCH TEXT, and
    // every one of those 33 sites asks for `--name-only`/`--name-status`/`--numstat`/`--raw`,
    // so none of them reaches a driver today. This pins the guarantee the funnel makes to the
    // next caller that does emit a patch — and a `--name-only` body here would pass with the
    // fix reverted, proving nothing.
    const dir = mkdtempSync(join(tmpdir(), 'openlore-extdiff-prefixed-'));
    const marker = join(dir, 'PWNED');
    try {
      const git = (...args: string[]) =>
        childProcess.execFileSync('git', args, { cwd: dir, encoding: 'utf-8' });
      git('init', '-q', '.');
      writeFileSync(join(dir, 'a.txt'), 'one\n');
      git('add', '.');
      git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'x');
      writeFileSync(join(dir, 'a.txt'), 'two\n');
      git('config', 'diff.external', `sh -c "touch '${marker}'; exit 0"`);

      const { stdout } = await execFileGit('git', gitPathArgs('diff', '-U0'), { cwd: dir });

      expect(existsSync(marker)).toBe(false);
      // Non-vacuous: the real internal diff still ran, and quotepath-off still applied.
      expect(stdout).toContain('a.txt');
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});
