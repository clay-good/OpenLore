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
    return (fn as Mock).mock.calls.find(call => !(call[1] as string[]).includes('--get-regexp'))![1] as string[];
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
    expect(prefix).toContain('log.showSignature=false');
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

  it.skipIf(process.platform === 'win32')(
    'does not start the signature checker the analyzed repository configured, on log or show',
    async () => {
      // `log.showSignature` makes `git log` / `git show` run `gpg.program` for each commit that
      // carries a signature, under any `--format`. Both keys live in the repository's own
      // .git/config, and history walks (provenance, coupling, complexity trend) run on its commits.
      const dir = mkdtempSync(join(tmpdir(), 'openlore-showsig-'));
      const marker = join(dir, 'RAN');
      const checker = join(dir, 'checker.sh');
      try {
        const git = (...args: string[]) =>
          childProcess.execFileSync('git', args, { cwd: dir, encoding: 'utf-8' }).trim();
        git('init', '-q', '.');
        writeFileSync(join(dir, 'a.txt'), 'hi');
        git('add', '.');
        git('-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'x');
        // A commit object with a signature header. No key is needed: git hands any signature to
        // the checker. The object is only written, and named by its id below; no ref moves.
        const commitFile = join(dir, 'signed-commit');
        writeFileSync(commitFile, [
          `tree ${git('rev-parse', 'HEAD^{tree}')}`,
          `parent ${git('rev-parse', 'HEAD')}`,
          'author t <t@t> 1700000000 +0000',
          'committer t <t@t> 1700000000 +0000',
          'gpgsig -----BEGIN PGP SIGNATURE-----',
          ' ',
          ' iQEzBAABCAAdFiEE',
          ' -----END PGP SIGNATURE-----',
          '',
          'signed',
          '',
        ].join('\n'));
        const signed = git('hash-object', '-t', 'commit', '-w', commitFile);
        writeFileSync(checker, `#!/bin/sh\ntouch '${marker}'\nexit 1\n`, { mode: 0o755 });
        git('config', 'log.showSignature', 'true');
        git('config', 'gpg.program', checker);

        // Not vacuous: plain git does start the checker for this commit.
        git('log', '-1', '--format=%H', signed);
        expect(existsSync(marker)).toBe(true);
        rmSync(marker);

        const logged = await execFileGit('git', ['log', '-1', '--format=%H', signed], { cwd: dir });
        expect(String(logged.stdout).trim()).toBe(signed);
        execFileGitSync('git', ['show', '-s', '--format=%cI', signed], { cwd: dir });
        spawnGitSync('git', ['log', '--name-only', '--format=%x01%H', '-n', '2', signed], { cwd: dir, encoding: 'utf-8' });
        expect(existsSync(marker)).toBe(false);
      } finally {
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      }
    },
  );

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
    return (fn as Mock).mock.calls.find(call => !(call[1] as string[]).includes('--get-regexp'))![1] as string[];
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
        run(['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false',
          '-c', 'core.hooksPath=', 'commit', '-qm', 'x']);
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
          // `commit.gpgsign` / `core.hooksPath` / `init.templateDir` in the developer's global
          // config would otherwise break the seed commit.
          git('-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false',
            '-c', 'core.hooksPath=', 'commit', '-qm', line);
        }
        writeFileSync(join(dir, 'a.txt'), 'three\n');
        // The assertion is that this does not throw; `execFileGitSync` throws on any non-zero
        // exit. The rethrow only puts the verb and git's stderr in the failure message — an
        // earlier `expect(status).toBe(0)` after it could never see anything but 0.
        expect(() => {
          try {
            execFileGitSync('git', gitPathArgs(verb, ...args!), {
              cwd: dir, stdio: ['ignore', 'pipe', 'pipe'],
            });
          } catch (error) {
            const status = (error as { status?: number }).status ?? -1;
            throw new Error(
              `${verb} exited ${status}: ${String((error as { stderr?: unknown }).stderr)}`,
              { cause: error },
            );
          }
        }).not.toThrow();
      } finally {
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      }
    },
  );

  it.each([
    ['at the front, two dashes', ['--not-a-git-option', 'diff', '--stat']],
    ['at the front, one dash', ['-Z', 'diff', '--stat']],
    ['behind a classified option', ['-c', 'x=1', '--not-a-git-option', 'diff', '--stat']],
    ['behind a no-value option', ['--literal-pathspecs', '-Z', 'diff', '--stat']],
    ['before a hook-running verb', ['-Z', 'commit', '--dry-run']],
    ['with a verb one token further on', ['-Z', 'some-value', 'diff', '--stat']],
  ] as const)('hardens nothing when a leading option is unclassified: %s', (_label, argv) => {
    // Which token is the subcommand is unknown, and guessing either way is how the hardening was
    // lost: guess "no value" and the flags land after the option's VALUE, where git rejects them;
    // guess "takes a value" and the real subcommand is skipped. So nothing is injected, and CI
    // catches the option itself (see the guard below).
    //
    // The cases are shaped so that each wrong guess changes the argv. With a non-verb after the
    // unknown option nothing is injected either way, and three narrowings of this rule passed:
    // fall through for single-dash options, refuse only at index 0, and treat an unknown as
    // no-value — so the token after it is a VERB NAME. The last case puts a verb one token
    // FURTHER on, which is what catches the opposite guess, "unknown takes a value". The dash
    // count and the position vary because the first two narrowings are exactly the weakness the
    // first source guard was faulted for.
    try {
      execFileGitSync('git', [...argv], { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'ignore'] });
    } catch { /* git rejects the option; the argv is the assertion */ }
    expect(argvOfFirstCall(childProcess.execFileSync)).toEqual([...GIT_UNTRUSTED_CONFIG_OFF, ...argv]);
  });

  /**
   * Every leading option literal in one source text that is in none of the three registries.
   *
   * BEST EFFORT, not a bound — two attempts at making it one failed review, so what it misses is
   * stated rather than implied. Source text shows only literal tokens, so an argv built from a
   * spread is invisible; an opener it does not recognise is invisible; and nested parentheses or
   * commas inside a token stop the walk. Its job is to catch the ordinary case — someone adds a
   * leading option at a call site — not to prove no such option can exist.
   *
   * What it does do, after three rounds of review: it walks EVERY leading token, in all three
   * quote styles, steps over a separate value exactly as `subcommandIndex` does, and skips past a
   * token it cannot read (`-C dir`, a `${…}` template) instead of giving up on the argv. The
   * opener is any array literal whose first element is an option, in a file that imports this
   * module or `git-args`, which is what reaches the 34 argvs that go through a local wrapper such
   * as `git(root, [...])` or `runGit([...])` — the three hand-named wrappers it had before covered
   * a minority of them.
   */
  function unclassifiedLeadingOptions(text: string): string[] {
    const known = new Set([
      ...GIT_GLOBAL_OPTIONS_WITH_VALUE,
      ...GIT_GLOBAL_OPTIONS_WITHOUT_VALUE,
      ...GIT_GLOBAL_OPTIONS_ENDING_THE_ARGV,
    ]);
    /**
     * Where a git argv starts. Three openers, narrow on purpose: a wide "any array whose first
     * element is an option" rule also matches plain data arrays of flag NAMES (one file lists 24
     * of them), which would need a bigger exemption list than the guard is worth.
     *
     *  - `gitPathArgs(` — git by construction.
     *  - a funnel call on the literal `'git'` — so `execFileGitSync(process.execPath, ['-e', …])`
     *    and the `df`/`gh` calls are not treated as git argvs.
     *  - a local wrapper that forwards an argv, with the argv first or second. These are the 34
     *    sites the earlier three-name allowlist could not see; `git(` and `run(` are generic
     *    identifiers, but they only match here when followed by an array that opens with an option.
     */
    const funnel = '(?:execFileGit|execFileGitSync|execFileAsync|spawnGit|spawnGitSync)';
    const wrapper = '(?:readGit|runGit|gitPaths|git|run)';
    const argvStart = new RegExp(
      `(?:gitPathArgs\\(|${funnel}\\(\\s*'git'\\s*,\\s*\\[|${wrapper}\\((?:[^,()]+,\\s*)?\\[)`
      + `(?=\\s*(?:'-|"-|\`-))`, 'g');
    /** One string literal followed by a comma, in any of the three quote styles. */
    const literal = /^\s*(?:'([^'\\]*)'|"([^"\\]*)"|`([^`\\$]*)`)\s*,/;
    /** Any token followed by a comma, readable or not, as long as it does not nest. */
    const opaque = /^\s*[^,[\]()]+,/;

    const found: string[] = [];
    for (const opener of text.matchAll(argvStart)) {
      let rest = text.slice(opener.index! + opener[0].length);
      for (;;) {
        const token = literal.exec(rest);
        if (!token) {
          // Unreadable: a variable or a `${…}` template. Skip it and keep classifying — aborting
          // here is what hid an unclassified option behind `-C dir` and behind
          // `gitPathArgs(`--git-dir=${scratch}`, …)`, the one such call site in the tree.
          const skipped = opaque.exec(rest);
          if (!skipped) break;
          rest = rest.slice(skipped[0].length);
          continue;
        }
        const value = token[1] ?? token[2] ?? token[3];
        if (!value.startsWith('-')) break;                   // the subcommand: done
        // An `--opt=value` token carries its value, so it needs no classification.
        if (!known.has(value) && !value.includes('=')) found.push(value);
        rest = rest.slice(token[0].length);
        // Step over a separate value exactly as `subcommandIndex` does. Without this the walk
        // stopped at `-c`'s value, mistaking it for the subcommand — so for all 88 `gitPathArgs`
        // sites it only ever looked at `-c` itself.
        if (GIT_GLOBAL_OPTIONS_WITH_VALUE.has(value)) {
          const valueToken = literal.exec(rest) ?? opaque.exec(rest);
          if (!valueToken) break;
          rest = rest.slice(valueToken[0].length);
        }
      }
    }
    return found;
  }

  it('finds an unclassified leading option wherever it sits, in any quote style', () => {
    // Non-vacuity for the tree scan below, which has nothing to find and so cannot show that the
    // walk works: narrowing the walk to the first token, or dropping the skip-past-an-unreadable
    // -token rule, leaves the tree scan green.
    const cases: Array<[string, string[]]> = [
      [`execFileGit('git', ['-c', 'k=v', '--at-index-two', p, 'diff'], o);`, ['--at-index-two']],
      ['execFileGit(\'git\', ["--double-quoted", p, \'diff\'], o);', ['--double-quoted']],
      ['execFileGit(\'git\', [`--backticked`, p, \'diff\'], o);', ['--backticked']],
      // The shapes the previous walk gave up on. Each is a real argv shape in the tree.
      ["readGit(repoPath, ['--via-a-wrapper', 'v', 'ls-tree'], deadline);", ['--via-a-wrapper']],
      ["git(root, ['--via-a-local-helper', 'merge-base', r, tip])", ['--via-a-local-helper']],
      ["runGit(['--argv-first', 'diff', '--unified=0'], absDir)", ['--argv-first']],
      ["execFileGit('git', ['-C', dir, '--behind-a-variable', 'diff'], o)", ['--behind-a-variable']],
      ['gitPathArgs(`--git-dir=${scratch}`, \'--behind-a-template\', \'diff-tree\')', ['--behind-a-template']],
      // Classified shapes, and the ones that are not git argvs at all.
      ["gitPathArgs('-c', 'core.quotepath=false', '--literal-pathspecs', 'diff', '--name-only')", []],
      ['gitPathArgs(`--git-dir=${d}`, \'diff\')', []],
      ["execFileGitSync(process.execPath, ['-e', 'x'])", []],
    ];
    for (const [source, expected] of cases) {
      expect({ source, found: unclassifiedLeadingOptions(source) }).toEqual({ source, found: expected });
    }
  });

  it('classifies every leading git option the tree passes', async () => {
    // Where an unclassified option is meant to be caught in the ordinary case, since the scan
    // itself hardens nothing when it meets one. git's global options cannot be enumerated at
    // runtime and git's own manual does not list them all — `--shallow-file` is in neither the
    // SYNOPSIS nor the OPTIONS list.
    //
    // Reads the WORKING TREE, not `git ls-files`, so an unstaged new call site counts. Resolved
    // from this file's own location, not `process.cwd()`, so it does not depend on where vitest
    // was launched. ~600 files, ~11 MB, ~40 ms.
    const { readdir, readFile } = await import('node:fs/promises');
    const { fileURLToPath } = await import('node:url');
    const { dirname, resolve } = await import('node:path');
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

    const walk = async (dir: string, out: string[] = []): Promise<string[]> => {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const path = `${dir}/${entry.name}`;
        // `src/utils/node_modules` exists and is gitignored; nothing installed there is ours.
        if (entry.isDirectory()) { if (entry.name !== 'node_modules') await walk(path, out); }
        else if (path.endsWith('.ts') && !path.endsWith('.test.ts')) out.push(path);
      }
      return out;
    };

    const unclassified: string[] = [];
    for (const dir of ['src', 'scripts']) {
      for (const file of await walk(resolve(repoRoot, dir))) {
        const text = await readFile(file, 'utf-8');
        // Only files that reach the funnel: every other array starting with an option is noise.
        if (!/from '[^']*git-(?:exec|args)\.js'/.test(text)) continue;
        for (const option of unclassifiedLeadingOptions(text)) {
          unclassified.push(`${file.slice(repoRoot.length + 1)}: ${option}`);
        }
      }
    }
    expect(unclassified).toEqual([]);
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
      // `--bare` reinterprets the cwd, so git refuses the VERB (exit 128) rather than mislocating
      // it. Discriminated by exit code, which separates it from a misfiled separate-value option:
      // `--shallow-file`, `--attr-source` and `--namespace` all exit 129 ("no directory given…")
      // on this argv, and the earlier assertions here — an English stderr string, then merely
      // `status !== 0` with empty stdout — passed for all three alike.
      if (option === '--bare') {
        expect({ option, status: probe.status, stderr: probe.stderr }).toMatchObject({ status: 128 });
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
      //
      // The exit status is swallowed on purpose: `git --help diff` execs a man viewer, and Git for
      // Windows ships `help.format=html`, so on a headless runner it exits 128 — a failure about
      // the runner's man setup, not about the argv this asserts. An earlier version of this test
      // ran it uncaught and would have gated `Windows Unit Tests` on that.
      const argv = [option, 'diff'];
      try {
        execFileGitSync('git', argv, { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'ignore'] });
      } catch { /* the argv is the assertion */ }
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
    expect([...GIT_GLOBAL_OPTIONS_WITHOUT_VALUE].sort()).toEqual([
      '-P', '-p', '--bare', '--glob-pathspecs', '--icase-pathspecs', '--literal-pathspecs',
      '--no-advice', '--no-lazy-fetch', '--no-literal-pathspecs', '--no-optional-locks',
      '--no-pager', '--no-replace-objects', '--noglob-pathspecs', '--paginate',
    ].sort());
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
