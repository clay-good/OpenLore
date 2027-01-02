/**
 * The client support table and the README claim are generated, not written (change:
 * serve-every-client-from-one-core, task 5.1; spec architecture `ClientSupportIsProvenPerMoment`).
 *
 * A moment with no saved live run cannot be listed as supported: the committed table and the README
 * claim must equal what `client-support.ts` generates from the saved runs and the replay tests in
 * this repository, and a saved run counts only when it passes every check.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  LIVE_RUNS_DIR, REPLAY_TESTS, SUPPORT_BLOCK_END, SUPPORT_BLOCK_START, SUPPORT_MOMENTS,
  generateClientSupport, presentReplayTests, readLiveRuns, renderReadmeClaim, renderSupportTable, supportCells, withSupportTable,
} from './core/services/client-support.js';
import { HARNESS_NAME, HOOK_HARNESSES } from './core/services/hook-health.js';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel: string) => readFileSync(join(REPO, rel), 'utf8');

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const RECEIVED = '[openlore before-edit]\n- src/gen.ts is generated from order.proto (action: fix)';
/** A runs folder holding one saved run for Codex before-edit, changed by `over`. */
function runsDir(over: Record<string, unknown> = {}, transcript: string | null = `{"role":"developer","text":${JSON.stringify(RECEIVED)}}\n`): string {
  const dir = mkdtempSync(join(tmpdir(), 'olclientruns-'));
  dirs.push(dir);
  mkdirSync(join(dir, 'codex'));
  writeFileSync(join(dir, 'codex', 'before-edit.json'), JSON.stringify({ client: 'codex', moment: 'before-edit', clientVersion: '0.63.0', recordedAt: '2026-12-20', received: RECEIVED, transcript: 'before-edit.transcript.jsonl', ...over }));
  if (transcript !== null) writeFileSync(join(dir, 'codex', 'before-edit.transcript.jsonl'), transcript);
  return dir;
}

describe('the committed table and claim are the generated ones', () => {
  const generated = generateClientSupport(REPO);

  it('no saved run in the repository is malformed', () => {
    expect(generated.problems).toEqual([]);
  });

  it('docs/install.md holds exactly the generated table (run `npm run docs:client-support`)', () => {
    const doc = read('docs/install.md');
    expect(doc).toContain(SUPPORT_BLOCK_START);
    expect(withSupportTable(doc, generated.table)).toBe(doc);
  });

  it('an up-to-date document is unchanged with LF and with CRLF line endings', () => {
    const lf = read('docs/install.md').replace(/\r\n/g, '\n');
    const crlf = lf.replace(/\n/g, '\r\n');
    expect(withSupportTable(lf, generated.table)).toBe(lf);
    expect(withSupportTable(crlf, generated.table)).toBe(crlf);
  });

  it('README.md carries the generated claim, word for word', () => {
    expect(read('README.md').replace(/\s+/g, ' ')).toContain(generated.claim);
  });

  it('README.md says of no client that it gets or supports a moment, unless a saved live run proves it', () => {
    const readme = read('README.md').replace(/\s+/g, ' ');
    const cells = supportCells(readLiveRuns(join(REPO, LIVE_RUNS_DIR)).runs, presentReplayTests(REPO));
    for (const client of HOOK_HARNESSES) {
      if (cells.some(c => c.client === client && c.status === 'live')) continue;
      expect(readme, `README.md claims support for ${HARNESS_NAME[client]} with no saved live run`).not.toMatch(new RegExp(`${HARNESS_NAME[client]} (gets|supports|receives|is supported)`, 'i'));
    }
    expect(readme).toContain('[client support](docs/install.md#client-support)');
  });

  it('with no saved live run in the repository, no cell is live and Codex is replayed, not supported', () => {
    const cells = supportCells(readLiveRuns(join(REPO, LIVE_RUNS_DIR)).runs, presentReplayTests(REPO));
    if (readLiveRuns(join(REPO, LIVE_RUNS_DIR)).runs.length === 0) {
      expect(cells.filter(c => c.status === 'live')).toEqual([]);
      expect(generated.claim).toMatch(/^No moment has a saved live run yet, so none is listed as supported\./);
    }
    const codex = (moment: string) => cells.find(c => c.client === 'codex' && c.moment === moment)!.status;
    // The Codex before-stop hook passes its replay and no real Codex session is saved.
    expect(['replayed', 'live']).toContain(codex('before-stop'));
    expect(codex('after-read')).toBe('not supported');
  });

  it('every replay test named in the manifest exists', () => {
    expect(presentReplayTests(REPO)).toEqual([...REPLAY_TESTS]);
  });
});

describe('a moment is live only through a saved run that passes every check', () => {
  it('a well-formed saved run makes exactly its own cell live, with the client version', () => {
    const { runs, problems } = readLiveRuns(runsDir());
    expect(problems).toEqual([]);
    expect(runs).toEqual([{ client: 'codex', moment: 'before-edit', clientVersion: '0.63.0', recordedAt: '2026-12-20' }]);
    const cells = supportCells(runs, REPLAY_TESTS);
    expect(cells.filter(c => c.status === 'live').map(c => `${c.client}/${c.moment}`)).toEqual(['codex/before-edit']);
    expect(renderSupportTable(cells)).toContain('| Before an edit (`before-edit`) | replayed | live (0.63.0, 2026-12-20) | not supported |');
    expect(renderReadmeClaim(cells)).toBe('Supported, with a saved live run: Codex (1 moment). Replay-tested with documented payloads: Claude Code (7 moments), Codex (3), Pi (2), Gemini CLI (4).');
  });

  it('without a saved run the same moment is replayed; without its replay test, not supported', () => {
    const empty = mkdtempSync(join(tmpdir(), 'olclientruns-'));
    dirs.push(empty);
    expect(readLiveRuns(empty)).toEqual({ runs: [], problems: [] });
    expect(readLiveRuns(join(empty, 'absent'))).toEqual({ runs: [], problems: [] });
    const cell = (tests: typeof REPLAY_TESTS) => supportCells([], tests).find(c => c.client === 'codex' && c.moment === 'before-edit')!.status;
    expect(cell(REPLAY_TESTS)).toBe('replayed');
    expect(cell(REPLAY_TESTS.filter(t => !(t.client === 'codex' && t.moment === 'before-edit')))).toBe('not supported');
  });

  it.each([
    ['no client version', { clientVersion: undefined }],
    ['a version that is not a number', { clientVersion: 'latest' }],
    ['no date', { recordedAt: '' }],
    ['a date that is not one', { recordedAt: '2026-13-45' }],
    ['no received text', { received: '' }],
    ['a received text too short to show anything', { received: 'ok' }],
    ['another client than its folder', { client: 'claude-code' }],
    ['another moment than its file', { moment: 'before-stop' }],
    ['a transcript outside its folder', { transcript: '../../README.md' }],
    ['a run file as its own transcript', { transcript: 'before-edit.json' }],
  ])('a saved run with %s is not counted, and is named', (_why, over) => {
    const { runs, problems } = readLiveRuns(runsDir(over));
    expect(runs).toEqual([]);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^codex\/before-edit\.json: /);
  });

  it('a transcript that is missing, or does not hold the received text, proves nothing', () => {
    expect(readLiveRuns(runsDir({}, null)).runs).toEqual([]);
    expect(readLiveRuns(runsDir({}, 'the hook ran, exit 0\n')).runs).toEqual([]);
    // The text as plain text, not JSON-escaped, also counts.
    expect(readLiveRuns(runsDir({}, `model context:\n${RECEIVED}\n`)).runs).toHaveLength(1);
  });

  it('a run file that is not JSON, not an object, misnamed, or oversized is not counted', () => {
    const dir = runsDir();
    writeFileSync(join(dir, 'codex', 'after-tools.json'), '{ not json');
    writeFileSync(join(dir, 'codex', 'before-stop.json'), '[]');
    writeFileSync(join(dir, 'codex', 'made-up.json'), '{}');
    writeFileSync(join(dir, 'codex', 'after-compact.json'), JSON.stringify({ pad: 'x'.repeat(70_000) }));
    const { runs, problems } = readLiveRuns(dir);
    expect(runs.map(r => r.moment)).toEqual(['before-edit']);
    expect(problems.map(p => p.split(':')[0]).sort()).toEqual(['codex/after-compact.json', 'codex/after-tools.json', 'codex/before-stop.json', 'codex/made-up.json']);
  });

  it.skipIf(process.platform === 'win32')('a run file or transcript that is a link is not followed', () => {
    const dir = runsDir({}, null);
    const outside = mkdtempSync(join(tmpdir(), 'olclientruns-out-'));
    dirs.push(outside);
    writeFileSync(join(outside, 't'), RECEIVED);
    symlinkSync(join(outside, 't'), join(dir, 'codex', 'before-edit.transcript.jsonl'));
    expect(readLiveRuns(dir).runs).toEqual([]);
  });
});

describe('the replay manifest', () => {
  it('a replay test that is removed or skipped no longer counts', () => {
    const root = mkdtempSync(join(tmpdir(), 'olreplay-'));
    dirs.push(root);
    const tests = [
      { client: 'codex' as const, moment: 'before-edit' as const, file: 'a.test.ts', title: 'kept' },
      { client: 'codex' as const, moment: 'after-tools' as const, file: 'a.test.ts', title: 'skipped' },
      { client: 'codex' as const, moment: 'before-stop' as const, file: 'a.test.ts', title: "it's quoted" },
      { client: 'codex' as const, moment: 'after-compact' as const, file: 'gone.test.ts', title: 'kept' },
    ];
    writeFileSync(join(root, 'a.test.ts'), "it('kept', () => {});\nit.skip('skipped', () => {});\nit('it\\'s quoted', () => {});\n");
    expect(presentReplayTests(root, tests).map(t => t.moment)).toEqual(['before-edit', 'before-stop']);
  });

  it('names each client and moment at most once, and only moments of the table', () => {
    const keys = REPLAY_TESTS.map(t => `${t.client}/${t.moment}`);
    expect(new Set(keys).size).toBe(keys.length);
    for (const t of REPLAY_TESTS) expect(SUPPORT_MOMENTS.map(m => m.moment)).toContain(t.moment);
  });
});

describe('withSupportTable', () => {
  it('replaces only the text between the markers, and refuses a document without them', () => {
    const doc = `before\n${SUPPORT_BLOCK_START}\nold\n${SUPPORT_BLOCK_END}\nafter\n`;
    expect(withSupportTable(doc, 'new')).toBe(`before\n${SUPPORT_BLOCK_START}\nnew\n${SUPPORT_BLOCK_END}\nafter\n`);
    expect(withSupportTable('no markers', 'new')).toBeUndefined();
  });
});
