/**
 * Replay: which edits the stop hands back (change: make-stop-quiet-and-fast, task 3.3).
 *
 * One analyzed fixture, then every case in the table in turn: write its edit, run the REAL
 * `before-stop` (no mocked receipt), read what it said, put the files back. The three claims the
 * change makes are asserted over the whole table at the end, not case by case:
 *
 *  - every break is still handed back to the agent,
 *  - no harmless edit is handed back,
 *  - no run whose callers are all updated gets `fix`.
 *
 * Disclosed limit: the proposal's 24-edit fixture comes from `gate-releases-on-agent-outcomes`
 * task 1.2, which is not built, so it does not exist to replay. The cases below stand in for it and
 * cover the breaks this change's hand-back rule governs. The count here is 6 breaks and 8 harmless
 * edits, not the proposal's 13 and 11.
 */
import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runHook } from './hook.js';
import { readSession, writeSession } from '../../core/services/hook-session.js';
import { withLoggerOptions } from '../../utils/logger.js';

const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@e', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@e' };

/** The fixture at base: a small library, its caller, and a second caller. */
const BASE: Record<string, string> = {
  'package.json': JSON.stringify({ name: 'replay', private: true, type: 'module' }),
  'README.md': '# replay\n',
  'src/math.ts': 'export function add(a: number, b: number): number {\n  return a + b;\n}\n\nexport function half(n: number): number {\n  return n / 2;\n}\n',
  'src/app.ts': "import { add } from './math.js';\n\nexport function total(): number {\n  return add(1, 2);\n}\n",
  'src/report.ts': "import { half } from './math.js';\n\nexport function shown(): number {\n  return half(8);\n}\n",
};

let root = '';
function write(rel: string, content: string): void {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), content);
}
const git = (...args: string[]) => execFileSync('git', args, { cwd: root, env: GIT_ENV });

beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'olstopreplay-')));
  for (const [rel, c] of Object.entries(BASE)) write(rel, c);
  const { openloreInit } = await import('../../api/init.js');
  const { openloreAnalyze } = await import('../../api/analyze.js');
  await withLoggerOptions({ quiet: true }, () => openloreInit({ rootPath: root }));
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-qm', 'base');
  await withLoggerOptions({ quiet: true }, () => openloreAnalyze({ rootPath: root }));
}, 300_000);

afterAll(() => {
  // A temp tree a child process may still hold open: on Windows the unlink raises EPERM, and a
  // failed cleanup must not fail a suite whose assertions all passed.
  if (root) try { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* left for the OS to reap */ }
});

/** What one stop said: the hand-back reason to the agent, and the user's line. */
interface Said { handedBack: string | undefined; user: string | undefined }

/**
 * Apply `edit`, run the stop on a fresh session, then put every file back.
 *
 * The session is seeded with an EMPTY dirty record, so the edit is the session's own change and the
 * stop does its full work (an unseeded first-hook stop would snapshot the edit as pre-existing).
 */
async function replay(name: string, edit: Record<string, string>): Promise<Said> {
  for (const [rel, c] of Object.entries(edit)) write(rel, c);
  const session = `replay-${name}`;
  const rec = readSession(root, session);
  rec.dirtyAtStart = {};
  rec.startedAt = new Date().toISOString();
  await writeSession(root, session, rec);
  try {
    const out = (await runHook('before-stop', JSON.stringify({ session_id: session, cwd: root }))).stdout;
    if (!out) return { handedBack: undefined, user: undefined };
    const o = JSON.parse(out) as { decision?: string; reason?: string; systemMessage?: string };
    return { handedBack: o.decision === 'block' ? o.reason : undefined, user: o.systemMessage };
  } finally {
    for (const rel of Object.keys(edit)) {
      if (BASE[rel] === undefined) rmSync(join(root, rel), { force: true });
      else write(rel, BASE[rel]);
    }
  }
}

/** A break: the stop MUST hand it back. */
const BREAKS: Array<[string, Record<string, string>]> = [
  ['removed-export', { 'src/math.ts': 'export function half(n: number): number {\n  return n / 2;\n}\n' }],
  ['renamed-export', { 'src/math.ts': 'export function plus(a: number, b: number): number {\n  return a + b;\n}\n\nexport function half(n: number): number {\n  return n / 2;\n}\n' }],
  ['unexported', { 'src/math.ts': 'function add(a: number, b: number): number {\n  return a + b;\n}\n\nexport function half(n: number): number {\n  return n / 2;\n}\nexport const used = add(1, 2);\n' }],
  ['required-param-added, caller stale', { 'src/math.ts': 'export function add(a: number, b: number, c: number): number {\n  return a + b + c;\n}\n\nexport function half(n: number): number {\n  return n / 2;\n}\n' }],
  ['param-removed, caller passes too many', { 'src/math.ts': 'export function add(a: number): number {\n  return a;\n}\n\nexport function half(n: number): number {\n  return n / 2;\n}\n' }],
  ['phantom import', { 'src/app.ts': "import { add } from './math.js';\nimport { missing } from './nowhere.js';\n\nexport function total(): number {\n  return add(1, 2) + missing();\n}\n" }],
];

/** Harmless: the stop must NOT hand it back. */
const HARMLESS: Array<[string, Record<string, string>]> = [
  ['comment added', { 'src/math.ts': '// adds two numbers\nexport function add(a: number, b: number): number {\n  return a + b;\n}\n\nexport function half(n: number): number {\n  return n / 2;\n}\n' }],
  ['whitespace', { 'src/math.ts': 'export function add(a: number, b: number): number {\n  return a + b;\n}\n\n\nexport function half(n: number): number {\n  return n / 2;\n}\n' }],
  ['string literal', { 'src/report.ts': "import { half } from './math.js';\n\nexport function shown(): number {\n  return half(8);\n}\n\nexport const label = 'shown twice';\n" }],
  ['new exported function', { 'src/math.ts': 'export function add(a: number, b: number): number {\n  return a + b;\n}\n\nexport function half(n: number): number {\n  return n / 2;\n}\n\nexport function triple(n: number): number {\n  return n * 3;\n}\n' }],
  ['body rewritten, same shape', { 'src/math.ts': 'export function add(a: number, b: number): number {\n  const s = a + b;\n  return s;\n}\n\nexport function half(n: number): number {\n  return n / 2;\n}\n' }],
  ['local helper renamed', { 'src/app.ts': "import { add } from './math.js';\n\nfunction base(): number {\n  return add(1, 2);\n}\n\nexport function total(): number {\n  return base();\n}\n" }],
  ['README edited', { 'README.md': '# replay\n\nA fixture.\n' }],
  // The case the change exists for: a required parameter added AND every caller updated.
  ['required-param-added, every caller updated', {
    'src/math.ts': 'export function add(a: number, b: number, c: number): number {\n  return a + b + c;\n}\n\nexport function half(n: number): number {\n  return n / 2;\n}\n',
    'src/app.ts': "import { add } from './math.js';\n\nexport function total(): number {\n  return add(1, 2, 3);\n}\n",
  }],
];

describe('a file dirty before the session is still withheld (round 1 review)', () => {
  it('reports nothing about it when the session did not touch it', async () => {
    // Dirty before the session takes its record, and not touched after: somebody else's change.
    write('src/report.ts', "import { half } from './math.js';\n\nexport function shown(): number {\n  return half();\n}\n");
    const session = 'replay-preexisting';
    const rec = readSession(root, session);
    rec.dirtyAtStart = (await (await import('../../core/services/session-changes.js')).dirtySnapshot(root))!;
    rec.startedAt = new Date().toISOString();
    await writeSession(root, session, rec);
    try {
      const out = (await runHook('before-stop', JSON.stringify({ session_id: session, cwd: root, stop_hook_active: false }))).stdout;
      expect(out === '' || !out.includes('src/report.ts')).toBe(true);
    } finally {
      write('src/report.ts', BASE['src/report.ts']);
    }
  }, 300_000);
});

describe('the stop replay (task 3.3)', () => {
  const said = new Map<string, Said>();

  it('runs every case', async () => {
    for (const [name, edit] of [...BREAKS, ...HARMLESS]) said.set(name, await replay(name, edit));
    expect(said.size).toBe(BREAKS.length + HARMLESS.length);
    // `REPLAY_PRINT=1` prints what each case said, so the proof below can be read, not just trusted.
    if (process.env.REPLAY_PRINT) for (const [n, v] of said) process.stderr.write(`REPLAY ${n} :: handedBack=${JSON.stringify(v.handedBack)?.slice(0, 220)} user=${JSON.stringify(v.user)?.slice(0, 160)}\n`);
  }, 900_000);

  it('every break is handed back to the agent', () => {
    const missed = BREAKS.map(([n]) => n).filter(n => !said.get(n)?.handedBack);
    expect(missed, `breaks the stop did not hand back: ${missed.join(', ')}`).toEqual([]);
  });

  it('no harmless edit is handed back', () => {
    const noisy = HARMLESS.map(([n]) => n).filter(n => said.get(n)?.handedBack);
    expect(noisy, noisy.map(n => `${n}: ${said.get(n)!.handedBack}`).join(' | ')).toEqual([]);
  });

  it('no run whose callers are all updated gets a fix', () => {
    const updated = said.get('required-param-added, every caller updated')!;
    expect(updated.handedBack).toBeUndefined();
    expect(updated.user ?? '').not.toContain('action: fix');
  });
});
