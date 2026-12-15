import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decisionsCommand } from './decisions.js';

describe('openlore decisions --sync — unreadable configuration', () => {
  const prevCwd = process.cwd();
  let dir: string;

  beforeEach(async () => {
    process.exitCode = 0;
    dir = await mkdtemp(join(tmpdir(), 'ol-decisions-sync-config-'));
    process.chdir(dir);
  });
  afterEach(async () => {
    process.chdir(prevCwd);
    process.exitCode = 0;
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });

  const run = async (): Promise<string> => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await decisionsCommand.parseAsync(['--sync'], { from: 'user' });
    return error.mock.calls.map(c => String(c[0])).join('\n');
  };

  it('says to run init when there is no config file', async () => {
    const printed = await run();
    expect(process.exitCode).toBe(1);
    expect(printed).toContain('No openlore configuration found. Run "openlore init" first.');
  });

  it('does not say to run init when the config file exists but is malformed', async () => {
    await mkdir(join(dir, '.openlore'));
    await writeFile(join(dir, '.openlore', 'config.json'), '{ not json', 'utf-8');
    const printed = await run();
    expect(process.exitCode).toBe(1);
    expect(printed).toContain('exists but could not be read');
    expect(printed).not.toContain('No openlore configuration found');
    expect(printed).not.toContain('openlore init');
  });
});
