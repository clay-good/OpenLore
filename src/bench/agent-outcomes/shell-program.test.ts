import { describe, it, expect } from 'vitest';
import { commandPrograms, runsOpenLore } from './shell-program.js';

describe('commandPrograms', () => {
  it('reads the word in command position, not the text', () => {
    expect(commandPrograms('grep -rn "orderTotal" .openlore/analysis')).toEqual(['grep']);
    expect(commandPrograms('openlore orient "add currency"')).toEqual(['openlore']);
    expect(commandPrograms('cd src && ls | head -3; cat a.ts || true')).toEqual(['cd', 'ls', 'head', 'cat', 'true']);
  });

  it('does not split inside quotes', () => {
    expect(commandPrograms('grep "a; openlore orient x" file')).toEqual(['grep']);
    expect(commandPrograms("echo 'x && openlore y' | wc -l")).toEqual(['echo', 'wc']);
    expect(commandPrograms('echo a\\;openlore')).toEqual(['echo']);
  });

  it('skips assignments, wrappers and package runners', () => {
    expect(commandPrograms('FOO=1 BAR="x y" openlore status')).toEqual(['openlore']);
    expect(commandPrograms('env -i HOME=/tmp openlore status')).toEqual(['openlore']);
    expect(commandPrograms('time sudo nice openlore analyze')).toEqual(['openlore']);
    expect(commandPrograms('npx --yes openlore@3.10.1 orient x')).toEqual(['openlore']);
    expect(commandPrograms('pnpm exec openlore orient x')).toEqual(['openlore']);
    expect(commandPrograms('npm exec -- openlore orient')).toEqual(['openlore']);
    expect(commandPrograms('npm test')).toEqual(['npm']);
    expect(commandPrograms('if true; then openlore status; fi')).toEqual(['true', 'openlore']);
  });

  it('names a program by its file name', () => {
    expect(commandPrograms('/tmp/run/bin/openlore orient x')).toEqual(['openlore']);
    expect(commandPrograms('./node_modules/.bin/openlore.cmd status')).toEqual(['openlore']);
    expect(commandPrograms('node dist/cli/index.js orient x')).toEqual(['node']);
  });

  it('reads command substitutions and sh -c text', () => {
    expect(commandPrograms('echo "$(openlore orient x)"')).toEqual(['echo', 'openlore']);
    expect(commandPrograms('X=`openlore status` ; echo $X')).toEqual(['echo', 'openlore']);
    expect(commandPrograms("bash -lc 'cd a && openlore orient x'")).toEqual(['bash', 'cd', 'openlore']);
    expect(commandPrograms('echo $((1 + 2))')).toEqual(['echo']);
  });

  it('does not take a redirection target or a comment for a program', () => {
    expect(commandPrograms('ls 2>&1 > openlore')).toEqual(['ls']);
    expect(commandPrograms('ls # openlore orient')).toEqual(['ls']);
    expect(commandPrograms('ls\n# note\nopenlore status')).toEqual(['ls', 'openlore']);
  });

  it('stays bounded on hostile text', () => {
    const started = Date.now();
    expect(commandPrograms('$('.repeat(50_000))).toEqual([]);
    expect(commandPrograms(`${'a '.repeat(100_000)}; openlore`)).toEqual(['a']);
    expect(commandPrograms(`'${'x'.repeat(30_000)}; openlore`)).toHaveLength(1);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe('runsOpenLore', () => {
  it('is false for the two shapes the 2026-11-30 runs counted as use', () => {
    // Both were searches whose arguments named the `.openlore` folder.
    expect(runsOpenLore('grep -r "placeOrder" --include=*.ts . .openlore')).toBe(false);
    expect(runsOpenLore('grep -rl openlore . | head -20')).toBe(false);
  });

  it('is false when openlore is only an argument, a path part or a file', () => {
    expect(runsOpenLore('cat .openlore/analysis/CODEBASE.md')).toBe(false);
    expect(runsOpenLore('ls ~/openlore/bin')).toBe(false);
    expect(runsOpenLore('git log --grep openlore')).toBe(false);
    expect(runsOpenLore('which openlore')).toBe(false);
    expect(runsOpenLore('echo openlore')).toBe(false);
    expect(runsOpenLore('openlore-helper x')).toBe(false);
  });

  it('is true when the program is openlore', () => {
    expect(runsOpenLore('openlore orient "x"')).toBe(true);
    expect(runsOpenLore('cd pkg && openlore status --json | head')).toBe(true);
    expect(runsOpenLore('git status; npx openlore orient x')).toBe(true);
  });
});
