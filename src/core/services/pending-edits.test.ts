/**
 * The exact pending content of a Codex `apply_patch` (change: serve-every-client-from-one-core,
 * task 4.1; spec cli `CodexPatchesAreCheckedBeforeTheEdit`).
 *
 * The rule under test: the content is exact, or it is not assessed. Every "not assessed" case below
 * has a control beside it that IS assessed, so a parser that refuses everything cannot pass.
 */
import { describe, expect, it } from 'vitest';
import { MAX_PATCH_CHARS, MAX_PATCH_HUNKS, MAX_PENDING_PATCH_FILES, applyHunks, applyPatch, isNotAssessed, parseApplyPatch, type PatchOp, type PendingFile } from './pending-edits.js';

const patch = (...sections: string[]) => `*** Begin Patch\n${sections.join('')}*** End Patch`;
const ops = (text: string): PatchOp[] => {
  const r = parseApplyPatch(text);
  if (isNotAssessed(r)) throw new Error(`not assessed: ${r.notAssessed}`);
  return r.ops;
};
const reason = (text: string): string => {
  const r = parseApplyPatch(text);
  return isNotAssessed(r) ? r.notAssessed : 'ASSESSED';
};

/** Apply a patch to an in-memory tree; paths resolve to themselves. */
async function apply(text: string, tree: Record<string, string>, resolve: (p: string) => string | undefined = p => p): Promise<PendingFile[] | string> {
  const parsed = parseApplyPatch(text);
  if (isNotAssessed(parsed)) return parsed.notAssessed;
  const r = await applyPatch(parsed.ops, resolve, async f => (f in tree ? tree[f] : null));
  return isNotAssessed(r) ? r.notAssessed : r;
}

describe('parseApplyPatch: the strict form', () => {
  it('reads add, update, delete and move, for several files, in order', () => {
    const text = patch(
      '*** Add File: src/b.ts\n+one\n+\n+three\n',
      '*** Update File: src/a.ts\n@@\n ctx\n-old\n+new\n@@\n-x\n*** End of File\n',
      '*** Delete File: src/c.ts\n',
      '*** Update File: src/d.ts\n*** Move to: src/e.ts\n@@\n-y\n+z\n',
    );
    expect(ops(text)).toEqual([
      { kind: 'add', path: 'src/b.ts', lines: ['one', '', 'three'] },
      { kind: 'update', path: 'src/a.ts', hunks: [{ old: ['ctx', 'old'], next: ['ctx', 'new'], endOfFile: false }, { old: ['x'], next: [], endOfFile: true }] },
      { kind: 'delete', path: 'src/c.ts' },
      { kind: 'update', path: 'src/d.ts', moveTo: 'src/e.ts', hunks: [{ old: ['y'], next: ['z'], endOfFile: false }] },
    ]);
    // One trailing newline after the end marker is the same patch.
    expect(ops(`${text}\n`)).toEqual(ops(text));
  });

  it('keeps a line\'s own text exactly: leading spaces, a `+` or `-` inside it, and marker-like text', () => {
    expect(ops(patch('*** Update File: a\n@@\n   two spaces\n-- dash\n++ plus\n'))[0]).toEqual({
      kind: 'update', path: 'a', hunks: [{ old: ['  two spaces', '- dash'], next: ['  two spaces', '+ plus'], endOfFile: false }],
    });
    expect(ops(patch('*** Add File: a\n+*** End Patch\n+*** Update File: b\n'))).toEqual([{ kind: 'add', path: 'a', lines: ['*** End Patch', '*** Update File: b'] }]);
  });

  it('does not assess a form it does not read, and says which', () => {
    const ok = '*** Update File: a\n@@\n-x\n+y\n';
    expect(reason(patch(ok))).toBe('ASSESSED');
    expect(reason(`junk\n${patch(ok)}`)).toMatch(/Begin Patch/);
    expect(reason('*** Begin Patch\n*** Update File: a\n@@\n-x\n')).toMatch(/Begin Patch/);
    expect(reason(`${patch(ok)}\n\n`)).toMatch(/Begin Patch/);
    expect(reason(patch(ok).replace(/\n/g, '\r\n'))).toMatch(/carriage returns/);
    expect(reason(patch('*** Update File: a\n@@ def f():\n-x\n+y\n'))).toMatch(/anchor line/);
    expect(reason(patch('*** Update File: a\n-x\n+y\n'))).toMatch(/does not start with `@@`/);
    expect(reason(patch('*** Update File: a\n@@\n-x\n\n+y\n'))).toMatch(/does not start with `@@`/); // an empty line inside a hunk
    expect(reason(patch('*** Update File: a\n@@\n'))).toMatch(/no line/);
    expect(reason(patch('*** Update File: a\n'))).toMatch(/no hunk/);
    expect(reason(patch('*** Update File: a\n*** Move to: b\n'))).toMatch(/no hunk/);
    expect(reason(patch('*** Add File: a\n'))).toMatch(/no content line/);
    expect(reason(patch('*** Add File: a\n+x\nstray\n'))).toMatch(/does not read/);
    expect(reason(patch('*** Rename File: a\n'))).toMatch(/does not read/);
    expect(reason(patch(' *** Update File: a\n@@\n-x\n'))).toMatch(/does not read/);
    expect(reason(patch())).toMatch(/Begin Patch|no file/);
    expect(reason('')).toMatch(/Begin Patch/);
  });

  it('refuses a path that is absolute, leaves its directory, is padded, or is named twice', () => {
    const upd = (path: string) => patch(`*** Update File: ${path}\n@@\n-x\n+y\n`);
    expect(reason(upd('src/a.ts'))).toBe('ASSESSED');
    expect(reason(upd('./src/a b.ts'))).toBe('ASSESSED');
    for (const bad of ['/etc/passwd', '../a.ts', 'src/../../a.ts', 'src\\..\\a.ts', '\\\\host\\share\\a', 'C:\\a.ts', 'C:a.ts', '~/a.ts', ' a.ts', 'a.ts ', 'a\u0000.ts', 'a\tb.ts', '', 'x'.repeat(2_000)]) {
      expect(reason(upd(bad)), JSON.stringify(bad.slice(0, 20))).toMatch(/absolute, leaves its directory, or is named twice/);
    }
    expect(reason(patch('*** Update File: a\n@@\n-x\n', '*** Delete File: a\n'))).toMatch(/named twice/);
    expect(reason(patch('*** Update File: a\n*** Move to: b\n@@\n-x\n', '*** Add File: b\n+x\n'))).toMatch(/named twice/);
    expect(reason(patch('*** Update File: a\n*** Move to: ../b\n@@\n-x\n'))).toMatch(/leaves its directory/);
  });

  it('bounds the patch: its size, its files and its hunks', () => {
    const files = (count: number) => patch(...Array.from({ length: count }, (_, i) => `*** Add File: f${i}.ts\n+x\n`));
    expect(reason(files(MAX_PENDING_PATCH_FILES))).toBe('ASSESSED');
    expect(reason(files(MAX_PENDING_PATCH_FILES + 1))).toMatch(/more than 20 files/);
    const hunks = (count: number) => patch(`*** Update File: a\n${'@@\n-x\n'.repeat(count)}`);
    expect(reason(hunks(MAX_PATCH_HUNKS))).toBe('ASSESSED');
    expect(reason(hunks(MAX_PATCH_HUNKS + 1))).toMatch(/more than 128 hunks/);
    expect(reason(patch(`*** Add File: a\n+${'x'.repeat(MAX_PATCH_CHARS)}\n`))).toMatch(/larger than/);
  });

  it('reads a hostile patch in time linear in its length', () => {
    // Each of these made a backtracking pattern quadratic; a single pass is not.
    const cases = [
      `*** Begin Patch\n*** Add File: a${' '.repeat(MAX_PATCH_CHARS - 200)}\n+x\n*** End Patch`,
      `*** Begin Patch\n*** Update File: a\n${'@@'.repeat(200_000)}\n*** End Patch`,
      `*** Begin Patch\n*** Update File: a\n@@\n${'+\n'.repeat(250_000)}*** End Patch`,
      `*** Begin Patch\n${'*** '.repeat(120_000)}\n*** End Patch`,
    ];
    for (const text of cases) {
      expect(text.length).toBeLessThanOrEqual(MAX_PATCH_CHARS);
      const t0 = performance.now();
      parseApplyPatch(text);
      expect(performance.now() - t0).toBeLessThan(500);
    }
  });
});

describe('applyHunks: exact or not assessed', () => {
  const FILE = 'a\nb\nc\nd\ne\n';
  const h = (old: string[], next: string[], endOfFile = false) => ({ old, next, endOfFile });

  it('replaces each block where it matches, in order', () => {
    expect(applyHunks(FILE, [h(['b'], ['B'])])).toBe('a\nB\nc\nd\ne\n');
    expect(applyHunks(FILE, [h(['a', 'b'], ['a', 'x', 'b']), h(['d', 'e'], ['d'])])).toBe('a\nx\nb\nc\nd\n');
    expect(applyHunks(FILE, [h(['a', 'b', 'c', 'd', 'e'], [])])).toBe('');
    expect(applyHunks(FILE, [h(['e'], ['e', 'f'], true)])).toBe('a\nb\nc\nd\ne\nf\n');
    // Adjacent hunks: the second starts where the first ended.
    expect(applyHunks(FILE, [h(['a'], ['1']), h(['b'], ['2'])])).toBe('1\n2\nc\nd\ne\n');
  });

  it('matches whole lines only', () => {
    expect(applyHunks('ab\nb\n', [h(['b'], ['x'])])).toBe('ab\nx\n');
    expect(applyHunks('b\nbc\n', [h(['b'], ['x'])])).toBe('x\nbc\n');
    expect(applyHunks('abc\n', [h(['b'], ['x'])])).toMatchObject({ notAssessed: expect.stringMatching(/does not match/) });
  });

  it('does not assess a stale, repeated, out-of-order, misplaced or unplaceable hunk', () => {
    expect(applyHunks(FILE, [h(['z'], ['y'])])).toMatchObject({ notAssessed: expect.stringMatching(/does not match the file exactly/) });
    // Trailing whitespace is a looser match than this check makes.
    expect(applyHunks('a \nb\n', [h(['a'], ['x'])])).toMatchObject({ notAssessed: expect.stringMatching(/does not match/) });
    expect(applyHunks('a\nb\na\n', [h(['a'], ['x'])])).toMatchObject({ notAssessed: expect.stringMatching(/more than one place/) });
    // Overlapping repeats count as repeats.
    expect(applyHunks('a\na\na\n', [h(['a', 'a'], ['x'])])).toMatchObject({ notAssessed: expect.stringMatching(/more than one place/) });
    expect(applyHunks(FILE, [h(['d'], ['D']), h(['b'], ['B'])])).toMatchObject({ notAssessed: expect.stringMatching(/before the end of the hunk above/) });
    expect(applyHunks(FILE, [h(['b', 'c'], ['x']), h(['c', 'd'], ['y'])])).toMatchObject({ notAssessed: expect.stringMatching(/before the end of the hunk above/) });
    expect(applyHunks(FILE, [h(['b'], ['B'], true)])).toMatchObject({ notAssessed: expect.stringMatching(/end of the file/) });
    expect(applyHunks(FILE, [h([], ['new'])])).toMatchObject({ notAssessed: expect.stringMatching(/no line to place/) });
  });

  it('does not assess a file with carriage returns or no final newline', () => {
    expect(applyHunks('a\r\nb\r\n', [h(['a'], ['x'])])).toMatchObject({ notAssessed: expect.stringMatching(/carriage returns/) });
    expect(applyHunks('a\nb', [h(['a'], ['x'])])).toMatchObject({ notAssessed: expect.stringMatching(/no final newline/) });
    expect(applyHunks('', [h(['a'], ['x'])])).toMatchObject({ notAssessed: expect.stringMatching(/no final newline/) });
  });

  it('stops at its time limit instead of running on', () => {
    expect(applyHunks(FILE, [h(['b'], ['B'])], Date.now() - 1)).toMatchObject({ notAssessed: expect.stringMatching(/took longer/) });
  });

  it('places many hunks in a large file quickly', () => {
    const lines = Array.from({ length: 40_000 }, (_, i) => `line ${i}`);
    const file = `${lines.join('\n')}\n`;
    const hunks = Array.from({ length: MAX_PATCH_HUNKS }, (_, i) => h([`line ${i * 300}`, `line ${i * 300 + 1}`], [`changed ${i}`]));
    const t0 = performance.now();
    const out = applyHunks(file, hunks, Date.now() + 60_000);
    expect(performance.now() - t0).toBeLessThan(1_000);
    expect(typeof out).toBe('string');
    expect((out as string).split('\n').filter(l => l.startsWith('changed ')).length).toBe(MAX_PATCH_HUNKS);
    expect((out as string).split('\n').length).toBe(lines.length + 1 - MAX_PATCH_HUNKS);
  });

  it('a block that nearly matches everywhere is refused in linear time', () => {
    // 2 MiB of one repeated line. A plain substring search takes minutes on the third block.
    const file = 'a\n'.repeat(1_000_000);
    const rep = (count: number) => Array.from({ length: count }, () => 'a');
    const blocks = [[...rep(100_000), 'b'], ['b', ...rep(100_000)], [...rep(60_000), 'b', ...rep(60_000)], rep(100_000)];
    const t0 = performance.now();
    for (const old of blocks) expect(applyHunks(file, [h(old, ['x'])], Date.now() + 60_000)).toMatchObject({ notAssessed: expect.any(String) });
    // A file that holds the odd line once, deep inside the repeats: found, and found once.
    const deep = `${'a\n'.repeat(500_000)}b\n${'a\n'.repeat(500_000)}`;
    const placed = applyHunks(deep, [h([...rep(1_000), 'b', ...rep(1_000)], ['x'])], Date.now() + 60_000);
    expect(typeof placed).toBe('string');
    expect((placed as string).length).toBe(deep.length - 2 * 2_001 + 2);
    expect(performance.now() - t0).toBeLessThan(3_000);
  });
});

describe('applyPatch: the pending content of every file, or nothing', () => {
  const TREE = { 'a.ts': 'one\ntwo\n', 'c.ts': 'gone\n', 'd.ts': 'keep\nmove\n' };

  it('gives exact content for add, update, delete and move in one patch', async () => {
    const text = patch(
      '*** Add File: b.ts\n+new\n+file\n',
      '*** Update File: a.ts\n@@\n one\n-two\n+2\n',
      '*** Delete File: c.ts\n',
      '*** Update File: d.ts\n*** Move to: sub/e.ts\n@@\n-move\n+moved\n',
    );
    expect(await apply(text, TREE)).toEqual([
      { file: 'b.ts', current: null, next: 'new\nfile\n' },
      { file: 'a.ts', current: 'one\ntwo\n', next: 'one\n2\n' },
      { file: 'c.ts', current: 'gone\n', next: null },
      { file: 'd.ts', current: 'keep\nmove\n', next: null },
      { file: 'sub/e.ts', current: null, next: 'keep\nmoved\n' },
    ]);
  });

  it('one stale hunk leaves the whole patch not assessed, whichever file holds it', async () => {
    const good = '*** Update File: a.ts\n@@\n-two\n+2\n';
    const stale = '*** Update File: d.ts\n@@\n-absent\n+x\n';
    expect(Array.isArray(await apply(patch(good), TREE))).toBe(true);
    expect(await apply(patch(good, stale), TREE)).toMatch(/^d\.ts: a hunk does not match/);
    expect(await apply(patch(stale, good), TREE)).toMatch(/^d\.ts: a hunk does not match/);
  });

  it('does not assess a patch whose file is missing, already there, unreadable, outside, or named twice', async () => {
    expect(await apply(patch('*** Update File: nope.ts\n@@\n-x\n'), TREE)).toMatch(/nope\.ts does not exist/);
    expect(await apply(patch('*** Delete File: nope.ts\n'), TREE)).toMatch(/nope\.ts does not exist/);
    expect(await apply(patch('*** Add File: a.ts\n+x\n'), TREE)).toMatch(/a\.ts exists/);
    expect(await apply(patch('*** Update File: a.ts\n*** Move to: c.ts\n@@\n-two\n+2\n'), TREE)).toMatch(/c\.ts exists/);
    // The resolver confines: a path it does not return is outside the repository.
    expect(await apply(patch('*** Update File: a.ts\n@@\n-two\n+2\n'), TREE, () => undefined)).toMatch(/outside the repository/);
    // Two spellings of one file.
    expect(await apply(patch('*** Update File: a.ts\n@@\n-two\n+2\n', '*** Update File: ./a.ts\n@@\n-one\n+1\n'), TREE, p => p.replace(/^\.\//, ''))).toMatch(/names a file twice/);
    const parsed = parseApplyPatch(patch('*** Update File: a.ts\n@@\n-two\n+2\n'));
    if (isNotAssessed(parsed)) throw new Error('premise');
    expect(await applyPatch(parsed.ops, p => p, async () => { throw new Error('binary'); })).toEqual({ notAssessed: 'a.ts could not be read exactly' });
  });

  it('twenty files in one patch are all given', async () => {
    const tree = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`f${i}.ts`, `v${i}\nend\n`]));
    const text = patch(...Array.from({ length: 20 }, (_, i) => `*** Update File: f${i}.ts\n@@\n-v${i}\n+w${i}\n`));
    const out = await apply(text, tree) as PendingFile[];
    expect(out.map(f => f.next)).toEqual(Array.from({ length: 20 }, (_, i) => `w${i}\nend\n`));
  });
});
