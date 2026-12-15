/**
 * Whether the OpenLore Claude Code plugin is installed for a repository (change:
 * ship-claude-code-plugin, task 2.3), read by `openlore doctor`.
 *
 * Claude Code records installed plugins in `~/.claude/plugins/installed_plugins.json` and turns
 * each on or off with `enabledPlugins` in its settings files. Both are the user's files and are
 * read as untrusted JSON: read-only, size-bounded, and nothing from them is returned but a state
 * and a reason written here. A file that cannot be read is "not assessed", never "absent".
 */
import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { readSettingsJson, readSmallRegularFile } from '../../core/services/hook-session.js';
import { assessHookWiring, claudeSettingsFiles } from './hook-wiring-health.js';

export type PluginInstallState =
  /** No registry, or no OpenLore plugin entry that applies to this repository. */
  | { state: 'absent' }
  | { state: 'installed' }
  /** Installed, and `enabledPlugins` turns it off. */
  | { state: 'disabled' }
  | { state: 'not-assessed'; reason: string };

/** A real registry is a few kilobytes. */
const MAX_REGISTRY_BYTES = 1024 * 1024;
const PLUGIN_NAME = 'openlore';

function isObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/** The registry's `plugins` object, `absent` when there is no registry, or why it was not read. */
function readRegistry(path: string): { plugins: Record<string, unknown> } | { reason: string } | 'absent' {
  try {
    const st = statSync(path);
    if (!st.isFile()) return { reason: 'it is not a regular file' };
    if (st.size > MAX_REGISTRY_BYTES) return { reason: 'it is larger than 1 MB' };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? 'absent' : { reason: 'it could not be read' };
  }
  // Opens once and checks the opened file again, so a file swapped after the stat is still bounded.
  const text = readSmallRegularFile(path, MAX_REGISTRY_BYTES, { followLink: true });
  if (text === undefined) return { reason: 'it could not be read' };
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return { reason: 'it is not valid JSON' };
  }
  if (!isObject(doc) || !isObject(doc.plugins)) return { reason: 'it does not have the expected shape' };
  return { plugins: doc.plugins };
}

function samePath(a: string, b: string, platform: NodeJS.Platform): boolean {
  const canonical = (p: string): string => {
    let out = resolve(p);
    try { out = realpathSync(out); } catch { /* compare the path as written */ }
    return platform === 'win32' ? out.toLowerCase() : out;
  };
  return canonical(a) === canonical(b);
}

/**
 * Does this install record apply to the repository? A project- or local-scope install names
 * the one project it serves; every other record (user scope, or a shape this reader does not
 * know) applies everywhere.
 */
function appliesHere(record: unknown, rootPath: string, platform: NodeJS.Platform): boolean {
  if (!isObject(record)) return false;
  if (record.scope !== 'project' && record.scope !== 'local') return true;
  return typeof record.projectPath === 'string' && samePath(record.projectPath, rootPath, platform);
}

/** An empty or relative home is not used: it would resolve inside the repository. */
function homeKnown(home: string): boolean {
  return !!home && isAbsolute(home);
}

/** The state of the OpenLore plugin for `rootPath`. `home` is the user's home directory. */
export function assessPluginInstall(
  rootPath: string,
  home: string,
  platform: NodeJS.Platform = process.platform,
): PluginInstallState {
  if (!homeKnown(home)) return { state: 'not-assessed', reason: 'the home directory is not known' };
  const registry = readRegistry(join(home, '.claude', 'plugins', 'installed_plugins.json'));
  if (registry === 'absent') return { state: 'absent' };
  if ('reason' in registry) {
    return { state: 'not-assessed', reason: `~/.claude/plugins/installed_plugins.json was not read: ${registry.reason}` };
  }

  // Registry keys are `<plugin>@<marketplace>`; the value is a list of install records.
  const ids = Object.entries(registry.plugins)
    .filter(([id, records]) => (id === PLUGIN_NAME || id.startsWith(`${PLUGIN_NAME}@`))
      && (Array.isArray(records) ? records : [records]).some(r => appliesHere(r, rootPath, platform)))
    .map(([id]) => id);
  if (ids.length === 0) return { state: 'absent' };

  // The most specific settings file that names a plugin decides: local, then project, then user.
  const settings = claudeSettingsFiles(rootPath, home).reverse().map(file => readSettingsJson(file)?.enabledPlugins);
  const disabled = (id: string): boolean => {
    for (const enabled of settings) {
      if (isObject(enabled) && Object.hasOwn(enabled, id) && typeof enabled[id] === 'boolean') return !enabled[id];
    }
    return false;
  };
  return { state: ids.every(disabled) ? 'disabled' : 'installed' };
}

/** The files that carry `openlore install` wiring for Claude Code, by display name. */
export interface CliWiring {
  /** Settings files with a hook group that `openlore install` marked. */
  hookFiles: string[];
  /** Files that register an `openlore` MCP server. */
  mcpFiles: string[];
}

/** What `openlore install` wired for Claude Code in this repository and, when known, the home. */
export async function assessCliWiring(rootPath: string, home: string): Promise<CliWiring> {
  const [user, project, local] = claudeSettingsFiles(rootPath, home);
  const withHome = homeKnown(home);
  const settings: Array<[string, string]> = [
    ...(withHome ? [['~/.claude/settings.json', user] as [string, string]] : []),
    ['.claude/settings.json', project],
    ['.claude/settings.local.json', local],
  ];
  const marked = new Set((await assessHookWiring(settings.map(([, file]) => file))).hooks.filter(h => h.marked).map(h => h.file));
  const mcp: Array<[string, string]> = [
    ['.mcp.json', join(rootPath, '.mcp.json')],
    ...(withHome ? [['~/.claude.json', join(home, '.claude.json')] as [string, string]] : []),
  ];
  const registers = (file: string): boolean => {
    const servers = readSettingsJson(file)?.mcpServers;
    return isObject(servers) && Object.hasOwn(servers, 'openlore') && !!servers.openlore;
  };
  return {
    hookFiles: settings.filter(([, file]) => marked.has(file)).map(([label]) => label),
    mcpFiles: mcp.filter(([, file]) => registers(file)).map(([label]) => label),
  };
}
