/**
 * The catch-up since the previous session at the prompt-submitted moment (change:
 * add-session-catch-up-briefing): on the first prompt of a session only, after the slim digest,
 * inside the injection budget (the task block is kept), and never without a session id or with
 * injection off. Real filesystem and git; only stdin and the ranked briefing are supplied.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const stdin = vi.hoisted(() => ({ raw: '' }));
const briefing = vi.hoisted(() => vi.fn());
vi.mock('../../utils/stdin.js', () => ({ readStdin: async () => stdin.raw }));
vi.mock('../../core/services/mcp-handlers/briefing-since.js', () => ({ handleBriefingSince: briefing }));

import { injectOutput, type PromptDelivery } from './orient.js';
import { buildCatchUp } from './orient-inject.js';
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
/** Session s1 runs at `base`; then a commit changes the hub. Returns the catch-up lines s2 should get. */
const s1ThenHubChange = async (name = 'hub'): Promise<string> => {
  say('s1');
  await injectOutput(root, undefined);
  commitFile('src/hub.ts', 'export function hub() { return 1; }\n');
  briefing.mockResolvedValue({ baseRef: base, briefing: [{ name, file: 'src/hub.ts', tier: 'hub-change' }], truncation: { omitted: 0 } });
  return [
    `OpenLore catch-up since the last session (its last commit ${base.slice(0, 12)}; 1 commit(s) since):`,
    `- Changed: hub-change ${name} (src/hub.ts).`,
  ].join('\n');
};

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'olcatchupinject-')));
  git('init', '-q', '-b', 'main');
  base = commitFile('src/hub.ts', 'export function hub() {}\n');
  mkdirSync(analysis(), { recursive: true });
  writeFileSync(join(analysis(), 'llm-context.json'), '{}');
  writeFileSync(join(analysis(), 'CODEBASE.slim.md'), slim());
  briefing.mockReset();
});
afterEach(() => { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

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

  it('with no room for even the header, only the task block is printed', async () => {
    await s1ThenHubChange();
    writeConfig({ tokenBudget: estimateTokens(SILENCE_CONTRACT_LINE) });
    say('s2');
    expect(await injectOutput(root, undefined)).toBe(SILENCE_CONTRACT_LINE);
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

  it('a catch-up past its time limit is abandoned silently, and the caller is told to exit', async () => {
    await s1ThenHubChange();
    briefing.mockImplementation(() => new Promise(() => undefined));
    const late = await buildCatchUp(root, 's2', 50);
    expect(late).toMatchObject({ lines: [], abandoned: true });
    // Through the moment: the output is the task block alone, and the delivery is marked.
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    try {
      say('s2');
      const delivery: PromptDelivery = { pushed: [] };
      let settled = false;
      const out = injectOutput(root, undefined, undefined, false, undefined, delivery).finally(() => { settled = true; });
      // Real git and file I/O run between timers: advance until the moment returns.
      while (!settled) {
        await vi.advanceTimersByTimeAsync(250);
        await new Promise(r => setImmediate(r));
      }
      expect(await out).toBe(`${slim().replace(/\n$/, '')}\n\n${SILENCE_CONTRACT_LINE}`);
      expect(delivery.abandoned).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
