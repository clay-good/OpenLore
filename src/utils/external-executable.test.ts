import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { externalExecutableEnv, resolveExternalExecutable } from './external-executable.js';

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
  it('filters repository, relative, missing, and redirected PATH directories from the child environment', () => {
    const root = directory();
    const outside = directory();
    const alias = join(outside, 'repo-alias');
    symlinkSync(root, alias, process.platform === 'win32' ? 'junction' : 'dir');
    const env = { PATH: ['', '.', root, alias, join(outside, 'missing'), outside].join(delimiter), API_KEY: 'preserved' };
    expect(externalExecutableEnv({ cwd: root, env })).toEqual({
      PATH: realpathSync(outside), API_KEY: 'preserved',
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
      .toBe(realpathSync(expected));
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
      .toBe(realpathSync(expected));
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
