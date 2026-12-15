/**
 * Every exit path of a hook process records its run, with the client that ran it (change:
 * serve-every-client-from-one-core, task 4.2). The hooks are run as processes, from source through
 * tsx, as a client runs them: the record is read from disk afterwards.
 *
 * Three paths write no record, and each is asserted as such: a directory in no OpenLore project (no
 * place to record), a moment this version does not know (no moment to name), and a user-scope hook
 * that stands down because the repository's own hook runs, and records, the same event.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { hookRunsPath } from '../../core/services/hook-health.js';

const CLI = fileURLToPath(new URL('../index.ts', import.meta.url));
const FAST_ENTRY = fileURLToPath(new URL('../hook-read.ts', import.meta.url));
const TSX = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;

let base = '';
let root = '';
beforeAll(() => { base = realpathSync(mkdtempSync(join(tmpdir(), 'olhookrecord-'))); });
afterAll(() => rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
let n = 0;
beforeEach(() => {
  root = join(base, `repo${n++}`);
  mkdirSync(join(root, '.openlore'), { recursive: true });
  writeFileSync(join(root, '.openlore', 'config.json'), '{}');
  writeFileSync(join(root, 'a.ts'), 'export const a = 1;\n');
});

/** The environment of a hook process, without the variables of the session that runs this suite. */
function env(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const e: NodeJS.ProcessEnv = { ...process.env, OPENLORE_NO_AUTO_ANALYZE: '1', ...extra };
  if (!('CLAUDE_PROJECT_DIR' in extra)) delete e.CLAUDE_PROJECT_DIR;
  return e;
}
function run(args: string[], payload: Record<string, unknown>, opts: { env?: Record<string, string>; entry?: string; cwd?: string } = {}) {
  const r = spawnSync(process.execPath, ['--import', TSX, opts.entry ?? CLI, ...args], { cwd: opts.cwd ?? root, input: JSON.stringify({ cwd: opts.cwd ?? root, ...payload }), encoding: 'utf8', timeout: 110_000, env: env(opts.env) });
  expect(r.status, r.stderr).toBe(0);
  return r.stdout;
}
const runs = (dir = root) => {
  try { return readFileSync(hookRunsPath(dir), 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l) as { moment: string; outcome: string; harness?: string; ms: number }); } catch { return []; }
};
const edit = (file = 'a.ts') => ({ session_id: 's', tool_name: 'Edit', tool_input: { file_path: join(root, file), old_string: '1', new_string: '2' } });

describe('a hook process records its run and its client', { timeout: 240_000 }, () => {
  it('Codex: a held stop\'s retry prints {} and is recorded as a Codex run', () => {
    expect(run(['hook', 'before-stop', '--harness', 'codex'], { session_id: 's', stop_hook_active: true }).trim()).toBe('{}');
    expect(runs()).toMatchObject([{ moment: 'before-stop', outcome: 'ok', harness: 'codex' }]);
  });

  it('Claude Code is named by the variable it sets; a moment turned off is still a run', () => {
    writeFileSync(join(root, '.openlore', 'config.json'), JSON.stringify({ hooks: { 'before-edit': false, 'prompt-submitted': false } }));
    expect(run(['hook', 'before-edit'], edit(), { env: { CLAUDE_PROJECT_DIR: root } })).toBe('');
    expect(run(['orient', '--inject'], { session_id: 's', prompt: 'fix the parser' }, { env: { CLAUDE_PROJECT_DIR: root } })).toBe('');
    expect(runs()).toMatchObject([
      { moment: 'before-edit', outcome: 'ok', harness: 'claude-code' },
      { moment: 'prompt-submitted', outcome: 'ok', harness: 'claude-code' },
    ]);
  });

  it('Pi names itself; a run with no flag and no Claude Code variable names no client', () => {
    run(['hook', 'after-tools', '--harness', 'pi'], { session_id: 's', tool_name: 'Bash', tool_input: { command: 'true' }, tool_response: { exit_code: 0 } });
    run(['hook', 'before-edit'], edit());
    const got = runs();
    expect(got).toMatchObject([{ moment: 'after-tools', harness: 'pi' }, { moment: 'before-edit', outcome: 'ok' }]);
    expect(got[1].harness).toBeUndefined();
    expect(got[1].ms).toBeGreaterThan(0);
  });

  it('the after-read fast entry records the client too', () => {
    // No index: the fast entry settles the read itself.
    const read = { session_id: 's', tool_name: 'Read', tool_input: { file_path: join(root, 'a.ts') }, tool_response: {} };
    expect(run(['hook', 'after-read'], read, { entry: FAST_ENTRY, env: { CLAUDE_PROJECT_DIR: root } })).toBe('');
    expect(runs()).toMatchObject([{ moment: 'after-read', outcome: 'ok', harness: 'claude-code' }]);
  });

  it('a user-scope hook stands down for the repository\'s own hook, which records the event once', () => {
    mkdirSync(join(root, '.claude'));
    writeFileSync(join(root, '.claude', 'settings.json'), JSON.stringify({ hooks: { PreToolUse: [{ _openlore: true, hooks: [{ type: 'command', command: 'npx --yes openlore hook before-edit' }] }] } }));
    run(['hook', 'before-edit', '--scope', 'user'], edit(), { env: { CLAUDE_PROJECT_DIR: root } });
    expect(runs()).toEqual([]);
    run(['hook', 'before-edit'], edit(), { env: { CLAUDE_PROJECT_DIR: root } });
    // Where the repository does not wire the moment, the user-scope hook is the one that runs.
    run(['hook', 'after-tools', '--scope', 'user'], edit(), { env: { CLAUDE_PROJECT_DIR: root } });
    expect(runs()).toMatchObject([{ moment: 'before-edit', harness: 'claude-code' }, { moment: 'after-tools', harness: 'claude-code' }]);
  });

  it('no project, or no such moment: exits 0, prints nothing, and writes no record', () => {
    const outside = join(base, `outside${n++}`);
    mkdirSync(outside);
    expect(run(['hook', 'before-edit', '--harness', 'codex'], { session_id: 's', tool_name: 'apply_patch', tool_input: { command: '*** Begin Patch\n*** End Patch' } }, { cwd: outside })).toBe('');
    expect(runs(outside)).toEqual([]);
    expect(run(['hook', 'made-up-moment', '--harness', 'codex'], { session_id: 's' })).toBe('');
    expect(runs()).toEqual([]);
  });
});
