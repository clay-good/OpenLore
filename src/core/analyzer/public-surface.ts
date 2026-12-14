/**
 * Public API surface contract — the exported symbols a package offers the outside
 * world, with their signatures, plus a deterministic breaking-change classification
 * of how that surface changed across a diff. (change: add-public-api-surface-contract)
 *
 * This module is intentionally PURE: it operates on already-extracted signature
 * strings and export sets, so the classification logic is unit-tested without disk,
 * git, or the call graph. The disk/git-backed assembly (base-ref snapshots, continuity
 * rename detection, consumer resolution, confidence-boundary) lives in the handler
 * `../services/mcp-handlers/public-surface.ts`.
 *
 * Discipline (mirrors the proposal's Decision):
 *  - Classify compatibility from the statically-available signature ONLY. No type
 *    checker, no compiler, no build.
 *  - When compatibility CANNOT be proven from the available types, the verdict is
 *    `potentially-breaking` — never silently `non-breaking`. The classifier never
 *    asserts "safe" on evidence it does not have.
 *  - No similarity score, no threshold, no tuning constant, no clock, no model. The
 *    result is a pure, byte-identical function of the two signature views.
 */

import type { ContinuityReason, ContinuityBasis } from '../../types/index.js';
import { cutAtBodyBrace, isShortenedSignature } from './call-graph-extract.js';

/** A symbol kind on the public surface. */
export type SurfaceKind = 'function' | 'method' | 'class' | 'interface' | 'type' | 'const' | 'unknown';

/** A symbol that is part of a module's exported public surface. */
export interface PublicSurfaceSymbol {
  /** Exported name (the contract name a consumer binds to). */
  name: string;
  /** Repo-relative file the symbol is defined in. */
  file: string;
  kind: SurfaceKind;
  /** Normalized one-line declaration (the comparable signature). */
  signature: string;
  /** Call-graph node id (`file::name`) when the symbol resolved to one; for consumer lookup. */
  nodeId?: string;
}

/** The closed breaking-change classification (proposal §2). */
export type ChangeClass = 'breaking' | 'non-breaking' | 'potentially-breaking';

/**
 * The closed set of stable rule codes a classification carries (change:
 * refine-public-surface-certification). A code names WHICH contract rule fired; the class says
 * how severe it is. `signature-unprovable` is the `potentially-breaking` rule and is never a
 * breaking-classed code. Non-breaking reasons without a contract effect carry no code.
 */
export type SurfaceRuleCode =
  | 'export-removed'
  | 'export-renamed'
  | 'export-visibility-reduced'
  | 'export-added'
  | 'param-removed'
  | 'param-required-added'
  | 'param-became-required'
  | 'param-type-narrowed'
  | 'return-type-narrowed'
  | 'return-type-widened'
  | 'async-changed'
  | 'param-kind-narrowed'
  | 'type-param-narrowed'
  | 'signature-unprovable';

/** The breaking-classed rule codes; each is a registered governance finding code (severity `error`). */
export const BREAKING_SURFACE_RULE_CODES: readonly SurfaceRuleCode[] = [
  'export-removed',
  'export-renamed',
  'export-visibility-reduced',
  'param-removed',
  'param-required-added',
  'param-became-required',
  'param-type-narrowed',
  'return-type-narrowed',
  'return-type-widened',
  'async-changed',
  'param-kind-narrowed',
  'type-param-narrowed',
];

/** The semver bump a surface diff calls for. */
export type SuggestedBump = 'major' | 'minor' | 'patch';

/** How a public-surface symbol changed across the diff. */
export type SurfaceChangeKind = 'removed' | 'added' | 'renamed' | 'signature' | 'visibility-reduced';

/** A single classified change to the public surface. */
export interface SurfaceChange {
  changeKind: SurfaceChangeKind;
  class: ChangeClass;
  /** The symbol's contract name (the base name for removed/renamed/signature/visibility). */
  name: string;
  file: string;
  kind: SurfaceKind;
  /** The base-ref signature, when the symbol existed before. */
  before?: string;
  /** The head signature, when the symbol exists after. */
  after?: string;
  /** Transparent, human-readable reasons behind the class (the evidence, not a score). */
  reasons: string[];
  /** The stable rule codes that fired, in reason order, without duplicates. */
  ruleCodes: SurfaceRuleCode[];
  /** For a rename, the new name/location (detected via symbol-identity continuity). */
  rename?: { to: string; file: string; reason: ContinuityReason; basis: ContinuityBasis; /** Only the declared name changed: the body does not use the name. */ nameOnlyAtDeclaration?: boolean };
}

// ── Signature parsing ───────────────────────────────────────────────────────

/** One parsed parameter of a signature. */
export interface ParsedParam {
  name: string;
  /** Optional via `?`, a default value (`=`), or a rest param (`...`). */
  optional: boolean;
  rest: boolean;
  /** The declared type, when statically present; omitted for untyped params. */
  type?: string;
  /**
   * How a caller may pass this parameter, for PYTHON only. Absent means positional-or-keyword,
   * which is also every TypeScript/JavaScript parameter, so that path is untouched.
   *
   * Python writes `*` and `/` as MARKERS in the parameter list, not as parameters, and they move
   * every parameter after them into a different kind. Reading them as parameters shifted positions
   * and produced both a false `non-breaking` and reason sentences naming a parameter that did not
   * change at an index that does not exist.
   */
  kind?: 'positional-only' | 'keyword-only' | 'var-positional' | 'var-keyword';
}

/** The call forms a parameter of each kind admits. A change is breaking exactly when the new set
 *  does not contain the old one: some caller spelling that worked stops working. */
const CALL_FORMS: Record<NonNullable<ParsedParam['kind']> | 'positional-or-keyword', readonly string[]> = {
  'positional-only': ['positional'],
  'positional-or-keyword': ['positional', 'keyword'],
  'keyword-only': ['keyword'],
  // A variadic admits any number of either; it is compared by PRESENCE, not by this table.
  'var-positional': ['positional'],
  'var-keyword': ['keyword'],
};

/** A parameter's kind, with the default spelled out. */
function kindOf(p: ParsedParam): NonNullable<ParsedParam['kind']> | 'positional-or-keyword' {
  return p.kind ?? 'positional-or-keyword';
}

/** Can every caller spelling that `before` admitted still be used against `after`? */
function kindStillAdmitsAll(before: ParsedParam, after: ParsedParam): boolean {
  const was = CALL_FORMS[kindOf(before)];
  const now = CALL_FORMS[kindOf(after)];
  return was.every((form) => now.includes(form));
}

/** One declared type parameter: its name, its constraint, and its default. */
export interface ParsedTypeParam {
  name: string;
  /** The `extends` clause. Absent means the implicit `unknown`, which admits every type. */
  constraint?: string;
  /** The `= T` clause. A type parameter with a default need not be supplied explicitly. */
  default?: string;
}

/** A best-effort structured view of a normalized signature string. */
export interface ParsedSignature {
  params: ParsedParam[];
  returnType?: string;
  /**
   * The declaration's own TYPE ANNOTATION, when it carries one: `const handler: RequestHandler =
   * (req, res) => …`. Its contract lives in the named type, which this reader cannot resolve, so a
   * change to it is unprovable — but it must not be INVISIBLE. Parsing the arrow's parameters
   * while silently dropping the annotation reported replacing a symbol's whole declared type as
   * "no observable contract effect".
   */
  annotation?: string;
  /**
   * The return type is written but could not be read: several top-level arrows could be the body
   * separator, or the declaration is a type alias whose body this reader does not model. The
   * parameters are still proven, so they are still compared; reporting the WHOLE signature
   * unparsed threw away provable parameter breaks.
   */
  returnTypeUnparsed?: true;
  /**
   * Set beside `returnTypeUnparsed` when the unread text was NOT a return type — a curried
   * arrow's further parameter lists, say — so the reason can name what was actually not read.
   */
  unreadTail?: true;
  /**
   * The declaration is `async`. Modeled because it is part of the CONTRACT wherever the written
   * return type does not already carry it: `async def run() -> None` returns a coroutine, and the
   * annotation says `None` — Python's annotation names the AWAITED type, never the coroutine — so
   * dropping `async` is invisible in every modeled field while every `await run()` call site
   * breaks. Reading only the modeled fields reported that as "no observable contract effect".
   */
  isAsync?: true;
  /**
   * The declaration's TYPE-PARAMETER list, in order, when it writes one.
   *
   * Modeled because nothing else in this view can see it: `function wide<T extends string>(a: T): T`
   * and `function wide<T extends number>(a: T): T` have identical parameters and return type, so
   * every modeled field agreed and the change was certified NON-BREAKING — while a consumer's
   * `wide<string>("a")` stops compiling (TS2344).
   */
  typeParams?: ParsedTypeParam[];
  /**
   * `typed`     — params and return carry static types (compatibility is provable);
   * `untyped`   — parsed, but some types are absent (compatibility may be unprovable);
   * `unparsed`  — the param list could not be located (treat any change as unprovable).
   */
  confidence: 'typed' | 'untyped' | 'unparsed';
}

const PARAM_LANGS = new Set(['TypeScript', 'JavaScript', 'Python']);

/** True when the language's signatures are structured enough to parse for compatibility. */
export function signatureClassifiable(language: string): boolean {
  return PARAM_LANGS.has(language);
}

/**
 * Index just past the string or template literal opening at `i`, or -1 when none does.
 *
 * A string-literal TYPE is ordinary TypeScript (`sep: ',' | ';'`, `close: string = ')'`), and the
 * extractor that stores the signature already skips literals when it balances brackets — so the
 * signature arrives whole and UNMARKED. A splitter that does not skip them read the `)` inside
 * `')'` as closing the parameter list, and two different declarations then compared equal: a
 * removed parameter was reported `non-breaking`.
 */
function skipQuoted(s: string, i: number): number {
  const q = s[i];
  if (q !== '"' && q !== "'" && q !== '`') return -1;
  for (let j = i + 1; j < s.length; j++) {
    if (s[j] === '\\') { j++; continue; }
    // A template's `${…}` hole is CODE, not text: it may hold a quote of its own (`${o["a"]}`),
    // and reading that quote as the template's end desynchronized every later literal, which
    // merged two parameters into one and reported a removed parameter as non-breaking.
    if (q === '`' && s[j] === '$' && s[j + 1] === '{') {
      let depth = 0;
      for (let k = j + 1; k < s.length; k++) {
        const quoted = skipQuoted(s, k);
        if (quoted !== -1) { k = quoted - 1; continue; }
        if (s[k] === '{') depth++;
        else if (s[k] === '}' && --depth === 0) { j = k; break; }
        if (k === s.length - 1) return -1;
      }
      continue;
    }
    if (s[j] === q) return j + 1;
  }
  return -1;
}

/**
 * `text` with its block comments removed, or `undefined` when a `//` comment survives whitespace
 * collapsing. The stored signature is one line, so a `//` comment's end is UNKNOWABLE there — the
 * rest of the declaration sits behind it, and an apostrophe inside it (`// don't`) desynchronized
 * the literal scan and merged two parameters. A signature like that is not parsed at all.
 */
function withoutComments(text: string): string | undefined {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const quoted = skipQuoted(text, i);
    if (quoted !== -1) { out += text.slice(i, quoted); i = quoted - 1; continue; }
    if (text[i] === '/' && text[i + 1] === '/') return undefined;
    if (text[i] === '/' && text[i + 1] === '*') {
      const close = text.indexOf('*/', i + 2);
      if (close === -1) return undefined;
      out += ' ';
      i = close + 1;
      continue;
    }
    out += text[i];
  }
  return out;
}

/**
 * `text` with any leading decorators removed: Python stores `@app.route("/x", methods=["GET"]) def
 * handler(req)`, and the decorator's own argument list is the FIRST `(` in the text. Reading it as
 * the parameter list compared one decorator's arguments against the other's, so a real parameter
 * break was reported non-breaking.
 */
function withoutLeadingDecorators(text: string): string {
  let s = text.trimStart();
  for (;;) {
    const m = /^@[\w$.]+/.exec(s);
    if (!m) return s;
    let rest = s.slice(m[0].length).trimStart();
    if (rest.startsWith('(')) {
      let depth = 0;
      let end = -1;
      for (let i = 0; i < rest.length; i++) {
        const quoted = skipQuoted(rest, i);
        if (quoted !== -1) { i = quoted - 1; continue; }
        if (rest[i] === '(') depth++;
        else if (rest[i] === ')' && --depth === 0) { end = i; break; }
      }
      if (end === -1) return s;
      rest = rest.slice(end + 1).trimStart();
    }
    s = rest;
  }
}

/** The last non-whitespace character before `i`, or `''`. */
function prevSignificantChar(s: string, i: number): string {
  for (let j = i - 1; j >= 0; j--) if (!/\s/.test(s[j])) return s[j];
  return '';
}

/**
 * Whether a `>` at `i` can CLOSE a type-argument list, judged by what follows it. After a real
 * list comes a closer, a separator, another `>`, a type operator, `(`, `[`, or one of the type
 * keywords — never a bare identifier. Without this test an unrelated `>` cancelled a `<` that was
 * really a comparison (`a = x<y, b: string, c = p>q`), the angle count reconciled to zero, the
 * split declared itself PROVEN, and the comma between them had been swallowed: a removed required
 * parameter read `non-breaking` with a green `patch`.
 */
const TYPE_TAIL_WORDS = new Set(['extends', 'is', 'in', 'keyof', 'as', 'asserts', 'satisfies', 'infer', 'readonly']);
function closesTypeArguments(s: string, i: number): boolean {
  let j = i + 1;
  while (j < s.length && /\s/.test(s[j])) j++;
  if (j >= s.length) return true;
  if ('),]}>|&=;:?([,.'.includes(s[j])) return true;
  const word = /^[A-Za-z_$][\w$]*/.exec(s.slice(j));
  return word ? TYPE_TAIL_WORDS.has(word[0]) : false;
}

/**
 * Split on top-level separators, respecting nested `()` `[]` `{}` and type-argument `<>`.
 *
 * `anglesReconciled` is false when a `<` counted as a type-argument opener was never closed, so
 * the split past it is NOT PROVEN. A caller that compares the parts must withhold its verdict:
 * `(a = lo < hi, b: string)` once merged both parameters into one, and two sides merged the same
 * way compared EQUAL — `non-breaking`, bump `patch`, on a removed required parameter.
 */
function splitTopLevelChecked(s: string, sep: string): { parts: string[]; anglesReconciled: boolean } {
  const out: string[] = [];
  let depth = 0;
  let cur = '';
  // Which `<` is an opener and which is a comparison. An EXPRESSION lives only in a default
  // value, so a `<` opened inside one is suspect: a plain `=` appearing before its candidate `>`
  // proves it was a comparison — the one thing that distinguishes
  // `a = i<n, b: string, c = j>=0` (the `>` closes nothing) from `a: Partial<Foo> = {}` (it
  // closes a real list). A `<` opened in a TYPE position is not suspect, and must never be
  // invalidated this way: `cb: <T = string>(x: T) => void` is a type-parameter list whose default
  // is a plain `=` inside the angles, and treating that `=` as proof of a comparison threw away a
  // provable `param-removed`. An opener records the `=` count to match, or -1 for "never".
  //
  // Without the rule, `anglesReconciled` only meant "the count came back to zero", which any
  // later `>`, `>=`, `>>` or `>(` satisfies — so a swallowed comma looked accounted for and a
  // removed required parameter read `non-breaking` with a green `patch`.
  let eqSeen = 0;
  let inDefault = false;
  const openers: number[] = [];
  for (let i = 0; i < s.length; i++) {
    const quoted = skipQuoted(s, i);
    if (quoted !== -1) { cur += s.slice(i, quoted); i = quoted - 1; continue; }
    const ch = s[i];
    const next = s[i + 1];
    // A 2-char operator is one token, not a bracket and not a default assignment: `=>` `->` `<=`
    // `>=` `<<` `>>` `==` `!=`. Consumed whole, so a function-type parameter (`cb: (x) => void`)
    // and a shift in a default value neither corrupt the depth nor read as a default.
    // NOT while a type-argument list is open: `>>` there closes TWO of them
    // (`Promise<Record<string, any>>`), and skipping it as a shift left both open, so a union's
    // `|` never reached the top level and a plain narrowing read as incomparable.
    if ((ch === '=' || ch === '-' || ch === '<' || ch === '>' || ch === '!') && (next === '>' || next === '=' || next === ch)
      && !(ch === '>' && openers.length > 0)) {
      cur += ch + next;
      i++;
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') depth = Math.max(0, depth - 1);
    // A `<` opens a type-argument list only when it sits directly against what it parameterizes
    // (`Map<`, `Array<Array<`, `)<`). With a space in front it is a COMPARISON — counting
    // `lo < hi` as an opener swallowed every later comma in the list.
    // A `<` opens a type-argument list when it sits directly against what it parameterizes
    // (`Map<`, `Array<Array<`), or when it follows a `:` — after an annotation's colon a `<` can
    // only begin a type-parameter list (`cb: <T, U>(x: T) => void`), never a comparison. With a
    // space in front and no colon it IS a comparison: counting `lo < hi` as an opener swallowed
    // every later comma in the list.
    else if (ch === '<' && (/[\w$>)\]]/.test(s[i - 1] ?? '') || prevSignificantChar(s, i) === ':')) openers.push(inDefault ? eqSeen : -1);
    else if (ch === '>' && openers.length > 0 && (openers[openers.length - 1] === -1 || openers[openers.length - 1] === eqSeen) && closesTypeArguments(s, i)) openers.pop();
    else if (ch === '=' && s[i - 1] !== '>' && s[i - 1] !== '<' && s[i - 1] !== '!' && s[i - 1] !== '=') {
      eqSeen++;
      if (depth === 0 && openers.length === 0) inDefault = true;
    }
    if (ch === sep && depth === 0 && openers.length === 0) {
      out.push(cur);
      cur = '';
      inDefault = false; // the next item starts in a type position again
    } else cur += ch;
  }
  if (cur.trim().length > 0 || out.length > 0) out.push(cur);
  return { parts: out.map((p) => p.trim()).filter((p) => p.length > 0), anglesReconciled: openers.length === 0 };
}

/** {@link splitTopLevelChecked} without the proof flag, for callers that split a single type. */
function splitTopLevel(s: string, sep: string): string[] {
  return splitTopLevelChecked(s, sep).parts;
}

/** Locate the top-level (...) parameter group; returns its inner text and end offset, or null. */
function findParamGroup(sig: string): { inner: string; end: number } | null {
  let open = -1;
  // A group inside an unclosed TYPE-PARAMETER LIST is not the declaration's parameter list: a
  // generic default may hold one (`function f<T = (a: string) => number>(fn: T)`), and reading it
  // compared the default's parameters instead of the declaration's.
  let angle = 0;
  for (let i = 0; i < sig.length; i++) {
    const quoted = skipQuoted(sig, i);
    if (quoted !== -1) { i = quoted - 1; continue; }
    const ch = sig[i];
    const next = sig[i + 1];
    // `>>` closes TWO type-parameter lists while one is open (`<T extends Array<string>>`).
    // Consuming it as a shift left both open, so the `(` was never reached at angle zero and the
    // whole declaration parsed as `unparsed` — a withheld verdict on a plainly readable parameter
    // list. This repository's own `fitPayloadToBudget<T extends Record<string, unknown>>` was one.
    if ((ch === '=' || ch === '-' || ch === '<' || ch === '>' || ch === '!') && (next === '>' || next === '=' || next === ch)
      && !(ch === '>' && angle > 0)) { i++; continue; }
    if (ch === '<') { angle++; continue; }
    if (ch === '>') { angle = Math.max(0, angle - 1); continue; }
    if (ch === '(' && angle === 0) { open = i; break; }
  }
  if (open < 0) return null;
  let depth = 0;
  for (let i = open; i < sig.length; i++) {
    const quoted = skipQuoted(sig, i);
    if (quoted !== -1) { i = quoted - 1; continue; }
    const ch = sig[i];
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) return { inner: sig.slice(open + 1, i), end: i };
    }
  }
  return null;
}

/**
 * The declaration's own TYPE ANNOTATION, when a top-level `:` precedes `open`: everything between
 * that `:` and the `=` or the parameter group. For `const search: (q: string) => Promise<T> = …`
 * the group belongs to the annotation rather than to the declaration, and the contract lives in
 * the annotation — so it is read and compared, not dropped.
 */
function annotationBeforeParams(sig: string, open: number): string | undefined {
  let depth = 0;
  for (let i = 0; i < open; i++) {
    const quoted = skipQuoted(sig, i);
    if (quoted !== -1) { i = quoted - 1; continue; }
    const ch = sig[i];
    if (ch === '<' || ch === '[' || ch === '{' || ch === '(') depth++;
    else if (ch === '>' || ch === ']' || ch === '}' || ch === ')') depth = Math.max(0, depth - 1);
    else if (ch === ':' && depth === 0) {
      const rest = sig.slice(i + 1, open);
      const eq = rest.lastIndexOf('=');
      return (eq === -1 ? rest : rest.slice(0, eq)).replace(/\s+/g, ' ').trim();
    }
  }
  return undefined;
}

/** `type F = …` / `export type F = …`: the alias body IS the type, so its `=>` names the return. */
/** Languages whose declaration writes its return type AFTER the parameter list, as `: T`. */
const TAIL_LANGUAGES = new Set(['TypeScript', 'JavaScript']);

const TYPE_ALIAS = /^(?:export\s+)?(?:declare\s+)?type\s/;

/**
 * The text before the top-level `=>` that starts an ARROW-FUNCTION's expression body, or
 * `undefined` when which arrow that is cannot be told.
 *
 * `const f = (a: number): string => a` stored `string => a` as its return type, so two different
 * one-line bodies read as two different return types — body text in a type again. An arrow INSIDE
 * brackets belongs to a function type (`: ((x: number) => void) => T`) and stays.
 *
 * With ONE top-level arrow the answer is certain: it separates the annotation from the body. With
 * more than one — an unparenthesized function-type return (`: (x: number) => void => cb`) or a
 * curried body (`: Fn => (b) => b`) — the two readings are both grammatical, and this reader has
 * no way to choose. Cutting at either end stored one side's body text as the other's type, so the
 * signature is reported unparsed instead and the change stays unprovable.
 */
function cutAtTopLevelArrow(t: string): string | undefined {
  let depth = 0;
  const arrows: number[] = [];
  for (let i = 0; i < t.length; i++) {
    const quoted = skipQuoted(t, i);
    if (quoted !== -1) { i = quoted - 1; continue; }
    const ch = t[i];
    if (ch === '=' && t[i + 1] === '>') {
      if (depth === 0) arrows.push(i);
      i++;
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{' || ch === '<') depth++;
    else if (ch === ')' || ch === ']' || ch === '}' || ch === '>') depth = Math.max(0, depth - 1);
  }
  if (arrows.length === 0) return t.trim();
  if (arrows.length > 1) return undefined;
  return t.slice(0, arrows[0]).trim();
}

/** `const f = (…)` / `export const f = async (…)`: the param group is the arrow's own. */
const ARROW_DECLARATION = /=\s*(?:async\s+)?$/;

/** Parse a single parameter declaration into name / optionality / type. */
function parseParam(raw: string): ParsedParam {
  const rest = raw.startsWith('...');
  const body = rest ? raw.slice(3) : raw;
  // A default value is a TOP-LEVEL `=` (arrows `=>` are consumed whole by splitTopLevel, so a
  // function-type param like `cb: (x) => void` is NOT mistaken for a defaulted/optional param).
  const eqParts = splitTopLevel(body, '=');
  const hasDefault = eqParts.length > 1;
  // The binding is everything before the first top-level `:` (TS); the full type follows — split
  // on the top-level colon (not a native split, which would truncate a function-type at its `=>`).
  const colonParts = splitTopLevel(eqParts[0], ':');
  let binding = colonParts[0]?.trim() ?? '';
  const type = colonParts.length > 1 ? colonParts.slice(1).join(':').trim() : undefined;
  const optionalMark = binding.endsWith('?');
  if (optionalMark) binding = binding.slice(0, -1).trim();
  const name = binding.replace(/[{[].*$/, '').trim() || binding;
  return { name, optional: rest || hasDefault || optionalMark, rest, ...(type ? { type } : {}) };
}

/**
 * Is `async` written on the DECLARATION, in the text before the parameter list?
 *
 * Bounded to that text deliberately: a parameter named `async`, or `async` inside a parameter
 * type, is not a declaration modifier. The word boundary keeps `asyncRun`, `AsyncHandler` and
 * `async_fn` from matching.
 */
function declaredAsync(head: string): boolean {
  return /\basync\b/.test(head);
}

/**
 * Python parameters, with `*` and `/` read as the MARKERS they are.
 *
 * `def f(a, /, b, *args, c, **kw)` declares six things of four kinds, and two of its tokens are
 * not parameters at all. Reading them as parameters named `*` and `/` shifted every position after
 * them: `def mix(a, *, b)` → `def mix(a, c, b)` compared `*`-against-`c` and `b`-against-`b` and
 * was certified NON-BREAKING, though `mix(1, b=2)` stops working. It also produced sentences
 * naming `**kwargs` as a "required parameter 4" that was "added" while it sat on both sides.
 *
 * `*args` and `**kwargs` are parameters, never required: a caller passing neither is always legal.
 */
function pythonParams(parts: readonly string[]): ParsedParam[] {
  const out: ParsedParam[] = [];
  // Everything before a `/` is positional-only; everything after a `*` or `*args` is keyword-only.
  let keywordOnly = false;
  let positionalOnlyUpTo = -1;
  for (const raw of parts) {
    const part = raw.trim();
    if (part === '') continue;
    if (part === '/') { positionalOnlyUpTo = out.length - 1; continue; }
    if (part === '*') { keywordOnly = true; continue; }
    if (part.startsWith('**')) {
      out.push({ ...parseParam(part.slice(2)), name: part.slice(2).split(/[:=]/)[0].trim(), optional: true, rest: false, kind: 'var-keyword' });
      continue;
    }
    if (part.startsWith('*')) {
      out.push({ ...parseParam(part.slice(1)), name: part.slice(1).split(/[:=]/)[0].trim(), optional: true, rest: false, kind: 'var-positional' });
      keywordOnly = true;
      continue;
    }
    out.push({ ...parseParam(part), ...(keywordOnly ? { kind: 'keyword-only' as const } : {}) });
  }
  for (let i = 0; i <= positionalOnlyUpTo && i < out.length; i++) {
    if (out[i].kind === undefined) out[i] = { ...out[i], kind: 'positional-only' };
  }
  return out;
}

/**
 * The type-parameter list written immediately before the parameter group, if any.
 *
 * Found by scanning BACK from the `(` for the `<` that matches the `>` before it, counting nesting
 * so `<T extends Array<string>>` and `<T = (a: string) => number>` are read whole. An unbalanced
 * list yields undefined, and the comparison then withholds rather than reading half of one.
 */
function parseTypeParams(head: string): ParsedTypeParam[] | undefined {
  const trimmed = head.replace(/\s+$/, '');
  if (!trimmed.endsWith('>')) return undefined;
  let depth = 0;
  let open = -1;
  for (let i = trimmed.length - 1; i >= 0; i--) {
    const ch = trimmed[i];
    // `=>` inside a default is not a closing angle, and `<<` / `>>` are not nesting here.
    if (ch === '>' && trimmed[i - 1] === '=') { i--; continue; }
    if (ch === '>') { depth++; continue; }
    if (ch === '<') { depth--; if (depth === 0) { open = i; break; } continue; }
  }
  if (open < 0 || depth !== 0) return undefined;
  const inner = trimmed.slice(open + 1, trimmed.length - 1);
  if (inner.trim() === '') return undefined;
  return splitTopLevel(inner, ',').map((raw) => {
    const part = raw.trim();
    // The default comes last; `=>` inside it is not the separator, which is why this splits on a
    // TOP-LEVEL `=` the same way a parameter's default is found.
    const eq = splitTopLevel(part, '=');
    const beforeDefault = eq[0].trim();
    const dflt = eq.length > 1 ? eq.slice(1).join('=').trim() : undefined;
    const ext = /^([^\s]+)\s+extends\s+([\s\S]+)$/.exec(beforeDefault);
    return {
      name: (ext ? ext[1] : beforeDefault).replace(/^(?:const|in|out)\s+/, '').trim(),
      ...(ext ? { constraint: ext[2].trim() } : {}),
      ...(dflt ? { default: dflt } : {}),
    };
  }).filter((tp) => tp.name !== '');
}

/**
 * The explicit type-argument counts a declaration admits, as `[low, high]`.
 *
 * TypeScript lets a caller omit type arguments ENTIRELY and rely on inference, whichever defaults
 * exist, so zero is always legal and is not part of this range. When some are supplied, the count
 * must be at least the number of parameters with no default and at most the total. Proven against
 * `tsc`: `<T = string>` → `<U, T = string>` is compatible for `f()`, which this range says because
 * zero is excluded from both sides, while `<T>` → `<T, U>` breaks `f<string>()` (TS2558).
 */
function typeArgArity(tps: readonly ParsedTypeParam[]): { low: number; high: number } {
  const required = tps.filter((tp) => tp.default === undefined).length;
  return { low: Math.max(required, 1), high: tps.length };
}

/**
 * Parse a normalized signature string into a best-effort structured view. Tolerant by
 * design: an unlocatable param list yields `confidence: 'unparsed'` (every change is
 * then unprovable → potentially-breaking), never a guessed shape.
 */
export function parseSignature(signature: string, language: string): ParsedSignature {
  const stripped = withoutComments(signature.trim());
  if (stripped === undefined) return { params: [], confidence: 'unparsed' };
  const sig = withoutLeadingDecorators(stripped);
  const group = findParamGroup(sig);
  if (!group) {
    // An arrow may be written with ONE unparenthesized parameter (`const f = async x => x`),
    // which has no group to find. Withholding the whole parse there made even a parameter rename
    // unprovable, though the declaration states its arity plainly.
    const bare = /=\s*(?:async\s+)?([A-Za-z_$][\w$]*)\s*$/.exec(sig);
    if (bare) {
      return {
        params: [{ name: bare[1], optional: false, rest: false }],
        ...(declaredAsync(sig.slice(0, bare.index + bare[0].length - bare[1].length)) ? { isAsync: true as const } : {}),
        confidence: 'untyped',
      };
    }
    return { params: [], confidence: 'unparsed' };
  }
  const open = group.end - group.inner.length - 1;
  // An annotation's own parameter group is not the declaration's — UNLESS the declaration is an
  // arrow function, where the group after the `=` IS the arrow's and its parameters are written
  // plainly (`const search: SearchFn = (q: string, limit: number): Promise<number> => …`).
  // Treating that as unparsed discarded a provable parameter break.
  const annotation = annotationBeforeParams(sig, open);
  if (annotation !== undefined && !ARROW_DECLARATION.test(sig.slice(0, open))) {
    return { params: [], confidence: 'unparsed' };
  }
  const split = splitTopLevelChecked(group.inner, ',');
  // An unclosed type-argument `<` means the parameter boundaries past it are not proven. Reading
  // them anyway merged parameters, and two sides merged alike compared equal.
  if (!split.anglesReconciled) return { params: [], confidence: 'unparsed' };
  const params = language === 'Python' ? pythonParams(split.parts) : split.parts.map(parseParam);
  // TypeScript's `this` parameter is an annotation of the call's receiver, not an argument
  // position: `f(this: Ctx, a: string)` is called `f(a)`. Comparing it positionally shifted every
  // parameter by one, so dropping it was certified `breaking` with two false reasons.
  if ((language === 'TypeScript' || language === 'JavaScript') && params[0]?.name === 'this') params.shift();
  // Return type: TS uses `): T`, Python uses `) -> T`. Capture up to the body/overload terminator.
  const after = sig.slice(group.end + 1).trim();
  let returnType: string | undefined;
  let returnTypeUnparsed: true | undefined;
  let unreadTail: true | undefined;
  // `->` introduces a return type in PYTHON, and only at the very start of the tail (`) -> T:`).
  // Searching the whole tail for it, in every language, handed TypeScript return types to the
  // Python rule whenever they merely CONTAINED `->` — a string-literal type (`: 'a->b'`) or a
  // template-literal type (`: \`x->${string}\``) — and the Python rule then cut at the first `{`
  // or `;`. Two different return types collapsed to the same fragment and compared equal.
  const arrow = language === 'Python' && after.startsWith('->') ? 0 : -1;
  const hasColon = language !== 'Python' && after.startsWith(':');
  if (after.startsWith('=>') && TYPE_ALIAS.test(sig)) {
    // `type Search = (q: string) => Promise<T>` — the alias body is a function type, so the text
    // after the arrow IS the return type. Without this a change to it was invisible.
    returnType = after.slice(2).replace(/;\s*$/, '').trim() || undefined;
  } else if (TYPE_ALIAS.test(sig)) {
    // `type Pred = { (q: string): boolean }`, a union, a conditional: the alias body is a type
    // this reader does not model. Its call signature's PARAMETERS were still located, so they are
    // still compared. (The surface handler does not compare type aliases at all today — see the
    // analyzer spec's stated limit.)
    returnTypeUnparsed = true;
  } else if (arrow >= 0) {
    // Python `) -> T:` — stop at the body colon or an overload `;`.
    returnType = after.slice(arrow + 2).replace(/[{;].*$/, '').replace(/:\s*$/, '').trim() || undefined;
  } else if (hasColon) {
    // TS `): T`. Strip the body and a TRAILING arrow (an arrow-function declaration ends in
    // `=>`), but keep an interior `=>` so a function-typed return (`: (x) => void`) is preserved.
    // The body is cut with balanced brackets: a `{` that opens a TYPE — `Promise<{ total: number }>`
    // — is part of the return type, and cutting at it read a complete type as `Promise<`
    // (change: parse-clients-and-types-from-syntax).
    // The colon is kept while the body is cut: a `{` right after it opens a TYPE (`: { total:
    // number }`), and without the colon in front there is nothing to tell it from a body.
    const written = cutAtBodyBrace(after).replace(/^:\s*/, '').replace(/;\s*$/, '').replace(/\s*=>\s*$/, '').trim();
    if (ARROW_DECLARATION.test(sig.slice(0, open))) {
      const cut = cutAtTopLevelArrow(written);
      // Which arrow ends the return type is not proven; which parameters the declaration takes
      // is. Throwing the whole parse away downgraded a provable `param-removed` to "could not be
      // parsed", so only the return half is withheld.
      if (cut === undefined) returnTypeUnparsed = true;
      else returnType = cut || undefined;
    } else returnType = written || undefined;
  } else if (TAIL_LANGUAGES.has(language) && after.replace(/;\s*$/, '').trim().length > 0) {
    unreadTail = true;
    // Text after the parameter list that none of the branches above read — a curried arrow's
    // further parameter lists (`const f = (a) => (b) => a + b`) above all. Dropping it silently
    // left two declarations differing only in that text with IDENTICAL parsed shapes, and the
    // classifier then asserted `non-breaking` on a removed parameter.
    returnTypeUnparsed = true;
  }
  const allTyped = params.every((p) => p.rest || p.type !== undefined)
    && (params.length === 0 || returnType !== undefined) && !returnTypeUnparsed;
  return {
    params,
    ...(returnType ? { returnType } : {}),
    ...(returnTypeUnparsed ? { returnTypeUnparsed } : {}),
    ...(unreadTail ? { unreadTail } : {}),
    ...(annotation ? { annotation } : {}),
    ...(declaredAsync(sig.slice(0, open)) ? { isAsync: true as const } : {}),
    ...((() => { const tps = parseTypeParams(sig.slice(0, open)); return tps ? { typeParams: tps } : {}; })()),
    confidence: allTyped ? 'typed' : 'untyped',
  };
}

// ── Type narrow/widen (union-membership subset test) ─────────────────────────

/** Relationship between two declared types under the union-subset model. */
export type TypeRelation = 'same' | 'narrowed' | 'widened' | 'incomparable';

/**
 * The types every value inhabits. A change TO one of them widens; a change FROM one narrows.
 * `any` is not sound in a type checker, but for a consumer it is the same position: it accepts
 * whatever the signature used to accept, and more.
 */
const TOP_TYPES: ReadonlySet<string> = new Set(['unknown', 'any']);

/**
 * Generic heads whose single type argument moves WITH the type for a consumer: a
 * `Promise<Dog>` is usable wherever a `Promise<Animal>` is. Deliberately short — `Map` and
 * `Set` take their argument in a method parameter too, so a direction cannot be proven from
 * the name alone, and an unproven direction is `incomparable` (potentially-breaking), never a
 * guessed "safe".
 */
const COVARIANT_GENERIC_HEADS: ReadonlySet<string> = new Set([
  'Promise', 'Awaited', 'Array', 'ReadonlyArray', 'Readonly', 'Iterable', 'AsyncIterable',
  'IterableIterator', 'AsyncIterableIterator', 'Generator', 'AsyncGenerator', 'NonNullable',
]);

/**
 * Heads above whose SECOND and THIRD arguments are not covariant: `Generator<T, TReturn,
 * TNext>` takes `TNext` in `next(value: TNext)`, a parameter position, so narrowing it breaks
 * every caller of `next`. Covariance is therefore claimed only for the one-argument form, and
 * `Generator<number, void, unknown> → Generator<number, void, string>` stays incomparable.
 */
const COVARIANT_IN_FIRST_ARGUMENT_ONLY: ReadonlySet<string> = new Set([
  'Iterable', 'AsyncIterable', 'IterableIterator', 'AsyncIterableIterator', 'Generator', 'AsyncGenerator',
]);

/**
 * Generic heads whose contents a holder may WRITE. Narrowing the element type of one is a
 * compile break for any caller that writes to it (`f().push(1)`), even though a type checker's
 * own assignability allows it — so a narrowing through one of these is never called safe.
 */
const MUTABLE_CONTAINER_HEADS: ReadonlySet<string> = new Set(['Array']);

/** Nesting followed before a comparison gives up (an adversarial type stays bounded). */
const MAX_TYPE_DEPTH = 8;

function unionMembers(type: string): string[] {
  // Normalized FIRST: a parenthesized union — the element type of `(string | number)[]` — is one
  // string until its wrapping parentheses come off, and would compare against nothing.
  return [...new Set(splitTopLevel(normalizeType(type), '|').map((m) => normalizeType(m)).filter(Boolean))];
}

/** Collapse whitespace and strip one layer of wrapping parentheses (`(a | b)` is `a | b`). */
function normalizeType(type: string): string {
  let t = type.replace(/\s+/g, ' ').trim();
  while (t.startsWith('(') && findParamGroup(t)?.end === t.length - 1) t = t.slice(1, -1).trim();
  return t;
}

/** A `Head<a, b>` or `T[]` view of a type, or null when it is neither. */
function genericView(type: string): { head: string; args: string[] } | null {
  const t = normalizeType(type);
  if (t.endsWith('[]')) {
    const inner = t.slice(0, -2);
    return inner ? { head: 'Array', args: [inner] } : null;
  }
  if (!t.endsWith('>')) return null;
  const open = t.indexOf('<');
  if (open <= 0) return null;
  const head = t.slice(0, open).trim();
  if (!/^[A-Za-z_$][\w$.]*$/.test(head)) return null;
  return { head, args: splitTopLevel(t.slice(open + 1, -1), ',') };
}

/**
 * A containment proof. `fits` is whether every value of the narrower type is a value of the
 * wider one. `unsound` says the proof LEANED on something a consumer can break through: `any`,
 * which admits everything a type checker will let the consumer do with it, or covariance
 * through a container the consumer may write into. Carrying soundness WITH the proof is what
 * keeps it positional — an `any` that did not change cannot make an unrelated narrowing
 * unprovable, and a nested one cannot slip past.
 */
interface Containment {
  fits: boolean;
  unsound: boolean;
  /**
   * Whether the proof leaned specifically on `any`'s permissiveness, as opposed to covariance
   * through a writable container. The two causes must be told apart: container unsoundness is
   * SYMMETRIC (`any[]` fits `unknown[]` and back, both through `Array`), and folding it in with
   * the `any` lean masked the asymmetry that names the real direction — `any[]` → `unknown[]`,
   * which breaks every `f()[0].foo` a consumer wrote, read as the same type.
   */
  viaTop: boolean;
}
const NO_FIT: Containment = { fits: false, unsound: false, viaTop: false };

/** Whether every value of `narrower` is a value of `wider`, under the proven fragment below. */
function memberFits(narrower: string, wider: string, depth: number): Containment {
  const n = normalizeType(narrower);
  const w = normalizeType(wider);
  if (n === w) return { fits: true, unsound: false, viaTop: false };
  // `unknown` admits every value and permits nothing without a narrowing, so a consumer cannot
  // have relied on more. `any` admits every value AND permits everything, so it can.
  if (w === 'unknown') return { fits: true, unsound: false, viaTop: false };
  if (w === 'any') return { fits: true, unsound: true, viaTop: true };
  if (TOP_TYPES.has(n)) return NO_FIT;
  if (depth >= MAX_TYPE_DEPTH) return NO_FIT;
  const gn = genericView(n);
  const gw = genericView(w);
  if (gn && gw && gn.head === gw.head && gn.args.length === gw.args.length && COVARIANT_GENERIC_HEADS.has(gn.head)
    && !(gn.args.length > 1 && COVARIANT_IN_FIRST_ARGUMENT_ONLY.has(gn.head))) {
    let unsound = MUTABLE_CONTAINER_HEADS.has(gn.head);
    let viaTop = false;
    for (let i = 0; i < gn.args.length; i++) {
      const inner = subsumes(gw.args[i], gn.args[i], depth + 1);
      if (!inner.fits) return NO_FIT;
      unsound = unsound || inner.unsound;
      viaTop = viaTop || inner.viaTop;
    }
    return { fits: true, unsound, viaTop };
  }
  return NO_FIT;
}

/** Whether `wider` admits every value `narrower` does (union by union). */
function subsumes(wider: string, narrower: string, depth = 0): Containment {
  const ws = unionMembers(wider);
  const ns = unionMembers(narrower);
  // An `any` member DROPPED from the union is the same unsoundness one level up: the wider type
  // let a consumer do anything, and the narrower one no longer does.
  const droppedAny = ws.includes('any') && !ns.includes('any');
  let unsound = droppedAny;
  let viaTop = droppedAny;
  for (const n of ns) {
    const best = ws.map((w) => memberFits(n, w, depth)).filter((c) => c.fits);
    if (best.length === 0) return NO_FIT;
    unsound = unsound || best.every((c) => c.unsound);
    viaTop = viaTop || best.every((c) => c.viaTop);
  }
  return { fits: true, unsound, viaTop };
}

/**
 * Compare two declared types by union membership and proven covariant generics — the sound
 * fragment we can decide without a type lattice. `narrowed` = the set of admissible types
 * shrank (after ⊊ before); `widened` = it grew; `incomparable` = neither contains the other
 * (the honest "cannot prove a direction" case → potentially-breaking upstream).
 */
export function compareTypes(before: string, after: string): TypeRelation {
  return relateTypes(before, after).relation;
}

/**
 * `compareTypes` plus the one thing it deliberately hides: `narrowedUnsoundly` says the after
 * type IS contained in the before type, but only through a proof a consumer can break through.
 *
 * The distinction is positional. For a RETURN type read by a caller, such a narrowing cannot be
 * called safe, so the relation is `incomparable`. For a PARAMETER, narrowing is breaking however
 * the containment was proven — `(string | number)[]` to `string[]` stops `f([1])` compiling — so
 * the parameter rule must still see it as a narrowing, or a provable break is downgraded to
 * "could not be proven" and its enforceable finding is lost.
 */
export function relateTypes(
  before: string,
  after: string,
): { relation: TypeRelation; narrowedUnsoundly: boolean; viaTopType?: true } {
  const b = normalizeType(before);
  const a = normalizeType(after);
  if (b === a) return { relation: 'same', narrowedUnsoundly: false };
  const aFitsB = subsumes(b, a);
  const bFitsA = subsumes(a, b);
  // Mutual containment is only the SAME type when both proofs are sound. `any` to `unknown`
  // fits both ways, and calling it `same` reported the most common hardening edit in TypeScript
  // as non-breaking, though every `parse(s).foo` a consumer wrote stops compiling.
  if (aFitsB.fits && bFitsA.fits) {
    // Only an asymmetry in the `any` LEAN tells the two apart: `any` → `unknown` leans on `any`
    // one way and is sound the other, which names the real direction (a widening, breaking for a
    // caller). Container unsoundness is symmetric and says nothing — reading it as an asymmetry
    // reported `any[]` → `unknown[]` as the same type, and reading both as "unsound" called
    // `Array<string>` against `string[]` incomparable and withheld the bump on a pure rewrite.
    return aFitsB.viaTop && !bFitsA.viaTop
      ? { relation: 'widened', narrowedUnsoundly: false, viaTopType: true }
      : { relation: 'same', narrowedUnsoundly: false };
  }
  // A narrowing is safe for a consumer only when its proof is sound. A WIDENING is breaking
  // whichever way it was proven, so its soundness does not change the verdict.
  if (aFitsB.fits) {
    return aFitsB.unsound
      ? { relation: 'incomparable', narrowedUnsoundly: true }
      : { relation: 'narrowed', narrowedUnsoundly: false };
  }
  if (bFitsA.fits) return { relation: 'widened', narrowedUnsoundly: false };
  return { relation: 'incomparable', narrowedUnsoundly: false };
}

/** What declares a member, when the caller knows it. See {@link isImplementableDeclaration}. */
export type DeclarationOwnerKind = 'interface' | 'abstract-class' | 'class';

/**
 * Whether a declaration is one an IMPLEMENTER must match: a member of an interface or of an
 * abstract class, an overload, or any other declaration written without a body.
 *
 * For such a member a return type is a REQUIREMENT on the code below it, not only a promise to
 * the code above it, so narrowing it breaks every implementer that still returns the wider type
 * — the opposite direction from a function, whose callers only ever read the result. The two
 * directions are therefore both breaking on an implementable member.
 *
 * Read from the declaration as written, which is the only record of it: the `abstract` modifier,
 * or no body at all (`extractDeclaration` keeps the `;` of a body-less declaration). An arrow or
 * an assignment is NOT body-less — its body is the expression after `=>`.
 */
export function isImplementableDeclaration(signature: string, ownerKind?: DeclarationOwnerKind): boolean {
  const s = signature.trim();
  // Only the MODIFIER prefix is read, so a parameter named `abstract` is not a modifier.
  const prefix = s.slice(0, s.indexOf('(') === -1 ? s.length : s.indexOf('('));
  if (/(?:^|\s)abstract\s/.test(prefix)) return true;
  // A CONCRETE class owns the implementation (issue #882). Its overload head is body-less and
  // keyword-less, exactly the shape read as implementable below, so narrowing its return type was
  // reported `breaking` / `return-type-narrowed` — an `error`-severity enforceable code — for an
  // edit no implementer can break on, blocking a release over a safe change. There is nothing the
  // compiler forces to match it; a subclass that OVERRIDES the method may be, which is a weaker
  // claim and is reported as one by the caller that knows the owner's kind, not here.
  //
  // Read only when the caller SAYS the owner is a concrete class. Without that the old reading
  // stands, so no answer changes for a declaration whose owner is unknown.
  if (ownerKind === 'class') return false;
  if (!s.endsWith(';')) return false;
  // `declare function f(): T;` is AMBIENT — it describes code that already exists, so there is
  // no implementer to break. A keyword-led declaration (`function`, `const`, `class`, …) is a
  // function or an overload head of one, whose consumers only ever read the result.
  // A NAME must follow the keyword: `function(): T;` is a member literally named `function`,
  // not a function declaration, and reading it as one dropped its implementer protection. The
  // only nameless form is an `export default`, which says so.
  if (/^(?:export\s+)?default\s+(?:async\s+)?function\s*\*?\s*[(<]/.test(s)) return false;
  if (/^(?:export\s+)?(?:default\s+)?(?:declare\s|(?:async\s+)?function\s*\*?\s*[\w$]|const\s+[\w$]|let\s+[\w$]|var\s+[\w$]|class\s+[\w$])/.test(s)) return false;
  return !s.includes('=>') && splitTopLevel(s, '=').length === 1;
}

/** A parameter's effective type: an optional parameter also admits `undefined`. */
function withOptionality(type: string, optional: boolean | undefined): string {
  if (!optional) return type;
  return unionMembers(type).includes('undefined') ? type : `${type} | undefined`;
}

// ── Breaking-change classification of a paired signature change ──────────────

function worst(a: ChangeClass, b: ChangeClass): ChangeClass {
  if (a === 'breaking' || b === 'breaking') return 'breaking';
  if (a === 'potentially-breaking' || b === 'potentially-breaking') return 'potentially-breaking';
  return 'non-breaking';
}

/**
 * Classify a change to a symbol that exists on both sides (same name + file) from its
 * before/after signature. Conservative by construction: any change that cannot be
 * proven compatible from the available types is `potentially-breaking`, never folded
 * into `non-breaking`.
 */
/** A truthful label for parameter `i`. The comparison is POSITIONAL: when the two sides write a
 *  different name at the same position, naming only one side states something false about the
 *  other — `cmp(lo, hi, pick)` → `cmp(lo, pick)` read as `parameter "pick" was removed` while
 *  `pick` was still there. */
function paramLabel(i: number, b?: ParsedParam, a?: ParsedParam): string {
  const bn = b?.name;
  const an = a?.name;
  if (bn !== undefined && an !== undefined) {
    return bn === an ? `parameter "${bn}"` : `parameter ${i + 1} ("${bn}" → "${an}")`;
  }
  // One side has no parameter at this position: the LIST lost or gained a position, which is the
  // fact, and the name is the one the side that has it wrote. `cmp(lo, hi, pick)` → `cmp(lo, pick)`
  // loses position 3; saying `parameter "pick" was removed` alone says something false, because
  // `pick` is still in the list at position 2.
  return `parameter ${i + 1} ("${an ?? bn}")`;
}

export function classifySignatureChange(
  beforeSig: string,
  afterSig: string,
  language: string,
  /** What declares these signatures, when the caller knows it (issue #882). */
  ownerKind?: DeclarationOwnerKind,
): { class: ChangeClass; reasons: string[]; ruleCodes: SurfaceRuleCode[] } {
  // Two signatures that are equal AND whole are the same declaration. Two that are equal and
  // MARKED were both cut at the same point, which proves nothing: the mark means "never
  // compare", and returning `non-breaking` here would have bypassed the guard below.
  const beforeFlat = beforeSig.replace(/\s+/g, ' ').trim();
  const afterFlat = afterSig.replace(/\s+/g, ' ').trim();
  // Equal and WHOLE is the same declaration. Equal and MARKED proves nothing about the text past
  // the cut — but it is not evidence of a CHANGE either, so this returns no change at all: saying
  // "signature changed" would be false, and a reason here would make every marked symbol in every
  // touched file a surface-change record with a byte-identical signature. The cut is a
  // completeness gap, and `certifyPublicSurface` discloses it on the confidence boundary.
  if (beforeFlat === afterFlat) return { class: 'non-breaking', reasons: [], ruleCodes: [] };
  if (!signatureClassifiable(language)) {
    return { class: 'potentially-breaking', reasons: [`signature changed in ${language}; compatibility not statically classifiable`], ruleCodes: ['signature-unprovable'] };
  }
  // A shortened signature is not the declared one: comparing a cut type could read a cut union
  // as a narrowed one (change: parse-clients-and-types-from-syntax).
  if (isShortenedSignature(beforeSig) || isShortenedSignature(afterSig)) {
    return { class: 'potentially-breaking', reasons: ['signature changed but one side was too long to store whole, so the types cannot be compared'], ruleCodes: ['signature-unprovable'] };
  }
  const before = parseSignature(beforeSig, language);
  const after = parseSignature(afterSig, language);
  if (before.confidence === 'unparsed' || after.confidence === 'unparsed') {
    return { class: 'potentially-breaking', reasons: ['signature changed but could not be parsed into a comparable shape'], ruleCodes: ['signature-unprovable'] };
  }

  const reasons: string[] = [];
  const codes = new Set<SurfaceRuleCode>();
  let cls: ChangeClass = 'non-breaking';
  // The declaration's own TYPE ANNOTATION is the contract for `const handler: RequestHandler =
  // (req, res) => …`: its parameters are the arrow's, but what callers may rely on is the named
  // type, which this reader cannot resolve. Replacing it changed the exported symbol's whole
  // declared type, and reading only the arrow called that "no observable contract effect".
  if ((before.annotation ?? '') !== (after.annotation ?? '')) {
    cls = worst(cls, 'potentially-breaking');
    reasons.push(`declared type changed (${before.annotation ?? 'none'} → ${after.annotation ?? 'none'}); the named type is not resolved here, so compatibility is unprovable`);
    codes.add('signature-unprovable');
  }
  // The return type is written on both sides but could not be read on at least one: the
  // parameters above are still proven, and the return half is withheld rather than passed over —
  // comparing two absent return types silently reported a changed one as no change.
  if (before.returnTypeUnparsed || after.returnTypeUnparsed) {
    cls = worst(cls, 'potentially-breaking');
    // Name what was not read. A curried arrow's further parameter lists are not a return type,
    // and `const y = (a: number) => (b: number): number` has a return annotation that visibly WAS
    // read — saying it could not be is a false statement about the proof itself.
    reasons.push(before.unreadTail || after.unreadTail
      ? 'text past the parameter list — a further parameter list, for instance — could not be read, so a change to it is not assessed'
      : 'the return type could not be read as written, so a change to it is not assessed');
    codes.add('signature-unprovable');
  }
  // PARTITION, for Python. A positional caller depends on a parameter's POSITION; a keyword-only
  // caller depends on its NAME; a variadic is never required and is compared by presence. Aligning
  // all three by position read `*` and `/` as parameters and shifted every position after them.
  //
  // A name on BOTH sides whose KIND changed is taken out of both alignments first and reported on
  // its own. It is the only change there, and leaving it in would make one edit look like a
  // removal plus an unrelated addition: `def f(a, b)` → `def f(a, *, b)` reported "required
  // parameter 3 (\"b\") was added" — a parameter that existed, at an index that does not exist.
  //
  // For TypeScript and JavaScript every parameter is positional-or-keyword and no kind is ever
  // set, so all three groups below collapse to the existing positional comparison unchanged.
  const kindChanged = new Set<string>();
  {
    const afterByName = new Map(after.params.map((p) => [p.name, p]));
    for (const b of before.params) {
      const a = afterByName.get(b.name);
      if (!a || kindOf(b) === kindOf(a)) continue;
      // A variadic's kind is its identity, not a modifier: `*args` becoming `**kwargs` is a
      // removal and an addition, which the presence comparison below reports.
      if (kindOf(b).startsWith('var-') || kindOf(a).startsWith('var-')) continue;
      kindChanged.add(b.name);
      if (kindStillAdmitsAll(b, a)) {
        // Widening: every spelling that worked still works. `def f(a, *, b)` → `def f(a, b)` adds
        // the positional form, and no caller of the keyword form breaks.
        reasons.push(`parameter "${b.name}" became ${kindOf(a)} (from ${kindOf(b)}); every existing call spelling still works`);
      } else {
        cls = worst(cls, 'breaking');
        reasons.push(`parameter "${b.name}" became ${kindOf(a)} (from ${kindOf(b)}), so a caller passing it by ${CALL_FORMS[kindOf(b)].filter((f) => !CALL_FORMS[kindOf(a)].includes(f)).join(' or ')} breaks`);
        codes.add('param-kind-narrowed');
      }
    }
  }
  const positionalOf = (sig: ParsedSignature): ParsedParam[] =>
    sig.params.filter((p) => !kindOf(p).startsWith('var-') && kindOf(p) !== 'keyword-only' && !kindChanged.has(p.name));
  const keywordOnlyOf = (sig: ParsedSignature): ParsedParam[] =>
    sig.params.filter((p) => kindOf(p) === 'keyword-only' && !kindChanged.has(p.name));
  const variadicsOf = (sig: ParsedSignature): ParsedParam[] => sig.params.filter((p) => kindOf(p).startsWith('var-'));

  // Keyword-only parameters are addressed BY NAME, so order among them is not a contract: a
  // reorder is safe, a removal breaks every caller that named it, and a rename IS a removal plus
  // an addition. Compared positionally, a reorder read as two renames and reported nothing.
  for (const b of keywordOnlyOf(before)) {
    if (keywordOnlyOf(after).some((a) => a.name === b.name)) continue;
    cls = worst(cls, 'breaking');
    reasons.push(`keyword-only parameter "${b.name}" was removed`);
    codes.add('param-removed');
  }
  for (const a of keywordOnlyOf(after)) {
    const b = keywordOnlyOf(before).find((p) => p.name === a.name);
    if (b === undefined) {
      if (a.optional) reasons.push(`optional keyword-only parameter "${a.name}" was added`); // non-breaking
      else {
        cls = worst(cls, 'breaking');
        reasons.push(`required keyword-only parameter "${a.name}" was added`);
        codes.add('param-required-added');
      }
      continue;
    }
    if (b.optional && !a.optional) {
      cls = worst(cls, 'breaking');
      reasons.push(`keyword-only parameter "${a.name}" became required`);
      codes.add('param-became-required');
    }
    if (b.type !== undefined && a.type !== undefined) {
      const related = relateTypes(withOptionality(b.type, b.optional), withOptionality(a.type, a.optional));
      const rel: TypeRelation = related.narrowedUnsoundly ? 'narrowed' : related.relation;
      const narrowingIsTheOptionalityChange = b.optional === true && a.optional !== true
        && compareTypes(b.type, a.type) === 'same';
      if (rel === 'narrowed' && !narrowingIsTheOptionalityChange) {
        cls = worst(cls, 'breaking');
        reasons.push(`keyword-only parameter "${a.name}" type narrowed (${b.type} → ${a.type})`);
        codes.add('param-type-narrowed');
      } else if (rel === 'incomparable') {
        cls = worst(cls, 'potentially-breaking');
        reasons.push(`keyword-only parameter "${a.name}" type changed (${b.type} → ${a.type}); compatibility unprovable`);
        codes.add('signature-unprovable');
      }
    } else if ((b.type ?? '') !== (a.type ?? '')) {
      cls = worst(cls, 'potentially-breaking');
      reasons.push(`keyword-only parameter "${a.name}" changed but is untyped; compatibility unprovable`);
      codes.add('signature-unprovable');
    }
  }

  // `*args` / `**kwargs` are never required — a caller passing neither is always legal — so only
  // their PRESENCE is a contract. Losing one breaks every caller that passed extras; gaining one
  // breaks nobody. Read positionally they were reported as required parameters that were "added"
  // while sitting unchanged on both sides.
  for (const b of variadicsOf(before)) {
    if (variadicsOf(after).some((a) => kindOf(a) === kindOf(b))) continue;
    cls = worst(cls, 'breaking');
    reasons.push(kindOf(b) === 'var-positional'
      ? `\`*${b.name}\` was removed, so a caller passing extra positional arguments breaks`
      : `\`**${b.name}\` was removed, so a caller passing extra keyword arguments breaks`);
    codes.add('param-removed');
  }
  for (const a of variadicsOf(after)) {
    if (variadicsOf(before).some((b) => kindOf(b) === kindOf(a))) continue;
    reasons.push(kindOf(a) === 'var-positional'
      ? `\`*${a.name}\` was added, which accepts more than before`
      : `\`**${a.name}\` was added, which accepts more than before`); // non-breaking
  }

  const beforePositional = positionalOf(before);
  const afterPositional = positionalOf(after);
  const max = Math.max(beforePositional.length, afterPositional.length);
  // A rest parameter absorbs every positional parameter from its own index on, so `f(a, b)` →
  // `f(...args)` removes nothing: `f(1, 2)` still compiles. Reading the shortened list
  // positionally reported `param-removed` — a breaking, enforceable rule code — on a plain
  // refactor, overriding the rest-parameter disclosure below.
  // A Python `*args` absorbs every positional parameter from its own index on, exactly as a
  // TypeScript rest parameter does: `def f(a, b)` → `def f(a, *args)` removes nothing.
  const afterRestAt = (() => {
    const rest = afterPositional.findIndex((p) => p.rest);
    if (rest >= 0) return rest;
    const varPos = after.params.findIndex((p) => kindOf(p) === 'var-positional');
    if (varPos < 0) return -1;
    return after.params.slice(0, varPos).filter((p) => !kindOf(p).startsWith('var-') && kindOf(p) !== 'keyword-only' && !kindChanged.has(p.name)).length;
  })();
  for (let i = 0; i < max; i++) {
    const b = beforePositional[i];
    const a = afterPositional[i];
    if (b && !a && afterRestAt >= 0 && i >= afterRestAt) continue;
    if (b && !a) {
      cls = worst(cls, 'breaking');
      reasons.push(`${paramLabel(i, b, a)} was removed`);
      codes.add('param-removed');
      continue;
    }
    if (!b && a) {
      if (a.optional) reasons.push(`optional trailing ${paramLabel(i, b, a)} was added`); // non-breaking
      else {
        cls = worst(cls, 'breaking');
        reasons.push(`required ${paramLabel(i, b, a)} was added`);
        codes.add('param-required-added');
      }
      continue;
    }
    if (!b || !a) continue;
    const restMismatch = (b.rest ?? false) !== (a.rest ?? false);
    if (restMismatch) {
      // Every existing call site changes shape — `f(1, 2)` against `f([1, 2])` — so this is not
      // a declaration change without an observable effect, which is what reporting nothing
      // asserted. There is no breaking-classed rule code for it, so it is disclosed as
      // unprovable rather than silently called safe.
      cls = worst(cls, 'potentially-breaking');
      reasons.push(`${paramLabel(i, b, a)} ${a.rest ? 'became' : 'is no longer'} a rest parameter; every call site changes shape`);
      codes.add('signature-unprovable');
    }
    if (b.optional && !a.optional && !restMismatch) {
      cls = worst(cls, 'breaking');
      reasons.push(`${paramLabel(i, b, a)} became required`);
      codes.add('param-became-required');
    }
    // `a: string` against `...args: string[]` is an ELEMENT type against its array: comparing
    // them positionally produced a junk reason (`string → string[]`) beside the disclosure above.
    if (b.type !== undefined && a.type !== undefined && !restMismatch) {
      // Optionality folded in: in TypeScript an optional parameter's type IS `T | undefined`,
      // so `x: number | undefined` → `x?: number` changes nothing for any existing call site.
      // Comparing the WRITTEN types called that provably safe change a break.
      const related = relateTypes(withOptionality(b.type, b.optional), withOptionality(a.type, a.optional));
      // For a parameter, narrowing is breaking however the containment was proven.
      const rel: TypeRelation = related.narrowedUnsoundly ? 'narrowed' : related.relation;
      // Becoming required IS the narrowing (the type stops admitting `undefined`), and it is
      // already reported above. Reporting it twice would make one edit two gated rules — but
      // only when the written types are otherwise the same: `x?: string | number` → `x: string`
      // is TWO breaks, and the second one has its own policy rule.
      const narrowingIsTheOptionalityChange = b.optional === true && a.optional !== true
        && compareTypes(b.type, a.type) === 'same';
      if (rel === 'narrowed' && narrowingIsTheOptionalityChange) {
        // nothing further: `param-became-required` already names this change
      } else if (rel === 'narrowed') {
        cls = worst(cls, 'breaking');
        reasons.push(`${paramLabel(i, b, a)} type narrowed (${b.type} → ${a.type})`);
        codes.add('param-type-narrowed');
      } else if (rel === 'incomparable') {
        cls = worst(cls, 'potentially-breaking');
        reasons.push(`${paramLabel(i, b, a)} type changed (${b.type} → ${a.type}); compatibility unprovable`);
        codes.add('signature-unprovable');
      }
    } else if ((b.type ?? '') !== (a.type ?? '') && !restMismatch) {
      cls = worst(cls, 'potentially-breaking');
      reasons.push(`${paramLabel(i, b, a)} changed but is untyped; compatibility unprovable`);
      codes.add('signature-unprovable');
    }
  }

  // Return type. A return type is read BY POSITION: a caller only reads the result, so a WIDER
  // return type is the breaking one — the caller's `string` variable no longer holds every value
  // the function may now return. Narrowing is safe for a caller, and breaking for an implementer,
  // so it is breaking on an implementable member only (`isImplementableDeclaration`). The old
  // rule had both backwards, which called a real break "safe".
  if ((before.returnType ?? '') !== (after.returnType ?? '')) {
    if (before.returnType !== undefined && after.returnType !== undefined) {
      const related = relateTypes(before.returnType, after.returnType);
      const rel = related.narrowedUnsoundly ? 'incomparable' : related.relation;
      const implementable = isImplementableDeclaration(beforeSig, ownerKind)
        || isImplementableDeclaration(afterSig, ownerKind);
      if (rel === 'widened') {
        cls = worst(cls, 'breaking');
        // A change away from `any` admits no more values; what shrinks is the consumer's
        // PERMISSION. Calling that "widened" named a mechanism the input contradicts, and an
        // agent could not derive the fix from it.
        reasons.push(related.viaTopType
          ? `return type is no longer \`any\` (${before.returnType} → ${after.returnType}); every use a consumer made of it must now be narrowed`
          : `return type widened (${before.returnType} → ${after.returnType})`);
        codes.add('return-type-widened');
      } else if (rel === 'narrowed' && implementable) {
        cls = worst(cls, 'breaking');
        // The evidence is "written without a body", not "an implementer exists": the same shape is
        // an overload head of a CONCRETE class method, which no one implements and whose narrowing
        // only callers read. Stating the mechanism as proven was a claim this reader cannot make.
        reasons.push(`return type narrowed on a declaration written without a body, which an implementer may be required to match (${before.returnType} → ${after.returnType})`);
        codes.add('return-type-narrowed');
      } else if (rel === 'narrowed' && ownerKind === 'class') {
        // A concrete class's method: no implementer must match it, so this is not `breaking` — but
        // the class can be SUBCLASSED, and an override must still return a type assignable to the
        // declared one, so narrowing it can break an existing override. This reader cannot see
        // whether one exists, in this repository or outside it, so it says so rather than choosing
        // a side. `signature-unprovable`, not `return-type-narrowed`: the narrowed code asserts an
        // implementer must match, which is the claim that is false here, and an operator gating on
        // it would block the release this change exists to unblock.
        cls = worst(cls, 'potentially-breaking');
        reasons.push(`return type narrowed on a concrete class's method (${before.returnType} → ${after.returnType}); no implementer must match it, but a subclass that overrides it must still return an assignable type, and this reader cannot see whether one exists`);
        codes.add('signature-unprovable');
      } else if (rel === 'narrowed') {
        reasons.push(`return type narrowed (${before.returnType} → ${after.returnType})`); // non-breaking for a caller
      } else if (rel === 'incomparable') {
        cls = worst(cls, 'potentially-breaking');
        reasons.push(`return type changed (${before.returnType} → ${after.returnType}); compatibility unprovable`);
        codes.add('signature-unprovable');
      }
    } else {
      cls = worst(cls, 'potentially-breaking');
      reasons.push('return type changed but is untyped; compatibility unprovable');
      codes.add('signature-unprovable');
    }
  }

  // `async`. Whether a call's result must be awaited is part of the contract, and whether the
  // WRITTEN return type already carries that fact differs by language:
  //
  //  - Python's annotation names the AWAITED type, never the coroutine: `async def run() -> None`
  //    returns `Coroutine[Any, Any, None]` and writes `-> None`. Dropping `async` leaves every
  //    modeled field identical while every `await run()` call site breaks, so the keyword is the
  //    ONLY evidence and a change to it is always observable.
  //  - In TypeScript a written return type on an `async` function IS the promise
  //    (`): Promise<void>`), so it is the whole contract a caller reads: dropping `async` while
  //    keeping that type changes the body's obligation, not the caller's. Deferring to the return
  //    type also keeps one edit to one rule — when the return type changed too, the return rules
  //    above already named the observable effect.
  //  - With no return type written on either side (JavaScript always; TypeScript with an inferred
  //    return), nothing carries it, so the keyword is again the only evidence.
  //
  // Reported for BOTH directions. Adding `async` is equally breaking: `run()` that returned a
  // value now returns a promise, so `run().length` and every unawaited use break.
  if ((before.isAsync ?? false) !== (after.isAsync ?? false)) {
    const returnTypeCarriesIt = language !== 'Python'
      && (before.returnType !== undefined || after.returnType !== undefined);
    if (!returnTypeCarriesIt) {
      cls = worst(cls, 'breaking');
      // Named in the language's own terms: Python returns a coroutine, JS/TS a promise. One
      // wording for both would state something false about one of them.
      const awaitable = language === 'Python' ? 'coroutine' : 'promise';
      reasons.push(after.isAsync
        ? `became \`async\`, so the result is now a ${awaitable} every existing call site must await`
        : `is no longer \`async\`, so the result is no longer a ${awaitable} and every \`await\` call site changes`);
      codes.add('async-changed');
    }
  }

  // TYPE PARAMETERS. Nothing else in this view can see them, so two declarations differing only
  // there agreed on every modeled field and were certified NON-BREAKING. Each rule below is pinned
  // to `tsc --noEmit --strict` on a real consumer; the oracle is in the test beside them.
  {
    const btp = before.typeParams ?? [];
    const atp = after.typeParams ?? [];
    // ARITY. A caller may omit type arguments entirely, so zero is legal whatever the list says;
    // when some are supplied the count must sit in [required, total]. Breaking when a count the
    // old list admitted the new one does not.
    if (btp.length > 0) {
      const was = typeArgArity(btp);
      const now = typeArgArity(atp);
      if (was.low < now.low || was.high > now.high) {
        cls = worst(cls, 'breaking');
        reasons.push(`the type-parameter list no longer admits ${was.low === was.high ? `${was.low}` : `${was.low}–${was.high}`} explicit type argument(s) (it now admits ${now.high === 0 ? 'none' : now.low === now.high ? `${now.low}` : `${now.low}–${now.high}`}), so a caller writing them breaks`);
        codes.add('type-param-narrowed');
      }
    }
    // CONSTRAINTS, matched by POSITION — a type argument is supplied positionally, and the name is
    // not the identity (renaming `T` to `U` breaks nobody). A constraint is the SET of types a
    // caller may supply, so only WIDENING it is safe; narrowing and an incomparable change each
    // remove members. An absent constraint is the implicit `unknown`, which admits everything, so
    // ADDING one narrows and REMOVING one widens.
    for (let i = 0; i < Math.min(btp.length, atp.length); i++) {
      const bc = btp[i].constraint ?? 'unknown';
      const ac = atp[i].constraint ?? 'unknown';
      if (bc === ac) continue;
      const related = relateTypes(bc, ac);
      const rel: TypeRelation = related.narrowedUnsoundly ? 'narrowed' : related.relation;
      if (rel === 'widened' || rel === 'same') continue; // every type a caller could supply still may be
      cls = worst(cls, 'breaking');
      reasons.push(`type parameter ${i + 1} ("${atp[i].name}") constraint no longer admits every type it did (${bc} → ${ac}), so a caller supplying one it dropped breaks`);
      codes.add('type-param-narrowed');
    }
    // DEFAULTS, matched BY NAME — unlike arity and constraints, which a caller supplies
    // positionally. A default's observable effect runs through the parameter types and the return
    // type, and those name the type parameter, so the name is its identity here. Matched by
    // position instead, `<T = string>` → `<U, T = string>` read as "T lost its default" and was
    // withheld, though `tsc` compiles every consumer of it unchanged: `T` kept its default and only
    // moved, and the position it moved to is the arity rule's business.
    //
    // Whether a change is observable depends on the CALL SITE, and both answers were measured
    // against `tsc`: `<T = string>` → `<T = number>` is compatible for
    // `const r: string | undefined = f()`, where the contextual type overrides the default, and
    // breaking for `const x = f(); x.toUpperCase()` (TS2339), where nothing does. Neither answer
    // is provable from the declaration, so the change is withheld rather than blessed.
    const afterDefaults = new Map(atp.map((tp) => [tp.name, tp.default]));
    for (const b of btp) {
      if (!afterDefaults.has(b.name)) continue; // gone or renamed: that is the arity rule's business
      const ad = afterDefaults.get(b.name);
      if ((b.default ?? '') === (ad ?? '')) continue;
      cls = worst(cls, 'potentially-breaking');
      reasons.push(`type parameter "${b.name}" default changed (${b.default ?? 'none'} → ${ad ?? 'none'}); whether a caller sees it depends on the call site, so compatibility is unprovable`);
      codes.add('signature-unprovable');
    }
  }

  // A signature differed but no rule fired (e.g. whitespace/param-name only) — provably benign.
  if (reasons.length === 0) return { class: 'non-breaking', reasons: ['declaration changed without an observable contract effect'], ruleCodes: [] };
  return { class: cls, reasons, ruleCodes: [...codes] };
}

/**
 * The semver bump a surface diff calls for: `major` when any change is breaking; otherwise WITHHELD
 * (`null`) when compatibility was not proven — any `potentially-breaking` change, or changed files in
 * no signature-classifiable language — so a `minor`/`patch` never reads as "safe" on evidence the
 * classifier does not have; otherwise `minor` when an export was added, else `patch`.
 */
export function suggestedBump(changes: readonly SurfaceChange[], signaturesAssessed = true): SuggestedBump | null {
  if (changes.some((c) => c.class === 'breaking')) return 'major';
  if (!signaturesAssessed || changes.some((c) => c.class === 'potentially-breaking')) return null;
  if (changes.some((c) => c.changeKind === 'added')) return 'minor';
  return 'patch';
}

/** Roll an overall verdict up from the per-symbol classes (breaking dominates). */
export function overallClass(changes: readonly SurfaceChange[]): ChangeClass {
  let cls: ChangeClass = 'non-breaking';
  for (const c of changes) cls = worst(cls, c.class);
  return cls;
}
