/** Gemini CLI uses the shared MCP tools and findings, with its own settings and event names. */
import { lstat } from 'node:fs/promises';
import { dirname } from 'node:path';
import { parse, type ParseError } from 'jsonc-parser';
import { LEAN_DEFAULT_PRESET } from '../../../constants.js';
import { readRegularFile } from '../../../utils/regular-file.js';
import { confinedAtomicWriteFile, confinedMkdir, safeJoin } from '../../../utils/path-confinement.js';
import { formatPlatformCommand, resolveOpenloreCommand } from '../../../utils/platform-command.js';
import { isGuardedWriteFailure, withGuardedConfigWrite } from '../guarded-config-write.js';
import { editJsonPreservingFormat, isHandEdited, mergeEntries, readMeta, removeManaged, type JsonPathEdit } from '../json-managed.js';
import { applyMarkdownBlock, hasManagedBlock, uninstallMarkdownBlock } from './markdown-block.js';
import type { Adapter, ApplyContext, ApplyResult } from './types.js';

const SETTINGS = '.gemini/settings.json';
const HOOKS = [
  { event: 'BeforeAgent', name: 'openlore-orient', args: ['orient', '--inject', '--harness', 'gemini'], timeout: 10_000 },
  { event: 'AfterTool', name: 'openlore-after-read', args: ['hook', 'after-read', '--harness', 'gemini'], matcher: '^read_file$', timeout: 10_000 },
  { event: 'AfterTool', name: 'openlore-after-tools', args: ['hook', 'after-tools', '--harness', 'gemini'], matcher: '^(write_file|replace|run_shell_command)$', timeout: 30_000 },
  { event: 'AfterAgent', name: 'openlore-before-stop', args: ['hook', 'before-stop', '--harness', 'gemini'], timeout: 90_000 },
];

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

async function readSettings(root: string) {
  const path = safeJoin(root, SETTINGS);
  let identity: Awaited<ReturnType<typeof lstat>> | null;
  try { identity = await lstat(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return { path, identity: null, raw: '{}\n', doc: {} as Record<string, unknown> };
  }
  if (!identity.isFile()) throw new Error(`${SETTINGS} is not a regular file`);
  const raw = await readRegularFile(path);
  const errors: ParseError[] = [];
  const doc = object(parse(raw, errors, { allowTrailingComma: true }));
  if (errors.length || !doc || (doc.mcpServers !== undefined && !object(doc.mcpServers))
    || (doc.hooks !== undefined && !object(doc.hooks))) throw new Error(`${SETTINGS} is not a valid settings object`);
  return { path, identity, raw, doc };
}

function withoutOurs(groups: unknown[]): unknown[] {
  return groups.flatMap(group => {
    const hooks = object(group)?.hooks;
    if (!Array.isArray(hooks)) return [group];
    const kept = hooks.filter(hook => !HOOKS.some(def => object(hook)?.name === def.name));
    return kept.length === hooks.length ? [group] : kept.length ? [{ ...object(group), hooks: kept }] : [];
  });
}

async function settings(ctx: ApplyContext, remove: boolean): Promise<ApplyResult> {
  const result: ApplyResult = { changes: [], warnings: [], conflict: false };
  const mutate = async (recoveryJournalPath?: string) => {
    const { path, identity, raw, doc } = await readSettings(ctx.root);
    if (remove && !identity) return;
    const meta = readMeta(doc);
    const servers = object(doc.mcpServers);
    if (!remove && ((meta && isHandEdited(doc, meta) && !ctx.force)
      || (servers?.openlore !== undefined && !meta?.paths.includes('mcpServers.openlore')))) {
      throw new Error(`${SETTINGS} has an existing or hand-edited OpenLore server; preserved it`);
    }
    const entry = resolveOpenloreCommand(['mcp', '--preset', ctx.preset ?? LEAN_DEFAULT_PRESET], ctx.platform, ctx.platformCommandRuntime);
    const next = remove ? removeManaged(doc).next : mergeEntries(doc, [{ path: 'mcpServers.openlore', value: entry }]).next;
    const hooks = { ...object(doc.hooks) };
    const edits: JsonPathEdit[] = [
      { path: ['mcpServers', 'openlore'], value: object(next.mcpServers)?.openlore },
      { path: ['_openlore'], value: next._openlore },
    ];
    for (const event of new Set(HOOKS.map(def => def.event))) {
      if (hooks[event] !== undefined && !Array.isArray(hooks[event])) throw new Error(`${SETTINGS} hooks.${event} is not a list; preserved it`);
      const original = (hooks[event] ?? []) as unknown[];
      const groups = withoutOurs(original);
      const keptCount = groups.length;
      if (!remove) for (const def of HOOKS.filter(def => def.event === event)) {
        const invocation = resolveOpenloreCommand(def.args, ctx.platform, ctx.platformCommandRuntime);
        // Gemini runs Windows hooks in PowerShell, which needs the call operator for quoted paths.
        const command = ctx.platform === 'win32'
          ? '& ' + [invocation.command, ...invocation.args].map(part => "'" + part.replaceAll("'", "''") + "'").join(' ')
          : formatPlatformCommand(invocation, ctx.platform);
        groups.push({ ...(def.matcher ? { matcher: def.matcher } : {}), hooks: [{
          name: def.name, type: 'command', timeout: def.timeout,
          command,
        }] });
      }
      if (JSON.stringify(groups) === JSON.stringify(original)) continue;
      // Remove only our array elements, backwards so existing indices remain valid. Editing the
      // entire hooks object would discard comments inside the user's other hooks and servers.
      for (let g = original.length - 1; g >= 0; g--) {
        const groupHooks = object(original[g])?.hooks;
        if (!Array.isArray(groupHooks)) continue;
        const ours = groupHooks.flatMap((hook, i) => HOOKS.some(def => object(hook)?.name === def.name) ? [i] : []);
        if (ours.length === groupHooks.length && ours.length) edits.push({ path: ['hooks', event, g], value: undefined });
        else for (const i of ours.reverse()) edits.push({ path: ['hooks', event, g, 'hooks', i], value: undefined });
      }
      if (!original.length && hooks[event] === undefined) {
        if (groups.length) edits.push({ path: ['hooks', event], value: groups });
      } else {
        for (let i = keptCount; i < groups.length; i++) edits.push({ path: ['hooks', event, i], value: groups[i] });
      }
    }
    const text = editJsonPreservingFormat(raw, edits);
    const changed = text !== raw;
    if (changed && !ctx.dryRun) await confinedAtomicWriteFile(ctx.root, path, text, {
      preserveMode: true, mode: 0o600, expectedIdentity: identity,
      ...(identity ? { expectedContent: raw } : {}), recoveryJournalPath,
    });
    result.changes.push({ path, kind: !changed ? 'noop' : identity ? 'update' : 'create', summary: `${SETTINGS} — ${remove ? 'removed' : 'configured'} OpenLore MCP and hooks` });
  };
  try {
    if (ctx.dryRun) await mutate();
    else {
      const path = safeJoin(ctx.root, SETTINGS);
      await confinedMkdir(ctx.root, dirname(path), { recursive: true, mode: 0o700 });
      const written = await withGuardedConfigWrite(ctx.root, path, mutate);
      if (isGuardedWriteFailure(written)) throw new Error(written.reason);
    }
  } catch (error) {
    result.conflict = true;
    result.warnings.push(`gemini: ${(error as Error).message}`);
  }
  return result;
}

async function connected(root: string): Promise<boolean> {
  try {
    const { doc } = await readSettings(root);
    return !!object(doc.mcpServers)?.openlore && readMeta(doc)?.paths.includes('mcpServers.openlore') === true;
  } catch { return false; }
}

/** Installed moments for doctor; names come from this adapter, never from untrusted metadata. */
export async function geminiHookMoments(root: string): Promise<string[]> {
  try {
    const { doc } = await readSettings(root);
    const hooks = object(doc.hooks) ?? {};
    return HOOKS.filter(def => Array.isArray(hooks[def.event]) && (hooks[def.event] as unknown[]).some(group =>
      Array.isArray(object(group)?.hooks) && (object(group)!.hooks as unknown[]).some(hook => object(hook)?.name === def.name)))
      .map(def => def.name === 'openlore-orient' ? 'prompt-submitted' : def.args[1]);
  } catch { return []; }
}

export const geminiAdapter: Adapter = {
  name: 'gemini', supportsGlobal: true,
  isConnected: async root => await connected(root) || await hasManagedBlock(root, 'GEMINI.md'), isConnectedUserScope: connected,
  async apply(ctx) {
    // Gemini merges project hooks with user hooks: register once, at the user scope when present.
    const inherited = ctx.scope !== 'user' && ctx.userScopeRoot && await connected(ctx.userScopeRoot);
    const result = await settings(ctx, !!inherited);
    if (result.conflict) return result;
    const markdown = await applyMarkdownBlock(ctx, {
      fileName: ctx.scope === 'user' ? '.gemini/GEMINI.md' : 'GEMINI.md',
      createIfMissing: true, blockBody: ctx.instructionTemplate,
    });
    return { changes: [...result.changes, ...markdown.changes], warnings: [...result.warnings, ...markdown.warnings], conflict: markdown.conflict };
  },
  async uninstall(ctx) {
    const result = await settings(ctx, true);
    if (result.conflict) return result;
    const markdown = await uninstallMarkdownBlock(ctx, ctx.scope === 'user' ? '.gemini/GEMINI.md' : 'GEMINI.md', true);
    return { changes: [...result.changes, ...markdown.changes], warnings: [...result.warnings, ...markdown.warnings], conflict: markdown.conflict };
  },
};
