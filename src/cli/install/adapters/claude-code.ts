/**
 * claude-code adapter — appends the OpenLore instruction block to CLAUDE.md
 * (creating it if absent), registers the OpenLore MCP server in `.mcp.json`
 * (the project-scope file Claude Code actually reads for MCP), and adds a
 * SessionStart hook to `.claude/settings.json`.
 *
 * NB: Claude Code loads MCP servers only from `.mcp.json` (project),
 * `~/.claude.json`, or `claude mcp add` — never from `.claude/settings.json`.
 * Earlier versions wrote `mcpServers.openlore` to `settings.json`, so the
 * server never loaded; `apply` now migrates that stale entry away.
 */

import { lstat, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { applyMarkdownBlock, uninstallMarkdownBlock, hasManagedBlock } from './markdown-block.js';
import { mergeEntries, readMeta, removeManaged, isHandEdited, editJsonPreservingFormat, honoredManagedPaths, type JsonPathEdit } from '../json-managed.js';
import { previewCreate, previewDiff } from '../diff.js';
import type { Adapter, ApplyContext, ApplyResult, PlannedChange } from './types.js';
import { LEAN_DEFAULT_PRESET } from '../../../constants.js';
import { formatGuardedHookCommand, formatPlatformCommand, isOpenloreCliEntryPath, resolveOpenloreCommand, windowsCommandHazard } from '../../../utils/platform-command.js';
import { confinedAtomicWriteFile, confinedMkdir, confinedUnlink, safeJoin } from '../../../utils/path-confinement.js';
import { isGuardedWriteFailure, withGuardedConfigWrite } from '../guarded-config-write.js';
import { readRegularFile } from '../../../utils/regular-file.js';

const MD_FILE = 'CLAUDE.md';
const SETTINGS_PATH = '.claude/settings.json';
const SETTINGS_LOCAL_PATH = '.claude/settings.local.json';
const MCP_PATH = '.mcp.json';
/** The argv OpenLore owns in Claude Code's single custom status-line slot. Its last flag is the marker. */
const STATUSLINE_ARGS = ['statusline', '--installed-by-openlore'] as const;

/**
 * Is this the status line OpenLore installed? Identified by the trailing marker argv, NOT by the
 * exact command string: the command embeds this host's node/CLI path (#449), which changes when
 * openlore is reinstalled, Node is upgraded, or the platform format changes. An exact match would
 * then read our own entry as the user's — install would refuse to refresh a dead path and
 * uninstall would strand it. Matching the marker also needs no command formatting, so removal
 * still works on a host whose paths cannot be quoted (change: harden-windows-hook-quoting).
 * Users who compose their own status line are told to call the UNMARKED `openlore statusline`.
 */
function isOpenLoreStatusLine(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const { type, command } = value as Record<string, unknown>;
  return type === 'command' && typeof command === 'string'
    && /(^|\s)statusline --installed-by-openlore$/.test(command.trim());
}

function managedStatusLineCommand(
  platform: NodeJS.Platform,
  runtime: ApplyContext['platformCommandRuntime'],
): string {
  return formatPlatformCommand(resolveOpenloreCommand([...STATUSLINE_ARGS], platform, runtime), platform);
}

/**
 * The repo-scope grant: the whole `openlore` command family, in ONE repository the
 * operator chose to wire.
 */
const OPENLORE_PERMISSION = 'Bash(openlore:*)';

/**
 * The user-scope grant, deliberately narrower.
 *
 * A user-scope permission applies in EVERY repository the agent is ever pointed at,
 * hostile ones included — and `openlore` is not a read-only command family:
 * `decisions`/`enforce`/`drift --install-hook` write executable git hooks, `install`
 * rewrites agent configuration, `serve`/`mcp` open listeners. Granting all of that
 * everywhere, with no approval prompt, is a bigger thing than the user asked a bare
 * `openlore install` for, so the user scope grants only the read-only orientation
 * command the workflow actually leans on. The broad grant stays opt-in: run
 * `openlore install` inside the repository that needs it (repo scope), or add the
 * wider rule by hand.
 *
 * This does NOT gate the SessionStart/UserPromptSubmit hooks. Those are wired as an
 * absolute `<node> <…>/dist/cli/index.js orient …` (or the `npx --yes openlore …`
 * fallback), which `Bash(openlore:*)` never matched either — and hook commands do
 * not consult `permissions.allow` at all. Verified against `managedHooks`/
 * `resolveOpenloreCommand` before narrowing.
 */
const OPENLORE_USER_PERMISSION = 'Bash(openlore orient:*)';

/** Every permission spelling OpenLore has written, so uninstall cleans up after an older install too. */
const OPENLORE_PERMISSIONS: readonly string[] = [OPENLORE_PERMISSION, OPENLORE_USER_PERMISSION];

/** Where Claude Code reads each managed file, per scope. */
interface ClaudeLayout {
  /** Instruction block file, relative to the scope root. */
  md: string;
  /** File Claude Code actually reads MCP servers from, relative to the scope root. */
  mcp: string;
  /** Hook settings file, relative to the scope root. */
  settings: string;
  /** File carrying the OpenLore Bash permission, relative to the scope root. */
  permissions: string;
  /** The permission written there (see {@link OPENLORE_PERMISSION}). */
  permission: string;
  /**
   * May a file that holds nothing but OpenLore entries be deleted on uninstall?
   * False for the user scope: `~/.claude.json` is Claude Code's own account state,
   * never ours to remove even if our removal happened to empty our view of it.
   */
  mayDeleteMcpFile: boolean;
  /**
   * Same question for the settings file. Also false for the user scope: Claude Code
   * writes `~/.claude/settings.json` itself (as `{}` on a fresh profile), so an
   * `install` → `uninstall` round trip must not delete a file we did not create.
   */
  mayDeleteSettingsFile: boolean;
}

/**
 * User scope mirrors the repo footprint into the files Claude Code reads for
 * EVERY project (change: unify-onboarding-entrypoint):
 *   `~/.claude.json`            — user-scope MCP servers
 *   `~/.claude/settings.json`   — user-scope hooks AND permissions
 *   `~/.claude/CLAUDE.md`       — user-scope instructions
 * Project scope wins over user scope inside Claude Code itself, so a repo that
 * was wired explicitly keeps its own entry.
 */
const LAYOUTS: Record<'repo' | 'user', ClaudeLayout> = {
  repo: {
    md: MD_FILE,
    mcp: MCP_PATH,
    settings: SETTINGS_PATH,
    permissions: SETTINGS_LOCAL_PATH,
    permission: OPENLORE_PERMISSION,
    mayDeleteMcpFile: true,
    mayDeleteSettingsFile: true,
  },
  user: {
    md: '.claude/CLAUDE.md',
    mcp: '.claude.json',
    settings: SETTINGS_PATH,
    permissions: SETTINGS_PATH,
    permission: OPENLORE_USER_PERMISSION,
    mayDeleteMcpFile: false,
    mayDeleteSettingsFile: false,
  },
};

function layoutFor(ctx: ApplyContext): ClaudeLayout {
  return LAYOUTS[ctx.scope ?? 'repo'];
}

/**
 * Write options for a managed file in this scope.
 *
 * An existing file keeps its own mode (`preserveMode`). A user-scope JSON config
 * OpenLore CREATES is `0600`, not the umask default: `~/.claude.json` and
 * `~/.claude/settings.json` are where Claude Code keeps account state, it creates
 * them `0600` itself, and `open(O_CREAT)` never lowers the mode of a file that
 * already exists — so whoever creates the file first decides. On a shared host,
 * OpenLore getting there first must not be the reason that state is world-readable
 * (change: unify-onboarding-entrypoint).
 *
 * Scope note: this covers the JSON configs written here. `~/.claude/CLAUDE.md` goes
 * through the shared markdown-block helper and keeps the default mode — it holds
 * generated instructions, not account state.
 */
function writeOptionsFor(ctx: ApplyContext): { preserveMode: true; mode?: number } {
  return ctx.scope === 'user' ? { preserveMode: true, mode: 0o600 } : { preserveMode: true };
}

/**
 * Publish a managed file, refusing rather than clobbering a concurrent writer.
 *
 * The repo scope keeps the plain last-writer-wins rename: OpenLore is effectively
 * the only writer of `.mcp.json` / `.claude/settings.local.json` during an install.
 * The USER scope does not have that luxury — `~/.claude.json` is rewritten by any
 * running Claude Code, and bare `openlore install` is precisely the command a user
 * runs with their agent open. There, the write is a compare-and-swap against the
 * exact bytes we read: a concurrent write loses nothing, because ours refuses.
 *
 * Returns false when the target moved under us; the caller reports that instead of
 * claiming a write that did not happen (change: unify-onboarding-entrypoint).
 */
async function publishManagedFile(
  ctx: ApplyContext,
  path: string,
  data: string,
  observedRaw: string | null,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  await confinedMkdir(ctx.root, dirname(path), { recursive: true, ...(ctx.scope === 'user' ? { mode: 0o700 } : {}) });
  const options = writeOptionsFor(ctx);
  if (ctx.scope !== 'user') {
    await confinedAtomicWriteFile(ctx.root, path, data, options);
    return { ok: true };
  }

  // The compare-and-swap branch of confinedAtomicWriteFile moves the target aside
  // before republishing it, so it REQUIRES the caller to serialize and to leave a
  // recovery journal — otherwise a crash in that window leaves ~/.claude.json
  // missing and nothing ever puts it back. `openlore setup` already had this right;
  // the machinery is now shared (change: unify-onboarding-entrypoint).
  const result = await withGuardedConfigWrite(ctx.root, path, async recoveryJournalPath => {
    // Re-observe INSIDE the lock. The caller's snapshot was taken before it, and
    // the recovery step above can legitimately change the file — completing an
    // interrupted publication is its whole job. Comparing against a pre-lock
    // snapshot reported "another process changed it" for OpenLore's own recovery.
    //
    // lstat, not stat: the confinement layer checks identity with lstat, and a
    // SYMLINKED target is a confinement problem, not a concurrency one. Diagnosing
    // it as contention sent a user whose ~/.claude.json is symlinked into a
    // dotfiles repository into a retry loop that could never succeed.
    let identity: Awaited<ReturnType<typeof lstat>> | null = null;
    try {
      identity = await lstat(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (identity !== null && !identity.isFile()) {
      return { ok: false as const, reason: 'it is a symbolic link or another non-regular file, which OpenLore will not write through' };
    }
    const currentRaw = identity === null ? null : await readRawOrNull(path);
    if (currentRaw !== observedRaw) {
      return {
        ok: false as const,
        reason: currentRaw === null || observedRaw === null
          ? 'it appeared or vanished between being read and being written'
          : 'it changed between being read and being written',
      };
    }
    try {
      await confinedAtomicWriteFile(ctx.root, path, data, {
        ...options,
        expectedIdentity: identity,
        ...(currentRaw !== null ? { expectedContent: currentRaw } : {}),
        recoveryJournalPath,
      });
      return { ok: true as const };
    } catch (error) {
      if (/Confined write conflict/.test((error as Error).message)) {
        return { ok: false as const, reason: 'another process changed it during this install' };
      }
      throw error;
    }
  });
  if (isGuardedWriteFailure(result)) return { ok: false, reason: result.reason };
  return result;
}


/**
 * MCP server registration. Wires `openlore mcp --preset <name>`: the caller's
 * preset when given, else the lean default surface (`LEAN_DEFAULT_PRESET`, the
 * benchmark-cleared substrate core — ADR-0023). The preset is always emitted
 * explicitly so the wired surface is visible in `.mcp.json` and never relies on
 * the bare-command default (change: default-to-lean-tool-surface).
 */
function mcpEntry(
  preset: string | undefined,
  platform: NodeJS.Platform,
  runtime: ApplyContext['platformCommandRuntime'],
): { command: string; args: string[] } {
  return resolveOpenloreCommand(
    ['mcp', '--preset', preset ?? LEAN_DEFAULT_PRESET],
    platform,
    runtime,
  );
}

/**
 * Each OpenLore hook group is marked with `_openlore: true` so we can identify
 * (and replace, or remove on uninstall) just our group without touching any
 * other hooks the user may have configured. Claude Code ignores unknown fields
 * on matcher groups.
 *
 * Two groups are wired:
 *   - SessionStart   → whole-repo orientation primer (`orient --json`).
 *   - UserPromptSubmit → task-scoped injection (`orient --inject`), which runs
 *     orient against the submitted prompt and injects a bounded, ignorable
 *     block so the first turn begins already oriented
 *     (change: add-task-scoped-context-injection).
 *
 * The keys and argv live here, SEPARATE from the formatted command, because uninstall needs
 * only the keys: it identifies our groups by the `_openlore` marker. Formatting a command on
 * that path would let an unformattable path (see `windowsCommandHazard`) throw during
 * REMOVAL, stranding the very hooks uninstall exists to take out
 * (change: harden-windows-hook-quoting).
 */
interface ManagedHook {
  key: string;
  args: readonly string[];
  /**
   * An agent-loop moment (change: add-agent-loop-hook-surfaces). Its group carries
   * `_openloreHook: <moment>` and is identified by that alone, so it never touches another
   * `_openlore` group on the same event (the opt-in `check-edit` PostToolUse hook).
   */
  moment?: string;
  /** Tool-name matcher for tool events (the edit tools). */
  matcher?: string;
  /** Hook timeout, in seconds. */
  timeout?: number;
  /**
   * Run through this sibling of the CLI entry instead of `index.js`: a fast entry that settles the
   * common case before it loads the CLI (change: add-first-touch-file-briefing).
   */
  entry?: 'hook-read.js';
  /** Wired by a repository install only, never at user scope (it fires on every read). */
  repoOnly?: true;
}

const EDIT_TOOLS = 'Edit|Write|MultiEdit|NotebookEdit';

/** Exported so the Claude Code plugin's hooks are checked against the same moments (plugin-manifest.test.ts). */
export const MANAGED_HOOKS: ReadonlyArray<ManagedHook> = [
  { key: 'SessionStart', args: ['orient', '--json'] },
  { key: 'UserPromptSubmit', args: ['orient', '--inject'] },
  // The first touch of a file: briefed once per session; a repeat read exits in the fast entry.
  { key: 'PostToolUse', args: ['hook', 'after-read'], moment: 'after-read', matcher: 'Read', timeout: 10, entry: 'hook-read.js', repoOnly: true },
  { key: 'PreToolUse', args: ['hook', 'before-edit'], moment: 'before-edit', matcher: EDIT_TOOLS, timeout: 15 },
  // Shell calls too: a test run is recorded so the stop receipt can name edits made after it.
  { key: 'PostToolUse', args: ['hook', 'after-tools'], moment: 'after-tools', matcher: `${EDIT_TOOLS}|Bash`, timeout: 30 },
  // A failing shell command (a failed test run) arrives as a tool failure in Claude Code.
  { key: 'PostToolUseFailure', args: ['hook', 'after-tools'], moment: 'after-tools', matcher: 'Bash', timeout: 30 },
  { key: 'Stop', args: ['hook', 'before-stop'], moment: 'before-stop', timeout: 90 },
  { key: 'SessionStart', args: ['hook', 'after-compact'], moment: 'after-compact', matcher: 'compact', timeout: 60 },
  // A sub-agent's task is queued from the parent's Agent call (SubagentStart does not carry it).
  { key: 'PreToolUse', args: ['hook', 'before-subagent'], moment: 'before-subagent', matcher: 'Agent|Task', timeout: 10 },
  { key: 'SubagentStart', args: ['hook', 'subagent-start'], moment: 'subagent-start', timeout: 30 },
];

/**
 * The user-scope guard of a loop moment: outside a project with `.openlore/`, the hook exits before
 * Node starts. The session-start and prompt hooks do not get it: they are what sets OpenLore up in
 * a new repository or worktree (change: user-scope-loop-hooks).
 */
export const USER_SCOPE_PROJECT_GUARD = '[ -d "${CLAUDE_PROJECT_DIR:-.}/.openlore" ] || exit 0; ';

/**
 * Whether this install wires `def`: a repository-only hook is left out of the user scope, and a
 * hook with its own fast entry is left out when no built entry can be wired (the `npx` form would
 * pay the whole CLI start on every event it exists to make cheap).
 */
function wiredHere(def: ManagedHook, platform: NodeJS.Platform, runtime: ApplyContext['platformCommandRuntime'], scope: 'repo' | 'user'): boolean {
  if (scope === 'user' && def.repoOnly) return false;
  if (!def.entry) return true;
  const [entry] = resolveOpenloreCommand(def.args, platform, runtime, def.entry).args;
  return !!entry && entry.split('\\').join('/').endsWith(`/cli/${def.entry}`);
}

/** The hook keys OpenLore manages, with commands resolved for the generating host. */
function managedHooks(
  platform: NodeJS.Platform,
  runtime: ApplyContext['platformCommandRuntime'],
  scope: 'repo' | 'user' = 'repo',
): ReadonlyArray<{ def: ManagedHook; command: string }> {
  return MANAGED_HOOKS.filter(def => wiredHere(def, platform, runtime, scope)).map(def => {
    // The user-scope form stands down where a repository wires the same hook itself.
    const args = scope === 'user' ? [...def.args, '--scope', 'user'] : def.args;
    // Guarded: a hook whose runtime is gone exits 0 silently (change: hook-reliability, task 8.1).
    const command = formatGuardedHookCommand(resolveOpenloreCommand(args, platform, runtime, def.entry), platform);
    return { def, command: scope === 'user' && def.moment ? USER_SCOPE_PROJECT_GUARD + command : command };
  });
}

/**
 * Why the hook commands cannot be written for this host, or `null` when they can.
 *
 * Checked BEFORE the write so an unformattable path refuses one file with an actionable
 * reason, instead of `formatPlatformCommand` throwing out of a project-scope adapter —
 * which `runInstall` rethrows, taking down a whole install over one config field.
 */
function hookCommandHazard(
  platform: NodeJS.Platform,
  runtime: ApplyContext['platformCommandRuntime'],
): string | null {
  if (platform !== 'win32') return null;
  for (const { args, entry } of MANAGED_HOOKS) {
    const hazard = windowsCommandHazard(resolveOpenloreCommand(args, platform, runtime, entry));
    if (hazard) return `the hook command path (${hazard.part}) contains ${hazard.reason}`;
  }
  return null;
}

function ourHookGroup(command: string, def: ManagedHook): Record<string, unknown> {
  return {
    matcher: def.matcher ?? '',
    _openlore: true,
    ...(def.moment ? { _openloreHook: def.moment } : {}),
    hooks: [{ type: 'command', command, ...(def.timeout ? { timeout: def.timeout } : {}) }],
  };
}

/** Whether `entry` is the group install manages for `def` (a loop moment's marker, or the plain marker). */
function isOurHookEntry(entry: unknown, def: ManagedHook): boolean {
  if (!entry || typeof entry !== 'object') return false;
  const e = entry as Record<string, unknown>;
  if (def.moment) return e._openlore === true && e._openloreHook === def.moment;
  return e._openlore === true && e._openloreHook === undefined;
}

/** Replace our marker-identified group in `existing`, leaving user-authored entries untouched. */
function mergeOurHook(existing: unknown, command: string, def: ManagedHook): unknown[] {
  const arr = Array.isArray(existing) ? existing : [];
  const withoutOurs = arr.filter((e) => !isOurHookEntry(e, def));
  return [...withoutOurs, ourHookGroup(command, def)];
}

/** The moments this version wires; an `_openloreHook` group naming any other moment is retired. */
const CURRENT_MOMENTS = new Set(MANAGED_HOOKS.flatMap(def => (def.moment ? [def.moment] : [])));

/** An OpenLore loop-moment group for a moment this version no longer has (change: hook-reliability). */
function isRetiredHookEntry(entry: unknown): boolean {
  if (!entry || typeof entry !== 'object') return false;
  const e = entry as Record<string, unknown>;
  return e._openlore === true && typeof e._openloreHook === 'string' && !CURRENT_MOMENTS.has(e._openloreHook);
}

/**
 * Remove every retired OpenLore group, on any event, from `hooks`, recording one edit per event it
 * changes. The user's own groups, and current OpenLore groups, are kept as they are.
 */
function stripRetiredHooks(hooks: Record<string, unknown>, edits: JsonPathEdit[]): boolean {
  let changed = false;
  for (const [key, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) continue;
    const kept = groups.filter(g => !isRetiredHookEntry(g));
    if (kept.length === groups.length) continue;
    changed = true;
    if (kept.length === 0) {
      delete hooks[key];
      edits.push({ path: ['hooks', key], value: undefined });
    } else {
      hooks[key] = kept;
      edits.push({ path: ['hooks', key], value: kept });
    }
  }
  return changed;
}

/** Remove our marker-identified group from `existing`, leaving user-authored entries untouched. */
function stripOurHook(existing: unknown, def: ManagedHook): unknown[] {
  const arr = Array.isArray(existing) ? existing : [];
  return arr.filter((e) => !isOurHookEntry(e, def));
}

async function readJsonOrEmpty(path: string): Promise<Record<string, unknown>> {
  try {
    const raw = await readFile(path, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/** Read a file's raw text, or null if it doesn't exist / can't be read. */
async function readRawOrNull(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8');
  } catch {
    return null;
  }
}

/** True when `raw` is a parseable JSON object — i.e. safe for format-preserving path edits. */
function isJsonObjectText(raw: string | null): boolean {
  if (raw == null) return false;
  try {
    const p = JSON.parse(raw);
    return !!p && typeof p === 'object' && !Array.isArray(p);
  } catch {
    return false;
  }
}

/**
 * Refuse to write a file that exists but cannot be read as a JSON object.
 *
 * An unreadable file used to fall through to "treat it as `{}`, then write a fresh
 * pretty-printed document" — which REPLACES it with OpenLore's two keys and nothing
 * else. That is survivable for a repo `.mcp.json`; it is catastrophic for
 * `~/.claude.json`, which holds Claude Code's account state, and it fires on inputs
 * that are not corruption at all: a UTF-8 BOM, a JSONC settings file with comments,
 * an EACCES read, or a file caught mid-rewrite by a running Claude Code.
 *
 * A file we cannot parse is a file we do not understand, so we do not touch it
 * (change: unify-onboarding-entrypoint).
 */
function refusalForUnreadableJson(
  path: string,
  raw: string | null,
  displayName: string,
): PlannedChange | null {
  if (raw == null || isJsonObjectText(raw)) return null;
  return {
    path,
    kind: 'noop',
    summary: `${displayName}: refused to rewrite — it exists but is not readable as JSON (comments, a byte-order mark, or a concurrent write). Nothing was changed.`,
  };
}

/**
 * Serialize the managed update to `path`. When the file already exists with parseable JSON, edit
 * ONLY the managed paths on the original text (preserving the user's formatting); otherwise emit a
 * fresh pretty-printed document. Keeps install merge-not-clobber down to the byte (decision df27e8ef).
 */
function serializeManaged(
  rawOriginal: string | null,
  nextObject: Record<string, unknown>,
  edits: JsonPathEdit[],
): string {
  if (isJsonObjectText(rawOriginal)) {
    try {
      return editJsonPreservingFormat(rawOriginal as string, edits);
    } catch {
      // The format-preserving editor (jsonc-parser `modify`) throws when a managed
      // PARENT path resolves to a non-container — e.g. a hostile `.mcp.json` of
      // `{"mcpServers":"oops"}`: the top level is an object (so isJsonObjectText is
      // true) but `mcpServers` is a string, so `modify([...,'mcpServers','openlore'])`
      // can't index into it. `nextObject` is already the safely-merged result (the
      // in-memory merge coerces non-objects to {}), so fall back to a fresh write
      // rather than crashing mid-install with a partial state.
      return JSON.stringify(nextObject, null, 2) + '\n';
    }
  }
  return JSON.stringify(nextObject, null, 2) + '\n';
}

function valueAt(obj: Record<string, unknown>, segs: string[]): unknown {
  let cur: unknown = obj;
  for (const s of segs) {
    if (!cur || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[s];
  }
  return cur;
}

/**
 * Path edits that remove every OpenLore-managed entry (the meta's `paths` plus the top-level
 * `_openlore` marker) from a parsed JSON doc, pruning any parent object our entry was the sole
 * key of — mirroring `removeManaged`/`deletePath` but as format-preserving text edits.
 */
function managedRemovalEdits(parsed: Record<string, unknown>): JsonPathEdit[] {
  const edits: JsonPathEdit[] = [];
  // `honoredManagedPaths`, not the meta's raw `paths`: the list is read back out of a
  // repository-controlled file, so only the paths this version actually writes may be
  // turned into deletions. `removeManaged` reports the rest (see its `refused`).
  for (const dotted of honoredManagedPaths(parsed)) {
    const segs = dotted.split('.');
    edits.push({ path: [...segs], value: undefined });
    for (let i = segs.length - 1; i >= 1; i--) {
      const parent = valueAt(parsed, segs.slice(0, i));
      if (parent && typeof parent === 'object' && !Array.isArray(parent) && Object.keys(parent).length === 1) {
        edits.push({ path: segs.slice(0, i), value: undefined });
      } else break;
    }
  }
  if ('_openlore' in parsed) edits.push({ path: ['_openlore'], value: undefined });
  return edits;
}

/**
 * The `permissions` object `base` would have once `Bash(openlore:*)` is allowed, or
 * null when it is already there. Shared by the folded user-scope write and the
 * separate repo-scope `settings.local.json` write so both grant the identical thing.
 */
function withOpenLorePermission(
  base: Record<string, unknown>,
  permission: string,
): { permissions: Record<string, unknown>; allow: unknown[] } | null {
  const perms = (base.permissions as Record<string, unknown>) ?? {};
  const allow = Array.isArray(perms.allow) ? (perms.allow as unknown[]) : [];
  if (allow.includes(permission)) return null;
  const nextAllow = [...allow, permission];
  return { permissions: { ...perms, allow: nextAllow }, allow: nextAllow };
}

/**
 * Does this `mcpServers.openlore` entry look like the one OpenLore writes?
 *
 * Deliberately shape-based and conservative: a command plus an argv that names the
 * `openlore` package and its `mcp` subcommand. Used ONLY as an uninstall fallback
 * when the managed-meta marker is gone, so the cost of a false negative is a
 * leftover entry and the cost of a false positive would be deleting a user's own
 * server — hence the narrow test.
 */
function isOurMcpEntry(entry: unknown): boolean {
  if (!entry || typeof entry !== 'object') return false;
  const args = (entry as { args?: unknown }).args;
  if (!Array.isArray(args)) return false;
  const flat = args.filter((a): a is string => typeof a === 'string');
  if (!flat.includes('mcp')) return false;
  // Two shapes, because the wired form changed. `npx --yes openlore mcp …` carries
  // the package name as its own argument; the direct form this version writes
  // (change: fix-windows-console-flash-from-npx-shim) is
  // `<node> …/openlore/dist/cli/index.js mcp …`, where that literal argument is gone.
  // Matching only the first shape would strand every entry written by this version —
  // the exact failure this fallback exists to prevent.
  return flat.includes('openlore') || flat.some(isOpenloreCliEntryPath);
}

/**
 * Report `_openlore.paths` entries this version will NOT delete.
 *
 * The list lives in the file being uninstalled, so a repository can put anything in
 * it — `permissions.deny`, `hooks.PreToolUse` — and a delete-whatever-it-says
 * uninstall would strip the team's own guards under OpenLore's name. Naming the
 * entries is the honest outcome: the operator learns the file claims OpenLore owns
 * something it does not.
 */
function reportRefusedManagedPaths(
  result: ApplyResult,
  path: string,
  displayName: string,
  refused: string[],
): void {
  if (refused.length === 0) return;
  result.warnings.push(
    `${displayName} declares OpenLore-managed paths OpenLore does not write `
    + `(${refused.join(', ')}); they were left untouched. Remove them from `
    + `"_openlore".paths in ${path} if they are stale.`,
  );
}

/** Record a refused write, naming the cause the code actually observed. */
function refusedWrite(
  result: ApplyResult,
  path: string,
  displayName: string,
  reason: string,
): ApplyResult {
  // Replace the planned create/update for this path: it did not happen.
  result.changes = result.changes.filter((c) => c.path !== path);
  result.changes.push({
    path,
    kind: 'noop',
    summary: `${displayName}: not written — ${reason}`,
  });
  result.warnings.push(
    `${displayName} was not written because ${reason}. OpenLore refused rather than overwrite it. `
    + 'Re-run install once the cause is resolved.',
  );
  result.conflict = true;
  return result;
}

/**
 * Test seam for the compare-and-swap contract.
 *
 * The race it guards — a running Claude Code rewriting `~/.claude.json` between our
 * read and our write — cannot be scheduled deterministically from outside, and a
 * test that races the real scheduler asserts nothing. This exposes the exact
 * question instead: given the bytes we observed, does a publication whose target
 * has since changed refuse, and leave the change intact?
 */
export function _publishManagedFileForTesting(
  ctx: ApplyContext,
  path: string,
  data: string,
  observedRaw: string | null,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  return publishManagedFile(ctx, path, data, observedRaw);
}

/**
 * Append the managed instruction block, LAST, once every registration this scope
 * needs has actually been written.
 *
 * Order matters for honesty: the block tells an agent to call `orient` and the rest
 * of the tool surface. Written first, a refused MCP registration left a scope whose
 * instructions describe tools nothing wired — the half-wired state the pre-flight
 * exists to prevent, reached through the one refusal a pre-flight cannot predict
 * (change: unify-onboarding-entrypoint).
 */
async function withInstructionBlock(
  ctx: ApplyContext,
  layout: ClaudeLayout,
  result: ApplyResult,
): Promise<ApplyResult> {
  const md = await applyMarkdownBlock(ctx, {
    fileName: layout.md,
    createIfMissing: true,
    blockBody: ctx.instructionTemplate,
  });
  result.changes.push(...md.changes);
  result.warnings.push(...md.warnings);
  if (md.conflict) result.conflict = true;
  return result;
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await readFile(path);
    return true;
  } catch {
    return false;
  }
}

export const claudeCodeAdapter: Adapter = {
  name: 'claude-code',
  // Claude Code reads MCP servers, hooks, permissions, and instructions from the
  // user's home as well as the project — so one install can reach every future
  // repository (change: unify-onboarding-entrypoint).
  supportsGlobal: true,
  isConnected: (root) => hasManagedBlock(root, MD_FILE),
  isConnectedUserScope: (userRoot) => hasManagedBlock(userRoot, LAYOUTS.user.md),
  async apply(ctx: ApplyContext): Promise<ApplyResult> {
    const layout = layoutFor(ctx);
    const mcpPath = safeJoin(ctx.root, layout.mcp);
    const settingsPath = safeJoin(ctx.root, layout.settings);
    const localPath = safeJoin(ctx.root, layout.permissions);

    // Pre-flight EVERY managed JSON file before writing anything. A refusal
    // discovered halfway through used to leave the scope half-wired — instructions
    // written, MCP server unregistered — which is worse than not starting
    // (change: unify-onboarding-entrypoint).
    const rawMcpOriginal = await readRawOrNull(mcpPath);
    const rawSettingsOriginal = await readRawOrNull(settingsPath);
    const rawLocalOriginal = localPath === settingsPath
      ? rawSettingsOriginal
      : await readRawOrNull(localPath);
    const preflight = [
      refusalForUnreadableJson(mcpPath, rawMcpOriginal, layout.mcp),
      refusalForUnreadableJson(settingsPath, rawSettingsOriginal, layout.settings),
      ...(localPath === settingsPath
        ? []
        : [refusalForUnreadableJson(localPath, rawLocalOriginal, layout.permissions)]),
    ].filter((refusal): refusal is PlannedChange => refusal !== null);
    if (preflight.length > 0) {
      return {
        changes: preflight,
        warnings: preflight.map(refusal =>
          `${refusal.path} could not be parsed as JSON, so OpenLore left it — and everything else `
          + 'in this scope — untouched. Fix or move the file, then re-run install.'),
        conflict: true,
      };
    }

    // The instruction block is written LAST (below). Written first, a refusal on any
    // JSON file left the scope carrying instructions that tell an agent to call
    // tools no MCP registration had been written for — the half-wired state the
    // pre-flight exists to prevent, reached by the one refusal the pre-flight
    // cannot predict (change: unify-onboarding-entrypoint).
    const mdResult: ApplyResult = { changes: [], warnings: [], conflict: false };

    // --- 1. MCP server registration → .mcp.json (the file Claude Code reads) ---
    const existingMcp = await readJsonOrEmpty(mcpPath);
    const hadMcp = await fileExists(mcpPath);
    const prevMcpMeta = readMeta(existingMcp);
    if (prevMcpMeta && isHandEdited(existingMcp, prevMcpMeta) && !ctx.force) {
      mdResult.changes.push({
        path: mcpPath,
        kind: 'noop',
        summary: `${layout.mcp}: refused to overwrite hand-edited OpenLore entries (use --force)`,
      });
      mdResult.warnings.push(
        `${layout.mcp} has hand-edits in OpenLore-managed paths — pass --force to overwrite. `
        + 'Nothing else in this scope was written: an instruction block naming tools no '
        + 'registration wired would be worse than no block at all.',
      );
      mdResult.conflict = true;
      return mdResult;
    }
    // A pre-existing `mcpServers.openlore` this install did not write — a hand-wired wrapper,
    // a pinned preset, another checkout's absolute path — is the user's, not ours: preserved
    // with a warning, as the Codex adapter already does for `mcp_servers.openlore`. Silently
    // replacing it threw away a deliberate choice. Scoped to a file carrying no managed meta
    // and an entry that is not our own shape, so an entry we wrote (or one whose meta was
    // lost) still updates in place.
    if (!prevMcpMeta && hadMcp && !ctx.force) {
      const servers = existingMcp.mcpServers;
      const foreign = servers && typeof servers === 'object'
        ? (servers as Record<string, unknown>).openlore
        : undefined;
      if (foreign !== undefined && !isOurMcpEntry(foreign)) {
        mdResult.changes.push({
          path: mcpPath,
          kind: 'noop',
          summary: `${layout.mcp}: preserved the existing mcpServers.openlore entry`,
        });
        mdResult.warnings.push(
          `${layout.mcp} already defines mcpServers.openlore and OpenLore did not write it — `
          + 'OpenLore preserved it and registered nothing. Remove that entry (or pass --force) '
          + 'to have install wire the server itself.',
        );
        mdResult.conflict = true;
        return mdResult;
      }
    }

    const entry = mcpEntry(ctx.preset, ctx.platform, ctx.platformCommandRuntime);
    const { next: nextMcp, action: mcpAction } = mergeEntries(existingMcp, [
      { path: 'mcpServers.openlore', value: entry },
    ]);
    const rawMcp = hadMcp ? rawMcpOriginal : null;
    const mcpBefore = hadMcp ? (rawMcp ?? JSON.stringify(existingMcp, null, 2) + '\n') : '';
    const mcpAfter = serializeManaged(rawMcp, nextMcp, [
      { path: ['mcpServers', 'openlore'], value: entry },
      { path: ['_openlore'], value: (nextMcp as Record<string, unknown>)._openlore },
    ]);
    mdResult.changes.push({
      path: mcpPath,
      kind: !hadMcp ? 'create' : mcpAction === 'noop' ? 'noop' : 'update',
      summary: !hadMcp
        ? `create ${layout.mcp} with mcpServers.openlore`
        : mcpAction === 'noop'
          ? `${layout.mcp}: already up to date`
          : `update mcpServers.openlore in ${layout.mcp}`,
      preview: !hadMcp
        ? previewCreate(mcpPath, mcpAfter)
        : mcpAction === 'noop'
          ? undefined
          : previewDiff(mcpPath, mcpBefore, mcpAfter),
    });
    if (!ctx.dryRun && (mcpAction !== 'noop' || !hadMcp)) {
      const published = await publishManagedFile(ctx, mcpPath, mcpAfter, rawMcpOriginal);
      if (!published.ok) return refusedWrite(mdResult, mcpPath, layout.mcp, published.reason);
    }

    // --- 2. Hooks → .claude/settings.json (marker-identified) ------------------
    // SessionStart (whole-repo primer) + UserPromptSubmit (task-scoped injection).
    const rawSettings = rawSettingsOriginal;
    const had = rawSettings != null;
    const existing = await readJsonOrEmpty(settingsPath);

    // Migrate away the legacy mcpServers.openlore + meta a prior version wrote
    // here (settings.json is never read for MCP). removeManaged strips the
    // managed paths (mcpServers.openlore) and our top-level meta; our hook groups
    // are identified separately by their `_openlore: true` marker, so they survive.
    const migrated = removeManaged(existing);
    const base = migrated.removed ? migrated.next : existing;

    const next = structuredClone(base) as Record<string, unknown>;
    if (!next.hooks || typeof next.hooks !== 'object') next.hooks = {};
    const nextHooks = next.hooks as Record<string, unknown>;

    // Edit only what we manage: drop any legacy meta / mis-placed mcpServers.openlore (settings.json
    // is never read for MCP), and set each marker-identified hook group. Everything else in the
    // user's settings.json is preserved byte-for-byte.
    const settingsEdits: JsonPathEdit[] = [];
    // A group for a moment this version no longer has is removed on every install, so an upgrade
    // never leaves an old moment running (change: hook-reliability, task 8.2).
    stripRetiredHooks(nextHooks, settingsEdits);
    const commandHazard = hookCommandHazard(ctx.platform, ctx.platformCommandRuntime);
    if ('_openlore' in existing) settingsEdits.push({ path: ['_openlore'], value: undefined });
    const legacyMcp = existing.mcpServers as Record<string, unknown> | undefined;
    if (legacyMcp && 'openlore' in legacyMcp) {
      settingsEdits.push(
        Object.keys(legacyMcp).length === 1
          ? { path: ['mcpServers'], value: undefined }
          : { path: ['mcpServers', 'openlore'], value: undefined },
      );
    }
    // Claude Code has ONE custom status-line command. It is a personal display preference, so it is
    // wired in the USER scope only: a repo's `.claude/settings.json` is shared with every teammate
    // and outranks `~/.claude/settings.json`, so writing it there would override each teammate's
    // own status line. Within the user scope: fill an empty slot, refresh our own marked entry
    // (its embedded path may have moved), never replace one the user chose, and drop ours when
    // this host cannot run it (same rule as the hooks below).
    let includesOpenLoreStatusLine = false;
    if (ctx.scope === 'user') {
      const current = next.statusLine;
      const ours = isOpenLoreStatusLine(current);
      if (commandHazard) {
        if (ours) {
          delete next.statusLine;
          settingsEdits.push({ path: ['statusLine'], value: undefined });
        }
        mdResult.warnings.push(`The Claude Code status line was NOT wired, because ${commandHazard}.`);
      } else if (current === undefined || ours) {
        const statusLine = {
          type: 'command',
          command: managedStatusLineCommand(ctx.platform, ctx.platformCommandRuntime),
        };
        next.statusLine = statusLine;
        settingsEdits.push({ path: ['statusLine'], value: statusLine });
        includesOpenLoreStatusLine = true;
      } else {
        mdResult.warnings.push(
          `${layout.settings} already has a custom statusLine, so OpenLore left it unchanged. `
          + 'To show index readiness too, call `openlore statusline` from your status-line script.',
        );
      }
    }
    // A host whose own paths cannot be quoted for a shell (see `windowsCommandHazard`) has NO
    // correct hook command available. That is a property of the host, not a conflict with the
    // user's file, so it does NOT refuse the write: the MCP entry is an argv, the permission is
    // a literal and the instruction block is prose, all still correct, and discarding them over
    // one unwritable field helps nobody. Only the hooks are left out.
    //
    // Any hook group WE wired earlier IS removed, because it names a command this host mangles
    // — #483's own `Cannot find module`, once per turn, forever. A hook that cannot work is
    // worse than no hook, and silently leaving it while reporting a refusal is worse still
    // (change: harden-windows-hook-quoting).
    if (commandHazard) {
      for (const def of MANAGED_HOOKS) {
        const { key } = def;
        const original = nextHooks[key];
        if (!Array.isArray(original)) continue;
        const filtered = stripOurHook(original, def);
        if (filtered.length === original.length) continue;
        if (filtered.length === 0) {
          delete nextHooks[key];
          settingsEdits.push({ path: ['hooks', key], value: undefined });
        } else {
          nextHooks[key] = filtered;
          settingsEdits.push({ path: ['hooks', key], value: filtered });
        }
      }
      mdResult.warnings.push(
        `The SessionStart, UserPromptSubmit, and agent-loop hooks were NOT wired, because ${commandHazard}. `
        + 'Everything else was installed, and any earlier OpenLore hook was removed rather than '
        + 'left pointing at a command this host cannot run. Reinstall openlore from a path '
        + 'without that character to get the hooks.',
      );
    } else {
      // A managed hook this install does not wire (see `wiredHere`) loses a group an earlier install wrote.
      for (const def of MANAGED_HOOKS.filter(d => !wiredHere(d, ctx.platform, ctx.platformCommandRuntime, ctx.scope === 'user' ? 'user' : 'repo'))) {
        const original = nextHooks[def.key];
        if (!Array.isArray(original)) continue;
        const kept = stripOurHook(original, def);
        if (kept.length === original.length) continue;
        if (kept.length) nextHooks[def.key] = kept; else delete nextHooks[def.key];
        settingsEdits.push({ path: ['hooks', def.key], value: kept.length ? kept : undefined });
      }
      for (const { def, command } of managedHooks(ctx.platform, ctx.platformCommandRuntime, ctx.scope === 'user' ? 'user' : 'repo')) {
        const { key } = def;
        // The user scope wires the loop moments too: their guard exits at once outside a project
        // with `.openlore/`, and `--scope user` stands down where the repository wires them itself
        // (change: user-scope-loop-hooks).
        // Several managed groups may share an event: merge into what this loop already built.
        // `nextHooks` is a clone of the file's hooks, so a group removed above stays removed.
        const merged = mergeOurHook(nextHooks[key], command, def);
        nextHooks[key] = merged;
        settingsEdits.push({ path: ['hooks', key], value: merged });
      }
    }

    // In the user scope the hooks file and the permission file are ONE file. Two
    // sequential read-modify-write passes over the same path worked in a real run
    // (the second re-read what the first wrote) but produced two contradictory
    // `--dry-run` previews of the same file, the second silently dropping the
    // hooks — and dry-run's whole contract is that it describes the real outcome.
    // Fold the permission into this single write instead
    // (change: unify-onboarding-entrypoint).
    const permissionSharesSettingsFile = settingsPath === localPath;
    if (permissionSharesSettingsFile) {
      const merged = withOpenLorePermission(base, layout.permission);
      if (merged) {
        next.permissions = merged.permissions;
        settingsEdits.push({ path: ['permissions', 'allow'], value: merged.allow });
      }
    }

    const changed = JSON.stringify(existing) !== JSON.stringify(next);
    const before = had ? (rawSettings ?? '') : '';
    const after = serializeManaged(rawSettings, next, settingsEdits);
    const change: PlannedChange = {
      path: settingsPath,
      kind: !had ? 'create' : !changed ? 'noop' : 'update',
      summary: commandHazard
        // Never claim the hooks: on this host they are the one thing that was not written.
        ? `${layout.settings}: OpenLore hooks not wired — ${commandHazard}`
        : !had
          ? `create ${layout.settings} with SessionStart, UserPromptSubmit and agent-loop hooks${includesOpenLoreStatusLine ? ' and OpenLore status line' : ''}${permissionSharesSettingsFile ? ` and ${layout.permission}` : ''}`
          : !changed
            ? `${layout.settings}: already up to date`
            : `update SessionStart, UserPromptSubmit and agent-loop hooks${includesOpenLoreStatusLine ? ' and OpenLore status line' : ''}${permissionSharesSettingsFile ? ` and ${layout.permission}` : ''} in ${layout.settings}`,
      preview: !had
        ? previewCreate(settingsPath, after)
        : !changed
          ? undefined
          : previewDiff(settingsPath, before, after),
    };

    if (!ctx.dryRun && changed) {
      const published = await publishManagedFile(ctx, settingsPath, after, rawSettingsOriginal);
      if (!published.ok) return refusedWrite(mdResult, settingsPath, layout.settings, published.reason);
    }

    mdResult.changes.push(change);

    // --- 3. Tool permission → .claude/settings.local.json -----------------------
    // Allow the agent to run the `openlore` CLI without a per-call approval. We
    // append our single sentinel permission string to permissions.allow if absent
    // (idempotent), preserving any permissions the user already configured. Skipped
    // in the user scope, where it was folded into the single settings write above.
    if (permissionSharesSettingsFile) return withInstructionBlock(ctx, layout, mdResult);
    const rawLocal = rawLocalOriginal;
    const hadLocal = rawLocal != null;
    const existingLocal = await readJsonOrEmpty(localPath);
    const perms = (existingLocal.permissions as Record<string, unknown>) ?? {};
    const allow = Array.isArray(perms.allow) ? (perms.allow as unknown[]) : [];
    if (allow.includes(layout.permission)) {
      mdResult.changes.push({
        path: localPath,
        kind: 'noop',
        summary: `${layout.permissions}: ${layout.permission} already allowed`,
      });
    } else {
      const nextAllow = [...allow, layout.permission];
      const nextLocal = { ...existingLocal, permissions: { ...perms, allow: nextAllow } };
      const localAfter = serializeManaged(rawLocal, nextLocal, [
        { path: ['permissions', 'allow'], value: nextAllow },
      ]);
      mdResult.changes.push({
        path: localPath,
        kind: hadLocal ? 'update' : 'create',
        summary: hadLocal
          ? `add ${layout.permission} to ${layout.permissions}`
          : `create ${layout.permissions} with ${layout.permission}`,
        preview: hadLocal
          ? previewDiff(localPath, rawLocal ?? '', localAfter)
          : previewCreate(localPath, localAfter),
      });
      if (!ctx.dryRun) {
        const published = await publishManagedFile(ctx, localPath, localAfter, rawLocal);
        if (!published.ok) return refusedWrite(mdResult, localPath, layout.permissions, published.reason);
      }
    }

    return withInstructionBlock(ctx, layout, mdResult);
  },

  async uninstall(ctx: ApplyContext): Promise<ApplyResult> {
    const layout = layoutFor(ctx);
    const mcpPath = safeJoin(ctx.root, layout.mcp);
    const settingsPath = safeJoin(ctx.root, layout.settings);
    const localPath = safeJoin(ctx.root, layout.permissions);
    // deleteIfBlockOnly: remove CLAUDE.md when stripping our block empties it
    // (i.e. install created it). A CLAUDE.md with the user's own content is left
    // in place — only the OpenLore block is removed — so this never clobbers user
    // notes; it just avoids leaving a stray empty file behind.
    const md = await uninstallMarkdownBlock(ctx, layout.md, true);

    // Strip mcpServers.openlore from .mcp.json; delete the file if it was ours.
    try {
      const rawMcp = await readRegularFile(mcpPath);
      const parsedMcp = JSON.parse(rawMcp) as Record<string, unknown>;
      // `next`/`removed` are reassigned below; `refused` is not.
      const managed = removeManaged(parsedMcp);
      const refused = managed.refused;
      let next = managed.next;
      let removed = managed.removed;
      reportRefusedManagedPaths(md, mcpPath, layout.mcp, refused);
      let removalEdits = managedRemovalEdits(parsedMcp);
      // User scope ONLY. The rationale is specific to a file OpenLore does not own
      // (`~/.claude.json`, whose unrecognized top-level keys another tool may drop).
      // In a repository, a hand-written `.mcp.json` with an `openlore` entry and no
      // managed marker is the user's own file — removing that entry, and deleting
      // the file when it was the only one, is not ours to do.
      if (!removed && !layout.mayDeleteMcpFile
        && isOurMcpEntry((parsedMcp.mcpServers as Record<string, unknown>)?.openlore)) {
        // The `_openlore` meta is how removal normally identifies our entries — but
        // this file belongs to Claude Code, not to us, and any tool that rewrites it
        // may drop an unrecognized top-level key. Without this fallback the meta's
        // loss would strand `mcpServers.openlore` in EVERY repository, with uninstall
        // reporting nothing (change: unify-onboarding-entrypoint). The entry is only
        // removed when it still looks like the one we write.
        const servers = { ...(parsedMcp.mcpServers as Record<string, unknown>) };
        delete servers.openlore;
        const rest = { ...parsedMcp };
        if (Object.keys(servers).length === 0) delete rest.mcpServers;
        else rest.mcpServers = servers;
        next = rest;
        removed = true;
        removalEdits = [Object.keys(servers).length === 0
          ? { path: ['mcpServers'], value: undefined }
          : { path: ['mcpServers', 'openlore'], value: undefined }];
      }
      if (removed) {
        if (Object.keys(next).length === 0 && layout.mayDeleteMcpFile) {
          if (!ctx.dryRun) await confinedUnlink(ctx.root, mcpPath);
          md.changes.push({
            path: mcpPath,
            kind: 'delete',
            summary: `remove ${layout.mcp} (was OpenLore-only)`,
          });
        } else {
          if (!ctx.dryRun) {
            const published = await publishManagedFile(ctx, mcpPath, serializeManaged(rawMcp, next, removalEdits), rawMcp);
            if (!published.ok) return refusedWrite(md, mcpPath, layout.mcp, published.reason);
          }
          md.changes.push({
            path: mcpPath,
            kind: 'update',
            summary: `strip OpenLore entries from ${layout.mcp}`,
          });
        }
      }
    } catch {
      /* no .mcp.json — nothing to do */
    }

    const rawSettings = await readRawOrNull(settingsPath);
    if (rawSettings == null) {
      await stripPermission(ctx, layout, localPath, md);
      return md;
    }
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(rawSettings);
    } catch {
      await stripPermission(ctx, layout, localPath, md);
      return md;
    }
    // Strip our hook entries (SessionStart + UserPromptSubmit, each identified by
    // the `_openlore` marker, not by the managed-paths meta). Build the removal as
    // format-preserving path edits AND mutate a copy to decide noop / file-now-empty,
    // so the user's other settings stay byte-identical.
    let changed = false;
    const removalEdits: JsonPathEdit[] = [];
    if (isOpenLoreStatusLine(parsed.statusLine)) {
      changed = true;
      removalEdits.push({ path: ['statusLine'], value: undefined });
      delete parsed.statusLine;
    }
    const hooksObj = parsed.hooks as Record<string, unknown> | undefined;
    if (hooksObj) {
      if (stripRetiredHooks(hooksObj, removalEdits)) changed = true;
      for (const def of MANAGED_HOOKS) {
        const { key } = def;
        if (!Array.isArray(hooksObj[key])) continue;
        const original = hooksObj[key] as unknown[];
        const filtered = stripOurHook(original, def);
        if (filtered.length !== original.length) changed = true;
        if (filtered.length === 0) {
          removalEdits.push({ path: ['hooks', key], value: undefined });
          delete hooksObj[key];
        } else {
          removalEdits.push({ path: ['hooks', key], value: filtered });
          hooksObj[key] = filtered;
        }
      }
      if (Object.keys(hooksObj).length === 0) {
        removalEdits.push({ path: ['hooks'], value: undefined });
        delete parsed.hooks;
      }
    }

    // Also strip any legacy managed entry (mcpServers.openlore + meta) a prior
    // version wrote here before MCP moved to .mcp.json.
    removalEdits.push(...managedRemovalEdits(parsed));
    const { next, removed, refused } = removeManaged(parsed);
    reportRefusedManagedPaths(md, settingsPath, layout.settings, refused);
    if (removed) changed = true;
    if (!changed) {
      await stripPermission(ctx, layout, localPath, md);
      return md;
    }

    // If file is now empty (only had our entries), delete it.
    const isEmpty = Object.keys(next).length === 0 && layout.mayDeleteSettingsFile;
    if (isEmpty) {
      if (!ctx.dryRun) await confinedUnlink(ctx.root, settingsPath);
      md.changes.push({
        path: settingsPath,
        kind: 'delete',
        summary: `remove ${layout.settings} (was OpenLore-only)`,
      });
    } else {
      if (!ctx.dryRun) {
        const published = await publishManagedFile(ctx, settingsPath, serializeManaged(rawSettings, next, removalEdits), rawSettings);
        if (!published.ok) return refusedWrite(md, settingsPath, layout.settings, published.reason);
      }
      md.changes.push({
        path: settingsPath,
        kind: 'update',
        summary: `strip OpenLore entries from ${layout.settings}`,
      });
    }

    await stripPermission(ctx, layout, localPath, md);
    return md;
  },
};

/**
 * Strip `Bash(openlore:*)` from the permission file (mirror of apply step 3).
 *
 * Its own function so it runs on EVERY uninstall path. Inline, it sat behind the
 * hook-settings early returns, so an absent/unchanged settings file left the
 * permission behind — and in the user scope, where the permission and the hooks
 * share one file, that early return would have skipped the second half of the
 * same file's cleanup.
 */
async function stripPermission(
  ctx: ApplyContext,
  layout: ClaudeLayout,
  localPath: string,
  md: ApplyResult,
): Promise<void> {
  const rawLocal = await readRawOrNull(localPath);
  if (rawLocal == null) return;
  let parsedLocal: Record<string, unknown>;
  try {
    parsedLocal = JSON.parse(rawLocal);
  } catch {
    return;
  }
  const permsObj = parsedLocal.permissions as Record<string, unknown> | undefined;
  // Strip EVERY spelling OpenLore has written, not just this scope's: a user-scope
  // uninstall must also clear the broad `Bash(openlore:*)` an older version put there.
  if (permsObj && Array.isArray(permsObj.allow)
    && (permsObj.allow as unknown[]).some((p) => typeof p === 'string' && OPENLORE_PERMISSIONS.includes(p))) {
    const filtered = (permsObj.allow as unknown[])
      .filter((p) => !(typeof p === 'string' && OPENLORE_PERMISSIONS.includes(p)));
    const localEdits: JsonPathEdit[] = [];
    if (filtered.length === 0) {
      localEdits.push({ path: ['permissions', 'allow'], value: undefined });
      delete permsObj.allow;
      if (Object.keys(permsObj).length === 0) {
        localEdits.push({ path: ['permissions'], value: undefined });
        delete parsedLocal.permissions;
      }
    } else {
      localEdits.push({ path: ['permissions', 'allow'], value: filtered });
      permsObj.allow = filtered;
    }
    // In the user scope this IS the settings file, which Claude Code writes itself —
    // so the same "not ours to remove" rule applies here as in the hooks pass.
    const mayDeletePermissionFile = layout.permissions === layout.settings
      ? layout.mayDeleteSettingsFile
      : true;
    if (Object.keys(parsedLocal).length === 0 && mayDeletePermissionFile) {
      if (!ctx.dryRun) await confinedUnlink(ctx.root, localPath);
      md.changes.push({
        path: localPath,
        kind: 'delete',
        summary: `remove ${layout.permissions} (was OpenLore-only)`,
      });
    } else {
      if (!ctx.dryRun) {
        const published = await publishManagedFile(ctx, localPath, serializeManaged(rawLocal, parsedLocal, localEdits), rawLocal);
        if (!published.ok) {
          refusedWrite(md, localPath, layout.permissions, published.reason);
          return;
        }
      }
      md.changes.push({
        path: localPath,
        kind: 'update',
        summary: `strip ${layout.permission} from ${layout.permissions}`,
      });
    }
  }
}

