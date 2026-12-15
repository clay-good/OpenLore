import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { embedCommand } from './embed.js';

// Covers the embed command's argument-validation branches, which run before any
// config read or index build (so no analyze pipeline is triggered).

describe('openlore embed — flag validation', () => {
  beforeEach(() => { process.exitCode = 0; });
  afterEach(() => { process.exitCode = 0; vi.restoreAllMocks(); });

  it('errors when neither --local nor --off is given', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await embedCommand.parseAsync([], { from: 'user' });
    expect(process.exitCode).toBe(1);
  });

  it('errors when both --local and --off are given', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await embedCommand.parseAsync(['--local', '--off'], { from: 'user' });
    expect(process.exitCode).toBe(1);
  });

  it('exposes --local, --off, and --model options', () => {
    const names = embedCommand.options.map(o => o.long);
    expect(names).toContain('--local');
    expect(names).toContain('--off');
    expect(names).toContain('--model');
  });
});

describe('openlore embed — unreadable configuration', () => {
  const prevCwd = process.cwd();
  let dir: string;

  beforeEach(async () => {
    process.exitCode = 0;
    dir = await mkdtemp(join(tmpdir(), 'ol-embed-config-'));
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
    await embedCommand.parseAsync(['--off'], { from: 'user' });
    return error.mock.calls.map(c => String(c[0])).join('\n');
  };

  it('says to run init when there is no config file', async () => {
    const printed = await run();
    expect(process.exitCode).toBe(1);
    expect(printed).toContain('No openlore configuration found. Run "openlore init" first.');
  });

  it('does not say to run init when the config file exists but is malformed', async () => {
    await mkdir(join(dir, '.openlore'));
    await writeFile(join(dir, '.openlore', 'config.json'), '{broken');
    const printed = await run();
    expect(process.exitCode).toBe(1);
    expect(printed).toContain('exists but could not be read');
    expect(printed).not.toContain('openlore init');
  });
});
