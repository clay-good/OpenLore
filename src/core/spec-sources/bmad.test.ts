import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { BMAD_LIMITS, bmadFileKind, bmadRequirementId, bmadSource, parseBmadFile, readBmad } from './bmad.js';
import { clearParsedCache } from './bounded-reader.js';
import { detectSpecSources, listSpecItems } from './index.js';

const dirs: string[] = [];
beforeEach(() => clearParsedCache());
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
function repo(files: Record<string, string | Buffer> = {}): string {
  const root = mkdtempSync(join(tmpdir(), 'olsrc-bmad-'));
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

// The layout of BMAD-METHOD v7.2.1 (`docs/reference/ticket-tree.md`): an initiative with its PRD
// and architecture spine, one epic with its PRD and technical design, and the epic's tickets.
const INITIATIVE = '_bmad-output/initiative-check-in';
const EPIC = `${INITIATIVE}/tickets/epic-door-check-in`;

const PRD = [
  '---',                                                                       // 1
  'title: "Check-in PRD"',
  'template: prd-epic',
  'covers: [R9]',
  '---',                                                                       // 5
  '',
  '# Check-in PRD',
  '',
  '## Requirements',                                                           // 9
  '',
  '- **E01-FR-01**: Visitor can check in at the door tablet.',                 // 11
  '- **E01-FR-02**: Visitor can see the bookings of the day.',                 // 12
  '- See E01-FR-01 for the tablet.',
  '',
  '## Instrumentation',
  '',
  '- **E01-FR-09**: outside the Requirements section, so not listed',
  '',
].join('\n');

const EPIC_FILE = [
  '---',
  'type: epic',
  'covers: [CAP-01]',
  '---',
  '',
  '# Door check-in',                                                                                           // 6
  '',
  '## Invariants',
  '',
  '- INV-1 — Tablet pairing: The kiosk service shall bind each tablet to one room.',
  '',
  '## Requirements',                                                                                           // 12
  '',
  '- E01-REQ-01 (OKR-1) — Door check-in: WHEN a visitor taps check-in, the kiosk service shall record attendance.', // 14
  '- **E01-REQ-02 — Daily schedule:** WHILE a tablet stays paired, the kiosk display shall list the bookings.',     // 15
  '',
  '## Done when',
  '',
  '- Every tablet is paired.',
  '',
].join('\n');

const ARCH = [
  '---',
  'template: arch-epic',
  '---',
  '# Check-in Tech Design',
  '',
  '## Invariants and decisions',
  '',
  '### AD-1 — Server-side attendance authority',                    // 8
  '',
  '- **Binds:** `E01-REQ-01`',
  '- **Rule:** The kiosk service records attendance, not the tablet.',
  '',
  '## AD-2 — Outbox idempotency key',                               // 13
  '',
  '### AD-x — not a decision id',
  '### Addendum',
  '#### AD-3 — a level-4 heading is not a decision block',
  '',
].join('\n');

const STORY = [
  '---',
  'id: 1',
  'type: story',
  'covers: [E01-REQ-01]',
  'refined: true',
  '---',
  '',
  '# Check in at the door',
  '',
  '## Requirements',                                                                                      // 10
  '',
  '- E01-REQ-01 (OKR-1): WHEN a visitor taps check-in, the kiosk service shall record attendance.',       // 12
  '- E01-REQ-03: IF the tablet is not paired, THEN the kiosk service shall show the pairing screen.',     // 13
  '',
  '## Verification',
  '',
  '| ID | Input | Expected |',
  '| --- | --- | --- |',
  '| E01-REQ-01 | tap | attendance recorded |',
  '',
  'Verify: Tap check-in on a paired tablet and see the booking marked attended.',                         // 21
  '',
  '## Notes',
  '',
  '- [ ] Ask facilities for the tablet list',                                                             // 25
  '- [x] Confirm the 15 minute window',                                                                   // 26
  '',
].join('\n');

const LEGACY_STORY = [
  '# Generate PDF invoice',
  '',
  '## Acceptance Criteria',
  '',
  '1. **Generate invoice PDF** (R1 / E01-FR-01)',   // 5
  '   **Given** an active paid workspace',
  '   **When** the billing close job runs',
  '   **Then** a matching PDF invoice is stored',
  '2. R2: The invoice total equals the ledger.',     // 9
  '',
].join('\n');

function bmadRepo(extra: Record<string, string | Buffer> = {}): string {
  return repo({
    '_bmad/config.toml': '[core]\n',
    '_bmad/method/scripts/tickets.py': '# script\n',
    [`${INITIATIVE}/initiative-check-in.md`]: '# Check-in\n\n## Capabilities\n\n- **CAP-01 — Door check-in:** People check in at the door.\n',
    [`${INITIATIVE}/prd-check-in/prd-check-in.md`]: PRD,
    [`${INITIATIVE}/arch-spine-check-in/arch-spine-check-in.md`]: ARCH,
    [`${EPIC}/epic-door-check-in.md`]: EPIC_FILE,
    [`${EPIC}/epic-door-check-in-retrospective.md`]: '## Requirements\n\n- E01-REQ-77: a retrospective is not read\n',
    [`${EPIC}/tickets/tickets.toml`]: '[[entry]]\nid = 1\n',
    [`${EPIC}/tickets/story-check-in-at-the-door.md`]: STORY,
    [`${EPIC}/tickets/story-check-in-at-the-door-plan.md`]: '- [ ] a build plan is local and is not read\n',
    '_bmad-output/backlog/bug-invoice.md': LEGACY_STORY,
    ...extra,
  });
}

describe('BMAD source: shapes', () => {
  it('names each file by what it holds, and does not read plans, retrospectives or other files', () => {
    expect(['prd-x.md', 'epic-x.md', 'initiative-x.md', 'program-x.md'].map(bmadFileKind)).toEqual(Array(4).fill('requirements'));
    expect(['arch-spine-x.md', 'arch-epic-x.md'].map(bmadFileKind)).toEqual(['architecture', 'architecture']);
    expect(['story-x.md', 'bug-x.md', 'spike-x.md'].map(bmadFileKind)).toEqual(Array(3).fill('ticket'));
    expect(['story-x-plan.md', 'epic-x-retrospective.md', 'DESIGN.md', 'EXPERIENCE.md', '.memlog.md', 'tickets.toml', 'prd-x.txt', 'story.md'].map(bmadFileKind)).toEqual(Array(8).fill(null));
  });

  it('reads a requirement id only as a whole id', () => {
    expect(['E01-REQ-02: x', 'E1-FR-2 — x', 'REQ-07: x', 'CAP-3 — x', 'FR-12: x', 'FR12: x', 'R4: x'].map(bmadRequirementId)).toEqual(['E01-REQ-02', 'E1-FR-2', 'REQ-07', 'CAP-3', 'FR-12', 'FR12', 'R4']);
    expect(['R2D2 units', 'REQ-1a: x', 'E01-REQ: x', 'E-REQ-01', 'REQUIREMENT', 'FRAME 1', 'r4: lower', 'INV-1 — x', 'OKR-1', 'AD-1', 'CAPS-1', 'E01-REQ-1234567'].map(bmadRequirementId)).toEqual(Array(12).fill(null));
  });

  it('lists PRD and epic requirement lines as requirements, each with its line', () => {
    expect(parseBmadFile(PRD, 'p/prd-check-in.md', 'requirements').items).toEqual([
      { id: 'bmad:p/prd-check-in/E01-FR-01', text: 'E01-FR-01: Visitor can check in at the door tablet.', file: 'p/prd-check-in.md', line: 11, kind: 'requirement' },
      { id: 'bmad:p/prd-check-in/E01-FR-02', text: 'E01-FR-02: Visitor can see the bookings of the day.', file: 'p/prd-check-in.md', line: 12, kind: 'requirement' },
    ]);
    expect(parseBmadFile(EPIC_FILE, 'e/epic-door-check-in.md', 'requirements').items).toEqual([
      { id: 'bmad:e/epic-door-check-in/E01-REQ-01', text: 'E01-REQ-01 (OKR-1) — Door check-in: WHEN a visitor taps check-in, the kiosk service shall record attendance.', file: 'e/epic-door-check-in.md', line: 14, kind: 'requirement' },
      { id: 'bmad:e/epic-door-check-in/E01-REQ-02', text: 'E01-REQ-02 — Daily schedule: WHILE a tablet stays paired, the kiosk display shall list the bookings.', file: 'e/epic-door-check-in.md', line: 15, kind: 'requirement' },
    ]);
  });

  it('lists `AD-n` headings of an architecture file as decisions', () => {
    expect(parseBmadFile(ARCH, 'a/arch-spine-check-in.md', 'architecture').items).toEqual([
      { id: 'bmad:a/arch-spine-check-in/AD-1', text: 'AD-1 — Server-side attendance authority', file: 'a/arch-spine-check-in.md', line: 8, kind: 'decision' },
      { id: 'bmad:a/arch-spine-check-in/AD-2', text: 'AD-2 — Outbox idempotency key', file: 'a/arch-spine-check-in.md', line: 13, kind: 'decision' },
    ]);
  });

  it('lists a story\'s acceptance criteria, its `Verify:` line and its checkboxes as tasks', () => {
    expect(parseBmadFile(STORY, 't/story-check-in.md', 'ticket').items).toEqual([
      { id: 'bmad:t/story-check-in/E01-REQ-01', text: 'E01-REQ-01 (OKR-1): WHEN a visitor taps check-in, the kiosk service shall record attendance.', file: 't/story-check-in.md', line: 12, kind: 'task' },
      { id: 'bmad:t/story-check-in/E01-REQ-03', text: 'E01-REQ-03: IF the tablet is not paired, THEN the kiosk service shall show the pairing screen.', file: 't/story-check-in.md', line: 13, kind: 'task' },
      { id: 'bmad:t/story-check-in/verify-1', text: 'Verify: Tap check-in on a paired tablet and see the booking marked attended.', file: 't/story-check-in.md', line: 21, kind: 'task' },
      { id: 'bmad:t/story-check-in/task-2', text: '[ ] Ask facilities for the tablet list', file: 't/story-check-in.md', line: 25, kind: 'task' },
      { id: 'bmad:t/story-check-in/task-3', text: '[x] Confirm the 15 minute window', file: 't/story-check-in.md', line: 26, kind: 'task' },
    ]);
    // The older numbered criteria: the first line of each, as written. The lines below it are not joined.
    expect(parseBmadFile(LEGACY_STORY, 'b/bug-invoice.md', 'ticket').items).toEqual([
      { id: 'bmad:b/bug-invoice/criterion-1', text: 'Generate invoice PDF (R1 / E01-FR-01)', file: 'b/bug-invoice.md', line: 5, kind: 'task' },
      { id: 'bmad:b/bug-invoice/R2', text: 'R2: The invoice total equals the ledger.', file: 'b/bug-invoice.md', line: 9, kind: 'task' },
    ]);
  });

  it('a line that is not exactly one of the shapes gives no item', () => {
    const not = [
      '## Requirements',
      '',
      'E01-REQ-01: not a list item',
      '- E01-REQ-01',
      '- E01-REQ-01 is cited here without a colon or a dash',
      '- e01-req-01: lower-case id',
      '- Covers E01-REQ-01: the id is not first',
      '- E01-REQ-01 (an unclosed group: x',
      '```',
      '- E01-REQ-02: inside a code fence',
      '```',
      '<!-- - E01-REQ-03: inside a comment -->',
      '### Requirements of another kind',
      '## Notes',
      '- E01-REQ-04: under a section that is not Requirements',
      '1. A numbered note is not an acceptance criterion',
    ].join('\n');
    expect(parseBmadFile(not, 'x/epic-x.md', 'requirements').items).toEqual([]);
    expect(parseBmadFile(not, 'x/story-x.md', 'ticket').items).toEqual([]);
    expect(parseBmadFile('# AD-1 — a title, not a decision block\n\n## AD-2\n\n## AD-3 no dash\n\n- AD-4 — a list item\n', 'x/arch-x.md', 'architecture').items).toEqual([]);
    // Front matter is metadata, whatever it looks like.
    expect(parseBmadFile('---\n## Requirements\n- E01-REQ-01: in front matter\n---\n', 'x/epic-x.md', 'requirements').items).toEqual([]);
  });

  it('two items with one id keep two ids; long text is cut; too many items are counted', () => {
    const twice = parseBmadFile('## Requirements\n- REQ-01: one\n- REQ-01: two\n', 'x/epic-x.md', 'requirements').items;
    expect(twice.map(i => i.id)).toEqual(['bmad:x/epic-x/REQ-01', 'bmad:x/epic-x/REQ-01#2']);
    const long = parseBmadFile(`## Requirements\n- REQ-01: ${'x'.repeat(5_000)}\n`, 'x/epic-x.md', 'requirements').items[0];
    expect(long.text).toHaveLength(BMAD_LIMITS.textChars + 1);
    const many = parseBmadFile(`## Requirements\n${Array.from({ length: BMAD_LIMITS.itemsPerFile + 3 }, (_, i) => `- REQ-${i}: r`).join('\n')}\n`, 'x/epic-x.md', 'requirements');
    expect(many.items).toHaveLength(BMAD_LIMITS.itemsPerFile);
    expect(many.dropped).toBe(3);
  });
});

describe('BMAD source: detection', () => {
  it('reads the ticket tree: every item is listed with its file and line, and nothing is written', async () => {
    const root = bmadRepo();
    const before = treeHash(root);
    const read = await readBmad(root);
    expect(read.paths).toEqual(['_bmad', '_bmad-output']);
    expect(read.notRead).toEqual([]);
    expect(read.items.map(i => `${i.kind} ${i.id} @${i.file}:${i.line}`)).toEqual([
      `task bmad:_bmad-output/backlog/bug-invoice/criterion-1 @_bmad-output/backlog/bug-invoice.md:5`,
      `task bmad:_bmad-output/backlog/bug-invoice/R2 @_bmad-output/backlog/bug-invoice.md:9`,
      `requirement bmad:${INITIATIVE}/initiative-check-in/CAP-01 @${INITIATIVE}/initiative-check-in.md:5`,
      `decision bmad:${INITIATIVE}/arch-spine-check-in/arch-spine-check-in/AD-1 @${INITIATIVE}/arch-spine-check-in/arch-spine-check-in.md:8`,
      `decision bmad:${INITIATIVE}/arch-spine-check-in/arch-spine-check-in/AD-2 @${INITIATIVE}/arch-spine-check-in/arch-spine-check-in.md:13`,
      `requirement bmad:${INITIATIVE}/prd-check-in/prd-check-in/E01-FR-01 @${INITIATIVE}/prd-check-in/prd-check-in.md:11`,
      `requirement bmad:${INITIATIVE}/prd-check-in/prd-check-in/E01-FR-02 @${INITIATIVE}/prd-check-in/prd-check-in.md:12`,
      `requirement bmad:${EPIC}/epic-door-check-in/E01-REQ-01 @${EPIC}/epic-door-check-in.md:14`,
      `requirement bmad:${EPIC}/epic-door-check-in/E01-REQ-02 @${EPIC}/epic-door-check-in.md:15`,
      `task bmad:${EPIC}/tickets/story-check-in-at-the-door/E01-REQ-01 @${EPIC}/tickets/story-check-in-at-the-door.md:12`,
      `task bmad:${EPIC}/tickets/story-check-in-at-the-door/E01-REQ-03 @${EPIC}/tickets/story-check-in-at-the-door.md:13`,
      `task bmad:${EPIC}/tickets/story-check-in-at-the-door/verify-1 @${EPIC}/tickets/story-check-in-at-the-door.md:21`,
      `task bmad:${EPIC}/tickets/story-check-in-at-the-door/task-2 @${EPIC}/tickets/story-check-in-at-the-door.md:25`,
      `task bmad:${EPIC}/tickets/story-check-in-at-the-door/task-3 @${EPIC}/tickets/story-check-in-at-the-door.md:26`,
    ]);
    // Every item's line holds its id or text in the file.
    for (const item of read.items) {
      const line = readFileSync(join(root, item.file), 'utf-8').split('\n')[item.line - 1].replaceAll('**', '');
      expect(line).toContain(item.text.replace(/^\[.\] /, '').slice(0, 20));
    }
    expect(new Set(read.items.map(i => i.id)).size).toBe(read.items.length);
    expect(JSON.stringify(read.items)).not.toMatch(/retrospective|build plan/);
    expect(await bmadSource.list(root, null)).toEqual(read.items);
    expect((await detectSpecSources(root, null)).found).toEqual(['bmad']);
    expect((await listSpecItems(root, null)).filter(i => i.id.startsWith('bmad:'))).toEqual(read.items);
    expect(treeHash(root)).toBe(before);
  });

  it('a repository with `openspec/` and BMAD files reports both, in order', async () => {
    const root = bmadRepo({ 'openspec/specs/auth/spec.md': '# Auth\n\n### Requirement: Login\n\nThe system SHALL log in.\n' });
    expect((await detectSpecSources(root, null)).found).toEqual(['openspec', 'bmad']);
  });

  it('the output folder with a BMAD file is a source without the install marker; other folders are not', async () => {
    const outputOnly = repo({ '_bmad-output/epic-x/epic-x.md': EPIC_FILE });
    expect((await readBmad(outputOnly)).paths).toEqual(['_bmad-output']);
    expect(await readBmad(repo({ '_bmad-output/notes.md': '## Requirements\n- REQ-01: not a BMAD file name\n' }))).toEqual({ paths: [], items: [], notRead: [] });
    expect(await readBmad(repo({ 'docs/prd.md': '## Requirements\n- FR1: the older layout is not read\n', '.bmad-core/x': '' }))).toEqual({ paths: [], items: [], notRead: [] });
    expect(await readBmad(join(tmpdir(), 'olsrc-bmad-does-not-exist'))).toEqual({ paths: [], items: [], notRead: [] });
  });

  it('installed with no default output folder: found, and the folder that is not read is named', async () => {
    expect(await readBmad(repo({ '_bmad/config.toml': '[core]\noutput_folder = "planning"\n', 'planning/epic-x/epic-x.md': EPIC_FILE }))).toEqual({
      paths: ['_bmad'], items: [],
      notRead: [{ file: '_bmad-output', reason: 'BMAD is installed (_bmad/) and the default output folder is absent: a folder set with core.output_folder is not read' }],
    });
  });
});

describe('BMAD source: untrusted content', () => {
  it.skipIf(process.platform === 'win32')('a symbolic link is never followed: a linked file, folder, output folder, or marker', async () => {
    const outside = repo({ 'epic-secret.md': '## Requirements\n- REQ-01: Secret outside the repository\n', 'epic-out/epic-out.md': '## Requirements\n- REQ-02: Secret folder outside\n' });
    const root = bmadRepo();
    symlinkSync(join(outside, 'epic-secret.md'), join(root, '_bmad-output/epic-linked.md'));
    symlinkSync(join(outside, 'epic-out'), join(root, '_bmad-output/epic-out'));
    const read = await readBmad(root);
    expect(read.notRead).toEqual([
      { file: '_bmad-output/epic-linked.md', reason: 'symbolic link: not followed' },
      { file: '_bmad-output/epic-out', reason: 'symbolic link: not followed' },
    ]);
    expect(read.items).toHaveLength(14);
    expect(JSON.stringify(read)).not.toContain('Secret');

    const linkedOutput = repo({ '_bmad/x': '' });
    symlinkSync(outside, join(linkedOutput, '_bmad-output'));
    expect(await readBmad(linkedOutput)).toEqual({ paths: ['_bmad'], items: [], notRead: [{ file: '_bmad-output', reason: 'symbolic link: not followed' }] });

    const linkedMarker = repo();
    symlinkSync(outside, join(linkedMarker, '_bmad'));
    expect(await readBmad(linkedMarker)).toEqual({ paths: [], items: [], notRead: [{ file: '_bmad', reason: 'symbolic link: not followed' }] });
  });

  it('an oversized, binary, or non-UTF-8 file is named and not read; the others still are', async () => {
    const root = repo({
      '_bmad-output/epic-a/epic-a.md': EPIC_FILE,
      '_bmad-output/epic-b/epic-b.md': `## Requirements\n${'x'.repeat(BMAD_LIMITS.fileBytes)}`,
      '_bmad-output/epic-c/epic-c.md': Buffer.concat([Buffer.from('## Requirements\n- REQ-01: b\n'), Buffer.from([0, 1, 0])]),
      '_bmad-output/epic-d/epic-d.md': Buffer.from([0x23, 0x20, 0xe9, 0xff, 0x0a]),
    });
    const read = await readBmad(root);
    expect(read.items.map(i => i.id)).toEqual(['bmad:_bmad-output/epic-a/epic-a/E01-REQ-01', 'bmad:_bmad-output/epic-a/epic-a/E01-REQ-02']);
    expect(read.notRead).toEqual([
      { file: '_bmad-output/epic-b/epic-b.md', reason: `larger than ${BMAD_LIMITS.fileBytes} bytes: not read` },
      { file: '_bmad-output/epic-c/epic-c.md', reason: 'binary content (NUL byte): not read' },
      { file: '_bmad-output/epic-d/epic-d.md', reason: 'not UTF-8 text' },
    ]);
  });

  it('a tree deeper than the limit is cut there, and the folder is named', async () => {
    const deep = `_bmad-output/${Array.from({ length: BMAD_LIMITS.depth + 1 }, (_, i) => `d${i}`).join('/')}`;
    const root = repo({ '_bmad-output/epic-a/epic-a.md': EPIC_FILE, [`${deep}/epic-deep.md`]: '## Requirements\n- REQ-01: too deep\n' });
    const read = await readBmad(root);
    expect(read.items).toHaveLength(2);
    expect(read.notRead).toEqual([{ file: deep, reason: `more than ${BMAD_LIMITS.depth} folder levels: not read` }]);
  });

  it('reads the first 1,000 files of thousands in path order and counts the rest', async () => {
    const root = repo({ '_bmad/x': '' });
    const total = BMAD_LIMITS.files + 150;
    const dir = join(root, '_bmad-output/epic-big/tickets');
    mkdirSync(dir, { recursive: true });
    for (let i = 0; i < total; i++) writeFileSync(join(dir, `story-${String(i).padStart(5, '0')}.md`), `## Requirements\n\n- REQ-01: WHEN ${i} happens, the system shall do thing ${i}.\n`);
    const read = await readBmad(root, 600_000);
    expect(read.items).toHaveLength(BMAD_LIMITS.files);
    expect(read.items[0].file).toBe('_bmad-output/epic-big/tickets/story-00000.md');
    expect(read.items.at(-1)!.file).toBe('_bmad-output/epic-big/tickets/story-00999.md');
    expect(read.notRead).toEqual([{ file: '_bmad-output/epic-big/tickets/story-01000.md', reason: `more than ${BMAD_LIMITS.files} BMAD files: 150 not read, from this one on` }]);
    expect(await readBmad(root, 600_000)).toEqual(read);
    const cut = await readBmad(root, -1);
    expect(cut.items).toHaveLength(50);
    expect(cut.notRead).toEqual([{ file: '_bmad-output/epic-big/tickets/story-00050.md', reason: `time budget of -1 ms reached: ${total - 50} not read, from this one on` }]);
  }, 120_000);

  it('out of time, the folder walk stops and says how many folders it did not open', async () => {
    const root = repo({ '_bmad/x': '' });
    for (let i = 0; i < 70; i++) {
      const name = `epic-${String(i).padStart(2, '0')}`;
      mkdirSync(join(root, '_bmad-output', name), { recursive: true });
      writeFileSync(join(root, '_bmad-output', name, `${name}.md`), `## Requirements\n\n- REQ-01: The system shall do thing ${i}.\n`);
    }
    expect((await readBmad(root, 600_000)).items).toHaveLength(70);
    const cut = await readBmad(root, -1);
    expect(cut.items).toHaveLength(49);
    expect(cut.notRead).toEqual([{ file: '_bmad-output/epic-49', reason: 'time budget of -1 ms reached: this folder and 20 more not opened' }]);
  });

  it('hostile text parses in linear time and stays text', () => {
    const size = BMAD_LIMITS.fileBytes;
    const hostile = [
      `## Requirements\n${'- E01-REQ-'.repeat(size / 10)}`,
      `## Requirements\n- REQ-01 (${'('.repeat(size)}`,
      `## Requirements\n- REQ-01: ${'**'.repeat(size / 2)}`,
      `## Requirements\n- E${'9'.repeat(size)}-REQ-01: x`,
      `${'## AD-1 — '.repeat(size / 10)}`,
      `---\n${'x\n'.repeat(size / 2)}`,
      `Verify: ${'Verify: '.repeat(size / 8)}`,
      `${'- [ ] '.repeat(size / 6)}`,
      '## Requirements\n- REQ-01: $(rm -rf /) `id` <script>alert(1)</script>',
    ];
    const started = Date.now();
    for (const text of hostile) {
      for (const kind of ['requirements', 'architecture', 'ticket'] as const) {
        for (const item of parseBmadFile(text, 'x/epic-x.md', kind).items) expect(item.text.length).toBeLessThanOrEqual(BMAD_LIMITS.textChars + 1);
      }
    }
    expect(Date.now() - started).toBeLessThan(20_000);
    expect(parseBmadFile(hostile.at(-1)!, 'x/epic-x.md', 'requirements').items[0].text).toBe('REQ-01: $(rm -rf /) `id` <script>alert(1)</script>');
  });
});
