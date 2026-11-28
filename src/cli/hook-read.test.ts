/**
 * The `after-read` fast entry as a process (change: add-first-touch-file-briefing, task 2.1): a
 * repeat touch is settled before the CLI loads; a first touch is handed to the CLI with its stdin.
 * Run from source through tsx; the latency of the built entry is measured in hook-latency.test.ts.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { buildBriefingFixture } from '../core/services/file-briefing-fixture.js';
import { markBriefed, markPushed, readSession, writeSession } from '../core/services/hook-session.js';
import { hookRunsPath } from '../core/services/hook-health.js';

const ENTRY = fileURLToPath(new URL('./hook-read.ts', import.meta.url));
// Resolved here: the child runs in the fixture, which has no node_modules.
const TSX = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
let root = '';
/** A preload that writes a marker file when the CLI entry (`cli/index.ts`) is resolved. */
let probe = '';
let marker = '';

beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'olhookreadproc-')));
  await buildBriefingFixture(root);
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'olhookreadprobe-')));
  marker = join(dir, 'cli-loaded');
  probe = join(dir, 'probe.mjs');
  writeFileSync(probe, [
    "import { registerHooks } from 'node:module';",
    "import { appendFileSync } from 'node:fs';",
    'registerHooks({ resolve(spec, ctx, next) { const r = next(spec, ctx);',
    `  if (/\\/cli\\/index\\.(ts|js)$/.test(r.url)) appendFileSync(${JSON.stringify(marker)}, r.url + '\\n');`,
    '  return r; } });',
  ].join('\n'));
}, 120_000);
afterAll(() => {
  for (const d of [root, probe && join(probe, '..')]) if (d) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});
const cliLoaded = () => existsSync(marker);


function run(input: string, args = ['hook', 'after-read']) {
  return spawnSync(process.execPath, ['--import', TSX, '--import', pathToFileURL(probe).href, ENTRY, ...args], { cwd: root, input, encoding: 'utf8', timeout: 60_000, env: { ...process.env, OPENLORE_NO_AUTO_ANALYZE: '1' } });
}
const read = (sid: string, file = 'src/config.ts') => JSON.stringify({ session_id: sid, cwd: root, tool_name: 'Read', tool_input: { file_path: join(root, file) }, tool_response: {} });
const runs = () => { try { return readFileSync(hookRunsPath(root), 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l) as { moment: string }); } catch { return []; } };

describe('hook-read fast entry', () => {
  it('a first touch is handed to the CLI, which prints the briefing from the same stdin', () => {
    const r = run(read('proc-1'));
    expect(r.status).toBe(0);
    expect(r.stderr).toBe('');
    const out = JSON.parse(r.stdout) as { hookSpecificOutput: { hookEventName: string; additionalContext: string } };
    expect(out.hookSpecificOutput.hookEventName).toBe('PostToolUse');
    expect(out.hookSpecificOutput.additionalContext).toContain('Callers in other files: parseConfig: 4 calling functions in 3 files');
    expect(readSession(root, 'proc-1').briefed).toEqual(['src/config.ts']);
    expect(cliLoaded()).toBe(true); // the probe sees the hand-off
    rmSync(marker, { force: true });
  }, 60_000);

  it('a repeat touch prints nothing, records the run, and marks the lines the read follows', async () => {
    const rec = readSession(root, 'proc-2');
    markBriefed(rec, 'src/config.ts');
    markPushed(rec, 'before-stop', 'test-runs', { files: ['src/config.ts'] });
    await writeSession(root, 'proc-2', rec);
    const before = runs().length;
    const r = run(read('proc-2'));
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
    expect(r.stderr).toBe('');
    expect(runs().length).toBe(before + 1);
    expect(runs().at(-1)?.moment).toBe('after-read');
    expect(Object.values(readSession(root, 'proc-2').pushed ?? {})[0]?.usedBy).toBe('read');
    expect(cliLoaded()).toBe(false); // settled before the CLI loaded
  }, 60_000);

  it('the moment turned off, or no file to brief, settles in the entry with nothing printed', () => {
    const cfg = join(root, '.openlore', 'config.json');
    const original = readFileSync(cfg, 'utf8');
    try {
      writeFileSync(cfg, JSON.stringify({ ...JSON.parse(original), hooks: { 'after-read': false } }));
      const r = run(read('proc-3'));
      expect([r.status, r.stdout, r.stderr]).toEqual([0, '', '']);
      expect(readSession(root, 'proc-3').briefed).toBeUndefined();
      expect(cliLoaded()).toBe(false);
    } finally {
      writeFileSync(cfg, original);
    }
    for (const input of ['not json', JSON.stringify({ cwd: root, tool_name: 'Read', tool_input: { file_path: join(root, 'src/a.ts') } })]) {
      const r = run(input);
      expect([r.status, r.stdout, r.stderr]).toEqual([0, '', '']);
      expect(cliLoaded()).toBe(false);
    }
  }, 60_000);

  it('with no index yet, a first read settles in the entry: nothing printed, the CLI not loaded', () => {
    const bare = realpathSync(mkdtempSync(join(tmpdir(), 'olhookreadbare-')));
    try {
      mkdirSync(join(bare, '.openlore'));
      writeFileSync(join(bare, '.openlore', 'config.json'), '{}');
      writeFileSync(join(bare, 'x.ts'), 'export const x = 1;\n');
      const r = spawnSync(process.execPath, ['--import', TSX, '--import', pathToFileURL(probe).href, ENTRY, 'hook', 'after-read'], {
        cwd: bare, encoding: 'utf8', timeout: 60_000, env: { ...process.env, OPENLORE_NO_AUTO_ANALYZE: '1' },
        input: JSON.stringify({ session_id: 'bare', cwd: bare, tool_name: 'Read', tool_input: { file_path: join(bare, 'x.ts') } }),
      });
      expect([r.status, r.stdout, r.stderr]).toEqual([0, '', '']);
      expect(cliLoaded()).toBe(false);
    } finally {
      rmSync(bare, { recursive: true, force: true });
    }
  }, 60_000);

  it('processes writing one session record at once each keep what they added (the write is serialized)', async () => {
    const mod = pathToFileURL(fileURLToPath(new URL('../core/services/hook-session.ts', import.meta.url))).href;
    const barrier = Date.now() + 4_000;
    // Each process prepares its change, waits for the same instant, then writes: the writes overlap.
    const script = `const m = await import(${JSON.stringify(mod)}); const [root, file] = process.argv.slice(-2);
      const r = m.readSession(root, 'proc-race'); m.markBriefed(r, file);
      while (Date.now() < ${barrier}) { /* spin to the barrier */ }
      await m.writeSession(root, 'proc-race', r);`;
    const files = Array.from({ length: 8 }, (_, i) => `src/race${i}.ts`);
    const runOne = (file: string) => new Promise<number>((resolve) => {
      const child = spawn(process.execPath, ['--import', TSX, '--input-type=module', '-e', script, root, file], { stdio: 'ignore', windowsHide: true });
      child.on('exit', code => resolve(code ?? -1));
    });
    expect(await Promise.all(files.map(runOne))).toEqual(files.map(() => 0));
    expect([...(readSession(root, 'proc-race').briefed ?? [])].sort()).toEqual([...files].sort());
  }, 60_000);
});
