/**
 * A command that mutes the logger around a tool dispatch must not change the
 * global `-q/--quiet` the user set: the mute is scoped to the dispatch.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const quietDuringDispatch: boolean[] = [];
const stdout: string[] = [];
vi.mock('../../core/services/tool-dispatch.js', async () => {
  const { logger } = await import('../../utils/logger.js');
  return {
    dispatchTool: vi.fn(async () => {
      quietDuringDispatch.push(logger.getOptions().quiet);
      logger.success('handler chatter');
      logger.error('handler failure');
      return { error: 'no index' };
    }),
  };
});
vi.mock('../output.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../output.js')>(),
  writeStdout: vi.fn(async (s: string) => { stdout.push(s); }),
  writeStderr: vi.fn(async () => {}),
}));

import { configureLogger, logger } from '../../utils/logger.js';
import { runHandoffCli } from './handoff.js';
import { runSpecStoreStatusCli } from './spec-store.js';
import { runWorkingSetContextCli } from './working-set.js';
import { runBriefingSinceCli } from './briefing-since.js';
import { runCoverageGapsCli } from './coverage-gaps.js';

const COMMANDS: Array<[string, () => Promise<number>]> = [
  ['handoff', () => runHandoffCli({ cwd: '/repo', json: true })],
  ['spec-store status', () => runSpecStoreStatusCli({ cwd: '/repo', json: true })],
  ['working-set context', () => runWorkingSetContextCli({ cwd: '/repo', json: true })],
  ['briefing-since', () => runBriefingSinceCli({ cwd: '/repo', json: true })],
  ['coverage-gaps', () => runCoverageGapsCli({ cwd: '/repo', json: true })],
];

describe('scoped logger mute in CLI commands', () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let logSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    quietDuringDispatch.length = 0;
    stdout.length = 0;
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => { configureLogger({ quiet: false }); vi.restoreAllMocks(); });

  it.each(COMMANDS)('%s keeps the global --quiet the user set', async (_name, run) => {
    configureLogger({ quiet: true });
    await run();
    expect(logger.getOptions().quiet).toBe(true);
  });

  it.each(COMMANDS)('%s mutes the logger during the dispatch and not after it', async (_name, run) => {
    configureLogger({ quiet: false });
    await run();
    expect(quietDuringDispatch).toEqual([true]);
    expect(logger.getOptions().quiet).toBe(false);
  });

  it.each(COMMANDS)('%s --json: an error logged during the dispatch reaches stderr, and stdout is one JSON document', async (_name, run) => {
    await run();
    expect(errorSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('\n')).toContain('handler failure');
    expect(logSpy).not.toHaveBeenCalled();
    expect(() => JSON.parse(stdout.join(''))).not.toThrow();
  });

  it('no command resets the global quiet option', () => {
    const dir = import.meta.dirname;
    const offenders = readdirSync(dir)
      .filter(f => f.endsWith('.ts') && !f.endsWith('.test.ts'))
      .filter(f => /configureLogger\(\{\s*quiet:/.test(readFileSync(join(dir, f), 'utf8')));
    expect(offenders).toEqual([]);
  });
});
