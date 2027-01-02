#!/usr/bin/env node
/** Exercise the built shared installer for all four primary agents, without accounts or models. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const cli = fileURLToPath(new URL('../dist/cli/index.js', import.meta.url));
const root = mkdtempSync(join(tmpdir(), 'openlore-agents-'));
const repo = join(root, 'repo');
const home = join(root, 'home');
const agents = ['claude-code', 'codex', 'gemini', 'pi'];
const env = {
  ...process.env,
  OPENLORE_HOME: home,
  OPENLORE_GLOBAL_CONFIG: join(home, 'config.json'),
  OPENLORE_SETTINGS_RUNTIME_DIR: join(home, 'settings-writes'),
  OPENLORE_NO_AUTO_ANALYZE: '1',
};
const run = (...args) => execFileSync(process.execPath, [cli, ...args], { cwd: repo, env, stdio: 'pipe', timeout: 60_000 });
const read = path => readFileSync(join(home, path), 'utf8');
const json = path => JSON.parse(read(path));
try {
  mkdirSync(repo);
  for (const marker of ['.claude', '.codex', '.gemini', '.pi']) mkdirSync(join(home, marker), { recursive: true });
  run('install', '--no-analyze');
  const paths = ['.claude.json', '.claude/settings.json', '.codex/config.toml', '.codex/hooks.json', '.gemini/settings.json', '.pi/agent/extensions/openlore.js'];
  const before = paths.map(read);
  for (const path of ['.claude.json', '.gemini/settings.json']) {
    const entry = json(path).mcpServers.openlore;
    assert.equal(realpathSync(entry.command), realpathSync(process.execPath));
    assert.deepEqual(entry.args, [cli, 'mcp', '--preset', 'substrate']);
    execFileSync(entry.command, [entry.args[0], '--version'], { cwd: repo, env, stdio: 'pipe', timeout: 30_000 });
  }
  assert.match(read('.codex/config.toml'), /mcp_servers\.openlore/);
  const gemini = json('.gemini/settings.json');
  assert.deepEqual(Object.keys(gemini.hooks).sort(), ['AfterAgent', 'AfterTool', 'BeforeAgent']);
  const hook = gemini.hooks.BeforeAgent[0].hooks[0].command;
  const hookInput = JSON.stringify({ session_id: 'smoke', cwd: repo, hook_event_name: 'BeforeAgent', prompt: '' });
  const output = process.platform === 'win32'
    ? execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', hook], { cwd: repo, env, input: hookInput, encoding: 'utf8', timeout: 30_000 })
    : execFileSync('bash', ['-c', hook], { cwd: repo, env, input: hookInput, encoding: 'utf8', timeout: 30_000 });
  assert.equal(typeof JSON.parse(output), 'object');
  const pi = await import(pathToFileURL(join(home, '.pi/agent/extensions/openlore.js')).href);
  assert.equal(typeof pi.default, 'function');
  run('install', '--no-analyze');
  assert.deepEqual(paths.map(read), before, 'reinstall must not rewrite existing configuration');
  for (const agent of agents) run('install', '--agent', agent, '--uninstall', '--no-analyze');
  assert.equal(json('.claude.json').mcpServers?.openlore, undefined);
  assert.equal(json('.gemini/settings.json').mcpServers?.openlore, undefined);
  assert.doesNotMatch(read('.codex/config.toml'), /mcp_servers\.openlore/);
  console.log(`Shared install, launch, reinstall, and uninstall passed: ${agents.join(', ')}`);
} finally {
  rmSync(root, { recursive: true, force: true });
}
