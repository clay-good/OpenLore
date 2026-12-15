/**
 * A config file that exists but cannot be read is not a missing config: the handlers
 * must not answer "run openlore init", which would replace the file.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { handleCheckSpecDrift } from './analysis.js';
import { handleSyncDecisions } from './decisions.js';

const HANDLERS: Array<[string, (dir: string) => Promise<unknown>]> = [
  ['check_spec_drift', dir => handleCheckSpecDrift(dir)],
  ['sync_decisions', dir => handleSyncDecisions(dir, true)],
];

describe('MCP handlers — unreadable configuration', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), 'ol-handler-config-')));
    execFileSync('git', ['init', '-q'], { cwd: dir });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });

  it.each(HANDLERS)('%s says to run init when there is no config file', async (_name, run) => {
    const result = await run(dir) as { error: string };
    expect(result.error).toBe('No openlore configuration found. Run "openlore init" first.');
  });

  it.each(HANDLERS)('%s does not say to run init when the config file is malformed', async (_name, run) => {
    await mkdir(join(dir, '.openlore'));
    await writeFile(join(dir, '.openlore', 'config.json'), '{ not json', 'utf-8');
    const result = await run(dir) as { error: string };
    expect(result.error).toContain('exists but could not be read');
    expect(result.error).toContain(join(dir, '.openlore', 'config.json'));
    expect(result.error).not.toContain('openlore init');
  });
});
