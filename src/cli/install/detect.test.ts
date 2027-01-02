import { afterEach, beforeEach, expect, it } from 'vitest';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { detect } from './detect.js';
let root: string;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'openlore-detect-')); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });
it('combines project markers with all configured agent homes', async () => {
  const repo = join(root, 'repo'); const home = join(root, 'home');
  await mkdir(repo); await mkdir(home);
  await writeFile(join(repo, 'CLAUDE.md'), '# project');
  for (const marker of ['.codex', '.gemini', '.pi']) await mkdir(join(home, marker));
  const surfaces = await detect(repo, home, '');
  expect(surfaces.map(s => s.agent)).toEqual(['claude-code', 'codex', 'gemini', 'pi', 'agents-md']);
  expect(surfaces.filter(s => s.agent === 'claude-code')).toHaveLength(1);
});
it('detects Gemini from GEMINI.md without a settings directory', async () => {
  await writeFile(join(root, 'GEMINI.md'), '# project');
  expect((await detect(root, join(root, 'missing'), '')).find(s => s.agent === 'gemini')?.root).toBe(root);
});
it('detects executable agents on PATH without executing them', async () => {
  const bin = join(root, 'bin'); await mkdir(bin);
  const gemini = join(bin, process.platform === 'win32' ? 'gemini.cmd' : 'gemini');
  await writeFile(gemini, 'exit 99'); await chmod(gemini, 0o755);
  expect((await detect(root, join(root, 'missing'), bin)).find(s => s.agent === 'gemini')?.markers).toContain('(gemini on PATH)');
});
