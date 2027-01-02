/**
 * ship-claude-code-plugin 2.3: `openlore doctor` reports the Claude Code plugin beside the
 * wiring `openlore install` wrote, and names the command that removes the CLI wiring.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkPluginDoubleWiring } from './doctor.js';
import { assessPluginInstall } from '../install/plugin-wiring.js';

/** A hook group as `openlore install` writes it. */
const CLI_HOOKS = {
  hooks: {
    UserPromptSubmit: [{ _openlore: true, hooks: [{ type: 'command', command: 'npx --yes openlore orient --inject' }] }],
  },
};
const CLI_MCP = { mcpServers: { openlore: { command: 'npx', args: ['--yes', 'openlore', 'mcp'] } } };
const SECRET = 'sk-test-DO-NOT-PRINT-0123456789';

describe('doctor: plugin and CLI double wiring', () => {
  let root: string;
  let repo: string;
  let home: string;
  let registry: string;
  const write = (path: string, doc: unknown): void => {
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, typeof doc === 'string' ? doc : JSON.stringify(doc));
  };
  const installPlugin = (records: unknown = [{ scope: 'user', installPath: join(home, 'cache'), version: '3.10.1' }]): void =>
    write(registry, { version: 2, plugins: { 'other@market': [{ scope: 'user' }], 'openlore@openlore': records } });
  const check = () => checkPluginDoubleWiring(repo, home);

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'openlore-plugin-wiring-')));
    repo = join(root, 'repo');
    home = join(root, 'home');
    registry = join(home, '.claude', 'plugins', 'installed_plugins.json');
    mkdirSync(repo);
    mkdirSync(home);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('warns when the plugin and user-scope CLI hooks are both present, and names the uninstall command', async () => {
    installPlugin();
    write(join(home, '.claude', 'settings.json'), CLI_HOOKS);
    const result = await check();
    expect(result?.name).toBe('Plugin wiring');
    expect(result?.status).toBe('warn');
    expect(result?.detail).toContain('hooks in ~/.claude/settings.json');
    expect(result?.detail).toContain('the plugin keeps its own hooks silent');
    expect(result?.detail).not.toContain('MCP');
    expect(result?.fix).toContain('claude plugin uninstall openlore@openlore');
    // Removing an install is the user's decision: `--fix` must not do it.
    expect(result?.remediation).toBeUndefined();
  });

  it('names every file that carries CLI wiring, hooks and MCP', async () => {
    installPlugin();
    write(join(repo, '.claude', 'settings.local.json'), CLI_HOOKS);
    write(join(repo, '.mcp.json'), CLI_MCP);
    write(join(home, '.claude.json'), CLI_MCP);
    const result = await check();
    expect(result?.status).toBe('warn');
    expect(result?.detail).toContain('hooks in .claude/settings.local.json; MCP server in .mcp.json, ~/.claude.json');
    expect(result?.detail).toContain('two OpenLore MCP servers start');
  });

  it('warns on a CLI MCP entry alone beside the plugin, and does not claim silent hooks', async () => {
    installPlugin();
    write(join(home, '.claude.json'), CLI_MCP);
    const result = await check();
    expect(result?.status).toBe('warn');
    expect(result?.detail).toContain('MCP server in ~/.claude.json');
    expect(result?.detail).not.toContain('hooks');
  });

  it('offers migration when only the legacy plugin is installed', async () => {
    installPlugin();
    // The user's own hook and another MCP server are not CLI wiring.
    write(join(home, '.claude', 'settings.json'), { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'say done' }] }] } });
    write(join(repo, '.mcp.json'), { mcpServers: { other: { command: 'x' } } });
    const result = await check();
    expect(result?.status).toBe('warn');
    expect(result?.fix).toContain('openlore install');
    expect(result?.fix).toContain('claude plugin uninstall');
  });

  it('says nothing with only the CLI wiring', async () => {
    write(join(home, '.claude', 'settings.json'), CLI_HOOKS);
    write(join(repo, '.mcp.json'), CLI_MCP);
    expect(await check()).toBeNull();
    // A registry that lists other plugins only is the same answer.
    write(registry, { version: 2, plugins: { 'other@market': [{ scope: 'user' }], 'openlore-tools@x': [{ scope: 'user' }] } });
    expect(await check()).toBeNull();
  });

  it('says nothing with neither', async () => {
    expect(await check()).toBeNull();
  });

  it.each([
    ['user settings', () => join(home, '.claude', 'settings.json')],
    ['project settings', () => join(repo, '.claude', 'settings.json')],
    ['local settings', () => join(repo, '.claude', 'settings.local.json')],
  ])('says nothing when %s turn the plugin off', async (_label, file) => {
    installPlugin();
    write(join(repo, '.mcp.json'), CLI_MCP);
    expect((await check())?.status).toBe('warn');
    write(file(), { enabledPlugins: { 'openlore@openlore': false } });
    expect(assessPluginInstall(repo, home)).toEqual({ state: 'disabled' });
    expect(await check()).toBeNull();
  });

  it('lets the more specific settings file decide whether the plugin is on', async () => {
    installPlugin();
    write(join(repo, '.mcp.json'), CLI_MCP);
    write(join(home, '.claude', 'settings.json'), { enabledPlugins: { 'openlore@openlore': false } });
    write(join(repo, '.claude', 'settings.local.json'), { enabledPlugins: { 'openlore@openlore': true } });
    expect((await check())?.status).toBe('warn');
  });

  it('ignores a project-scope install made for another repository', async () => {
    write(join(repo, '.mcp.json'), CLI_MCP);
    installPlugin([{ scope: 'project', projectPath: join(root, 'elsewhere') }]);
    expect(await check()).toBeNull();
    installPlugin([{ scope: 'project', projectPath: repo }]);
    expect((await check())?.status).toBe('warn');
  });

  it('matches a Windows project path without regard to case', () => {
    installPlugin([{ scope: 'local', projectPath: repo.toUpperCase() }]);
    // The directory does not exist under that spelling on a case-sensitive disk, so this
    // compares the paths as written.
    expect(assessPluginInstall(repo, home, 'win32').state).toBe('installed');
    if (process.platform === 'linux') expect(assessPluginInstall(repo, home, 'linux').state).toBe('absent');
  });

  describe('a registry that cannot be read', () => {
    const cases: Array<[string, () => void, string]> = [
      ['malformed JSON', () => write(registry, `{"plugins": {"openlore@openlore": [${SECRET}`), 'it is not valid JSON'],
      ['an array', () => write(registry, [{ plugins: {} }]), 'it does not have the expected shape'],
      ['no plugins object', () => write(registry, { version: 2, plugins: [SECRET] }), 'it does not have the expected shape'],
      ['nesting too deep to parse', () => write(registry, '['.repeat(500_000)), 'it is not valid JSON'],
      ['more than 1 MB', () => write(registry, JSON.stringify({ plugins: { 'openlore@openlore': [{ scope: 'user' }] }, pad: SECRET.repeat(40_000) })), 'it is larger than 1 MB'],
      ['a directory', () => mkdirSync(registry, { recursive: true }), 'it is not a regular file'],
    ];

    it.each(cases)('is not assessed beside CLI wiring: %s', async (_label, seed, reason) => {
      write(join(home, '.claude', 'settings.json'), CLI_HOOKS);
      seed();
      const result = await check();
      expect(result?.status).toBe('warn');
      expect(result?.detail).toBe(`not assessed — ~/.claude/plugins/installed_plugins.json was not read: ${reason}`);
      expect(result?.fix).toBeUndefined();
      expect(JSON.stringify(result)).not.toContain(SECRET);
    });

    it.each(cases)('says nothing with no CLI wiring, because nothing can be doubled: %s', async (_label, seed) => {
      seed();
      expect(assessPluginInstall(repo, home).state).toBe('not-assessed');
      expect(await check()).toBeNull();
    });
  });

  it('survives hostile keys and record shapes, and prints nothing from the files', async () => {
    write(join(repo, '.mcp.json'), CLI_MCP);
    write(registry, `{"version":2,"plugins":{"__proto__":{"scope":"user","polluted":true},"constructor":[1],`
      + `"openlore@\\u001b[31m${SECRET}":[null,7,"x",{"scope":"user","installPath":"${SECRET}"}]}}`);
    write(join(home, '.claude', 'settings.json'), `{"enabledPlugins":{"__proto__":{"openlore@openlore":false}},"env":{"KEY":"${SECRET}"}}`);
    const result = await check();
    expect(result?.status).toBe('warn');
    expect(JSON.stringify(result)).not.toContain(SECRET);
    expect(JSON.stringify(result)).not.toContain('\\u001b');
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(({} as Record<string, unknown>)['openlore@openlore']).toBeUndefined();
  });

  it('does not treat inherited names as a plugin or as an off switch', async () => {
    write(join(repo, '.mcp.json'), CLI_MCP);
    // `enabledPlugins` that is not an object, and a value that is not a boolean, turn nothing off.
    installPlugin();
    write(join(home, '.claude', 'settings.json'), { enabledPlugins: ['openlore@openlore'] });
    write(join(repo, '.claude', 'settings.json'), { enabledPlugins: { 'openlore@openlore': 'false' } });
    expect((await check())?.status).toBe('warn');
    // Records that are not objects are not an install.
    installPlugin([null, 'user', 3]);
    expect(await check()).toBeNull();
    installPlugin([]);
    expect(await check()).toBeNull();
  });

  it.each([['an empty home', ''], ['a relative home', 'home']])('never reads user files through %s', async (_label, badHome) => {
    // A relative home would resolve inside the working directory, which a repository controls.
    expect(await checkPluginDoubleWiring(repo, badHome)).toBeNull();
    write(join(repo, '.mcp.json'), CLI_MCP);
    const result = await checkPluginDoubleWiring(repo, badHome);
    expect(result?.status).toBe('warn');
    expect(result?.detail).toBe('not assessed — the home directory is not known');
  });

  it('reads the registry and settings without changing them', async () => {
    installPlugin();
    write(join(home, '.claude', 'settings.json'), CLI_HOOKS);
    const { readFileSync, statSync } = await import('node:fs');
    const before = [registry, join(home, '.claude', 'settings.json')].map(f => [readFileSync(f, 'utf8'), statSync(f).mtimeMs]);
    await check();
    expect([registry, join(home, '.claude', 'settings.json')].map(f => [readFileSync(f, 'utf8'), statSync(f).mtimeMs])).toEqual(before);
  });
});
