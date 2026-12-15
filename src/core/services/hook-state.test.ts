/**
 * Hook state (change: serve-every-client-from-one-core, task 4.2): the Codex command record, and
 * the state of each installed hook moment.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { clientHookState, codexCommandChangedAt, codexHookCommandsPath, describeHookState, momentOfStep, readCodexHookCommands, recordCodexHookCommands } from './hook-state.js';
import type { HookRun } from './hook-health.js';

const dirs: string[] = [];
const fresh = (withStore = true) => {
  const d = mkdtempSync(join(tmpdir(), 'olhookstate-'));
  dirs.push(d);
  if (withStore) mkdirSync(join(d, '.openlore'));
  return d;
};
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const T0 = new Date('2026-12-01T10:00:00.000Z');
const T1 = new Date('2026-12-05T10:00:00.000Z');
const run = (harness: HookRun['harness'], moment: HookRun['moment'], t: Date): HookRun => ({ t: t.toISOString(), moment, ms: 5, outcome: 'ok', shown: 0, ...(harness ? { harness } : {}) });
const SECRET_COMMAND = '"/opt/node" "/opt/openlore/dist/cli/index.js" hook before-edit --harness codex --token sk-live-DO-NOT-STORE';

describe('the Codex hook command record', () => {
  it('a first install is not a change; the same command keeps its entry; a new command is a change', async () => {
    const root = fresh();
    await recordCodexHookCommands(root, [{ moment: 'before-edit', command: 'A' }], new Map(), T0);
    const first = readCodexHookCommands(root);
    expect(first['before-edit']).toMatchObject({ since: T0.toISOString(), replaced: false });
    await recordCodexHookCommands(root, [{ moment: 'before-edit', command: 'A' }], new Map([['before-edit', 'A']]), T1);
    expect(readCodexHookCommands(root)).toEqual(first);
    await recordCodexHookCommands(root, [{ moment: 'before-edit', command: 'B' }], new Map([['before-edit', 'A']]), T1);
    expect(readCodexHookCommands(root)['before-edit']).toMatchObject({ since: T1.toISOString(), replaced: true });
    expect(readCodexHookCommands(root)['before-edit']!.hash).not.toBe(first['before-edit']!.hash);
  });

  it('with no earlier record, a command that differs from the one in the hooks file is a change', async () => {
    const root = fresh();
    await recordCodexHookCommands(root, [{ moment: 'before-stop', command: 'new' }], new Map([['before-stop', 'old']]), T1);
    expect(readCodexHookCommands(root)['before-stop']).toMatchObject({ replaced: true });
  });

  it('holds a hash, never the command', async () => {
    const root = fresh();
    await recordCodexHookCommands(root, [{ moment: 'before-edit', command: SECRET_COMMAND }], new Map(), T0);
    const text = readFileSync(codexHookCommandsPath(root), 'utf8');
    expect(text).not.toContain('sk-live');
    expect(text).not.toContain('/opt/node');
    expect(readCodexHookCommands(root)['before-edit']!.hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('an uninstall drops the entries; a repository without .openlore/ gets no record', async () => {
    const root = fresh();
    await recordCodexHookCommands(root, [{ moment: 'before-edit', command: 'A' }], new Map(), T0);
    await recordCodexHookCommands(root, [], new Map([['before-edit', 'A']]), T1);
    expect(readCodexHookCommands(root)).toEqual({});
    const bare = fresh(false);
    await recordCodexHookCommands(bare, [{ moment: 'before-edit', command: 'A' }], new Map(), T0);
    expect(existsSync(join(bare, '.openlore'))).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('never writes through a linked folder', async () => {
    const root = fresh();
    const outside = fresh(false);
    symlinkSync(outside, join(root, '.openlore', 'session-ledger'));
    await expect(recordCodexHookCommands(root, [{ moment: 'before-edit', command: 'A' }], new Map(), T0)).resolves.toBeUndefined();
    expect(existsSync(join(outside, 'codex-hook-commands.json'))).toBe(false);
  });

  it('a corrupt, oversized or hostile record reads as no record, field by field', () => {
    const root = fresh();
    mkdirSync(join(root, '.openlore', 'session-ledger'));
    const write = (text: string) => writeFileSync(codexHookCommandsPath(root), text);
    const good = { hash: 'a'.repeat(64), since: T0.toISOString(), replaced: true };
    write('not json');
    expect(readCodexHookCommands(root)).toEqual({});
    write('null');
    expect(readCodexHookCommands(root)).toEqual({});
    write(JSON.stringify({ hooks: [good] }));
    expect(readCodexHookCommands(root)).toEqual({});
    write(JSON.stringify({ hooks: {
      'before-edit': good,
      'after-tools': { ...good, hash: 'A'.repeat(64) },            // not lower-case hex
      'before-stop': { ...good, since: 'x'.repeat(5000) },          // too long, not a date
      'after-compact': { ...good, replaced: 'yes' },                // not a boolean
      'made-up-moment\u001b[31m': good,                             // not a moment this version knows
      'after-read': null,
    } }));
    expect(readCodexHookCommands(root)).toEqual({ 'before-edit': good });
    write(JSON.stringify({ hooks: { 'before-edit': good }, pad: 'x'.repeat(70_000) }));
    expect(readCodexHookCommands(root)).toEqual({});
  });

  it.skipIf(process.platform === 'win32')('a record that is a link is not followed', () => {
    const root = fresh();
    const outside = fresh(false);
    mkdirSync(join(root, '.openlore', 'session-ledger'));
    writeFileSync(join(outside, 'r.json'), JSON.stringify({ hooks: { 'before-edit': { hash: 'a'.repeat(64), since: T0.toISOString(), replaced: true } } }));
    symlinkSync(join(outside, 'r.json'), codexHookCommandsPath(root));
    expect(readCodexHookCommands(root)).toEqual({});
  });
});

describe('codexCommandChangedAt', () => {
  const MTIME = Date.parse('2026-12-09T00:00:00Z');
  it('no record: no change is known', () => {
    expect(codexCommandChangedAt('A', undefined, MTIME)).toBeUndefined();
  });
  it('the recorded command: changed when it replaced another one, at the time recorded', async () => {
    const root = fresh();
    await recordCodexHookCommands(root, [{ moment: 'before-edit', command: 'A' }], new Map(), T0);
    expect(codexCommandChangedAt('A', readCodexHookCommands(root)['before-edit'], MTIME)).toBeUndefined();
    await recordCodexHookCommands(root, [{ moment: 'before-edit', command: 'B' }], new Map(), T1);
    expect(codexCommandChangedAt('B', readCodexHookCommands(root)['before-edit'], MTIME)).toBe(T1.getTime());
    // A command install did not record: changed by something else, no later than the file's own change.
    expect(codexCommandChangedAt('C', readCodexHookCommands(root)['before-edit'], MTIME)).toBe(MTIME);
  });
});

describe('clientHookState', () => {
  it('a hook that never ran is not seen; a run of another client, or of no named client, does not count', () => {
    const runs = [run('claude-code', 'before-edit', T0), run(undefined, 'before-edit', T0), run('codex', 'after-tools', T0)];
    expect(clientHookState('codex', ['before-edit', 'after-tools'], runs).hooks).toEqual([
      { moment: 'before-edit', state: 'not-seen' },
      { moment: 'after-tools', state: 'seen' },
    ]);
  });

  it('a command changed after the last run seen: review again; a run after the change: seen', () => {
    const changed = new Map([['before-edit' as const, T1.getTime()]]);
    expect(clientHookState('codex', ['before-edit'], [run('codex', 'before-edit', T0)], changed).hooks).toEqual([{ moment: 'before-edit', state: 'review-again' }]);
    expect(clientHookState('codex', ['before-edit'], [], changed).hooks).toEqual([{ moment: 'before-edit', state: 'review-again' }]);
    expect(clientHookState('codex', ['before-edit'], [run('codex', 'before-edit', T0), run('codex', 'before-edit', new Date(T1.getTime() + 1))], changed).hooks).toEqual([{ moment: 'before-edit', state: 'seen' }]);
  });

  it('lists each installed moment once, in loop order', () => {
    expect(clientHookState('claude-code', ['before-stop', 'after-tools', 'after-tools', 'prompt-submitted'], []).hooks.map(h => h.moment)).toEqual(['prompt-submitted', 'after-tools', 'before-stop']);
  });
});

describe('describeHookState', () => {
  it('a Codex hook that never ran: no run seen, how to review it, and a warning', () => {
    const d = describeHookState([clientHookState('codex', ['before-edit', 'before-stop'], [])]);
    expect(d.status).toBe('warn');
    expect(d.detail).toBe('Codex: 0 of 2 installed hook moments seen to run; not seen: before-edit, before-stop');
    expect(d.fix).toContain('review and trust the OpenLore hooks, then run a turn');
    expect(d.fix).toContain('OpenLore does not trust a hook for you');
  });

  it('a changed command says Codex must review it again, even when other hooks were seen', () => {
    const runs = [run('codex', 'before-edit', T0), run('codex', 'before-stop', T0)];
    const d = describeHookState([clientHookState('codex', ['before-edit', 'before-stop'], runs, new Map([['before-stop' as const, T1.getTime()]]))]);
    expect(d.status).toBe('warn');
    expect(d.detail).toBe('Codex: 1 of 2 installed hook moments seen to run; its command changed after the last run seen, so Codex must review it again: before-stop');
    expect(d.fix).toContain('review and trust the OpenLore hooks again');
  });

  it('every hook seen: ok, with no fix; a moment not seen beside seen ones is named, not warned', () => {
    const runs = [run('claude-code', 'before-edit', T0), run('claude-code', 'before-stop', T0)];
    expect(describeHookState([clientHookState('claude-code', ['before-edit', 'before-stop'], runs)])).toEqual({ status: 'ok', detail: 'Claude Code: 2 of 2 installed hook moments seen to run' });
    const part = describeHookState([clientHookState('claude-code', ['before-edit', 'after-compact'], runs)]);
    expect(part).toEqual({ status: 'ok', detail: 'Claude Code: 1 of 2 installed hook moments seen to run; not seen: after-compact' });
  });

  it('runs recorded before the client was named excuse Claude Code, never Codex', () => {
    const unnamed = new Set(['before-edit' as const]);
    const claude = describeHookState([clientHookState('claude-code', ['before-edit'], [])], unnamed);
    expect(claude.status).toBe('ok');
    expect(claude.detail).toBe('Claude Code: 0 of 1 installed hook moments seen to run; not seen: before-edit; 1 of those have a run that names no client');
    expect(describeHookState([clientHookState('claude-code', ['before-edit'], [])]).status).toBe('warn');
    expect(describeHookState([clientHookState('codex', ['before-edit'], [])], unnamed).status).toBe('warn');
  });

  it('a client with no installed hook is left out', () => {
    expect(describeHookState([clientHookState('codex', [], []), clientHookState('claude-code', ['before-edit'], [run('claude-code', 'before-edit', T0)])]).detail).toBe('Claude Code: 1 of 1 installed hook moments seen to run');
  });
});

describe('momentOfStep', () => {
  it('maps the wired steps to loop moments, and nothing else', () => {
    expect(momentOfStep('hook before-edit')).toBe('before-edit');
    expect(momentOfStep('orient --inject')).toBe('prompt-submitted');
    expect(momentOfStep('orient --json')).toBeUndefined();
    expect(momentOfStep('hook made-up')).toBeUndefined();
    expect(momentOfStep('mcp')).toBeUndefined();
  });
});
