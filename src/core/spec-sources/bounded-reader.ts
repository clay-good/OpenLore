/**
 * The one confined, bounded reader the spec sources share (change: spec-framework-neutrality).
 *
 * Every file a spec source reads is untrusted repository content. The rules here are the same for
 * all of them, and each is a refusal with a reason, never a silent skip:
 *
 *  - No symbolic link is followed: not a folder on the way to a file, and not the file itself.
 *  - A folder is read under its canonical name, and only when that name is inside the repository.
 *  - A file past the size limit, with a NUL byte, or not UTF-8 is not read.
 *  - A source reads at most a fixed count of files and bytes, in a fixed time. What the budget cut
 *    is counted in one entry that names the first file not read.
 *
 * Parsed results are kept in one bounded in-process cache. An entry is used again only while the
 * file is the same file with the same size and the same modification and change times (to the
 * nanosecond), so a served item is never older than the file it names.
 */
import { constants } from 'node:fs';
import { lstat, open, opendir, realpath } from 'node:fs/promises';
import { join, sep } from 'node:path';
import type { SpecItem } from './types.js';

export const NOT_FOLLOWED = 'symbolic link: not followed';
/** A file that was named (by a listing or by git) and is not there to open. */
export const NOT_ON_DISK = 'not on disk';

/** A file or folder that was found and not read, with the reason. */
export interface NotRead {
  /** Repository-relative path, POSIX separators. */
  file: string;
  reason: string;
}

/** What one spec source read: the paths that make it present, its items, and what it did not read. */
export interface SourceRead {
  paths: string[];
  items: SpecItem[];
  notRead: NotRead[];
}

export class ReadRefusal extends Error {}

/** Code-unit order: the same on every machine and locale. */
export function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Whether a repository-relative path is plain: no empty, `.` or `..` part, not absolute. */
export function isPlainRelativePath(rel: string): boolean {
  if (!rel || rel.startsWith('/') || rel.includes('\\') || rel.includes('\0')) return false;
  return rel.split('/').every(part => part !== '' && part !== '.' && part !== '..');
}

export type FolderState =
  | { state: 'absent' }
  | { state: 'refused'; reason: string }
  /** `dir` is canonical and absolute; `rel` is its repository-relative name as written on disk. */
  | { state: 'open'; rel: string; dir: string };

const lower = (s: string) => s.toLowerCase();

/**
 * A folder inside the repository, reached with no link followed. `realRoot` is the canonical
 * repository root; `rel` is a plain relative path.
 */
export async function openFolder(realRoot: string, rel: string): Promise<FolderState> {
  if (!isPlainRelativePath(rel)) return { state: 'refused', reason: 'not a path inside the repository' };
  let current = realRoot;
  for (const part of rel.split('/')) {
    current = join(current, part);
    let st;
    try { st = await lstat(current); } catch { return { state: 'absent' }; }
    if (st.isSymbolicLink()) return { state: 'refused', reason: NOT_FOLLOWED };
    if (!st.isDirectory()) return { state: 'absent' };
  }
  // No component is a link, so the canonical path can differ from the one walked only in how a
  // name is written (letter case or Unicode form on a disk that ignores them), or because a link
  // was swapped in after the walk. The first is read under its true name; anything else is refused.
  let dir: string;
  try { dir = await realpath(current); } catch { return { state: 'absent' }; }
  const sameName = (a: string, b: string) => lower(a.normalize('NFC')) === lower(b.normalize('NFC'));
  if (dir !== current && !(dir.startsWith(realRoot + sep) && sameName(dir, current))) return { state: 'refused', reason: NOT_FOLLOWED };
  return { state: 'open', rel: dir.slice(realRoot.length + 1).split(sep).join('/'), dir };
}

/** Whether an opened folder is still where it was (no link was swapped in while it was read). */
export async function folderUnchanged(dir: string): Promise<boolean> {
  return (await realpath(dir).catch(() => null)) === dir;
}

export interface FolderEntry {
  name: string;
  kind: 'file' | 'folder' | 'link' | 'other';
}

/**
 * The entries of an opened folder, sorted by name. A folder with more than `maxEntries` entries is
 * not read at all: a partial listing in directory order would differ from run to run.
 */
export async function listFolder(dir: string, maxEntries: number): Promise<FolderEntry[] | { refused: string }> {
  const entries: FolderEntry[] = [];
  try {
    for await (const entry of await opendir(dir)) {
      if (entries.length >= maxEntries) return { refused: `more than ${maxEntries} entries: folder not read` };
      entries.push({ name: entry.name, kind: entry.isSymbolicLink() ? 'link' : entry.isFile() ? 'file' : entry.isDirectory() ? 'folder' : 'other' });
    }
  } catch {
    return { refused: 'folder could not be listed' };
  }
  return entries.sort((a, b) => compareText(a.name, b.name));
}

type Handle = Awaited<ReturnType<typeof open>>;

/**
 * `dir` is a canonical folder with no link on its path (see {@link openFolder}), so the only link
 * left to refuse is the file itself: `O_NOFOLLOW` does that at open, on the same descriptor the size
 * check and the read use. `O_NONBLOCK` keeps a FIFO from blocking.
 */
async function openFile(dir: string, name: string): Promise<Handle> {
  // Windows has no `O_NOFOLLOW`: the link is refused by looking first.
  if (!constants.O_NOFOLLOW && (await lstat(join(dir, name)).catch(() => null))?.isSymbolicLink()) throw new ReadRefusal(NOT_FOLLOWED);
  try {
    return await open(join(dir, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw new ReadRefusal(code === 'ELOOP' ? NOT_FOLLOWED : code === 'ENOENT' ? NOT_ON_DISK : 'could not be read');
  }
}

async function readHandle(handle: Handle, size: number): Promise<string> {
  const bytes = Buffer.alloc(size);
  let filled = 0;
  while (filled < bytes.length) {
    const { bytesRead } = await handle.read(bytes, filled, bytes.length - filled, filled);
    if (bytesRead === 0) break;
    filled += bytesRead;
  }
  const content = bytes.subarray(0, filled);
  if (content.includes(0)) throw new ReadRefusal('binary content (NUL byte): not read');
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(content);
  } catch {
    throw new ReadRefusal('not UTF-8 text');
  }
}

interface CacheEntry { stamp: string; value: unknown; weight: number }

/** Parsed results, oldest first. Bounded by the text they hold, not by their count alone. */
const parsedCache = new Map<string, CacheEntry>();
let parsedCacheWeight = 0;
export const PARSED_CACHE_LIMITS = { entries: 8_000, weight: 16 * 1024 * 1024 } as const;

/** For tests: forget every parsed result. */
export function clearParsedCache(): void {
  parsedCache.clear();
  parsedCacheWeight = 0;
}

function remember(key: string, entry: CacheEntry): void {
  const old = parsedCache.get(key);
  if (old) { parsedCacheWeight -= old.weight; parsedCache.delete(key); }
  if (entry.weight > PARSED_CACHE_LIMITS.weight) return;
  parsedCache.set(key, entry);
  parsedCacheWeight += entry.weight;
  for (const [oldest, e] of parsedCache) {
    if (parsedCache.size <= PARSED_CACHE_LIMITS.entries && parsedCacheWeight <= PARSED_CACHE_LIMITS.weight) break;
    parsedCache.delete(oldest);
    parsedCacheWeight -= e.weight;
  }
}

/**
 * A file's times are trusted to tell an edit apart only once they are this old. On a disk that
 * keeps times to the second, two writes in one second leave the same size and the same times; a
 * file touched this recently is read again and is not kept (the rule git uses for its index).
 */
const SETTLED_AFTER_MS = 3_000;

/**
 * One file read and parsed, or its parsed result from the cache. At most `maxBytes` are read,
 * whatever the file grows to meanwhile. Throws {@link ReadRefusal} with the reason.
 *
 * `cacheAs` names the parser, the repository-relative path the result is about (the same folder
 * can be reached from two repository roots, with two paths), and the weight of a result (the
 * characters it holds); `null` reads without the cache. `bytes` is the file size, the same whether
 * the result came from the cache or not.
 *
 * This is not `readFileConfined`: that guard re-resolves the whole path several times for each
 * file, which costs about 2 ms a file and is paid on every `orient` call.
 */
export async function readParsed<T>(
  dir: string,
  name: string,
  maxBytes: number,
  parse: (text: string) => T,
  cacheAs: { parser: string; file: string; weight(value: T): number } | null,
): Promise<{ value: T; bytes: number }> {
  const key = cacheAs ? `${cacheAs.parser}\0${cacheAs.file}\0${dir}\0${name}` : '';
  const stampOf = (st: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }) => `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  if (cacheAs) {
    // One `lstat` answers for a file that was parsed before: the cached result was read through
    // `O_NOFOLLOW` from this same file (device and inode) at this same size and these same times.
    const hit = parsedCache.get(key);
    if (hit) {
      const st = await lstat(join(dir, name), { bigint: true }).catch(() => null);
      if (st && st.isFile() && stampOf(st) === hit.stamp) return { value: hit.value as T, bytes: Number(st.size) };
    }
  }
  const handle = await openFile(dir, name);
  try {
    const st = await handle.stat({ bigint: true });
    if (!st.isFile()) throw new ReadRefusal('not a regular file');
    const size = Number(st.size);
    if (size > maxBytes) throw new ReadRefusal(`larger than ${maxBytes} bytes: not read`);
    const stamp = stampOf(st);
    const value = parse(await readHandle(handle, size));
    const settled = Date.now() - Number((st.mtimeNs > st.ctimeNs ? st.mtimeNs : st.ctimeNs) / 1_000_000n) >= SETTLED_AFTER_MS;
    if (cacheAs && settled) remember(key, { stamp, value, weight: cacheAs.weight(value) + key.length });
    return { value, bytes: size };
  } catch (error) {
    if (error instanceof ReadRefusal) throw error;
    throw new ReadRefusal('could not be read');
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export interface ReadBudgetLimits {
  /** Files read by one source in one call. */
  files: number;
  /** Bytes of those files, by file size. */
  bytes: number;
  /** Wall-clock milliseconds for one call. */
  ms: number;
}

/**
 * The time limit cuts only after this many files. So a call always makes progress, however slow
 * the machine is: the files it parsed are in the cache for the next call.
 */
export const TIME_CUT_AFTER_FILES = 50;

/**
 * The budget of one source in one call. The file and byte limits cut at the same file on every
 * run; the time limit depends on the machine, which is why it is the last one and is named when it
 * cuts. After the first cut nothing more is read.
 */
export class ReadBudget {
  private files = 0;
  private bytes = 0;
  private readonly deadline: number;
  private cut: { file: string; reason: string; count: number } | null = null;

  constructor(private readonly limits: ReadBudgetLimits, private readonly what: string) {
    this.deadline = performance.now() + limits.ms;
  }

  /** Whether one more file may be read. When not, the file is counted as not read. */
  admit(file: string): boolean {
    if (!this.cut) {
      const reason = this.files >= this.limits.files ? `more than ${this.limits.files} ${this.what}`
        : this.bytes >= this.limits.bytes ? `more than ${this.limits.bytes} bytes of ${this.what}`
          : this.files >= TIME_CUT_AFTER_FILES && performance.now() > this.deadline ? `time budget of ${this.limits.ms} ms reached`
            : null;
      if (!reason) { this.files++; return true; }
      this.cut = { file, reason, count: 0 };
    }
    this.cut.count++;
    return false;
  }

  /**
   * Whether a folder walk must stop: the time is over and `visited` folders were walked. A walk
   * costs time with no file read, so `admit` alone does not bound it.
   */
  overTime(visited: number): boolean {
    return visited >= TIME_CUT_AFTER_FILES && performance.now() > this.deadline;
  }

  /** Counts the bytes of a file that was read. */
  spend(bytes: number): void {
    this.bytes += bytes;
  }

  /** The one entry that says what the budget cut, or nothing. */
  notRead(): NotRead[] {
    return this.cut ? [{ file: this.cut.file, reason: `${this.cut.reason}: ${this.cut.count} not read, from this one on` }] : [];
  }
}

/** Entries named one by one for each reason; the rest are one entry with their count. */
const NOT_READ_PER_REASON = 5;

/**
 * `notRead` with a bounded length: a folder of 20,000 links is 20,000 refusals with one reason, and
 * every entry is served to the agent.
 */
export function boundNotRead(notRead: readonly NotRead[]): NotRead[] {
  const total = new Map<string, number>();
  for (const { reason } of notRead) total.set(reason, (total.get(reason) ?? 0) + 1);
  const seen = new Map<string, number>();
  const out: NotRead[] = [];
  for (const entry of notRead) {
    const n = (seen.get(entry.reason) ?? 0) + 1;
    seen.set(entry.reason, n);
    const rest = total.get(entry.reason)! - NOT_READ_PER_REASON;
    if (n <= NOT_READ_PER_REASON || rest === 1) out.push(entry);
    else if (n === NOT_READ_PER_REASON + 1) out.push({ file: entry.file, reason: `${entry.reason} (${rest} more, this one first)` });
  }
  return out;
}

/** What `<realRoot>/<name>` is, with no link followed: the install marker of a spec framework. */
export async function folderKind(realRoot: string, name: string): Promise<'folder' | 'link' | 'absent'> {
  try {
    const st = await lstat(join(realRoot, name));
    return st.isSymbolicLink() ? 'link' : st.isDirectory() ? 'folder' : 'absent';
  } catch {
    return 'absent';
  }
}

/** The canonical repository root, or null when it cannot be resolved. */
export async function resolveRoot(root: string): Promise<string | null> {
  try { return await realpath(root); } catch { return null; }
}

/** The total characters of the text in a list of items: the cache weight of a parsed file. */
export function itemsWeight(items: readonly { text: string; id?: string }[]): number {
  let weight = 64;
  for (const item of items) weight += item.text.length + (item.id?.length ?? 0) + 64;
  return weight;
}
