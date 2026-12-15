/**
 * Isolation rules for paired agent runs (change: gate-releases-on-agent-outcomes, task 2.1).
 *
 * The run WITHOUT OpenLore must have no OpenLore hook, tool, plugin, skill, guidance or command.
 * Three layers keep it so, and each one stops the run when it fails:
 *
 *   1. `buildRunEnv` builds the child's environment from an allowlist. Nothing is inherited, so the
 *      user's `PATH`, tokens and `OPENLORE_*` variables never reach either arm.
 *   2. `checkDisk` reads the clone, the run's home directory and the `PATH` before the session
 *      starts, and names anything that could reach the agent.
 *   3. `checkSession` reads the session's init and hook events after it ends.
 *
 * The event shape in layer 3 was written from Claude Code's documentation and help text; no real
 * session has confirmed it. So it fails closed: a missing init event, a missing list or an event it
 * cannot place stops the run with the reason, and the owner corrects the shape from a real
 * transcript. It never treats "not seen" as "not there".
 */
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, type Dirent } from 'node:fs';
import { delimiter, join, relative } from 'node:path';
import type { NormToolUse } from '../transcript-metrics.js';
import { runsOpenLore } from './shell-program.js';
import { sanitizeForTerminal } from '../../utils/misc.js';
import { composeSkipDirectories, DEPENDENCY_DIRECTORIES, VCS_DIRECTORIES } from '../../utils/skip-directories.js';

export type Arm = 'without' | 'with';

export type LeakKind =
  | 'project-hook' | 'user-hook' | 'session-hook' | 'plugin' | 'skill' | 'guidance' | 'path-command'
  | 'mcp-server' | 'index' | 'environment' | 'foreign-file' | 'unreadable' | 'session-shape'
  | 'with-arm-incomplete';

export interface Leak {
  kind: LeakKind;
  /** What was found, named so the owner can remove it: a hook command, a path, a line. */
  item: string;
}

/** The run stops: an item reached (or could reach) an arm it must not, or isolation cannot be shown. */
export class IsolationError extends Error {
  constructor(readonly arm: Arm, readonly leaks: readonly Leak[]) {
    super(`Run stopped (${arm === 'with' ? 'WITH' : 'WITHOUT'} OpenLore): ` + leaks.map(l => `${l.kind}: ${sanitizeForTerminal(l.item)}`).join('; '));
    this.name = 'IsolationError';
  }
}

/**
 * Which clone items count. `any`: every hook, skill, plugin, guidance file and MCP server (a
 * committed fixture has none, so each is foreign). `openlore`: only those that name OpenLore (a
 * pinned public repository may carry its own, and both arms get them alike).
 */
export type CloneScope = 'any' | 'openlore';

const OPENLORE = /openlore/i;
const MAX_CONFIG_BYTES = 1024 * 1024;
const MAX_WALK_ENTRIES = 50_000;
const GUIDANCE_FILES = new Set(['CLAUDE.md', 'CLAUDE.local.md', 'AGENTS.md', 'AGENTS.override.md']);
/** The guidance walk does not enter version-control or dependency trees. */
const SKIP_DIRECTORIES = composeSkipDirectories(VCS_DIRECTORIES, DEPENDENCY_DIRECTORIES);
const COMMAND_NAMES = ['openlore', 'openlore.cmd', 'openlore.exe', 'openlore.ps1'];
/** Credentials the client needs. Everything else in the parent's environment is dropped. */
const PASSED_THROUGH = ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN'] as const;

export interface RunEnvInput {
  /** The only directory on `PATH` besides the system ones: links to `node`, `git` and the client. */
  binDir: string;
  /** An empty directory used as `HOME`, so no user setting, plugin, skill or guidance is loaded. */
  homeDir: string;
  tmpDir: string;
  parentEnv?: NodeJS.ProcessEnv;
}

/** The whole environment of an agent session. `PATH` is `binDir` and the two system directories. */
export function buildRunEnv({ binDir, homeDir, tmpDir, parentEnv = process.env }: RunEnvInput): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: [binDir, '/usr/bin', '/bin'].join(delimiter),
    HOME: homeDir,
    TMPDIR: tmpDir,
    XDG_CONFIG_HOME: join(homeDir, '.config'),
    LANG: 'en_US.UTF-8',
    TERM: 'dumb',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_AUTHOR_NAME: 'agent', GIT_AUTHOR_EMAIL: 'agent@example.invalid',
    GIT_COMMITTER_NAME: 'agent', GIT_COMMITTER_EMAIL: 'agent@example.invalid',
    DISABLE_AUTOUPDATER: '1',
  };
  for (const key of PASSED_THROUGH) {
    const value = parentEnv[key];
    if (value) env[key] = value;
  }
  return env;
}

/** The same environment with no credential: for setup commands and for running held-out tests. */
export function withoutCredentials(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out = { ...env };
  for (const key of PASSED_THROUGH) delete out[key];
  return out;
}

const short = (text: string): string => {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > 200 ? `${line.slice(0, 200)}…` : line;
};

const present = (path: string): boolean => {
  try { lstatSync(path); return true; } catch { return false; }
};

/**
 * A small regular file's text, read through one open descriptor so the file that is checked is the
 * file that is read. `undefined` when there is no such file. Throws when it is a link, not a
 * regular file, too large, or cannot be read.
 */
function readRegular(path: string): string | undefined {
  const notRegular = (): Error => new Error(`${path} is not a regular file of at most ${MAX_CONFIG_BYTES} bytes`);
  let fd: number;
  try {
    // No link is followed, and a pipe left at the name does not block the open.
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    if (code === 'ELOOP') throw notRegular();
    throw new Error(`${path}: ${(error as Error).message}`, { cause: error });
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_CONFIG_BYTES) throw notRegular();
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

/** A small config file's text; `undefined` when absent; a leak when it cannot be read safely. */
function readSmall(path: string, leaks: Leak[]): string | undefined {
  try { return readRegular(path); } catch (error) {
    leaks.push({ kind: 'unreadable', item: (error as Error).message });
    return undefined;
  }
}

function entries(dir: string): Dirent[] {
  try { return readdirSync(dir, { withFileTypes: true }); } catch { return []; }
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The hooks and plugins one settings file turns on. */
function settingsLeaks(path: string, hookKind: 'project-hook' | 'user-hook', counts: (text: string) => boolean, leaks: Leak[]): void {
  const text = readSmall(path, leaks);
  if (text === undefined) return;
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch {
    leaks.push({ kind: 'unreadable', item: `${path} is not valid JSON` });
    return;
  }
  if (!isRecord(parsed)) return;
  if (parsed.hooks !== undefined) {
    const before = leaks.length;
    let understood = isRecord(parsed.hooks);
    for (const [event, groups] of Object.entries(isRecord(parsed.hooks) ? parsed.hooks : {})) {
      if (!Array.isArray(groups)) { understood = false; continue; }
      for (const group of groups) {
        const hooks = isRecord(group) && Array.isArray(group.hooks) ? group.hooks : undefined;
        if (!hooks) { understood = false; continue; }
        for (const hook of hooks) {
          const described = JSON.stringify(hook) ?? '';
          const marked = isRecord(group) && group._openlore === true;
          if (marked || counts(described)) {
            const command = isRecord(hook) && typeof hook.command === 'string' ? hook.command : described;
            leaks.push({ kind: hookKind, item: `${event} hook in ${path}: ${short(command)}` });
          }
        }
      }
    }
    // A `hooks` value this reader cannot walk may still run: name it instead of passing it.
    if (!understood && leaks.length === before) leaks.push({ kind: hookKind, item: `hooks in ${path} have a shape this check cannot read` });
  }
  if (isRecord(parsed.enabledPlugins)) {
    for (const [name, on] of Object.entries(parsed.enabledPlugins)) {
      if (on !== false && counts(name)) leaks.push({ kind: 'plugin', item: `plugin ${name} enabled in ${path}` });
    }
  }
}

/** Skills, commands and agents under one `.claude` directory. */
function extensionLeaks(claudeDir: string, counts: (text: string) => boolean, leaks: Leak[]): void {
  for (const folder of ['skills', 'commands', 'agents']) {
    for (const entry of entries(join(claudeDir, folder))) {
      const path = join(claudeDir, folder, entry.name);
      const body = entry.isDirectory() ? join(path, 'SKILL.md') : path;
      let text = entry.name;
      try { text += `\n${readRegular(body) ?? ''}`; } catch { /* the name alone */ }
      if (counts(text)) leaks.push({ kind: 'skill', item: path });
    }
  }
}

/** Guidance files anywhere in the clone: the agent loads a nested one when it reads that folder. */
function guidanceLeaks(cloneDir: string, scope: CloneScope, leaks: Leak[]): void {
  let seen = 0;
  const walk = (dir: string): void => {
    for (const entry of entries(dir)) {
      if (++seen > MAX_WALK_ENTRIES) return;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRECTORIES.has(entry.name)) walk(path);
        continue;
      }
      const inRules = /(^|[\\/])\.claude[\\/]rules([\\/]|$)/.test(relative(cloneDir, dir));
      if (!GUIDANCE_FILES.has(entry.name) && !(inRules && entry.name.endsWith('.md'))) continue;
      const rel = relative(cloneDir, path);
      const text = readSmall(path, leaks);
      if (text === undefined) continue;
      const lines = text.split('\n');
      const at = lines.findIndex(line => (scope === 'any' ? line.trim() !== '' : OPENLORE.test(line)));
      if (at >= 0) leaks.push({ kind: 'guidance', item: `${rel}:${at + 1}: ${short(lines[at])}` });
      else if (scope === 'any') leaks.push({ kind: 'guidance', item: rel });
    }
  };
  walk(cloneDir);
  if (seen > MAX_WALK_ENTRIES) leaks.push({ kind: 'unreadable', item: `${cloneDir} has more than ${MAX_WALK_ENTRIES} entries: guidance files were not all read` });
}

function mcpConfigLeaks(path: string, counts: (text: string) => boolean, leaks: Leak[]): void {
  const text = readSmall(path, leaks);
  if (text === undefined) return;
  let servers: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(text);
    if (isRecord(parsed) && isRecord(parsed.mcpServers)) servers = parsed.mcpServers;
  } catch {
    leaks.push({ kind: 'unreadable', item: `${path} is not valid JSON` });
    return;
  }
  for (const [name, server] of Object.entries(servers)) {
    if (counts(`${name} ${JSON.stringify(server)}`)) leaks.push({ kind: 'mcp-server', item: `MCP server ${name} in ${path}` });
  }
}

/** `openlore` as a command: in a `PATH` directory, or in the clone's `node_modules/.bin`. */
function commandLeaks(cloneDir: string, env: NodeJS.ProcessEnv): Leak[] {
  const leaks: Leak[] = [];
  const dirs = [...(env.PATH ?? '').split(delimiter).filter(Boolean), join(cloneDir, 'node_modules', '.bin')];
  for (const dir of dirs) {
    for (const name of COMMAND_NAMES) {
      if (present(join(dir, name))) leaks.push({ kind: 'path-command', item: join(dir, name) });
    }
  }
  return leaks;
}

/** Everything under the run's home directory that a client would load. The home starts empty, so each is foreign. */
function homeLeaks(homeDir: string): Leak[] {
  const leaks: Leak[] = [];
  const any = () => true;
  const claude = join(homeDir, '.claude');
  settingsLeaks(join(claude, 'settings.json'), 'user-hook', any, leaks);
  settingsLeaks(join(claude, 'settings.local.json'), 'user-hook', any, leaks);
  extensionLeaks(claude, any, leaks);
  for (const entry of entries(join(claude, 'plugins'))) leaks.push({ kind: 'plugin', item: join(claude, 'plugins', entry.name) });
  for (const name of [...GUIDANCE_FILES]) {
    for (const path of [join(claude, name), join(homeDir, name), join(homeDir, '.codex', name)]) {
      if (present(path)) leaks.push({ kind: 'guidance', item: path });
    }
  }
  for (const entry of entries(join(claude, 'rules'))) leaks.push({ kind: 'guidance', item: join(claude, 'rules', entry.name) });
  mcpConfigLeaks(join(homeDir, '.claude.json'), any, leaks);
  for (const name of ['.codex', '.agents']) {
    if (present(join(homeDir, name))) leaks.push({ kind: 'foreign-file', item: join(homeDir, name) });
  }
  return leaks;
}

/** Everything in the clone that could reach the arm WITHOUT OpenLore. */
function cloneLeaks(cloneDir: string, scope: CloneScope): Leak[] {
  const leaks: Leak[] = [];
  const counts = (text: string): boolean => scope === 'any' || OPENLORE.test(text);
  const claude = join(cloneDir, '.claude');
  settingsLeaks(join(claude, 'settings.json'), 'project-hook', counts, leaks);
  settingsLeaks(join(claude, 'settings.local.json'), 'project-hook', counts, leaks);
  extensionLeaks(claude, counts, leaks);
  for (const dir of [join(cloneDir, '.claude-plugin'), join(claude, 'plugins')]) {
    if (present(dir) && counts(entries(dir).map(e => e.name).join(' ') + (readSmall(join(dir, 'plugin.json'), []) ?? ''))) {
      leaks.push({ kind: 'plugin', item: dir });
    }
  }
  guidanceLeaks(cloneDir, scope, leaks);
  mcpConfigLeaks(join(cloneDir, '.mcp.json'), counts, leaks);
  if (present(join(cloneDir, '.openlore'))) leaks.push({ kind: 'index', item: join(cloneDir, '.openlore') });
  if (scope === 'any') {
    // A fixture clone has none of these at all, so one that holds nothing recognized is still foreign.
    for (const name of ['.claude', '.codex', '.agents']) {
      const path = join(cloneDir, name);
      if (present(path) && !leaks.some(l => l.item.includes(path))) leaks.push({ kind: 'foreign-file', item: path });
    }
  }
  return leaks;
}

export interface DiskCheckInput {
  arm: Arm;
  cloneDir: string;
  homeDir: string;
  /** The environment the session will get: its `PATH` is searched for the command. */
  env: NodeJS.ProcessEnv;
  scope?: CloneScope;
}

/** What the arm WITH OpenLore must have, as `openlore install --repo-only` writes it. */
function missingFromWithArm(cloneDir: string, env: NodeJS.ProcessEnv): Leak[] {
  const leaks: Leak[] = [];
  const hooks: Leak[] = [];
  settingsLeaks(join(cloneDir, '.claude', 'settings.json'), 'project-hook', OPENLORE.test.bind(OPENLORE), hooks);
  if (!hooks.some(l => l.kind === 'project-hook')) leaks.push({ kind: 'with-arm-incomplete', item: 'no OpenLore hook in .claude/settings.json' });
  const servers: Leak[] = [];
  mcpConfigLeaks(join(cloneDir, '.mcp.json'), text => /^openlore /.test(text), servers);
  if (!servers.some(l => l.kind === 'mcp-server')) leaks.push({ kind: 'with-arm-incomplete', item: 'no openlore server in .mcp.json' });
  if (!commandLeaks(cloneDir, env).length) leaks.push({ kind: 'with-arm-incomplete', item: 'openlore is not on PATH' });
  if (!present(join(cloneDir, '.openlore'))) leaks.push({ kind: 'with-arm-incomplete', item: 'no .openlore index' });
  return leaks;
}

/**
 * Check the files a session is about to see, before it starts. Throws {@link IsolationError} that
 * names each item. In both arms the home directory must hold nothing a client loads and the
 * environment must carry no `OPENLORE_*` variable.
 */
export function checkDisk({ arm, cloneDir, homeDir, env, scope = 'any' }: DiskCheckInput): void {
  const leaks = homeLeaks(homeDir);
  for (const key of Object.keys(env)) {
    if (OPENLORE.test(key)) leaks.push({ kind: 'environment', item: `environment variable ${key}` });
  }
  if (arm === 'without') leaks.push(...cloneLeaks(cloneDir, scope), ...commandLeaks(cloneDir, env));
  else leaks.push(...missingFromWithArm(cloneDir, env));
  if (leaks.length) throw new IsolationError(arm, leaks);
}

// ── Session events ───────────────────────────────────────────────────────────

export type SessionEvent = Record<string, unknown>;

export interface ParsedEvents {
  events: SessionEvent[];
  /** Lines that are not a JSON object. A scored run has none: an event could hide in one. */
  malformedLines: number;
}

/** The session's `stream-json` output as events. Nothing throws; a bad line is counted. */
export function parseEvents(raw: string): ParsedEvents {
  const events: SessionEvent[] = [];
  let malformedLines = 0;
  for (const line of raw.split('\n')) {
    const text = line.trim();
    if (!text) continue;
    try {
      const value: unknown = JSON.parse(text);
      if (isRecord(value)) events.push(value); else malformedLines++;
    } catch { malformedLines++; }
  }
  return { events, malformedLines };
}

/** The lists an init event must have for this check to mean anything. */
const INIT_LISTS = ['tools', 'mcp_servers', 'slash_commands', 'skills', 'plugins'] as const;

const entryName = (v: unknown): string => (typeof v === 'string' ? v : isRecord(v) && typeof v.name === 'string' ? v.name : JSON.stringify(v) ?? '');

function isHookEvent(event: SessionEvent): boolean {
  const subtype = typeof event.subtype === 'string' ? event.subtype : '';
  const type = typeof event.type === 'string' ? event.type : '';
  return /hook/i.test(subtype) || /hook/i.test(type) || 'hook_event' in event || 'hook_name' in event || 'hook_id' in event;
}

const hookName = (event: SessionEvent): string =>
  short(String(event.hook_name ?? event.hook_event ?? event.subtype ?? event.type ?? 'hook'));

/**
 * Check a finished session from its own events. Throws {@link IsolationError}.
 *
 * WITHOUT OpenLore: no MCP server or tool, no plugin, no hook event at all, no skill, command or
 * agent that names OpenLore, no system event that names it, and no tool call that reaches it.
 * WITH OpenLore: the openlore server is connected, its tools are listed, at least one hook ran, and
 * no plugin is loaded (the arm is `install --repo-only`, which adds none).
 */
export function checkSession(arm: Arm, events: readonly SessionEvent[], toolUses: readonly NormToolUse[]): void {
  const init = events.find(e => e.type === 'system' && e.subtype === 'init');
  if (!init) throw new IsolationError(arm, [{ kind: 'session-shape', item: 'the session has no init event, so its tools, servers, plugins and skills are not known' }]);
  const missing = INIT_LISTS.filter(key => !Array.isArray(init[key]));
  if (missing.length) {
    throw new IsolationError(arm, [{ kind: 'session-shape', item: `the init event has no ${missing.join(', ')} list: this check was written for another event shape` }]);
  }
  const list = (key: string): string[] => (Array.isArray(init[key]) ? (init[key] as unknown[]).map(entryName) : []);
  const tools = list('tools');
  const servers = Array.isArray(init.mcp_servers) ? init.mcp_servers as unknown[] : [];
  const hooks = events.filter(isHookEvent);
  const leaks: Leak[] = [];

  for (const plugin of list('plugins')) leaks.push({ kind: 'plugin', item: `plugin ${short(plugin)} is loaded in the session` });

  if (arm === 'with') {
    if (!tools.some(t => t.startsWith('mcp__openlore__'))) leaks.push({ kind: 'with-arm-incomplete', item: 'the session lists no mcp__openlore__ tool' });
    const server = servers.find(s => entryName(s) === 'openlore');
    if (server === undefined) leaks.push({ kind: 'with-arm-incomplete', item: 'the session lists no openlore MCP server' });
    else if (isRecord(server) && server.status !== 'connected') leaks.push({ kind: 'with-arm-incomplete', item: `the openlore MCP server is ${short(String(server.status))}, not connected` });
    if (!hooks.length) leaks.push({ kind: 'with-arm-incomplete', item: 'the session has no hook event: hooks did not run, or hook events are not in the output' });
    if (leaks.length) throw new IsolationError(arm, leaks);
    return;
  }

  for (const tool of tools.filter(t => t.startsWith('mcp__'))) leaks.push({ kind: 'mcp-server', item: `tool ${short(tool)} is listed in the session` });
  for (const server of servers) leaks.push({ kind: 'mcp-server', item: `MCP server ${short(entryName(server))} is listed in the session` });
  for (const key of ['skills', 'slash_commands', 'agents']) {
    for (const name of list(key).filter(n => OPENLORE.test(n))) leaks.push({ kind: 'skill', item: `${key} entry ${short(name)}` });
  }
  for (const hook of hooks) leaks.push({ kind: 'session-hook', item: `hook event ${hookName(hook)}` });
  for (const use of toolUses) {
    if (use.name.startsWith('mcp__openlore__')) leaks.push({ kind: 'mcp-server', item: `the session called ${use.name}` });
    else if (use.name === 'Bash' && typeof use.input.command === 'string' && runsOpenLore(use.input.command)) {
      leaks.push({ kind: 'path-command', item: `the session ran: ${short(use.input.command)}` });
    }
  }
  // Last, for what the checks above could not place: a system event that names OpenLore anywhere.
  if (!leaks.length) {
    for (const event of events) {
      if (event.type !== 'system') continue;
      // The working directory is the harness's own path, not something the session loaded.
      const text = JSON.stringify({ ...event, cwd: undefined }) ?? '';
      const at = text.search(OPENLORE);
      if (at >= 0) leaks.push({ kind: 'guidance', item: `a system event names OpenLore: ${short(text.slice(Math.max(0, at - 60), at + 60))}` });
    }
  }
  if (leaks.length) throw new IsolationError(arm, leaks);
}
