import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PARSED_CACHE_LIMITS, ReadBudget, ReadRefusal, boundNotRead, clearParsedCache, folderKind, isPlainRelativePath, listFolder, openFolder, readParsed } from './bounded-reader.js';

let root: string;
beforeEach(() => {
  clearParsedCache();
  root = realpathSync(mkdtempSync(join(tmpdir(), 'olreader-')));
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

const weigh = { parser: 'p', file: 'a.md', weight: (v: string) => v.length };
/** Read `a.md` and say how many times the parser ran. */
async function reads(times: number, cacheAs: typeof weigh | null = weigh): Promise<{ parsed: number; values: string[] }> {
  let parsed = 0;
  const values: string[] = [];
  for (let i = 0; i < times; i++) values.push((await readParsed(root, 'a.md', 1024, text => { parsed++; return text.toUpperCase(); }, cacheAs)).value);
  return { parsed, values };
}
/** Move the clock past the time a fresh file needs to be trusted. */
const settle = () => vi.setSystemTime(Date.now() + 60_000);

describe('the shared bounded reader', () => {
  it('a list of refusals names five for each reason and counts the rest', () => {
    const links = Array.from({ length: 20_000 }, (_, i) => ({ file: `l${i}.md`, reason: 'is a link' }));
    const other = { file: 'x.md', reason: 'too large' };
    const out = boundNotRead([...links, other]);
    expect(out).toEqual([...links.slice(0, 5), { file: 'l5.md', reason: 'is a link (19995 more, this one first)' }, other]);
    expect(boundNotRead(links.slice(0, 6))).toEqual(links.slice(0, 6));
  });

  it('a file whose times have settled is parsed once; an edit is always seen', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    writeFileSync(join(root, 'a.md'), 'one');
    // Just written: two writes in one second could leave the same size and times, so it is not kept.
    expect(await reads(2)).toEqual({ parsed: 2, values: ['ONE', 'ONE'] });
    settle();
    expect(await reads(3)).toEqual({ parsed: 1, values: ['ONE', 'ONE', 'ONE'] });
    expect(await reads(2)).toEqual({ parsed: 0, values: ['ONE', 'ONE'] });
    // Same size, new content: the times changed, so the kept result is not used.
    writeFileSync(join(root, 'a.md'), 'two');
    expect((await reads(1)).values).toEqual(['TWO']);
    // Another parser, or the same folder under another repository path, has its own result.
    settle();
    await reads(1);
    expect((await reads(1)).parsed).toBe(0);
    expect((await reads(1, { ...weigh, parser: 'q' })).parsed).toBe(1);
    expect((await reads(1, { ...weigh, file: 'sub/a.md' })).parsed).toBe(1);
    expect((await reads(2, null)).parsed).toBe(2);
  });

  it.skipIf(process.platform === 'win32')('a kept result is not served for a file that became a link, a folder, or nothing', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    writeFileSync(join(root, 'a.md'), 'one');
    writeFileSync(join(root, 'secret.md'), 'secret');
    settle();
    await reads(1);
    rmSync(join(root, 'a.md'));
    await expect(reads(1)).rejects.toThrow(ReadRefusal);
    symlinkSync(join(root, 'secret.md'), join(root, 'a.md'));
    await expect(reads(1)).rejects.toThrow('symbolic link');
    rmSync(join(root, 'a.md'));
    mkdirSync(join(root, 'a.md'));
    await expect(reads(1)).rejects.toThrow('not a regular file');
  });

  it('the cache is bounded by the text it holds', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    for (const name of ['a.md', 'b.md', 'c.md']) writeFileSync(join(root, name), name);
    settle();
    let parsed = 0;
    const read = (name: string, weight: number) => readParsed(root, name, 1024, () => ++parsed, { parser: 'p', file: name, weight: () => weight });
    const most = PARSED_CACHE_LIMITS.weight * 0.6;
    await read('a.md', most);
    await read('a.md', most);
    expect(parsed).toBe(1);
    await read('b.md', most); // over the limit together: the older result goes
    await read('b.md', most);
    expect(parsed).toBe(2);
    await read('a.md', most);
    expect(parsed).toBe(3);
    await read('c.md', PARSED_CACHE_LIMITS.weight * 2); // heavier than the whole cache: never kept
    await read('c.md', PARSED_CACHE_LIMITS.weight * 2);
    expect(parsed).toBe(5);
  });

  it('refuses what is too large, binary, or not UTF-8, and reads no more than the limit', async () => {
    writeFileSync(join(root, 'big.md'), 'x'.repeat(11));
    writeFileSync(join(root, 'bin.md'), Buffer.from([0x61, 0, 0x62]));
    writeFileSync(join(root, 'latin.md'), Buffer.from([0xe9, 0xff]));
    const read = (name: string) => readParsed(root, name, 10, t => t, null);
    await expect(read('big.md')).rejects.toThrow('larger than 10 bytes: not read');
    await expect(read('bin.md')).rejects.toThrow('binary content (NUL byte): not read');
    await expect(read('latin.md')).rejects.toThrow('not UTF-8 text');
    await expect(read('missing.md')).rejects.toThrow(ReadRefusal);
  });

  it.skipIf(process.platform === 'win32')('opens a folder only when no part of its path is a link', async () => {
    mkdirSync(join(root, 'docs/adr'), { recursive: true });
    const outside = realpathSync(mkdtempSync(join(tmpdir(), 'olreader-out-')));
    try {
      symlinkSync(outside, join(root, 'linked'));
      symlinkSync(join(root, 'docs'), join(root, 'alias'));
      expect(await openFolder(root, 'docs/adr')).toMatchObject({ state: 'open', rel: 'docs/adr', dir: join(root, 'docs/adr') });
      expect((await openFolder(root, 'docs/missing')).state).toBe('absent');
      expect((await openFolder(root, 'linked')).state).toBe('refused');
      expect((await openFolder(root, 'alias/adr')).state).toBe('refused');
      for (const rel of ['../x', '/etc', 'docs/../../x', 'docs//adr', 'a\0b']) expect((await openFolder(root, rel)).state, rel).not.toBe('open');
      expect([await folderKind(root, 'docs'), await folderKind(root, 'linked'), await folderKind(root, 'nope')]).toEqual(['folder', 'link', 'absent']);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
    expect(['a/b.md', 'a'].map(isPlainRelativePath)).toEqual([true, true]);
    expect(['', '/a', '../a', 'a/../b', 'a//b', 'a/./b', 'C:\\a', 'a\\b', 'a\0'].map(isPlainRelativePath)).toEqual(Array(9).fill(false));
  });

  it('lists a folder in a fixed order, and refuses the whole folder over the limit', async () => {
    for (const name of ['b.md', 'a.md', 'C.md']) writeFileSync(join(root, name), '');
    mkdirSync(join(root, 'sub'));
    expect(await listFolder(root, 10)).toEqual([{ name: 'C.md', kind: 'file' }, { name: 'a.md', kind: 'file' }, { name: 'b.md', kind: 'file' }, { name: 'sub', kind: 'folder' }]);
    expect(await listFolder(root, 3)).toEqual({ refused: 'more than 3 entries: folder not read' });
    expect(await listFolder(join(root, 'missing'), 3)).toEqual({ refused: 'folder could not be listed' });
  });

  it('a budget names the first file it did not read, and how many', () => {
    const budget = new ReadBudget({ files: 2, bytes: 10, ms: 60_000 }, 'spec files');
    expect([budget.admit('a'), budget.admit('b'), budget.admit('c'), budget.admit('d')]).toEqual([true, true, false, false]);
    expect(budget.notRead()).toEqual([{ file: 'c', reason: 'more than 2 spec files: 2 not read, from this one on' }]);
    const bytes = new ReadBudget({ files: 9, bytes: 10, ms: 60_000 }, 'spec files');
    bytes.admit('a');
    bytes.spend(10);
    expect(bytes.admit('b')).toBe(false);
    expect(bytes.notRead()).toEqual([{ file: 'b', reason: 'more than 10 bytes of spec files: 1 not read, from this one on' }]);
  });
});
