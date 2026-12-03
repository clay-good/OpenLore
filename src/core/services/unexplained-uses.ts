/**
 * A second source for absence answers (change: fix-unproven-absence-verdicts).
 *
 * The call graph can miss a caller: a call at module level, a call inside a function the graph has
 * no node for, a renamed or dynamic import, a re-export, an interface member. Before an answer says
 * a symbol is unused or safe to change, this searches the working tree for the symbol's name and
 * returns every occurrence the graph does not explain. Any such use, or a search that could not
 * finish, means "no caller" is not established.
 *
 * The search does not use the graph, so a new extractor gap gives "unverifiable", never a false
 * "confirmed". It is deliberately conservative:
 *
 * - Removed: the declaration and the symbol's own body (by byte span), full-line comments, plain
 *   unrenamed imports (the calls that follow them still count), and one occurrence per resolved
 *   call site the caller passes in.
 * - Counted: everything else, including strings, re-exports, renamed and dynamic imports, object
 *   keys, interface members, and a file that declares another symbol with the same name.
 *
 * Files come from git (tracked, and untracked but not ignored), so a tracked file the index skipped
 * is still searched. Files are read as bytes, so a NUL byte cannot hide a match, and byte offsets
 * match the index's `startIndex`/`endIndex`. Without git, or past a limit, the search is incomplete.
 */
import { lstat, readFile } from 'node:fs/promises';
import { extname, basename, join } from 'node:path';
import { execFileGit } from '../../utils/git-exec.js';
import { gitPathArgs } from '../../utils/git-args.js';

/** A symbol to search for, with the call sites the graph already explains. */
export interface UseTarget {
  /** Stable key for the result map (the node id). */
  id: string;
  name: string;
  /** Repository-relative path of the declaration. */
  filePath: string;
  /** Byte span of the declaration and its body in `filePath`. */
  startIndex: number;
  endIndex: number;
  /** Resolved call sites into this symbol: each removes one occurrence on that file and line. */
  explainedSites: ReadonlyArray<{ file: string; line: number }>;
}

/** One occurrence the graph does not explain. */
export interface UnexplainedUse {
  file: string;
  /** 1-based line. */
  line: number;
  /** The trimmed source line, at most 160 characters. */
  text: string;
}

export interface UseScan {
  /** False when the search could not cover every file: then no answer may rest on absence. */
  complete: boolean;
  /** Why the search is incomplete (no git, a limit). */
  reason?: string;
  /** Unexplained uses per target id; a target with none is absent. */
  uses: Map<string, { count: number; examples: UnexplainedUse[] }>;
  filesScanned: number;
}

export interface UseScanOptions {
  /** Most files to read; more makes the search incomplete. Default 200,000. */
  maxFiles?: number;
  /** Time limit in milliseconds; reaching it makes the search incomplete. Default 2,000. */
  timeLimitMs?: number;
  /** Most bytes to read in total; more makes the search incomplete. Default 1 GiB. */
  maxBytes?: number;
}

const DEFAULT_MAX_FILES = 200_000;
const DEFAULT_TIME_LIMIT_MS = 2_000;
const DEFAULT_MAX_BYTES = 1024 * 1024 * 1024;
const MAX_EXAMPLES = 3;
const READ_CONCURRENCY = 32;

/**
 * Prose, media and archive files: a mention there is not a use of the code. Everything else is
 * searched, including configuration (a handler named in YAML or JSON is a real use) and unknown
 * extensions, so an unlisted file type can only add uses, never hide one.
 */
const NOT_CODE = new Set([
  '.md', '.mdx', '.markdown', '.txt', '.rst', '.adoc', '.org',
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.tif', '.tiff', '.svg', '.pdf', '.psd',
  '.zip', '.gz', '.tgz', '.bz2', '.xz', '.7z', '.rar', '.jar', '.war', '.class', '.o', '.a', '.so',
  '.dylib', '.dll', '.exe', '.wasm', '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.mp3', '.mp4', '.mov', '.avi', '.wav', '.ogg', '.webm', '.map',
  // Databases: an index or data store holds names as data, not as code that calls them.
  '.db', '.sqlite', '.sqlite3', '.db-wal', '.db-shm', '.db-journal',
]);

/** Line-comment markers by file kind. A line counts as a comment only when it starts with one. */
const SLASH_COMMENT = new Set([
  '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.java', '.kt', '.kts', '.scala',
  '.go', '.rs', '.c', '.h', '.cc', '.cpp', '.cxx', '.hpp', '.hh', '.cs', '.swift', '.dart', '.php',
  '.groovy', '.gradle', '.proto', '.vue', '.svelte',
]);
const HASH_COMMENT = new Set([
  '.py', '.pyi', '.rb', '.sh', '.bash', '.zsh', '.yaml', '.yml', '.toml', '.r', '.pl', '.cfg',
  '.conf', '.tf', '.hcl', '.ex', '.exs', '.cmake',
]);
const HASH_COMMENT_NAMES = new Set(['Makefile', 'makefile', 'GNUmakefile', 'Dockerfile', 'Containerfile']);
const JS_FAMILY = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.vue', '.svelte']);
const PY_FAMILY = new Set(['.py', '.pyi']);

function isIdentByte(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
    || code === 95 || code === 36 || code >= 128;
}

/** The file's plain import statements, as byte ranges, for the languages whose imports are read. */
function importSpans(text: string, ext: string): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  const re = JS_FAMILY.has(ext)
    // `import x from '…'`, `import { a, b } from '…'`, `import type { a } from '…'`, multi-line.
    ? /^[ \t]*import[ \t]+(?:type[ \t]+)?[^;'"`]*?\bfrom[ \t]*(['"])[^'"\n]*\1/gm
    : PY_FAMILY.has(ext)
      // `from mod import a, b` and `from mod import (a,\n b)`.
      ? /^[ \t]*from[ \t]+[\w.]+[ \t]+import[ \t]+(?:\([^)]*\)|[^\n]*)/gm
      : null;
  if (!re) return spans;
  for (let m = re.exec(text); m; m = re.exec(text)) spans.push([m.index, m.index + m[0].length]);
  return spans;
}

/** True when the occurrence at `[at, at + len)` is renamed with `as` (either side of it). */
function isRenamed(text: string, at: number, len: number): boolean {
  return /^\s+as\b/.test(text.slice(at + len, at + len + 8)) || /\bas\s+$/.test(text.slice(Math.max(0, at - 8), at))
    || /\*\s*as\s+$/.test(text.slice(Math.max(0, at - 12), at));
}

/**
 * True when the occurrence is a path segment inside a quoted string on its line (`'./run.js'`,
 * `"pkg/run"`): a module path names a file, not the symbol. Division in code (`x/run(y)`) is not
 * inside a quote, so it still counts.
 */
function isPathSegmentInString(text: string, lineStart: number, at: number): boolean {
  const before = text.charCodeAt(at - 1);
  if (before !== 47 /* / */ && before !== 92 /* \ */) return false;
  const head = text.slice(lineStart, at);
  const odd = (q: string) => (head.split(q).length - 1) % 2 === 1;
  return odd("'") || odd('"') || odd('`');
}

function lineStartsWithComment(text: string, lineStart: number, ext: string, name: string): boolean {
  let i = lineStart;
  while (i < text.length && (text[i] === ' ' || text[i] === '\t')) i++;
  const head = text.slice(i, i + 2);
  if (SLASH_COMMENT.has(ext)) return head === '//' || head === '/*' || (head[0] === '*' && head !== '*/');
  if (HASH_COMMENT.has(ext) || HASH_COMMENT_NAMES.has(name)) return head[0] === '#';
  return false;
}

/** Repository-relative files to search: tracked, and untracked but not ignored. */
async function listFiles(root: string): Promise<string[] | { error: string }> {
  try {
    const { stdout } = await execFileGit('git', gitPathArgs('ls-files', '-z', '--cached', '--others', '--exclude-standard'), {
      cwd: root, encoding: 'buffer', maxBuffer: 256 * 1024 * 1024,
    });
    return [...new Set(stdout.toString('utf8').split('\0').filter(Boolean))];
  } catch (error) {
    return { error: `the file list could not be read from git (${error instanceof Error ? error.message.split('\n')[0] : String(error)})` };
  }
}

/**
 * Find the occurrences of each target's name that the graph does not explain.
 * Never throws: a failure is an incomplete scan with its reason.
 */
export async function findUnexplainedUses(root: string, targets: readonly UseTarget[], opts: UseScanOptions = {}): Promise<UseScan> {
  const uses: UseScan['uses'] = new Map();
  if (targets.length === 0) return { complete: true, uses, filesScanned: 0 };
  const listed = await listFiles(root);
  if (!Array.isArray(listed)) return { complete: false, reason: listed.error, uses, filesScanned: 0 };
  const files = listed.filter(f => !NOT_CODE.has(extname(f).toLowerCase()) && !f.startsWith('.openlore/'));
  const maxFiles = opts.maxFiles ?? DEFAULT_MAX_FILES;
  if (files.length > maxFiles) {
    return { complete: false, reason: `the repository has ${files.length} files to search, over the limit of ${maxFiles}`, uses, filesScanned: 0 };
  }
  const deadline = Date.now() + (opts.timeLimitMs ?? DEFAULT_TIME_LIMIT_MS);
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;

  // Each target's name as it appears in a latin1 view of UTF-8 bytes (one character per byte).
  const needles = targets.map(t => ({ t, needle: Buffer.from(t.name, 'utf8').toString('latin1') }));
  // Remaining explained occurrences per target, keyed `file\0line`.
  const explained = new Map(targets.map(t => {
    const m = new Map<string, number>();
    for (const s of t.explainedSites) m.set(`${s.file}\0${s.line}`, (m.get(`${s.file}\0${s.line}`) ?? 0) + 1);
    return [t.id, m] as const;
  }));

  let bytes = 0;
  let filesScanned = 0;
  let stop: string | undefined;
  const record = (id: string, use: UnexplainedUse) => {
    const cur = uses.get(id) ?? { count: 0, examples: [] };
    cur.count++;
    if (cur.examples.length < MAX_EXAMPLES) cur.examples.push(use);
    uses.set(id, cur);
  };

  const scanFile = (file: string, text: string) => {
    const ext = extname(file).toLowerCase();
    const name = basename(file);
    let lineStarts: number[] | undefined;
    const lineOf = (at: number): number => {
      lineStarts ??= (() => { const s = [0]; for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) s.push(i + 1); return s; })();
      let lo = 0, hi = lineStarts.length - 1;
      while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (lineStarts[mid] <= at) lo = mid; else hi = mid - 1; }
      return lo;
    };
    let imports: Array<[number, number]> | undefined;
    for (const { t, needle } of needles) {
      for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + 1)) {
        const end = at + needle.length;
        if ((at > 0 && isIdentByte(text.charCodeAt(at - 1))) || (end < text.length && isIdentByte(text.charCodeAt(end)))) continue;
        if (file === t.filePath && at >= t.startIndex && at < t.endIndex) continue; // declaration and own body
        const line = lineOf(at);
        if (lineStartsWithComment(text, lineStarts![line], ext, name)) continue;
        if (isPathSegmentInString(text, lineStarts![line], at)) continue;
        imports ??= importSpans(text, ext);
        if (imports.some(([s, e]) => at >= s && at < e) && !isRenamed(text, at, needle.length)) continue;
        const key = `${file}\0${line + 1}`;
        const left = explained.get(t.id)!;
        const n = left.get(key) ?? 0;
        if (n > 0) { left.set(key, n - 1); continue; }
        const lineEnd = text.indexOf('\n', at);
        const raw = text.slice(lineStarts![line], lineEnd === -1 ? text.length : lineEnd);
        record(t.id, { file, line: line + 1, text: Buffer.from(raw, 'latin1').toString('utf8').trim().slice(0, 160) });
      }
    }
  };

  let next = 0;
  const worker = async () => {
    while (!stop && next < files.length) {
      const file = files[next++];
      if (Date.now() > deadline) { stop = `the search reached its time limit of ${opts.timeLimitMs ?? DEFAULT_TIME_LIMIT_MS} ms`; return; }
      const abs = join(root, file);
      try {
        // Regular files only: a symlink is searched through its target's own entry, and a FIFO
        // would block the read.
        const st = await lstat(abs);
        if (!st.isFile()) continue;
        bytes += st.size;
        if (bytes > maxBytes) { stop = `the search reached its limit of ${maxBytes} bytes`; return; }
        const buf = await readFile(abs);
        filesScanned++;
        scanFile(file, buf.toString('latin1'));
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') continue; // listed by git, deleted in the working tree
        stop = `${file} could not be read (${code ?? 'error'})`;
        return;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(READ_CONCURRENCY, files.length) }, worker));
  return stop ? { complete: false, reason: stop, uses, filesScanned } : { complete: true, uses, filesScanned };
}

/** One sentence naming the unexplained uses, for a reason or a crossing's detail. */
export function describeUnexplainedUses(name: string, found: { count: number; examples: UnexplainedUse[] }): string {
  const where = found.examples.map(e => `${e.file}:${e.line}`).join(', ');
  return `"${name}" appears ${found.count} time(s) in source that the call graph does not explain (for example ${where}), so "no caller" is not established.`;
}
