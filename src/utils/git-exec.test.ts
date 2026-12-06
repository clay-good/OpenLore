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
  GIT_UNTRUSTED_CONFIG_OFF, GIT_GLOBAL_OPTIONS_WITH_VALUE, GIT_GLOBAL_OPTIONS_WITHOUT_VALUE,
  GIT_GLOBAL_OPTIONS_ENDING_THE_ARGV, DIFF_DRIVER_SUBCOMMANDS,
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

  it.each([
    [['--namespace', 'diff'], 'rev-parse'],
    [['-C', 'log'], 'rev-parse'],
    [['--shallow-file', 'show'], 'rev-parse'],
  ] as const)('does not mistake the value after %s for the subcommand', (prefix, verb) => {
    // The value must itself BE a subcommand name, or the test cannot fail: a scan with no
    // step-over would read `log.date=iso` as the subcommand, find it in neither verb set and
    // inject nothing — passing for the wrong reason. `--namespace diff` lands on `diff`.
    try {
      execFileGitSync('git', [...prefix, verb, '--verify', 'HEAD'], {
        cwd: process.cwd(), stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch { /* `-C log` has no such directory; the argv is the assertion */ }
    const argv = argvOfFirstCall(childProcess.execFileSync);
    expect(argv).not.toContain('--no-ext-diff');
    expect(argv).not.toContain('--no-textconv');
    expect(argv).not.toContain('core.hooksPath=');
  });

  it.each(['--version', '--exec-path', '--html-path', '--man-path', '--info-path'] as const)(
    'real git runs no subcommand after %s',
    (option) => {
      // The live oracle for stopping the scan: the trailing verb has NO effect, so there is no
      // subcommand to harden and splicing flags after it can only break a working invocation —
      // verified on the two this cannot cover: `git --help diff` went from exit 0 to 129
      // ("unknown option: no-ext-diff"). `--help`/`-h` are deliberately not run here, because
      // they exec a man viewer that a slim CI image does not have.
      // A repo with one dirty file, so a `diff` that DID run is unmistakable in the output.
      const dir = mkdtempSync(join(tmpdir(), 'openlore-ends-argv-'));
      try {
        const run = (argv: string[]) => childProcess.spawnSync('git', argv, {
          cwd: dir, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf-8',
        });
        run(['init', '-q', '.']);
        writeFileSync(join(dir, 'a.txt'), 'one\n');
        run(['add', '.']);
        run(['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'x']);
        writeFileSync(join(dir, 'a.txt'), 'two\n');
        // Non-vacuity: the verb really does name the file when it runs.
        expect(run(['diff', '--name-only']).stdout).toContain('a.txt');

        const alone = run([option]);
        expect({ option, status: alone.status, stderr: alone.stderr }).toMatchObject({ status: 0 });
        expect(run([option, 'diff', '--name-only']).stdout).not.toContain('a.txt');
      } finally {
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      }
    },
  );

  it('still hardens the subcommand after `--exec-path=<path>`, which does not end the argv', () => {
    // Only the BARE spelling prints and exits; the `=` form sets the path and runs the verb.
    try {
      execFileGitSync('git', ['--exec-path=/usr/bin', 'diff', '--stat'], {
        cwd: process.cwd(), stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch { /* argv is the assertion */ }
    const argv = argvOfFirstCall(childProcess.execFileSync);
    expect(argv.slice(argv.indexOf('diff'), argv.indexOf('diff') + 3))
      .toEqual(['diff', '--no-ext-diff', '--no-textconv']);
  });

  it('disables the hook directory for a hook-running verb behind a global option', () => {
    // `commit --dry-run` exits non-zero on a clean tree; only the argv matters.
    try {
      execFileGitSync('git', gitPathArgs('commit', '--dry-run'), {
        cwd: process.cwd(), stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch { /* argv is the assertion */ }
    const argv = argvOfFirstCall(childProcess.execFileSync);
    const hooksOff = argv.indexOf('core.hooksPath=');
    expect(hooksOff).toBeGreaterThanOrEqual(0);
    // POSITION, not mere presence: `core.hooksPath=` is a `-c` value and must precede the verb.
    // Appended instead, git reads `-c` as commit's "reuse message from commit" and dies with
    // `could not lookup commit 'core.hooksPath='` — a break every presence-only assertion passes.
    expect(hooksOff).toBeLessThan(argv.indexOf('commit'));
    expect(argv[hooksOff - 1]).toBe('-c');
    // Oracle: real git accepts the argv we built. Exit 1 on a clean tree is fine; a usage or
    // fatal error (128/129) is not.
    const probe = childProcess.spawnSync('git', argv, {
      cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf-8',
    });
    // `status` is null when the child is signalled or never starts, and `null < 2` is true, so
    // the acceptable codes are named: 0 on a dirty tree, 1 on a clean one, never 128/129.
    expect([0, 1]).toContain(probe.status);
    expect(probe.stderr).not.toContain('fatal');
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


  /**
   * A valid invocation of each diff-driver verb against THIS repository, so the flags can be
   * spliced in after the verb and the result handed to real git. Keyed by the exported set, so a
   * verb added to `DIFF_DRIVER_SUBCOMMANDS` without an entry fails the membership check below
   * rather than silently going unchecked.
   */
  const VALID_INVOCATION: Record<string, readonly string[] | null> = {
    diff: ['--name-only'],
    log: ['-1', '--format=%H'],
    show: ['--name-only', 'HEAD'],
    'diff-tree': ['-r', '--name-only', 'HEAD'],
    'diff-index': ['--name-only', 'HEAD'],
    'diff-files': ['--name-only'],
    'format-patch': ['-1', '--stdout'],
    'range-diff': ['HEAD~1', 'HEAD', 'HEAD'],
    // `git whatchanged` is refused outright on git 2.54 ("nominated for removal"), with and
    // without the flags, so there is nothing for an acceptance check to distinguish.
    whatchanged: null,
  };

  it('covers every verb in DIFF_DRIVER_SUBCOMMANDS', () => {
    // Without this, adding a verb to the set would leave it untested by the table above.
    expect([...DIFF_DRIVER_SUBCOMMANDS].sort()).toEqual(Object.keys(VALID_INVOCATION).sort());
  });

  it.each(Object.entries(VALID_INVOCATION).filter(([, a]) => a !== null))(
    'real git accepts %s through the funnel, with the flags spliced in after it',
    (verb, args) => {
      // The placement assertions above check WHERE the flags land, not that git tolerates them
      // there: they swallow the exit status. This runs the argv for real, and THROUGH the funnel
      // (`gitPathArgs` + `execFileGitSync`) rather than hand-assembled, so it also covers the
      // splice position and the `-c` prefix.
      //
      // Its own two-commit repo, not `process.cwd()`: `range-diff HEAD~1...HEAD` and `show HEAD`
      // need history, and a CI checkout can be shallow or (in a fresh clone of a fork) have one
      // commit — against which this failed with status 255 while passing locally.
      const dir = mkdtempSync(join(tmpdir(), 'openlore-verbs-'));
      try {
        const git = (...a: string[]) =>
          childProcess.execFileSync('git', a, { cwd: dir, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] });
        git('init', '-q', '-b', 'main', '.');
        for (const line of ['one', 'two']) {
          writeFileSync(join(dir, 'a.txt'), `${line}\n`);
          git('add', '.');
          git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', line);
        }
        writeFileSync(join(dir, 'a.txt'), 'three\n');
        let status = 0;
        try {
          execFileGitSync('git', gitPathArgs(verb, ...args!), {
            cwd: dir, stdio: ['ignore', 'pipe', 'pipe'],
          });
        } catch (error) {
          status = (error as { status?: number }).status ?? -1;
          throw new Error(
            `${verb} exited ${status}: ${String((error as { stderr?: unknown }).stderr)}`,
            { cause: error },
          );
        }
        expect(status).toBe(0);
      } finally {
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      }
    },
  );

  it('refuses an unclassified leading option instead of guessing past it', () => {
    // The bound for the direction no oracle over a set's own members can see. A separate-value
    // global the scan does not know makes its VALUE look like the subcommand, so the hardening is
    // silently skipped — `--shallow-file` was exactly that, and it is in neither git's SYNOPSIS
    // nor its OPTIONS list. Refusing turns the next one into an error at the call site that added
    // it. A source-scanning guard was the first attempt and was weaker: it saw only literal first
    // tokens in tracked files, so wrapper helpers, other quote styles, spreads and unstaged work
    // in progress all slipped past it.
    expect(() => execFileGitSync('git', ['--not-a-git-option', '/dev/null', 'diff']))
      .toThrow(/unclassified leading git option "--not-a-git-option"/);
    // An `--opt=value` token carries its value, so there is nothing after it to step over and
    // nothing to classify. (Git itself then rejects the option — that is git's answer, not the
    // funnel refusing to parse, which is what this asserts.)
    expect(() => execFileGitSync('git', ['--unknown=x', 'rev-parse', '--verify', 'HEAD'],
      { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'ignore'] })).not.toThrow(/unclassified/);
    // A non-git binary is not parsed at all.
    expect(() => execFileGitSync(process.execPath, ['-e', 'process.exit(0)'])).not.toThrow();
  });

  it('every argv the tree builds is classified', async () => {
    // Non-vacuity for the refusal above: it would be worthless if real call sites tripped it. The
    // suites exercise ~93 git call sites, but this pins the ones with a leading option literal,
    // including the three-token prefix in `served-content.ts` that a first-token scan missed.
    for (const argv of [
      ['-c', 'core.quotepath=false', 'diff', '--name-only'],
      ['-c', 'diff.relative=false', '--literal-pathspecs', 'diff', '--name-only'],
      ['-c', 'core.precomposeunicode=false', '--literal-pathspecs', 'ls-tree', '--full-tree', 'HEAD'],
      ['--no-optional-locks', 'status', '--porcelain=v1'],
      ['--git-dir=.git', 'diff-tree', '-r', 'HEAD'],
      ['--version'],
    ]) {
      expect(() => { try {
        execFileGitSync('git', argv, { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'ignore'] });
      } catch (e) { if (/unclassified/.test(String(e))) throw e; } }).not.toThrow();
    }
  });

  it.each([...GIT_GLOBAL_OPTIONS_WITHOUT_VALUE].map((o) => [o] as const))(
    'real git consumes no separate value after %s',
    (option) => {
      // The mirror of the WITH_VALUE oracle, and the one this registry was missing: a
      // separate-value option misfiled here would make the scan read its value as the subcommand.
      // If the option really takes no value, the next token IS the subcommand and git runs it.
      const probe = childProcess.spawnSync('git', [option, 'rev-parse', '--git-dir'], {
        cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf-8',
      });
      // `--bare` reinterprets the cwd, so it refuses the verb rather than mislocating it.
      if (option === '--bare') {
        expect(probe.stderr).toContain('not a git repository');
        return;
      }
      expect({ option, status: probe.status, stderr: probe.stderr }).toMatchObject({ status: 0 });
      expect(probe.stdout.trim()).not.toBe('');
    },
  );

  it.each([...GIT_GLOBAL_OPTIONS_ENDING_THE_ARGV].map((o) => [o] as const))(
    'injects nothing after %s, which ends the argv',
    (option) => {
      // Pins this registry's effect. It used to be unexported and hand-copied into the guard's
      // allowlist, so three members could be deleted from the source set on a green build.
      // No live git here: `git --help diff` execs a man viewer, which a slim CI image lacks.
      const argv = [option, 'diff'];
      execFileGitSync('git', argv, { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'ignore'] });
      expect(argvOfFirstCall(childProcess.execFileSync)).toEqual([...GIT_UNTRUSTED_CONFIG_OFF, ...argv]);
    },
  );

  it('pins the membership of all three global-option registries', () => {
    // `it.each([...SET])` registers nothing when the set is empty, and vitest reports no error —
    // emptying a set deleted its oracle instead of failing it. These make that a red build.
    expect([...GIT_GLOBAL_OPTIONS_WITH_VALUE].sort()).toEqual([
      '-C', '-c', '--attr-source', '--config-env', '--git-dir', '--namespace', '--shallow-file',
      '--work-tree',
    ].sort());
    expect([...GIT_GLOBAL_OPTIONS_ENDING_THE_ARGV].sort()).toEqual([
      '-h', '--help', '-v', '--version', '--exec-path', '--html-path', '--man-path', '--info-path',
    ].sort());
    expect(GIT_GLOBAL_OPTIONS_WITHOUT_VALUE.size).toBe(14);
    // The three must stay disjoint: an option in two would be classified by whichever check the
    // scan reaches first.
    for (const option of GIT_GLOBAL_OPTIONS_WITH_VALUE) {
      expect(GIT_GLOBAL_OPTIONS_WITHOUT_VALUE.has(option)).toBe(false);
      expect(GIT_GLOBAL_OPTIONS_ENDING_THE_ARGV.has(option)).toBe(false);
    }
    for (const option of GIT_GLOBAL_OPTIONS_WITHOUT_VALUE) {
      expect(GIT_GLOBAL_OPTIONS_ENDING_THE_ARGV.has(option)).toBe(false);
    }
  });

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
      // Non-vacuous: the real internal diff still ran. (It says nothing about quotepath-off —
      // `a.txt` is ASCII, for which that flag is byte-identical either way.)
      expect(stdout).toContain('a.txt');
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});
