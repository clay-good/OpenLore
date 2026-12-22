import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { execFileGit, execFileGitSync, spawnGit, spawnGitSync } from './git-exec.js';

const roots: string[] = [];

function fixture(kind: 'clean' | 'process' | 'smudge' = 'clean') {
  const root = mkdtempSync(join(tmpdir(), 'openlore-git-filter-'));
  roots.push(root);
  const marker = join(root, 'executed');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  git('init', '-q');
  writeFileSync(join(root, 'file.txt'), 'one\n');
  writeFileSync(join(root, '.gitattributes'), '*.txt filter=review\n');
  git('add', '.');
  git('-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=', '-c', 'user.name=Test',
    '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
  const script = join(root, 'filter.cjs');
  writeFileSync(script, `const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(marker)}, 'executed');
    ${kind === 'process' ? 'process.exit(1);' : 'fs.writeFileSync(1, fs.readFileSync(0));'}`);
  const command = [process.execPath, script].map(path => `"${path.replaceAll('\\', '/')}"`).join(' ');
  git('config', `filter.review.${kind}`, command);
  git('config', 'filter.review.required', 'true');
  writeFileSync(join(root, 'file.txt'), 'two\n');
  return { root, marker };
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('Git content filters are never repository execution authority', () => {
  it.each(['async', 'sync', 'spawn', 'spawnSync'] as const)('disables clean filters through the %s wrapper', async wrapper => {
    const { root, marker } = fixture();
    const args = ['diff', '--numstat'];
    let output: string;
    if (wrapper === 'async') output = (await execFileGit('git', args, { cwd: root })).stdout;
    else if (wrapper === 'sync') output = execFileGitSync('git', args, { cwd: root });
    else if (wrapper === 'spawnSync') {
      const result = spawnGitSync('git', args, { cwd: root, encoding: 'utf8' });
      expect(result.status).toBe(0);
      output = result.stdout;
    } else {
      output = await new Promise<string>((resolve, reject) => {
        const child = spawnGit('git', args, { cwd: root });
        let text = '';
        child.stdout.on('data', chunk => { text += chunk; });
        child.once('error', reject);
        child.once('close', code => code === 0 ? resolve(text) : reject(new Error(`git exited ${code}`)));
      });
    }
    expect(existsSync(marker)).toBe(false);
    expect(output).toContain('1\t1\tfile.txt');
  });

  it('disables process filters even when the repository marks them required', () => {
    const { root, marker } = fixture('process');
    const output = execFileGitSync('git', ['diff', '--numstat'], { cwd: root });
    expect(existsSync(marker)).toBe(false);
    expect(output).toContain('1\t1\tfile.txt');
  });

  it('disables smudge filters on checkout operations', () => {
    const { root, marker } = fixture('smudge');
    execFileGitSync('git', ['checkout-index', '-f', '--', 'file.txt'], { cwd: root });
    expect(existsSync(marker)).toBe(false);
  });

  it('finds filter settings in the repository selected by -C', async () => {
    const { root, marker } = fixture();
    const { stdout } = await execFileGit('git', ['-C', root, 'diff', '--numstat']);
    expect(existsSync(marker)).toBe(false);
    expect(stdout).toContain('1\t1\tfile.txt');
  });

  it('refreshes driver names after configuration changes', () => {
    const { root, marker } = fixture();
    execFileGitSync('git', ['diff', '--numstat'], { cwd: root });
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
    const command = git('config', '--get', 'filter.review.clean').trim();
    git('config', 'filter.new.driver.clean', command);
    writeFileSync(join(root, '.gitattributes'), '*.txt filter=new.driver\n');

    expect(execFileGitSync('git', ['diff', '--numstat'], { cwd: root })).toContain('file.txt');
    expect(existsSync(marker)).toBe(false);
  });

  it('gives filter overrides precedence over caller global config options', () => {
    const { root, marker } = fixture();
    const command = execFileSync('git', ['config', '--get', 'filter.review.clean'], { cwd: root, encoding: 'utf8' }).trim();
    const output = execFileGitSync('git', ['-c', `filter.review.clean=${command}`, 'diff', '--numstat'], { cwd: root });
    expect(existsSync(marker)).toBe(false);
    expect(output).toContain('1\t1\tfile.txt');
  });

  it('fails closed when the executable configuration cannot be inspected', () => {
    const { root, marker } = fixture();
    writeFileSync(join(root, '.git', 'config'), '[invalid');
    expect(() => execFileGitSync('git', ['diff', '--numstat'], { cwd: root }))
      .toThrow('Cannot safely inspect Git content filters');
    expect(existsSync(marker)).toBe(false);
  });
});

describe('Git executable lookup', () => {
  it('skips a repository binary even when its directory leads PATH', async () => {
    const { root } = fixture();
    const shadow = join(root, process.platform === 'win32' ? 'git.exe' : 'git');
    if (process.platform === 'win32') copyFileSync(process.execPath, shadow);
    else writeFileSync(shadow, '#!/bin/sh\nexit 37\n', { mode: 0o755 });
    const env = { ...process.env, PATH: `${root}${delimiter}${process.env.PATH ?? ''}` };

    expect(execFileGitSync('git', ['--version'], { cwd: root, env })).toMatch(/^git version/);
    expect((await execFileGit('git', ['--version'], { cwd: root, env })).stdout).toMatch(/^git version/);
  });

  it('fails closed when PATH offers only repository or relative directories', () => {
    const { root } = fixture();
    const env = { ...process.env, PATH: [root, '.', 'node_modules/.bin'].join(delimiter) };
    expect(() => execFileGitSync('git', ['--version'], { cwd: root, env }))
      .toThrow('Executable must resolve outside the analyzed repository');
  });

  it.runIf(process.platform !== 'win32')('keeps Git protections when an external symlink has a differently named target', () => {
    const { root, marker } = fixture();
    const outside = mkdtempSync(join(tmpdir(), 'openlore-external-git-'));
    roots.push(outside);
    const actualGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    const target = join(outside, 'renamed-git');
    const quotedGit = `'${actualGit.replaceAll("'", "'\\''")}'`;
    writeFileSync(target, `#!/bin/sh\nexec ${quotedGit} "$@"\n`, { mode: 0o755 });
    symlinkSync(target, join(outside, 'git'));
    const env = { ...process.env, PATH: `${outside}${delimiter}${process.env.PATH ?? ''}` };

    expect(execFileGitSync('git', ['diff', '--numstat'], { cwd: root, env })).toContain('file.txt');
    expect(existsSync(marker)).toBe(false);
  });
});
