import { afterEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, lstatSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ADR_LIMITS, adrSource, parseAdr, readAdrFolders } from './adr.js';
import { normalizeAdrPath } from '../services/config-schema.js';
import { detectSpecSources, listSpecItems } from './index.js';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
function repo(files: Record<string, string | Buffer> = {}): string {
  const root = mkdtempSync(join(tmpdir(), 'olsrc-adr-'));
  dirs.push(root);
  for (const [rel, c] of Object.entries(files)) { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), c); }
  return root;
}
const config = (adrPaths: unknown) => ({ adrPaths }) as never;

/** Names, kinds and bytes of every entry below `dir`: any write, rename or delete changes it. */
function treeHash(dir: string): string {
  const hash = createHash('sha256');
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      const st = lstatSync(p);
      hash.update(`${p.slice(dir.length)}\0${st.isDirectory() ? 'd' : st.isSymbolicLink() ? 'l' : 'f'}\0${st.mtimeMs}\0`);
      if (st.isDirectory()) walk(p);
      else if (st.isFile()) hash.update(readFileSync(p));
    }
  };
  walk(dir);
  return hash.digest('hex');
}

const NYGARD = [
  '# 1. Record architecture decisions',
  '',
  'Date: 2024-02-01',
  '',
  '## Status',
  '',
  'Accepted',
  '',
  '## Context',
  '',
  'We need to record the decisions made on this project.',
  '',
  '## Decision',
  '',
  'We will use Architecture Decision Records,',
  'as described by Michael Nygard.',
  '',
  'A second paragraph that is not the decision text.',
  '',
  '## Consequences',
  '',
  'See the article.',
  '',
].join('\n');

const MADR = [
  '---',
  'status: "accepted"',
  'date: 2024-03-05',
  'decision-makers:',
  '  - status: not this one',
  '---',
  '',
  '# Use PostgreSQL for the order store',
  '',
  '## Context and Problem Statement',
  '',
  'Orders need transactions.',
  '',
  '## Considered Options',
  '',
  '* PostgreSQL',
  '* DynamoDB',
  '',
  '## Decision Outcome',
  '',
  'Chosen option: "PostgreSQL", because it gives us transactions.',
  '',
  '### Consequences',
  '',
  '* Good, because we know it.',
  '',
].join('\n');

const OTHER = '# Notes on caching\n\nWe talked about caching. Status: nothing was decided.\n';

describe('ADR source: shapes', () => {
  it('Nygard gives the title, the status and the first decision paragraph, each with its line', () => {
    expect(parseAdr(NYGARD, 'docs/adr/0001-record-architecture-decisions.md')).toEqual({
      id: 'adr:docs/adr/0001-record-architecture-decisions',
      file: 'docs/adr/0001-record-architecture-decisions.md',
      shape: 'nygard',
      title: '1. Record architecture decisions', titleLine: 1,
      status: 'Accepted', statusLine: 7,
      decision: 'We will use Architecture Decision Records, as described by Michael Nygard.', decisionLine: 15,
    });
  });

  it('MADR reads the status from the front matter (top-level key only) and the decision outcome', () => {
    expect(parseAdr(MADR, 'docs/decisions/0002-use-postgresql.md')).toEqual({
      id: 'adr:docs/decisions/0002-use-postgresql',
      file: 'docs/decisions/0002-use-postgresql.md',
      shape: 'madr',
      title: 'Use PostgreSQL for the order store', titleLine: 8,
      status: 'accepted', statusLine: 2,
      decision: 'Chosen option: "PostgreSQL", because it gives us transactions.', decisionLine: 21,
    });
  });

  it('MADR 2 reads a `Status:` line before the first section', () => {
    const text = '# Use Vitest\n\n* Status: superseded by ADR-0009\n* Date: 2023-01-01\n\n## Context and Problem Statement\n\nx\n\n## Decision Outcome\n\nChosen option: Vitest.\n';
    expect(parseAdr(text, 'docs/adr/0003-use-vitest.md')).toMatchObject({ shape: 'madr', status: 'superseded by ADR-0009', statusLine: 3, decision: 'Chosen option: Vitest.', decisionLine: 12 });
  });

  it('any other shape gives the title only, and a file with no heading is named by its file name', () => {
    expect(parseAdr(OTHER, 'docs/adr/caching-notes.md')).toEqual({ id: 'adr:docs/adr/caching-notes', file: 'docs/adr/caching-notes.md', shape: 'other', title: 'Notes on caching', titleLine: 1 });
    expect(parseAdr('just text\n', 'docs/adr/0007-plain.md')).toEqual({ id: 'adr:docs/adr/0007-plain', file: 'docs/adr/0007-plain.md', shape: 'other', title: '0007-plain', titleLine: 1 });
    expect(parseAdr('', 'docs/adr/empty.md')).toMatchObject({ shape: 'other', title: 'empty', titleLine: 1 });
  });

  it('a section that states nothing gives no status and no decision, never a guess', () => {
    const r = parseAdr('# 4. Empty\n\n## Status\n\n## Decision\n\n## Consequences\n\ntext\n', 'docs/adr/0004-empty.md');
    expect(r.shape).toBe('nygard');
    expect('status' in r).toBe(false);
    expect('decision' in r).toBe(false);
  });

  it('a heading inside a code fence or an HTML comment is not a title or a section', () => {
    const text = '```md\n# Not the title\n## Decision\nnot the decision\n```\n<!--\n## Decision\nhidden\n-->\n# 5. Real\n';
    expect(parseAdr(text, 'docs/adr/0005-real.md')).toEqual({ id: 'adr:docs/adr/0005-real', file: 'docs/adr/0005-real.md', shape: 'other', title: '5. Real', titleLine: 10 });
  });

  it('CRLF line ends and a byte-order mark give the same record as LF', () => {
    const lf = parseAdr(NYGARD, 'docs/adr/0001-x.md');
    expect(parseAdr('\uFEFF' + NYGARD.replaceAll('\n', '\r\n'), 'docs/adr/0001-x.md')).toEqual(lf);
    expect(parseAdr(MADR.replaceAll('\n', '\r\n'), 'docs/adr/m.md')).toEqual(parseAdr(MADR, 'docs/adr/m.md'));
  });

  it('malformed front matter is body text: unclosed, never closed within the limit, or not YAML', () => {
    const unclosed = parseAdr('---\nstatus: accepted\n# 6. Unclosed\n\n## Decision\n\nDo it.\n', 'docs/adr/0006.md');
    expect(unclosed).toMatchObject({ shape: 'nygard', title: '6. Unclosed', titleLine: 3, decision: 'Do it.', status: 'accepted', statusLine: 2 });
    const garbage = parseAdr('---\n: : :\n\t- [unclosed\nstatus:\ntitle: "From front matter"\n---\ntext\n', 'docs/adr/g.md');
    expect(garbage).toEqual({ id: 'adr:docs/adr/g', file: 'docs/adr/g.md', shape: 'other', title: 'From front matter', titleLine: 5 });
    const far = parseAdr(`---\n${'x: 1\n'.repeat(ADR_LIMITS.frontMatterLines)}---\n# After\n`, 'docs/adr/far.md');
    expect(far).toMatchObject({ title: 'After', shape: 'other' });
  });

  it('long text is cut at the limit and marked', () => {
    const r = parseAdr(`# ${'T'.repeat(500)}\n\n## Status\n\n${'S'.repeat(500)}\n\n## Decision\n\n${'word '.repeat(400)}\n`, 'docs/adr/long.md');
    expect(r.title).toHaveLength(ADR_LIMITS.titleChars + 1);
    expect(r.status).toHaveLength(ADR_LIMITS.statusChars + 1);
    expect(r.decision!.length).toBeLessThanOrEqual(ADR_LIMITS.decisionChars + 1);
    expect(r.decision!.endsWith('…')).toBe(true);
  });

  it('finds a symbol only as a whole identifier, and reports its first line', () => {
    const text = '# 8. Keep it\n\nWe keep `chargeCard` for now.\nrechargeCard and chargeCards are other names.\n';
    expect(parseAdr(text, 'docs/adr/8.md', 'chargeCard').mentionLine).toBe(3);
    expect(parseAdr(text, 'docs/adr/8.md', 'charge').mentionLine).toBeUndefined();
    expect(parseAdr('```ts\nchargeCard()\n```\n', 'docs/adr/9.md', 'chargeCard').mentionLine).toBe(2);
  });
});

describe('ADR source: folders', () => {
  it('lists one decision item per title and per decision text, and writes nothing', async () => {
    const root = repo({
      'docs/adr/0001-record-architecture-decisions.md': NYGARD,
      'docs/adr/README.md': '# Index\n',
      'docs/adr/adr-template.md': '# Template\n\n## Decision\n\nfill in\n',
      'docs/adr/notes.txt': '# not markdown\n',
      'docs/decisions/0002-use-postgresql.md': MADR,
      'docs/decisions/caching-notes.md': OTHER,
      'docs/other/0009-not-an-adr-folder.md': NYGARD,
    });
    const before = treeHash(root);
    expect(await adrSource.detect(root, null)).toEqual(['docs/adr', 'docs/decisions']);
    expect(await adrSource.list(root, null)).toEqual([
      { id: 'adr:docs/adr/0001-record-architecture-decisions', text: '1. Record architecture decisions', file: 'docs/adr/0001-record-architecture-decisions.md', line: 1, kind: 'decision' },
      { id: 'adr:docs/adr/0001-record-architecture-decisions/decision', text: 'We will use Architecture Decision Records, as described by Michael Nygard.', file: 'docs/adr/0001-record-architecture-decisions.md', line: 15, kind: 'decision' },
      { id: 'adr:docs/decisions/0002-use-postgresql', text: 'Use PostgreSQL for the order store', file: 'docs/decisions/0002-use-postgresql.md', line: 8, kind: 'decision' },
      { id: 'adr:docs/decisions/0002-use-postgresql/decision', text: 'Chosen option: "PostgreSQL", because it gives us transactions.', file: 'docs/decisions/0002-use-postgresql.md', line: 21, kind: 'decision' },
      { id: 'adr:docs/decisions/caching-notes', text: 'Notes on caching', file: 'docs/decisions/caching-notes.md', line: 1, kind: 'decision' },
    ]);
    expect((await readAdrFolders(root, null)).notRead).toEqual([]);
    expect(treeHash(root)).toBe(before);
  });

  it('a repository with no ADR folder, or an empty one, has no ADR source', async () => {
    expect(await readAdrFolders(repo(), null)).toEqual({ folders: [], records: [], notRead: [] });
    const empty = repo({ 'docs/adr/README.md': '# Index\n', 'docs/decisions': '' });
    expect(await readAdrFolders(empty, null)).toEqual({ folders: [], records: [], notRead: [] });
    expect(await readAdrFolders(join(repo(), 'missing'), null)).toEqual({ folders: [], records: [], notRead: [] });
  });

  it('is registered: an ADR-only repository reports `adr`, and one with OpenSpec too reports both in order', async () => {
    const adrOnly = repo({ 'docs/adr/0001-x.md': NYGARD });
    expect(await detectSpecSources(adrOnly, null)).toEqual({ found: ['adr'], lookedFor: ['openspec', 'spec-kit', 'bmad', 'adr', 'markdown-requirements', 'tests'] });
    const both = repo({ 'docs/adr/0001-x.md': NYGARD, 'openspec/specs/billing/spec.md': '# Billing\n\n### Requirement: Charge\nThe system SHALL charge.\n' });
    expect(await detectSpecSources(both, null)).toEqual({ found: ['openspec', 'adr'], lookedFor: ['openspec', 'spec-kit', 'bmad', 'adr', 'markdown-requirements', 'tests'] });
    expect((await listSpecItems(both, null)).map(i => i.id)).toEqual(['openspec:billing/Charge', 'adr:docs/adr/0001-x', 'adr:docs/adr/0001-x/decision']);
  });

  it('two ADRs with the same number keep two ids', async () => {
    const root = repo({ 'docs/adr/0001-first.md': NYGARD, 'docs/adr/0001-second.md': NYGARD, 'docs/decisions/0001-first.md': NYGARD });
    const ids = (await readAdrFolders(root, null)).records.map(r => r.id);
    expect(ids).toEqual(['adr:docs/adr/0001-first', 'adr:docs/adr/0001-second', 'adr:docs/decisions/0001-first']);
    expect(new Set(ids).size).toBe(3);
  });

  it('reads `adrPaths` folders after the defaults, each once', async () => {
    const root = repo({ 'docs/adr/0001-a.md': NYGARD, 'architecture/decisions/0002-b.md': MADR });
    const r = await readAdrFolders(root, config(['./architecture/decisions/', 'docs/adr', 'architecture\\decisions', 'no/such/folder']));
    expect(r.folders).toEqual(['docs/adr', 'architecture/decisions']);
    expect(r.records.map(x => x.file)).toEqual(['docs/adr/0001-a.md', 'architecture/decisions/0002-b.md']);
    expect(r.notRead).toEqual([]);
  });
});

describe('ADR source: folder names', () => {
  it('a folder written in another letter case is read once, under its name on disk', async () => {
    const root = repo({ 'docs/ADR/0001-a.md': NYGARD });
    const r = await readAdrFolders(root, config(['DOCS/adr', 'docs/ADR']));
    if (existsSync(join(root, 'docs/adr'))) {
      // A disk that ignores letter case: three spellings, one folder.
      expect(r).toMatchObject({ folders: ['docs/ADR'], notRead: [] });
      expect(r.records.map(x => x.file)).toEqual(['docs/ADR/0001-a.md']);
    } else {
      expect(r).toMatchObject({ folders: ['docs/ADR'], notRead: [] });
      expect(r.records.map(x => x.file)).toEqual(['docs/ADR/0001-a.md']);
      expect((await readAdrFolders(root, null)).folders).toEqual([]);
    }
  });
});

describe('ADR source: untrusted content', () => {
  it('normalizes a configured path and refuses one that is absolute, empty, or climbs out', () => {
    expect(normalizeAdrPath('./docs//adr/')).toBe('docs/adr');
    expect(normalizeAdrPath('docs\\adr')).toBe('docs/adr');
    for (const bad of ['', '  ', '.', './', '/etc', '//server/share', 'C:\\adr', 'C:/adr', '..', '../x', 'docs/../../x', 'docs\\..\\..\\x', 'docs/adr\0', 3, null, undefined, ['docs/adr'], 'a'.repeat(2_000)]) {
      expect(normalizeAdrPath(bad), String(bad)).toBeNull();
    }
  });

  it('an `adrPaths` value outside the repository is named by its index and nothing there is read', async () => {
    const outside = repo({ 'adr/0001-secret.md': '# Secret outside the repository\n\n## Decision\n\nleak\n' });
    const root = repo({ 'docs/adr/0001-a.md': NYGARD });
    const r = await readAdrFolders(root, config([`${outside}/adr`, `../${outside.split('/').pop()}/adr`, 'docs/../..', 7, 'docs/adr']));
    expect(r.records.map(x => x.file)).toEqual(['docs/adr/0001-a.md']);
    expect(r.notRead.map(n => n.file)).toEqual(['adrPaths[0]', 'adrPaths[1]', 'adrPaths[2]', 'adrPaths[3]']);
    expect(JSON.stringify(r)).not.toContain('Secret');
    expect(JSON.stringify(r)).not.toContain(outside);
  });

  it('a non-array `adrPaths` is ignored, and a very long list is read up to the limit', async () => {
    const root = repo({ 'docs/adr/0001-a.md': NYGARD });
    expect((await readAdrFolders(root, config('docs/adr'))).records).toHaveLength(1);
    const many = await readAdrFolders(root, config(Array.from({ length: 40 }, (_, i) => `f${i}`)));
    expect(many.notRead).toEqual([{ file: 'adrPaths', reason: `more than ${ADR_LIMITS.configuredFolders} entries: 8 not read` }]);
  });

  it.skipIf(process.platform === 'win32')('a symbolic link is never followed: a linked file, folder, or parent folder', async () => {
    const outside = repo({ 'adr/0001-secret.md': '# Secret outside the repository\n\n## Decision\n\nleak\n', 'one.md': '# Secret single file\n' });
    const root = repo({ 'docs/adr/0001-a.md': NYGARD, 'inside/0002-b.md': MADR });
    symlinkSync(join(outside, 'one.md'), join(root, 'docs/adr/0003-link-out.md'));
    symlinkSync(join(root, 'inside/0002-b.md'), join(root, 'docs/adr/0004-link-in.md'));
    symlinkSync(join(outside, 'adr'), join(root, 'docs/decisions'));
    symlinkSync(outside, join(root, 'linked'));
    const r = await readAdrFolders(root, config(['linked/adr']));
    expect(r.records.map(x => x.file)).toEqual(['docs/adr/0001-a.md']);
    expect(r.notRead).toEqual([
      { file: 'docs/adr/0003-link-out.md', reason: 'symbolic link: not followed' },
      { file: 'docs/adr/0004-link-in.md', reason: 'symbolic link: not followed' },
      { file: 'docs/decisions', reason: 'symbolic link: not followed' },
      { file: 'linked/adr', reason: 'symbolic link: not followed' },
    ]);
    expect(JSON.stringify(r)).not.toContain('Secret');
  });

  it.skipIf(process.platform === 'win32')('a repository reached through a linked path is still read (only links inside it are refused)', async () => {
    const real = repo({ 'docs/adr/0001-a.md': NYGARD });
    const holder = repo();
    symlinkSync(real, join(holder, 'checkout'));
    expect((await readAdrFolders(join(holder, 'checkout'), null)).records.map(x => x.file)).toEqual(['docs/adr/0001-a.md']);
  });

  it('an oversized, binary, or non-UTF-8 file is named and not read; the others still are', async () => {
    const root = repo({
      'docs/adr/0001-a.md': NYGARD,
      'docs/adr/0002-huge.md': `# Huge\n${'x'.repeat(ADR_LIMITS.fileBytes)}`,
      'docs/adr/0003-binary.md': Buffer.concat([Buffer.from('# Binary\n'), Buffer.from([0, 1, 2, 0])]),
      'docs/adr/0004-latin1.md': Buffer.from([0x23, 0x20, 0xe9, 0xff, 0xfe, 0x0a]),
      'docs/adr/0005-at-limit.md': `# At limit\n${'x'.repeat(ADR_LIMITS.fileBytes - '# At limit\n'.length)}`,
    });
    const r = await readAdrFolders(root, null);
    expect(r.records.map(x => x.title)).toEqual(['1. Record architecture decisions', 'At limit']);
    expect(r.notRead).toEqual([
      { file: 'docs/adr/0002-huge.md', reason: `larger than ${ADR_LIMITS.fileBytes} bytes: not read` },
      { file: 'docs/adr/0003-binary.md', reason: 'binary content (NUL byte): not read' },
      { file: 'docs/adr/0004-latin1.md', reason: 'not UTF-8 text' },
    ]);
    expect(r.folders).toEqual(['docs/adr']);
  });

  it('a folder where no file could be read is still a found source, with every file named', async () => {
    const root = repo({ 'docs/adr/0001-binary.md': Buffer.from([0x23, 0, 0]) });
    const r = await readAdrFolders(root, null);
    expect(r).toEqual({ folders: ['docs/adr'], records: [], notRead: [{ file: 'docs/adr/0001-binary.md', reason: 'binary content (NUL byte): not read' }] });
  });

  it('reads the first 1,000 of thousands of ADR files in path order and counts the rest', async () => {
    const root = repo();
    mkdirSync(join(root, 'docs/adr'), { recursive: true });
    const total = ADR_LIMITS.files + 250;
    for (let i = 0; i < total; i++) writeFileSync(join(root, 'docs/adr', `${String(i).padStart(5, '0')}-d.md`), `# ${i}. Decision\n\n## Status\n\nAccepted\n\n## Decision\n\nDo thing ${i}.\n`);
    const started = Date.now();
    const r = await readAdrFolders(root, null);
    expect(r.records).toHaveLength(ADR_LIMITS.files);
    expect(r.records[0].file).toBe('docs/adr/00000-d.md');
    expect(r.records.at(-1)!.file).toBe('docs/adr/00999-d.md');
    expect(r.notRead).toEqual([{ file: 'docs/adr/01000-d.md', reason: `more than ${ADR_LIMITS.files} ADR files: 250 not read, from this one on` }]);
    expect(Date.now() - started).toBeLessThan(20_000);
  }, 60_000);

  // Creating 20,001 files takes minutes on a Windows runner; the limit itself has no platform branch.
  it.skipIf(process.platform === 'win32')('a folder with more entries than the scan limit is refused whole, with the reason', async () => {
    const root = repo();
    mkdirSync(join(root, 'docs/adr'), { recursive: true });
    for (let i = 0; i <= ADR_LIMITS.folderEntries; i++) writeFileSync(join(root, 'docs/adr', `n${i}.txt`), '');
    writeFileSync(join(root, 'docs/adr', '0001-a.md'), NYGARD);
    const r = await readAdrFolders(root, null);
    expect(r).toEqual({ folders: [], records: [], notRead: [{ file: 'docs/adr', reason: `more than ${ADR_LIMITS.folderEntries} entries: folder not read` }] });
  }, 120_000);

  it('hostile text parses in linear time and stays text', () => {
    const size = ADR_LIMITS.fileBytes;
    const hostile = [
      '#'.repeat(size),
      ' '.repeat(size),
      `# ${'# '.repeat(size / 2)}`,
      `---\n${'status: '.repeat(size / 8)}\n---\n# t\n`,
      `${'## Decision\n'.repeat(size / 12)}`,
      `# t\n\n## Decision\n\n${'a '.repeat(size / 2)}`,
      `${'```\n'.repeat(size / 4)}`,
      `${'<!--'.repeat(size / 4)}`,
      '`'.repeat(size),
      `${'~'.repeat(size - 2)} x`,
      `# t\n${'aaaa'.repeat(size / 4)}`,
      `# t\n\n## Decision\n\n${'**'.repeat(size / 2)}`,
    ];
    const started = Date.now();
    for (const text of hostile) {
      const r = parseAdr(text, 'docs/adr/h.md', 'aaaa');
      expect(r.title.length).toBeLessThanOrEqual(ADR_LIMITS.titleChars + 1);
      expect((r.decision ?? '').length).toBeLessThanOrEqual(ADR_LIMITS.decisionChars + 1);
    }
    expect(Date.now() - started).toBeLessThan(5_000);
    const injected = parseAdr('# $(rm -rf /) `id` [x](file:///etc/passwd) <script>alert(1)</script>\n', 'docs/adr/i.md');
    expect(injected.title).toBe('$(rm -rf /) `id` [x](file:///etc/passwd) <script>alert(1)</script>');
  });
});
