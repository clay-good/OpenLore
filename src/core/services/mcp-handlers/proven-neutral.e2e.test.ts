/**
 * The proven-neutral verdict end to end on a real analyzed repository (change:
 * add-behavior-neutral-change-verdict): `blast_radius`, `verify_change` and the before-stop hook
 * state how many changed symbols differ only in comments or layout, and which changed in code.
 * Nothing is stubbed: real git, a real index, the real handlers, the real hook.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { execFileGitSync } from '../../../utils/git-exec.js';
import { removeFixture } from '../file-briefing-fixture.js';
import { readSession, writeSession } from '../hook-session.js';
import { runHook } from '../../../cli/commands/hook.js';
import { computeBlastRadius, type BlastRadiusBriefing } from './blast-radius.js';
import { handleVerifyChange } from './verify-change.js';

const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@e', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@e' };
const git = (root: string, ...args: string[]) => String(execFileGitSync('git', args, { cwd: root, env: GIT_ENV }));
const write = (root: string, rel: string, text: string) => { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), text); };

const COUNT = 30;
/** Thirty functions. `indent` re-indents every body; `edited` changes one operator in `g7`. */
const lib = (indent = '  ', edited = false): string => Array.from({ length: COUNT }, (_, i) =>
  `export function g${i}(x: number): number {\n${indent}return x ${edited && i === 7 ? '-' : '+'} ${i};\n}\n`).join('\n');

const BASE: Record<string, string> = {
  'package.json': JSON.stringify({ name: 'neutral-fixture', private: true, type: 'module' }),
  'tsconfig.json': JSON.stringify({ compilerOptions: { module: 'nodenext', strict: true } }),
  'src/lib.ts': lib(),
  'src/app.ts': "import { g7, g8 } from './lib.js';\n\nexport function run(): number {\n  return g7(1) + g8(2);\n}\n",
  'src/lib.test.ts': "import { it, expect } from 'vitest';\nimport { g7 } from './lib.js';\n\nit('g7', () => {\n  expect(g7(1)).toBe(8);\n});\n",
};

type Item = { subject: string; check: string; severity: string; nextAction: string };
type Receipt = { error?: string; items: Item[]; summary: { actionItems: number; changedSymbols: number }; testsToRun: { count?: number } };

let root: string;
const neutralItems = (r: Receipt): Item[] => r.items.filter(i => i.check === 'proven_neutral');
const verify = async (): Promise<Receipt> => await handleVerifyChange({ directory: root }) as unknown as Receipt;
const blast = async (): Promise<BlastRadiusBriefing> => {
  const b = await computeBlastRadius({ directory: root });
  if ('error' in b) throw new Error(b.error);
  return b;
};
/** Everything a before-stop run printed, to the agent or to the user. */
const stop = async (): Promise<string> => {
  const out = (await runHook('before-stop', JSON.stringify({ session_id: 'neutral', cwd: root, stop_hook_active: false }))).stdout;
  if (!out) return '';
  const o = JSON.parse(out) as { reason?: string; systemMessage?: string };
  return [o.reason ?? '', o.systemMessage ?? ''].join('\n');
};

beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'olneutral-')));
  const before = new Date(Date.now() - 60_000);
  for (const [rel, text] of Object.entries(BASE)) { write(root, rel, text); utimesSync(join(root, rel), before, before); }
  git(root, 'init', '-q', '-b', 'main');
  const { openloreInit } = await import('../../../api/init.js');
  const { openloreAnalyze } = await import('../../../api/analyze.js');
  const { withLoggerOptions } = await import('../../../utils/logger.js');
  await withLoggerOptions({ quiet: true }, () => openloreInit({ rootPath: root }));
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'base');
  await withLoggerOptions({ quiet: true }, () => openloreAnalyze({ rootPath: root }));
  // The session already had a hook, so a stop reports what it computes.
  await writeSession(root, 'neutral', readSession(root, 'neutral'));
}, 240_000);

afterAll(() => { if (root) removeFixture(root); });

describe('a mixed diff: 30 functions re-indented, one operator changed', () => {
  let b: BlastRadiusBriefing;
  let r: Receipt;
  beforeAll(async () => {
    write(root, 'src/lib.ts', lib('        ', true));
    b = await blast();
    r = await verify();
  }, 180_000);

  it('blast_radius seeds only the real edit and reports 29 proven-neutral symbols', () => {
    expect(b.changed.symbols).toBe(1);
    expect(b.changed.symbolNames).toEqual(['g7']);
    expect(b.changeGranularity?.provenNeutral.symbols).toBe(COUNT - 1);
    // A file with a real edit is not a neutral file.
    expect(b.changeGranularity?.provenNeutral.files).toBe(0);
    expect(b.changeGranularity?.changedSymbolsFound).toBe(1);
    const sample = b.changeGranularity!.provenNeutral.sample;
    expect(sample).toHaveLength(20);
    expect(b.changeGranularity?.provenNeutral.sampleOmitted).toBe(COUNT - 1 - 20);
    expect(sample.some(s => s.symbol === 'src/lib.ts::g7')).toBe(false);
    for (const s of sample) {
      expect(s.file).toBe('src/lib.ts');
      expect(s.baseTextHash).not.toBe(s.headTextHash);
    }
    const caveat = b.caveats.find(c => c.includes('proven behavior-neutral'));
    expect(caveat).toContain('29 touched symbol(s) are proven behavior-neutral (comments or layout only) and were not seeded');
    expect(caveat).toContain('1 other symbol(s) changed in code, were added, or were removed.');
    expect(b.headline).toContain('1 symbol changed');
    expect(b.headline).toContain('29 more proven behavior-neutral');
  });

  it('the tests selected are the ones the real edit reaches', () => {
    expect(b.tests.unavailable).toBeUndefined();
    expect(b.tests.files).toContain('src/lib.test.ts');
  });

  it('verify_change carries exactly one info item, and it is not an action item', () => {
    expect(r.error).toBeUndefined();
    const items = neutralItems(r);
    expect(items).toHaveLength(1);
    expect(items[0].severity).toBe('info');
    expect(items[0].subject).toBe('29 touched symbol(s) are proven behavior-neutral (comments or layout only)');
    expect(items[0].nextAction).toContain('1 other symbol(s) changed in code, were added, or were removed.');
    expect(items[0].nextAction).not.toContain('No test is selected');
    expect(r.summary.changedSymbols).toBe(1);
    expect(r.summary.actionItems).toBe(r.items.length - 1);
  });

  it('before stop prints the item once: a second stop with the same counts adds nothing', async () => {
    const first = await stop();
    const line = first.split('\n').find(l => l.includes('proven behavior-neutral'));
    expect(line).toContain('29 touched symbol(s) are proven behavior-neutral (comments or layout only) [proven_neutral]');
    // A statement of fact: no action is attached to it.
    expect(line).not.toContain('action:');
    expect(await stop()).not.toContain('proven behavior-neutral');
  }, 120_000);
});

describe('a diff of comment and layout edits only', () => {
  let b: BlastRadiusBriefing;
  let r: Receipt;
  beforeAll(async () => {
    write(root, 'src/lib.ts', lib('        ').replace('export function g0', '// the first one\nexport function g0'));
    b = await blast();
    r = await verify();
  }, 180_000);

  it('blast_radius seeds nothing and counts every function as proven neutral', () => {
    expect(b.changed.symbols).toBe(0);
    expect(b.changeGranularity?.provenNeutral).toMatchObject({ symbols: COUNT, files: 1 });
    expect(b.tests.count).toBe(0);
    expect(b.headline).toContain('30 more proven behavior-neutral');
  });

  it('verify_change says the diff is proven behavior-neutral, with the counts, and that no test is selected', () => {
    const items = neutralItems(r);
    expect(items).toHaveLength(1);
    expect(items[0].subject).toBe('the diff is proven behavior-neutral: 30 symbol(s) in 1 file(s) differ only in comments or layout');
    expect(items[0].nextAction).toContain('all 1 changed file(s) differ from the base only in comments or layout');
    expect(items[0].nextAction).toContain('No test is selected for it.');
    expect(r.testsToRun.count).toBe(0);
  });

  it('before stop states the new verdict once', async () => {
    expect(await stop()).toContain('the diff is proven behavior-neutral: 30 symbol(s) in 1 file(s)');
    expect(await stop()).not.toContain('proven behavior-neutral');
  }, 120_000);

  it('a second changed file that is not proven neutral withdraws the whole-diff wording', async () => {
    // An untracked file is part of the change, and nothing about it is proven.
    write(root, 'notes.md', '# notes\n');
    try {
      const items = neutralItems(await verify());
      expect(items).toHaveLength(1);
      expect(items[0].subject).toBe('30 touched symbol(s) are proven behavior-neutral (comments or layout only)');
      expect(items[0].nextAction).not.toContain('The diff is proven behavior-neutral');
      expect(items[0].nextAction).not.toContain('No test is selected');
    } finally {
      rmSync(join(root, 'notes.md'));
    }
  }, 120_000);
});

describe('a diff with no neutral edit', () => {
  it('carries no item, no caveat, and a zero count', async () => {
    write(root, 'src/lib.ts', lib('  ', true));
    const b = await blast();
    expect(b.changed.symbolNames).toEqual(['g7']);
    expect(b.changeGranularity?.provenNeutral).toEqual({ symbols: 0, files: 0, sample: [] });
    expect(b.caveats.some(c => c.includes('proven behavior-neutral'))).toBe(false);
    expect(b.headline).not.toContain('proven behavior-neutral');
    expect(neutralItems(await verify())).toEqual([]);
  }, 180_000);

  it('a directive comment added beside a reformat is a change, not a neutral edit', async () => {
    write(root, 'src/lib.ts', lib('  ').replace('  return x + 3;', '  // @ts-ignore\n  return x + 3;'));
    const b = await blast();
    expect(b.changed.symbolNames).toEqual(['g3']);
    expect(b.changeGranularity?.provenNeutral.symbols).toBe(0);
    expect(neutralItems(await verify())).toEqual([]);
  }, 180_000);
});
