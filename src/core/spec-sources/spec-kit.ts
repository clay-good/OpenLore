/**
 * The Spec Kit spec source (change: spec-framework-neutrality, tasks 6.1 and 6.2).
 *
 * Layout confirmed against github/spec-kit at release tag v1.5.0 (commit
 * 5e688358d1b016b4ea9ff0c06d463e0a526bdecf, 2026-12-09), files `templates/spec-template.md`,
 * `templates/tasks-template.md`, `templates/plan-template.md` and `templates/commands/specify.md`:
 *
 *  - `.specify/` at the repository root holds Spec Kit's own state (`memory/`, `extensions.yml`,
 *    `init-options.json`, `feature.json`). It is the install marker.
 *  - Each feature is a folder `specs/<prefix>-<name>/` (the prefix is a 3-digit number or a
 *    timestamp) with `spec.md`, `plan.md` and `tasks.md`.
 *  - `spec.md` lists requirements as `- **FR-001**: System MUST …` and acceptance scenarios as
 *    `1. **Given** …, **When** …, **Then** …` under a `### User Story N - Title` heading.
 *  - `tasks.md` lists tasks as `- [ ] T001 [P] [US1] Description`.
 *
 * What is read: `specs/<feature>/spec.md` and `specs/<feature>/tasks.md`. `plan.md` holds none of
 * the three shapes and is not read. A feature folder set elsewhere with `SPECIFY_FEATURE_DIRECTORY`
 * is not read. A `spec.md` with a `### Requirement:` heading is an OpenSpec spec and is left to
 * that source. A line that does not have one of the shapes above gives no item.
 *
 * The repository is present as a Spec Kit source when `.specify/` is a folder, or when a
 * `specs/<feature>/spec.md` has an `FR-NNN` line and no `### Requirement:` heading.
 */
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import type { SpecItem, SpecSource } from './types.js';
import {
  NOT_FOLLOWED, ReadBudget, ReadRefusal, boundNotRead, folderKind, folderUnchanged, itemsWeight, listFolder, openFolder, readParsed, resolveRoot,
  type NotRead, type SourceRead,
} from './bounded-reader.js';
import { UniqueIds, atxHeading, checkbox, cut, digitRun, listItem, plainText, proseLines } from './markdown-shapes.js';
import { hasRequirementHeading } from './openspec.js';

export const SPEC_KIT_LIMITS = {
  /** Directory entries scanned in `specs/`; a larger folder is not read at all. */
  folderEntries: 20_000,
  /** Files read (two a feature), in path order. */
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

const MARKER = '.specify';
const SPECS = 'specs';

interface ParsedFile {
  items: SpecItem[];
  /** Items past the per-file limit. */
  dropped: number;
  /** `spec.md` only: the file is an OpenSpec spec and gave no item. */
  openspec?: true;
}

/** `FR-001` at the start of `text` (bold marks already removed): the id and the text after `:`. */
function requirementLine(text: string): { id: string; rest: string } | null {
  if (!text.startsWith('FR-')) return null;
  const digits = digitRun(text, 3);
  if (digits < 1 || digits > 6) return null;
  let at = 3 + digits;
  while (text[at] === ' ') at++;
  if (text[at] !== ':') return null;
  const rest = text.slice(at + 1).trim();
  return rest ? { id: text.slice(0, 3 + digits), rest } : null;
}

/** Whether `text` is `Given …, When …, Then …` with the three words in that order. */
function isGivenWhenThen(text: string): boolean {
  if (!text.startsWith('Given ')) return false;
  const when = text.indexOf(' When ');
  return when !== -1 && text.indexOf(' Then ', when + 1) !== -1;
}

/** `User Story 2 - Title`: the story number. */
function userStoryNumber(heading: string): number | null {
  const prefix = 'User Story ';
  if (!heading.startsWith(prefix)) return null;
  const digits = digitRun(heading, prefix.length);
  return digits >= 1 && digits <= 6 ? Number(heading.slice(prefix.length, prefix.length + digits)) : null;
}

/** The requirement and scenario items of one `spec.md`. `group` is the feature folder path. */
export function parseSpecKitSpec(content: string, file: string, group: string): ParsedFile {
  if (hasRequirementHeading(content)) return { items: [], dropped: 0, openspec: true };
  const { lines } = proseLines(content);
  const out: ParsedFile = { items: [], dropped: 0 };
  const ids = new UniqueIds();
  let story: number | null = null;
  const add = (item: SpecItem) => { if (out.items.length < SPEC_KIT_LIMITS.itemsPerFile) out.items.push(item); else out.dropped++; };
  for (const [index, line] of lines.entries()) {
    const heading = atxHeading(line);
    if (heading) {
      // A scenario belongs to the user story heading above it; any other heading ends that story.
      if (heading.level <= 3) story = heading.level === 3 ? userStoryNumber(heading.text) : null;
      continue;
    }
    const item = listItem(line);
    if (!item) continue;
    const text = plainText(item.text);
    const requirement = item.number === undefined ? requirementLine(text) : null;
    if (requirement) {
      add({ id: ids.next(`spec-kit:${group}/${requirement.id}`), text: cut(`${requirement.id}: ${requirement.rest}`, SPEC_KIT_LIMITS.textChars), file, line: index + 1, kind: 'requirement' });
    } else if (item.number !== undefined && isGivenWhenThen(text)) {
      const name = story !== null ? `US${story}/scenario-${item.number}` : `scenario-${item.number}`;
      add({ id: ids.next(`spec-kit:${group}/${name}`), text: cut(text, SPEC_KIT_LIMITS.textChars), file, line: index + 1, kind: 'scenario' });
    }
  }
  return out;
}

/** `T001` at the start of a task's text, or null. */
function taskId(text: string): string | null {
  if (text[0] !== 'T') return null;
  const digits = digitRun(text, 1);
  if (digits < 1 || digits > 6) return null;
  const after = text[1 + digits];
  return after === undefined || after === ' ' || after === '\t' ? text.slice(0, 1 + digits) : null;
}

/** The task items of one `tasks.md`: every checkbox line, with its box as written. */
export function parseSpecKitTasks(content: string, file: string, group: string): ParsedFile {
  const { lines } = proseLines(content);
  const out: ParsedFile = { items: [], dropped: 0 };
  const ids = new UniqueIds();
  let ordinal = 0;
  for (const [index, line] of lines.entries()) {
    const item = listItem(line);
    const box = item && item.number === undefined ? checkbox(item.text) : null;
    if (!box) continue;
    ordinal++;
    if (out.items.length >= SPEC_KIT_LIMITS.itemsPerFile) { out.dropped++; continue; }
    const text = plainText(box.text);
    const name = taskId(text) ?? `task-${ordinal}`;
    out.items.push({ id: ids.next(`spec-kit:${group}/${name}`), text: cut(`[${box.checked ? 'x' : ' '}] ${text}`, SPEC_KIT_LIMITS.textChars), file, line: index + 1, kind: 'task' });
  }
  return out;
}

const parsedWeight = (parsed: ParsedFile) => itemsWeight(parsed.items);

/**
 * The Spec Kit files of a repository. Never throws for repository content: what cannot be read is
 * in `notRead`. A repository with no Spec Kit layout gives three empty lists.
 */
export async function readSpecKit(root: string, ms: number = SPEC_KIT_LIMITS.ms): Promise<SourceRead> {
  const result: SourceRead = { paths: [], items: [], notRead: [] };
  const realRoot = await resolveRoot(root);
  if (realRoot === null) return result;
  // A linked marker is not a marker.
  const installed = (await folderKind(realRoot, MARKER)) === 'folder';
  if (installed) result.paths.push(MARKER);

  const specs = await openFolder(realRoot, SPECS);
  if (specs.state === 'refused') {
    // Only a Spec Kit repository is told that its `specs` folder was not read.
    if (installed) result.notRead.push({ file: SPECS, reason: specs.reason });
    return installed ? result : { paths: [], items: [], notRead: [] };
  }
  if (specs.state === 'absent') return result;
  const entries = await listFolder(specs.dir, SPEC_KIT_LIMITS.folderEntries);
  if (!Array.isArray(entries)) {
    if (installed) result.notRead.push({ file: specs.rel, reason: entries.refused });
    return result;
  }

  const budget = new ReadBudget({ files: SPEC_KIT_LIMITS.files, bytes: SPEC_KIT_LIMITS.totalBytes, ms }, 'Spec Kit files');
  /** One file of a feature folder: parsed, absent (null), or refused (the reason). */
  const read = async (dir: string, rel: string, name: 'spec.md' | 'tasks.md'): Promise<ParsedFile | null | string> => {
    const file = `${rel}/${name}`;
    try { await lstat(join(dir, name)); } catch { return null; }
    if (!budget.admit(file)) return null;
    try {
      const parse = name === 'spec.md' ? parseSpecKitSpec : parseSpecKitTasks;
      const parsed = await readParsed(dir, name, SPEC_KIT_LIMITS.fileBytes, text => parse(text, file, rel), { parser: `spec-kit:${name}`, file, weight: parsedWeight });
      budget.spend(parsed.bytes);
      return parsed.value;
    } catch (error) {
      return error instanceof ReadRefusal ? error.message : 'could not be read';
    }
  };

  const features: string[] = [];
  for (const [index, entry] of entries.entries()) {
    if (entry.name.startsWith('.')) continue;
    const group = `${specs.rel}/${entry.name}`;
    if (budget.overTime(index)) {
      let left = 0;
      for (let i = index; i < entries.length; i++) if (entries[i].kind === 'folder' && !entries[i].name.startsWith('.')) left++;
      if (left) result.notRead.push({ file: group, reason: `time budget of ${ms} ms reached: ${left} folders not opened, from this one on` });
      break;
    }
    if (entry.kind === 'link') { if (installed) result.notRead.push({ file: group, reason: NOT_FOLLOWED }); continue; }
    if (entry.kind !== 'folder') continue;
    const feature = await openFolder(realRoot, group);
    if (feature.state !== 'open') continue;
    const items: SpecItem[] = [];
    const notRead: NotRead[] = [];
    const keep = (name: string, parsed: ParsedFile | null | string) => {
      const file = `${feature.rel}/${name}`;
      if (typeof parsed === 'string') notRead.push({ file, reason: parsed });
      else if (parsed) {
        items.push(...parsed.items);
        if (parsed.dropped) notRead.push({ file, reason: `more than ${SPEC_KIT_LIMITS.itemsPerFile} items in one file: ${parsed.dropped} not listed` });
      }
    };
    const spec = await read(feature.dir, feature.rel, 'spec.md');
    // An OpenSpec spec is left to that source, with its whole folder.
    if (spec && typeof spec !== 'string' && spec.openspec) continue;
    // Without the install marker, only a spec with an `FR-NNN` line makes its folder a feature.
    const isFeature = installed || (!!spec && typeof spec !== 'string' && spec.items.some(i => i.kind === 'requirement'));
    if (!isFeature) continue;
    keep('spec.md', spec);
    keep('tasks.md', await read(feature.dir, feature.rel, 'tasks.md'));
    // Text read through a folder that was swapped for a link meanwhile is dropped, not served.
    if (!(await folderUnchanged(feature.dir))) { result.notRead.push({ file: group, reason: 'changed while it was read' }); continue; }
    if (items.length || notRead.length) features.push(feature.rel);
    result.items.push(...items);
    result.notRead.push(...notRead);
  }
  if (!installed && !features.length) return { paths: [], items: [], notRead: [] };
  result.paths.push(...features);
  result.notRead = boundNotRead([...result.notRead, ...budget.notRead()]);
  return result;
}

export const specKitSource: SpecSource = {
  id: 'spec-kit',
  async detect(root) {
    return (await readSpecKit(root)).paths;
  },
  async list(root) {
    return (await readSpecKit(root)).items;
  },
};
