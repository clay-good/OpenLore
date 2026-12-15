/**
 * Reading files that git tracks, for the two spec sources that have no folder of their own
 * (plain Markdown requirements and tests): the tracked file list, a per-call memo of the folders
 * already reached with no link followed, and one summary of what could not be read.
 */
import { listTrackedFiles } from '../analyzer/file-walker.js';
import {
  NOT_FOLLOWED, NOT_ON_DISK, ReadBudget, ReadRefusal, compareText, folderUnchanged, isPlainRelativePath, openFolder, readParsed,
  type FolderState, type NotRead,
} from './bounded-reader.js';

/** How long the one `git ls-files` of a call may take. */
const TRACKED_LISTING_MS = 5_000;

export type TrackedFiles =
  /** Sorted repository-relative paths. `partial` when git could not name every tracked file. */
  | { state: 'listed'; files: string[]; partial: boolean }
  /** No git repository here: nothing is tracked. */
  | { state: 'not-a-repository' }
  /** A repository is here and its file list could not be read. */
  | { state: 'unavailable' };

/** The files git tracks under `root`, sorted in code-unit order. One `git ls-files` process. */
export async function trackedFiles(root: string): Promise<TrackedFiles> {
  const listed = await listTrackedFiles(root, AbortSignal.timeout(TRACKED_LISTING_MS)).catch(() => ({ reason: 'unavailable' as const }));
  if ('reason' in listed) return { state: listed.reason === 'not-a-repository' ? 'not-a-repository' : 'unavailable' };
  return { state: 'listed', files: [...listed.files].filter(isPlainRelativePath).sort(compareText), partial: listed.partial };
}

/**
 * Reads tracked files one by one for one source. Each file is opened in a folder that was reached
 * with no link followed, and is not followed itself.
 */
export class TrackedReader {
  private readonly folders = new Map<string, FolderState>();
  private readonly refusals = new Map<string, { first: string; count: number }>();

  constructor(private readonly realRoot: string, private readonly budget: ReadBudget, private readonly fileBytes: number) {}

  /**
   * The parsed file, or null when it was not read. A file that is a symbolic link, or is below a
   * folder that is one, is skipped without a word: git tracks the link, not what it points at, so
   * no tracked text is behind it. Every other refusal is counted for {@link notRead}.
   */
  async read<T>(file: string, parser: string, parse: (text: string) => T, weight: (value: T) => number): Promise<T | null> {
    if (!isPlainRelativePath(file)) return null;
    const slash = file.lastIndexOf('/');
    const rel = slash === -1 ? '' : file.slice(0, slash);
    const name = file.slice(slash + 1);
    // First: opening a folder costs time too, so nothing is opened once the budget has cut.
    if (!this.budget.admit(file)) return null;
    let folder: FolderState;
    if (rel === '') folder = { state: 'open', rel: '', dir: this.realRoot };
    else {
      folder = this.folders.get(rel) ?? await openFolder(this.realRoot, rel);
      this.folders.set(rel, folder);
    }
    // A tracked file whose folder is not on disk was deleted from the work tree: nothing to read.
    if (folder.state !== 'open') return null;
    try {
      const parsed = await readParsed(folder.dir, name, this.fileBytes, parse, { parser, file, weight });
      this.budget.spend(parsed.bytes);
      return parsed.value;
    } catch (error) {
      const reason = error instanceof ReadRefusal ? error.message : 'could not be read';
      // A tracked file that is deleted in the work tree has no text to read.
      if (reason !== NOT_FOLLOWED && reason !== NOT_ON_DISK) {
        const seen = this.refusals.get(reason);
        if (seen) seen.count++; else this.refusals.set(reason, { first: file, count: 1 });
      }
      return null;
    }
  }

  /**
   * What the caller may serve of what it read, and everything that was not read: one entry for
   * each reason, with the first such file and the count. Text read through a folder that was
   * swapped for a link meanwhile is dropped, not served.
   */
  async settle<T extends { file: string }>(read: readonly T[]): Promise<{ kept: T[]; notRead: NotRead[] }> {
    const changed = new Set<string>();
    for (const [rel, folder] of this.folders) {
      if (folder.state === 'open' && !(await folderUnchanged(folder.dir))) changed.add(rel);
    }
    return {
      kept: read.filter(r => !changed.has(r.file.includes('/') ? r.file.slice(0, r.file.lastIndexOf('/')) : '')),
      notRead: [
        ...[...changed].map(rel => ({ file: rel, reason: 'changed while it was read' })),
        ...[...this.refusals].map(([reason, { first, count }]) => ({ file: first, reason: count > 1 ? `${reason} (${count} files, this one first)` : reason })),
        ...this.budget.notRead(),
      ],
    };
  }
}
