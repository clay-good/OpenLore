import { afterEach, expect, it } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runInstall, surfaceStatus } from '../index.js';
import { renderPiShim } from '../pi-extension.js';
const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
it('installs Pi globally and migrates a project shim so tools load only once', async () => {
  const root = await mkdtemp(join(tmpdir(), 'openlore-pi-global-')); roots.push(root);
  const repo = join(root, 'repo'); const home = join(root, 'home');
  await mkdir(join(repo, '.pi/extensions'), { recursive: true }); await mkdir(home);
  await writeFile(join(repo, '.pi/extensions/openlore.js'), renderPiShim());
  expect(await runInstall({ cwd: repo, home, agent: 'pi', analyze: false })).toBe(0);
  const path = join(home, '.pi/agent/extensions/openlore.js');
  expect(await readFile(path, 'utf8')).toBe(renderPiShim());
  await expect(readFile(join(repo, '.pi/extensions/openlore.js'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  expect((await surfaceStatus(repo, home)).find(s => s.agent === 'pi')?.userScope).toBe(true);
  expect(await runInstall({ cwd: repo, home, agent: 'pi', analyze: false })).toBe(0);
  expect(await runInstall({ cwd: repo, home, agent: 'pi', uninstall: true, analyze: false })).toBe(0);
  await expect(readFile(path, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
});

it('recognizes Pi package settings and avoids a second copy of the tools', async () => {
  const root = await mkdtemp(join(tmpdir(), 'openlore-pi-package-')); roots.push(root);
  const repo = join(root, 'repo'); const home = join(root, 'home');
  await mkdir(repo); await mkdir(join(home, '.pi/agent'), { recursive: true });
  const settings = JSON.stringify({ packages: ['npm:openlore@3.11.2'] });
  await writeFile(join(home, '.pi/agent/settings.json'), settings);
  expect(await runInstall({ cwd: repo, home, agent: 'pi', analyze: false })).toBe(0);
  expect((await surfaceStatus(repo, home)).find(s => s.agent === 'pi')?.userScope).toBe(true);
  for (const path of [join(home, '.pi/agent/extensions/openlore.js'), join(repo, '.pi/extensions/openlore.js')]) {
    await expect(readFile(path, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  }
  expect(await readFile(join(home, '.pi/agent/settings.json'), 'utf8')).toBe(settings);
});
