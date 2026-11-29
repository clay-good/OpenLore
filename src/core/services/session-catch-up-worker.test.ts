/**
 * The catch-up worker's file protocol (change: add-session-catch-up-briefing): one claim per
 * session, a result written only where the prompt hook looks, and a result read back only in the
 * shape the worker writes. The briefing is stubbed; git is real.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const briefing = vi.hoisted(() => vi.fn());
// The index's content fingerprint matches the working tree (its own tests are in src/api).
vi.mock('../../api/index-state.js', () => ({ openloreIndexState: async () => ({ matchesWorkingTree: true }) }));
vi.mock('./mcp-handlers/briefing-since.js', () => ({ handleBriefingSince: briefing }));

import { CATCH_UP_ENV, catchUpPaths, readCatchUpResult, runCatchUpWorker, startCatchUpWorker } from './session-catch-up-worker.js';
import { deliveredDir, writeSession } from './hook-session.js';

let root = '';
const git = (...args: string[]) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: root, encoding: 'utf8' }).trim();
let base = '';
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'olcatchupworker-')));
  git('init', '-q', '-b', 'main');
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'src/hub.ts'), 'a');
  git('add', '.');
  git('commit', '-q', '-m', 'one');
  base = git('rev-parse', 'HEAD');
  writeFileSync(join(root, 'src/hub.ts'), 'b');
  git('commit', '-q', '-am', 'two');
  // The index was built at this HEAD, from a clean tree.
  mkdirSync(join(root, '.openlore', 'analysis'), { recursive: true });
  writeFileSync(join(root, '.openlore', 'analysis', 'fingerprint.json'), JSON.stringify({ commit: git('rev-parse', 'HEAD'), sourceTreeState: 'clean' }));
  briefing.mockReset();
  briefing.mockImplementation(async (input: { onChangedSet?: (s: unknown) => void }) => {
    input.onChangedSet?.({ byFile: new Map([['src/hub.ts', { granularity: 'symbol', changed: [`src/hub.ts::${'hub'}`], appeared: [], disappeared: [], referencing: [], dynamicDispatch: [] }]]), carried: [] });
    return { baseRef: base, briefing: [{ id: `src/hub.ts::${'hub'}`, name: 'hub', file: 'src/hub.ts', tier: 'hub-change' }], truncation: { omitted: 0 } };
  });
});
// A spawned worker (started detached, its cwd the repository) can hold the folder on Windows for a moment.
afterEach(() => { rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }); });

const env = (out: string, head = base) => ({ [CATCH_UP_ENV.base]: head, [CATCH_UP_ENV.ledger]: '', [CATCH_UP_ENV.out]: out });

describe('runCatchUpWorker', () => {
  it('writes the catch-up lines to the session\'s result file', async () => {
    const { result } = catchUpPaths(root, 's2');
    await runCatchUpWorker(root, env(result));
    const lines = readCatchUpResult(result);
    expect(lines).toEqual([
      `OpenLore catch-up since the last session (HEAD was ${base.slice(0, 12)} at its last hook; 1 commit(s) since, to ${git('rev-parse', 'HEAD').slice(0, 12)}):`,
      '- Changed: hub-change hub (src/hub.ts).',
    ]);
  });

  it('refuses a result path outside the record folder, or not a catch-up file', async () => {
    const outside = join(root, 'elsewhere.json');
    await runCatchUpWorker(root, env(outside));
    expect(existsSync(outside)).toBe(false);
    const wrongName = join(deliveredDir(root), 'notes.json');
    await runCatchUpWorker(root, env(wrongName));
    expect(existsSync(wrongName)).toBe(false);
    const traversal = `${deliveredDir(root)}/../.${'a'.repeat(24)}.catch-up.json`;
    await runCatchUpWorker(root, env(traversal));
    expect(existsSync(join(root, '.openlore', 'session-ledger', `.${'a'.repeat(24)}.catch-up.json`))).toBe(false);
  });

  it('refuses a base that is not a commit id', async () => {
    const { result } = catchUpPaths(root, 's2');
    await runCatchUpWorker(root, env(result, 'HEAD~1'));
    expect(existsSync(result)).toBe(false);
    expect(briefing).not.toHaveBeenCalled();
  });

  it('never writes through a symlinked record folder', async () => {
    const victim = realpathSync(mkdtempSync(join(tmpdir(), 'olcatchupvictim-')));
    try {
      mkdirSync(join(root, '.openlore', 'session-ledger'), { recursive: true });
      symlinkSync(victim, join(root, '.openlore', 'session-ledger', 'hook-delivered'));
      await runCatchUpWorker(root, env(catchUpPaths(root, 's2').result));
      expect(readdirSync(victim)).toEqual([]);
      expect(startCatchUpWorker(root, 's2', { session: 'f'.repeat(24), head: base }, '/nonexistent.js')).toBe(false);
    } finally { rmSync(victim, { recursive: true, force: true }); }
  });
});

describe('startCatchUpWorker', () => {
  it('claims a session once; a second hook of the same session does not start another worker', () => {
    const mark = { session: 'f'.repeat(24), head: base };
    expect(startCatchUpWorker(root, 's2', mark, '/nonexistent/openlore-cli.js')).toBe(true);
    expect(existsSync(catchUpPaths(root, 's2').start)).toBe(true);
    expect(startCatchUpWorker(root, 's2', mark, '/nonexistent/openlore-cli.js')).toBe(false);
    // Another session has its own claim.
    expect(startCatchUpWorker(root, 's3', mark, '/nonexistent/openlore-cli.js')).toBe(true);
  });

  it('starts nothing without a commit to compare with', () => {
    expect(startCatchUpWorker(root, 's2', { session: 'f'.repeat(24) }, '/nonexistent.js')).toBe(false);
    expect(existsSync(catchUpPaths(root, 's2').start)).toBe(false);
  });

  it('its files are pruned with the session records after a week', async () => {
    const { start, result } = catchUpPaths(root, 'old');
    mkdirSync(deliveredDir(root), { recursive: true });
    writeFileSync(start, '');
    writeFileSync(result, '{"lines":[]}');
    const monthAgo = (Date.now() - 30 * 24 * 3600 * 1000) / 1000;
    for (const f of [start, result]) utimesSync(f, monthAgo, monthAgo);
    await writeSession(root, 'new', { keys: new Set(['k']), findings: {} });
    expect(existsSync(start) || existsSync(result)).toBe(false);
  });
});

describe('the worker process (the built CLI)', () => {
  const cli = join(__dirname, '..', '..', '..', 'dist', 'cli', 'index.js');
  it('orient --background-catch-up reads its job from the environment and writes the result', () => {
    expect(existsSync(cli), 'run `npm run build` first: this spawns the built entry').toBe(true);
    // No index here: the symbol line is not assessable, so the fact is a decision after the cursor.
    mkdirSync(join(root, '.openlore', 'decisions'), { recursive: true });
    writeFileSync(join(root, '.openlore', 'decisions', 'ledger.jsonl'),
      JSON.stringify({ id: 'abcd1234', title: 'use sqlite', from: null, to: 'draft', actor: 'agent', at: '2026-11-28T00:00:00Z' }) + '\n');
    const { result } = catchUpPaths(root, 's2');
    execFileSync(process.execPath, [cli, 'orient', '--background-catch-up', '--directory', '.'], {
      cwd: root, stdio: 'ignore', timeout: 60_000,
      env: { ...process.env, [CATCH_UP_ENV.base]: base, [CATCH_UP_ENV.ledger]: '0', [CATCH_UP_ENV.out]: result },
    });
    const lines = readCatchUpResult(result);
    expect(lines?.[0]).toBe(`OpenLore catch-up since the last session (HEAD was ${base.slice(0, 12)} at its last hook; 1 commit(s) since, to ${git('rev-parse', 'HEAD').slice(0, 12)}):`);
    expect(lines).toContain('- Decisions: recorded abcd1234 "use sqlite".');
  });
});

