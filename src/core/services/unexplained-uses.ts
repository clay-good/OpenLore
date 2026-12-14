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
 * - Removed: the declaration and the symbol's own body (by span), comments that are certainly
 *   comments (a `//` or `#` line, a `/* … *\/` block opened on its own line, the lines of an open
 *   block that start with `*`), plain unrenamed imports outside a package's `__init__.py` (the calls
 *   that follow them still count), a path segment inside a quoted module path, and one occurrence
 *   per resolved call site the caller passes in.
 * - Counted: everything else, including strings, re-exports, renamed and dynamic imports, object
 *   keys, interface members, and a file that declares another symbol with the same name. A default
 *   export can be imported under any name, so it always counts as used.
 *
 * Files come from git (tracked, including submodules, and untracked but not ignored), so a tracked
 * file the index skipped is still searched. Each file is decoded as UTF-8, the same text the parser
 * reads, so the index's `startIndex`/`endIndex` (string offsets) line up; a NUL byte decodes like
 * any other character and cannot hide a match. Without git, or past a limit, the search is
 * incomplete.
 */
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { escapeRegExp } from '../../utils/misc.js';
import { maskNonCode } from '../analyzer/code-mask.js';
import { isTestFile } from '../analyzer/test-file.js';
import { constants } from 'node:fs';
import { extname, basename, join, relative, isAbsolute } from 'node:path';
import { execFileGit } from '../../utils/git-exec.js';
import { gitPathArgs } from '../../utils/git-args.js';

/** A symbol to search for, with the call sites the graph already explains. */
export interface UseTarget {
  /** Stable key for the result map (the node id). */
  id: string;
  name: string;
  /** Repository-relative path of the declaration. */
  filePath: string;
  /** Span of the declaration and its body in `filePath`, as string offsets (the index's node span). */
  startIndex: number;
  endIndex: number;
  /** Resolved call sites into this symbol: each removes one occurrence on that file and line. */
  explainedSites: ReadonlyArray<{ file: string; line: number }>;
  /** Only `filePath` and test files can use it (see {@link isModuleLocal}): other files are not searched for it. */
  ownFileOnly?: boolean;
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
  /** Time limit in milliseconds, including listing the files; reaching it makes the search incomplete. Default 2,000. */
  timeLimitMs?: number;
  /** Most bytes to read in total; more makes the search incomplete. Default 1 GiB. */
  maxBytes?: number;
  /** Search only the repository-relative files this accepts (for example, test files). */
  onlyFiles?: (file: string) => boolean;
  /**
   * Count a plain import of the name as a use. For "can anything still bind this name?" (a removed
   * or renamed export), an import that names it fails at load time, so it must count.
   */
  countImports?: boolean;
}

const DEFAULT_MAX_FILES = 200_000;
const DEFAULT_TIME_LIMIT_MS = 2_000;
const DEFAULT_MAX_BYTES = 1024 * 1024 * 1024;
const MAX_EXAMPLES = 3;
const READ_CONCURRENCY = 32;

/**
 * Prose, media, archive and database files: a mention there is not a use of the code. Everything
 * else is searched, including configuration (a handler named in YAML or JSON is a real use), MDX
 * (it imports and renders components) and unknown extensions, so an unlisted file type can only add
 * uses, never hide one.
 */
const NOT_CODE = new Set([
  '.md', '.markdown', '.txt', '.rst', '.adoc', '.org',
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.tif', '.tiff', '.svg', '.pdf', '.psd',
  '.zip', '.gz', '.tgz', '.bz2', '.xz', '.7z', '.rar', '.jar', '.war', '.class', '.o', '.a', '.so',
  '.dylib', '.dll', '.exe', '.wasm', '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.mp3', '.mp4', '.mov', '.avi', '.wav', '.ogg', '.webm', '.map',
  // Databases: an index or data store holds names as data, not as code that calls them.
  '.db', '.sqlite', '.sqlite3', '.db-wal', '.db-shm', '.db-journal',
]);

/** Comment syntax by file kind. A comment is recognized only at the start of a line. */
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

/** An identifier character: Unicode identifier characters and `$`. */
const WORD_CHAR = /^[\p{ID_Continue}$]$/u;
const WORD = /^[\p{ID_Continue}$]+$/u;

/** Whether the code point ending just before `at` is an identifier character. */
function wordCharBefore(text: string, at: number): boolean {
  if (at <= 0) return false;
  const low = text.charCodeAt(at - 1);
  const start = low >= 0xdc00 && low <= 0xdfff && at >= 2 ? at - 2 : at - 1;
  return WORD_CHAR.test(String.fromCodePoint(text.codePointAt(start)!));
}

/** Whether the code point starting at `at` is an identifier character. */
function wordCharAt(text: string, at: number): boolean {
  return at < text.length && WORD_CHAR.test(String.fromCodePoint(text.codePointAt(at)!));
}

/**
 * The file's plain import statements, as offset ranges, for the languages whose imports are read.
 * A package's `__init__.py` re-exports what it imports, so its imports are uses, not removed.
 */
function importSpans(text: string, ext: string, name: string): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  const re = JS_FAMILY.has(ext)
    // `import x from '…'`, `import { a, b } from '…'`, `import type { a } from '…'`, multi-line.
    ? /^[ \t]*import[ \t]+(?:type[ \t]+)?[^;'"`]*?\bfrom[ \t]*(['"])[^'"\n]*\1/gm
    : PY_FAMILY.has(ext) && name !== '__init__.py'
      // `from mod import a, b` and `from mod import (a,\n b)`, ending at `;` or a comment.
      ? /^[ \t]*from[ \t]+[\w.]+[ \t]+import[ \t]+(?:\([^)]*\)|[^\n;#]*)/gm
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
 * True when the occurrence is a path segment of a quoted module path (`'./run.js'`, `"pkg/run"`):
 * it follows a `/` or `\`, is followed by a path character or the closing quote, and sits inside a
 * quote on its line. Division in code (`total/rate(2)`) is followed by `(`, so it still counts.
 */
function isPathSegmentInString(text: string, lineStart: number, at: number, len: number): boolean {
  const before = text[at - 1];
  if (before !== '/' && before !== '\\') return false;
  const after = text[at + len];
  if (after === undefined || !/[.'"`/\\-]/.test(after)) return false;
  const head = text.slice(lineStart, at);
  const odd = (q: string) => (head.split(q).length - 1) % 2 === 1;
  return odd("'") || odd('"') || odd('`');
}

/** The first non-blank offset of a line. */
function firstNonBlank(text: string, lineStart: number): number {
  let i = lineStart;
  while (i < text.length && (text[i] === ' ' || text[i] === '\t')) i++;
  return i;
}

/**
 * True when the occurrence is certainly inside a comment. Only forms that cannot be code count:
 * a line that starts with `//` (or `#` where that is the comment syntax); a `/*` that opens its
 * line, up to its `*\/`; and a line that starts with `*` inside a block opened by such a line, as
 * in a doc comment. A `*` that starts a line of code (a dereference, a continued product) is not
 * preceded by an open block, so it still counts.
 */
function isInComment(text: string, lineStarts: number[], line: number, at: number, ext: string, name: string): boolean {
  const head = firstNonBlank(text, lineStarts[line]);
  if (SLASH_COMMENT.has(ext)) {
    if (text.startsWith('//', head)) return true;
    if (text.startsWith('/*', head)) {
      const close = text.indexOf('*/', head + 2);
      return close === -1 || at < close;
    }
    if (text[head] === '*' && !text.startsWith('*/', head)) {
      // Walk up: every line back to the block's opening line must start with `*`, and the opening
      // line must start with `/*` and not close the block on that line.
      for (let l = line - 1; l >= 0; l--) {
        const h = firstNonBlank(text, lineStarts[l]);
        const end = l + 1 < lineStarts.length ? lineStarts[l + 1] : text.length;
        if (text.startsWith('/*', h)) return text.indexOf('*/', h + 2) === -1 || text.indexOf('*/', h + 2) >= end;
        if (text[h] !== '*' || text.slice(h, end).includes('*/')) return false;
      }
      return false;
    }
    return false;
  }
  if (HASH_COMMENT.has(ext) || HASH_COMMENT_NAMES.has(name)) return text[head] === '#';
  return false;
}

/** True when the declaration at `start` is a default export, which can be imported under any name. */
function isDefaultExport(text: string, start: number): boolean {
  return /\bexport\s+default\s+(?:async\s+)?(?:function\b|class\b)?\s*$/.test(text.slice(Math.max(0, start - 40), start))
    || /^export\s+default\b/.test(text.slice(start, start + 40));
}

/** Repository-relative files to search: tracked (with submodules), and untracked but not ignored. */
async function listFiles(root: string, timeoutMs: number): Promise<string[] | { error: string }> {
  const list = async (...args: string[]) => (await execFileGit('git', gitPathArgs('ls-files', '-z', ...args), {
    cwd: root, encoding: 'buffer', maxBuffer: 256 * 1024 * 1024, timeout: Math.max(1, timeoutMs),
  })).stdout;
  try {
    // `--recurse-submodules` works only with the cached list, so the two are separate calls.
    // Wait for both, so no git process is left running in the folder after a failure.
    const settled = await Promise.allSettled([list('--cached', '--recurse-submodules'), list('--others', '--exclude-standard')]);
    const failed = settled.find((s): s is PromiseRejectedResult => s.status === 'rejected');
    if (failed) throw failed.reason;
    const [tracked, untracked] = settled.map(s => (s as PromiseFulfilledResult<Buffer>).value);
    const names = [...tracked.toString('utf8').split('\0'), ...untracked.toString('utf8').split('\0')].filter(Boolean);
    // A name that is not valid UTF-8 cannot be opened by its decoded form, so it could not be searched.
    const unreadable = names.find(n => n.includes('�'));
    if (unreadable) return { error: `a file name is not valid UTF-8 and could not be searched (${unreadable})` };
    return [...new Set(names)];
  } catch (error) {
    return { error: `the file list could not be read from git (${error instanceof Error ? error.message.split('\n')[0] : String(error)})` };
  }
}

/**
 * The file's bytes, or null for a listed path that holds nothing to search (a symlink, or the empty
 * folder of a submodule that is not checked out). The path is resolved and must stay under the
 * repository's real path, so a symlinked parent folder cannot lead outside it; the open does not
 * follow a final symlink and does not block on a FIFO, and the open descriptor must be a regular
 * file, so a swap between the check and the read is refused.
 */
async function readConfined(realRoot: string, root: string, file: string): Promise<Buffer | null> {
  const lexical = join(root, file);
  const st = await lstat(lexical);
  if (st.isSymbolicLink()) return null; // its target is listed and searched as itself, if inside
  if (st.isDirectory()) {
    // A submodule whose files git did not list: empty means not checked out; anything else was missed.
    if ((await readdir(lexical)).length === 0) return null;
    throw Object.assign(new Error('a listed folder holds files that were not listed'), { code: 'EFOLDER' });
  }
  const real = await realpath(lexical);
  const rel = relative(realRoot, real);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) throw Object.assign(new Error('resolves outside the repository'), { code: 'EOUTSIDE' });
  const handle = await open(real, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const opened = await handle.stat();
    if (!opened.isFile()) throw Object.assign(new Error('not a regular file'), { code: 'ENOTREG' });
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

/**
 * Read every searchable file in the working tree once: tracked (with submodules) and untracked but
 * not ignored, minus prose, media and `.openlore/`, each read confined to the repository and decoded
 * as UTF-8. `visit` returns a reason to stop early. Never throws: a failure, a limit, or a stop is
 * an incomplete walk with its reason, and then no answer may rest on what was not found.
 */
export async function walkWorkingTree(
  root: string,
  opts: UseScanOptions,
  visit: (file: string, text: string, timeUp: () => string | undefined) => string | void,
): Promise<{ complete: boolean; reason?: string; filesScanned: number }> {
  const timeLimitMs = opts.timeLimitMs ?? DEFAULT_TIME_LIMIT_MS;
  const deadline = Date.now() + timeLimitMs;
  const timeUpReason = `the search reached its time limit of ${timeLimitMs} ms`;
  const timeUp = () => (Date.now() > deadline ? timeUpReason : undefined);
  if (timeLimitMs < 0) return { complete: false, reason: timeUpReason, filesScanned: 0 };
  const listed = await listFiles(root, timeLimitMs);
  if (!Array.isArray(listed)) return { complete: false, reason: listed.error, filesScanned: 0 };
  let realRoot: string;
  try { realRoot = await realpath(root); } catch { return { complete: false, reason: 'the repository path could not be resolved', filesScanned: 0 }; }
  const files = listed.filter(f => !NOT_CODE.has(extname(f).toLowerCase()) && !f.startsWith('.openlore/') && (opts.onlyFiles?.(f) ?? true));
  const maxFiles = opts.maxFiles ?? DEFAULT_MAX_FILES;
  if (files.length > maxFiles) {
    return { complete: false, reason: `the repository has ${files.length} files to search, over the limit of ${maxFiles}`, filesScanned: 0 };
  }
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  let bytes = 0;
  let filesScanned = 0;
  let stop: string | undefined;
  let next = 0;
  const worker = async () => {
    while (!stop && next < files.length) {
      const file = files[next++];
      const late = timeUp();
      if (late) { stop = late; return; }
      try {
        const buf = await readConfined(realRoot, root, file);
        if (!buf) continue;
        bytes += buf.length;
        if (bytes > maxBytes) { stop = `the search reached its limit of ${maxBytes} bytes`; return; }
        filesScanned++;
        const halt = visit(file, buf.toString('utf8'), timeUp);
        if (halt) { stop = halt; return; }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') continue; // listed by git, deleted in the working tree
        stop = `${file} could not be searched (${error instanceof Error ? error.message : String(code ?? 'error')})`;
        return;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(READ_CONCURRENCY, files.length) }, worker));
  return stop ? { complete: false, reason: stop, filesScanned } : { complete: true, filesScanned };
}

/**
 * Find the occurrences of each target's name that the graph does not explain.
 * Never throws: a failure is an incomplete scan with its reason.
 */
export async function findUnexplainedUses(root: string, targets: readonly UseTarget[], opts: UseScanOptions = {}): Promise<UseScan> {
  const uses: UseScan['uses'] = new Map();
  if (targets.length === 0) return { complete: true, uses, filesScanned: 0 };

  // The targets by name: one pass over each file's identifiers serves every target.
  const byName = new Map<string, UseTarget[]>();
  for (const t of targets) byName.set(t.name, [...(byName.get(t.name) ?? []), t]);
  // One pattern for every name, longest first, then an identifier-boundary check: the same
  // occurrences as splitting each file into identifiers, without tokenizing every file. A match
  // that fails the check lies inside a longer identifier, where no whole name can start.
  const names = [...byName.keys()].filter(n => WORD.test(n)).sort((a, b) => b.length - a.length || (a < b ? -1 : 1));
  const NAMES = names.length > 0 ? new RegExp(names.map(n => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g') : null;
  // Remaining explained occurrences per target, keyed `file\0line`.
  const explained = new Map(targets.map(t => {
    const m = new Map<string, number>();
    for (const s of t.explainedSites) m.set(`${s.file}\0${s.line}`, (m.get(`${s.file}\0${s.line}`) ?? 0) + 1);
    return [t.id, m] as const;
  }));

  // Files are read concurrently, so the examples kept are the first by file and line, not the
  // first found: the same repository gives the same answer.
  const before = (a: UnexplainedUse, b: UnexplainedUse) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line);
  const record = (id: string, use: UnexplainedUse) => {
    const cur = uses.get(id) ?? { count: 0, examples: [] };
    cur.count++;
    if (cur.examples.length < MAX_EXAMPLES || before(use, cur.examples[cur.examples.length - 1]) < 0) {
      cur.examples.push(use);
      cur.examples.sort(before);
      if (cur.examples.length > MAX_EXAMPLES) cur.examples.pop();
    }
    uses.set(id, cur);
  };

  const scanFile = (file: string, text: string, timeUp: () => string | undefined): string | void => {
    const ext = extname(file).toLowerCase();
    const name = basename(file);
    let lineStarts: number[] | undefined;
    const lineOf = (at: number): number => {
      lineStarts ??= (() => { const s = [0]; for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) s.push(i + 1); return s; })();
      let lo = 0, hi = lineStarts.length - 1;
      while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (lineStarts[mid] <= at) lo = mid; else hi = mid - 1; }
      return lo;
    };
    const lineText = (line: number) => {
      const end = line + 1 < lineStarts!.length ? lineStarts![line + 1] - 1 : text.length;
      return text.slice(lineStarts![line], end).trim().slice(0, 160);
    };
    let imports: Array<[number, number]> | undefined;
    // A default export can be imported under any name, so its own name is no measure of its uses.
    for (const t of targets) {
      if (t.filePath === file && isDefaultExport(text, t.startIndex)) {
        const line = lineOf(t.startIndex);
        record(t.id, { file, line: line + 1, text: `default export, importable under any name: ${lineText(line)}`.slice(0, 160) });
      }
    }
    if (!NAMES) return;
    const found = new RegExp(NAMES.source, NAMES.flags);
    for (let m = found.exec(text); m; m = found.exec(text)) {
      if (wordCharBefore(text, m.index) || wordCharAt(text, m.index + m[0].length)) continue;
      const matching = byName.get(m[0])!;
      const late = timeUp();
      if (late) return late;
      const at = m.index;
      const len = m[0].length;
      for (const t of matching) {
        if (t.ownFileOnly && file !== t.filePath && !isTestFile(file)) continue; // no other file but a test can name it
        if (file === t.filePath && at >= t.startIndex && at < t.endIndex) continue; // declaration and own body
        const line = lineOf(at);
        if (isInComment(text, lineStarts!, line, at, ext, name)) continue;
        if (isPathSegmentInString(text, lineStarts![line], at, len)) continue;
        if (!opts.countImports) imports ??= importSpans(text, ext, name);
        if (imports?.some(([s, e]) => at >= s && at < e) && !isRenamed(text, at, len)) continue;
        const key = `${file}\0${line + 1}`;
        const left = explained.get(t.id)!;
        const n = left.get(key) ?? 0;
        if (n > 0) { left.set(key, n - 1); continue; }
        record(t.id, { file, line: line + 1, text: lineText(line) });
      }
    }
  };

  const walked = await walkWorkingTree(root, opts, scanFile);
  return walked.complete ? { complete: true, uses, filesScanned: walked.filesScanned } : { complete: false, reason: walked.reason, uses, filesScanned: walked.filesScanned };
}

const MODULE_LOCAL_EXT = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);

/**
 * Whether a TypeScript or JavaScript file is a module: an `import` or `export` statement, or an
 * `.mts`/`.cts`/`.mjs`/`.cjs` file. CommonJS markers are not enough, since a UMD or browser script
 * guards `module.exports` and still defines globals. Comments and strings are blanked first, so
 * "import this file with a script tag" in a comment does not count. A file that is not a module is
 * a script whose top-level names are global.
 */
export function isModuleFile(file: string, text: string): boolean {
  const ext = extname(file).toLowerCase();
  if (!MODULE_LOCAL_EXT.has(ext)) return false;
  return ['.mts', '.cts', '.mjs', '.cjs'].includes(ext)
    || /^[ \t]*(?:import(?:[ \t]+[\w*{'"]|[ \t]*[{*'"])|export(?:[ \t]+|[ \t]*[{*=]))/m.test(maskNonCode(text, 'js'));
}

/**
 * Whether a TypeScript or JavaScript declaration can only be named in its own file: a function or
 * variable declared at the start of a line (so at module level), with no `export` before it on that
 * line or the line above, in a module ({@link isModuleFile}; pass `isModule` when it is known for
 * the file). Re-exporting the name (`export { name }`, `module.exports = { name }`) is an
 * occurrence in the same file, which the search still counts. Test files are searched anyway (a
 * test may reach a private function by name, as `rewire` does). No other language qualifies: Go,
 * Rust and others share names across files in ways a file boundary does not show (change:
 * fix-unproven-absence-verdicts, design rule 2).
 */
export function isModuleLocal(file: string, text: string, name: string, startIndex: number, isModule = isModuleFile(file, text)): boolean {
  if (!isModule || !MODULE_LOCAL_EXT.has(extname(file).toLowerCase()) || !WORD.test(name)) return false;
  const lineStart = text.lastIndexOf('\n', Math.max(0, startIndex - 1)) + 1;
  const lineEnd = text.indexOf('\n', lineStart);
  const line = text.slice(lineStart, lineEnd === -1 ? text.length : lineEnd);
  // `export` (or `export default`, or a decorator's line) may stand alone on the line above.
  const above = text.slice(Math.max(0, lineStart - 200), lineStart).replace(/\s+$/, '');
  if (/(?:^|[\s;}])export(?:\s+default)?$/.test(above)) return false;
  const id = escapeRegExp(name);
  return new RegExp(`^(?:async[ \\t]+)?function[ \\t]*\\*?[ \\t]*${id}[ \\t]*[<(]|^(?:const|let|var)[ \\t]+${id}[ \\t]*[:=]`).test(line);
}

/** One sentence naming the unexplained uses, for a reason or a crossing's detail. */
export function describeUnexplainedUses(name: string, found: { count: number; examples: UnexplainedUse[] }): string {
  const where = found.examples.map(e => `${e.file}:${e.line}`).join(', ');
  return `"${name}" appears ${found.count} time(s) in source that the call graph does not explain (for example ${where}), so "no caller" is not established.`;
}
