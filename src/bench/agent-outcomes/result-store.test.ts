import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { assertStorable, writeOutcomeResult, type StorableResult } from './result-store.js';
import { FIXTURE_ID, tasksDigest, HELD_OUT_CANARY } from './tasks.js';

const run = promisify(execFile);

let root: string;
beforeEach(() => { root = mkdtempSync(join(realpathSync(tmpdir()), 'agent-outcomes-results-')); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

const fixtureResult = (over: Record<string, unknown> = {}): StorableResult =>
  ({ repository: { kind: 'fixture', id: FIXTURE_ID, digest: tasksDigest() }, dryRun: false, ...over }) as StorableResult;
const results = (): string[] => (existsSync(join(root, 'bench', 'results')) ? readdirSync(join(root, 'bench', 'results')) : []);

describe('writeOutcomeResult', () => {
  it('writes a result for the committed fixture', () => {
    const path = writeOutcomeResult(root, 'agent-outcomes-2026-12-14.json', fixtureResult({ note: 'kept' }));
    expect(path).toBe(join(root, 'bench', 'results', 'agent-outcomes-2026-12-14.json'));
    expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({ note: 'kept', repository: { kind: 'fixture', id: 'orders-service' } });
    expect(results()).toEqual(['agent-outcomes-2026-12-14.json']);
  });

  it('refuses a result for a repository that is not the committed fixture, and writes nothing', () => {
    const refused: Array<[string, StorableResult]> = [
      ['a private repository', { repository: { kind: 'private', id: 'some-service', digest: tasksDigest() }, dryRun: false }],
      ['a pinned public repository', { repository: { kind: 'pinned', id: 'a-library', digest: 'abc' }, dryRun: false }],
      ['a fixture with another name', { repository: { kind: 'fixture', id: 'some-service', digest: tasksDigest() }, dryRun: false }],
      ['the fixture name on other files', { repository: { kind: 'fixture', id: FIXTURE_ID, digest: '0'.repeat(64) }, dryRun: false }],
      ['no repository', { dryRun: false } as StorableResult],
    ];
    for (const [label, result] of refused) {
      expect(() => writeOutcomeResult(root, 'agent-outcomes-x.json', result), label).toThrow(/bench\/results/);
      expect(() => assertStorable(result), label).toThrow(/bench\/results/);
    }
    expect(results()).toEqual([]);
  });

  it('tells the caller where such a result goes', () => {
    expect(() => assertStorable({ repository: { kind: 'private', id: 'some-service', digest: 'x' }, dryRun: false }))
      .toThrow('bench/results takes results for the committed fixture "orders-service" only; refused a result for private repository "some-service". Write it to an ignored folder.');
  });

  it('refuses a dry-run result and one that holds a held-out check', () => {
    expect(() => writeOutcomeResult(root, 'agent-outcomes-x.json', fixtureResult({ dryRun: true }))).toThrow(/dry-run/);
    expect(() => writeOutcomeResult(root, 'agent-outcomes-x.json', fixtureResult({ runs: [{ answer: `I read // ${HELD_OUT_CANARY}` }] }))).toThrow(/held-out/);
    expect(results()).toEqual([]);
  });

  it('refuses a name that leaves the folder or is not a result name', () => {
    for (const name of ['../agent-outcomes-x.json', 'sub/agent-outcomes-x.json', '/tmp/agent-outcomes-x.json', 'agent-outcomes-x.txt', 'other.json', 'agent-outcomes-.json', 'agent-outcomes-A.json', 'agent-outcomes-x.json\n', `agent-outcomes-${'x'.repeat(100)}.json`]) {
      expect(() => writeOutcomeResult(root, name, fixtureResult()), name).toThrow(/Result name/);
    }
    expect(existsSync(join(root, 'agent-outcomes-x.json'))).toBe(false);
    expect(results()).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('refuses a bench/results that is a link, or sits behind one', () => {
    const outside = join(root, 'outside');
    mkdirSync(outside);
    mkdirSync(join(root, 'bench'));
    symlinkSync(outside, join(root, 'bench', 'results'));
    expect(() => writeOutcomeResult(root, 'agent-outcomes-x.json', fixtureResult())).toThrow(/symbolic link/);
    rmSync(join(root, 'bench'), { recursive: true });
    symlinkSync(outside, join(root, 'bench'));
    expect(() => writeOutcomeResult(root, 'agent-outcomes-x.json', fixtureResult())).toThrow(/real directory inside the repository/);
    expect(readdirSync(outside).filter(f => f.endsWith('.json'))).toEqual([]);
  });

  it('never replaces a result, and leaves no temporary file', () => {
    const path = writeOutcomeResult(root, 'agent-outcomes-x.json', fixtureResult({ n: 1 }));
    expect(() => writeOutcomeResult(root, 'agent-outcomes-x.json', fixtureResult({ n: 2 }))).toThrow(/never overwritten/);
    expect(JSON.parse(readFileSync(path, 'utf8')).n).toBe(1);
    expect(results()).toEqual(['agent-outcomes-x.json']);
  });

  it.skipIf(process.platform === 'win32')('does not write through a link left at the result name', () => {
    mkdirSync(join(root, 'bench', 'results'), { recursive: true });
    const target = join(root, 'target.json');
    writeFileSync(target, 'untouched');
    symlinkSync(target, join(root, 'bench', 'results', 'agent-outcomes-x.json'));
    expect(() => writeOutcomeResult(root, 'agent-outcomes-x.json', fixtureResult())).toThrow(/never overwritten/);
    expect(readFileSync(target, 'utf8')).toBe('untouched');
  });

  it.skipIf(process.platform === 'win32')('lets exactly one of many concurrent writers of one name succeed, with a whole file', async () => {
    // Separate processes that all start writing at one instant, so they race in the operating system.
    const script = join(root, 'writer.mts');
    writeFileSync(script, `
      const [module, root, at, n] = process.argv.slice(2);
      const { writeOutcomeResult } = await import(module);
      const result = JSON.parse(process.env.RESULT);
      while (Date.now() < Number(at)) { /* wait for the shared start */ }
      try { writeOutcomeResult(root, 'agent-outcomes-race.json', { ...result, writer: n, pad: 'x'.repeat(200000) }); console.log('written'); }
      catch (error) { console.log(error.message); }
    `);
    const repository = join(import.meta.dirname, '../../..');
    const module = new URL('./result-store.ts', import.meta.url).href;
    const at = String(Date.now() + 4000);
    const outcomes = await Promise.all(Array.from({ length: 8 }, async (_, n) => {
      const { stdout } = await run(process.execPath, ['--import', 'tsx', script, module, root, at, String(n)], { cwd: repository, env: { ...process.env, RESULT: JSON.stringify(fixtureResult()) }, windowsHide: true });
      return stdout.trim();
    }));
    expect(outcomes.filter(o => o === 'written')).toHaveLength(1);
    expect(outcomes.filter(o => /never overwritten/.test(o))).toHaveLength(7);
    const stored = JSON.parse(readFileSync(join(root, 'bench', 'results', 'agent-outcomes-race.json'), 'utf8'));
    expect(stored.pad).toHaveLength(200000);
    expect(results()).toEqual(['agent-outcomes-race.json']);
  }, 60_000);
});
