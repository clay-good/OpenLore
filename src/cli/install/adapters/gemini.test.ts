import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInstall, surfaceStatus } from '../index.js';

let root: string;
let repo: string;
let home: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'openlore-gemini-'));
  repo = join(root, 'repo'); home = join(root, 'home');
  await mkdir(repo); await mkdir(home);
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });
const install = (extra = {}) => runInstall({ cwd: repo, home, agent: 'gemini', analyze: false, ...extra });
const settings = (scope: string) => join(scope, '.gemini/settings.json');

describe('Gemini shared install', () => {
  it('wires MCP and documented hooks once across both scopes, and reports status', async () => {
    expect(await install()).toBe(0);
    const doc = JSON.parse(await readFile(settings(home), 'utf8'));
    expect(doc.mcpServers.openlore.args).toContain('substrate');
    expect(Object.keys(doc.hooks).sort()).toEqual(['AfterAgent', 'AfterTool', 'BeforeAgent']);
    const hooks = Object.values(doc.hooks).flatMap(groups => (groups as Array<{ hooks: Array<{ command: string; timeout: number }> }>).flatMap(g => g.hooks));
    expect(hooks).toHaveLength(4);
    for (const hook of hooks) {
      expect(hook.command).toMatch(/['"]?--harness['"]?\s+['"]?gemini['"]?/);
      expect(hook.timeout).toBeGreaterThanOrEqual(10_000);
    }
    await expect(readFile(settings(repo), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(join(repo, 'GEMINI.md'), 'utf8')).toContain('OPENLORE');
    expect((await surfaceStatus(repo, home)).find(s => s.agent === 'gemini')?.userScope).toBe(true);
    const original = await readFile(settings(home), 'utf8');
    expect(await install()).toBe(0);
    expect(await readFile(settings(home), 'utf8')).toBe(original);
  });

  it('preserves JSONC, unrelated servers and user hooks on install and uninstall', async () => {
    await mkdir(join(repo, '.gemini'));
    await writeFile(settings(repo), '{\n  // user settings\n  "theme": "dark",\n  "mcpServers": {\n    // other server\n    "other": {"command": "other"}},\n  "hooks": {"BeforeAgent": [\n    // my own hook\n    {"hooks": [{"name": "mine", "type": "command", "command": "echo ok"}]}]},\n}\n');
    expect(await install({ repoOnly: true })).toBe(0);
    expect(await readFile(settings(repo), 'utf8')).toContain('// user settings');
    expect(await install({ repoOnly: true, uninstall: true })).toBe(0);
    const text = await readFile(settings(repo), 'utf8');
    expect(text).toContain('// user settings');
    expect(text).toContain('// other server');
    expect(text).toContain('// my own hook');
    expect(text).toContain('"mine"');
    expect(text).toContain('"other"');
    expect(text).not.toContain('openlore');
    await expect(readFile(join(repo, 'GEMINI.md'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each(['{broken', '[]', '{"hooks":{"AfterAgent":false}}'])('preserves invalid settings without writing instructions: %s', async raw => {
    await mkdir(join(repo, '.gemini'));
    await writeFile(settings(repo), raw);
    expect(await install({ repoOnly: true })).toBe(1);
    expect(await readFile(settings(repo), 'utf8')).toBe(raw);
    await expect(readFile(join(repo, 'GEMINI.md'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('preserves an unowned server even with force', async () => {
    await mkdir(join(repo, '.gemini'));
    const raw = '{"mcpServers":{"openlore":{"command":"my-wrapper"}}}';
    await writeFile(settings(repo), raw);
    expect(await install({ repoOnly: true, force: true })).toBe(1);
    expect(await readFile(settings(repo), 'utf8')).toBe(raw);
  });

  it.skipIf(process.platform === 'win32')('refuses a settings symlink', async () => {
    await mkdir(join(repo, '.gemini'));
    const target = join(root, 'outside.json');
    await writeFile(target, '{}');
    await symlink(target, settings(repo));
    expect(await install({ repoOnly: true })).toBe(1);
    expect(await readFile(target, 'utf8')).toBe('{}');
  });

  it('dry run writes neither scope', async () => {
    expect(await install({ dryRun: true })).toBe(0);
    for (const scope of [repo, home]) await expect(readFile(settings(scope), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
