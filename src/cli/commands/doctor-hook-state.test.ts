/**
 * `openlore doctor` separates an installed hook from a running one (change:
 * serve-every-client-from-one-core, task 4.2; spec cli `DoctorSeparatesInstalledFromRunning`).
 *
 * The Codex hooks are written by the real install adapter and the runs by the real recorder, so the
 * check reads what an install and a hook leave on disk.
 */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkHookState } from './doctor.js';
import { codexAdapter, readCodexLoopHooks } from '../install/adapters/codex.js';
import type { ApplyContext } from '../install/adapters/types.js';
import { hookRunsPath, recordHookRun } from '../../core/services/hook-health.js';
import { codexHookCommandsPath } from '../../core/services/hook-state.js';

describe('doctor: hook state', () => {
  let base: string;
  let repo: string;
  let home: string;
  /** Install the Codex hooks as an OpenLore at `entry` would write them. */
  const install = (entry: string, extra: Partial<ApplyContext> = {}) => codexAdapter.apply({
    root: repo, scope: 'repo', platform: 'linux',
    platformCommandRuntime: { nodeExecutable: '/usr/bin/node', pathValue: '/usr/bin', openloreCliEntry: entry },
    instructionTemplate: '', dryRun: false, force: false, ...extra,
  });
  const V1 = '/opt/openlore-1/dist/cli/index.js';
  const V2 = '/opt/openlore-2/dist/cli/index.js';
  const codexRan = (moment: string, t = new Date()) => recordHookRun(repo, { moment, ms: 5, outcome: 'ok', shown: 0, harness: 'codex', t: t.toISOString() });
  const check = () => checkHookState(repo, home);
  const ALL = 'before-edit, after-tools, before-stop, after-compact';

  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'openlore-hook-state-')));
    repo = join(base, 'repo');
    home = join(base, 'home');
    mkdirSync(join(repo, '.openlore'), { recursive: true });
    writeFileSync(join(repo, '.openlore', 'config.json'), '{}');
    mkdirSync(home);
  });
  afterEach(() => rmSync(base, { recursive: true, force: true }));

  it('says nothing when no hook is installed, or this is not an OpenLore project (a hook records nothing there)', async () => {
    expect(await check()).toBeNull();
    await install(V1);
    expect(await check()).not.toBeNull();
    // A bare `.openlore/` with no config and no analysis is not a project a hook finds.
    rmSync(join(repo, '.openlore', 'config.json'));
    expect(await check()).toBeNull();
  });

  it('a Codex hook that never ran is "not seen", is not reported as working, and says how to review it', async () => {
    await install(V1);
    const r = (await check())!;
    expect(r.name).toBe('Hook state');
    expect(r.status).toBe('warn');
    expect(r.detail).toBe(`Codex: 0 of 4 installed hook moments seen to run; not seen: ${ALL}`);
    expect(r.fix).toContain('Open Codex in this repository, review and trust the OpenLore hooks, then run a turn');
  });

  it('a run by another client, or by no named client, does not make a Codex hook seen', async () => {
    await install(V1);
    await recordHookRun(repo, { moment: 'before-edit', ms: 5, outcome: 'ok', shown: 0, harness: 'claude-code' });
    await recordHookRun(repo, { moment: 'before-stop', ms: 5, outcome: 'ok', shown: 0 });
    expect((await check())!.detail).toBe(`Codex: 0 of 4 installed hook moments seen to run; not seen: ${ALL}`);
  });

  it('a recorded Codex run makes its moment seen, whatever the run\'s outcome', async () => {
    await install(V1);
    await codexRan('before-edit');
    await recordHookRun(repo, { moment: 'before-stop', ms: 5, outcome: 'overrun', shown: 0, harness: 'codex' });
    const r = (await check())!;
    expect(r.status).toBe('ok');
    expect(r.detail).toBe('Codex: 2 of 4 installed hook moments seen to run; not seen: after-tools, after-compact');
    expect(r.fix).toBeUndefined();
  });

  it('an upgrade that rewrote the hook command says Codex must review it again, until a run is seen', async () => {
    await install(V1);
    const day = (n: number) => new Date(Date.now() - n * 24 * 3600 * 1000);
    for (const m of ['before-edit', 'after-tools', 'before-stop', 'after-compact']) await codexRan(m, day(2));
    expect((await check())!).toMatchObject({ status: 'ok', detail: 'Codex: 4 of 4 installed hook moments seen to run' });

    await install(V2);
    const changed = (await check())!;
    expect(changed.status).toBe('warn');
    expect(changed.detail).toBe(`Codex: 0 of 4 installed hook moments seen to run; its command changed after the last run seen, so Codex must review it again: ${ALL}`);
    expect(changed.fix).toContain('review and trust the OpenLore hooks again');

    // The user reviewed one hook in Codex, and it ran.
    await codexRan('before-edit');
    const after = (await check())!;
    expect(after.status).toBe('warn');
    expect(after.detail).toBe('Codex: 1 of 4 installed hook moments seen to run; its command changed after the last run seen, so Codex must review it again: after-tools, before-stop, after-compact');
  });

  it('an install that writes the same command again changes nothing', async () => {
    await install(V1);
    await codexRan('before-edit');
    const record = readFileSync(codexHookCommandsPath(repo), 'utf8');
    await install(V1);
    expect(readFileSync(codexHookCommandsPath(repo), 'utf8')).toBe(record);
    expect((await check())!.detail).toBe('Codex: 1 of 4 installed hook moments seen to run; not seen: after-tools, before-stop, after-compact');
  });

  it('a dry run records nothing', async () => {
    await install(V1, { dryRun: true });
    expect(await readCodexLoopHooks(repo)).toBeNull();
    expect(() => readFileSync(codexHookCommandsPath(repo))).toThrow();
  });

  it('a command changed outside install (a hand edit) needs review again from the time the file changed', async () => {
    await install(V1);
    await codexRan('before-stop', new Date(Date.now() - 3600_000));
    const hooksPath = join(repo, '.codex', 'hooks.json');
    writeFileSync(hooksPath, readFileSync(hooksPath, 'utf8').split(V1).join(V2));
    expect((await check())!.detail).toContain('so Codex must review it again: before-edit, after-tools, before-stop, after-compact');
    // A run after the file changed is a run of the command now installed.
    utimesSync(hooksPath, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
    await codexRan('before-stop');
    expect((await check())!.detail).toBe('Codex: 1 of 4 installed hook moments seen to run; its command changed after the last run seen, so Codex must review it again: before-edit, after-tools, after-compact');
  });

  it('uninstalling drops the command record with the hooks', async () => {
    await install(V1);
    await codexAdapter.uninstall({ root: repo, scope: 'repo', platform: 'linux', platformCommandRuntime: {}, instructionTemplate: '', dryRun: false, force: false });
    expect(JSON.parse(readFileSync(codexHookCommandsPath(repo), 'utf8'))).toEqual({ version: 1, hooks: {} });
    expect(await check()).toBeNull();
  });

  it('Claude Code: installed moments from the settings files, seen by runs that name Claude Code', async () => {
    const group = (step: string) => [{ _openlore: true, hooks: [{ type: 'command', command: `npx --yes openlore ${step}` }] }];
    mkdirSync(join(repo, '.claude'));
    writeFileSync(join(repo, '.claude', 'settings.json'), JSON.stringify({ hooks: {
      UserPromptSubmit: group('orient --inject'),
      SessionStart: group('orient --json'),
      PreToolUse: group('hook before-edit'),
      PostToolUse: group('hook after-tools'),
      PostToolUseFailure: group('hook after-tools'),
      Stop: group('hook before-stop'),
    } }));
    const none = (await check())!;
    expect(none.status).toBe('warn');
    expect(none.detail).toBe('Claude Code: 0 of 4 installed hook moments seen to run; not seen: prompt-submitted, before-edit, after-tools, before-stop');
    expect(none.fix).toContain('Start a Claude Code session here');

    // Runs recorded before the record named its client: said, and not warned about.
    await recordHookRun(repo, { moment: 'before-edit', ms: 5, outcome: 'ok', shown: 0 });
    expect((await check())!).toMatchObject({ status: 'ok', detail: expect.stringContaining('1 of those have a run that names no client') });

    await recordHookRun(repo, { moment: 'prompt-submitted', ms: 5, outcome: 'ok', shown: 0, harness: 'claude-code' });
    await recordHookRun(repo, { moment: 'before-stop', ms: 5, outcome: 'ok', shown: 0, harness: 'claude-code' });
    await install(V1);
    const both = (await check())!;
    expect(both.status).toBe('warn');
    expect(both.detail).toBe(
      'Claude Code: 2 of 4 installed hook moments seen to run; not seen: before-edit, after-tools; 1 of those have a run that names no client. '
      + `Codex: 0 of 4 installed hook moments seen to run; not seen: ${ALL}`,
    );
  });

  it('prints nothing from a hostile run record or hooks file: no escape, no command, no secret', async () => {
    await install(V1);
    const hooksPath = join(repo, '.codex', 'hooks.json');
    const doc = JSON.parse(readFileSync(hooksPath, 'utf8')) as { hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>> };
    // A hand-edited command with a secret in front of the managed tail.
    doc.hooks.Stop[0].hooks[0].command = `API_TOKEN=sk-live-DO-NOT-PRINT \u001b[31m${doc.hooks.Stop[0].hooks[0].command}`;
    writeFileSync(hooksPath, JSON.stringify(doc));
    mkdirSync(join(repo, '.openlore', 'session-ledger'), { recursive: true });
    writeFileSync(hookRunsPath(repo), [
      JSON.stringify({ t: new Date().toISOString(), moment: 'before-edit\u001b]0;owned\u0007', ms: 1, outcome: 'ok', shown: 0, harness: 'codex' }),
      JSON.stringify({ t: new Date().toISOString(), moment: 'before-edit', ms: 1, outcome: 'ok', shown: 0, harness: 'codex\u001b[2J' }),
      JSON.stringify({ t: '\u001b[31mnow', moment: 'after-tools', ms: 1, outcome: 'ok', shown: 0, harness: 'codex' }),
      'x'.repeat(100_000),
    ].join('\n') + '\n');
    const r = (await check())!;
    const printed = `${r.detail} ${r.fix ?? ''}`;
    // eslint-disable-next-line no-control-regex -- the test looks for the control characters themselves
    expect(printed).not.toMatch(/[\u0000-\u001f\u007f]/);
    expect(printed).not.toContain('sk-live');
    expect(printed).not.toContain('index.js');
    expect(printed).not.toContain('owned');
    // None of the hostile lines counts as a run.
    expect(r.detail).toContain('Codex: 0 of 4 installed hook moments seen to run');
  });

  it('a hooks file that is not JSON, or is too large, is not read as installed hooks', async () => {
    mkdirSync(join(repo, '.codex'));
    writeFileSync(join(repo, '.codex', 'hooks.json'), '{ not json');
    expect(await readCodexLoopHooks(repo)).toBeNull();
    expect(await check()).toBeNull();
    writeFileSync(join(repo, '.codex', 'hooks.json'), JSON.stringify({ hooks: {}, pad: 'x'.repeat(1024 * 1024) }));
    expect(await readCodexLoopHooks(repo)).toBeNull();
  });
});
