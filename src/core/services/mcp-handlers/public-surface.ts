/**
 * MCP handler: certify_public_surface (change: add-public-api-surface-contract).
 *
 * Two conclusion modes over a package/module's exported public surface:
 *  - No base ref → return the PUBLIC SURFACE: the exported symbols and their signatures.
 *  - A base ref  → return the BREAKING-CHANGE VERDICT for the current diff: each changed
 *    public symbol classified `breaking | non-breaking | potentially-breaking`, each
 *    breaking one paired with the consumers it breaks (in-repo, plus indexed sibling repos
 *    under `federation`) and split into `breaking-consumed` / `breaking-unconsumed-in-index`,
 *    plus an overall summary. Breaking findings accepted in the checked-in baseline are
 *    listed as accepted instead of as findings (change: add-public-surface-acceptance-baseline).
 *
 * Deterministic, no LLM, no type checker, no build. Conservative by construction: a
 * change that cannot be proven compatible from the available signatures is
 * `potentially-breaking`, never silently `non-breaking`. Renamed exports are reported
 * as renames (not remove+add) via the symbol-identity continuity map (change:
 * add-symbol-identity-continuity). External/unindexed consumers are disclosed as a
 * known-unknowable boundary rather than implied to be absent.
 */

import { escapeRegExp } from '../../../utils/misc.js';
import { isModuleCaller, callerLabel } from '../../analyzer/call-graph-types.js';
import { readFile, realpath } from 'node:fs/promises';
import { closeSync, existsSync, fstatSync, openSync, readSync } from 'node:fs';
import { readDependencyGraphCached } from './artifact-cache.js';
import { readFileConfined, safeJoin } from '../../../utils/path-confinement.js';
import { isAbsolute, join, relative, sep } from 'node:path';
import { gitPathArgs } from '../../../utils/git-args.js';
import { validateDirectory, readCachedContext, diagnoseIndexUnservable } from './utils.js';
import { isShortenedSignature } from '../../analyzer/call-graph-extract.js';
import { assembleBoundary, computeStaleness } from './confidence-boundary.js';
import { parseJSExports, extractsExports } from '../../analyzer/import-parser.js';
import { detectLanguage } from '../../analyzer/signature-extractor.js';
import { isTestFile } from '../../analyzer/test-file.js';
import { CallGraphBuilder, serializeCallGraph, accessorKindOfSignature } from '../../analyzer/call-graph.js';
import type { SerializedCallGraph } from '../../analyzer/call-graph.js';
import { hashSpan } from '../../decisions/anchor.js';
import { execFileGit as execFileAsync } from '../../../utils/git-exec.js';
import {
  computeContinuity,
  normalizedBodyHash,
  type DisappearedSymbol,
  type AppearedSymbol,
} from '../../analyzer/continuity.js';
import {
  classifySignatureChange,
  parseSignature,
  signatureClassifiable,
  overallClass,
  suggestedBump,
  BREAKING_SURFACE_RULE_CODES,
  type SurfaceChange,
  type SurfaceKind,
  type ChangeClass,
  type SurfaceRuleCode,
  type SuggestedBump,
} from '../../analyzer/public-surface.js';
import { FINDING_CODE_REGISTRY, type GovernanceFinding } from './enforcement-policy.js';
import { resolveFederationScope, findCrossRepoConsumersBatch } from '../../federation/resolver.js';
import { PUBLIC_SURFACE_BASELINE_REL_PATH } from '../../../constants.js';
import {
  anchorsToCheck,
  applyAcceptedBaseline,
  readAcceptedBaseline,
  type AcceptedBreakage,
  type DecisionCurrency,
} from './public-surface-baseline.js';
import { MAX_LISTED, checkKnownUses, type ChangedExportUses, type UseCompatibility } from './use-compatibility.js';
import { isPublished, type PublishedVerdict } from './published-package.js';
import { verifyDecisionCurrent } from './claim-verification.js';
import { loadDecisionStore } from '../../decisions/store.js';
import type { PendingDecision } from '../../../types/index.js';


const MAX_SURFACE = 500;
const MAX_CONSUMERS = 25;
const SOURCE_RE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|py)$/i;
/** Code extensions the canonical language map does not know (C/C++ headers, Python stubs, …). */
const EXTRA_CODE_RE = /\.(pyi|pyx|pxd|pyw|hxx|hh|inl|ipp|tpp|cu|cuh|mm|m|fs|fsi|fsx|vb|erl|hrl|clj|cljs|cljc|hs|lhs|ml|mli|zig|nim|jl|r|groovy|razor|cshtml|erb|rake|gemspec|coffee|pl|pm|ps1|psm1|zsh|fish|bat|cmd|sol|elm|purs|gleam|cr|hx|tcl|wat|move)$/i;

/**
 * A code file in a language whose public signatures are not classified. It never reaches the
 * classifier, so a diff that changes one cannot earn a `minor`/`patch` bump on its evidence. Built
 * from the canonical language map (so a Vue or shell file counts) plus a few extensions it does not
 * know; infrastructure files (Terraform, Bicep), tests, and non-code files do not count.
 */
function isUnclassifiedCode(path: string): boolean {
  if (SOURCE_RE.test(path) || isTestFile(path)) return false;
  const language = detectLanguage(path);
  if (language === 'Terraform' || language === 'Bicep') return false;
  return language !== 'unknown' || EXTRA_CODE_RE.test(path);
}

/** Word-bounded occurrences of `name` in `text`. */
function wordCount(text: string, name: string): number {
  return text.match(new RegExp(`(?<![\\w$])${escapeRegExp(name)}(?![\\w$])`, 'g'))?.length ?? 0;
}

export interface CertifyPublicSurfaceInput {
  directory: string;
  /** Diff the working tree's public surface against this ref. Omit to return the surface itself. */
  baseRef?: string;
  /** Cap the surface listing (surface mode). */
  maxResults?: number;
  /**
   * Certification is fatal on an unresolvable base by default: a verdict computed
   * against a base the caller did not ask for is not a certificate. Set this to accept
   * the disclosed main → master → HEAD~1 fallback instead (fix-cli-conclusion-honesty).
   */
  allowBaseFallback?: boolean;
  /** Opt-in: count consumers in indexed sibling repos (`.openlore/federation.json`) too. */
  federation?: boolean;
  /** Limit the federation census to these registry repo names (default: all). */
  federationRepos?: string[];
}

// ── exported-name extraction (the surface predicate, computable on any content) ──

/** A `/` may legally begin a regex literal only after one of these single-char (value-NOT-expected)
 *  tokens, or at line/file start. A `/` after an identifier, number, `)` or `]` is division. */
const REGEX_PRECEDERS = new Set(['', '(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '+', '-', '*', '%', '<', '>', '~', '^']);

/** A `/` may also begin a regex literal after one of these KEYWORDS, which expect a value next.
 *  Read as division, `return /{/.test(s)` left the regex's brace in the blanked copy, and every
 *  depth below it was wrong — which is how one line turned a whole file's declarations unreadable.
 *  RESERVED words only: `of`, `await` and `yield` are legal identifiers, so `of / 2` is division.
 *  Any of them can still be a PROPERTY name, which is why a preceding `.` disqualifies it. */
const REGEX_PRECEDING_KEYWORDS = new Set(['return', 'typeof', 'case', 'in', 'instanceof', 'void', 'delete', 'new', 'do', 'else', 'throw', 'default']);

/**
 * Blank out the CONTENT of string/template/regex literals and line/block comments so the export
 * regexes never match an `export …` that appears inside one (common in codegen/fixture source) —
 * a phantom that would otherwise read as an added/removed contract symbol.
 *
 * Single left-to-right state scan, NOT a pipeline of independent regexes: a string can contain
 * `//` (a URL), a comment can contain a quote, and a regex can contain a quote (`/can't/`), so the
 * only correct way to decide "am I in a string vs comment vs regex" is positionally. Hardening
 * history (each was a false-`non-breaking`): the original regex pipeline stripped `//` inside a
 * string; a string with no closing quote (or a regex's stray quote) then blanked to EOF, hiding
 * real declarations below. Fixes: a `'`/`"` string TERMINATES at a raw newline (JS strings can't
 * span one), and a regex literal is recognized only when a regex can legally start AND a closing
 * `/` exists on the same line — so a division operator never blanks a line. Delimiters and newlines
 * are preserved so positions/quote-balance are undisturbed.
 */
export function blankLiterals(content: string): string {
  let out = '';
  let i = 0;
  const n = content.length;
  let lastSig = ''; // last significant emitted char(s), for regex-vs-division disambiguation
  const setSig = (s: string): void => { lastSig = s; };
  /** Whether a value — and so a regex literal — may begin here: after a token, or after a keyword. */
  const valueExpected = (): boolean => {
    if (REGEX_PRECEDERS.has(lastSig)) return true;
    const tail = out.slice(-64).replace(/\s+$/, '');
    const word = /[A-Za-z_$][\w$]*$/.exec(tail);
    if (word === null || !REGEX_PRECEDING_KEYWORDS.has(word[0])) return false;
    // `o.return / 2` and `map.delete / n` are division: a property spelled like a keyword is a
    // property. Read as a keyword, the `/` opened a regex that ate the rest of the line — an
    // `export` after it vanished from the surface and was certified removed.
    return !/[.?]$/.test(tail.slice(0, tail.length - word[0].length).replace(/\s+$/, ''));
  };
  while (i < n) {
    const c = content[i];
    const c2 = content[i + 1];
    if (c === '/' && c2 === '/') {
      out += '  '; i += 2;
      while (i < n && content[i] !== '\n') { out += ' '; i++; }
    } else if (c === '/' && c2 === '*') {
      out += '  '; i += 2;
      while (i < n && !(content[i] === '*' && content[i + 1] === '/')) { out += content[i] === '\n' ? '\n' : ' '; i++; }
      if (i < n) { out += '  '; i += 2; }
    } else if (c === '"' || c === "'") {
      out += c; i++;
      while (i < n && content[i] !== c && content[i] !== '\n') {
        // A line continuation (`\` then a newline) KEEPS its newline. Emitting two spaces for it
        // dropped a line from the blanked copy, and every statement below shifted up by one —
        // which desynchronized the line-keyed comparison between the raw and blanked reads, so
        // every re-export under such a string vanished and a move read `breaking`.
        if (content[i] === '\\') { out += content[i + 1] === '\n' ? ' \n' : '  '; i += 2; continue; }
        out += ' '; i++;
      }
      if (i < n && content[i] === c) { out += c; i++; }
      setSig(c);
    } else if (c === '`') {
      out += '`'; i++;
      while (i < n && content[i] !== '`') {
        if (content[i] === '\\') { out += content[i + 1] === '\n' ? ' \n' : '  '; i += 2; continue; }
        out += content[i] === '\n' ? '\n' : ' '; i++;
      }
      if (i < n) { out += '`'; i++; }
      setSig('`');
    } else if (c === '/' && valueExpected() && hasClosingSlashOnLine(content, i + 1, n)) {
      // Regex literal: blank its body (so `/export function x/` is not a phantom export, and a quote
      // inside it does not open a string), then keep its flags.
      out += '/'; i++;
      let inClass = false;
      while (i < n && content[i] !== '\n' && !(content[i] === '/' && !inClass)) {
        if (content[i] === '\\') { out += '  '; i += 2; continue; }
        if (content[i] === '[') inClass = true;
        else if (content[i] === ']') inClass = false;
        out += ' '; i++;
      }
      if (i < n && content[i] === '/') { out += '/'; i++; }
      while (i < n && /[a-z]/i.test(content[i])) { out += content[i]; i++; } // flags
      setSig('/');
    } else {
      out += c; i++;
      if (!/\s/.test(c)) setSig(c);
    }
  }
  return out;
}

/** Is there an unescaped, non-char-class `/` (regex close) before the next newline starting at `from`? */
function hasClosingSlashOnLine(s: string, from: number, n: number): boolean {
  let inClass = false;
  for (let j = from; j < n && s[j] !== '\n'; j++) {
    if (s[j] === '\\') { j++; continue; }
    if (s[j] === '[') inClass = true;
    else if (s[j] === ']') inClass = false;
    // Any `/` closes it. Refusing one that opens a comment left `/a/*2` — legal JavaScript — with no
    // close at all, and `blankLiterals` then read its `/*` as a block comment and blanked the REST
    // OF THE FILE: every export on both sides vanished and a added required parameter read as
    // nothing. A comment's text is not read back as code because the misfire that leaked it (a
    // property spelled like a keyword) is gone, not because a close is refused.
    else if (s[j] === '/' && !inClass) return true;
  }
  return false;
}

/** A name one file re-exports: the specifier it comes from, and the name it is served by there. */
interface ReExport {
  source: string;
  local: string;
  target?: string;
  /** `true` means the specifier names a module that is in no file of the REPOSITORY. */
  missing?: boolean;
}

/** Reserved words that, when returned as an export "name" by parseJSExports, signal a parse glitch
 *  (e.g. `export const enum X` mis-parses to name "enum") and must not be treated as a contract symbol. */
const RESERVED_NAMES = new Set(['enum', 'interface', 'class', 'function', 'const', 'let', 'var', 'type', 'default', 'async', 'abstract', 'declare']);

/** Top-level exported names for a file's content, per language. Fail-soft (empty set) for unsupported. */
export function exportedNames(rawContent: string, language: string): Set<string> {
  const content = maskNonCode(rawContent, language);
  if (language === 'TypeScript' || language === 'JavaScript') {
    // Skip RE-EXPORTS (`export { x } from './a'`): their identity and breaking-ness are governed at
    // the definition site (tracked there), and counting them here double-reports a barrel'd symbol
    // (and turns a definition-site rename into a phantom remove+add at the barrel). Matches the
    // surface-listing path, which also filters re-exports.
    // The shared `parseJSExports` now recognizes modifier-prefixed exports directly —
    // `export async function` / `export function* gen` / `export abstract class`,
    // `export default async function foo` (name `foo`, not `async`), and the real name
    // of a `export const enum X` — so no per-consumer recovery is needed here. The
    // RESERVED_NAMES filter stays as a defense-in-depth glitch guard (e.g. an anonymous
    // `export default function () {}` still yields the bare `function` token).
    const names = new Set(
      parseJSExports(content)
        .filter((e) => !e.isReExport && e.name && e.name !== 'default' && !RESERVED_NAMES.has(e.name))
        .map((e) => e.name),
    );
    return names;
  }
  if (language === 'Python') {
    const names = new Set<string>();
    const re = /^(?:async\s+)?(?:def|class)\s+([A-Za-z][A-Za-z0-9_]*)/gm;
    let m: RegExpExecArray | null;
    while ((m = re.exec(content)) !== null) if (!m[1].startsWith('_')) names.add(m[1]);
    return names;
  }
  return new Set();
}

/**
 * The base line that declares exported `name` (a const, class, type, or an export list naming it),
 * whitespace-collapsed and bounded, so a later removal of a DIFFERENT declaration under the same name
 * is a different break. Literals and comments are blanked first, so an `export` inside a string or
 * comment never matches. Undefined when no single line can be found.
 */
function declarationLine(rawContent: string, name: string, language: string): DeclarationText | undefined {
  const blanked = maskNonCode(rawContent, language).split('\n');
  const raw = rawContent.split('\n');
  const id = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = language === 'Python'
    ? new RegExp(`^\\s*(?:async\\s+)?(?:def|class)\\s+${id}\\b`)
    : new RegExp(`\\bexport\\b.*(?:\\b(?:const|let|var|class|interface|type|enum|function|namespace)\\s+${id}\\b|[{,]\\s*${id}\\s*[,}]|\\bas\\s+${id}\\b)`);
  // Bounded per line: a minified line is not a declaration worth quadratic regex work.
  const hits: number[] = [];
  for (let i = 0; i < blanked.length; i++) if (blanked[i].length <= 2_000 && pattern.test(blanked[i])) hits.push(i);
  const index = hits[0];
  if (index === undefined) return undefined;
  // A trailing comment is not part of the declaration: `// v1` → `// v2` reported the declaration
  // as changed. (The blanked copy cannot locate it: it blanks a comment and a string alike.)
  const line = codeOnly(raw[index]).replace(/\s+/g, ' ').trim();
  const isVar = /\b(?:const|let|var)\s/.test(blanked[index]);
  // A variable's initializer is its value, not its contract, and may be a literal that has no place
  // in a committed baseline: the HEAD keeps only the declaration (`export const LIMIT: number`).
  // Equality is still decided on the FULL line, because for an un-annotated const the initializer
  // is the only contract there is.
  const head = (isVar ? line.replace(/\s*=(?!>).*$/, '') : line).slice(0, 300);
  // MORE THAN ONE line mentions the name: TypeScript MERGES interface blocks, and a declaration
  // plus its separate `export { X };` are two lines, of which this pass reads the first. Either
  // way one line is not the declaration, and comparing it certified a lost member as "the same".
  // The next-line test reads the BLANKED copy: a comment line and a template's body are blank
  // there, so the search skips them and lands on real code. Read from the raw text, a `*` bullet
  // inside a template literal passed as a comment marker and a continued statement read as whole.
  const whole = hits.length === 1 && provesEquality(line, id, blanked, index);
  return { head, full: line.slice(0, 300), whole };
}

/** What a declaration under the name declares: one meaning each, so two of ONE group is a skew. */
type DeclGroup = 'value' | 'type' | 'namespace';

/** Every declaration of a name in a file: what it declares, its whole text, and what it proves. */
interface Declarations {
  matches: ReadonlyArray<{ group: DeclGroup; text: string; topLevel: boolean; closed: boolean; exported: boolean }>;
  /** False when the brace scan did not balance, so no offset's nesting depth is proven. */
  trusted: boolean;
}

/** This reader's own cap on the text it scans for declarations. */
const DECLARATION_SCAN_LIMIT = 2_000_000;

/** This reader's own cap on how far ONE declaration may run before its extent is unproven. */
const DECLARATION_SPAN_LIMIT = 20_000;

/** Tokens a line can open with that CONTINUE the expression a `}` just closed, and that cannot
 *  begin a statement of their own. A depth-zero `}` closes a BODY as often as a type literal in a
 *  generic constraint — `export function N<T extends {\n  a: string\n}\n>(x: T): void;` — so the
 *  brace alone proves nothing: ending there lost a changed overload head and reported `non-breaking`.
 *  Only a token that could not start a statement proves the declaration runs on, which is why `(`,
 *  `[`, `` ` ``, `+`, `-` and `<` are NOT here: a line opening with one is read as the next
 *  statement, so an IIFE or a `[1, 2].forEach(…)` under a body is not read into the declaration.
 *  `as` and `satisfies` are contextual keywords, so `satisfies(N);` is a CALL of a function with
 *  that name: they continue a declaration only where no `(` follows them. A `}`, `)` or `]` opening
 *  a line is no continuation either — at depth zero there is nothing for it to close, and reading
 *  it as one carried a nested declaration's text over the brace that ended its enclosing one. */
const CONTINUES_AFTER_BODY = /^\s*(?:(?:as|satisfies)\b(?!\s*\()|extends\b|instanceof\b|in\b|=>|[.|&?:,>=])/;

function canContinueStatement(line: string): boolean {
  return !/^\s*(?:\}|@|export\b|declare\b|return\b|if\b|for\b|while\b|switch\b|try\b|throw\b|(?:const|let|var|function|class|type|interface|enum|namespace|abstract|async)\s)/.test(line);
}

/**
 * Where the declaration starting at `from` ENDS in `blanked`: at a `;` outside every bracket, or at
 * a line break after which no line of code can continue the statement. `closed` is false when this
 * reader's own span cap stopped it, so the text it read is not the whole declaration.
 *
 * The unit compared used to be one LINE, which proved nothing about a declaration that continued
 * below it: a wrapped overload head kept its first line while widening its return type, and a
 * member dropped from a multi-line interface changed nothing this reader read.
 */
function declarationSpan(blanked: string, lines: readonly string[], lineOf: readonly number[], from: number): { end: number; closed: boolean } {
  let depth = 0;
  let lastCode = '';
  for (let i = from; i < blanked.length; i++) {
    if (i - from > DECLARATION_SPAN_LIMIT) return { end: i, closed: false };
    const ch = blanked[i];
    if (ch === '{' || ch === '(' || ch === '[') depth++;
    else if (ch === '}' || ch === ')' || ch === ']') depth = Math.max(0, depth - 1);
    else if (depth === 0 && ch === ';') return { end: i + 1, closed: true };
    else if (depth === 0 && ch === '\n') {
      let next: string | undefined;
      for (let n = (lineOf[i] ?? 0) + 1; n < lines.length; n++) if (lines[n].trim() !== '') { next = lines[n]; break; }
      if (next === undefined) return { end: i, closed: true };
      // A CLOSED BODY ends the declaration: a function, class, interface or namespace needs no
      // semicolon, so reading on consumed the statement BELOW it — an edited `register(N);` was
      // reported as a changed declaration of `N`, which it was not. What follows a `}` continues it
      // only where it provably does: `as const`, `| null`, `.bind(null)`.
      if (lastCode === '}') { if (!CONTINUES_AFTER_BODY.test(next)) return { end: i, closed: true }; }
      else if (!canContinueStatement(next)) return { end: i, closed: true };
    }
    if (!/\s/.test(ch)) lastCode = ch;
  }
  return { end: blanked.length, closed: true };
}

/** Python has no regex literal and no brace nesting: `#` runs to the line's end, and a string may
 *  be triple-quoted. Masking it with the JS blanker read `a = b / c / d` as a regex and erased the
 *  code between the slashes, so Python gets its own length-preserving mask. */
export function maskPython(content: string): string {
  const out: string[] = [];
  const n = content.length;
  for (let i = 0; i < n; i++) {
    const c = content[i];
    // The `#` that OPENS a comment is KEPT; its body is erased. Blanking the marker too left the
    // mask with no `#` at all, so the reader that asks it where a comment begins could never be
    // told — and a `#` inside a string is erased, which is the pair of facts that question needs.
    if (c === '#') { out.push('#'); i++; while (i < n && content[i] !== '\n') { out.push(' '); i++; } if (i < n) out.push('\n'); continue; }
    if (c === '"' || c === "'") {
      const triple = content.startsWith(c.repeat(3), i);
      const q = triple ? c.repeat(3) : c;
      out.push(...q.split('').map(() => ' '));
      i += q.length;
      while (i < n) {
        if (content[i] === '\\') { out.push(' '); if (i + 1 < n) out.push(content[i + 1] === '\n' ? '\n' : ' '); i += 2; continue; }
        if (content.startsWith(q, i)) { out.push(...q.split('').map(() => ' ')); i += q.length - 1; break; }
        // An unterminated single-quoted string ends at the line break, which must survive.
        if (content[i] === '\n' && !triple) { out.push('\n'); break; }
        out.push(content[i] === '\n' ? '\n' : ' ');
        i++;
      }
      continue;
    }
    out.push(c);
  }
  return out.join('');
}

/**
 * The non-code mask for a file of `language`: Python's own mask, or the JavaScript blanker.
 *
 * Running `blankLiterals` on Python is not merely imprecise, it erases real code, because three
 * JavaScript constructs have no Python counterpart and none of them is line-bounded (issue #889):
 *
 *   - a backtick in a `#` comment or a docstring (`# use \`foo\``) opens a template literal that
 *     runs to the END OF THE FILE, so every declaration below it disappears;
 *   - a `/*` in a comment (`# see /* this`) opens a block comment with the same reach;
 *   - a backslash at a comment's end continues an apostrophe-opened string onto the next line.
 *
 * Each makes a declaration invisible to whatever reads the mask, and "not in the mask" reads
 * identically to "not in the file" — so a removed or changed export reported no change at all.
 * `maskPython` erases `#` comments and single- and triple-quoted strings, keeps every offset, and
 * has no construct that outlives its line except a triple-quoted string, which is Python's own.
 *
 * Callers that hold a path rather than a language pass `languageOfPath`.
 */
export function maskNonCode(content: string, language: string | undefined): string {
  return language === 'Python' ? maskPython(content) : blankLiterals(content);
}

/** The language name `maskNonCode` expects, for a caller that holds only a path. */
export function languageOfPath(path: string): string {
  return /\.pyi?$/.test(path) ? 'Python' : 'TypeScript';
}

/** The Python mask, once per file: it was rebuilt for every compared symbol. */
const maskedPython = new WeakMap<object, { content: string; masked: string }>();

/** Python declarations of `name`: every `def` and every `class`, each the text of its head, which
 *  ends at the `:` outside every bracket. A `@overload` stub set is several of them, so no single
 *  signature speaks for the name — read with no reader at all, a dropped stub compared equal and
 *  the pass reported `non-breaking`. Column zero IS top level here: indentation is the nesting. */
function readPythonDeclarations(file: { content: string }, name: string): Declarations | undefined {
  const content = file.content;
  const cachedMask = maskedPython.get(file);
  // Same reason as `fileScans`: the mask is only the mask of the text it was made from.
  const masked = cachedMask && cachedMask.content === content
    ? cachedMask.masked
    : ((): string => { const m = maskPython(content); maskedPython.set(file, { content, masked: m }); return m; })();
  const id = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // `async` sits before the keyword, and the two sibling readers in this file both allow it: without
  // it an `async def` name matched nothing, so an `@overload` set of them read as one declaration
  // and a dropped stub reported `non-breaking`.
  const pattern = new RegExp(`^([ \\t]*)(?:async[ \\t]+)?(def|class)[ \\t]+${id}(?![\\w$])`, 'gm');
  const matches: Array<{ group: DeclGroup; text: string; topLevel: boolean; closed: boolean; exported: boolean }> = [];
  let balanced = true;
  let m: RegExpExecArray | null;
  while ((m = pattern.exec(masked)) !== null) {
    let depth = 0;
    let end = masked.length;
    let closed = false;
    for (let i = m.index + m[0].length; i < masked.length; i++) {
      if (i - m.index > DECLARATION_SPAN_LIMIT) break;
      const ch = masked[i];
      if (ch === '(' || ch === '[' || ch === '{') depth++;
      else if (ch === ')' || ch === ']' || ch === '}') { if (depth === 0) { balanced = false; break; } depth--; }
      else if (ch === ':' && depth === 0) { end = i + 1; closed = true; break; }
    }
    // The comment is cut where the MASK says a `#` is one. Cutting every `#` in the raw text
    // truncated a default like `a: str = "#"` on both sides, so a parameter added after it
    // compared equal and the pass reported `non-breaking`.
    let text = '';
    for (let i = m.index; i < end; i++) {
      if (masked[i] === '#') { while (i < end && content[i] !== '\n') i++; if (i < end) text += '\n'; continue; }
      text += content[i];
    }
    text = text.replace(/\s+/g, ' ').trim();
    matches.push({ group: 'value', text, topLevel: m[1].length === 0, closed, exported: true });
  }
  return { matches, trusted: balanced };
}

/** Whether the code immediately above `at` is a statement-initial `export` — the keyword may sit on
 *  the line ABOVE a declaration's own keyword, where the statement's text does not hold it, and read
 *  that way a changed exported sibling counted as private and the pass said `non-breaking`. The scan
 *  walks back over whitespace (comments are already blanked) rather than over a fixed window, which
 *  a long comment between the two words pushed the keyword out of; and `o.export` is a PROPERTY, so
 *  a `.` or `?.` before the word means it belongs to the expression above, not to this declaration. */
function exportsAbove(blanked: string, at: number): boolean {
  let i = at - 1;
  while (i >= 0 && /\s/.test(blanked[i])) i--;
  if (i < 5 || blanked.slice(i - 5, i + 1) !== 'export') return false;
  let j = i - 6;
  // `\p{L}`, not `\w`: an identifier ending in the word (`ñexport`) is not the keyword either.
  if (j >= 0 && /[\p{L}\p{N}_$]/u.test(blanked[j])) return false;
  while (j >= 0 && /\s/.test(blanked[j])) j--;
  if (j < 0) return true;
  // A `.` that CLOSES an integer ends a numeric literal (`const x = 3.`), so the statement above
  // simply ended with one: read as a property access, the `export` below it was thrown away and
  // the declaration it exports read as module-private, which reported `non-breaking`. Asking only
  // whether a digit precedes the dot is not enough — `obj2.` and `0.1.` are property accesses on a
  // receiver that happens to end in one, so the run of digits must itself begin the literal.
  if (blanked[j] === '.') {
    let k = j - 1;
    while (k >= 0 && /[0-9_]/.test(blanked[k])) k--;
    // The run must BEGIN with a digit: `_1` and `_` are identifiers, and `_1.export` is a property
    // access, so a run that starts with `_` proved nothing about a literal.
    return k < j - 1 && /[0-9]/.test(blanked[k + 1]) && (k < 0 || !(blanked[k] === '.' || /[\p{L}$_]/u.test(blanked[k])));
  }
  return blanked[j] !== '?';
}

/**
 * Which declarations of `name` a file holds, each with the whole text of the declaration. Two
 * declarations of ONE meaning means the name's contract is spread over several of them — merged
 * `interface` blocks, an overload set — so no single signature speaks for it. Undefined when the
 * file was not read or is past this reader's cap: a file not read declares nothing it can count.
 */
interface FileScan {
  content: string;
  blanked: string;
  raw: readonly string[];
  blankedLines: readonly string[];
  depth: readonly number[];
  lineOf: readonly number[];
  lineStart: readonly number[];
  trusted: boolean;
  listed: ReadonlySet<string>;
}

/** Every file's scan is done ONCE. It was redone for each compared symbol — the blanked copy, the
 *  depth and line arrays, the export lists — which made a file of N exports cost O(N·file): 2,000
 *  declarations in one file took ten times as long as before the reader existed. Keyed on the file
 *  OBJECT, so nothing hashes a megabyte of source to find the cache. */
/** Keyed on the file OBJECT, so nothing hashes a megabyte of source to find the cache — and the
 *  content it was read from is kept, because a caller may hand the same object back with its
 *  `content` replaced. Serving the old scan for the new text would report a dropped overload as
 *  `non-breaking`. The check costs a reference comparison on the hit path. */
const fileScans = new WeakMap<object, FileScan>();

function scanFile(file: { content: string }): FileScan {
  const content = file.content;
  const hit = fileScans.get(file);
  if (hit && hit.content === content) return hit;
  const blanked = blankLiterals(content);
  const depth: number[] = new Array(blanked.length + 1);
  const lineOf: number[] = new Array(blanked.length + 1);
  const lineStart: number[] = [0];
  let d = 0;
  let ln = 0;
  // A closer with nothing open, or a file that does not close what it opened, means a literal this
  // reader failed to recognize left a stray brace: EVERY depth after it is wrong. The scan says so
  // rather than reading its own skew as "nothing is declared here" (see `overloadSkew`).
  let balanced = true;
  for (let i = 0; i < blanked.length; i++) {
    const ch = blanked[i];
    if (ch === '}' || ch === ')' || ch === ']') { if (d === 0) balanced = false; else d--; }
    depth[i] = d;
    lineOf[i] = ln;
    if (ch === '\n') { ln++; lineStart.push(i + 1); }
    if (ch === '{' || ch === '(' || ch === '[') d++;
  }
  // Names the file exports in a list of its OWN bindings (`export { run };`, `export default run`).
  // Such a list exports EVERY meaning of the name, so a declaration whose own line says nothing is
  // on the public surface all the same — read from the line alone, a dropped member of an exported
  // sibling read as "no change to the public surface" on a tree the compiler rejects.
  const listed = new Set<string>();
  for (const m of blanked.matchAll(/export\s+(?:type\s+)?\{([^{}]*)\}([^;\n]*)/g)) {
    if (/^\s*from\b/.test(m[2])) continue; // a re-export of another module's binding, not of this one's
    for (const part of m[1].split(',')) {
      const local = /^\s*(?:type\s+)?([A-Za-z_$][\w$]*)/.exec(part);
      if (local) listed.add(local[1]);
    }
  }
  for (const m of blanked.matchAll(/export\s+default\s+([A-Za-z_$][\w$]*)/g)) listed.add(m[1]);
  const scan: FileScan = {
    content,
    blanked,
    raw: content.split('\n'),
    blankedLines: blanked.split('\n'),
    depth,
    lineOf,
    lineStart,
    trusted: balanced && d === 0,
    listed,
  };
  fileScans.set(file, scan);
  return scan;
}

/** EVERY declaration in the file, grouped by name, in one pass. A regex per compared name scanned
 *  the whole file again for each of them, and so did the search for the statement's start, so a file
 *  of N exports cost O(N·file): 2,000 declarations in one file took ten times as long as before this
 *  reader existed. The declarations a diff never asks about cost one span each, which is bounded. */
function declarationsByName(file: { content: string }): ReadonlyMap<string, Declarations['matches']> {
  const hit = declarationIndex.get(file);
  // Same reason as `fileScans`: a file object handed back with replaced `content` must be re-read.
  if (hit && hit.content === file.content) return hit.byName;
  const { blanked, raw, blankedLines, depth, lineOf, lineStart, listed } = scanFile(file);
  const byName = new Map<string, Array<{ group: DeclGroup; text: string; topLevel: boolean; closed: boolean; exported: boolean }>>();
  // `function* N` has the star between the keyword and the name; requiring whitespace first missed
  // every generator overload, and allowing NO whitespace (`function\s*`) broke the keyword's own
  // word boundary, so the identifier `functionName` read as a declaration of `Name`.
  // The name class is UNICODE: `[A-Za-z_$]` would not have matched `ñoño`, and a declaration the
  // reader cannot see reads as one that did not change. The export parser upstream reads the same
  // class now (issue #890), so such a name reaches this reader; `import-parser.ts` pins the two
  // classes to each other, because a name one admits and the other cannot see is the same gap.
  const pattern = /\b(const|let|var|class|interface|type|enum|namespace|function)(?:\s+\*?|\s*\*)\s*([\p{L}_$][\p{L}\p{N}_$]*)/gu;
  let m: RegExpExecArray | null;
  while ((m = pattern.exec(blanked)) !== null) {
    const name = m[2];
    const nameAt = m.index + m[0].length - name.length;
    const line = lineOf[m.index] ?? 0;
    const ls = lineStart[line] ?? m.index;
    // The STATEMENT's start, not the line's: a `;` earlier on the line ended the span before the
    // declaration had begun, and the text read — which stopped short of the name — then matched on
    // both sides and was taken as proof that a wrapped declaration below it was unchanged. The
    // search stays INSIDE the line, since a `;` on an earlier line could never move the start.
    const semi = blanked.slice(ls, m.index).lastIndexOf(';');
    const at = semi < 0 ? ls : ls + semi + 1;
    const before = blanked.slice(at, m.index);
    // A keyword DECLARES only where it begins a statement. `export const cfg = 1 as const` ends in
    // one, so a bare call on the next line (`parse('x');`, no semicolon above it) matched as
    // `const parse` — a phantom second declaration of a name declared once, which withheld the
    // bump and served the reason "the name is declared more than once", false on its face. Nothing
    // but the modifiers may stand between the statement's start and the keyword.
    if (!/^\s*(?:(?:export|default|declare|abstract|async|public|private|protected|static|readonly|override)\s+)*$/.test(before)) {
      pattern.lastIndex = nameAt;
      continue;
    }
    const span = declarationSpan(blanked, blankedLines, lineOf, at);
    // The declaration's OWN characters, clipped to its span. Reading whole lines instead pulled in
    // whatever else shared the first or last line, so editing a NEIGHBOUR on that line read as a
    // change to this declaration and withheld the version bump over a change it could have proven.
    const endLine = lineOf[span.end - 1] ?? line;
    const text = raw.slice(line, endLine + 1)
      .map((l, i) => {
        const from = i === 0 ? at - ls : 0;
        const to = line + i === endLine ? span.end - (lineStart[endLine] ?? 0) : l.length;
        return codeOnly(l.slice(Math.max(0, from), Math.max(0, to)));
      })
      .join(' ').replace(/\s+/g, ' ').trim();
    const entry = {
      group: (m[1] === 'namespace' ? 'namespace' : m[1] === 'type' || m[1] === 'interface' ? 'type' : 'value') as DeclGroup,
      text,
      topLevel: (depth[m.index] ?? 1) === 0,
      // A span that stops before the name was never this declaration's.
      closed: span.closed && span.end > nameAt,
      // `export` must stand before the keyword IN THIS STATEMENT, or the file must list the name.
      // Read from the whole line, `export { helper } from './b.js'; type run = …` counted a
      // module-private declaration as public; read from the line alone, a declaration the file
      // exports in a list counted as private.
      exported: /\bexport\b/.test(before) || exportsAbove(blanked, at) || listed.has(name),
    };
    const list = byName.get(name);
    if (list) list.push(entry); else byName.set(name, [entry]);
    // Resume AT the name, not past it: the word read as a name may itself be the next statement's
    // declaration keyword. `const C = {…} as const` ends in `const`, and `obj.type` in `type`, so
    // `as const\nfunction parse(a: string): void;` read `function` as the name of a declaration
    // called `const` and swallowed the real head — a changed overload head then reported
    // `non-breaking` with a green `patch`. Progress is guaranteed: the name starts after the
    // keyword. (The per-name pattern this replaced was re-anchored at every offset, so it never
    // had this hole.)
    pattern.lastIndex = nameAt;
  }
  declarationIndex.set(file, { content: file.content, byName });
  return byName;
}

const declarationIndex = new WeakMap<object, { content: string; byName: ReadonlyMap<string, Declarations['matches']> }>();

function readDeclarations(file: { content: string } | undefined, name: string, path: string): Declarations | undefined {
  if (file === undefined || file.content.length > DECLARATION_SCAN_LIMIT) return undefined;
  if (/\.pyi?$/.test(path)) return readPythonDeclarations(file, name);
  return { matches: declarationsByName(file).get(name) ?? [], trusted: scanFile(file).trusted };
}

/** Every declaration line under the name, in file order, wherever it sits. */
function allDeclarationTexts(d: Declarations): string[] {
  return d.matches.map((x) => x.text);
}

/**
 * The CONTRACT text of one declaration: for a `const`/`let`/`var`, the declaration without its
 * initializer.
 *
 * `declarationLine` already draws this line for the move path — "a variable's initializer is its
 * value, not its contract" — and comparing the full text here contradicted it three ways at once:
 * `export const other = 1` → `= 2` withheld the bump for a value bump; and where a statement ends
 * by ASI rather than a semicolon (`export const cfg = 1 as const`) the span runs into the NEXT
 * statement, so editing an unrelated call below it read as a change to the const.
 *
 * The limit this keeps is the move path's own: for an UN-ANNOTATED const the initializer is the
 * only contract there is, so a change to its inferred literal type is not compared here either.
 */
function contractTextOf(text: string): string {
  return /^(?:export\s+)?(?:declare\s+)?(?:const|let|var)\s/.test(text.trim())
    ? text.replace(/\s*=(?!>).*$/, '').trim()
    : text;
}

/** Does any declaration under the name declare a CLASS? Read from the declaration text, which
 *  begins at the statement's start, because `DeclGroup` files a class under `value` beside a
 *  const, a var and an enum. */
function isClassDeclaration(d: Declarations | undefined): boolean {
  return d !== undefined
    && d.matches.some((x) => /^(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?class\b/.test(x.text.trim()));
}

/** Whether two files declare the name with exactly the same lines, in the same order. */
function sameDeclarations(base: Declarations | undefined, head: Declarations | undefined): boolean {
  if (base === undefined || head === undefined) return false;
  const a = allDeclarationTexts(base);
  const b = allDeclarationTexts(head);
  return a.length === b.length && a.every((l, i) => l === b[i]);
}

/** Whether two files declare the name with the same CONTRACT text, in the same order. */
function sameContractDeclarations(base: Declarations | undefined, head: Declarations | undefined): boolean {
  if (base === undefined || head === undefined) return false;
  const a = allDeclarationTexts(base).map(contractTextOf);
  const b = allDeclarationTexts(head).map(contractTextOf);
  return a.length === b.length && a.every((l, i) => l === b[i]);
}

/** What is said when this reader could not read a file's declarations at all. */
const UNREADABLE_DECLARATIONS_REASON = 'this reader could not read that file\'s declarations whole (it was not read, is past the size this pass scans, its braces did not balance so no declaration\'s nesting is proven, or a declaration runs past the span this pass reads), so whether the name is an overload set — and with it whether one signature speaks for it — is not assessed';

/** What is said when a declaration of another meaning under the name changed. */
const SIBLING_DECLARATION_REASON = 'another declaration under this name — a type, an interface or a namespace — changed, and the signature compared here does not speak for it, so the change is not assessed';

/**
 * Whether the name's declarations hold a change the compared signature does not speak for:
 * `differ` an overload set (or merged blocks) that changed, `sibling` a declaration of another
 * meaning that changed, `unreadable` this reader's own gap, `same` nothing to say.
 */
type SkewVerdict = 'same' | 'differ' | 'sibling' | 'unreadable';

/**
 * The graph holds ONE signature per name, so comparing that one certified a lost overload as
 * `non-breaking` on a tree the compiler rejects — and a declaration of ANOTHER meaning under the
 * same name (an exported type alias beside a const) is not in that signature at all. `unreadable`
 * is this reader's own gap — a file it did not read, one past its cap, one whose braces did not
 * balance, or a declaration that does not end on the line compared — and is never read as "same":
 * that is how a single `return /{/` elsewhere in a file turned the whole rule off in silence.
 * Where every declaration is closed on its line and matches, nothing changed and nothing is said.
 */
function overloadSkew(base: Declarations | undefined, head: Declarations | undefined): SkewVerdict {
  if (base === undefined || head === undefined) return 'unreadable';
  const groups: DeclGroup[] = ['value', 'type', 'namespace'];
  // Depth is only proven where the scan balanced; the TEXTS are readable either way, so an
  // untrusted scan narrows which declarations can be told apart, not whether they changed.
  const trusted = base.trusted && head.trusted;
  const gap: SkewVerdict = trusted ? 'differ' : 'unreadable';
  for (const g of groups) {
    const of = (d: Declarations): typeof d.matches => d.matches.filter((x) => (trusted ? x.topLevel : true) && x.group === g);
    const a = of(base);
    const b = of(head);
    // A name declared once per MEANING is not an overload set: `const run` beside
    // `type run = typeof run`, and `function run` beside `namespace run`, are everyday TypeScript
    // with ONE value declaration — and THAT is the one the compared signature describes, so a
    // change to it is classified rather than withheld. A change to a declaration of another
    // meaning is not in that signature; a module-private one is not on the surface at all.
    const set = a.length > 1 || b.length > 1;
    if (!set && g === 'value') continue;
    if (!set && !a.some((x) => x.exported) && !b.some((x) => x.exported)) continue;
    if (a.length !== b.length || a.some((x, i) => x.text !== b[i].text)) return set ? gap : trusted ? 'sibling' : 'unreadable';
    // The texts match, but one of them was cut at this reader's own span cap, so what it read is
    // not the whole declaration and the match proves nothing about the rest.
    if (a.some((x) => !x.closed) || b.some((x) => !x.closed)) return 'unreadable';
  }
  return 'same';
}

/**
 * Whether a declaration is a BODILESS function head — an overload head, or an ambient `declare`.
 * The heads are the whole public contract of an overload set: TypeScript forbids calling the
 * implementation signature, so the implementation is NOT part of what a consumer can rely on and
 * classifying it would report a break no consumer can see (an implementation `any` tightened to
 * `unknown` is invisible to every caller).
 *
 * Read by shape rather than by looking for `{`, which a parameter's own type literal carries:
 * `function f(o: { a: string }): void;` is bodiless, and `function f(): void { … }` is not.
 */
function isBodilessFunctionHead(text: string): boolean {
  const t = text.trim();
  if (!/^(?:export\s+)?(?:default\s+)?(?:declare\s+)?function\b/.test(t)) return false;
  return t.endsWith(';');
}

/**
 * An overload set's change, classified head by head (issue #913) — or undefined when this reader
 * cannot speak for it, leaving the caller's disclosure in place.
 *
 * The graph holds ONE signature per name, which is why the set used to be disclosed rather than
 * assessed. But the declaration TEXTS are already read here, so the heads are in hand and no new
 * graph node is needed to compare them: see the note on the call site for why bodiless heads are
 * deliberately NOT emitted as nodes.
 *
 * Undefined, and the gap stays disclosed, when: the brace scan did not balance or a declaration
 * ran past the span cap (so the texts are not proven whole); a group other than `value` also
 * differs (a merged `interface`/`namespace` block is not a function signature and these rules do
 * not describe it); the two sides hold different numbers of declarations (a head was added or
 * removed, which the caller words specifically); or the bodiless heads do not sit at the same
 * positions on both sides, since then no pairing is the obvious one.
 */
function overloadHeadChange(
  base: Declarations,
  head: Declarations,
  language: string,
): { class: ChangeClass; reasons: string[]; ruleCodes: SurfaceRuleCode[] } | undefined {
  // Belt and braces, deliberately: `overloadSkew` is measured to answer `unreadable` rather than
  // `differ` both when the brace scan did not balance and when a declaration ran past the span
  // cap, so neither case reaches here today (two tests pin that). This check is kept anyway
  // because what it prevents is comparing two FRAGMENTS and classifying the difference between
  // them — a false PROVEN verdict, the one error class that costs most here — and it would
  // otherwise depend on a screening rule in another function staying as strict as it is now.
  if (base.matches.some((x) => !x.closed) || head.matches.some((x) => !x.closed)) return undefined;

  for (const g of ['type', 'namespace'] as const) {
    const a = base.matches.filter((x) => x.topLevel && x.group === g).map((x) => x.text);
    const b = head.matches.filter((x) => x.topLevel && x.group === g).map((x) => x.text);
    if (a.length !== b.length || a.some((t, i) => t !== b[i])) return undefined;
  }

  const a = base.matches.filter((x) => x.topLevel && x.group === 'value').map((x) => x.text);
  const b = head.matches.filter((x) => x.topLevel && x.group === 'value').map((x) => x.text);
  if (a.length !== b.length || a.length < 2) return undefined;

  const aHeads = a.map(isBodilessFunctionHead);
  const bHeads = b.map(isBodilessFunctionHead);
  if (!aHeads.some(Boolean) || aHeads.some((x, i) => x !== bHeads[i])) return undefined;

  // The set is as broken as its worst head: one head that loses a parameter breaks every call
  // that resolved to it, whatever the others say.
  const rank = (c: ChangeClass): number =>
    c === 'breaking' ? 2 : c === 'potentially-breaking' ? 1 : 0;
  let cls: ChangeClass = 'non-breaking';
  const reasons: string[] = [];
  const codes = new Set<SurfaceRuleCode>();
  for (let i = 0; i < a.length; i++) {
    if (!aHeads[i] || a[i] === b[i]) continue;
    const r = classifySignatureChange(a[i]!, b[i]!, language);
    if (rank(r.class) > rank(cls)) cls = r.class;
    for (const reason of r.reasons) reasons.push(`overload ${i + 1}: ${reason}`);
    for (const code of r.ruleCodes ?? []) codes.add(code);
  }
  // Only the implementation signature changed. The heads ARE the contract, and they are
  // unchanged, so there is nothing for a consumer to break on.
  if (reasons.length === 0) return { class: 'non-breaking', reasons: [], ruleCodes: [] };
  return { class: cls, reasons, ruleCodes: [...codes] };
}

/** One line with any comment that starts on it cut off, quotes respected. */
function codeOnly(line: string): string {
  let quote = '';
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote !== '') {
      if (ch === '\\') i++;
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '\'' || ch === '"' || ch === '`') { quote = ch; continue; }
    if (ch === '/' && (line[i + 1] === '/' || line[i + 1] === '*')) return line.slice(0, i);
    // A regex literal is neither a comment nor division: cutting `= /\//` in half left a line that
    // read as a continued statement, so an unchanged const was withheld.
    if (ch === '/' && /[=(,:[!&|?{;]\s*$/.test(line.slice(0, i))) {
      for (let j = i + 1; j < line.length; j++) {
        if (line[j] === '\\') { j++; continue; }
        if (line[j] === '/') { i = j; break; }
      }
    }
  }
  return line;
}

/** One line of declaration text: what to show, what to compare, and whether comparing it proves. */
interface DeclarationText { head: string; full: string; whole: boolean }

/**
 * Whether comparing this ONE line proves the declaration unchanged. The locator returns one line,
 * which is a fingerprint for a removal but not a proof of equality, and balance is not enough: an
 * Allman-brace `export interface Conf` is balanced, under the cap and ends in no hanging character,
 * so promoting it certified a changed member `non-breaking` with a green `patch` and the sentence
 * "with the same declaration" — on a tree whose consumers stop compiling. The construct's contract
 * must be CLOSED on the line: a body between braces, or a statement terminated.
 */
function provesEquality(line: string, id: string, lines: readonly string[], index: number): boolean {
  let depth = 0;
  // Counted on the BLANKED line, never the raw one: a brace inside a string literal (`k: '}'`)
  // cancelled a real unclosed `{`, and the multi-line declaration then read as closed on its first
  // line — certified "with the same declaration" on a tree whose consumers stop compiling.
  for (const ch of lines[index] ?? '') {
    if (ch === '{' || ch === '(' || ch === '[') depth++;
    else if (ch === '}' || ch === ')' || ch === ']') depth--;
  }
  if (depth !== 0 || line.length >= 300 || /[,([{<+|&=:]$/.test(line.trim())) return false;
  // The KIND comes from the line's declaration of THIS name, never from the line at large: a local
  // called `module` made a const read as an ambient module, and an `export { X };` list — which
  // states nothing at all about the contract — passed as a declaration.
  const kind = new RegExp(`\\b(interface|class|enum|namespace|module|type|const|let|var|function)\\s+${id}(?![\\w$])`).exec(line)?.[1];
  if (kind === undefined) return false;
  // A body states the contract of these, so it must be closed on the line.
  if (kind === 'interface' || kind === 'class' || kind === 'enum' || kind === 'namespace' || kind === 'module') return /\{.*\}/.test(line);
  if (kind === 'function') return true;
  // A type alias's right-hand side and a variable's initializer state their contract, so the
  // statement must end on this line. A missing semicolon is not proof that it continues (a
  // repository that omits semicolons would withhold every verdict), but the test for it must be an
  // ALLOWLIST: ruling out a few continuation tokens blessed `export type N = (x: number) =>` and
  // `export const N = \`` — proven equal on a tree whose consumers fail to compile.
  if (line.trim().endsWith(';')) return true;
  // The line must end where an expression can end: not at an arrow, an operator, or an open
  // template. (`>` is absent from the hanging-character test above, which is how `=>` got through.)
  if (!/[\w$'")\]}]$/.test(line.trim())) return false;
  const next = lines.slice(index + 1).find((l) => l.trim() !== '');
  if (next === undefined) return true;
  // Only a line that CANNOT continue the statement proves the statement ended. No comment marker
  // belongs here (`*` is multiplication, and `/*` and `//` only hide what follows), and neither
  // does `import`, which continues one as `await` + `import(…)`.
  return /^\s*(?:\}|@|export\b|declare\b|return\b|if\b|for\b|while\b|switch\b|try\b|throw\b|(?:const|let|var|function|class|type|interface|enum|namespace|abstract|async)\s)/.test(next);
}

/** Brace, bracket and paren depth at every offset of the blanked text, counted in one pass. It
 *  was counted again for EVERY exported name of the file, which made a file of N exports cost
 *  O(N·file): one file of 2,000 exports spent more than a second here alone. */
function braceDepths(blanked: string): readonly number[] {
  const depth: number[] = new Array(blanked.length + 1);
  let d = 0;
  for (let i = 0; i < blanked.length; i++) {
    const ch = blanked[i];
    if (ch === '}' || ch === ')' || ch === ']') d = Math.max(0, d - 1);
    depth[i] = d;
    if (ch === '{' || ch === '(' || ch === '[') d++;
  }
  depth[blanked.length] = d;
  return depth;
}

/**
 * Every name `blanked` declares at TOP LEVEL — outside every brace, bracket and paren, and outside
 * an ambient `declare module` body. Column zero is not the same question: generated and minified
 * code puts a nested binding there, and a loop variable or an ambient member called `helper` then
 * counted as the module's declaration of `helper`, so a legitimate pass-through export read as a
 * removal. Read in ONE pass: asking the question per exported name scanned the whole file again
 * for each of them, which cost a second of a repository's own barrel file.
 */
function topLevelDeclaredNames(blanked: string, depth: readonly number[]): ReadonlySet<string> {
  const pattern = /(?:^|[;}])\s*(?:export\s+)?(?:declare\s+)?(?:async\s+)?(?:function\s*\*?|class|const|let|var|type|interface|enum|namespace)\s+([\p{L}_$][\p{L}\p{N}_$]*)/gu;
  const names = new Set<string>();
  let m: RegExpExecArray | null;
  while ((m = pattern.exec(blanked)) !== null) {
    // The keyword's own offset, past the `;`/`}` the match may have started on.
    const at = m.index + m[0].length - m[1].length - 1;
    if ((depth[at] ?? 1) === 0) names.add(m[1]);
  }
  return names;
}

/**
 * Resolve a relative module specifier to a path in `known` — the file set this reader has. Node's
 * own rules, narrowed to what matters here: an extension swap (`./b.js` → `b.ts`), a directory
 * index, a query or hash stripped, and either separator. A `..` with nothing left to pop climbs
 * OUT of the root, so it names no file here; collapsing it silently matched whatever sat at the
 * root. A bare specifier is a package and resolves to nothing.
 */
export function resolveModulePath(fromFile: string, spec: string, known: ReadonlySet<string>): string | undefined {
  for (const cand of moduleCandidates(fromFile, spec)) if (known.has(cand)) return cand;
  return undefined;
}

/** Every path a relative specifier could name, in Node's order. Empty for a package specifier. */
function moduleCandidates(fromFile: string, spec: string): string[] {
  if (!spec.startsWith('.')) return [];
  const dir = fromFile.includes('/') ? fromFile.slice(0, fromFile.lastIndexOf('/')) : '';
  const parts: string[] = [];
  for (const seg of `${dir}/${spec}`.replace(/[?#].*$/, '').split(/[/\\]/)) {
    if (seg === '' || seg === '.') continue;
    // A `..` with nothing left to pop climbs OUT of the root, so it names no file here;
    // collapsing it silently matched whatever sat at the root.
    if (seg === '..') { if (parts.pop() === undefined) return []; continue; }
    parts.push(seg);
  }
  const joined = parts.join('/');
  const stem = joined.replace(/\.(js|jsx|mjs|cjs)$/i, '');
  return [joined, ...['ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs', 'd.ts'].flatMap((x) => [`${stem}.${x}`, `${joined}/index.${x}`])];
}

/**
 * Every module specifier a JS/TS file re-exports from, for pre-reading those targets. The clause is
 * matched in the BLANKED copy, so text inside a string literal is not a re-export, and the
 * specifier is then read from the RAW text at the same offsets — `blankLiterals` preserves length,
 * and the specifier's own characters are among the ones it blanks. Comparing the two lists by COUNT
 * instead let one string literal discard every real specifier in the file.
 */
export function reExportSpecifiers(content: string): string[] {
  const blanked = blankLiterals(content);
  const re = /export\s+(?:type\s+)?(?:\*(?:\s+as\s+[A-Za-z_$][\w$]*)?|\{[^{}]*\})\s*from\s*['"]([^'"]*)['"]/g;
  const out: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(blanked)) !== null) {
    const at = m.index + m[0].length - m[1].length - 1; // the specifier's first character
    const spec = content.slice(at, at + m[1].length);
    if (spec) out.push(spec);
  }
  return out;
}

/**
 * What declares a member: the kind decides whether its signature is a REQUIREMENT on the code
 * below it or only a promise to the code above it (issue #879).
 */
type MemberOwnerKind = 'interface' | 'abstract-class' | 'class';

/** Whitespace collapsed to single spaces, so two texts differing only in layout compare equal. */
function collapseSpaces(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** `text` with the first occurrence of each piece removed, longest first so no piece eats another. */
function stripAll(text: string, pieces: readonly string[]): string {
  let out = text;
  for (const piece of [...pieces].sort((a, b) => b.length - a.length)) {
    if (!piece) continue;
    const at = out.indexOf(piece);
    if (at !== -1) out = out.slice(0, at) + out.slice(at + piece.length);
  }
  return collapseSpaces(out);
}

/** A member declaration kept for comparison, with what it takes to read its contract. */
interface MemberDecl {
  /** Formatting removed — the text comparison that decides whether anything changed at all. */
  readonly normalized: string;
  /** The declaration AS WRITTEN: what the classifier reads and what `before`/`after` report. */
  readonly signature: string;
  readonly owner: string;
  readonly member: string;
  readonly file: string;
  readonly language: string;
  readonly ownerKind: MemberOwnerKind;
  /**
   * `get` or `set` for a property accessor, else undefined. A property's two accessors share a
   * NAME (#875 gave them distinct node ids but not distinct names), so without this both halves
   * reported as one symbol — two entries called `Both.w`, with nothing to say which changed.
   */
  readonly accessor?: 'get' | 'set';
}


/**
 * Every type-or-class name a file declares, mapped to its kind.
 *
 * Swept once per file rather than looked up per member: the kind is read for every member of every
 * exported owner, and a per-member search over the content would be quadratic in a large file.
 * A name the sweep does not find is reported `class`, the conservative reading — a member of an
 * owner this reader could not identify is not treated as an interface requirement.
 */
function ownerKindsOf(content: string): ReadonlyMap<string, MemberOwnerKind> {
  const kinds = new Map<string, MemberOwnerKind>();
  const RE = /(?:^|[\n;{}])[ \t]*(?:export[ \t]+)?(?:default[ \t]+)?(?:declare[ \t]+)?(abstract[ \t]+class|class|interface)[ \t]+([\p{L}_$][\p{L}\p{N}_$]*)/gu;
  for (let m = RE.exec(content); m !== null; m = RE.exec(content)) {
    const kind: MemberOwnerKind = m[1] === 'interface' ? 'interface'
      : m[1]!.startsWith('abstract') ? 'abstract-class' : 'class';
    // FIRST declaration wins: a later merged `interface` block for the same name does not turn a
    // class into one, and re-declaring does not change what the first declaration said.
    if (!kinds.has(m[2]!)) kinds.set(m[2]!, kind);
  }
  return kinds;
}

/** A public-surface function with the spans/hashes continuity needs to detect a rename. */
interface SurfaceFn {
  name: string;
  file: string;
  signature: string;
  language: string;
  nodeId: string;
  spanText: string;
  contentHash: string;
  normBodyHash: string;
}

/** Content of a file at a git ref, or '' when it did not exist there. */
async function fileAtRef(rootPath: string, ref: string, path: string): Promise<string> {
  try {
    const { stdout } = await execFileAsync('git', ['show', `${ref}:${path}`], {
      cwd: rootPath,
      maxBuffer: 32 * 1024 * 1024,
    });
    return stdout;
  } catch {
    return '';
  }
}

/** The merge-base of `base` and HEAD (so old content is read from the branch point), else `base`. */
async function mergeBase(rootPath: string, base: string): Promise<string> {
  try {
    const { stdout } = await execFileAsync('git', ['merge-base', base, 'HEAD'], { cwd: rootPath });
    const sha = stdout.trim();
    return sha.length > 0 ? sha : base;
  } catch {
    return base;
  }
}

/**
 * Build the public-surface function set for an in-memory set of files. The call-graph
 * snapshot supplies signatures + source spans; the export set decides membership. Also
 * returns the name-independent body-hash census over ALL top-level functions in the
 * snapshot (exported or not), which the continuity uniqueness guard needs.
 */
async function buildSurface(
  files: Array<{ path: string; content: string; language: string }>,
  /**
   * Files the diff does NOT compare, read only so a re-export's target can be looked at. The
   * compared set is the CHANGED files, so a definition moved into an unchanged module left its
   * re-export resolving to nothing — and "not read" was reported as "removed from the surface".
   */
  contextFiles: Array<{ path: string; content: string; language: string }> = [],
  /**
/**
   * Whether a relative specifier names NO module the caller can find — a provable removal. Without
   * it, an unresolved specifier is only a file this reader did not read. The caller answers from
   * the DISK, not from a file list: generated code is in the repository and on disk while absent
   * from `git ls-files`, and calling it missing certified a `major` break over a tree that compiles.
   */
  moduleAbsent?: (fromFile: string, spec: string) => boolean,
): Promise<{ exported: SurfaceFn[]; contextExported: SurfaceFn[]; normBodyCount: Map<string, number>; allFnNames: Map<string, Set<string>>; memberSigs: Map<string, MemberDecl>; reExportsByFile: Map<string, Map<string, ReExport>>; starsByFile: Map<string, ReExport[]>; localExportNames: Set<string>; ownExportsByFile: Map<string, Set<string>>; ambiguousNames: Set<string> }> {
  const exported: SurfaceFn[] = [];
  /** Exports of a context file: looked up when a definition moved there, never compared. */
  const contextExported: SurfaceFn[] = [];
  const normBodyCount = new Map<string, number>();
  // Declarations the compared set below DROPS — a class, interface or abstract member — keyed
  // `${file}::${owner}.${name}`. They are not classified, but a change to one must still be
  // DISCLOSED: an interface member that lost a required parameter was reported `NON-BREAKING`
  // with a `patch` bump, which is the worst answer this tool can give.
  const memberSigs = new Map<string, MemberDecl>();
  /** Owner kinds per file, swept once: the kind is read for every member of every exported owner. */
  const ownerKindCache = new Map<string, ReadonlyMap<string, MemberOwnerKind>>();
  // All top-level function names per file (exported OR not) — lets the diff tell a removed export
  // (the symbol is gone) apart from a visibility reduction (still defined, no longer exported).
  const allFnNames = new Map<string, Set<string>>();
  // What each file RE-EXPORTS from its own path: exported name → the source specifier it comes
  // from (`*` for `export * from`). Kept apart from the file's own declarations, because the two
  // answer different questions. A re-export means the path still serves the name — but it is not
  // by itself proof that nothing changed: the target may hold a different signature, may not hold
  // the name at all, or may not exist. Crediting it as proof turned a removed required parameter
  // into `non-breaking` with a green bump.
  const reExportsByFile = new Map<string, Map<string, ReExport>>();
  // `export * from` is kept as a LIST. Stored under a single `*` key, a second star overwrote the
  // first, so a barrel with two of them lost one and a definition moved behind it was certified
  // `breaking` while the path still exported the name.
  const starsByFile = new Map<string, ReExport[]>();
  // Every name some head file exports FROM ITS OWN DECLARATIONS — what a relative re-export must
  // resolve to for this reader to call it served.
  const localExportNames = new Set<string>();
  /**
   * Per file, the PUBLIC names a locally-declared binding is served under by an `export { a as b }`
   * clause with NO `from`: `local → {public, …}`.
   *
   * Without it a symbol a file declares privately and exports under another name was on NEITHER
   * side of the comparison. `buildSurface` keeps a graph node only when the file's export set holds
   * the NODE's name, and for `function run(){} export { run as other };` that set holds `other`
   * while the node is named `run` — so removing it, renaming it, or changing its signature all
   * reported nothing, a SILENT gap rather than a withheld one. The re-export path already resolves
   * the same alias for `export { nx as x } from './b.js'`; this is the missing half for a file's
   * own declarations.
   */
  const localAliasByFile = new Map<string, Map<string, Set<string>>>();
  // `file::name` where this reader read MORE THAN ONE definition under the name and cannot prove
  // which one the export names — a function-scoped `function run` beside an exported `run`. The
  // key kept whichever came last, so a change to the PRIVATE one was reported as a `breaking`
  // change to the public surface, and a change to the public one as no change at all.
  const ambiguousNames = new Set<string>();
  // Each file's own declared exports, for resolving a re-export chain to the module that serves it.
  let ownExportsByFile = new Map<string, Set<string>>();
  if (files.length === 0) return { exported, contextExported, normBodyCount, allFnNames, memberSigs, reExportsByFile, starsByFile, localExportNames, ownExportsByFile, ambiguousNames };
  let snap: SerializedCallGraph | null;
  try {
    snap = serializeCallGraph(await new CallGraphBuilder().build([...files, ...contextFiles]));
  } catch {
    return { exported, contextExported, normBodyCount, allFnNames, memberSigs, reExportsByFile, starsByFile, localExportNames, ownExportsByFile, ambiguousNames };
  }
  const contentByFile = new Map([...files, ...contextFiles].map((f) => [f.path, f.content]));
  const exportsByFile = new Map([...files, ...contextFiles].map((f) => [f.path, exportedNames(f.content, f.language)]));
  ownExportsByFile = exportsByFile;
  // Every name any file makes public, RE-EXPORTS INCLUDED. `exportedNames` drops a re-export on
  // purpose (the symbol is tracked at its definition), so `export { Client } from './c.js'` left
  // `Client` in no file's export set at all — and reading "absent from the local set" as "private"
  // dropped every member of a barrel-exported class, which is how OpenLore exports its own. A
  // removed required parameter on such a method then read `non-breaking` with a green `patch`.
  // The owner test below must therefore prove a class PRIVATE, not prove it exported.
  const publicNames = new Set<string>();
  const comparedPaths = new Set(files.map((f) => f.path));
  // `localExportNames` answers "does the compared set still export this name anywhere" — a
  // context file is read for lookup only, so its names must NOT make a removal look served.
  for (const [path, names] of exportsByFile) for (const n of names) { publicNames.add(n); if (comparedPaths.has(path)) localExportNames.add(n); }
  const known = new Set([...files, ...contextFiles].map((f) => f.path));
  const resolveSpecifier = (fromFile: string, spec: string): string | undefined => resolveModulePath(fromFile, spec, known);
  for (const f of [...files, ...contextFiles]) {
    if (!/\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i.test(f.path)) continue;
    const own = reExportsByFile.get(f.path) ?? new Map<string, ReExport>();
    reExportsByFile.set(f.path, own);
    const stars = starsByFile.get(f.path) ?? [];
    starsByFile.set(f.path, stars);
    try {
      // The content is BLANKED first. `parseJSExports` blanks comments but not strings, so a
      // scaffolding template holding the text `export { foo } from './b.js'` was read as a real
      // re-export — and a genuine removal of `foo` then went unreported.
      // Read the exports TWICE: once from the blanked content, which proves a statement is real
      // code and not text inside a literal, and once raw, because blanking erases the module
      // specifier's characters too and the specifier is what says whether the source is a file in
      // this repository or a package.
      const blanked = blankLiterals(f.content);
      // Read once for the file, and only if a pass-through export asks for it.
      let topLevel: ReadonlySet<string> | undefined;
      const real = new Set(parseJSExports(blanked).map((e) => `${e.name}:${e.line}`));
      for (const e of parseJSExports(f.content)) {
        if (!real.has(`${e.name}:${e.line}`)) continue;
        if (!e.name || e.isDefault || e.name === 'default') continue;
        if (e.isReExport) {
          const spec = e.reExportSource ?? '';
          const target = spec ? resolveSpecifier(f.path, spec) : undefined;
          const rec: ReExport = {
            source: spec,
            local: e.name,
            target,
            ...(target === undefined && spec.startsWith('.') && moduleAbsent !== undefined
              ? { missing: moduleAbsent(f.path, spec) }
              : {}),
          };
          if (e.name === '*') { stars.push(rec); continue; }
          publicNames.add(e.name);
          own.set(e.name, rec);
          continue;
        }
        // `import { x } from './b.js'; export { x };` passes a binding through without declaring
        // it: the path still serves the name, exactly as `export { x } from './b.js'` does. A
        // name the file DECLARES itself is governed by that declaration, not by a pass-through —
        // `const x = 1; export { x };` after `export function x()` is a real contract change.
        // Only a TOP-LEVEL declaration governs the name. Matching the keyword anywhere in the
        // file read a loop variable or a local inside some other function as the declaration, so
        // a legitimate pass-through (`import { helper } …; export { helper };` beside
        // `for (const helper of …)`) was certified breaking. Anchored to column zero, after an
        // optional `export`/`declare`/`async`: a nested binding is indented.
        if (!(topLevel ??= topLevelDeclaredNames(blanked, braceDepths(blanked))).has(e.name)) {
          publicNames.add(e.name);
          if (!own.has(e.name)) own.set(e.name, { source: '', local: e.name });
        }
      }
      // `export { nx as x } from './b.js'` is served by `nx`, not by `x`: the export reader gives
      // only the public name, so without the local one an alias that PRESERVES the public name
      // read as a rename and was certified breaking while every consumer import still resolved.
      // The clause is matched on the blanked text, which proves it is code; `blankLiterals` keeps
      // every offset, so the specifier is read from the raw text at the same span.
      const clause = /export\s+(?:type\s+)?\{([^{}]+)\}\s*from\s*['"][^'"]*['"]/g;
      let m: RegExpExecArray | null;
      while ((m = clause.exec(blanked)) !== null) {
        for (const part of m[1].split(',')) {
          const alias = /^\s*(?:type\s+)?([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)\s*$/.exec(part);
          if (!alias) continue;
          const entry = own.get(alias[2]);
          if (entry) own.set(alias[2], { ...entry, local: alias[1] });
        }
      }
      // The same clause with NO `from` exports the file's OWN bindings under another name:
      // `function run(){} export { run as other };`. Only the public name reaches `exportedNames`,
      // so the node — named `run` — matched no export and left the surface entirely. Read on the
      // blanked text, which proves the clause is code and not text inside a literal.
      //
      // ONE local may be served under SEVERAL public names (`export { run as a, run as b }`, which
      // is legal), so each is recorded: picking one would put the other on no side of the
      // comparison, which is the very gap this closes.
      // The `from` test is bounded to the REST OF THE SAME LINE, and bounded in length: a
      // multi-line `export {\n x\n} from './b.js'` writes `from` on the `}`'s own line, so the
      // line is the right window — and scanning past it could find an unrelated `from` in a later
      // import and skip a real local clause, while an unbounded scan on a minified line is work
      // this reader has no reason to do.
      const localClause = /export\s+(?:type\s+)?\{([^{}]+)\}\s*(?![^{};\n]{0,200}\bfrom\b)/g;
      let lm: RegExpExecArray | null;
      while ((lm = localClause.exec(blanked)) !== null) {
        for (const part of lm[1].split(',')) {
          const alias = /^\s*(?:type\s+)?([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)\s*$/.exec(part);
          // `as default` is not a named export and is skipped everywhere else on this path too.
          if (!alias || alias[2] === 'default') continue;
          const forFile = localAliasByFile.get(f.path) ?? new Map<string, Set<string>>();
          localAliasByFile.set(f.path, forFile);
          (forFile.get(alias[1]) ?? forFile.set(alias[1], new Set()).get(alias[1])!).add(alias[2]);
        }
      }
    } catch { /* a file the export reader cannot read leaves the owner un-proven, so counted */ }
  }
  const byKey = new Map<string, Array<{ fn: SurfaceFn; topLevel: boolean; compared: boolean }>>();
  const scans = new Map<string, { depth: readonly number[]; trusted: boolean }>();
  /** Whether this offset is provably outside every brace, bracket and paren of its file. */
  const provablyTopLevel = (path: string, index: number): boolean => {
    let scan = scans.get(path);
    if (scan === undefined) {
      const content = contentByFile.get(path) ?? '';
      // Past the cap the scan is not run at all: no offset is provably top level, which withholds
      // rather than asserting a pick (see `ambiguousNames`).
      if (content.length > DECLARATION_SCAN_LIMIT) { scans.set(path, { depth: [], trusted: false }); return false; }
      // Language-aware: the JavaScript blanker erases real Python code past a backtick or a `/*`
      // in a comment, which made the depth array — and so this answer — describe a file with its
      // tail missing (issue #889). Python's top level is column zero rather than brace depth, but
      // this reader is what picks between two same-named definitions, so a wrong depth picks wrong.
      const blanked = maskNonCode(content, languageOfPath(path));
      const depth: number[] = new Array(blanked.length + 1);
      let d = 0;
      let balanced = true;
      for (let i = 0; i < blanked.length; i++) {
        const ch = blanked[i];
        if (ch === '}' || ch === ')' || ch === ']') { if (d === 0) balanced = false; else d--; }
        depth[i] = d;
        if (ch === '{' || ch === '(' || ch === '[') d++;
      }
      scan = { depth, trusted: balanced && d === 0 };
      scans.set(path, scan);
    }
    return scan.trusted && (scan.depth[index] ?? 1) === 0;
  };
  for (const node of snap.nodes) {
    if (!node.isExternal && !node.isTest && node.className && node.signature
      // The OWNER must be exported, and the member must not be private. Counting every member of
      // every class made adding a private helper to an internal class withhold the verdict and the
      // bump for the whole repository's public surface — which is most real TypeScript diffs. A
      // gap nobody can act on is noise, and noise is what the north star's "nothing new means
      // nothing said" forbids.
      && publicNames.has(node.className)
      // `private` is not reserved in a member position, so `private(a, b)` is a METHOD NAMED
      // private, not a modifier. `\b` matched before its `(` and skipped it.
      && !/^\s*(?:private\s+[A-Za-z_$[#]|#)/.test(node.signature)) {
      // Keyed by NODE ID, not by `${file}::${class}.${name}` (issue #875). A property's getter and
      // setter share one name, so the reconstructed key collapsed them and kept whichever came
      // last — making a change to the OTHER one invisible even here. A changed setter or ordinary
      // method is disclosed as a not-assessed member; a changed getter was disclosed as nothing at
      // all, which is the one outcome the north star rules out. The id is unique per declaration
      // and has the same `file::rest` shape that `changedMemberCount` re-keys on.
      // One read of the ONE rule that decides this, shared with the module that keys the node id
      // by it: two copies could disagree, and then an id would say `#get` while the name did not.
      // The language is part of the rule, not decoration (issue #911): `get(k)` is a METHOD
      // named get in TypeScript and a property's GETTER in Kotlin, so the same text means
      // different things and the reader must say which language it is reading.
      const accessor = accessorKindOfSignature(node.signature, node.language);
      const ownerContent = contentByFile.get(node.filePath);
      let kinds = ownerKindCache.get(node.filePath);
      if (kinds === undefined) {
        kinds = ownerContent === undefined ? new Map() : ownerKindsOf(ownerContent);
        ownerKindCache.set(node.filePath, kinds);
      }
      memberSigs.set(node.id, {
        normalized: normalizeMemberDeclaration(node.signature),
        signature: node.signature,
        owner: node.className,
        member: node.name,
        file: node.filePath,
        language: node.language,
        ownerKind: kinds.get(node.className) ?? 'class',
        ...(accessor === 'get' || accessor === 'set' ? { accessor } : {}),
      });
    }
    if (node.isExternal || node.isTest || node.className || isModuleCaller(node)) continue; // top-level functions only
    const content = contentByFile.get(node.filePath);
    if (content === undefined) continue;
    const spanText = content.slice(node.startIndex, node.endIndex);
    if (!spanText) continue;
    (allFnNames.get(node.filePath) ?? allFnNames.set(node.filePath, new Set()).get(node.filePath)!).add(node.name);
    const nbh = normalizedBodyHash(spanText, node.name);
    // Only the COMPARED set is censused: a duplicate body in a module read for lookup made a real
    // rename read as a removal plus an unrelated addition.
    if (comparedPaths.has(node.filePath)) normBodyCount.set(nbh, (normBodyCount.get(nbh) ?? 0) + 1);
    // The names this node is PUBLIC under: its own, when the file exports it directly, plus every
    // name an `export { run as other }` clause serves it under. Both can hold at once
    // (`export function run(){} export { run as other };`), and then both are genuinely public
    // entry points, so both are compared rather than one silently chosen.
    const fileExports = exportsByFile.get(node.filePath);
    const publicAs = new Set<string>();
    if (fileExports?.has(node.name)) publicAs.add(node.name);
    for (const alias of localAliasByFile.get(node.filePath)?.get(node.name) ?? []) {
      if (fileExports?.has(alias)) publicAs.add(alias);
    }
    if (publicAs.size === 0) continue;
    for (const publicName of publicAs) {
    const key = `${node.filePath}::${publicName}`;
    (byKey.get(key) ?? byKey.set(key, []).get(key)!).push({
      fn: {
        name: publicName,
        file: node.filePath,
        signature: node.signature ?? '',
        language: node.language,
        nodeId: node.id,
        spanText,
        contentHash: hashSpan(spanText),
        normBodyHash: nbh,
      },
      topLevel: provablyTopLevel(node.filePath, node.startIndex),
      compared: comparedPaths.has(node.filePath),
    });
    }
  }
  // One entry per name per file. Where several definitions share one, the TOP-LEVEL one is the
  // export — and where that does not single one out, which one the export names is not assessed.
  for (const [key, group] of byKey) {
    const top = group.filter((g) => g.topLevel);
    const pick = group.length === 1 ? group[0] : top.length === 1 ? top[0] : (ambiguousNames.add(key), group[group.length - 1]);
    (pick.compared ? exported : contextExported).push(pick.fn);
  }
  return { exported, contextExported, normBodyCount, allFnNames, memberSigs, reExportsByFile, starsByFile, localExportNames, ownExportsByFile, ambiguousNames };
}

/**
 * How many class/interface/abstract member declarations differ between the two sides.
 *
 * These members never reach the classifier (`buildSurface` keeps top-level functions only), so a
 * removed required parameter on an exported interface member compared as nothing at all and the
 * verdict read `✅ NON-BREAKING` with a suggested `patch`. Counting the differences does not
 * classify them; it makes the answer say it did not assess them, which is the one honest option
 * short of classifying. Quiet by construction: a member nobody touched counts for nothing.
 */
/**
 * A member declaration with the formatting taken out: collapsed whitespace, and no trailing comma
 * before a closer. The count below compares TEXT, not a parse, so a line-reflowed parameter list
 * or a trailing comma prettier added read as a changed declaration and withheld the verdict —
 * while `openlore review` on the same tree said the edits were formatting only. Two commands, one
 * tree, opposite conclusions.
 */
function normalizeMemberDeclaration(signature: string): string {
  // Applied OUTSIDE string and template literals only. Run over the raw text, the comma rule and
  // the bracket rule erased real differences — `'( a'` and `'(a'`, `'x,)'` and `'x)'` are
  // different literal types, and normalizing them to one string made a changed member compare
  // equal, which put a proven verdict over a contract change.
  const pieces: string[] = [];
  let buf = '';
  for (let i = 0; i < signature.length; i++) {
    const c = signature[i];
    if (c === '"' || c === "'" || c === '`') {
      pieces.push(normalizeOutsideLiterals(buf));
      buf = '';
      const start = i;
      for (i++; i < signature.length && signature[i] !== c; i++) if (signature[i] === '\\') i++;
      pieces.push(signature.slice(start, Math.min(i + 1, signature.length)));
      continue;
    }
    buf += c;
  }
  pieces.push(normalizeOutsideLiterals(buf));
  return pieces.join('').trim();
}

/** The formatting rules of {@link normalizeMemberDeclaration}, for one piece holding no literal. */
function normalizeOutsideLiterals(text: string): string {
  return text
    .replace(/\s+/g, ' ')
    .replace(/,\s*([)\]}>])/g, '$1')
    .replace(/([([{<])\s+/g, '$1')
    .replace(/\s+([)\]}>])/g, '$1');
}

/**
 * Which members CHANGED, split into the ones whose contract this reader classified and the ones it
 * only counted (issue #879).
 *
 * The classified ones are a member of an exported `interface`, `abstract class` or class present
 * on BOTH sides in a language whose parameters are read. For such a member the declaration IS the
 * contract — `classifySignatureChange` already reads it correctly, and the only reason
 * `param-removed` never fired for one was that `buildSurface` dropped members before the
 * classifier ever saw them. The certificate said `✅ NON-BREAKING` with a `patch` bump over a
 * proven parameter removal, while `openlore review` on the same tree said the signature changed:
 * two faces of one substrate, opposite answers.
 *
 * A member of a CONCRETE class is classified too, with its owner's kind passed to the classifier
 * (issue #882): a removed parameter still breaks its callers, while a narrowed return is only
 * `potentially-breaking`, since no implementer must match it but an overriding subclass must still
 * return an assignable type.
 *
 * Everything else still only counts, and the answer still says it did not assess it:
 *  - A member ADDED or REMOVED. There is no pair to compare, and no rule code in the closed set
 *    says "a member went away"; inventing a classification for it is a separate decision.
 *  - A language whose signatures are not parsed (`signatureClassifiable`).
 */
function compareMembers(
  base: Map<string, MemberDecl>,
  head: Map<string, MemberDecl>,
  headPathOf: Map<string, string>,
): { changes: SurfaceChange[]; notAssessed: number } {
  const rekeyed = new Map<string, MemberDecl>();
  for (const [key, decl] of base) {
    const sep = key.indexOf('::');
    const file = key.slice(0, sep);
    rekeyed.set(`${headPathOf.get(file) ?? file}${key.slice(sep)}`, decl);
  }
  const changes: SurfaceChange[] = [];
  let notAssessed = 0;
  for (const key of new Set([...rekeyed.keys(), ...head.keys()])) {
    const b = rekeyed.get(key);
    const h = head.get(key);
    if (b?.normalized === h?.normalized) continue; // nothing changed, so nothing is said
    if (b === undefined || h === undefined
      || !signatureClassifiable(h.language)
      || h.language !== b.language) { notAssessed++; continue; }
    // The owner's kind goes to the classifier (issue #882). A member of a CONCRETE class is not a
    // declaration an implementer must match, so narrowing its return is not `breaking`; the class
    // can still be subclassed, so it is not provably safe either. Without the kind the classifier
    // reads a body-less, keyword-less member as implementable and reports an `error`-severity
    // `return-type-narrowed` for a safe edit, which blocks a release.
    const { class: cls, reasons, ruleCodes } = classifySignatureChange(b.signature, h.signature, h.language, h.ownerKind);
    // A contract this reader read and found unchanged is not a finding: the text differed only in
    // what `normalizeMemberDeclaration` does not erase, such as a renamed parameter of a type the
    // caller passes positionally.
    if (cls === 'non-breaking' && reasons.length === 0) continue;
    changes.push({
      changeKind: 'signature',
      class: cls,
      // Qualified by its owner, because `find` alone does not say which interface lost the
      // parameter — and by the accessor keyword, because a property's getter and setter share a
      // name and would otherwise report as one symbol twice (`Both.get w` / `Both.set w`).
      name: h.accessor === undefined ? `${h.owner}.${h.member}` : `${h.owner}.${h.accessor} ${h.member}`,
      file: h.file,
      kind: h.ownerKind === 'interface' ? 'interface' : 'class',
      before: b.signature,
      after: h.signature,
      reasons,
      ruleCodes,
    });
  }
  return { changes, notAssessed };
}

function kindFromSignature(sig: string): SurfaceKind {
  const s = sig.trimStart();
  if (/^(export\s+)?(default\s+)?(abstract\s+)?class\b/.test(s)) return 'class';
  if (/\binterface\b/.test(s)) return 'interface';
  if (/^(export\s+)?type\b/.test(s)) return 'type';
  if (/^(export\s+)?(default\s+)?(async\s+)?function\b/.test(s) || /=>\s*$/.test(s) || /\(/.test(s)) return 'function';
  return 'function';
}

// ── consumer resolution ─────────────────────────────────────────────────────

interface Consumer {
  id: string;
  name: string;
  file: string;
  /**
   * How the consumer binds the symbol: a resolved `call`; an `unresolved-call` by name from a file
   * that imports it (the index was built after the symbol went away); an `import` of the symbol by
   * name (directly or through a re-exporting module) by a file with no call the index could
   * attribute (a const, class, or type is never a call target); or a `module-import` — a default,
   * namespace, or whole-module import of the defining module, which MAY use the symbol.
   */
  via: 'call' | 'unresolved-call' | 'import' | 'module-import';
}

function callerToConsumer(callerId: string, via: Consumer['via']): Consumer {
  const idx = callerId.lastIndexOf('::');
  if (idx < 0) return { id: callerId, name: callerId, file: '', via };
  const file = callerId.slice(0, idx);
  // Module-level code has no name of its own; the graph's placeholder was served as the consumer's
  // name ("breaks 1 in-repo consumer(s): <module>"), which names nothing a reader can look at.
  return { id: callerId, name: callerLabel({ name: callerId.slice(idx + 2), filePath: file }), file, via };
}

interface EdgeStoreLike {
  getCallers(nodeId: string): Array<{ callerId: string; calleeName?: string }>;
  /** Unresolved (`external`) call sites to this exact name. */
  getExternalConsumers?(symbolName: string, limit?: number): Array<{ callerId: string; line?: number; argCount?: number; argCountLowerBound?: true }>;
}

/** Files that import `name` from `file` (by name, or as a whole module), from the dependency graph. */
export type ImporterLookup = (file: string, name: string) => ReadonlyArray<{ file: string; via: 'import' | 'module-import' }>;

/**
 * In-repo consumers of a breaking change, deduped + bounded; no index → empty (disclosed upstream).
 *
 * - Resolved callers of `nodeIds` — the symbol under the name its consumers bind (for a rename, the
 *   OLD name: callers already moved to the new name are not broken), at its head and base paths.
 * - Files that import the symbol from `files`. Without these, a removed const, class, or type (never
 *   a call target) and any symbol whose index was rebuilt after the change would read as unconsumed.
 * - For a symbol gone from HEAD under `unresolvedName`, the unresolved calls to that name made from
 *   those importing files or from the defining file itself — the precise callers once the index no
 *   longer resolves the symbol. Restricted to those files so an unrelated `parse` never counts.
 * - With `crossFileOnly` (a visibility reduction: the symbol is still defined, so only other files
 *   break), consumers in the defining file are dropped.
 * An importing file already represented by a function-level consumer is not listed again.
 */
function resolveConsumers(
  edgeStore: EdgeStoreLike | undefined,
  nodeIds: readonly string[],
  imported: { files: string[]; name: string; unresolvedName?: string; crossFileOnly?: boolean },
  importersOf?: ImporterLookup,
): { consumers: Consumer[]; truncated: number } {
  const byId = new Map<string, Consumer>();
  const add = (c: Consumer): void => {
    if (imported.crossFileOnly && imported.files.includes(c.file)) return;
    if (!byId.has(c.id)) byId.set(c.id, c);
  };
  for (const nodeId of nodeIds) {
    for (const e of edgeStore ? edgeStore.getCallers(nodeId) : []) add(callerToConsumer(e.callerId, 'call'));
  }
  const importingFiles = new Map<string, 'import' | 'module-import'>();
  for (const file of importersOf ? imported.files : []) {
    for (const importer of importersOf!(file, imported.name)) {
      if (imported.files.includes(importer.file)) continue;
      // A by-name import is stronger evidence than a whole-module one for the same file.
      if (importingFiles.get(importer.file) !== 'import') importingFiles.set(importer.file, importer.via);
    }
  }
  if (imported.unresolvedName && edgeStore?.getExternalConsumers) {
    for (const e of edgeStore.getExternalConsumers(imported.unresolvedName)) {
      const c = callerToConsumer(e.callerId, 'unresolved-call');
      if (importingFiles.has(c.file) || imported.files.includes(c.file)) add(c);
    }
  }
  const filesWithCallers = new Set([...byId.values()].map((c) => c.file));
  for (const [file, via] of importingFiles) {
    if (!filesWithCallers.has(file)) add({ id: file, name: file, file, via });
  }
  const all = [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
  return { consumers: all.slice(0, MAX_CONSUMERS), truncated: Math.max(0, all.length - MAX_CONSUMERS) };
}

/**
 * Build an {@link ImporterLookup} from `.openlore/analysis/dependency-graph.json`. Edges carry
 * absolute source/target paths, the local binding names (`importedNames`), and — for statically
 * named imports — the names bound FROM the target (`importedSourceNames`, aliases resolved). The
 * lookup keys on the source names, so `import { parse as p }` counts for `parse` and
 * `import { keep as helper }` never counts for `helper`. An import whose bindings the parser could
 * not name (default, namespace, star, dynamic) or a Python import of the module itself is a
 * `module-import` of every export. By-name imports are followed through re-exporting modules
 * (a barrel) while the index still records the re-export. Absent or unusable → undefined, and the
 * census falls back to call edges alone. Read through the shared bounded reader.
 */
async function loadImporterLookup(absDir: string): Promise<ImporterLookup | undefined> {
  type GraphNode = { id?: unknown; file?: { path?: unknown; absolutePath?: unknown }; exports?: unknown };
  const graph = await readDependencyGraphCached<{ nodes?: GraphNode[]; edges?: Array<Record<string, unknown>> }>(
    join(absDir, '.openlore/analysis/dependency-graph.json'),
  ).catch(() => null);
  if (!graph || !Array.isArray(graph.edges) || !Array.isArray(graph.nodes)) return undefined;
  // The graph stores absolute paths from wherever the index was built. Relativize against this
  // checkout, its real path, and the root the index was built at (derived from any node whose
  // absolute path ends with its relative path), so a moved or copied checkout still resolves.
  const roots = [absDir];
  try { const real = await realpath(absDir); if (real !== absDir) roots.push(real); } catch { /* keep absDir */ }
  const filePaths = new Set<string>();
  for (const node of graph.nodes) {
    const path = node.file?.path;
    const abs = typeof node.file?.absolutePath === 'string' ? node.file.absolutePath : node.id;
    if (typeof path !== 'string') continue;
    filePaths.add(path.split(sep).join('/'));
    if (typeof abs === 'string' && roots.length < 4 && abs.endsWith(path) && abs.length > path.length) {
      const root = abs.slice(0, abs.length - path.length).replace(/[\\/]+$/, '');
      if (root && !roots.includes(root)) roots.push(root);
    }
  }
  const rel = (p: string): string | null => {
    for (const root of roots) {
      const r = relative(root, p);
      if (r && !r.startsWith('..') && !isAbsolute(r)) return r.split(sep).join('/');
    }
    return null;
  };
  const byName = new Map<string, Set<string>>();
  const byModule = new Map<string, Set<string>>();
  const put = (index: Map<string, Set<string>>, key: string, source: string): void => {
    (index.get(key) ?? index.set(key, new Set()).get(key)!).add(source);
  };
  for (const edge of graph.edges) {
    if (edge.httpEdge !== undefined || edge.isCallEdge === true) continue; // not an import
    if (typeof edge.source !== 'string' || typeof edge.target !== 'string' || !Array.isArray(edge.importedNames)) continue;
    const source = rel(edge.source);
    const target = rel(edge.target);
    if (!source || !target || source === target) continue;
    const local = edge.importedNames.filter((n): n is string => typeof n === 'string');
    const named = Array.isArray(edge.importedSourceNames)
      ? edge.importedSourceNames.filter((n): n is string => typeof n === 'string')
      : null;
    const moduleName = target.replace(/\/__init__\.py$/, '').replace(/\.py$/, '').split('/').pop();
    for (const name of named ?? []) {
      if (target.endsWith('.py') && name === moduleName) { put(byModule, target, source); continue; } // `from pkg import util`
      put(byName, `${target}::${name}`, source);
      // `from . import types` / `from pkg import types` targets the package's `__init__.py`; when a
      // submodule of that name exists, the import binds that module whole.
      if (target.endsWith('__init__.py')) {
        const pkg = target.slice(0, -'__init__.py'.length);
        for (const sub of [`${pkg}${name}.py`, `${pkg}${name}/__init__.py`]) if (filePaths.has(sub)) put(byModule, sub, source);
      }
    }
    // Bindings the parser could not name (a default or namespace binding beside named ones, or no
    // named list at all) may use any export. A side-effect import binds nothing.
    if (local.length > (named?.length ?? 0)) put(byModule, target, source);
  }
  // Re-exports (`export { x } from './a'`, `export * from './a'`) are recorded on the barrel's node,
  // not as edges: index them as "the barrel passes `x` (or everything) on from `a`".
  const reExports = new Map<string, Set<string>>();
  for (const node of graph.nodes) {
    const barrel = typeof node.file?.path === 'string' ? node.file.path.split(sep).join('/') : null;
    if (!barrel || !Array.isArray(node.exports)) continue;
    for (const exp of node.exports as Array<{ name?: unknown; isReExport?: unknown; reExportSource?: unknown }>) {
      if (exp.isReExport !== true || typeof exp.name !== 'string' || typeof exp.reExportSource !== 'string') continue;
      const from = resolveModule(barrel, exp.reExportSource, filePaths);
      if (from && from !== barrel) put(reExports, `${from}::${exp.name}`, barrel);
    }
  }
  return (file, name) => {
    const found = new Map<string, 'import' | 'module-import'>();
    const seen = new Set<string>();
    const queue = [file];
    while (queue.length > 0) {
      const current = queue.shift()!;
      if (seen.has(current)) continue;
      seen.add(current);
      for (const importer of byName.get(`${current}::${name}`) ?? []) found.set(importer, 'import');
      for (const importer of byModule.get(current) ?? []) if (!found.has(importer)) found.set(importer, 'module-import');
      // A barrel that re-exports the name (or everything) passes it on under the same name. A named
      // re-export (`export { x } from`) itself breaks when `x` goes away; `export *` binds nothing,
      // so only the files importing through it count.
      for (const barrel of reExports.get(`${current}::${name}`) ?? []) {
        found.set(barrel, 'import');
        queue.push(barrel);
      }
      for (const barrel of reExports.get(`${current}::*`) ?? []) queue.push(barrel);
    }
    return [...found].map(([f, via]) => ({ file: f, via })).sort((x, y) => x.file.localeCompare(y.file));
  };
}

/** Resolve a relative module specifier from `fromFile` to a known file path, or null. */
function resolveModule(fromFile: string, specifier: string, files: ReadonlySet<string>): string | null {
  if (!specifier.startsWith('.')) return null;
  const base = join(fromFile.includes('/') ? fromFile.slice(0, fromFile.lastIndexOf('/')) : '.', specifier).split(sep).join('/');
  const stem = base.replace(/\.(m|c)?js$|\.jsx$/, '');
  const candidates = [base, ...['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.py'].map((ext) => stem + ext),
    ...['index.ts', 'index.tsx', 'index.js', '__init__.py'].map((f) => `${stem}/${f}`)];
  return candidates.find((c) => files.has(c)) ?? null;
}

/**
 * The consumer-weighted split of a breaking change (change: add-public-surface-acceptance-baseline):
 * `breaking-consumed` when at least one indexed consumer binds the symbol, else
 * `breaking-unconsumed-in-index`. The consumer list is the evidence; there is no score. Zero indexed
 * consumers is never "safe" — the external-consumer boundary is disclosed on both.
 */
export type BreakingWeight = 'breaking-consumed' | 'breaking-unconsumed-in-index';

interface CrossRepoConsumerOut {
  repo: string;
  name: string;
  file: string;
}

export type WeightedBreakingChange = SurfaceChange & {
  consumers: Consumer[];
  consumersTruncated: number;
  /** Consumers in indexed sibling repos (federation scope only), matched by symbol name. */
  crossRepoConsumers?: CrossRepoConsumerOut[];
  /** Cross-repo consumers found but not listed (a cap). */
  crossRepoConsumersTruncated?: number;
  /** In-repo plus cross-repo consumers, including any dropped by a cap. */
  consumerCount: number;
  breakingClass: BreakingWeight;
};

function weigh<T extends SurfaceChange & { consumers: Consumer[]; consumersTruncated: number; crossRepoConsumers?: CrossRepoConsumerOut[] }>(
  change: T,
  crossRepoTruncated = 0,
): T & { consumerCount: number; breakingClass: BreakingWeight } {
  const consumerCount = change.consumers.length + change.consumersTruncated + (change.crossRepoConsumers?.length ?? 0) + crossRepoTruncated;
  return { ...change, consumerCount, breakingClass: consumerCount > 0 ? 'breaking-consumed' : 'breaking-unconsumed-in-index' };
}

function weightSummary(breaking: readonly WeightedBreakingChange[]): { breakingConsumed: number; breakingUnconsumedInIndex: number } {
  return {
    breakingConsumed: breaking.filter((b) => b.breakingClass === 'breaking-consumed').length,
    breakingUnconsumedInIndex: breaking.filter((b) => b.breakingClass === 'breaking-unconsumed-in-index').length,
  };
}

/** The external-consumer boundary for `count` breaking changes, stated for the census actually run. */
function consumerBoundary(
  count: number,
  census: 'in-repo' | 'federation' | 'federation-none-consulted',
): Array<{ kind: 'unindexed-repo'; count: number; detail: string }> {
  if (count === 0) return [];
  return [{
    kind: 'unindexed-repo',
    count,
    detail: census === 'federation-none-consulted'
      ? 'Consumers of these breaking changes that live OUTSIDE this repo are not visible: federation was requested, but no sibling repo was consulted (see consumerCensus), so the listed consumers are in-repo only. Zero listed consumers does not mean no consumer exists.'
      : census === 'federation'
      ? 'Consumers of these breaking changes that live OUTSIDE any indexed repo (closed-source or external downstreams), or in a federated repo that was skipped, are not visible. Federated sibling repos were checked by symbol name (see consumerCensus); zero listed consumers does not mean no consumer exists.'
      : 'Consumers of these breaking changes that live OUTSIDE this repo (closed-source or external downstreams, and sibling repositories) are not visible; the listed consumers are in-repo only. Pass federation to also check indexed sibling repos; zero listed consumers does not mean no consumer exists.',
  }];
}

// ── the two modes ───────────────────────────────────────────────────────────

interface SurfaceListResult {
  mode: 'surface';
  surface: Array<{ name: string; file: string; kind: SurfaceKind; signature?: string }>;
  total: number;
  truncated: { omitted: number } | null;
  confidenceBoundary: ReturnType<typeof assembleBoundary>;
}

async function listSurface(absDir: string, ctx: Awaited<ReturnType<typeof readCachedContext>>, maxResults: number): Promise<SurfaceListResult> {
  const symbols: Array<{ name: string; file: string; kind: SurfaceKind; signature?: string }> = [];
  // One entry per exported NAME. A name written more than once in a file — an overload head above
  // its implementation — pushed one entry per occurrence, all carrying the implementation's
  // signature, so one symbol was listed as three and `total` counted it three times.
  const seenKeys = new Set<string>();
  // Code files this listing does not enumerate. Their exports are not "absent", they are not
  // listed: a Go, C++ or Lua file contributed nothing and the listing still read `complete: true`,
  // which tells an agent not to look further. Java and Kotlin exports ARE read by the parser and
  // still not listed, so the reason says "does not list", not "does not read".
  let unreadFiles = 0;
  // Signatures of current top-level functions, keyed by `${file}::${name}`.
  const sigByKey = new Map<string, string>();
  for (const n of ctx?.callGraph?.nodes ?? []) {
    if (!n.className && !n.isExternal && n.signature) sigByKey.set(`${n.filePath}::${n.name}`, n.signature);
  }
  // Exports from the persisted dependency graph.
  try {
    const raw = await readFile(join(absDir, '.openlore/analysis/dependency-graph.json'), 'utf-8');
    const dg = JSON.parse(raw) as { nodes?: Array<{ file?: { path?: string }; exports?: Array<{ name: string; kind?: string; isReExport?: boolean }> }> };
    for (const node of dg.nodes ?? []) {
      const file = node.file?.path;
      if (!file || isTestFile(file)) continue;
      // A code file whose exports this reader does not read at all — Go, C++, Lua. Counted, not
      // skipped in silence: its exports are not "absent", they were never looked for.
      if (!SOURCE_RE.test(file) || !extractsExports(file)) {
        if (isUnclassifiedCode(file)) unreadFiles++;
        continue;
      }
      for (const exp of node.exports ?? []) {
        if (!exp.name || exp.name === 'default' || exp.isReExport) continue;
        const key = `${file}::${exp.name}`;
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
        const sig = sigByKey.get(`${file}::${exp.name}`);
        symbols.push({
          name: exp.name,
          file,
          kind: (exp.kind as SurfaceKind) ?? 'unknown',
          ...(sig ? { signature: sig } : {}),
        });
      }
    }
  } catch {
    /* no dependency graph — empty surface */
  }
  symbols.sort((a, b) => a.file.localeCompare(b.file) || a.name.localeCompare(b.name));
  const total = symbols.length;
  const cap = Math.max(1, Math.min(maxResults, MAX_SURFACE));
  const shown = symbols.slice(0, cap);
  return {
    mode: 'surface',
    surface: shown,
    total,
    truncated: total > shown.length ? { omitted: total - shown.length } : null,
    confidenceBoundary: assembleBoundary({
      staleness: await computeStaleness(absDir),
      integrity: ctx?.integrity,
      disclosures: unreadFiles > 0
        ? [`this listing covers TypeScript, JavaScript and Python; ${unreadFiles} further code file(s) hold exports it does not list — "not listed", NOT "none".`]
        : [],
    }),
  };
}

async function changedSourceFiles(absDir: string, base: string): Promise<{ files: Array<{ path: string; oldPath?: string; status: string; headPath: string }>; unassessedCodeFiles: number; prefix: string }> {
  const { getChangedFiles, getRepoPrefix } = await import('../../drift/git-diff.js');
  const diff = await getChangedFiles({ rootPath: absDir, baseRef: base, includeUnstaged: true });
  // Diff paths are the repository's; below a monorepo root the working-tree file is read without
  // the root's prefix (read with it, it is not found and every export reads as removed).
  const prefix = (await getRepoPrefix(absDir).catch(() => null)) ?? '';
  const underRoot = (p: string) => (prefix && p.startsWith(prefix) ? p.slice(prefix.length) : p);
  // A test file is not part of the public API surface — exclude it (it also tends to embed
  // `export …` strings in fixtures that would otherwise read as phantom contract symbols).
  const eligible = (p: string): boolean => SOURCE_RE.test(p) && !isTestFile(p);
  const unassessed = new Set<string>();
  const noteUnassessed = (p: string): void => { if (isUnclassifiedCode(p)) unassessed.add(p); };
  // A rename counts both names: `lib.go` → `lib.txt` removes Go code the classifier never read.
  for (const f of diff.files) { noteUnassessed(f.path); if (f.oldPath) noteUnassessed(f.oldPath); }
  const out = diff.files
    .filter((f) => eligible(f.path))
    .map((f) => ({ path: f.path, status: f.status as string, headPath: underRoot(f.path), ...(f.oldPath ? { oldPath: f.oldPath } : {}) }));
  const seen = new Set(out.map((c) => c.path));
  try {
    const { stdout } = await execFileAsync('git', gitPathArgs('ls-files', '--others', '--exclude-standard'), { cwd: absDir, maxBuffer: 16 * 1024 * 1024 });
    for (const path of stdout.split('\n').map((s) => s.trim()).filter(Boolean)) {
      if (eligible(path) && !seen.has(path)) { seen.add(path); out.push({ path, status: 'added', headPath: path }); }
      noteUnassessed(path);
    }
  } catch { /* best-effort */ }
  return { files: out, unassessedCodeFiles: unassessed.size, prefix };
}

async function diffSurface(
  absDir: string,
  ctx: Awaited<ReturnType<typeof readCachedContext>>,
  baseRef: string,
  allowBaseFallback: boolean,
  federation: { federation?: boolean; federationRepos?: string[] },
): Promise<unknown> {
  const { resolveBaseRefDisclosed, validateGitRef } = await import('../../drift/git-diff.js');
  try { validateGitRef(baseRef); } catch (e) { return { error: (e as Error).message }; }
  let base: Awaited<ReturnType<typeof resolveBaseRefDisclosed>>;
  try { base = await resolveBaseRefDisclosed(absDir, baseRef); } catch (e) { return { error: `cannot resolve base ref: ${(e as Error).message}` }; }
  // Certification is fatal on an unresolvable base: never certify against a base the
  // caller did not ask for (fix-cli-conclusion-honesty). --allow-base-fallback opts in.
  if (base.fellBack && !allowBaseFallback) {
    return { error: `base ref "${base.requested}" did not resolve — refusing to certify the public surface against a fallback base ("${base.resolved}"). Pass an existing ref, or --allow-base-fallback to accept the disclosed fallback.` };
  }
  const resolvedBase = base.resolved;
  const oldRef = await mergeBase(absDir, resolvedBase);

  const { files: changed, unassessedCodeFiles, prefix: rootPrefix } = await changedSourceFiles(absDir, resolvedBase);
  // Read base + head content for every changed file.
  const baseFiles: Array<{ path: string; content: string; language: string }> = [];
  const headFiles: Array<{ path: string; content: string; language: string }> = [];
  for (const f of changed) {
    // `f.path` is git-derived; confine the working-tree read the way structural-diff.ts
    // and impact-certificate.ts confine the same value (defense-in-depth: safeJoin
    // guarantees no escape, and this file's contents reach the caller as signatures).
    const headContent = f.status === 'deleted'
      ? ''
      : await readFileConfined(absDir, f.headPath).catch(() => '');
    const baseContent = await fileAtRef(absDir, oldRef, f.oldPath ?? f.path);
    if (headContent) headFiles.push({ path: f.path, content: headContent, language: detectLanguage(f.path) });
    if (baseContent) baseFiles.push({ path: f.oldPath ?? f.path, content: baseContent, language: detectLanguage(f.oldPath ?? f.path) });
  }

  // Read the modules a changed file re-exports FROM, even when they did not change. The compared
  // set is the changed files only, so a definition moved into an untouched module left its
  // re-export resolving to nothing — and "this reader did not read the target" was reported as
  // "the name left the surface", a false `breaking`. These files are read for lookup only: they
  // are never compared, so a change inside one is still out of this diff's scope.
  const contextFiles: Array<{ path: string; content: string; language: string }> = [];
  let moduleAbsent: ((fromFile: string, spec: string) => boolean) | undefined;
  /** Whether a cap stopped the pre-reading, so "not read" is this reader's limit, not the code's. */
  let contextTruncated = false;
  {
    let tracked: string[] = [];
    try {
      const { stdout } = await execFileAsync('git', gitPathArgs('ls-files'), { cwd: absDir, maxBuffer: 64 * 1024 * 1024 });
      tracked = stdout.split('\n').map((x) => x.trim()).filter(Boolean);
    } catch { /* no file list means no widening; the withhold below stays honest */ }
    // `ls-files` is relative to the analyzed root; the surface keys files by repository path.
    const repoPathOf = new Map(tracked.map((t) => [rootPrefix + t, t]));
    if (tracked.length > 0) {
      const onDisk = new Set(repoPathOf.keys());
      // The DISK is the authority: a file git does not list (generated, ignored) is still a module.
      // But this reader can only look INSIDE the analyzed directory, so a path that leaves it — a
      // sibling package in a monorepo — is a path it did not probe, not a module that is nowhere.
      // Calling those missing certified `major` over trees that compile.
      moduleAbsent = (fromFile, spec): boolean => {
        if (spec.includes('\\')) return false; // an escape this reader does not decode
        if (resolveModulePath(fromFile, spec, onDisk) !== undefined) return false;
        const candidates = moduleCandidates(fromFile, spec);
        if (candidates.length === 0) return false; // the path climbs out of the root: never probed
        let probedEvery = true;
        for (const cand of candidates) {
          if (!cand.startsWith(rootPrefix)) { probedEvery = false; continue; }
          try {
            if (existsSync(safeJoin(absDir, cand.slice(rootPrefix.length)))) return false;
          } catch { probedEvery = false; }
        }
        return probedEvery;
      };
    }
    const have = new Set(headFiles.map((f) => f.path));
    let frontier = headFiles;
    const resolveTarget = (fromFile: string, spec: string): string | undefined =>
      resolveModulePath(fromFile, spec, new Set(repoPathOf.keys()))
      ?? moduleCandidates(fromFile, spec).find((cand) => {
        if (!cand.startsWith(rootPrefix)) return false;
        try { return existsSync(safeJoin(absDir, cand.slice(rootPrefix.length))); } catch { return false; }
      });
    for (let hop = 0; frontier.length > 0; hop++) {
      if (hop >= 4) {
        // Truncated only where a file on the frontier really does re-export something unread: the
        // flag fired on a frontier that re-exported nothing, disclosing a cap that cut nothing.
        // OR, never assign: the 400-file cap may already have cut something, and overwriting its
        // `true` told the reader nothing had been cut.
        contextTruncated = contextTruncated || frontier.some((f) => /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i.test(f.path)
          && reExportSpecifiers(f.content).some((spec) => {
            const t = resolveTarget(f.path, spec);
            return t !== undefined && !have.has(t);
          }));
        break;
      }
      const next: typeof contextFiles = [];
      for (const f of frontier) {
        if (!/\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i.test(f.path)) continue;
        for (const spec of reExportSpecifiers(f.content)) {
          // Tracked first, then the DISK: generated code is in the repository and readable while
          // absent from `git ls-files`, and leaving it unread withheld a provable verdict.
          const target = resolveTarget(f.path, spec);
          if (!target || have.has(target)) continue;
          if (contextFiles.length >= 400) { contextTruncated = true; continue; }
          have.add(target);
          const content = await readFileConfined(absDir, repoPathOf.get(target) ?? target.slice(rootPrefix.length)).catch(() => '');
          if (!content) continue;
          const rec = { path: target, content, language: detectLanguage(target) };
          contextFiles.push(rec);
          next.push(rec);
        }
      }
      frontier = next;
    }
  }

  // Reconcile a renamed file: map base path → head path so (file,name) pairs line up.
  const headPathOf = new Map<string, string>();
  for (const f of changed) if (f.oldPath) headPathOf.set(f.oldPath, f.path);

  const importersOf = await loadImporterLookup(absDir);
  // The consumer index is built at some past commit. A file it names is checked against the file as
  // it is NOW: a by-name consumer writes the name (an alias writes it too, in its import clause), so
  // a file that does not write it is not one. A file this reader cannot read stays listed.
  const consumerText = new Map<string, string | undefined>();
  const consumerWritesName = (file: string, name: string): boolean => {
    if (!consumerText.has(file)) {
      let text: string | undefined;
      try {
        // Bounded like every other read in this module: a bundled or generated consumer is not
        // pulled whole into memory on the response path. Past the cap it stays listed, unrefuted.
        // Size and bytes come from ONE handle, so the file cannot be swapped between the two.
        const fd = openSync(safeJoin(absDir, file), 'r');
        try {
          const size = fstatSync(fd).size;
          if (size <= DECLARATION_SCAN_LIMIT) {
            const buf = Buffer.allocUnsafe(size);
            let at = 0;
            while (at < size) {
              const read = readSync(fd, buf, at, size - at, at);
              if (read <= 0) break;
              at += read;
            }
            text = buf.subarray(0, at).toString('utf8');
          }
        } finally { closeSync(fd); }
      } catch { text = undefined; }
      consumerText.set(file, text);
    }
    const text = consumerText.get(file);
    if (text === undefined) return true;
    return new RegExp(`(?<![\\w$])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w$])`).test(text);
  };
  const { extraCrossings, disclosures, ...diff } = await assembleSurfaceDiff(baseFiles, headFiles, headPathOf, ctx?.edgeStore as EdgeStoreLike | undefined, unassessedCodeFiles, importersOf, rootPrefix, contextFiles, moduleAbsent, consumerWritesName);

  // Consumer census: in-repo always; indexed sibling repos too under federation scope.
  const fedScope = resolveFederationScope(absDir, federation);
  const census = await federatedCensus(fedScope, diff.breaking);
  const breaking = census.breaking;

  // Accepted-breakage baseline: honored entries leave `findings`, but stay listed.
  const baseline = await applyBaselineFile(absDir, diff.findings);

  // Whether each breaking change's known uses still fit its new declaration, and whether the
  // symbol is published outside this repository. Advisory evidence for the before-stop hand-back
  // rule (change: make-stop-quiet-and-fast); it changes no class, finding, or severity here.
  const withUses = await describeBreakingUses(absDir, breaking, rootPrefix, ctx?.edgeStore as EdgeStoreLike | undefined);

  return {
    mode: 'diff',
    base: resolvedBase,
    head: 'working tree',
    // An allowed fallback (base.fellBack was true but --allow-base-fallback was set)
    // is disclosed structurally so the verdict never hides the base it actually used.
    ...(base.fellBack ? { baseRefFallback: { requested: base.requested, resolved: resolvedBase } } : {}),
    ...diff,
    summary: { ...diff.summary, ...weightSummary(breaking), accepted: baseline?.accepted.length ?? 0 },
    breaking: withUses,
    findings: baseline?.findings ?? diff.findings,
    consumerCensus: {
      ...census.block,
      importEvidence: importersOf ? 'dependency-graph' : 'unavailable',
      inRepoCaveat: importersOf
        ? 'In-repo consumers are resolved calls plus imports from the dependency graph. Imports the analyzer does not resolve are not seen — for example Python absolute imports in a src layout, and imports through a whole-module re-export such as `module.exports = require(...)` or a package `__init__.py`; an aliased re-export is matched by its exported name; a default, namespace, or whole-module import counts as possible use.'
        : 'No usable dependency graph: in-repo consumers are resolved calls only, so a const, class, or type is never seen as consumed. Run analyze.',
    },
    ...(baseline ? { baseline: baseline.block } : {}),
    confidenceBoundary: assembleBoundary({
      staleness: await computeStaleness(absDir),
      integrity: ctx?.integrity,
      disclosures: contextTruncated
        // A cap, not the code, is why a chain was not followed: say so, or "this reader could not
        // read it" reads as a fact about the repository.
        ? [...disclosures, 'Pre-reading of the modules a changed file re-exports from stopped at this reader\'s cap (4 hops, 400 files), so a re-export chain past it reads as not read rather than as followed.']
        : disclosures,
      // "Checked sibling repos" is only true when at least one was actually read.
      extraCrossings: !fedScope.active
        ? extraCrossings
        : consumerBoundary(breaking.length, consultedAny(census.block) ? 'federation' : 'federation-none-consulted'),
    }),
  };
}

/**
 * The uses this verdict could not cover, added to its `unchecked` list: the consumers past the
 * census cap, and the consumers in sibling repositories (named and resolved, but outside this
 * working tree, so the arity rule never saw them). Without this they would read as fitting.
 */
function withUnlisted(verdict: UseCompatibility, c: WeightedBreakingChange, underRoot: (f: string) => string): UseCompatibility {
  const extra: UseCompatibility['unchecked'] = [];
  // Root paths, like every other path in this verdict: in a monorepo sub-root the surface names
  // the declaration by its repository path, and the two spellings sat in one sentence.
  const own = underRoot(c.file);
  if (c.consumersTruncated) extra.push({ file: own, detail: `${c.consumersTruncated} further consumer(s) were past the census cap and were not checked` });
  for (const x of c.crossRepoConsumers ?? []) extra.push({ file: x.file, detail: `used in the sibling repository ${x.repo} (${x.name}), which is outside this working tree and was not checked` });
  if (c.crossRepoConsumersTruncated) extra.push({ file: own, detail: `${c.crossRepoConsumersTruncated} further consumer(s) in sibling repositories were past the cap and were not checked` });
  if (!extra.length) return verdict;
  // The true total first, then the same display cap the verdict itself keeps. Appending past the
  // cap put up to 32 clauses (one per sibling-repo consumer) on the stop line the change exists to
  // keep short, and made the total read "32 of 32" (round 2 review).
  const total = (verdict.uncheckedTotal ?? verdict.unchecked.length) + extra.length;
  const listed = [...verdict.unchecked, ...extra].slice(0, MAX_LISTED);
  return {
    ...verdict,
    unchecked: listed,
    ...(total > listed.length ? { uncheckedTotal: total } : {}),
  };
}

/** A breaking change with the hand-back rule's evidence attached. */
type BreakingWithUses = WeightedBreakingChange & {
  useCompatibility?: UseCompatibility;
  published?: PublishedVerdict;
};

/** Name-only call sites reported per changed export: enough to weigh, never a list to read. */
const MAX_NAME_ONLY_CALLS = 25;

/** Rows read per name before the scan itself is treated as cut. */
const NAME_ONLY_SCAN = 500;

type NameOnlySite = { file: string; line?: number; argCount?: number; argCountLowerBound?: boolean };

/** The name-only evidence of one changed export, as `ChangedExportUses` carries it. */
function nameOnlyOf(found: { sites: NameOnlySite[]; truncated: number } | undefined): {
  nameOnlyCalls?: NameOnlySite[]; nameOnlyCallsTruncated?: number;
} {
  if (!found) return {};
  return {
    ...(found.sites.length ? { nameOnlyCalls: found.sites } : {}),
    ...(found.truncated ? { nameOnlyCallsTruncated: found.truncated } : {}),
  };
}

/**
 * Call sites bound to a changed export's NAME only, keyed `file::name`, outside its own census.
 * Exported for tests: which sites survive the cap is the whole point of it.
 */
export function nameOnlyCallSites(
  breaking: readonly WeightedBreakingChange[],
  rootPrefix: string,
  edgeStore?: EdgeStoreLike,
): Map<string, { sites: NameOnlySite[]; truncated: number }> {
  const out = new Map<string, { sites: NameOnlySite[]; truncated: number }>();
  if (!edgeStore?.getExternalConsumers) return out;
  const underRoot = (f: string): string => (rootPrefix && f.startsWith(rootPrefix) ? f.slice(rootPrefix.length) : f);
  for (const c of breaking) {
    if (c.changeKind !== 'signature') continue;
    const declaring = underRoot(c.file);
    // A site in a file the census already lists, or in the declaration's own file, says nothing:
    // that file's uses are judged from the working tree. Those are dropped BEFORE the cap — the
    // store returns rows in no particular order, so letting them fill the cap threw away the one
    // site whose arity the new declaration refuses, with nothing disclosing it (round 3 review).
    const censused = new Set(c.consumers.map((u) => underRoot(u.file)));
    const sites: NameOnlySite[] = [];
    let truncated = 0;
    // Bounded: the stop asks this per changed signature, and a common name can have thousands of
    // unresolved call sites. A full read is treated as possibly cut, so the verdict still says a
    // site may not have been weighed.
    const rows = edgeStore.getExternalConsumers(c.name, NAME_ONLY_SCAN);
    if (rows.length >= NAME_ONLY_SCAN) truncated++;
    for (const e of rows) {
      // The same file rule the census uses, so a site here lines up with a consumer entry.
      const file = underRoot(callerToConsumer(e.callerId, 'call').file);
      if (!file || file === declaring || censused.has(file)) continue;
      if (sites.length >= MAX_NAME_ONLY_CALLS) { truncated++; continue; }
      sites.push({ file, ...(e.line ? { line: e.line } : {}), ...(e.argCount !== undefined ? { argCount: e.argCount } : {}), ...(e.argCountLowerBound ? { argCountLowerBound: true } : {}) });
    }
    if (sites.length || truncated) out.set(`${declaring}::${c.name}`, { sites, truncated });
  }
  return out;
}

/**
 * Attach, to each breaking change, whether its known uses still fit the new declaration and
 * whether the symbol is published (change: make-stop-quiet-and-fast, tasks 2.1 and 2.2).
 *
 * The surface names files by repository path and the consumer census by root path; both are
 * converted to root paths here, because the working tree is read from the analyzed root. The whole
 * step is best-effort: a failure leaves the fields absent, which the hand-back rule reads as "not
 * assessed", never as "nothing breaks".
 */
async function describeBreakingUses(
  absDir: string,
  breaking: readonly WeightedBreakingChange[],
  rootPrefix: string,
  edgeStore?: EdgeStoreLike,
): Promise<BreakingWithUses[]> {
  if (!breaking.length) return [...breaking];
  const underRoot = (f: string): string => (rootPrefix && f.startsWith(rootPrefix) ? f.slice(rootPrefix.length) : f);
  try {
    const nameOnly = nameOnlyCallSites(breaking, rootPrefix, edgeStore);
    const changes: ChangedExportUses[] = breaking.map((c) => ({
      name: c.name,
      file: underRoot(c.file),
      changeKind: c.changeKind,
      ...(c.before !== undefined ? { before: c.before } : {}),
      ...(c.after !== undefined ? { after: c.after } : {}),
      // A consumer in a sibling repository is outside this working tree, so it is never checked
      // here; the `published` verdict is what speaks for consumers OpenLore cannot see.
      uses: [...new Set(c.consumers.map((u) => u.file))].map((file) => ({
        file,
        via: c.consumers.find((u) => u.file === file)?.via,
      })),
      // Call sites the index knows only by this name. The census is built from resolved edges and
      // imports, so a caller that reached the symbol through a dynamic `import()` or a computed
      // member is in NEITHER list, and without these a census that lists one of two callers reads
      // as complete (round 2 review). The binding is unproven, so the rule may only leave such a
      // call unchecked.
      ...nameOnlyOf(nameOnly.get(`${underRoot(c.file)}::${c.name}`)),
    }));
    const [uses, cache] = [await checkKnownUses(absDir, changes), new Map<string, PublishedVerdict>()];
    const out: BreakingWithUses[] = [];
    for (const c of breaking) {
      const verdict = uses.get(`${underRoot(c.file)}::${c.name}`);
      const published = await isPublished(absDir, underRoot(c.file), cache).catch(() => undefined);
      out.push({
        ...c,
        // Every use the verdict could NOT cover is named unchecked, so it is never read as fitting:
        // a capped consumer census (a use OpenLore never listed), and a consumer in a sibling
        // repository, which is outside this working tree and so was never re-read here.
        ...(verdict ? { useCompatibility: withUnlisted(verdict, c, underRoot) } : {}),
        ...(published ? { published } : {}),
      });
    }
    return out;
  } catch {
    return [...breaking];
  }
}

function consultedAny(block: Record<string, unknown>): boolean {
  return Array.isArray(block.reposConsulted) && block.reposConsulted.length > 0;
}

/** Add consumers in indexed sibling repos (federation scope) and re-weigh each breaking change. */
async function federatedCensus(
  fedScope: ReturnType<typeof resolveFederationScope>,
  breaking: readonly WeightedBreakingChange[],
): Promise<{ breaking: WeightedBreakingChange[]; block: Record<string, unknown> }> {
  if (!fedScope.active) return { breaking: [...breaking], block: { scope: 'in-repo' } };
  const block: Record<string, unknown> = {
    scope: 'federation',
    ...(fedScope.unknownNames.length > 0 ? { unknownRepos: fedScope.unknownNames } : {}),
  };
  if (breaking.length === 0) return { breaking: [], block: { ...block, reposConsulted: [], reposSkipped: [], caveats: [] } };
  // Consumers bind the name the symbol had at the base (for a rename, the old name). Matching is by
  // name, so two breaking changes that share a name share one cross-repo list — disclosed below.
  const names = [...new Set(breaking.map((b) => b.name))];
  const batch = await findCrossRepoConsumersBatch(fedScope, names, { maxConsumers: MAX_CONSUMERS * names.length });
  const weighed = breaking.map((b) => {
    const cross = (batch.bySymbol.get(b.name) ?? [])
      .map((c) => ({ repo: c.repo, name: c.caller.name, file: c.caller.file }))
      .sort((x, y) => x.repo.localeCompare(y.repo) || x.file.localeCompare(y.file) || x.name.localeCompare(y.name));
    const dropped = Math.max(0, cross.length - MAX_CONSUMERS) + (batch.truncatedBySymbol.get(b.name) ?? 0);
    return weigh({ ...b, crossRepoConsumers: cross.slice(0, MAX_CONSUMERS), ...(dropped > 0 ? { crossRepoConsumersTruncated: dropped } : {}) }, dropped);
  });
  const droppedTotal = names.reduce((sum, name) =>
    sum + Math.max(0, (batch.bySymbol.get(name)?.length ?? 0) - MAX_CONSUMERS) + (batch.truncatedBySymbol.get(name) ?? 0), 0);
  const nameCount = new Map<string, number>();
  for (const b of breaking) nameCount.set(b.name, (nameCount.get(b.name) ?? 0) + 1);
  const sharedNames = [...nameCount].filter(([, n]) => n > 1).map(([name]) => name).sort();
  return {
    breaking: weighed,
    block: {
      ...block,
      ...(sharedNames.length > 0 ? { sharedNames } : {}),
      reposConsulted: batch.coverage.reposConsulted.map((r) => r.name),
      reposSkipped: batch.coverage.reposSkipped.map((r) => ({ name: r.name, state: r.state, reason: r.reason })),
      // Found but not listed, over every name (each change lists at most MAX_CONSUMERS).
      ...(droppedTotal > 0 ? { truncated: droppedTotal } : {}),
      caveats: [
        ...batch.coverage.caveats,
        'Sibling repos are matched on their unresolved call sites only: an import, `new`, or a const or type use of the symbol there is not counted.',
        ...(sharedNames.length > 0
          ? [`Breaking changes sharing a name (${sharedNames.join(', ')}) share one cross-repo consumer list, because sibling repos are matched by name.`]
          : []),
      ],
    },
  };
}

/**
 * Read `.openlore/public-surface-baseline.jsonl` and apply it to `findings`. Returns null when the
 * file is absent. A file that cannot be read or parsed honors NOTHING (fail-closed) and says why.
 */
async function applyBaselineFile(
  absDir: string,
  findings: readonly GovernanceFinding[],
): Promise<{ findings: GovernanceFinding[]; accepted: AcceptedBreakage[]; block: Record<string, unknown> } | null> {
  let entries: AcceptedBreakage[];
  try {
    const read = await readAcceptedBaseline(absDir);
    if (!read.present) return null;
    entries = read.entries;
  } catch (error) {
    return {
      findings: [...findings],
      accepted: [],
      block: {
        path: PUBLIC_SURFACE_BASELINE_REL_PATH,
        error: `baseline ignored, no acceptance honored: ${error instanceof Error ? error.message : String(error)}`,
        accepted: [],
        stale: [],
        unmatched: [],
      },
    };
  }
  // Only anchors of entries that match a finding matter, and the store is read once for all of them.
  const currency = new Map<string, DecisionCurrency>();
  let store: Promise<{ decisions?: PendingDecision[] }> | undefined;
  const loadStore = (): Promise<{ decisions?: PendingDecision[] }> => (store ??= loadDecisionStore(absDir));
  for (const id of anchorsToCheck(findings, entries)) {
    currency.set(id, await decisionCurrency(absDir, id, loadStore));
  }
  const applied = applyAcceptedBaseline(findings, entries, currency);
  const accepted = applied.accepted.map(({ code, subject, discriminator, justification, decision }): AcceptedBreakage =>
    ({ code, subject, ...(discriminator ? { discriminator } : {}), justification, ...(decision ? { decision } : {}) }));
  return {
    findings: applied.findings,
    accepted,
    block: {
      path: PUBLIC_SURFACE_BASELINE_REL_PATH,
      entries: entries.length,
      accepted,
      stale: applied.stale,
      unmatched: applied.unmatched,
    },
  };
}

/** Is decision `id` current? The same decision-store check `verify_claim`'s `decision-current` runs. */
async function decisionCurrency(
  absDir: string,
  id: string,
  loadStore: () => Promise<{ decisions?: PendingDecision[] }>,
): Promise<DecisionCurrency> {
  try {
    const result = await verifyDecisionCurrent(absDir, id, loadStore) as {
      verdict?: string;
      reason?: string;
      receipt?: { decision?: { supersededBy?: string } };
    };
    if (result.verdict === 'confirmed') return { current: true };
    const supersededBy = result.receipt?.decision?.supersededBy;
    return {
      current: false,
      // One line: the reason quotes repository-controlled decision ids and titles.
      reason: (result.reason ?? `decision ${id} is not current`).replace(/\s+/g, ' ').slice(0, 500),
      ...(supersededBy ? { supersededBy } : {}),
    };
  } catch (error) {
    return { current: false, reason: `decision ${id} could not be checked: ${error instanceof Error ? error.message : String(error)}` };
  }
}

/**
 * The pure breaking-change core: classify the public-surface delta between two sets of
 * file contents. No git, no readCachedContext, no clock — git I/O and the
 * confidence-boundary live in `diffSurface`. Exposed so the classification can be
 * unit-tested in CI from in-memory contents with a stub edge store. Deterministic.
 */
export async function assembleSurfaceDiff(
  baseFiles: Array<{ path: string; content: string; language: string }>,
  headFiles: Array<{ path: string; content: string; language: string }>,
  headPathOf: Map<string, string>,
  edgeStore?: EdgeStoreLike,
  /** Changed code files in a language whose signatures are not classified (they never reach this core). */
  unassessedCodeFiles = 0,
  /** Files importing a symbol, for the consumer census (see {@link resolveConsumers}). */
  importersOf?: ImporterLookup,
  /**
   * Where the analyzed root sits in the repository (`packages/app/`). The changes name files by
   * repository path; the index keys symbols and importers by root path, so the census strips it.
   */
  rootPrefix = '',
  /**
   * Files this diff does NOT compare, read only so a re-export's target can be looked at (see
   * {@link buildSurface}). Unchanged between base and head by construction, so one list serves both.
   */
  contextFiles: Array<{ path: string; content: string; language: string }> = [],
  /** Whether a relative specifier names no module at all — see {@link buildSurface}. */
  moduleAbsent?: (fromFile: string, spec: string) => boolean,
  /**
   * Whether a file this index calls a consumer still writes the name. The index is built at some
   * past commit: it named a test file that no longer mentions the symbol at all as broken by it,
   * which is a false statement of fact however stale the index is disclosed to be. Reading the
   * file refutes it. Undefined, or true, leaves the consumer listed — a file this reader could not
   * read is not proof of anything.
   */
  consumerWritesName?: (file: string, name: string) => boolean,
): Promise<{
  overall: ChangeClass;
  summary: { breaking: number; potentiallyBreaking: number; nonBreaking: number; notAssessed: number; notAssessedBreakdown: { codeFiles: number; signatures: number; memberDeclarations: number }; breakingConsumed: number; breakingUnconsumedInIndex: number };
  changes: SurfaceChange[];
  breaking: WeightedBreakingChange[];
  suggestedBump: SuggestedBump | null;
  /** Why the bump is withheld, when `suggestedBump` is null. */
  suggestedBumpWithheld?: string;
  /** Live disclosures this diff made, for the confidence boundary (never standing methodology). */
  disclosures: string[];
  findings: GovernanceFinding[];
  soundness: { posture: string; languages: string; members: string; types: string };
  extraCrossings: Array<{ kind: 'unindexed-repo'; count: number; detail: string }>;
}> {
  const baseSurface = await buildSurface(baseFiles, contextFiles, moduleAbsent);
  const headSurface = await buildSurface(headFiles, contextFiles, moduleAbsent);

  const keyHead = (f: SurfaceFn): string => `${f.file}::${f.name}`;
  const keyBase = (f: SurfaceFn): string => `${headPathOf.get(f.file) ?? f.file}::${f.name}`;

  const headByKey = new Map(headSurface.exported.map((f) => [keyHead(f), f]));
  const baseByKey = new Map(baseSurface.exported.map((f) => [keyBase(f), f]));

  const changes: SurfaceChange[] = [];
  const removedFns: SurfaceFn[] = [];
  const addedFns: SurfaceFn[] = [];

  let markedSignatures = 0;
  // This reader's OWN gap in the overload check, disclosed: a silent skip would read as a clean bill.
  let unreadableDeclarations = 0;
  // Symbols present on both sides → signature classification.
  for (const [key, head] of headByKey) {
    const base = baseByKey.get(key);
    if (!base) { addedFns.push(head); continue; }
    // A signature stored only up to a cut cannot be compared past it. Two sides cut at the same
    // point are EQUAL, so such a symbol reports no change — which is a COMPLETENESS gap, not a
    // clean bill of health, and it is disclosed as one below.
    if (isShortenedSignature(base.signature) || isShortenedSignature(head.signature)) markedSignatures++;
    // An OVERLOAD SET changed IN PLACE: the graph holds one signature for the name, so a removed
    // overload left the compared signatures equal and the answer reported no change at all.
    const baseDecl = readDeclarations(baseFiles.find((f) => f.path === base.file), base.name, base.file);
    const headDecl = readDeclarations(headFiles.find((f) => f.path === head.file), head.name, head.file);
    // Which definition the export names is not proven: saying anything about the signature would be
    // saying it about a definition this reader only guessed at. Gated on the name's declarations
    // having CHANGED — an untouched symbol in such a file flipped the whole verdict and withheld the
    // bump, which is "nothing new means nothing said" failing. The entry carries no before/after:
    // they would be the signature of whichever definition the pick happened to land on.
    if (headSurface.ambiguousNames.has(key) || baseSurface.ambiguousNames.has(keyBase(base))) {
      if (sameDeclarations(baseDecl, headDecl) && base.signature === head.signature) continue;
      changes.push({
        changeKind: 'signature',
        class: 'potentially-breaking',
        name: head.name,
        file: head.file,
        kind: kindFromSignature(head.signature),
        reasons: [`more than one definition in ${head.file} is named "${head.name}" and this reader cannot prove which one the export names, so what changed under that name is not assessed`],
        ruleCodes: ['signature-unprovable'],
      });
      continue;
    }
    const skew = overloadSkew(baseDecl, headDecl);
    if (skew !== 'same') {
      // An OVERLOAD SET is classified head by head where the heads can be paired (issue #913).
      // The heads are already read above, so no new graph node is needed to compare them — and
      // bodiless heads are deliberately NOT emitted as nodes: a graph node is the unit of
      // CALLABLE code, and a head has no body, so N nodes for one callable would multiply the
      // targets every fan-in count, reachability walk and coverage answer sees. The contract
      // question is a signature question, and this is the layer that compares signatures.
      if (skew === 'differ' && baseDecl !== undefined && headDecl !== undefined) {
        const byHead = overloadHeadChange(baseDecl, headDecl, head.language);
        if (byHead !== undefined) {
          if (byHead.reasons.length === 0) continue; // the heads are the contract, and they held
          changes.push({
            changeKind: 'signature',
            class: byHead.class,
            name: head.name,
            file: head.file,
            kind: kindFromSignature(head.signature),
            reasons: byHead.reasons,
            ruleCodes: byHead.ruleCodes,
          });
          continue;
        }
      }
      if (skew === 'unreadable') unreadableDeclarations++;
      changes.push({
        changeKind: 'signature',
        class: 'potentially-breaking',
        name: head.name,
        file: head.file,
        kind: kindFromSignature(head.signature),
        // No before/after on ANY of these: the graph holds one signature per name, so for an
        // overload set the pair can be identical beside a sentence saying the declarations differ,
        // and for the others it is the signature of a definition this reader could not single out.
        reasons: [skew === 'differ'
          ? 'the name is declared more than once (an overload set, or merged declaration blocks) and its declarations are not the same; this pass compares one signature, so the change is not assessed'
          : skew === 'sibling' ? SIBLING_DECLARATION_REASON : UNREADABLE_DECLARATIONS_REASON],
        ruleCodes: ['signature-unprovable'],
      });
      continue;
    }
    const { class: cls, reasons, ruleCodes } = classifySignatureChange(base.signature, head.signature, head.language);
    if (cls === 'non-breaking' && reasons.length === 0) continue; // unchanged contract
    changes.push({
      changeKind: 'signature',
      class: cls,
      name: head.name,
      file: head.file,
      kind: kindFromSignature(head.signature),
      before: base.signature,
      after: head.signature,
      reasons,
      ruleCodes,
    });
  }
  // Symbols only in base → removed (candidate rename source).
  for (const [key, base] of baseByKey) if (!headByKey.has(key)) removedFns.push(base);

  // Rename detection via the symbol-identity continuity map (renamed export ≠ remove+add).
  const disappeared: DisappearedSymbol[] = removedFns.map((f) => ({ nodeId: f.nodeId, name: f.name, filePath: f.file, contentHash: f.contentHash }));
  const appeared: AppearedSymbol[] = addedFns.map((f) => ({ id: f.nodeId, name: f.name, filePath: f.file, contentHash: f.contentHash, spanText: f.spanText, normBodyHash: f.normBodyHash }));
  const newNormBodyCount = headSurface.normBodyCount;
  const continuity = computeContinuity(disappeared, appeared, newNormBodyCount);
  const renamedFrom = new Set<string>();
  const renamedTo = new Set<string>();
  // A name this module path still exports is a name no consumer lost. The definition may have
  // moved to another file, or been rewritten past recognition, as long as `export { x }` or
  // `export { x } from './b.js'` keeps it public from the SAME path the consumer imports.
  // What a path's RE-EXPORTS say about a name whose definition left the file.
  //   served    — a named re-export, and some head file declares the name: the path still serves
  //               it, so what remains to decide is whether the contract is the same.
  //   unprovable— a named re-export from a package this reader does not read, or `export * from`,
  //               whose names it cannot enumerate: neither gone nor present.
  //   absent    — no re-export covers the name, or it is re-exported from a file in this repo
  //               that does not declare it (a dangling barrel): provably off the surface.
  // Reading any re-export as proof that nothing changed is what turned a removed required
  // parameter, and a re-export of a module that does not exist, into `non-breaking`.
  const exportStateAt = (baseFile: string, name: string): 'served' | 'unprovable' | 'absent' => {
    const own = headSurface.reExportsByFile.get(headPathOf.get(baseFile) ?? baseFile);
    if (!own) return 'absent';
    const entry = own.get(name);
    if (entry !== undefined) {
      // Served only where the module this clause NAMES provides the name, following its own
      // re-exports. Crediting the name alone would read `export { x } from './b.js'` as served
      // because some unrelated file happens to declare an `x`.
      if (entry.target !== undefined) return servesName(entry.target, entry.local) ?? 'unprovable';
      // A pass-through of an imported binding (`import { x } …; export { x };`) names no module
      // here; the import statement does, and this reader does not follow it, so the name's own
      // presence in the analyzed set is all the proof there is.
      if (entry.source === '') return headSurface.localExportNames.has(entry.local) ? 'served' : 'absent';
      // A specifier this reader could not resolve to a file it read — a package, or a relative
      // path to a module outside the set — is NOT proof of absence: it is a file not read. Calling
      // it absent reported a definition moved into an untouched module as removed, a false
      // `breaking`. (The caller widens the set where it can; see `contextFiles`.) The exception is
      // a relative path that names no file in the REPOSITORY: that module does not exist.
      return entry.missing === true ? 'absent' : 'unprovable';
    }
    return starState(headPathOf.get(baseFile) ?? baseFile, name);
  };
  /** What a file's `export * from` clauses say about a name. Every star is consulted. */
  const starState = (file: string, name: string): 'served' | 'unprovable' | 'absent' => {
    const stars = headSurface.starsByFile.get(file) ?? [];
    if (stars.length === 0) return 'absent';
    let anyUnknown = false;
    for (const star of stars) {
      // A star whose path names NO module is not an unknown: it serves nothing. Only the named
      // form honoured `missing`, so `export * from './gone.js'` withheld where it should prove.
      if (star.target === undefined) { if (star.missing !== true) anyUnknown = true; continue; }
      const got = servesName(star.target, name);
      if (got === 'served') return 'served';
      if (got === undefined) anyUnknown = true;
    }
    return anyUnknown ? 'unprovable' : 'absent';
  };
  /**
   * Whether `file` serves `name` from its own declarations, or from a module it re-exports.
   * `undefined` means the chain left the analyzed set, which is neither proof nor refutation.
   * Bounded, so a cycle of barrels cannot spin.
   */
  const servesName = (file: string, name: string, seen = new Set<string>()): 'served' | 'absent' | undefined => {
    if (seen.has(file) || seen.size > 16) return undefined;
    seen.add(file);
    if (headSurface.ownExportsByFile.get(file)?.has(name)) return 'served';
    const re = headSurface.reExportsByFile.get(file);
    if (!re) return 'absent';
    const entry = re.get(name);
    if (entry) {
      if (entry.target !== undefined) return servesName(entry.target, entry.local, seen);
      // Unresolved means unread, never absent — unless the module is in no file of the
      // repository, which is a dangling specifier (see `exportStateAt`).
      return entry.missing === true ? 'absent' : undefined;
    }
    // `export * from './b.js'` may or may not carry the name; where every star target resolves
    // inside the set the question is still answerable by looking. EVERY star is consulted: with
    // them stored under one key, a barrel with two lost the first.
    const stars = headSurface.starsByFile.get(file) ?? [];
    if (stars.length === 0) return 'absent';
    let anyUnknown = false;
    for (const star of stars) {
      // A star whose path names NO module is not an unknown: it serves nothing. Only the named
      // form honoured `missing`, so `export * from './gone.js'` withheld where it should prove.
      if (star.target === undefined) { if (star.missing !== true) anyUnknown = true; continue; }
      const got = servesName(star.target, name, seen);
      if (got === 'served') return 'served';
      if (got === undefined) anyUnknown = true;
    }
    return anyUnknown ? undefined : 'absent';
  };
  /** The file and local name that serve `name` at `file`, when the chain resolves inside the set. */
  const serverOf = (file: string, name: string, seen = new Set<string>()): { file: string; local: string } | undefined => {
    if (seen.has(file) || seen.size > 16) return undefined;
    seen.add(file);
    if (headSurface.ownExportsByFile.get(file)?.has(name)) return { file, local: name };
    const entry = headSurface.reExportsByFile.get(file)?.get(name);
    if (entry?.target !== undefined) return serverOf(entry.target, entry.local, seen);
    for (const star of headSurface.starsByFile.get(file) ?? []) {
      if (star.target === undefined) continue;
      const got = serverOf(star.target, name, new Set(seen));
      if (got) return got;
    }
    return undefined;
  };
  /** The head definition now serving `name`, when exactly one is exported under it. */
  const soleHeadDefinition = (baseFile: string, name: string): SurfaceFn | undefined => {
    const local = headSurface.reExportsByFile.get(headPathOf.get(baseFile) ?? baseFile)?.get(name)?.local ?? name;
    // A definition that moved into an UNCHANGED module is found among the context files: the
    // compared set does not hold it, and "this reader could not read the declaration" was reported
    // for a move whose target was there to read.
    const hits = [...headSurface.exported, ...headSurface.contextExported].filter((f) => f.name === local);
    return hits.length === 1 ? hits[0] : undefined;
  };
  // A name reported as a move is not also a new export at its new path: saying both told the
  // reader a symbol was added that was there all along, and pushed the bump to `minor`.
  // Keyed `path::name`: suppressing by bare name hid a genuinely new export of the same name at
  // another path.
  const movedNames = new Set<string>();
  const movedTargets = new Set<string>();
  /**
   * Why the name's new home could not be read. Each branch names the cause it tested for: a
   * single sentence blamed "a package this reader does not read" for a relative specifier, for an
   * `export *`, and for an ambiguity — three different facts, two of them untrue.
   */
  /** Whether following re-exports from `file` for `name` returns to a file already visited. */
  const cycles = (file: string, name: string, seen = new Set<string>()): boolean => {
    if (seen.has(file)) return true;
    seen.add(file);
    if (headSurface.ownExportsByFile.get(file)?.has(name)) return false;
    const entry = headSurface.reExportsByFile.get(file)?.get(name);
    if (entry?.target !== undefined) return cycles(entry.target, entry.local, seen);
    return (headSurface.starsByFile.get(file) ?? []).some((t) => t.target !== undefined && cycles(t.target, name, new Set(seen)));
  };
  const whyUnprovable = (headPath: string, name: string, target?: string): string => {
    // FOLLOW the chain to the hop that stopped the answer. Reading only the first hop named the
    // first module for a chain blocked three modules later by a package, and never reached the
    // ambiguity branch at all — a reason that states a cause this reader did not find.
    let file = headPath;
    let local = name;
    // Keyed by file AND name: a diamond that re-enters a barrel under another local name is not a
    // cycle, and reporting one named a file that plainly declares the name.
    const seen = new Set<string>();
    for (let hop = 0; hop < 16; hop++) {
      if (seen.has(`${file}::${local}`)) return `the re-export chain through ${file} returns to a file it has already passed through, so where the name is served cannot be read`;
      seen.add(`${file}::${local}`);
      const entry = headSurface.reExportsByFile.get(file)?.get(local);
      if (entry === undefined) {
        const stars = headSurface.starsByFile.get(file) ?? [];
        if (stars.length === 0) return 'this reader could not read where the module path now serves the name from';
        // Which star stopped the answer: one whose target is outside the set, or one that led back
        // here. One sentence blamed "outside the analyzed set" for both, and for a cycle between
        // two files that were plainly in it.
        const outside = stars.filter((t) => t.target === undefined && t.missing !== true).map((t) => t.source);
        if (outside.length > 0) return `the module path re-exports with \`export *\` from ${outside.join(', ')}, which this reader did not read, so its names are not enumerated here`;
        const cyclic = stars.find((t) => t.target !== undefined && cycles(t.target, local));
        if (cyclic) return `the \`export *\` chain from ${cyclic.source} returns to a file it has already passed through, so where the name is served cannot be read`;
        return 'the module path re-exports with `export *`, and following it did not reach a file that serves the name';
      }
      if (entry.target === undefined) {
        return entry.source.startsWith('.') || entry.source === ''
          ? `the module path re-exports the name from ${entry.source || 'an imported binding'}, which this reader did not read`
          : `the module path re-exports the name from the package ${entry.source}, which this reader does not read`;
      }
      // The target was read. Where it declares the name itself, the chain ends here and the cause
      // is this file: either several candidates, or a declaration that could not be compared.
      if (headSurface.ownExportsByFile.get(entry.target)?.has(entry.local) === true) {
        // Candidates are counted over everything read, CONTEXT INCLUDED — the lookup that resolves
        // the move searches both, so counting one set reported "ambiguous" never, or wrongly.
        const candidates = [...headSurface.exported, ...headSurface.contextExported].filter((f) => f.name === entry.local).length;
        if (candidates > 1) return `${candidates} definitions this reader read are exported as "${entry.local}", so which one ${entry.source} now serves is ambiguous`;
        return `the module path re-exports the name from ${target ?? entry.target}, whose declaration of it this reader could not read`;
      }
      file = entry.target;
      local = entry.local;
    }
    return `the re-export chain from ${headPath} is longer than this reader follows (it stopped at ${file}), so where the name is served is not assessed`;
  };
  /** The change to report for a base symbol whose path re-exports its name from elsewhere. */
  /**
   * Whether either side declares the name more than once. An OVERLOAD SET is several declarations
   * under one name and the graph holds ONE signature for it, so comparing that one certified a
   * lost overload as `non-breaking` on a tree the compiler rejects.
   */
  const isOverloadMove = (base: SurfaceFn, head: { file: string; name: string }): SkewVerdict =>
    overloadSkew(
      readDeclarations(baseFiles.find((f) => f.path === base.file), base.name, base.file),
      readDeclarations([...headFiles, ...contextFiles].find((f) => f.path === head.file), head.name, head.file),
    );
  const movedChange = (base: SurfaceFn, state: 'served' | 'unprovable', target?: string): SurfaceChange => {
    const headPath = headPathOf.get(base.file) ?? base.file;
    const head = state === 'served' ? soleHeadDefinition(base.file, base.name) : undefined;
    movedNames.add(`${headPath}::${base.name}`);
    if (head !== undefined && headSurface.ambiguousNames.has(`${head.file}::${head.name}`)) {
      movedNames.add(`${head.file}::${head.name}`);
      movedTargets.add(head.nodeId);
      return {
        changeKind: 'signature',
        class: 'potentially-breaking',
        name: base.name,
        file: headPath,
        kind: kindFromSignature(base.signature),
        // No before/after: which definition the export names was never proven here either.
        reasons: [`definition moved to ${head.file}; more than one definition there is named "${head.name}" and this reader cannot prove which one the export names, so the change is not assessed`],
        ruleCodes: ['signature-unprovable'],
      };
    }
    const overloaded: SkewVerdict = head === undefined ? 'same' : isOverloadMove(base, head);
    if (overloaded === 'unreadable') unreadableDeclarations++;
    if (head && overloaded === 'same') {
      movedNames.add(`${head.file}::${head.name}`);
      movedTargets.add(head.nodeId);
      const { class: cls, reasons, ruleCodes } = classifySignatureChange(base.signature, head.signature, head.language);
      const moved = `definition moved to ${head.file}; the name is still exported from the same module path`;
      return {
        changeKind: 'signature',
        class: cls,
        name: base.name,
        file: headPath,
        kind: kindFromSignature(base.signature),
        before: base.signature,
        after: head.signature,
        reasons: reasons.length > 0 ? [moved, ...reasons] : [moved],
        ruleCodes,
      };
    }
    if (head && overloaded !== 'same') {
      movedNames.add(`${head.file}::${head.name}`);
      movedTargets.add(head.nodeId);
      return {
        changeKind: 'signature',
        class: 'potentially-breaking',
        name: base.name,
        file: headPath,
        kind: kindFromSignature(base.signature),
        // No before/after here either (see the in-place branch): the signature this reader holds is
        // the one it could not single out, so printing it as the "before" states what it never proved.
        reasons: [overloaded === 'differ'
          ? `definition moved to ${head.file}; the name is still exported from the same module path, but it is declared more than once (an overload set, or merged declaration blocks) and its declarations are not the same, so the change is not assessed`
          : `definition moved to ${head.file}; the name is still exported from the same module path, but ${overloaded === 'sibling' ? SIBLING_DECLARATION_REASON : UNREADABLE_DECLARATIONS_REASON}`],
        ruleCodes: ['signature-unprovable'],
      };
    }
    // The path serves the name from somewhere this reader did not follow, or from more than one
    // candidate: the contract behind it is NOT assessed, and saying nothing changed would assert
    // what was never compared.
    return {
      changeKind: 'signature',
      class: 'potentially-breaking',
      name: base.name,
      file: headPath,
      kind: kindFromSignature(base.signature),
      // No before/after: what the path serves now was never read, so there is no "after" to state.
      reasons: [`the definition left this file and ${whyUnprovable(headPath, base.name, target)}, so whether the same contract is still served here is not assessed`],
      ruleCodes: ['signature-unprovable'],
    };
  };
  for (const pair of continuity.pairs) {
    renamedFrom.add(pair.from.nodeId);
    renamedTo.add(pair.to.id);
    const base = removedFns.find((f) => f.nodeId === pair.from.nodeId)!;
    // The path still serves the BASE name — `export { x }` or `export { newFoo as x }` — so no
    // consumer's import changed, whatever the definition behind it is now called. Gating this on
    // the definition keeping its name read an alias that preserves the public name as a rename.
    const movedState = exportStateAt(base.file, base.name);
    if (movedState !== 'absent') {
      // The continuity pair names the definition now serving it, so its contract IS comparable
      // even where `soleHeadDefinition` cannot pick one out by name.
      const paired = headSurface.exported.find((f) => f.nodeId === pair.to.id);
      movedNames.add(`${headPathOf.get(base.file) ?? base.file}::${base.name}`);
      const pairedSkew: SkewVerdict = paired === undefined ? 'same' : isOverloadMove(base, paired);
      // The pair names the definition, so the cause is known HERE: falling through to the moved
      // reason blamed "this reader could not read where the module path serves the name", which it
      // read fine, and skipped the disclosure the gap is counted in.
      if (movedState === 'served' && paired && pairedSkew !== 'same') {
        if (pairedSkew === 'unreadable') unreadableDeclarations++;
        movedNames.add(`${paired.file}::${paired.name}`);
        movedTargets.add(paired.nodeId);
        changes.push({
          changeKind: 'signature',
          class: 'potentially-breaking',
          name: base.name,
          file: headPathOf.get(base.file) ?? base.file,
          kind: kindFromSignature(base.signature),
          // No before/after on a verdict this reader could not prove (see the in-place branch).
          reasons: [pairedSkew === 'differ'
            ? `definition moved to ${paired.file}; the name is still exported from the same module path, but it is declared more than once (an overload set, or merged declaration blocks) and its declarations are not the same, so the change is not assessed`
            : `definition moved to ${paired.file}; the name is still exported from the same module path, but ${pairedSkew === 'sibling' ? SIBLING_DECLARATION_REASON : UNREADABLE_DECLARATIONS_REASON}`],
          ruleCodes: ['signature-unprovable'],
        });
        continue;
      }
      if (movedState === 'served' && paired) {
        movedNames.add(`${paired.file}::${paired.name}`);
        movedTargets.add(paired.nodeId);
        const { class: cls, reasons, ruleCodes } = classifySignatureChange(base.signature, paired.signature, paired.language);
        const moved = `definition moved to ${paired.file}; the name is still exported from the same module path`;
        changes.push({
          changeKind: 'signature',
          class: cls,
          name: base.name,
          file: headPathOf.get(base.file) ?? base.file,
          kind: kindFromSignature(base.signature),
          before: base.signature,
          after: paired.signature,
          reasons: reasons.length > 0 ? [moved, ...reasons] : [moved],
          ruleCodes,
        });
      } else {
        changes.push(movedChange(base, movedState, pair.to.filePath));
      }
      continue;
    }
    changes.push({
      changeKind: 'renamed',
      class: 'breaking', // consumers binding the old name break, but it IS a rename, not a remove
      name: base.name,
      file: base.file,
      kind: kindFromSignature(base.signature),
      before: base.signature,
      after: pair.to.id.slice(pair.to.id.lastIndexOf('::') + 2),
      reasons: [pair.to.name === base.name
        ? `this module path no longer exports "${base.name}"; the definition moved to ${pair.to.filePath} and is not re-exported here (${pair.reason}, basis: ${pair.basis})`
        : `exported symbol renamed to "${pair.to.name}" (${pair.reason}, basis: ${pair.basis})`],
      ruleCodes: ['export-renamed'],
      rename: {
        to: pair.to.name, file: pair.to.filePath, reason: pair.reason, basis: pair.basis,
        // The body matches modulo the name, and the name is not used inside it: nothing but the
        // declaration changed. (A body that also calls `api.add` → `api.sum` matches modulo the
        // name too, but its behavior changed.)
        // A move to another file can bind the body's free names to other imports (review round 3).
        nameOnlyAtDeclaration: pair.from.filePath === pair.to.filePath
          && (pair.basis === 'exact-body' || wordCount(pair.to.spanText, pair.to.name) === 1),
      },
    });
  }

  // Genuine removals (not a confident rename) → breaking. A symbol that is STILL defined in the
  // head file but no longer exported is a VISIBILITY REDUCTION (public → private), not a removal —
  // both break consumers, but the distinction is reported honestly.
  for (const base of removedFns) {
    if (renamedFrom.has(base.nodeId)) continue;
    const headPath = headPathOf.get(base.file) ?? base.file;
    // Still exported from the same path (re-exported from wherever it now lives) → nothing
    // removed and no visibility reduced; the symbol's own contract change, if any, is classified
    // at its new definition site.
    const state = exportStateAt(base.file, base.name);
    if (state !== 'absent') { changes.push(movedChange(base, state)); continue; }
    const stillDefined = headSurface.allFnNames.get(headPath)?.has(base.name) ?? false;
    changes.push({
      changeKind: stillDefined ? 'visibility-reduced' : 'removed',
      class: 'breaking',
      name: base.name,
      file: headPath,
      kind: kindFromSignature(base.signature),
      before: base.signature,
      reasons: [stillDefined
        ? 'exported symbol is still defined but no longer exported (visibility reduced: public → private)'
        : 'exported symbol was removed from the public surface'],
      ruleCodes: [stillDefined ? 'export-visibility-reduced' : 'export-removed'],
    });
  }

  // New exports (not a rename target) → non-breaking.
  for (const head of addedFns) {
    if (renamedTo.has(head.nodeId) || movedTargets.has(head.nodeId)) continue;
    changes.push({
      changeKind: 'added',
      class: 'non-breaking',
      name: head.name,
      file: head.file,
      kind: kindFromSignature(head.signature),
      after: head.signature,
      reasons: ['new export added to the public surface'],
      ruleCodes: ['export-added'],
    });
  }

  // Name-level export pass: catch removed/added EXPORTS that resolve to no function node —
  // aliased re-exports (`export { impl as publicName }`), generators, and const/class/type
  // exports. Without this, removing such an export reads as "no change" (a false-safe, the
  // dangerous direction). Function-backed symbols are already handled above and are excluded
  // here so nothing is double-counted; their internal contract change is classified above.
  const handledKeys = new Set<string>();
  for (const f of headSurface.exported) handledKeys.add(`${f.file}::${f.name}`);
  for (const f of baseSurface.exported) handledKeys.add(`${headPathOf.get(f.file) ?? f.file}::${f.name}`);
  for (const pair of continuity.pairs) {
    handledKeys.add(`${headPathOf.get(pair.from.filePath) ?? pair.from.filePath}::${pair.from.name}`);
    handledKeys.add(`${pair.to.filePath}::${pair.to.name}`);
  }
  // Exported name sets, both keyed by the HEAD-side path (so a renamed file lines up).
  const baseContentByPath = new Map<string, { content: string; language: string }>();
  const baseNamesByPath = new Map<string, Set<string>>();
  for (const bf of baseFiles) {
    baseContentByPath.set(headPathOf.get(bf.path) ?? bf.path, { content: bf.content, language: bf.language });
    const hp = headPathOf.get(bf.path) ?? bf.path;
    const set = baseNamesByPath.get(hp) ?? new Set<string>();
    for (const n of exportedNames(bf.content, bf.language)) set.add(n);
    baseNamesByPath.set(hp, set);
  }
  const headNamesByPath = new Map<string, Set<string>>();
  for (const hf of headFiles) headNamesByPath.set(hf.path, exportedNames(hf.content, hf.language));
  // TWO passes over the paths: every disappearance is decided first, because a move found at one
  // path tells the other path's `added` side that the name is not new there. One pass reported the
  // moved definition as an addition whenever its target happened to come first.
  const surfacePaths = new Set([...baseNamesByPath.keys(), ...headNamesByPath.keys()]);
  // Members of exported interfaces and abstract classes, CLASSIFIED (issue #879). The graph held
  // these declarations all along; `buildSurface` dropped them before the classifier saw them.
  // Computed BEFORE the in-place pass below, which consults it: an interface whose only change is
  // a member this pass classified must not ALSO be disclosed there as a declaration that changed
  // unassessed. Two entries for one edit — one naming the rule, one saying nothing was assessed —
  // would contradict each other, and the second would be a gap that is not there.
  const memberComparison = compareMembers(baseSurface.memberSigs, headSurface.memberSigs, headPathOf);
  /** Classified member declarations per owner, both sides, whitespace-collapsed. */
  const classifiedMembers = new Map<string, { before: string[]; after: string[] }>();
  for (const c of memberComparison.changes) {
    const owner = c.name.slice(0, c.name.lastIndexOf('.'));
    const key = `${c.file}::${owner}`;
    const entry = classifiedMembers.get(key) ?? classifiedMembers.set(key, { before: [], after: [] }).get(key)!;
    if (c.before !== undefined) entry.before.push(collapseSpaces(c.before));
    if (c.after !== undefined) entry.after.push(collapseSpaces(c.after));
  }

  for (const path of surfacePaths) {
    const baseN = baseNamesByPath.get(path) ?? new Set<string>();
    const headN = headNamesByPath.get(path) ?? new Set<string>();
    for (const name of baseN) {
      if (headN.has(name) || handledKeys.has(`${path}::${name}`)) continue;
      const base = baseContentByPath.get(path);
      const declared = base ? declarationLine(base.content, name, base.language) : undefined;
      // A class, const, type or interface whose definition moved behind a re-export at this same
      // path. `exportedNames` drops re-exports on purpose, so this pass saw the name vanish and
      // called it `breaking` with a `major` bump while every consumer import still resolved —
      // which is how a repository that barrels its own surface reads its own refactors. There is
      // no signature to compare here, so the name is all this pass can speak to: served, or not.
      const reState = exportStateAt(path, name);
      if (reState !== 'absent') {
        movedNames.add(`${path}::${name}`);
        // There is no signature to classify here, so the DECLARATION TEXT is what can be compared.
        // Two identical declarations prove the move changed nothing; a different one is a change
        // this pass does not classify — and calling it `non-breaking` with a green bump because
        // the NAME is still served certified `type T = (a: number) => void` becoming
        // `type T = string` as safe, in the same sentence that admitted it had not compared them.
        const server = reState === 'served' ? serverOf(path, name) : undefined;
        const headDecl = server
          ? (() => {
            // The CONTEXT files too: a type or interface de-duplicated into an untouched module
            // was not found here, and a one-line declaration was reported as spanning more than
            // one line — a reason that states something untrue, and a provable "no change" lost.
            const hf = [...headFiles, ...contextFiles].find((f) => f.path === server.file);
            return hf ? declarationLine(hf.content, server.local, hf.language) : undefined;
          })()
          : undefined;
        if (server) movedNames.add(`${server.file}::${name}`);
        const comparable = declared?.whole === true && headDecl?.whole === true;
        const same = comparable && declared!.full === headDecl!.full;
        changes.push({
          changeKind: 'signature',
          class: same ? 'non-breaking' : 'potentially-breaking',
          name,
          file: path,
          kind: 'unknown',
          // Only where BOTH declarations were read WHOLE is there a pair to state. Stating the
          // first LINE of each otherwise printed two identical truncated prefixes beside a reason
          // saying nothing was compared — read as proof the declaration did not change — and gave
          // three different unprovable changes to one symbol the same acceptance discriminator.
          ...(comparable ? { before: declared!.head, after: headDecl!.head } : {}),
          reasons: [same
            ? `definition moved to ${server!.file}; the name is still exported from the same module path, with the same declaration`
            : reState !== 'served'
              // Not "outside the analyzed set": a module inside it that a cap of this reader's own
              // stopped it from reading is also unread, and saying it is outside is untrue.
              ? 'the definition left this file and the module path re-exports the name from a module this reader did not read, so whether it is still served is not assessed'
              : comparable
                ? `definition moved to ${server?.file ?? 'another file'}; the name is still exported from the same module path, but its declaration is not the same and this pass does not classify a non-function declaration, so the change is not assessed`
                : `definition moved to ${server?.file ?? 'another file'}; the name is still exported from the same module path, but the declaration spans more than the line this pass compares, so a change inside it is not assessed`],
          ruleCodes: same ? [] : ['signature-unprovable'],
        });
        continue;
      }
      changes.push({
        changeKind: 'removed',
        class: 'breaking',
        name,
        file: path,
        kind: 'unknown',
        // The first line of a declaration that does not end on it is a prefix, not the contract
        // that was removed, and two different removals would share it.
        ...(declared?.whole === true ? { before: declared.head } : {}),
        reasons: ['exported symbol was removed from the public surface (no signature available — non-function or aliased export)'],
        ruleCodes: ['export-removed'],
      });
    }
  }
  for (const path of surfacePaths) {
    const baseN = baseNamesByPath.get(path) ?? new Set<string>();
    const headN = headNamesByPath.get(path) ?? new Set<string>();
    for (const name of headN) {
      if (baseN.has(name) || handledKeys.has(`${path}::${name}`) || movedNames.has(`${path}::${name}`)) continue;
      changes.push({
        changeKind: 'added',
        class: 'non-breaking',
        name,
        file: path,
        kind: 'unknown',
        reasons: ['new export added to the public surface'],
        ruleCodes: ['export-added'],
      });
    }
  }

  // A NON-FUNCTION export that changed IN PLACE — same file on both sides, no move. The signature
  // pass compares function nodes, and the two passes above compare a name that appeared or
  // disappeared; a declaration that stayed put and changed its text was compared by NONE of them.
  // An exported interface gaining a required member, `export const LIMIT: number` becoming
  // `: string`, and `export type Kind = 'a' | 'b'` narrowing to `'a'` each reported NO CHANGE AT
  // ALL — no entry, no count, no disclosure — beside the line "no change to the public surface"
  // and a `patch` bump, while `tsc` rejects a consumer of each (TS2345, TS2322, TS2345).
  //
  // This reader does not model an interface member, an enum member or a type-alias body, so it
  // cannot classify the change — but "not classified" is not "no change". The declaration TEXT is
  // compared, exactly as the move path above does: identical text proves nothing changed and stays
  // silent, different text is disclosed as not assessed, and text this reader could not read whole
  // says so in its own words. The bump is then withheld rather than printed as `patch`.
  for (const path of surfacePaths) {
    const baseN = baseNamesByPath.get(path) ?? new Set<string>();
    const headN = headNamesByPath.get(path) ?? new Set<string>();
    const baseFile = baseContentByPath.get(path);
    const headFile = headFiles.find((f) => f.path === path);
    if (baseFile === undefined || headFile === undefined) continue;
    // Identical content cannot hold a changed declaration, and this is the common case.
    if (baseFile.content === headFile.content) continue;
    for (const name of headN) {
      if (!baseN.has(name)) continue; // appeared or disappeared: the passes above own it
      if (handledKeys.has(`${path}::${name}`) || movedNames.has(`${path}::${name}`)) continue;
      const baseDecl = readDeclarations(baseFile, name, path);
      const headDecl = readDeclarations(headFile, name, path);
      // A CLASS is excluded. Its declaration span is its whole body, so changing a `#private`
      // method's body read as a change to the public surface — a gap nobody can act on, which is
      // the noise the north star's "nothing new means nothing said" forbids, and the same mistake
      // the member pass beside it already records having made. A class's public members have their
      // own comparison (`memberSigs` / `changedMemberCount`); its FIELDS are not declarations the
      // graph holds and are still not compared, which is issue #879's work, not a text comparison's.
      if (isClassDeclaration(baseDecl) || isClassDeclaration(headDecl)) continue;
      // Read whole on both sides with the same CONTRACT text: a proof that the declaration did not
      // change, and the one case that may stay silent.
      if (sameContractDeclarations(baseDecl, headDecl)) continue;
      const readable = baseDecl !== undefined && headDecl !== undefined
        && baseDecl.trusted && headDecl.trusted
        && baseDecl.matches.length > 0 && headDecl.matches.length > 0
        && baseDecl.matches.every((d) => d.closed) && headDecl.matches.every((d) => d.closed);
      // With nothing read on either side there is no evidence the declaration changed at all, only
      // that this reader cannot see it. That is still a gap, and still not "no change".
      if (!readable) {
        changes.push({
          changeKind: 'signature',
          class: 'potentially-breaking',
          name,
          file: path,
          kind: 'unknown',
          reasons: [`the file changed and this reader could not read this name's declaration whole on both sides (${UNREADABLE_DECLARATIONS_REASON.split(',')[0]}), so a change to it is not assessed`],
          ruleCodes: ['signature-unprovable'],
        });
        continue;
      }
      const beforeText = allDeclarationTexts(baseDecl).map(contractTextOf).join(' ');
      const afterText = allDeclarationTexts(headDecl).map(contractTextOf).join(' ');
      // Already assessed, member by member? Take the classified member declarations out of both
      // sides; if what is LEFT is the same text, every difference in this declaration is one the
      // member pass just classified, and a second entry saying it was not assessed would be
      // false. A residual that still differs is a real gap — a property, an added member, a
      // changed extends clause — and is disclosed as before.
      const classified = classifiedMembers.get(`${path}::${name}`);
      if (classified !== undefined
        && stripAll(collapseSpaces(beforeText), classified.before)
          === stripAll(collapseSpaces(afterText), classified.after)) continue;
      changes.push({
        changeKind: 'signature',
        class: 'potentially-breaking',
        name,
        file: path,
        kind: 'unknown',
        before: beforeText.slice(0, 300),
        after: afterText.slice(0, 300),
        reasons: ['the declaration changed in place, and this pass does not classify a non-function declaration — an interface member, an enum member or a type-alias body is not modeled here — so the change is not assessed'],
        ruleCodes: ['signature-unprovable'],
      });
    }
  }

  changes.push(...memberComparison.changes);

  changes.sort((a, b) => a.file.localeCompare(b.file) || a.name.localeCompare(b.name) || a.changeKind.localeCompare(b.changeKind));

  const oldPathOf = new Map([...headPathOf].map(([oldPath, headPath]) => [headPath, oldPath]));
  // Attach the in-repo consumers each breaking change affects: the consumers of the name as it was
  // at the base. For a RENAME only the old name counts — a caller already on the new name is fine.
  const breaking = changes
    .filter((c) => c.class === 'breaking')
    .map((c) => {
      // An index built at the base keys the symbol by its OLD path when the defining file was renamed.
      const underRoot = (f: string) => (rootPrefix && f.startsWith(rootPrefix) ? f.slice(rootPrefix.length) : f);
      const files = [...new Set([c.file, oldPathOf.get(c.file) ?? c.file, ...(c.rename ? [c.rename.file] : [])].map(underRoot))];
      // The old name no longer exists at HEAD for a removal or a rename, so an index built after the
      // change keeps its callers only as unresolved calls to that name.
      const gone = c.changeKind === 'removed' || c.changeKind === 'renamed';
      const { consumers, truncated } = resolveConsumers(edgeStore, files.map((f) => `${f}::${c.name}`), {
        files,
        name: c.name,
        ...(gone ? { unresolvedName: c.name } : {}),
        ...(c.changeKind === 'visibility-reduced' ? { crossFileOnly: true } : {}),
      }, importersOf);
      // A whole-module import may use the symbol without writing its name, so only a by-name
      // consumer is refutable by the text.
      const written = consumerWritesName === undefined
        ? consumers
        : consumers.filter((x) => x.via === 'module-import' || x.file === '' || consumerWritesName(underRoot(x.file), c.name));
      return weigh({ ...c, consumers: written, consumersTruncated: truncated });
    });

  // A changed file in a language whose signatures are not classified means the answer is not an
  // all-clear: an exported Go function's arity changed and the verdict read `non-breaking`, with a
  // green check, beside a bump withheld for exactly that reason.
  // A signature stored only up to a cut is the same kind of gap: both sides were cut at the same
  // offset, so they compare EQUAL and the symbol reports no change. Reading that as `non-breaking`
  // — with a green check and a suggested bump — turned the mark, which exists to stop a reader
  // comparing a cut, into a clean bill of health for a removed parameter past the cut.
  // A changed member declaration is a third gap of the same kind: it is not compared at all.
  // Only what the member pass could NOT classify. A member it DID classify is no longer a gap:
  // its rule code carries the verdict, so counting it here too would withhold the bump over a
  // change the answer just stated.
  const changedMembers = memberComparison.notAssessed;
  const assessedOverall = overallClass(changes);
  const notAssessedCount = unassessedCodeFiles + markedSignatures + changedMembers;
  const notAssessed = notAssessedCount > 0;
  const overall: ChangeClass = notAssessed && assessedOverall !== 'breaking'
    ? 'potentially-breaking'
    : assessedOverall;
  const anyClassifiable = headFiles.some((f) => signatureClassifiable(f.language)) || baseFiles.some((f) => signatureClassifiable(f.language));

  // Honesty: consumers in unindexed/external downstreams are never visible.
  const extraCrossings = consumerBoundary(breaking.length, 'in-repo');
  const bump = bumpVerdict(changes, !notAssessed && (anyClassifiable || (baseFiles.length === 0 && headFiles.length === 0)), unassessedCodeFiles, markedSignatures, changedMembers);

  return {
    overall,
    summary: {
      breaking: changes.filter((c) => c.class === 'breaking').length,
      potentiallyBreaking: changes.filter((c) => c.class === 'potentially-breaking').length,
      nonBreaking: changes.filter((c) => c.class === 'non-breaking').length,
      // Stated beside the three counts so a non-zero VERDICT is never printed over three zeros:
      // the gap that drove the verdict is a count of its own, not an invisible one. Broken down by
      // UNIT, because the three causes are a file, a symbol and a declaration — summing them under
      // a heading whose other counts are changes said `3` and named nothing.
      notAssessed: notAssessedCount,
      notAssessedBreakdown: {
        codeFiles: unassessedCodeFiles,
        signatures: markedSignatures,
        memberDeclarations: changedMembers,
      },
      ...weightSummary(breaking),
    },
    changes,
    breaking,
    ...bump,
    // Live disclosures, so `confidenceBoundary.complete` cannot read true beside them: a withheld
    // bump and a signature stored only up to a cut each say this answer is incomplete.
    disclosures: [
      ...(bump.suggestedBumpWithheld ? [`No version bump is suggested: ${bump.suggestedBumpWithheld}.`] : []),
      ...(markedSignatures > 0
        ? [`${markedSignatures} compared symbol(s) have a signature stored only up to a cut, so anything past the cut is not assessed — "not assessed", NOT "unchanged".`]
        : []),
      ...(unreadableDeclarations > 0
        ? [`${unreadableDeclarations} compared symbol(s) have declarations this reader could not read whole (past its scan cap, braces that did not balance, or a declaration longer than the span this pass reads), so whether each is an overload set is not assessed — "not assessed", NOT "unchanged".`]
        : []),
      ...(changedMembers > 0
        ? [`${changedMembers} member method declaration(s) this reader compared but did not classify — a member added or removed, so there is no pair to compare, or one in a language whose signatures are not parsed. A member of an exported owner present on both sides IS classified; these are the rest, and for them compatibility is not assessed — "not assessed", NOT "unchanged".`]
        : []),
    ],
    findings: publicSurfaceFindings(changes),
    soundness: {
      posture: anyClassifiable
        ? 'Compatibility is classified from statically-available signatures; anything unprovable is potentially-breaking, never silently safe.'
        : 'No classifiable-language changes in the diff; signature compatibility was not assessed.',
      languages: 'Signature classification supported for TypeScript, JavaScript, Python; other languages fail-soft (surface membership only).',
      // A standing methodology caveat, not a live disclosure: it holds on EVERY answer, so it
      // must not reach the boundary's disclosures, which would pin `complete` to false forever.
      types: 'A type is compared as the TEXT of its annotation. Two identical annotations that resolve to different types — a named type imported from another module, or one re-declared in the file a definition moved to — read as unchanged: type identity is not assessed.',
      members: 'A class, interface or abstract member METHOD is not classified: a change to one is counted and disclosed, never classified. A property, field or enum member is not a declaration the graph holds at all, so a change to one is neither counted nor assessed, and neither is a change to one of a method\'s overload heads, which are not separate declarations either.',
    },
    extraCrossings,
  };
}

const BREAKING_CODE_SET: ReadonlySet<string> = new Set(BREAKING_SURFACE_RULE_CODES);

/** The suggested bump plus, when it is withheld, the reason. */
function bumpVerdict(changes: readonly SurfaceChange[], signaturesAssessed: boolean, unassessedCodeFiles: number, markedSignatures = 0, changedMembers = 0): { suggestedBump: SuggestedBump | null; suggestedBumpWithheld?: string } {
  const bump = suggestedBump(changes, signaturesAssessed);
  if (bump !== null) return { suggestedBump: bump };
  // EVERY firing cause, not the first one. An if/else chain named the language gap and left the
  // cut signature and the changed member to a caveat further down the page, so the one line a
  // reader acts on under-reported why the bump was withheld.
  const causes: string[] = [];
  const unproven = changes.filter((c) => c.class === 'potentially-breaking').length;
  if (unproven > 0) causes.push(`${unproven} change(s) could not be proven compatible (potentially-breaking)`);
  if (unassessedCodeFiles > 0) {
    causes.push(`${unassessedCodeFiles} changed code file(s) are in a language whose signatures are not classified (for example Go or Rust), so compatibility was not assessed`);
  }
  if (markedSignatures > 0) {
    causes.push(`${markedSignatures} compared symbol(s) have a signature stored only up to a cut, so anything past the cut was not assessed`);
  }
  if (changedMembers > 0) {
    causes.push(`${changedMembers} member method declaration(s) were compared but not classified (a member added or removed, so there is no pair, or a language whose signatures are not parsed), so compatibility for them was not assessed`);
  }
  return {
    suggestedBump: null,
    suggestedBumpWithheld: causes.length > 0
      ? causes.join('; ')
      : 'the changed files are in no signature-classifiable language, so compatibility was not assessed',
  };
}

/** Discriminators longer than this are replaced by a hash, so a baseline line stays reviewable. */
const MAX_DISCRIMINATOR_LENGTH = 300;

/**
 * A signature reduced to its contract: parameter names, types, optionality, rest, and return type,
 * without comments or formatting. A reformat or a comment keeps the discriminator, so an accepted
 * break does not report again for an edit that changed nothing. Names stay in: for untyped code
 * they are the only thing that tells `f(a, b) → f(a)` from `f(a, b) → f(b)`, and a renamed keyword
 * parameter is itself a break in Python. A signature the parser cannot read falls back to its
 * text with comments and spacing removed.
 */
function canonicalSignature(signature: string, language: string): string {
  const parsed = parseSignature(signature, language);
  const squash = (t: string): string => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\s+/g, '');
  // Text the parser did not read is not in the canonical form either, so two DIFFERENT changes in
  // that text produced the same discriminator — and accepting one silenced the other. The raw text
  // stands in whenever any part of the signature went unread, not only when all of it did.
  if (parsed.confidence === 'unparsed' || parsed.returnTypeUnparsed) {
    return squash(signature.replace(/\/\/[^\n]*/g, ''));
  }
  const params = parsed.params.map((p) =>
    `${p.rest ? '...' : ''}${squash(p.name)}${p.optional && !p.rest ? '?' : ''}${p.type !== undefined ? `:${squash(p.type)}` : ''}`);
  return `(${params.join(',')})${parsed.returnType !== undefined ? `=>${squash(parsed.returnType)}` : ''}`;
}

/**
 * What exactly broke, so an acceptance of one break never covers a different break of the same
 * rule on the same symbol (change: add-public-surface-acceptance-baseline): the rename target for a
 * rename; the canonical before → after contract for a signature change; the removed contract (or,
 * for a const, class, or type, its base declaration line) for a removal or a visibility reduction —
 * a symbol that comes back and is removed again with a different contract is a new break.
 *
 * A signature change this pass could not PROVE states no before and no after, so there is no
 * contract to pin: its discriminator names the rule code that withheld the verdict, which keeps the
 * finding's identity stable without claiming a contract. No acceptance is recorded for one either
 * way — `signature-unprovable` is advisory and `isAcceptableFinding` refuses it — so this can never
 * widen an acceptance. What it does change is a REMOVAL (`export-removed`, which is acceptable):
 * where the declaration was not read whole it now carries no discriminator rather than a truncated
 * first line, so an entry accepted against that prefix re-fires once for review.
 */
export function breakDiscriminator(change: SurfaceChange): string | undefined {
  let text: string | undefined;
  const language = /\.pyi?$/.test(change.file) ? 'Python' : 'TypeScript';
  if (change.changeKind === 'renamed' && change.rename) text = `renamed to ${change.rename.file}::${change.rename.to}`;
  else if (change.changeKind === 'signature' && (change.before || change.after)) {
    text = `${canonicalSignature(change.before ?? '', language)} => ${canonicalSignature(change.after ?? '', language)}`;
  } else if (change.changeKind === 'signature' && change.ruleCodes.length > 0) {
    text = `not assessed: ${[...change.ruleCodes].sort().join(',')}`;
  } else if ((change.changeKind === 'removed' || change.changeKind === 'visibility-reduced') && change.before) {
    text = `was ${change.kind === 'unknown' ? change.before.replace(/\s+/g, ' ').trim() : canonicalSignature(change.before, language)}`;
  }
  if (text === undefined) return undefined;
  return text.length <= MAX_DISCRIMINATOR_LENGTH ? text : `sha256:${hashSpan(text)}`;
}

/**
 * Governance findings for a surface diff, one per rule code per changed symbol, so an
 * `enforcement.policy` can gate an individual rule (for example block `export-removed` but not
 * `param-type-narrowed`). Breaking-classed codes are severity `error`; `signature-unprovable` is a
 * `warning` a caller can choose to gate, so removing a type annotation cannot hide a narrowing from
 * a policy. `export-added` is not a finding. Deterministic order (the changes are already sorted).
 */
export function publicSurfaceFindings(changes: readonly SurfaceChange[]): GovernanceFinding[] {
  const findings: GovernanceFinding[] = [];
  for (const change of changes) {
    for (const code of change.ruleCodes) {
      const breaking = BREAKING_CODE_SET.has(code);
      if (!breaking && code !== 'signature-unprovable') continue;
      const subject = `${change.file}::${change.name}`;
      const discriminator = breakDiscriminator(change);
      findings.push({
        code,
        severity: breaking ? 'error' : 'warning',
        source: 'public-surface',
        subject,
        ...(discriminator ? { discriminator } : {}),
        // The reasons stay on the change itself; a finding names the rule, so a large diff does not
        // repeat every reason a third time in the response.
        message: `${change.changeKind} of exported "${change.name}" ${breaking ? 'breaks' : 'triggers'} rule ${code}`,
        // A function replacement: a subject such as `app/routes/$$id.tsx` must not be read as a `$` pattern.
        remediation: FINDING_CODE_REGISTRY[code]?.remediation?.replace('{subject}', () => subject),
        // A rename's finding points at the file that exists after the change.
        location: { path: change.rename?.file ?? change.file },
      });
    }
  }
  return findings;
}

export async function computeCertifyPublicSurface(input: CertifyPublicSurfaceInput): Promise<unknown> {
  const absDir = await validateDirectory(input.directory);
  const ctx = await readCachedContext(absDir);
  if (!ctx) return await diagnoseIndexUnservable(absDir);
  if (!ctx.callGraph) {
    return { error: 'No analysis found. Run analyze_codebase first.' };
  }
  if (input.baseRef && input.baseRef.trim().length > 0) {
    return diffSurface(absDir, ctx, input.baseRef.trim(), input.allowBaseFallback ?? false, {
      federation: input.federation,
      federationRepos: input.federationRepos,
    });
  }
  return listSurface(absDir, ctx, input.maxResults ?? 200);
}

export async function handleCertifyPublicSurface(input: CertifyPublicSurfaceInput): Promise<unknown> {
  return computeCertifyPublicSurface(input);
}
