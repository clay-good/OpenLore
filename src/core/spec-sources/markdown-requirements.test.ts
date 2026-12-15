import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { MARKDOWN_REQUIREMENTS_LIMITS, isRequirementSentence, markdownRequirementsSource, parseMarkdownRequirements, readMarkdownRequirements } from './markdown-requirements.js';
import { clearParsedCache } from './bounded-reader.js';
import { detectSpecSources } from './index.js';

const dirs: string[] = [];
beforeEach(() => clearParsedCache());
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const git = (cwd: string, args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf-8' });

/** A directory with `files`; a git repository with all of them tracked unless `tracked` is false. */
function repo(files: Record<string, string | Buffer> = {}, tracked = true): string {
  const root = mkdtempSync(join(tmpdir(), 'olsrc-mdreq-'));
  dirs.push(root);
  for (const [rel, c] of Object.entries(files)) { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), c); }
  if (tracked) { git(root, ['init', '-q', '-b', 'main']); git(root, ['add', '-A']); }
  return root;
}

/** Names, kinds and bytes of every entry below `dir` outside `.git`. */
function treeHash(dir: string): string {
  const hash = createHash('sha256');
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort()) {
      if (name === '.git') continue;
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

const RFC = [
  '# Upload service',                                                                              // 1
  '',
  'The key words "MUST", "MUST NOT", "SHOULD" and "MAY" in this document are to be interpreted as described in RFC 2119.', // 3
  '',
  '## Limits',
  '',
  'The server MUST reject a file larger than 10 MB. The client SHOULD show the limit',             // 7
  'before the upload starts, and it MUST NOT retry a rejected file.',                              // 8
  '',
  '- The server **MUST** store each file once.',                                                   // 10
  '- A stored file SHALL keep its upload time.',                                                   // 11
  '- Operators may change the limit; you must restart the server after that.',
  '',
].join('\n');

const EARS = [
  '# Thermostat',
  '',
  '1. WHEN the room is colder than the target THE SYSTEM SHALL turn the heater on.',               // 3
  '2. WHILE the window is open, the thermostat shall keep the heater off.',                        // 4
  '3. IF the sensor fails, THEN the thermostat shall show an error.',                              // 5
  '4. WHERE a schedule is set, the thermostat shall follow it.',                                   // 6
  '5. When the user asks nicely the system shall do nothing special.',                             // 7
  '',
].join('\n');

const README = [
  '# My tool',
  '',
  'You must install Node first. You should also read the guide, and you shall be fine.',
  '',
  '- you must run `npm install`',
  '- tests should pass before you push',
  '- when the build fails the system shall tell you',
  '',
].join('\n');

describe('Markdown requirements: sentences', () => {
  it('lists every RFC 2119 sentence with the line it starts on', () => {
    expect(parseMarkdownRequirements(RFC, 'docs/upload.md')).toEqual([
      { id: 'markdown-requirements:docs/upload/L7', text: 'The server MUST reject a file larger than 10 MB.', file: 'docs/upload.md', line: 7, kind: 'requirement' },
      { id: 'markdown-requirements:docs/upload/L7#2', text: 'The client SHOULD show the limit before the upload starts, and it MUST NOT retry a rejected file.', file: 'docs/upload.md', line: 7, kind: 'requirement' },
      { id: 'markdown-requirements:docs/upload/L10', text: 'The server MUST store each file once.', file: 'docs/upload.md', line: 10, kind: 'requirement' },
      { id: 'markdown-requirements:docs/upload/L11', text: 'A stored file SHALL keep its upload time.', file: 'docs/upload.md', line: 11, kind: 'requirement' },
    ]);
  });

  it('lists every EARS sentence with its line, and not a sentence with a lower-case trigger', () => {
    expect(parseMarkdownRequirements(EARS, 'thermostat.md').map(i => [i.line, i.text])).toEqual([
      [3, 'WHEN the room is colder than the target THE SYSTEM SHALL turn the heater on.'],
      [4, 'WHILE the window is open, the thermostat shall keep the heater off.'],
      [5, 'IF the sensor fails, THEN the thermostat shall show an error.'],
      [6, 'WHERE a schedule is set, the thermostat shall follow it.'],
    ]);
  });

  it('a README with lower-case "you must" lists 0', () => {
    expect(parseMarkdownRequirements(README, 'README.md')).toEqual([]);
  });

  it('a file counts only with 3 or more matching sentences', () => {
    const two = '# Notes\n\nThe server MUST log in. The client MUST log out.\n';
    expect(parseMarkdownRequirements(two, 'notes.md')).toEqual([]);
    expect(parseMarkdownRequirements(`${two}\nThe cache SHOULD be cleared.\n`, 'notes.md')).toHaveLength(3);
  });

  it('a keyword that is named, quoted, shouted, in code, or in a part that is not prose does not count', () => {
    for (const sentence of [
      'The word "MUST" is a key word.',
      'It says "the system SHALL validate input" in the guide.',
      'Use `MUST` for hard rules.',
      'Run `assert(x) // MUST hold` first.',
      'The key words MUST, SHALL and SHOULD in this document are to be interpreted as described in RFC 2119.',
      'YOU MUST READ THIS FIRST',
      'A MUSTARD seed and a SHALLOW pool and the SHOULDER.',
      'MUST_NOT_BE_EMPTY is a constant.',
      'When the user logs in, the system shall greet them.',
      'IF the plan changes, say so.',
      'WHEN you are ready, the team will start.',
    ]) expect(isRequirementSentence(sentence), sentence).toBe(false);
    for (const sentence of [
      'The server MUST reply.',
      'The server **MUST** reply.',
      'Clients SHOULD NOT retry.',
      'The token SHALL expire (see "sessions").',
      'E01-REQ-01: WHEN a visitor taps check-in, the kiosk service shall record attendance.',
    ]) expect(isRequirementSentence(sentence), sentence).toBe(true);

    const notProse = [
      '---',
      'title: The server MUST be in front matter',
      '---',
      '# The server MUST be in a heading',
      '',
      '| The server MUST be | in a table |',
      '',
      '> The server MUST be in a block quote.',
      '',
      '```',
      'The server MUST be in a code fence.',
      '```',
      '',
      '    The server MUST be in an indented code block.',
      '',
      '<!-- The server MUST be in a comment. -->',
      '',
      '<p>The server MUST be in HTML.</p>',
      '',
    ].join('\n');
    expect(parseMarkdownRequirements(`${notProse}\nThe a MUST x. The b MUST y.\n`, 'x.md')).toEqual([]);
    // With a third real sentence the file counts, and only the three real ones are listed.
    expect(parseMarkdownRequirements(`${notProse}\nThe a MUST x. The b MUST y. The c MUST z.\n`, 'x.md').map(i => i.text)).toEqual(['The a MUST x.', 'The b MUST y.', 'The c MUST z.']);
  });

  it('splits sentences at a full stop, not at an abbreviation, a version number or a code span', () => {
    const text = [
      'The server MUST accept formats, e.g. PNG and JPEG. Dr. Smith said so.',
      'The client MUST send `v1.2. Final` as the version. The proxy MUST pass it on.',
      '',
    ].join('\n');
    expect(parseMarkdownRequirements(text, 'x.md').map(i => [i.line, i.text])).toEqual([
      [1, 'The server MUST accept formats, e.g. PNG and JPEG.'],
      [2, 'The client MUST send `v1.2. Final` as the version.'],
      [2, 'The proxy MUST pass it on.'],
    ]);
  });

  it('long text is cut, a file with many sentences is capped, and CRLF changes nothing', () => {
    const long = parseMarkdownRequirements(`The a MUST x. The b MUST y. The server MUST ${'do this and '.repeat(100)}stop.\n`, 'x.md');
    expect(long.at(-1)!.text).toHaveLength(MARKDOWN_REQUIREMENTS_LIMITS.textChars + 1);
    const many = Array.from({ length: MARKDOWN_REQUIREMENTS_LIMITS.itemsPerFile + 20 }, (_, i) => `- The part ${i} MUST work.`).join('\n');
    expect(parseMarkdownRequirements(many, 'x.md')).toHaveLength(MARKDOWN_REQUIREMENTS_LIMITS.itemsPerFile);
    expect(parseMarkdownRequirements(`\uFEFF${RFC.replaceAll('\n', '\r\n')}`, 'docs/upload.md')).toEqual(parseMarkdownRequirements(RFC, 'docs/upload.md'));
  });
});

describe('Markdown requirements: files', () => {
  it('reads the tracked Markdown files outside the other sources, and writes nothing', async () => {
    const three = (who: string) => `The ${who} MUST a. The ${who} MUST b. The ${who} MUST c.\n`;
    const root = repo({
      'docs/upload.md': RFC,
      'thermostat.md': EARS,
      'README.md': README,
      'src/index.ts': '// The code MUST x. The code MUST y. The code MUST z.\n',
      'openspec/specs/auth/spec.md': `# Auth\n\n### Requirement: Login\n\n${three('openspec')}`,
      'openspec/changes/x/proposal.md': three('proposal'),
      '.specify/memory/constitution.md': three('constitution'),
      'specs/001-a/spec.md': `- **FR-001**: x\n\n${three('feature')}`,
      'specs/001-a/plan.md': three('plan'),
      'specs/overview.md': three('overview'),
      '_bmad/notes.md': three('bmad'),
      '_bmad-output/epic-a/epic-a.md': three('epic'),
      'docs/adr/0001-a.md': three('adr'),
      'docs/decisions/0002-b.md': three('decision'),
      'architecture/decisions/0003-c.md': three('configured'),
      '.openlore/notes.md': three('openlore'),
    });
    writeFileSync(join(root, 'untracked.md'), three('untracked'));
    const before = treeHash(root);
    const read = await readMarkdownRequirements(root, { adrPaths: ['architecture/decisions'] } as never);
    expect(read.paths).toEqual(['docs/upload.md', 'specs/overview.md', 'thermostat.md']);
    expect(read.notRead).toEqual([]);
    expect(read.items.map(i => `${i.file}:${i.line}`)).toEqual([
      'docs/upload.md:7', 'docs/upload.md:7', 'docs/upload.md:10', 'docs/upload.md:11',
      'specs/overview.md:1', 'specs/overview.md:1', 'specs/overview.md:1',
      'thermostat.md:3', 'thermostat.md:4', 'thermostat.md:5', 'thermostat.md:6',
    ]);
    expect(new Set(read.items.map(i => i.id)).size).toBe(read.items.length);
    expect(await markdownRequirementsSource.list(root, { adrPaths: ['architecture/decisions'] } as never)).toEqual(read.items);
    expect(treeHash(root)).toBe(before);
    // Without the `adrPaths` entry that folder is ordinary Markdown.
    expect((await readMarkdownRequirements(root, null)).paths).toContain('architecture/decisions/0003-c.md');
    // A moved OpenSpec root is left to OpenSpec too.
    expect((await readMarkdownRequirements(root, { openspecPath: 'docs' } as never)).paths).not.toContain('docs/upload.md');
  });

  it('is a spec source of its own, named after the sources before it', async () => {
    const root = repo({ 'docs/upload.md': RFC, 'docs/adr/0001-a.md': '# 1. Use a queue\n\n## Decision\n\nWe queue.\n' });
    expect((await detectSpecSources(root, null)).found).toEqual(['adr', 'markdown-requirements']);
    expect((await detectSpecSources(repo({ 'README.md': README }), null)).found).toEqual([]);
  });

  it('with no git repository nothing is tracked: no item and no claim', async () => {
    expect(await readMarkdownRequirements(repo({ 'docs/upload.md': RFC }, false), null)).toEqual({ paths: [], items: [], notRead: [] });
    expect(await readMarkdownRequirements(join(tmpdir(), 'olsrc-mdreq-does-not-exist'), null)).toEqual({ paths: [], items: [], notRead: [] });
  });

  it('a tracked file list that could not be read is said, not read as "none"', async () => {
    const root = repo({ 'docs/upload.md': RFC }, false);
    expect(await readMarkdownRequirements(root, null, { state: 'unavailable' })).toEqual({
      paths: [], items: [], notRead: [{ file: '.', reason: 'the list of tracked files could not be read: Markdown files not searched for requirements' }],
    });
    const partial = await readMarkdownRequirements(root, null, { state: 'listed', files: ['docs/upload.md'], partial: true });
    expect(partial.paths).toEqual(['docs/upload.md']);
    expect(partial.notRead).toEqual([{ file: '.', reason: 'git could not name every tracked file: some Markdown files were not searched' }]);
  });

  it('an edited file is read again, and a file deleted from the work tree gives nothing', async () => {
    const root = repo({ 'docs/upload.md': RFC });
    expect((await readMarkdownRequirements(root, null)).items).toHaveLength(4);
    writeFileSync(join(root, 'docs/upload.md'), 'The a MUST x. The b MUST y. The c MUST z.\n');
    expect((await readMarkdownRequirements(root, null)).items.map(i => i.text)).toEqual(['The a MUST x.', 'The b MUST y.', 'The c MUST z.']);
    rmSync(join(root, 'docs/upload.md'));
    expect(await readMarkdownRequirements(root, null)).toEqual({ paths: [], items: [], notRead: [] });
  });
});

describe('Markdown requirements: untrusted content', () => {
  it.skipIf(process.platform === 'win32')('a symbolic link is never followed: a tracked link, or a folder swapped for a link', async () => {
    const outside = repo({ 'secret.md': 'The Secret MUST a. The Secret MUST b. The Secret MUST c.\n', 'docs/upload.md': 'The Secret MUST d. The Secret MUST e. The Secret MUST f.\n' }, false);
    const root = repo({ 'docs/upload.md': RFC, 'thermostat.md': EARS });
    // A link that git tracks: git holds the link, not the text behind it.
    symlinkSync(join(outside, 'secret.md'), join(root, 'linked.md'));
    git(root, ['add', '-A']);
    const first = await readMarkdownRequirements(root, null);
    expect(first.paths).toEqual(['docs/upload.md', 'thermostat.md']);
    expect(first.notRead).toEqual([]);
    // The tracked folder is replaced by a link to a folder outside with a file of the same name.
    rmSync(join(root, 'docs'), { recursive: true });
    symlinkSync(join(outside, 'docs'), join(root, 'docs'));
    const second = await readMarkdownRequirements(root, null);
    expect(second.paths).toEqual(['thermostat.md']);
    expect(JSON.stringify([first, second])).not.toContain('Secret');
  });

  it('a path that climbs out of the repository is never opened', async () => {
    const outside = repo({ 'secret.md': 'The Secret MUST a. The Secret MUST b. The Secret MUST c.\n' }, false);
    const root = repo({ 'docs/upload.md': RFC }, false);
    const name = outside.slice(outside.lastIndexOf('/') + 1);
    const read = await readMarkdownRequirements(root, null, { state: 'listed', files: [`../${name}/secret.md`, `docs/../../${name}/secret.md`, join(outside, 'secret.md'), 'docs/upload.md'], partial: false });
    expect(read.paths).toEqual(['docs/upload.md']);
    expect(JSON.stringify(read)).not.toContain('Secret');
  });

  it('an oversized, binary, or non-UTF-8 file is counted by reason and not read; the others still are', async () => {
    const root = repo({
      'a-huge.md': `The a MUST x.\n${'x'.repeat(MARKDOWN_REQUIREMENTS_LIMITS.fileBytes)}`,
      'b-binary.md': Buffer.concat([Buffer.from('The a MUST x. The b MUST y. The c MUST z.\n'), Buffer.from([0, 1, 0])]),
      'c-binary.md': Buffer.from([0x23, 0, 0]),
      'd-latin1.md': Buffer.from([0x23, 0x20, 0xe9, 0xff, 0x0a]),
      'docs/upload.md': RFC,
    });
    const read = await readMarkdownRequirements(root, null);
    expect(read.paths).toEqual(['docs/upload.md']);
    expect(read.notRead).toEqual([
      { file: 'a-huge.md', reason: `larger than ${MARKDOWN_REQUIREMENTS_LIMITS.fileBytes} bytes: not read` },
      { file: 'b-binary.md', reason: 'binary content (NUL byte): not read (2 files, this one first)' },
      { file: 'd-latin1.md', reason: 'not UTF-8 text' },
    ]);
  });

  it('reads the first 2,000 of thousands of Markdown files in path order and counts the rest', async () => {
    const files: Record<string, string> = {};
    const total = MARKDOWN_REQUIREMENTS_LIMITS.files + 300;
    for (let i = 0; i < total; i++) files[`docs/${String(i).padStart(5, '0')}.md`] = `The part ${i} MUST a. The part ${i} MUST b. The part ${i} MUST c.\n`;
    const root = repo(files);
    const read = await readMarkdownRequirements(root, null, undefined, 600_000);
    expect(read.paths).toHaveLength(MARKDOWN_REQUIREMENTS_LIMITS.files);
    expect(read.paths.at(-1)).toBe('docs/01999.md');
    expect(read.notRead).toEqual([{ file: 'docs/02000.md', reason: `more than ${MARKDOWN_REQUIREMENTS_LIMITS.files} Markdown files: 300 not read, from this one on` }]);
    expect(await readMarkdownRequirements(root, null, undefined, 600_000)).toEqual(read);
    const cut = await readMarkdownRequirements(root, null, undefined, -1);
    expect(cut.paths).toHaveLength(50);
    expect(cut.notRead).toEqual([{ file: 'docs/00050.md', reason: `time budget of -1 ms reached: ${total - 50} not read, from this one on` }]);
  }, 180_000);

  it('hostile text parses in linear time and stays text', () => {
    const size = 256 * 1024;
    const hostile = [
      'MUST '.repeat(size / 5),
      `The a ${'IF '.repeat(size / 3)} shall`,
      `${'WHEN the '.repeat(size / 9)}`,
      '`'.repeat(size),
      `${'` `` '.repeat(size / 5)}`,
      `${'"MUST '.repeat(size / 6)}`,
      `${'a. B'.repeat(size / 4)} MUST`,
      `${'. '.repeat(size / 2)}`,
      `${'- The a MUST b.\n'.repeat(size / 16)}`,
      `The server MUST ${'x'.repeat(size)}`,
      `${'The server MUST reply.'.repeat(size / 22)}`,
    ];
    const started = Date.now();
    for (const text of hostile) {
      for (const item of parseMarkdownRequirements(text, 'x.md')) expect(item.text.length).toBeLessThanOrEqual(MARKDOWN_REQUIREMENTS_LIMITS.textChars + 1);
    }
    expect(Date.now() - started).toBeLessThan(20_000);
    const inert = 'The a MUST $(rm -rf /). The b MUST <script>alert(1)</script>. The c MUST \u001b[31mred.\n';
    expect(parseMarkdownRequirements(inert, 'x.md').map(i => i.text)).toEqual(['The a MUST $(rm -rf /).', 'The b MUST <script>alert(1)</script>.', 'The c MUST \u001b[31mred.']);
  });
});

describe('hostile text stays linear', () => {
  it('a block of quotation marks that never close', () => {
    // Two lines of the longest length that is read: the blocks of a 1 MB README.
    const line = '“'.repeat(7_999);
    const t = performance.now();
    parseMarkdownRequirements(`The key words "MUST" are to be interpreted as described in RFC 2119.\n\n${`${line}\n${line}\n\n`.repeat(21)}`, 'README.md');
    expect(performance.now() - t).toBeLessThan(6_000);
  });
});
