/**
 * The BMAD spec source (change: spec-framework-neutrality, tasks 7.1 and 7.2).
 *
 * Layout confirmed against bmad-code-org/BMAD-METHOD at release tag v7.2.1 (commit
 * 5b9138e610fb5f9d16e302b4be3f5f031f440864, 2026-12-07), files `docs/reference/ticket-tree.md`,
 * `docs/reference/configuration.md`, `docs/start/install-bmad.md`, `docs/plan/write-a-prd.md`,
 * `skills/method/bmad-agent-po/assets/{epic,story}-template.md`, the `prd`, `prd-epic`,
 * `arch-spine` and `arch-epic` templates in `skills/method/bmod-method/doc-templates/`, and the
 * fixtures under `evals/method/`:
 *
 *  - `_bmad/` at the repository root holds the runtime configuration and scripts. It is the
 *    install marker. The older `.bmad-core/` marker and `docs/prd.md` layout are not in this
 *    release and are not read.
 *  - Planning documents and tickets are written under `_bmad-output/` (the default of
 *    `core.output_folder`), in nested `program-<slug>/`, `initiative-<slug>/` and `epic-<slug>/`
 *    folders, each with its ticket file `<type>-<slug>.md` and a `tickets/` folder.
 *  - A PRD is `prd-<slug>/prd-<slug>.md`; an architecture document is `arch-<kind>-<slug>/arch-….md`.
 *  - A story, bug or spike is `tickets/<type>-<slug>.md` (or `backlog/<type>-<slug>.md`);
 *    `<type>-<slug>-plan.md` beside it is a local build plan.
 *  - Requirements are list items that start with an id, under `## Requirements` (or
 *    `## Capabilities`): `- **E01-REQ-01 — Handle:** WHEN …, the system shall …`. The ids are
 *    `E<n>-REQ-<n>`, `REQ-<n>`, `CAP-<n>`, and the older `E<n>-FR-<n>`, `FR-<n>`, `FR<n>`, `R<n>`.
 *  - Architecture decisions are headings `### AD-1 — Title` (level 2 or 3).
 *  - A story's acceptance criteria are its `## Requirements` items, or the numbered items of an
 *    older `## Acceptance Criteria` section, and a `Verify:` line.
 *
 * What is read, under `_bmad-output/` only: `prd-*.md`, `program-*.md`, `initiative-*.md` and
 * `epic-*.md` for requirements; `arch-*.md` for decisions; `story-*.md`, `bug-*.md` and
 * `spike-*.md` for tasks (acceptance criteria, `Verify:` lines and checkboxes). Build plans
 * (`*-plan.md`), retrospectives and every other file are not read. An output folder set elsewhere
 * with `core.output_folder` is not read, and that is said when `_bmad/` is present and
 * `_bmad-output/` is not. A line that does not have one of the shapes above gives no item.
 */
import type { SpecItem, SpecItemKind, SpecSource } from './types.js';
import {
  NOT_FOLLOWED, ReadBudget, ReadRefusal, boundNotRead, folderKind, folderUnchanged, itemsWeight, listFolder, openFolder, readParsed, resolveRoot,
  type NotRead, type SourceRead,
} from './bounded-reader.js';
import { UniqueIds, atxHeading, checkbox, cut, digitRun, listItem, plainText, proseLines, withoutMd } from './markdown-shapes.js';

export const BMAD_LIMITS = {
  /** Directory entries scanned in one folder; a larger folder is not read at all. */
  folderEntries: 20_000,
  /** Folders visited under the output folder. */
  folders: 2_000,
  /** Folder levels below the output folder (a story in a program is 7 levels down). */
  depth: 10,
  /** Files read, in path order. */
  files: 1_000,
  /** Bytes of one file. */
  fileBytes: 256 * 1024,
  /** Bytes of all files read in one call. */
  totalBytes: 16 * 1024 * 1024,
  /** Wall-clock milliseconds for one call. */
  ms: 400,
  /** Items kept from one file; the rest are counted in `notRead`. */
  itemsPerFile: 500,
  textChars: 400,
} as const;

const MARKER = '_bmad';
const OUTPUT = '_bmad-output';

export type BmadFileKind = 'requirements' | 'architecture' | 'ticket';

/** What a file under the output folder is, by its name; null for a file that is not read. */
export function bmadFileKind(name: string): BmadFileKind | null {
  if (!name.endsWith('.md')) return null;
  if (name.endsWith('-plan.md') || name.endsWith('-retrospective.md')) return null;
  if (name.startsWith('arch-')) return 'architecture';
  if (name.startsWith('story-') || name.startsWith('bug-') || name.startsWith('spike-')) return 'ticket';
  if (name.startsWith('prd-') || name.startsWith('epic-') || name.startsWith('initiative-') || name.startsWith('program-')) return 'requirements';
  return null;
}

const isIdChar = (c: string | undefined) => c !== undefined && /[A-Za-z0-9_-]/.test(c);

/** The length of `<letters><digits>` at `at` when the letters are exactly `word`, else 0. */
function wordThenDigits(text: string, at: number, word: string, dash: boolean): number {
  if (!text.startsWith(word, at)) return 0;
  let n = word.length;
  if (dash) { if (text[at + n] !== '-') return 0; n++; }
  const digits = digitRun(text, at + n);
  return digits >= 1 && digits <= 6 ? n + digits : 0;
}

/**
 * A requirement id at the start of `text`: `E01-REQ-02`, `E01-FR-02`, `REQ-02`, `CAP-2`, `FR-2`,
 * `FR2`, `R2`. The id must end there: `R2D2` and `REQ-1a` are not ids.
 */
export function bmadRequirementId(text: string): string | null {
  let length = 0;
  if (text[0] === 'E') {
    const digits = digitRun(text, 1);
    if (digits >= 1 && digits <= 4 && text[1 + digits] === '-') {
      const rest = wordThenDigits(text, 2 + digits, 'REQ', true) || wordThenDigits(text, 2 + digits, 'FR', true);
      if (rest) length = 2 + digits + rest;
    }
  }
  length ||= wordThenDigits(text, 0, 'REQ', true) || wordThenDigits(text, 0, 'CAP', true)
    || wordThenDigits(text, 0, 'FR', true) || wordThenDigits(text, 0, 'FR', false) || wordThenDigits(text, 0, 'R', false);
  if (!length || isIdChar(text[length])) return null;
  return text.slice(0, length);
}

/** `AD-3` at the start of a heading, with a title after a dash or a colon. */
function decisionHeading(text: string): { id: string; title: string } | null {
  const length = wordThenDigits(text, 0, 'AD', true);
  if (!length || isIdChar(text[length])) return null;
  let at = length;
  while (text[at] === ' ') at++;
  const mark = text[at];
  if (mark !== '—' && mark !== '–' && mark !== '-' && mark !== ':') return null;
  const title = text.slice(at + 1).trim();
  return title ? { id: text.slice(0, length), title } : null;
}

interface ParsedFile { items: SpecItem[]; dropped: number }

/** The sections whose id-led list items are requirements (or, in a ticket, acceptance criteria). */
const REQUIREMENT_SECTIONS: ReadonlySet<string> = new Set(['requirements', 'capabilities', 'acceptance criteria']);

/**
 * The items of one BMAD file. `kind` is from {@link bmadFileKind}; `file` is repository-relative.
 * A list item is one line: text on a following line is not joined to it.
 */
export function parseBmadFile(content: string, file: string, kind: BmadFileKind): ParsedFile {
  // Front matter is metadata (`covers: [R1]`), not a list of requirements.
  const { lines, start } = proseLines(content);
  const out: ParsedFile = { items: [], dropped: 0 };
  const ids = new UniqueIds();
  const group = `bmad:${withoutMd(file)}`;
  const itemKind: SpecItemKind = kind === 'ticket' ? 'task' : kind === 'architecture' ? 'decision' : 'requirement';
  const add = (name: string, text: string, index: number) => {
    if (out.items.length >= BMAD_LIMITS.itemsPerFile) { out.dropped++; return; }
    out.items.push({ id: ids.next(`${group}/${name}`), text: cut(text, BMAD_LIMITS.textChars), file, line: index + 1, kind: itemKind });
  };
  let section = '';
  let ordinal = 0;
  for (let index = start; index < lines.length; index++) {
    const line = lines[index];
    const heading = atxHeading(line);
    if (heading) {
      if (kind === 'architecture' && (heading.level === 2 || heading.level === 3)) {
        const decision = decisionHeading(plainText(heading.text));
        if (decision) add(decision.id, `${decision.id} — ${decision.title}`, index);
      }
      if (heading.level <= 2) section = heading.level === 2 ? heading.text.toLowerCase() : '';
      continue;
    }
    if (kind === 'architecture') continue;
    const item = listItem(line);
    const text = plainText(item ? item.text : line.trim());
    if (kind === 'ticket') {
      const box = item && item.number === undefined ? checkbox(item.text) : null;
      if (box) { add(`task-${++ordinal}`, `[${box.checked ? 'x' : ' '}] ${plainText(box.text)}`, index); continue; }
      if (text.startsWith('Verify: ') && text.length > 'Verify: '.length) { add(`verify-${++ordinal}`, text, index); continue; }
    }
    if (!item || !REQUIREMENT_SECTIONS.has(section)) continue;
    const id = bmadRequirementId(text);
    // An id alone is a reference, not a requirement: the item must go on to say something.
    if (id && text.length > id.length + 2 && isRequirementLead(text, id.length)) add(id, text, index);
    else if (kind === 'ticket' && section === 'acceptance criteria' && item.number !== undefined && text) add(`criterion-${item.number}`, text, index);
  }
  return out;
}

/** After the id: an optional `(OKR-1)` group, then `:` or a dash, as the templates write it. */
function isRequirementLead(text: string, at: number): boolean {
  while (text[at] === ' ') at++;
  if (text[at] === '(') {
    const close = text.indexOf(')', at);
    if (close === -1 || close - at > 40) return false;
    at = close + 1;
    while (text[at] === ' ') at++;
  }
  const mark = text[at];
  return mark === ':' || mark === '—' || mark === '–' || (mark === '-' && text[at + 1] === ' ');
}

const parsedWeight = (parsed: ParsedFile) => itemsWeight(parsed.items);

/**
 * The BMAD files of a repository. Never throws for repository content: what cannot be read is in
 * `notRead`. A repository with no BMAD layout gives three empty lists.
 */
export async function readBmad(root: string, ms: number = BMAD_LIMITS.ms): Promise<SourceRead> {
  const result: SourceRead = { paths: [], items: [], notRead: [] };
  const realRoot = await resolveRoot(root);
  if (realRoot === null) return result;
  const marker = await folderKind(realRoot, MARKER);
  if (marker === 'link') result.notRead.push({ file: MARKER, reason: NOT_FOLLOWED });
  const installed = marker === 'folder';
  if (installed) result.paths.push(MARKER);

  const output = await openFolder(realRoot, OUTPUT);
  if (output.state === 'refused') { result.notRead.push({ file: OUTPUT, reason: output.reason }); return result; }
  if (output.state === 'absent') {
    if (installed) result.notRead.push({ file: OUTPUT, reason: `BMAD is installed (${MARKER}/) and the default output folder is absent: a folder set with core.output_folder is not read` });
    return result;
  }

  const budget = new ReadBudget({ files: BMAD_LIMITS.files, bytes: BMAD_LIMITS.totalBytes, ms }, 'BMAD files');
  const items: SpecItem[] = [];
  const notRead: NotRead[] = [];
  // Depth-first in name order, so the files are read in path order on every machine.
  const stack: Array<{ rel: string; depth: number }> = [{ rel: output.rel, depth: 0 }];
  let visited = 0;
  let readAny = false;
  while (stack.length) {
    const { rel, depth } = stack.pop()!;
    if (budget.overTime(visited)) { notRead.push({ file: rel, reason: `time budget of ${ms} ms reached: this folder and ${stack.length} more not opened` }); break; }
    if (++visited > BMAD_LIMITS.folders) { notRead.push({ file: rel, reason: `more than ${BMAD_LIMITS.folders} folders: this one and ${stack.length} more not read` }); break; }
    const folder = depth === 0 ? output : await openFolder(realRoot, rel);
    if (folder.state !== 'open') { if (folder.state === 'refused') notRead.push({ file: rel, reason: folder.reason }); continue; }
    const entries = await listFolder(folder.dir, BMAD_LIMITS.folderEntries);
    if (!Array.isArray(entries)) { notRead.push({ file: rel, reason: entries.refused }); continue; }
    const folders: string[] = [];
    const found: SpecItem[] = [];
    const unread: NotRead[] = [];
    for (const entry of entries) {
      const path = `${folder.rel}/${entry.name}`;
      if (entry.kind === 'folder') {
        if (entry.name.startsWith('.')) continue;
        if (depth >= BMAD_LIMITS.depth) unread.push({ file: path, reason: `more than ${BMAD_LIMITS.depth} folder levels: not read` });
        else folders.push(path);
        continue;
      }
      const kind = bmadFileKind(entry.name);
      if (entry.kind === 'link') { if (kind || !entry.name.includes('.')) unread.push({ file: path, reason: NOT_FOLLOWED }); continue; }
      if (entry.kind !== 'file' || !kind) continue;
      if (!budget.admit(path)) continue;
      try {
        const parsed = await readParsed(folder.dir, entry.name, BMAD_LIMITS.fileBytes, text => parseBmadFile(text, path, kind), { parser: `bmad:${kind}`, file: path, weight: parsedWeight });
        budget.spend(parsed.bytes);
        readAny = true;
        found.push(...parsed.value.items);
        if (parsed.value.dropped) unread.push({ file: path, reason: `more than ${BMAD_LIMITS.itemsPerFile} items in one file: ${parsed.value.dropped} not listed` });
      } catch (error) {
        unread.push({ file: path, reason: error instanceof ReadRefusal ? error.message : 'could not be read' });
      }
    }
    // Text read through a folder that was swapped for a link meanwhile is dropped, not served.
    if (!(await folderUnchanged(folder.dir))) { notRead.push({ file: rel, reason: 'changed while it was read' }); continue; }
    items.push(...found);
    notRead.push(...unread);
    for (let i = folders.length - 1; i >= 0; i--) stack.push({ rel: folders[i], depth: depth + 1 });
  }
  notRead.push(...budget.notRead());
  // The output folder is a BMAD source when BMAD is installed or a BMAD file is in it.
  if (!installed && !readAny && !notRead.length) return result;
  result.paths.push(output.rel);
  result.items.push(...items);
  result.notRead = boundNotRead([...result.notRead, ...notRead]);
  return result;
}

export const bmadSource: SpecSource = {
  id: 'bmad',
  async detect(root) {
    return (await readBmad(root)).paths;
  },
  async list(root) {
    return (await readBmad(root)).items;
  },
};
