/**
 * Declared file ownership from the repository's CODEOWNERS file
 * (change: add-codeowners-ownership-evidence).
 *
 * A pure function of the path: GitHub-format patterns, the last matching rule wins. No git
 * history, no network call, no model. Ownership is never inferred from authorship.
 *
 * Exact or "not assessed". CODEOWNERS is repository content, so every limit is closed:
 *   - the file is read once, confined to the repository root, never through a symbolic link, and
 *     only below GitHub's own 3 MB limit (GitHub does not load a larger file);
 *   - patterns are matched by a linear two-pointer matcher, never a generated regular expression,
 *     and each resolution spends from a caller-supplied work budget;
 *   - an owner is emitted only when it is a handle (`@user`, `@org/team`) or an email address;
 *   - a rule this module cannot read with certainty is never guessed. A rule whose PATTERN is not
 *     read stops the walk for every path that reaches it; a rule whose OWNERS are not read stops it
 *     for the paths its pattern matches. Either way that path is "not assessed", never "unowned".
 *
 * Pattern semantics (GitHub's documented subset of gitignore):
 *   - a leading `/` anchors at the repository root; so does a `/` in the middle;
 *   - a pattern with no `/` (or only a trailing one) matches at any depth;
 *   - a trailing `/` matches everything below that directory, never a file of that name;
 *   - `*` matches within one path segment, and as a whole final segment it matches direct children
 *     only (`docs/*` does not match `docs/a/b.md`); `**` matches across segments; `?` one character;
 *   - any other final segment also matches everything below a directory of that name;
 *   - matching is case-sensitive.
 * Forms GitHub documents as not working (`!` negation, `[ ]` ranges, `\#`), and forms whose
 * behavior it does not document (`#` inside a pattern, escapes other than `\ `, `**` joined to
 * other characters, `?` against a non-ASCII path), are "not read".
 */

import { lstat, readdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { readFileConfined } from '../../utils/path-confinement.js';

/** GitHub does not load a CODEOWNERS file over 3 MB; a file at or past 3,000,000 bytes is not read. */
export const CODEOWNERS_MAX_BYTES = 2_999_999;
/** Where GitHub looks, in its order; the first file found is the only one used. */
export const CODEOWNERS_LOCATIONS = ['.github/CODEOWNERS', 'CODEOWNERS', 'docs/CODEOWNERS'] as const;
/** Other forges' locations: seen only to say the format is unsupported. */
const FOREIGN_LOCATIONS = ['.gitlab/CODEOWNERS', '.bitbucket/CODEOWNERS'] as const;

const MAX_PATTERN_CHARS = 1024;
const MAX_PATH_CHARS = 4096;
const MAX_OWNER_CHARS = 254;
/** Rule lines read. Past it the file is not assessed: the last rule wins, so a cut list is a wrong one. */
export const CODEOWNERS_MAX_RULES = 100_000;
/** Distinct owner lists remembered while parsing; past it a list is simply read again. */
const MAX_OWNER_LISTS = 10_000;
const NO_OWNERS: string[] = [];

/** `**` in a compiled pattern: zero or more whole path segments. */
const STAR = 0;
/** `*` as a whole segment: exactly one path segment. */
const ANY = 1;
/**
 * A segment glob (`*`, `?`). `pre`/`suf` are set when it is one `*` between two literals, the
 * common `*.ext` and `name*` forms, which then match by two string comparisons.
 */
interface Glob { glob: string; pre?: string; suf?: string }
/** One compiled element: a wildcard marker, a literal segment, or a segment glob. */
type Element = typeof STAR | typeof ANY | string | Glob;

function compileGlob(glob: string): Glob {
  const star = glob.indexOf('*');
  if (star === -1 || glob.includes('?') || glob.indexOf('*', star + 1) !== -1) return { glob };
  return { glob, pre: glob.slice(0, star), suf: glob.slice(star + 1) };
}

interface CompiledPattern {
  elements: Element[];
  /** The pattern holds `?`, whose unit (byte or character) is not documented for non-ASCII text. */
  question: boolean;
  /**
   * The longest literal run of the pattern inside one segment. A path that matches must hold it,
   * so one substring test rejects most rules before the matcher runs. Empty when there is none.
   */
  needle: string;
}

export interface CodeownersRule {
  /** 1-based line in the file. */
  line: number;
  /** Absent when the pattern was not read: the rule then stops every path that reaches it. */
  match?: CompiledPattern;
  /** Validated owners, in file order, each once. Empty: the rule declares the path unowned. */
  owners: readonly string[];
  /** Why the rule was not read. With `match` present only its owners were not read. */
  unread?: string;
}

export interface ParsedCodeowners {
  rules: CodeownersRule[];
  /** Rules not read (skipped). Each keeps its reason, which a resolution that reaches it states. */
  unreadRules: number;
}

export type Codeowners =
  | ({ status: 'assessed'; file: string; /** Other CODEOWNERS files present, which GitHub ignores. */ alsoFound: string[] } & ParsedCodeowners)
  | { status: 'no-codeowners' }
  | { status: 'unsupported-format'; file: string; reason: string }
  | { status: 'unreadable'; file: string; reason: string };

export type OwnerResolution =
  | { kind: 'owned'; owners: readonly string[]; line: number }
  /** The last matching rule names no owner: the file is declared unowned. */
  | { kind: 'declared-unowned'; line: number }
  /** No rule matches. */
  | { kind: 'uncovered' }
  | { kind: 'not-assessed'; reason: string; line?: number };

/** Work a resolution may spend, in matcher steps; shared across calls by the caller. */
export interface WorkBudget { left: number }

// ── Owners ───────────────────────────────────────────────────────────────────

const USER = /^@[A-Za-z0-9_-]{1,100}$/;
const TEAM = /^@[A-Za-z0-9-]{1,100}\/[A-Za-z0-9._-]{1,100}$/;
const EMAIL = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,180}\.[A-Za-z]{2,63}$/;

/** A handle or an email address, in a bounded safe alphabet; anything else is not an owner. */
export function isOwnerToken(token: string): boolean {
  return token.length <= MAX_OWNER_CHARS && (USER.test(token) || TEAM.test(token) || EMAIL.test(token));
}

// ── Patterns ─────────────────────────────────────────────────────────────────

/** Compile one pattern (escapes already resolved), or say why it is not read. */
function compilePattern(pattern: string): CompiledPattern | string {
  if (pattern.length > MAX_PATTERN_CHARS) return `its pattern is longer than ${MAX_PATTERN_CHARS} characters`;
  // eslint-disable-next-line no-control-regex -- control characters are exactly what is refused
  if (/[\u0000-\u001f\u007f-\u009f\ufeff\ufffd]/.test(pattern)) return 'its pattern holds a control character or bytes that are not valid UTF-8';
  if (pattern.startsWith('!')) return 'it uses `!` negation, which GitHub does not support';
  if (pattern.includes('[') || pattern.includes(']')) return 'it uses a `[ ]` character range, which GitHub does not support';
  if (pattern.includes('#')) return 'its pattern holds `#`, whose reading is not documented';
  if (pattern.includes('\\')) return 'its pattern holds a backslash in a form whose reading is not documented';
  if (pattern.includes('***')) return 'its pattern holds `***`, which GitHub rejects';
  if (pattern === '/') return 'its pattern is `/` alone';

  let segs = pattern.split('/');
  if (segs[0] === '') segs = segs.slice(1);
  // No `/` except a trailing one: the pattern matches at any depth.
  else if ((segs.length === 1 || (segs.length === 2 && segs[1] === '')) && segs[0] !== '**') segs = ['**', ...segs];
  // A trailing `/`: everything below the directory.
  if (segs.length > 1 && segs[segs.length - 1] === '') segs[segs.length - 1] = '**';

  const elements: Element[] = [];
  const last = segs.length - 1;
  for (let i = 0; i <= last; i++) {
    const seg = segs[i];
    if (seg === '') return 'its pattern holds an empty path segment';
    if (seg === '.' || seg === '..') return 'its pattern holds a `.` or `..` segment';
    if (seg === '**') {
      if (i > 0 && segs[i - 1] === '**') return 'its pattern holds two `**` segments side by side';
      // Alone or last: one or more segments below. First or in the middle: zero or more.
      if (i === last) elements.push(ANY, STAR);
      else elements.push(STAR);
      continue;
    }
    if (seg.includes('**')) return 'its pattern joins `**` to other characters, whose reading is not documented';
    if (seg === '*') { elements.push(ANY); continue; }
    elements.push(seg.includes('*') || seg.includes('?') ? compileGlob(seg) : seg);
    // A final named segment also matches everything below a directory of that name.
    if (i === last) elements.push(STAR);
  }
  let needle = '';
  for (const run of pattern.split(/[/*?]/)) if (run.length > needle.length) needle = run;
  return { elements, question: pattern.includes('?'), needle };
}

/** `*` (any run) and `?` (one character) against one path segment; linear two-pointer, no regex. */
function globSegment(el: Glob, seg: string, budget: WorkBudget): boolean {
  if (el.pre !== undefined && el.suf !== undefined) {
    return seg.length >= el.pre.length + el.suf.length && seg.startsWith(el.pre) && seg.endsWith(el.suf);
  }
  const glob = el.glob;
  let g = 0;
  let s = 0;
  let star = -1;
  let mark = 0;
  while (s < seg.length) {
    budget.left--;
    if (g < glob.length && glob[g] === '*') { star = g++; mark = s; }
    else if (g < glob.length && (glob[g] === '?' || glob[g] === seg[s])) { g++; s++; }
    else if (star >= 0) { g = star + 1; s = ++mark; }
    else return false;
  }
  while (g < glob.length && glob[g] === '*') g++;
  return g === glob.length;
}

/** The compiled elements against a path's segments; the same two-pointer walk, one level up. */
function matchElements(elements: readonly Element[], segs: readonly string[], budget: WorkBudget): boolean {
  let e = 0;
  let s = 0;
  let star = -1;
  let mark = 0;
  while (s < segs.length) {
    budget.left--;
    const el = e < elements.length ? elements[e] : undefined;
    if (el === STAR) { star = e++; mark = s; }
    else if (el !== undefined && (el === ANY || (typeof el === 'string' ? el === segs[s] : globSegment(el as Glob, segs[s], budget)))) { e++; s++; }
    else if (star >= 0) { e = star + 1; s = ++mark; }
    else return false;
  }
  while (e < elements.length && elements[e] === STAR) e++;
  return e === elements.length;
}

// ── Parsing ──────────────────────────────────────────────────────────────────

/** A GitLab section header: `[Name]`, `^[Name]`, `[Name][2]`, alone or before default owners. */
const GITLAB_SECTION = /^\^?\[[^\]]+\](?:\[\d+\])?(?:[ \t]|$)/;
/** Bitbucket code-owners syntax: a group definition or a settings line. */
const BITBUCKET_LINE = /^(?:@@@|CODEOWNERS\.(?:destination_branch_pattern|source_branch_exclusion_pattern|toplevel\.))/;

/**
 * Parse CODEOWNERS text in the GitHub format. Returns the rules, or the reason the file is refused
 * whole (another forge's format, or too many rules): a partial rule list would be a wrong one.
 */
export function parseCodeowners(text: string): ParsedCodeowners | { refused: 'unsupported-format' | 'unreadable'; reason: string } {
  const rules: CodeownersRule[] = [];
  /** Owner-list text → its owners, or null when one of them is not an owner. */
  const ownerLists = new Map<string, string[] | null>();
  let unreadRules = 0;
  let line = 0;
  let start = 0;
  while (start <= text.length) {
    let end = text.indexOf('\n', start);
    if (end === -1) end = text.length;
    line++;
    let raw = text.slice(start, end);
    start = end + 1;
    if (raw.endsWith('\r')) raw = raw.slice(0, -1);
    let i = 0;
    while (i < raw.length && (raw[i] === ' ' || raw[i] === '\t')) i++;
    if (i === raw.length || raw[i] === '#') continue;
    const first = raw[i];
    if ((first === '[' || first === '^') && GITLAB_SECTION.test(raw.slice(i, i + 512))) return { refused: 'unsupported-format', reason: `uses GitLab section syntax (line ${line}); only the GitHub format is read` };
    if ((first === '@' || first === 'C') && BITBUCKET_LINE.test(raw.slice(i, i + 64))) return { refused: 'unsupported-format', reason: `uses Bitbucket code-owners syntax (line ${line}); only the GitHub format is read` };
    if (rules.length >= CODEOWNERS_MAX_RULES) return { refused: 'unreadable', reason: `holds more than ${CODEOWNERS_MAX_RULES.toLocaleString('en-US')} rules, which is past the limit read here` };

    // The pattern runs to the first unescaped space or tab. `\ ` is a literal space; any other
    // backslash is kept so the compile step refuses the pattern.
    const from = i;
    let escaped = false;
    for (; i < raw.length && raw[i] !== ' ' && raw[i] !== '\t'; i++) {
      if (raw[i] === '\\' && raw[i + 1] === ' ') { escaped = true; i++; }
    }
    const pattern = escaped ? raw.slice(from, i).replaceAll('\\ ', ' ') : raw.slice(from, i);
    // Rules of a large file mostly repeat a few owner lists: each distinct list is read once.
    const ownersText = raw.slice(i);
    let owners = ownerLists.get(ownersText);
    if (owners === undefined) {
      owners = [];
      const seen = new Set<string>();
      while (owners && i < raw.length) {
        while (i < raw.length && (raw[i] === ' ' || raw[i] === '\t')) i++;
        if (i === raw.length || raw[i] === '#') break;
        let j = i;
        while (j < raw.length && raw[j] !== ' ' && raw[j] !== '\t') j++;
        const token = raw.slice(i, j);
        i = j;
        // One bad owner and the whole list is not read: a partial owner list is a wrong one.
        if (!isOwnerToken(token)) owners = null;
        else if (!seen.has(token)) { seen.add(token); owners.push(token); }
      }
      if (ownerLists.size < MAX_OWNER_LISTS) ownerLists.set(ownersText, owners);
    }

    const compiled = compilePattern(pattern);
    const unread = typeof compiled === 'string' ? compiled
      : owners === null ? 'it names an owner that is not a handle (`@user`, `@org/team`) or an email address' : undefined;
    if (unread) unreadRules++;
    rules.push({ line, match: typeof compiled === 'string' ? undefined : compiled, owners: unread || !owners ? NO_OWNERS : owners, unread });
  }
  return { rules, unreadRules };
}

// ── Resolution ───────────────────────────────────────────────────────────────

/**
 * The declared owners of one repository-relative path (`/`-separated, no leading `/`): the last
 * rule that matches wins. A rule that was not read is never skipped over.
 */
export function resolveOwners(
  codeowners: ParsedCodeowners,
  path: string,
  budget: WorkBudget = { left: Number.POSITIVE_INFINITY },
): OwnerResolution {
  if (path.length === 0 || path.length > MAX_PATH_CHARS) return { kind: 'not-assessed', reason: 'the path is empty or too long to match' };
  const segs = path.split('/');
  if (segs.some(s => s === '' || s === '.' || s === '..')) return { kind: 'not-assessed', reason: 'the path is not a repository-relative file path' };
  // eslint-disable-next-line no-control-regex -- ASCII is the range tested
  const nonAscii = /[^\u0000-\u007f]/.test(path);
  for (let i = codeowners.rules.length - 1; i >= 0; i--) {
    const rule = codeowners.rules[i];
    if (!rule.match) return { kind: 'not-assessed', line: rule.line, reason: `the rule at line ${rule.line} was not read: ${rule.unread}` };
    if (budget.left-- <= 0) return { kind: 'not-assessed', reason: 'the matching work limit was reached' };
    if (rule.match.question && nonAscii) return { kind: 'not-assessed', line: rule.line, reason: `the rule at line ${rule.line} uses \`?\`, whose reading against a non-ASCII path is not documented` };
    if (!path.includes(rule.match.needle) || !matchElements(rule.match.elements, segs, budget)) continue;
    if (rule.unread) return { kind: 'not-assessed', line: rule.line, reason: `the rule at line ${rule.line} was not read: ${rule.unread}` };
    return rule.owners.length ? { kind: 'owned', owners: rule.owners, line: rule.line } : { kind: 'declared-unowned', line: rule.line };
  }
  return { kind: 'uncovered' };
}

// ── Location ─────────────────────────────────────────────────────────────────

const errorCode = (err: unknown): string | undefined => (err as NodeJS.ErrnoException | undefined)?.code;

/** The names in a directory, or none when it does not exist. Any other failure throws. */
async function names(dir: string): Promise<Set<string>> {
  try {
    return new Set(await readdir(dir));
  } catch (err) {
    if (errorCode(err) === 'ENOENT' || errorCode(err) === 'ENOTDIR') return new Set();
    throw err;
  }
}

/**
 * What git would hold at `rel` (`dir/CODEOWNERS` or `CODEOWNERS`): a file, a symbolic link, or
 * nothing. Names are compared exactly, so a case-insensitive file system cannot find `codeowners`.
 * A directory reached through a symbolic link holds nothing for git, which stores the link itself.
 */
async function entryAt(root: string, rootNames: Set<string>, rel: string): Promise<'file' | 'symlink' | 'absent'> {
  const parts = rel.split('/');
  let dir = root;
  if (parts.length === 2) {
    if (!rootNames.has(parts[0])) return 'absent';
    dir = join(root, parts[0]);
    if (!(await lstat(dir)).isDirectory()) return 'absent';
  }
  const name = parts[parts.length - 1];
  if (!(parts.length === 2 ? await names(dir) : rootNames).has(name)) return 'absent';
  const st = await lstat(join(dir, name));
  return st.isSymbolicLink() ? 'symlink' : st.isFile() ? 'file' : 'absent';
}

/**
 * Find and parse the repository's CODEOWNERS file. Never throws: every failure is a status with a
 * reason. The repository root, which the three locations are relative to, is `levelsUp`
 * directories above `dir`, counted from `dir`'s real path so a linked `dir` cannot redirect it.
 */
export async function loadCodeowners(dir: string, levelsUp = 0): Promise<Codeowners> {
  let file = 'CODEOWNERS';
  try {
    let root: string;
    try {
      root = await realpath(dir);
      if (levelsUp > 0) root = await realpath(join(root, ...Array.from({ length: levelsUp }, () => '..')));
    } catch (err) {
      if (errorCode(err) === 'ENOENT' || errorCode(err) === 'ENOTDIR') return { status: 'no-codeowners' };
      throw err;
    }
    const rootNames = await names(root);
    const present: Array<{ rel: string; kind: 'file' | 'symlink' }> = [];
    for (const rel of CODEOWNERS_LOCATIONS) {
      const kind = await entryAt(root, rootNames, rel);
      if (kind !== 'absent') present.push({ rel, kind });
    }
    if (present.length === 0) {
      for (const rel of FOREIGN_LOCATIONS) {
        if ((await entryAt(root, rootNames, rel)) !== 'absent') {
          return { status: 'unsupported-format', file: rel, reason: 'is another forge\'s code-owners file; only the GitHub format and locations are read' };
        }
      }
      return { status: 'no-codeowners' };
    }
    file = present[0].rel;
    if (present[0].kind === 'symlink') return { status: 'unreadable', file, reason: 'is a symbolic link; GitHub reads the link itself, not the file it names' };
    if ((await lstat(join(root, file))).size > CODEOWNERS_MAX_BYTES) {
      return { status: 'unreadable', file, reason: 'is 3 MB or larger; GitHub does not load a CODEOWNERS file over 3 MB' };
    }
    const parsed = parseCodeowners(await readFileConfined(root, file, CODEOWNERS_MAX_BYTES, true));
    if ('refused' in parsed) return { status: parsed.refused, file, reason: parsed.reason };
    return { status: 'assessed', file, alsoFound: present.slice(1).map(p => p.rel), ...parsed };
  } catch (err) {
    // The error text can hold an absolute path; only its code is repeated.
    return { status: 'unreadable', file, reason: `could not be read (${errorCode(err) ?? 'read failed'})` };
  }
}
