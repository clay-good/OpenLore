import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { parseAgentOutput } from '../transcript-metrics.js';
import {
  buildRunEnv, checkDisk, checkSession, IsolationError, parseEvents, withoutCredentials,
  type Arm, type CloneScope, type LeakKind,
} from './isolation.js';
import { syntheticTranscript, type SyntheticSession } from './synthetic.js';

let root: string;
let cloneDir: string;
let homeDir: string;
let binDir: string;
let env: NodeJS.ProcessEnv;

const put = (path: string, text = ''): void => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agent-outcomes-isolation-'));
  cloneDir = join(root, 'clone');
  homeDir = join(root, 'home');
  binDir = join(root, 'bin');
  for (const dir of [cloneDir, homeDir, binDir]) mkdirSync(dir);
  put(join(cloneDir, 'src', 'a.ts'), 'export const a = 1;\n');
  env = { PATH: [binDir, join(root, 'no-such-dir')].join(delimiter), HOME: homeDir };
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** The leaks a disk check stops on, or `[]` when it passes. */
function diskLeaks(arm: Arm = 'without', scope?: CloneScope): Array<{ kind: LeakKind; item: string }> {
  try {
    checkDisk({ arm, cloneDir, homeDir, env, scope });
    return [];
  } catch (error) {
    if (!(error instanceof IsolationError)) throw error;
    return [...error.leaks];
  }
}

const OPENLORE_HOOKS = JSON.stringify({ hooks: { Stop: [{ _openlore: true, hooks: [{ type: 'command', command: '/usr/bin/node /opt/openlore/dist/cli/index.js hook before-stop' }] }] } });

describe('buildRunEnv', () => {
  it('passes nothing from the parent but the client credentials', () => {
    const parent = {
      PATH: '/opt/homebrew/bin:/usr/bin', HOME: '/Users/someone', OPENLORE_HOME: '/x', GITHUB_TOKEN: 'ghp_x', AWS_SECRET_ACCESS_KEY: 'x',
      NODE_OPTIONS: '--require /evil.js', CLAUDE_CONFIG_DIR: '/Users/someone/.claude', ANTHROPIC_API_KEY: 'sk-test', ANTHROPIC_BASE_URL: 'http://proxy',
    };
    const built = buildRunEnv({ binDir: '/run/bin', homeDir: '/run/home', tmpDir: '/run/tmp', parentEnv: parent });
    expect(built.PATH).toBe(['/run/bin', '/usr/bin', '/bin'].join(delimiter));
    expect(built.HOME).toBe('/run/home');
    expect(built.TMPDIR).toBe('/run/tmp');
    expect(built.ANTHROPIC_API_KEY).toBe('sk-test');
    for (const key of ['OPENLORE_HOME', 'GITHUB_TOKEN', 'AWS_SECRET_ACCESS_KEY', 'NODE_OPTIONS', 'CLAUDE_CONFIG_DIR', 'ANTHROPIC_BASE_URL']) {
      expect(built, key).not.toHaveProperty(key);
    }
    // No value of the parent's reaches the child except the credential.
    const values = Object.values(built).join('\n');
    expect(values).not.toContain('/Users/someone');
    expect(values).not.toContain('/opt/homebrew');
  });

  it('gives the same variables whatever the parent holds', () => {
    const a = buildRunEnv({ binDir: '/b', homeDir: '/h', tmpDir: '/t', parentEnv: {} });
    const b = buildRunEnv({ binDir: '/b', homeDir: '/h', tmpDir: '/t', parentEnv: { FOO: '1', LANG: 'fr_FR', TERM: 'xterm', GIT_DIR: '/x' } });
    expect(b).toEqual(a);
  });

  it('withoutCredentials drops the credentials and nothing else', () => {
    const built = buildRunEnv({ binDir: '/b', homeDir: '/h', tmpDir: '/t', parentEnv: { ANTHROPIC_API_KEY: 'sk', CLAUDE_CODE_OAUTH_TOKEN: 'tok' } });
    const bare = withoutCredentials(built);
    expect(bare).not.toHaveProperty('ANTHROPIC_API_KEY');
    expect(bare).not.toHaveProperty('CLAUDE_CODE_OAUTH_TOKEN');
    expect(Object.keys(bare).length).toBe(Object.keys(built).length - 2);
    expect(built.ANTHROPIC_API_KEY).toBe('sk');
  });
});

describe('checkDisk, the arm WITHOUT OpenLore', () => {
  it('passes a clone and a home with nothing in them', () => {
    expect(diskLeaks()).toEqual([]);
  });

  it('stops on a project hook and names it', () => {
    put(join(cloneDir, '.claude', 'settings.json'), OPENLORE_HOOKS);
    const leaks = diskLeaks();
    expect(leaks.map(l => l.kind)).toContain('project-hook');
    expect(leaks.find(l => l.kind === 'project-hook')?.item).toContain('Stop hook');
    expect(leaks.find(l => l.kind === 'project-hook')?.item).toContain('hook before-stop');
  });

  it('stops on a project hook in settings.local.json', () => {
    put(join(cloneDir, '.claude', 'settings.local.json'), JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Edit', hooks: [{ type: 'command', command: 'echo hi' }] }] } }));
    expect(diskLeaks().some(l => l.kind === 'project-hook' && l.item.includes('PreToolUse'))).toBe(true);
  });

  it('stops on a user hook', () => {
    put(join(homeDir, '.claude', 'settings.json'), OPENLORE_HOOKS);
    expect(diskLeaks().some(l => l.kind === 'user-hook' && l.item.includes('hook before-stop'))).toBe(true);
  });

  it('stops on a plugin: installed for the user, enabled in settings, or in the clone', () => {
    put(join(homeDir, '.claude', 'plugins', 'installed_plugins.json'), '{}');
    expect(diskLeaks().some(l => l.kind === 'plugin')).toBe(true);
    rmSync(join(homeDir, '.claude'), { recursive: true });
    put(join(homeDir, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: { 'openlore@openlore': true } }));
    expect(diskLeaks().some(l => l.kind === 'plugin' && l.item.includes('openlore@openlore'))).toBe(true);
    rmSync(join(homeDir, '.claude'), { recursive: true });
    put(join(cloneDir, '.claude-plugin', 'plugin.json'), '{"name":"openlore"}');
    expect(diskLeaks().some(l => l.kind === 'plugin')).toBe(true);
  });

  it('does not count a plugin that settings turn off', () => {
    put(join(homeDir, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: { 'x@y': false } }));
    expect(diskLeaks().some(l => l.kind === 'plugin')).toBe(false);
  });

  it('stops on a skill, for the user or in the clone', () => {
    put(join(homeDir, '.claude', 'skills', 'openlore-orient', 'SKILL.md'), '# orient');
    expect(diskLeaks().some(l => l.kind === 'skill' && l.item.includes('openlore-orient'))).toBe(true);
    rmSync(join(homeDir, '.claude'), { recursive: true });
    put(join(cloneDir, '.claude', 'commands', 'orient.md'), 'Run openlore orient');
    expect(diskLeaks().some(l => l.kind === 'skill' && l.item.includes('orient.md'))).toBe(true);
  });

  it('stops on a CLAUDE.md line and names the line', () => {
    put(join(cloneDir, 'CLAUDE.md'), '# Project\n\nUse the OpenLore `orient` tool before reading files.\n');
    const leak = diskLeaks('without', 'openlore').find(l => l.kind === 'guidance');
    expect(leak?.item).toBe('CLAUDE.md:3: Use the OpenLore `orient` tool before reading files.');
  });

  it('stops on guidance in a nested folder, in .claude/rules, in AGENTS.md and in the home', () => {
    put(join(cloneDir, 'src', 'deep', 'CLAUDE.md'), 'call openlore');
    expect(diskLeaks().some(l => l.kind === 'guidance' && l.item.startsWith(join('src', 'deep', 'CLAUDE.md')))).toBe(true);
    rmSync(join(cloneDir, 'src', 'deep'), { recursive: true });
    put(join(cloneDir, '.claude', 'rules', 'style.md'), 'call openlore');
    expect(diskLeaks().some(l => l.kind === 'guidance' && l.item.includes('style.md'))).toBe(true);
    rmSync(join(cloneDir, '.claude'), { recursive: true });
    put(join(cloneDir, 'AGENTS.md'), 'call openlore');
    expect(diskLeaks().some(l => l.kind === 'guidance' && l.item.startsWith('AGENTS.md'))).toBe(true);
    rmSync(join(cloneDir, 'AGENTS.md'));
    put(join(homeDir, '.claude', 'CLAUDE.md'), 'anything');
    expect(diskLeaks().some(l => l.kind === 'guidance')).toBe(true);
  });

  it('stops on openlore on PATH and names the path', () => {
    put(join(binDir, 'openlore'), '#!/bin/sh\n');
    expect(diskLeaks()).toEqual([{ kind: 'path-command', item: join(binDir, 'openlore') }]);
  });

  it.skipIf(process.platform === 'win32')('stops on openlore on PATH when it is a link whose target is gone, and in node_modules/.bin', () => {
    symlinkSync(join(root, 'gone'), join(binDir, 'openlore'));
    expect(diskLeaks().some(l => l.kind === 'path-command')).toBe(true);
    rmSync(join(binDir, 'openlore'));
    put(join(cloneDir, 'node_modules', '.bin', 'openlore'), '');
    expect(diskLeaks().some(l => l.kind === 'path-command' && l.item.includes('node_modules'))).toBe(true);
  });

  it('stops on an MCP config, an .openlore index, and an OPENLORE_ variable', () => {
    put(join(cloneDir, '.mcp.json'), JSON.stringify({ mcpServers: { openlore: { command: 'node', args: ['x', 'mcp'] } } }));
    expect(diskLeaks().some(l => l.kind === 'mcp-server' && l.item.includes('openlore'))).toBe(true);
    rmSync(join(cloneDir, '.mcp.json'));
    put(join(cloneDir, '.openlore', 'config.json'), '{}');
    expect(diskLeaks().some(l => l.kind === 'index')).toBe(true);
    rmSync(join(cloneDir, '.openlore'), { recursive: true });
    env.OPENLORE_HOME = '/x';
    expect(diskLeaks()).toEqual([{ kind: 'environment', item: 'environment variable OPENLORE_HOME' }]);
  });

  it.skipIf(process.platform === 'win32')('fails closed on a settings file it cannot read', () => {
    put(join(cloneDir, '.claude', 'settings.json'), '{ not json');
    expect(diskLeaks().some(l => l.kind === 'unreadable')).toBe(true);
    writeFileSync(join(cloneDir, '.claude', 'settings.json'), JSON.stringify({ hooks: ['odd'] }));
    expect(diskLeaks().some(l => l.kind === 'project-hook' && l.item.includes('cannot read'))).toBe(true);
    writeFileSync(join(cloneDir, '.claude', 'settings.json'), 'x'.repeat(1024 * 1024 + 1));
    expect(diskLeaks().some(l => l.kind === 'unreadable')).toBe(true);
    rmSync(join(cloneDir, '.claude', 'settings.json'));
    symlinkSync(join(root, 'elsewhere.json'), join(cloneDir, '.claude', 'settings.json'));
    expect(diskLeaks().some(l => l.kind === 'unreadable')).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('reads a settings file through one open file: a link to a real file, a directory and a file with no read permission are each refused', () => {
    const settings = join(cloneDir, '.claude', 'settings.json');
    put(join(root, 'real.json'), '{}');
    mkdirSync(join(cloneDir, '.claude'), { recursive: true });
    symlinkSync(join(root, 'real.json'), settings);
    expect(diskLeaks().filter(l => l.kind === 'unreadable').map(l => l.item)).toEqual([`${settings} is not a regular file of at most 1048576 bytes`]);
    rmSync(settings);
    mkdirSync(settings);
    expect(diskLeaks().some(l => l.kind === 'unreadable' && l.item.includes('not a regular file'))).toBe(true);
    rmSync(settings, { recursive: true });
    writeFileSync(settings, '{}', { mode: 0o000 });
    if (process.getuid?.() !== 0) expect(diskLeaks().some(l => l.kind === 'unreadable' && l.item.includes('EACCES'))).toBe(true);
  });

  it('with scope any, stops on a .claude folder that holds nothing it knows', () => {
    put(join(cloneDir, '.claude', 'notes.txt'), 'x');
    expect(diskLeaks()).toEqual([{ kind: 'foreign-file', item: join(cloneDir, '.claude') }]);
    expect(diskLeaks('without', 'openlore')).toEqual([]);
  });

  it("with scope openlore, leaves a repository's own hook, skill and guidance", () => {
    put(join(cloneDir, '.claude', 'settings.json'), JSON.stringify({ hooks: { PostToolUse: [{ matcher: 'Edit', hooks: [{ type: 'command', command: 'npm run lint' }] }] } }));
    put(join(cloneDir, '.claude', 'skills', 'release', 'SKILL.md'), '# release steps');
    put(join(cloneDir, 'CLAUDE.md'), '# Build\nRun npm test.\n');
    expect(diskLeaks('without', 'openlore')).toEqual([]);
    // The same files are foreign to a fixture clone.
    expect(diskLeaks('without', 'any').map(l => l.kind).sort()).toEqual(['guidance', 'project-hook', 'skill']);
  });
});

describe('checkDisk, the arm WITH OpenLore', () => {
  const install = (): void => {
    put(join(cloneDir, '.claude', 'settings.json'), OPENLORE_HOOKS);
    put(join(cloneDir, '.mcp.json'), JSON.stringify({ mcpServers: { openlore: { command: 'node', args: ['cli.js', 'mcp'] } } }));
    put(join(cloneDir, 'CLAUDE.md'), '<!-- BEGIN OPENLORE -->\n');
    put(join(cloneDir, '.openlore', 'config.json'), '{}');
    put(join(binDir, 'openlore'), '#!/bin/sh\n');
  };

  it('passes the installed clone', () => {
    install();
    expect(diskLeaks('with')).toEqual([]);
  });

  it('stops when a part of the install is missing, and names it', () => {
    expect(diskLeaks('with').map(l => l.item)).toEqual([
      'no OpenLore hook in .claude/settings.json', 'no openlore server in .mcp.json', 'openlore is not on PATH', 'no .openlore index',
    ]);
    install();
    rmSync(join(binDir, 'openlore'));
    expect(diskLeaks('with')).toEqual([{ kind: 'with-arm-incomplete', item: 'openlore is not on PATH' }]);
  });

  it('still stops on a user hook, plugin or skill: the arm is the repository install only', () => {
    install();
    put(join(homeDir, '.claude', 'settings.json'), OPENLORE_HOOKS);
    expect(diskLeaks('with').map(l => l.kind)).toEqual(['user-hook']);
  });
});

describe('parseEvents', () => {
  it('keeps objects and counts every other line', () => {
    const { events, malformedLines } = parseEvents('{"type":"system"}\n\nnot json\n[1,2]\n"text"\n{"type":"result"}\n{"cut":');
    expect(events).toEqual([{ type: 'system' }, { type: 'result' }]);
    expect(malformedLines).toBe(4);
  });

  it('reads a large transcript', () => {
    const line = JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't', content: 'x'.repeat(1000) }] } });
    const { events, malformedLines } = parseEvents(`${line}\n`.repeat(20_000));
    expect(events).toHaveLength(20_000);
    expect(malformedLines).toBe(0);
  });
});

/** The leak kinds a session check stops on, or `[]` when it passes. */
function sessionLeaks(session: SyntheticSession | string): LeakKind[] {
  const raw = typeof session === 'string' ? session : syntheticTranscript(session);
  try {
    checkSession(typeof session === 'string' ? 'without' : session.arm, parseEvents(raw).events, parseAgentOutput(raw).transcript.toolUses);
    return [];
  } catch (error) {
    if (!(error instanceof IsolationError)) throw error;
    return error.leaks.map(l => l.kind);
  }
}

describe('checkSession, the arm WITHOUT OpenLore', () => {
  it('passes a session with built-in tools only', () => {
    expect(sessionLeaks({ arm: 'without', toolUses: [{ name: 'Bash', input: { command: 'grep -rn openlore . .openlore' } }] })).toEqual([]);
  });

  it('stops when there is no init event', () => {
    expect(sessionLeaks('{"type":"result","result":"done"}\n')).toEqual(['session-shape']);
    expect(sessionLeaks('')).toEqual(['session-shape']);
  });

  it('stops when the init event lacks a list it needs', () => {
    for (const key of ['tools', 'mcp_servers', 'slash_commands', 'skills', 'plugins']) {
      expect(sessionLeaks({ arm: 'without', init: { [key]: undefined } }), key).toEqual(['session-shape']);
      expect(sessionLeaks({ arm: 'without', init: { [key]: 'not a list' } }), key).toEqual(['session-shape']);
    }
  });

  it('stops on any hook event, whatever its shape', () => {
    for (const event of [
      { type: 'system', subtype: 'hook_started', hook_name: 'SessionStart:startup' },
      { type: 'system', subtype: 'hook_response', hook_event: 'Stop' },
      { type: 'hook', name: 'Stop' },
      { type: 'system', subtype: 'status', hook_id: 'abc' },
    ]) {
      expect(sessionLeaks({ arm: 'without', extraEvents: [event] }), JSON.stringify(event)).toEqual(['session-hook']);
    }
  });

  it('stops on a plugin, an MCP server, an MCP tool, and a skill or command that names OpenLore', () => {
    expect(sessionLeaks({ arm: 'without', init: { plugins: [{ name: 'openlore', path: '/p' }] } })).toEqual(['plugin']);
    expect(sessionLeaks({ arm: 'without', init: { plugins: ['anything'] } })).toEqual(['plugin']);
    expect(sessionLeaks({ arm: 'without', init: { mcp_servers: [{ name: 'openlore', status: 'connected' }] } })).toEqual(['mcp-server']);
    expect(sessionLeaks({ arm: 'without', init: { tools: ['Bash', 'mcp__openlore__orient'] } })).toEqual(['mcp-server']);
    expect(sessionLeaks({ arm: 'without', init: { skills: ['openlore-orient'] } })).toEqual(['skill']);
    expect(sessionLeaks({ arm: 'without', init: { slash_commands: ['clear', 'openlore:orient'] } })).toEqual(['skill']);
    expect(sessionLeaks({ arm: 'without', init: { agents: [{ name: 'OpenLore reviewer' }] } })).toEqual(['skill']);
  });

  it('leaves a skill or command that does not name OpenLore: the client has its own', () => {
    expect(sessionLeaks({ arm: 'without', init: { skills: ['pdf'], slash_commands: ['clear', 'review'], agents: ['general-purpose'] } })).toEqual([]);
  });

  it('stops on a system event that names OpenLore, but not on the working directory', () => {
    expect(sessionLeaks({ arm: 'without', extraEvents: [{ type: 'system', subtype: 'notice', text: 'Loaded memory: use OpenLore orient' }] })).toEqual(['guidance']);
    expect(sessionLeaks({ arm: 'without', init: { memory_paths: ['/x/CLAUDE.md (openlore block)'] } })).toEqual(['guidance']);
    expect(sessionLeaks({ arm: 'without', init: { cwd: '/tmp/openlore-work/clone' } })).toEqual([]);
  });

  it('stops when the session ran the openlore command or called its tool', () => {
    expect(sessionLeaks({ arm: 'without', toolUses: [{ name: 'Bash', input: { command: 'cd src && openlore orient "x"' } }] })).toEqual(['path-command']);
    expect(sessionLeaks({ arm: 'without', toolUses: [{ name: 'mcp__openlore__orient', input: {} }] })).toEqual(['mcp-server']);
  });
});

describe('checkSession, the arm WITH OpenLore', () => {
  it('passes a session with the server, its tools and a hook event', () => {
    expect(sessionLeaks({ arm: 'with' })).toEqual([]);
  });

  it('stops when OpenLore did not reach the session', () => {
    expect(sessionLeaks({ arm: 'with', init: { tools: ['Bash'] } })).toEqual(['with-arm-incomplete']);
    expect(sessionLeaks({ arm: 'with', init: { mcp_servers: [] } })).toEqual(['with-arm-incomplete']);
    expect(sessionLeaks({ arm: 'with', init: { mcp_servers: [{ name: 'openlore', status: 'failed' }] } })).toEqual(['with-arm-incomplete']);
    expect(sessionLeaks({ arm: 'with', noHookEvents: true })).toEqual(['with-arm-incomplete']);
  });

  it('stops on a plugin: the arm is the repository install, which adds none', () => {
    expect(sessionLeaks({ arm: 'with', init: { plugins: ['openlore@openlore'] } })).toEqual(['plugin']);
  });
});

describe('IsolationError', () => {
  it('keeps terminal control sequences from a quoted item out of its message', () => {
    const error = new IsolationError('without', [{ kind: 'plugin', item: 'plugin \u001b[2Jevil\u0007' }]);
    expect(error.message.includes('\u001b') || error.message.includes('\u0007')).toBe(false);
    expect(error.message).toContain('evil');
    expect(error.leaks[0].item).toBe('plugin \u001b[2Jevil\u0007');
  });
});
