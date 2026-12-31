import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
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

describe('openlore embed — user-wide preference', () => {
  let dir: string;
  let configPath: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'ol-embed-global-'));
    configPath = join(dir, 'user/config.json');
    vi.stubEnv('OPENLORE_GLOBAL_CONFIG', configPath);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });
  afterEach(async () => {
    process.exitCode = 0;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });

  it('creates user settings without requiring a project or running analysis', async () => {
    await embedCommand.parseAsync(['--local', '--global'], { from: 'user' });
    expect(JSON.parse(await readFile(configPath, 'utf8')).embedding.provider).toBe('local');
    expect(process.exitCode).not.toBe(1);
  });

  it('disables the user default and preserves unrelated settings', async () => {
    await mkdir(join(dir, 'user'));
    await writeFile(configPath, JSON.stringify({ generation: { provider: 'claude' }, embedding: { provider: 'local' } }));
    await embedCommand.parseAsync(['--off', '--global'], { from: 'user' });
    expect(JSON.parse(await readFile(configPath, 'utf8'))).toEqual({ generation: { provider: 'claude' }, embedding: null });
  });

  it('refuses to overwrite malformed user settings', async () => {
    await mkdir(join(dir, 'user'));
    await writeFile(configPath, '{broken');
    await expect(embedCommand.parseAsync(['--local', '--global'], { from: 'user' })).rejects.toThrow('Invalid JSON');
    expect(await readFile(configPath, 'utf8')).toBe('{broken');
  });
});
