/**
 * The catch-up since the previous session at the prompt-submitted moment (change:
 * add-session-catch-up-briefing): on the first prompt of a session only, after the slim digest,
 * inside the injection budget (the task block is kept), and never without a session id or with
 * injection off. Real filesystem and git; stdin and the ranked briefing are supplied, and the
 * detached worker runs in this process (the start marker and the result file are real).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const stdin = vi.hoisted(() => ({ raw: '' }));
const briefing = vi.hoisted(() => vi.fn());
/** How the stubbed worker behaves: run at once, or start and never write a result. */
const worker = vi.hoisted(() => ({ mode: 'run' as 'run' | 'hang', starts: 0 }));
// The index's content fingerprint matches the working tree (its own tests are in src/api).
vi.mock('../../api/index-state.js', () => ({ openloreIndexState: async () => ({ matchesWorkingTree: true }) }));
vi.mock('../../utils/stdin.js', () => ({ readStdin: async () => stdin.raw }));
vi.mock('../../core/services/mcp-handlers/briefing-since.js', () => ({ handleBriefingSince: briefing }));
vi.mock('../../core/services/session-catch-up-worker.js', async (importActual) => {
  const actual = await importActual<typeof import('../../core/services/session-catch-up-worker.js')>();
  return {
    ...actual,
    // The real claim (an exclusive start marker), then the worker's real job in this process.
    startCatchUpWorker: (root: string, sessionId: string, mark: { head?: string; ledgerBytes?: number }) => {
      const claimed = actual.startCatchUpWorker(root, sessionId, mark as never, '/nonexistent/openlore-cli.js');
      if (!claimed) return false;
      worker.starts++;
      if (worker.mode === 'run') {
        void actual.runCatchUpWorker(root, {
          [actual.CATCH_UP_ENV.base]: mark.head, [actual.CATCH_UP_ENV.ledger]: String(mark.ledgerBytes ?? ''),
          [actual.CATCH_UP_ENV.out]: actual.catchUpPaths(root, sessionId).result,
        });
      }
      return true;
    },
  };
});

import { injectOutput } from './orient.js';
import { buildCatchUp } from './orient-inject.js';
import { catchUpPaths, CATCH_UP_WORKER_STALE_MS } from '../../core/services/session-catch-up-worker.js';
import { utimesSync } from 'node:fs';
import { renderCatchUpBlock } from '../../core/services/session-catch-up.js';
import { SILENCE_CONTRACT_LINE } from './orient-inject-render.js';
import { renderSlimDigest } from '../../core/analyzer/codebase-digest.js';
import { estimateTokens } from '../../core/services/llm-service.js';

let root = '';
const git = (...args: string[]) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: root, encoding: 'utf8' }).trim();
const commitFile = (file: string, text: string): string => {
  mkdirSync(join(root, file, '..'), { recursive: true });
  writeFileSync(join(root, file), text);
  git('add', '.');
  git('commit', '-q', '-m', `edit ${file}`);
  return git('rev-parse', 'HEAD');
};
const analysis = () => join(root, '.openlore', 'analysis');
const slim = () => renderSlimDigest({
  counts: { functions: 12, pairs: 30 }, hubs: [{ name: 'parseConfig', file: 'src/config.ts', callers: 9 }],
  callGraphLanguages: ['TypeScript'], fullDigestPath: '.openlore/analysis/CODEBASE.md',
});
const writeConfig = (contextInjection: Record<string, unknown>) => writeFileSync(join(root, '.openlore', 'config.json'), JSON.stringify({
  version: '1.0.0', projectType: 'nodejs', openspecPath: 'openspec',
  analysis: { maxFiles: 100, includePatterns: [], excludePatterns: [] },
  generation: { domains: 'auto' }, createdAt: '2026-01-01T00:00:00Z', lastRun: null,
  contextInjection,
}));
/** A prose prompt (no code anchor), so the task block is the once-per-session silence line. */
const say = (session: string | undefined, text = 'please keep going with the plan') => {
  stdin.raw = JSON.stringify({ ...(session ? { session_id: session } : {}), prompt: text });
};

let base = '';
/** The raw catch-up lines the last `s1ThenHubChange` set up. */
let lastLines: string[] = [];
/** Session s1 runs at `base`; then a commit changes the hub. Returns the catch-up lines s2 should get. */
const s1ThenHubChange = async (name = 'hub'): Promise<string> => {
  say('s1');
  await injectOutput(root, undefined);
  commitFile('src/hub.ts', 'export function hub() { return 1; }\n');
  writeFileSync(join(analysis(), 'fingerprint.json'), JSON.stringify({ commit: git('rev-parse', 'HEAD'), sourceTreeState: 'clean' }));
  briefing.mockImplementation(async (input: { onChangedSet?: (s: unknown) => void }) => {
    input.onChangedSet?.({ byFile: new Map([['src/hub.ts', { granularity: 'symbol', changed: [`src/hub.ts::${name}`], appeared: [], disappeared: [], referencing: [], dynamicDispatch: [] }]]), carried: [] });
    return { baseRef: base, briefing: [{ id: `src/hub.ts::${name}`, name: name, file: 'src/hub.ts', tier: 'hub-change' }], truncation: { omitted: 0 } };
  });
  lastLines = [
    `OpenLore catch-up since the last session (HEAD was ${base.slice(0, 12)} at its last hook; 1 commit(s) since, to ${git('rev-parse', 'HEAD').slice(0, 12)}):`,
    `- Changed: hub-change ${name} (src/hub.ts).`,
  ];
  return renderCatchUpBlock(lastLines);
};

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'olcatchupinject-')));
  git('init', '-q', '-b', 'main');
  base = commitFile('src/hub.ts', 'export function hub() {}\n');
  mkdirSync(analysis(), { recursive: true });
  writeFileSync(join(analysis(), 'llm-context.json'), '{}');
  writeFileSync(join(analysis(), 'CODEBASE.slim.md'), slim());
  briefing.mockReset();
  worker.mode = 'run';
  worker.starts = 0;
});
afterEach(() => { rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }); });

describe('session catch-up at the prompt-submitted moment', () => {
  it('the first session in a repository gets no catch-up', async () => {
    say('s1');
    expect(await injectOutput(root, undefined)).toBe(`${slim().replace(/\n$/, '')}\n\n${SILENCE_CONTRACT_LINE}`);
    expect(briefing).not.toHaveBeenCalled();
  });

  it('the first prompt of the next session carries it after the digest; the second prompt does not', async () => {
    const catchUp = await s1ThenHubChange();
    say('s2');
    expect(await injectOutput(root, undefined)).toBe(`${slim().replace(/\n$/, '')}\n\n${catchUp}\n\n${SILENCE_CONTRACT_LINE}`);
    say('s2');
    expect(await injectOutput(root, undefined)).toBe('');
    expect(briefing).toHaveBeenCalledTimes(1);
  });

  it('over budget, the task block is kept and the catch-up says how many lines it cut', async () => {
    const catchUp = await s1ThenHubChange('parseTheWholeConfigurationTreeAndValidateIt');
    // The digest waits for a later prompt at this budget; the task block and the header fit.
    const header = catchUp.split('\n')[0];
    const cut = '- 1 catch-up line(s) cut (token budget).';
    const keep = `${header}\n${cut}\n\n${SILENCE_CONTRACT_LINE}`;
    writeConfig({ tokenBudget: estimateTokens(keep) });
    expect(estimateTokens(`${catchUp}\n\n${SILENCE_CONTRACT_LINE}`)).toBeGreaterThan(estimateTokens(keep));
    say('s2');
    expect(await injectOutput(root, undefined)).toBe(keep);
  });

  it('with no room for even the header, only the task block is printed, and a later prompt gets the catch-up', async () => {
    const catchUp = await s1ThenHubChange();
    writeConfig({ tokenBudget: estimateTokens(SILENCE_CONTRACT_LINE) });
    say('s2');
    expect(await injectOutput(root, undefined)).toBe(SILENCE_CONTRACT_LINE);
    writeConfig({});
    say('s2');
    expect(await injectOutput(root, undefined)).toBe(`${slim().replace(/\n$/, '')}\n\n${catchUp}`);
    say('s2');
    expect(await injectOutput(root, undefined)).toBe('');
  });

  it('starts no worker when nothing moved since the last session (same HEAD, same ledger)', async () => {
    say('s1');
    await injectOutput(root, undefined);
    say('s2');
    expect(await injectOutput(root, undefined)).toBe(`${slim().replace(/\n$/, '')}\n\n${SILENCE_CONTRACT_LINE}`);
    expect(worker.starts).toBe(0);
    expect(briefing).not.toHaveBeenCalled();
  });

  it('a relative directory names the same files as the worker', async () => {
    const catchUp = await s1ThenHubChange();
    const cwd = process.cwd();
    process.chdir(root);
    try {
      expect(await buildCatchUp('.', 's2')).toMatchObject({ lines: lastLines });
      expect(catchUp).toContain('hub-change hub');
    } finally { process.chdir(cwd); }
  });

  it('a harness-written prompt neither prints nor uses up the catch-up', async () => {
    const catchUp = await s1ThenHubChange();
    say('s2', '<task-notification>\n<task-id>x</task-id>\n</task-notification>');
    expect(await injectOutput(root, undefined)).toBe('');
    say('s2');
    expect(await injectOutput(root, undefined)).toContain(catchUp);
  });

  it('contextInjection.mode "off" turns it off', async () => {
    await s1ThenHubChange();
    writeConfig({ mode: 'off' });
    say('s2');
    expect(await injectOutput(root, undefined)).toBe('');
    expect(briefing).not.toHaveBeenCalled();
  });

  it('without a session id nothing is printed for it', async () => {
    await s1ThenHubChange();
    say(undefined);
    expect(await injectOutput(root, undefined)).toBe(SILENCE_CONTRACT_LINE);
    expect(briefing).not.toHaveBeenCalled();
  });

  it('a worker not done in time: the first prompt keeps its output, a later prompt prints the catch-up once', async () => {
    const catchUp = await s1ThenHubChange();
    worker.mode = 'hang';
    say('s2');
    const t0 = Date.now();
    expect(await injectOutput(root, undefined)).toBe(`${slim().replace(/\n$/, '')}\n\n${SILENCE_CONTRACT_LINE}`);
    // It waited for the worker, within the moment's limit.
    expect(Date.now() - t0).toBeGreaterThanOrEqual(1_400);
    expect(Date.now() - t0).toBeLessThan(3_000);
    // A later prompt only looks: still running, so nothing, and at once.
    say('s2');
    const t1 = Date.now();
    expect(await injectOutput(root, undefined)).toBe('');
    expect(Date.now() - t1).toBeLessThan(1_000);
    // The worker writes its result; the next prompt prints it, and only that one.
    writeFileSync(catchUpPaths(root, 's2').result, JSON.stringify({ lines: lastLines }));
    say('s2');
    expect(await injectOutput(root, undefined)).toBe(catchUp);
    say('s2');
    expect(await injectOutput(root, undefined)).toBe('');
    expect(worker.starts).toBe(1);
  });

  it('a worker that never came back settles the catch-up silently', async () => {
    await s1ThenHubChange();
    worker.mode = 'hang';
    expect(await buildCatchUp(root, 's2', 50)).toBeUndefined();
    const old = (Date.now() - CATCH_UP_WORKER_STALE_MS - 1_000) / 1000;
    utimesSync(catchUpPaths(root, 's2').start, old, old);
    expect(await buildCatchUp(root, 's2', 50)).toMatchObject({ lines: [] });
    expect(worker.starts).toBe(1);
  });

  it('a result file that is not the worker\'s shape is not printed', async () => {
    await s1ThenHubChange();
    worker.mode = 'hang';
    await buildCatchUp(root, 's2', 10);
    writeFileSync(catchUpPaths(root, 's2').result, JSON.stringify({ lines: ['a', 'b', 'c', 'd', 'e', 'f', 'g'] }));
    expect(await buildCatchUp(root, 's2', 10)).toBeUndefined();
    writeFileSync(catchUpPaths(root, 's2').result, JSON.stringify({ lines: [7] }));
    expect(await buildCatchUp(root, 's2', 10)).toBeUndefined();
  });
});
