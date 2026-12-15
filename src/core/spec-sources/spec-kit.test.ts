import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { SPEC_KIT_LIMITS, parseSpecKitSpec, parseSpecKitTasks, readSpecKit, specKitSource } from './spec-kit.js';
import { clearParsedCache } from './bounded-reader.js';
import { detectSpecSources, listSpecItems } from './index.js';

const dirs: string[] = [];
beforeEach(() => clearParsedCache());
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
function repo(files: Record<string, string | Buffer> = {}): string {
  const root = mkdtempSync(join(tmpdir(), 'olsrc-speckit-'));
  dirs.push(root);
  for (const [rel, c] of Object.entries(files)) { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), c); }
  return root;
}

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

// The shapes of `templates/spec-template.md` and `templates/tasks-template.md` at spec-kit v1.5.0,
// filled in the way the commands fill them.
const SPEC = [
  '# Feature Specification: Photo albums',                                                   // 1
  '',
  '**Feature Branch**: `001-photo-albums`',
  '',
  '## User Scenarios & Testing *(mandatory)*',                                               // 5
  '',
  '### User Story 1 - Create an album (Priority: P1)',                                       // 7
  '',
  'A user groups photos into an album.',
  '',
  '**Acceptance Scenarios**:',
  '',
  '1. **Given** a signed-in user, **When** they create an album, **Then** it is listed first', // 13
  '2. **Given** an album, **When** they add a photo, **Then** the photo count is 1',           // 14
  '',
  '---',
  '',
  '### User Story 2 - Reorder albums (Priority: P2)',                                        // 18
  '',
  '1. **Given** two albums, **When** the user drags one, **Then** the order is saved',       // 20
  '',
  '### Edge Cases',                                                                          // 22
  '',
  '- What happens when an album is empty?',
  '1. **Given** no user story above, **When** listed, **Then** it has no story id',          // 25
  '',
  '## Requirements *(mandatory)*',
  '',
  '### Functional Requirements',
  '',
  '- **FR-001**: System MUST let a user create an album',                                    // 31
  '- **FR-002**: System MUST keep photos in upload order [NEEDS CLARIFICATION: per album?]', // 32
  '- **FR-003:** Users MUST be able to rename an album',                                     // 33
  '',
  '### Measurable Outcomes',
  '',
  '- **SC-001**: Users create an album in under 30 seconds',
  '',
].join('\n');

const TASKS = [
  '# Tasks: Photo albums',                                   // 1
  '',
  '## Phase 1: Setup',
  '',
  '- [ ] T001 Create project structure',                     // 5
  '- [x] T002 [P] Configure linting',                        // 6
  '- [X] T003 [P] [US1] Create Album model in src/album.ts', // 7
  '- [ ] Write the release note',                            // 8
  '- T004 not a checkbox',
  '',
].join('\n');

describe('Spec Kit source: shapes', () => {
  it('lists FR lines as requirements and Given/When/Then lines as scenarios, each with its line', () => {
    const { items, dropped, openspec } = parseSpecKitSpec(SPEC, 'specs/001-photo-albums/spec.md', 'specs/001-photo-albums');
    expect(openspec).toBeUndefined();
    expect(dropped).toBe(0);
    expect(items).toEqual([
      { id: 'spec-kit:specs/001-photo-albums/US1/scenario-1', text: 'Given a signed-in user, When they create an album, Then it is listed first', file: 'specs/001-photo-albums/spec.md', line: 13, kind: 'scenario' },
      { id: 'spec-kit:specs/001-photo-albums/US1/scenario-2', text: 'Given an album, When they add a photo, Then the photo count is 1', file: 'specs/001-photo-albums/spec.md', line: 14, kind: 'scenario' },
      { id: 'spec-kit:specs/001-photo-albums/US2/scenario-1', text: 'Given two albums, When the user drags one, Then the order is saved', file: 'specs/001-photo-albums/spec.md', line: 20, kind: 'scenario' },
      { id: 'spec-kit:specs/001-photo-albums/scenario-1', text: 'Given no user story above, When listed, Then it has no story id', file: 'specs/001-photo-albums/spec.md', line: 25, kind: 'scenario' },
      { id: 'spec-kit:specs/001-photo-albums/FR-001', text: 'FR-001: System MUST let a user create an album', file: 'specs/001-photo-albums/spec.md', line: 31, kind: 'requirement' },
      { id: 'spec-kit:specs/001-photo-albums/FR-002', text: 'FR-002: System MUST keep photos in upload order [NEEDS CLARIFICATION: per album?]', file: 'specs/001-photo-albums/spec.md', line: 32, kind: 'requirement' },
      { id: 'spec-kit:specs/001-photo-albums/FR-003', text: 'FR-003: Users MUST be able to rename an album', file: 'specs/001-photo-albums/spec.md', line: 33, kind: 'requirement' },
    ]);
    // Every item's line holds its text in the file: the line number is not a guess.
    const lines = SPEC.split('\n');
    for (const item of items) expect(lines[item.line - 1].replaceAll('**', '')).toContain(item.text.replace(/^FR-\d+: /, ''));
  });

  it('lists every checkbox of tasks.md as a task, with its box as written', () => {
    expect(parseSpecKitTasks(TASKS, 'specs/001-photo-albums/tasks.md', 'specs/001-photo-albums').items).toEqual([
      { id: 'spec-kit:specs/001-photo-albums/T001', text: '[ ] T001 Create project structure', file: 'specs/001-photo-albums/tasks.md', line: 5, kind: 'task' },
      { id: 'spec-kit:specs/001-photo-albums/T002', text: '[x] T002 [P] Configure linting', file: 'specs/001-photo-albums/tasks.md', line: 6, kind: 'task' },
      { id: 'spec-kit:specs/001-photo-albums/T003', text: '[x] T003 [P] [US1] Create Album model in src/album.ts', file: 'specs/001-photo-albums/tasks.md', line: 7, kind: 'task' },
      { id: 'spec-kit:specs/001-photo-albums/task-4', text: '[ ] Write the release note', file: 'specs/001-photo-albums/tasks.md', line: 8, kind: 'task' },
    ]);
  });

  it('a line that is not exactly one of the shapes gives no item', () => {
    const not = [
      '- fr-001: lower-case id',
      '- **FR-**: no number',
      '- **FR-001** no colon after the id',
      '- **FR-001**:',
      '- **FR-1234567**: id too long',
      '- **XFR-001**: another id',
      'FR-001: not a list item',
      '### FR-001: a heading',
      '1. **FR-009**: a numbered item is not a requirement line',
      '1. **Given** a state only',
      '1. **Given** a state, **Then** no When',
      '1. **Given** a state, **Then** an outcome, **When** in the wrong order',
      '- **Given** a bullet, **When** not numbered, **Then** not a scenario',
      '1. given lower case, When x, Then y',
      '```',
      '- **FR-002**: inside a code fence',
      '1. **Given** a, **When** b, **Then** c',
      '```',
      '<!--',
      '- **FR-003**: inside a comment',
      '-->',
    ].join('\n');
    expect(parseSpecKitSpec(not, 's.md', 'specs/x').items).toEqual([]);
    expect(parseSpecKitTasks('- [] no space in the box\n- [y] other mark\n- [ ]\n[ ] T001 not a list item\n1. [ ] T002 numbered\n```\n- [ ] T003 fenced\n```\n', 't.md', 'specs/x').items).toEqual([]);
  });

  it('a spec with a `### Requirement:` heading is an OpenSpec spec and gives nothing', () => {
    expect(parseSpecKitSpec('# Auth\n\n### Requirement: Login\n\n- **FR-001**: System MUST x\n', 's.md', 'specs/auth')).toEqual({ items: [], dropped: 0, openspec: true });
  });

  it('two items with one id in a file keep two ids; CRLF and a byte-order mark change nothing', () => {
    const twice = parseSpecKitSpec('- **FR-001**: one\n- **FR-001**: two\n', 's.md', 'specs/x').items;
    expect(twice.map(i => i.id)).toEqual(['spec-kit:specs/x/FR-001', 'spec-kit:specs/x/FR-001#2']);
    const crlf = parseSpecKitSpec(`\uFEFF${SPEC.replaceAll('\n', '\r\n')}`, 'specs/001-photo-albums/spec.md', 'specs/001-photo-albums').items;
    expect(crlf).toEqual(parseSpecKitSpec(SPEC, 'specs/001-photo-albums/spec.md', 'specs/001-photo-albums').items);
  });

  it('long text is cut and marked, and a file with too many items says how many it dropped', () => {
    const long = parseSpecKitSpec(`- **FR-001**: ${'x'.repeat(5_000)}\n`, 's.md', 'specs/x').items[0];
    expect(long.text).toHaveLength(SPEC_KIT_LIMITS.textChars + 1);
    expect(long.text.endsWith('…')).toBe(true);
    const many = Array.from({ length: SPEC_KIT_LIMITS.itemsPerFile + 7 }, (_, i) => `- **FR-${i}**: r`).join('\n');
    const parsed = parseSpecKitSpec(many, 's.md', 'specs/x');
    expect(parsed.items).toHaveLength(SPEC_KIT_LIMITS.itemsPerFile);
    expect(parsed.dropped).toBe(7);
  });
});

describe('Spec Kit source: detection', () => {
  it('`.specify/` plus `specs/001-x/spec.md` is Spec Kit, not OpenSpec, and nothing is written', async () => {
    const root = repo({ '.specify/memory/constitution.md': '# Constitution\n', 'specs/001-photo-albums/spec.md': SPEC, 'specs/001-photo-albums/tasks.md': TASKS, 'specs/001-photo-albums/plan.md': '# Plan\n\n- **FR-900**: plan.md is not read\n' });
    const before = treeHash(root);
    const read = await readSpecKit(root);
    expect(read.paths).toEqual(['.specify', 'specs/001-photo-albums']);
    expect(read.notRead).toEqual([]);
    expect(read.items).toHaveLength(11);
    expect(read.items.map(i => i.kind)).toEqual([...Array(4).fill('scenario'), ...Array(3).fill('requirement'), ...Array(4).fill('task')]);
    expect(JSON.stringify(read.items)).not.toContain('FR-900');
    expect((await detectSpecSources(root, null)).found).toEqual(['spec-kit']);
    expect(await specKitSource.list(root, null)).toEqual(read.items);
    expect((await listSpecItems(root, null)).filter(i => i.id.startsWith('spec-kit:'))).toEqual(read.items);
    expect(treeHash(root)).toBe(before);
  });

  it('a repository with both `openspec/` and `.specify/` reports both, in order', async () => {
    const root = repo({ '.specify/init-options.json': '{}', 'specs/001-photo-albums/spec.md': SPEC, 'openspec/specs/auth/spec.md': '# Auth\n\n### Requirement: Login\n\nThe system SHALL log in.\n' });
    expect((await detectSpecSources(root, null)).found).toEqual(['openspec', 'spec-kit']);
  });

  it('without `.specify/`, a `specs/<feature>/spec.md` with an FR line is Spec Kit; one without is not', async () => {
    const withFr = repo({ 'specs/002-search/spec.md': '# Search\n\n- **FR-001**: System MUST search\n', 'specs/002-search/tasks.md': '- [ ] T001 Index\n', 'specs/notes/spec.md': '# Notes\n\nNo requirement here.\n', 'specs/notes/tasks.md': '- [ ] T009 not a feature\n' });
    const read = await readSpecKit(withFr);
    expect(read.paths).toEqual(['specs/002-search']);
    expect(read.items.map(i => i.id)).toEqual(['spec-kit:specs/002-search/FR-001', 'spec-kit:specs/002-search/T001']);
    expect((await detectSpecSources(withFr, null)).found).toEqual(['spec-kit']);

    const plain = repo({ 'specs/notes/spec.md': '# Notes\n\nNo requirement here.\n', 'specs/notes/tasks.md': '- [ ] T009 x\n' });
    expect(await readSpecKit(plain)).toEqual({ paths: [], items: [], notRead: [] });
    expect((await detectSpecSources(plain, null)).found).toEqual([]);
  });

  it('a bare `specs/` in OpenSpec format is OpenSpec, and Spec Kit claims none of it', async () => {
    const root = repo({ 'specs/auth/spec.md': '# Auth\n\n### Requirement: Login\n\n- **FR-001**: System MUST log in\n', 'specs/auth/tasks.md': '- [ ] T001 x\n' });
    expect(await readSpecKit(root)).toEqual({ paths: [], items: [], notRead: [] });
    expect((await detectSpecSources(root, null)).found).toEqual(['openspec']);
  });

  it('`.specify/` with no feature yet is a found source with no item; no layout at all is absent', async () => {
    expect(await readSpecKit(repo({ '.specify/memory/constitution.md': '# C\n' }))).toEqual({ paths: ['.specify'], items: [], notRead: [] });
    expect(await readSpecKit(repo({ 'README.md': '- **FR-001**: not in specs/\n' }))).toEqual({ paths: [], items: [], notRead: [] });
    expect(await readSpecKit(join(tmpdir(), 'olsrc-speckit-does-not-exist'))).toEqual({ paths: [], items: [], notRead: [] });
  });

  it('an edited file is read again: the cache never serves text the file no longer has', async () => {
    const root = repo({ '.specify/x': '', 'specs/001-a/spec.md': '- **FR-001**: System MUST do the first thing\n' });
    expect((await readSpecKit(root)).items.map(i => i.text)).toEqual(['FR-001: System MUST do the first thing']);
    expect((await readSpecKit(root)).items.map(i => i.text)).toEqual(['FR-001: System MUST do the first thing']);
    // Same length, and the same modification time put back: only the change time can tell.
    const path = join(root, 'specs/001-a/spec.md');
    const { atime, mtime } = lstatSync(path);
    writeFileSync(path, '- **FR-001**: System MUST do the other thing\n');
    utimesSync(path, atime, mtime);
    expect((await readSpecKit(root)).items.map(i => i.text)).toEqual(['FR-001: System MUST do the other thing']);
    rmSync(path);
    expect((await readSpecKit(root)).items).toEqual([]);
  });
});

describe('Spec Kit source: untrusted content', () => {
  it.skipIf(process.platform === 'win32')('a symbolic link is never followed: a linked file, feature folder, `specs` folder, or marker', async () => {
    const outside = repo({ 'spec.md': '- **FR-001**: Secret outside the repository\n', 'feature/spec.md': '- **FR-002**: Secret feature outside\n' });
    const root = repo({ '.specify/x': '', 'specs/001-a/spec.md': '- **FR-001**: System MUST stay inside\n', 'specs/002-linked-file/tasks.md': '- [ ] T001 real task\n' });
    symlinkSync(join(outside, 'spec.md'), join(root, 'specs/002-linked-file/spec.md'));
    symlinkSync(join(outside, 'feature'), join(root, 'specs/003-linked-folder'));
    const read = await readSpecKit(root);
    expect(read.items.map(i => i.id)).toEqual(['spec-kit:specs/001-a/FR-001', 'spec-kit:specs/002-linked-file/T001']);
    expect(read.notRead).toEqual([
      { file: 'specs/002-linked-file/spec.md', reason: 'symbolic link: not followed' },
      { file: 'specs/003-linked-folder', reason: 'symbolic link: not followed' },
    ]);
    expect(JSON.stringify(read)).not.toContain('Secret');

    const linkedSpecs = repo({ '.specify/x': '' });
    symlinkSync(join(outside, 'feature'), join(linkedSpecs, 'specs'));
    expect(await readSpecKit(linkedSpecs)).toEqual({ paths: ['.specify'], items: [], notRead: [{ file: 'specs', reason: 'symbolic link: not followed' }] });

    // A linked marker is not a marker, and without one a linked `specs` is not a claim at all.
    const linkedMarker = repo({ 'specs/001-a/spec.md': '# No FR line\n' });
    symlinkSync(outside, join(linkedMarker, '.specify'));
    expect(await readSpecKit(linkedMarker)).toEqual({ paths: [], items: [], notRead: [] });
  });

  it('an oversized, binary, or non-UTF-8 file is named and not read; the others still are', async () => {
    const root = repo({
      '.specify/x': '',
      'specs/001-ok/spec.md': '- **FR-001**: System MUST work\n',
      'specs/002-huge/spec.md': `- **FR-001**: x\n${'x'.repeat(SPEC_KIT_LIMITS.fileBytes)}`,
      'specs/003-binary/spec.md': Buffer.concat([Buffer.from('- **FR-001**: b\n'), Buffer.from([0, 1, 0])]),
      'specs/004-latin1/tasks.md': Buffer.from([0x2d, 0x20, 0x5b, 0x20, 0x5d, 0x20, 0xe9, 0xff, 0x0a]),
    });
    const read = await readSpecKit(root);
    expect(read.items.map(i => i.id)).toEqual(['spec-kit:specs/001-ok/FR-001']);
    expect(read.notRead).toEqual([
      { file: 'specs/002-huge/spec.md', reason: `larger than ${SPEC_KIT_LIMITS.fileBytes} bytes: not read` },
      { file: 'specs/003-binary/spec.md', reason: 'binary content (NUL byte): not read' },
      { file: 'specs/004-latin1/tasks.md', reason: 'not UTF-8 text' },
    ]);
    expect(read.paths).toEqual(['.specify', 'specs/001-ok', 'specs/002-huge', 'specs/003-binary', 'specs/004-latin1']);
  });

  it('reads the first 1,000 files of thousands in path order and counts the rest', async () => {
    const root = repo({ '.specify/x': '' });
    const features = 700;
    for (let i = 0; i < features; i++) {
      const dir = join(root, 'specs', `${String(i).padStart(4, '0')}-f`);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'spec.md'), `- **FR-001**: System MUST do thing ${i}\n`);
      writeFileSync(join(dir, 'tasks.md'), `- [ ] T001 Do thing ${i}\n`);
    }
    const read = await readSpecKit(root, 600_000);
    expect(read.items).toHaveLength(SPEC_KIT_LIMITS.files);
    expect(read.items[0].id).toBe('spec-kit:specs/0000-f/FR-001');
    expect(read.items.at(-1)!.id).toBe('spec-kit:specs/0499-f/T001');
    expect(read.notRead).toEqual([{ file: 'specs/0500-f/spec.md', reason: `more than ${SPEC_KIT_LIMITS.files} Spec Kit files: ${features * 2 - SPEC_KIT_LIMITS.files} not read, from this one on` }]);
    // The same call again is answered from the cache, with the same result.
    expect(await readSpecKit(root, 600_000)).toEqual(read);
    // Out of time: the first 50 files are still read, and the cut is named.
    const cut = await readSpecKit(root, -1);
    expect(cut.items).toHaveLength(50);
    // The walk stops too: the folders it did not open are counted, not opened one by one.
    expect(cut.notRead).toEqual([
      { file: 'specs/0050-f', reason: `time budget of -1 ms reached: ${features - 50} folders not opened, from this one on` },
      { file: 'specs/0025-f/spec.md', reason: 'time budget of -1 ms reached: 50 not read, from this one on' },
    ]);
  }, 120_000);

  it('hostile text parses in linear time and stays text', () => {
    const size = SPEC_KIT_LIMITS.fileBytes;
    const hostile = [
      '- **FR-'.repeat(size / 8),
      `- **FR-001**: ${'**'.repeat(size / 2)}`,
      `1. **Given** ${' When '.repeat(size / 6)}`,
      `1. **Given** ${'x, **When** '.repeat(size / 12)}`,
      `- [ ] ${'[P] '.repeat(size / 4)}`,
      `${'- '.repeat(size / 2)}`,
      `- **FR-${'9'.repeat(size)}**: x`,
      `${'#'.repeat(size)}\n`.repeat(2),
      `- **FR-001**: $(rm -rf /) \`id\` <script>alert(1)</script> \u001b[31mred`,
    ];
    const started = Date.now();
    for (const text of hostile) {
      const spec = parseSpecKitSpec(text, 's.md', 'specs/x');
      const tasks = parseSpecKitTasks(text, 't.md', 'specs/x');
      for (const item of [...spec.items, ...tasks.items]) expect(item.text.length).toBeLessThanOrEqual(SPEC_KIT_LIMITS.textChars + 1);
    }
    expect(Date.now() - started).toBeLessThan(20_000);
    expect(parseSpecKitSpec(hostile.at(-1)!, 's.md', 'specs/x').items[0].text).toBe('FR-001: $(rm -rf /) `id` <script>alert(1)</script> \u001b[31mred');
  });
});
