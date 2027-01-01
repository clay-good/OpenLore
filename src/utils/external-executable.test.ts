import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { externalExecutableEnv, resolveExternalExecutable } from './external-executable.js';

vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    realpathSync: Object.assign(vi.fn(actual.realpathSync), { native: actual.realpathSync.native }),
  };
});

const roots: string[] = [];
function directory(): string {
  const dir = mkdtempSync(join(tmpdir(), 'openlore-executable-'));
  roots.push(dir);
  return dir;
}
const filename = (name: string) => process.platform === 'win32' ? `${name}.exe` : name;
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('external executable resolution', () => {
  it.runIf(process.platform === 'win32')('rejects a real Windows short-name cwd with the long repository name on PATH', context => {
    const root = realpathSync.native(directory());
    const short = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      '$fso = New-Object -ComObject Scripting.FileSystemObject; $fso.GetFolder($env:OPENLORE_TEST_SHORT_ROOT).ShortPath',
    ], { encoding: 'utf8', windowsHide: true, env: { ...process.env, OPENLORE_TEST_SHORT_ROOT: root } }).trim();
    if (short.toLowerCase() === root.toLowerCase()) {
      context.skip('DOS 8.3 name creation is disabled on this filesystem');
      return;
    }
    expect(realpathSync.native(short)).toBe(root);
    writeFileSync(join(root, 'git.exe'), '', { mode: 0o755 });
    expect(() => resolveExternalExecutable('git', { cwd: short, env: { PATH: root } }))
      .toThrow('Executable must resolve outside the analyzed repository');
    expect(externalExecutableEnv({ cwd: short, env: { PATH: root } }).PATH).toBe('');
  });

  it('rejects a repository executable when JS realpath retains an alias for cwd', () => {
    const root = directory();
    const aliases = directory();
    const alias = join(aliases, 'short-name');
    symlinkSync(root, alias, process.platform === 'win32' ? 'junction' : 'dir');
    writeFileSync(join(root, filename('git')), '', { mode: 0o755 });
    const original = vi.mocked(realpathSync).getMockImplementation()!;
    // Windows JS realpath can retain an 8.3 name. Model that alias-preserving
    // result; native realpath still resolves both names to the same directory.
    vi.mocked(realpathSync).mockImplementation(((path) => String(path)) as typeof realpathSync);
    try {
      expect(() => resolveExternalExecutable('git', { cwd: alias, env: { PATH: root } }))
        .toThrow('Executable must resolve outside the analyzed repository');
      expect(externalExecutableEnv({ cwd: alias, env: { PATH: root } }).PATH).toBe('');
    } finally {
      vi.mocked(realpathSync).mockImplementation(original);
    }
  });

  it('filters repository, relative, missing, and redirected PATH directories from the child environment', () => {
    const root = directory();
    const outside = directory();
    const alias = join(outside, 'repo-alias');
    symlinkSync(root, alias, process.platform === 'win32' ? 'junction' : 'dir');
    const env = { PATH: ['', '.', root, alias, join(outside, 'missing'), outside].join(delimiter), API_KEY: 'preserved' };
    expect(externalExecutableEnv({ cwd: root, env })).toEqual({
      PATH: realpathSync.native(outside), API_KEY: 'preserved',
    });
    expect(env.PATH.split(delimiter)).toContain(root);
  });

  it.each(['git', 'gryph'])('skips a repository-provided %s and selects an external installation', name => {
    const root = directory();
    const outside = directory();
    writeFileSync(join(root, filename(name)), '', { mode: 0o755 });
    const expected = join(outside, filename(name));
    writeFileSync(expected, '', { mode: 0o755 });
    expect(resolveExternalExecutable(name, { cwd: root, env: { PATH: [root, outside].join(delimiter) } }))
      .toBe(realpathSync.native(expected));
  });

  it('does not let a nested Git marker shrink the excluded repository', () => {
    const root = directory();
    const outside = directory();
    const child = join(root, 'child');
    mkdirSync(join(root, '.git'));
    mkdirSync(join(child, '.git'), { recursive: true });
    writeFileSync(join(root, filename('gryph')), '', { mode: 0o755 });
    const expected = join(outside, filename('gryph'));
    writeFileSync(expected, '', { mode: 0o755 });
    expect(resolveExternalExecutable('gryph', { cwd: child, env: { PATH: [root, outside].join(delimiter) } }))
      .toBe(realpathSync.native(expected));
  });

  it('refuses an external PATH symlink whose executable belongs to the repository', () => {
    const root = directory();
    const outside = directory();
    const target = join(root, filename('gryph'));
    writeFileSync(target, '', { mode: 0o755 });
    symlinkSync(target, join(outside, filename('gryph')));
    expect(() => resolveExternalExecutable('gryph', { cwd: root, env: { PATH: outside } }))
      .toThrow('Executable must resolve outside the analyzed repository');
  });
});
