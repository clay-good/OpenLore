import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';

const launcher = path.resolve(import.meta.dirname, '../../../plugin/runtime/openlore.mjs');
const pin = JSON.parse(fs.readFileSync(path.join(path.dirname(launcher), 'package.json'), 'utf8')).dependencies.openlore;
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

function fixture(user?: unknown, project?: unknown, args = ['mcp'], crlf = false) {
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'ol-plugin-embed-'));
  dirs.push(dir);
  const userPath = path.join(dir, 'user.json');
  if (user !== undefined) fs.writeFileSync(userPath, JSON.stringify(user));
  fs.mkdirSync(path.join(dir, '.openlore'));
  if (project !== undefined) fs.writeFileSync(path.join(dir, '.openlore/config.json'), JSON.stringify(project));
  const runs: string[] = [];
  const installs: string[] = [];
  const npmCalls: string[][] = [];
  const contents = fs.readFileSync(launcher, 'utf8');
  const source = (crlf ? contents.replace(/\r?\n/g, '\r\n') : contents)
    .replaceAll('\r\n', '\n')
    .replace(/^import[\s\S]*?from ['"]node:[^'"]+['"];$/gm, '')
    .replaceAll('import.meta.url', JSON.stringify(pathToFileURL(launcher).href))
    .replace(/try \{\n {2}await main\(\);[\s\S]*$/, '');
  const api = runInNewContext(`${source}
    runCli = async () => runs.push(cliPath);
    startInstall = () => { installs.push(runtimeDir); return true; };
    npmInstall = (cwd, packages) => {
      npmCalls.push(packages);
      mkdirSync(join(cwd, 'node_modules/openlore/dist/cli'), { recursive: true });
      writeFileSync(join(cwd, 'node_modules/openlore/dist/cli/index.js'), '');
      return { status: 0 };
    };
    ({ main, extraPackages, install });`, {
    ...fs, ...path, fileURLToPath, pathToFileURL, homedir: () => dir,
    process: { ...process, argv: ['node', launcher, ...args], cwd: () => dir,
      env: { OPENLORE_GLOBAL_CONFIG: userPath, CLAUDE_PLUGIN_DATA: path.join(dir, 'data') } },
    runs, installs, npmCalls, console, setTimeout,
  });
  const ready = (local = false) => {
    const runtime = path.join(dir, 'data/runtime', pin + (local ? '-local' : ''));
    fs.mkdirSync(runtime, { recursive: true });
    fs.writeFileSync(path.join(runtime, '.ready'), 'ready');
    return runtime;
  };
  return { api, dir, userPath, ready, runs, installs, npmCalls };
}

describe('plugin local embedding consent and runtime selection', () => {
  it('keeps project-only local settings on the lean runtime', async () => {
    const f = fixture(undefined, { embedding: { provider: 'local' } });
    const lean = f.ready();
    await f.api.main();
    expect(f.runs).toEqual([path.join(lean, 'node_modules/openlore/dist/cli/index.js')]);
    expect(f.installs).toEqual([]);
    expect(f.api.extraPackages()).not.toContainEqual(expect.stringMatching(/^@huggingface\/transformers@/));
  });

  it('installs the lockfile-pinned local runtime in the background while serving the ready lean runtime', async () => {
    const f = fixture({ embedding: { provider: 'local' } });
    const lean = f.ready();
    await f.api.main();
    expect(f.installs).toEqual([lean + '-local']);
    expect(f.runs).toEqual([path.join(lean, 'node_modules/openlore/dist/cli/index.js')]);
    const lock = JSON.parse(fs.readFileSync(path.join(path.dirname(launcher), 'package-lock.json'), 'utf8'));
    expect(f.api.extraPackages()).toContain(`@huggingface/transformers@${lock.packages['node_modules/@huggingface/transformers'].version}`);
    expect(f.api.extraPackages()).toContainEqual(expect.stringMatching(/^@img\/sharp-/));
  });

  it('loads a Windows CRLF checkout of the launcher', async () => {
    const f = fixture({ embedding: { provider: 'local' } }, undefined, ['mcp'], true);
    const local = f.ready(true);
    await f.api.main();
    expect(f.runs).toEqual([path.join(local, 'node_modules/openlore/dist/cli/index.js')]);
  });

  it('uses an already prepared local runtime', async () => {
    const f = fixture({ embedding: { provider: 'local' } });
    const local = f.ready(true);
    await f.api.main();
    expect(f.runs).toEqual([path.join(local, 'node_modules/openlore/dist/cli/index.js')]);
    expect(f.installs).toEqual([]);
  });

  for (const embedding of [null, { provider: 'remote', baseUrl: 'http://localhost:1234' }]) {
    it(`honors a project override ${JSON.stringify(embedding)}`, async () => {
      const f = fixture({ embedding: { provider: 'local' } }, { embedding });
      const lean = f.ready();
      f.ready(true);
      await f.api.main();
      expect(f.runs).toEqual([path.join(lean, 'node_modules/openlore/dist/cli/index.js')]);
      expect(f.installs).toEqual([]);
    });
  }

  it('publishes a separate local runtime without deleting a concurrent lean install', () => {
    const f = fixture({ embedding: { provider: 'local' } });
    const lean = f.ready();
    const concurrent = lean + '.tmp-123';
    fs.mkdirSync(concurrent);
    fs.mkdirSync(lean + '.lock');
    f.api.install();
    expect(fs.existsSync(path.join(lean + '-local', '.ready'))).toBe(true);
    expect(fs.existsSync(path.join(lean, '.ready'))).toBe(true);
    expect(fs.existsSync(concurrent)).toBe(true);
    expect(fs.existsSync(lean + '.lock')).toBe(true);
    expect(f.npmCalls[0]).toContainEqual(expect.stringMatching(/^@huggingface\/transformers@/));
  });

  it('fails closed on malformed user settings without affecting keyword tools', async () => {
    const invalid = fixture(['invalid']);
    const lean = invalid.ready();
    await invalid.api.main();
    expect(invalid.runs).toEqual([path.join(lean, 'node_modules/openlore/dist/cli/index.js')]);
    expect(invalid.installs).toEqual([]);
    const write = fixture(['invalid'], undefined, ['embed', '--local', '--global']);
    await expect(write.api.main()).rejects.toThrow('Invalid config');
    expect(JSON.parse(fs.readFileSync(write.userPath, 'utf8'))).toEqual(['invalid']);
  });

  it('lets plugin-only users enable and disable the user preference without touching project settings', async () => {
    const f = fixture({ generation: { provider: 'claude' } }, undefined, ['embed', '--local', '--global']);
    await f.api.main();
    expect(JSON.parse(fs.readFileSync(f.userPath, 'utf8'))).toEqual({ generation: { provider: 'claude' }, embedding: { provider: 'local' } });
    expect(fs.existsSync(path.join(f.dir, '.openlore/config.json'))).toBe(false);
    const off = fixture({ embedding: { provider: 'local' } }, undefined, ['embed', '--off', '--global']);
    await off.api.main();
    expect(JSON.parse(fs.readFileSync(off.userPath, 'utf8')).embedding).toBeNull();
    expect(off.installs).toEqual([]);
  });
});
