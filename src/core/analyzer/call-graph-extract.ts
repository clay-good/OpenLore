/**
 * Docstring & declaration-signature extraction helpers — extracted from
 * `call-graph.ts` (change: modularize-call-graph-builder; analyzer:
 * StableCallGraphBarrel).
 *
 * Two pure string-scanning functions over source text + AST byte offsets, with no
 * dependency on the rest of the analyzer (no tree-sitter, no module state). They
 * were file-internal helpers in `call-graph.ts` (never on its public surface), so
 * they are exported here and imported back by the extractors — the public import
 * surface of `call-graph.ts` is unchanged. Moving them cannot alter graph output.
 */

/**
 * Scan backward from `startIndex` in `source` to find the doc comment
 * immediately preceding the function declaration. Skip blank lines.
 *
 * For Python, docstrings are INSIDE the function body — scan forward from
 * `startIndex` past the `def name(...):` colon to find the triple-quoted string.
 *
 * Returns the first meaningful (non-empty, non-decorator) line of the comment.
 */
export function extractDocstringBefore(
  source: string,
  startIndex: number,
  language: string
): string | undefined {
  // ── Python: scan forward past the colon into the function body ──────────
  if (language === 'Python') {
    // Find the colon that ends the `def` line. Track bracket depth so a colon
    // inside a parameter annotation (`def f(x: int) -> T:`) doesn't end the scan
    // prematurely — mirrors the depth handling in extractDeclaration below.
    let i = startIndex;
    let depth = 0;
    while (i < source.length) {
      const c = source[i];
      if (c === '(' || c === '[' || c === '{') depth++;
      else if (c === ')' || c === ']' || c === '}') depth--;
      else if (c === ':' && depth === 0) break;
      i++;
    }
    // Skip past the colon
    i++;
    // Skip whitespace / newline
    while (i < source.length && (source[i] === ' ' || source[i] === '\t' || source[i] === '\n' || source[i] === '\r')) i++;
    // Check for triple-quoted docstring
    const tripleDouble = source.startsWith('"""', i);
    const tripleSingle = source.startsWith("'''", i);
    if (tripleDouble || tripleSingle) {
      const quote = tripleDouble ? '"""' : "'''";
      const bodyStart = i + 3;
      const closeIdx = source.indexOf(quote, bodyStart);
      if (closeIdx === -1) return undefined;
      const inner = source.slice(bodyStart, closeIdx);
      const firstLine = inner.split('\n').map(l => l.trim()).find(l => l.length > 0);
      return firstLine ?? undefined;
    }
    return undefined;
  }

  // ── All other languages: scan backward from startIndex ─────────────────
  // Move to the character just before startIndex
  let pos = startIndex - 1;
  if (language === 'TypeScript' || language === 'JavaScript') {
    // The node can start after `export` / modifiers, or be the value of `const name =`; the JSDoc
    // block sits before all of that (same rule as extractDeprecation).
    const windowStart = Math.max(0, startIndex - 300);
    const prefix = TS_DECLARATION_PREFIX.exec(source.slice(windowStart, startIndex));
    if (prefix) pos = windowStart + prefix.index - 1;
  }

  // Skip trailing whitespace / newlines before the declaration
  while (pos >= 0 && (source[pos] === ' ' || source[pos] === '\t' || source[pos] === '\n' || source[pos] === '\r')) {
    pos--;
  }

  if (pos < 0) return undefined;

  // ── TypeScript / JavaScript / Java / C++: JSDoc block /** ... */ ────────
  if (
    language === 'TypeScript' || language === 'JavaScript' ||
    language === 'Java' || language === 'C++'
  ) {
    // Expect closing */ of a JSDoc block
    if (source[pos] === '/' && pos > 0 && source[pos - 1] === '*') {
      const closePos = pos - 1; // points at '*' of closing '*/'
      // Find opening /**
      const openIdx = source.lastIndexOf('/**', closePos);
      if (openIdx === -1) return undefined;
      const inner = source.slice(openIdx + 3, closePos - 0);
      // Remove leading * on each line, find first non-empty, non-@ line
      const firstLine = inner
        .split('\n')
        .map(l => l.replace(/^\s*\*\s?/, '').trim())
        .find(l => l.length > 0 && !l.startsWith('@'));
      return firstLine ?? undefined;
    }
    return undefined;
  }

  // ── Go: // comment lines immediately before ──────────────────────────────
  if (language === 'Go') {
    const lines: string[] = [];
    // Walk backward line by line
    let lineEnd = pos;
    while (lineEnd >= 0) {
      // Find start of this line
      let lineStart = lineEnd;
      while (lineStart > 0 && source[lineStart - 1] !== '\n') lineStart--;
      const line = source.slice(lineStart, lineEnd + 1).trimEnd();
      const trimmed = line.trim();
      if (trimmed.startsWith('//')) {
        lines.unshift(trimmed.slice(2).trim());
        lineEnd = lineStart - 1;
        // Skip over the newline
        while (lineEnd >= 0 && (source[lineEnd] === '\n' || source[lineEnd] === '\r')) lineEnd--;
      } else {
        break;
      }
    }
    return lines.find(l => l.length > 0) ?? undefined;
  }

  // ── Rust / Swift: /// doc comment lines immediately before ─────────────
  if (language === 'Rust' || language === 'Swift') {
    const lines: string[] = [];
    let lineEnd = pos;
    while (lineEnd >= 0) {
      let lineStart = lineEnd;
      while (lineStart > 0 && source[lineStart - 1] !== '\n') lineStart--;
      const line = source.slice(lineStart, lineEnd + 1).trimEnd();
      const trimmed = line.trim();
      if (trimmed.startsWith('///')) {
        lines.unshift(trimmed.slice(3).trim());
        lineEnd = lineStart - 1;
        while (lineEnd >= 0 && (source[lineEnd] === '\n' || source[lineEnd] === '\r')) lineEnd--;
      } else {
        break;
      }
    }
    return lines.find(l => l.length > 0) ?? undefined;
  }

  // ── Ruby: # comment lines immediately before ─────────────────────────────
  if (language === 'Ruby') {
    const lines: string[] = [];
    let lineEnd = pos;
    while (lineEnd >= 0) {
      let lineStart = lineEnd;
      while (lineStart > 0 && source[lineStart - 1] !== '\n') lineStart--;
      const line = source.slice(lineStart, lineEnd + 1).trimEnd();
      const trimmed = line.trim();
      if (trimmed.startsWith('#')) {
        lines.unshift(trimmed.slice(1).trim());
        lineEnd = lineStart - 1;
        while (lineEnd >= 0 && (source[lineEnd] === '\n' || source[lineEnd] === '\r')) lineEnd--;
      } else {
        break;
      }
    }
    return lines.find(l => l.length > 0) ?? undefined;
  }

  return undefined;
}

/** Longest stored signature. A declaration longer than this is shortened and marked. */
export const MAX_SIGNATURE_LENGTH = 1000;

/**
 * The mark appended to a signature that is NOT the declaration stored whole (change:
 * parse-clients-and-types-from-syntax): one over {@link MAX_SIGNATURE_LENGTH}, or one the
 * scanner had to cut with a bracket still open. Such a signature is never COMPARED: a cut
 * type is not the declared type, and comparing it raised `signature-unprovable` on an edit
 * that changed nothing, or — worse — read a cut union as a narrowed one. The second case is
 * why the mark cannot be left to the length cut alone: an unmarked truncation is compared,
 * and two sides that were cut at the same point compare EQUAL, hiding a real break.
 */
export const SIGNATURE_SHORTENED_MARK = '…';

/** Whether a stored signature was shortened, so no reader may compare it. */
export function isShortenedSignature(signature: string | undefined): boolean {
  return signature !== undefined && signature.endsWith(SIGNATURE_SHORTENED_MARK);
}

/** Longest source window scanned for the end of one declaration. */
const DECLARATION_SCAN_LIMIT = 12_000;

/**
 * Index just past the string, template, or comment that opens at `i`, or -1 when none does.
 * Bounded by `end`. Template `${…}` holes are followed so a brace inside one cannot end the
 * declaration; nesting past `MAX_LITERAL_DEPTH` runs to `end` (conservative, never past it).
 */
const MAX_LITERAL_DEPTH = 32;

/** Languages whose `'` opens a CHAR literal and can also open a lifetime or label. */
const CHAR_LITERAL_LANGUAGES = new Set(['Rust', 'C', 'C++', 'C#', 'Go', 'Java', 'Kotlin', 'Scala']);

/** Whether a single-quoted CHAR literal (`'a'`, `'\n'`, `'\u{1F600}'`) opens at `i`. */
function charLiteralAt(text: string, i: number, end: number): boolean {
  // Anything else starting with `'` in these languages is a lifetime (`&'static str`,
  // `Foo<'a>`) or a loop label (`'outer:`), which has no closing quote. Scanning one as a
  // string desynchronizes the scanner and swallows the function body into the signature.
  if (text[i + 1] === '\\') {
    for (let j = i + 2; j < end && j <= i + 12; j++) if (text[j] === "'") return true;
    return false;
  }
  const close = i + 2;
  return close < end && text[close] === "'";
}

/**
 * Languages where a declaration's body may follow `=` instead of a brace: Kotlin's and Scala's
 * expression bodies (`fun total(a: Int, b: Int): Int = a + b`), C#'s `=>` members, and Ruby's
 * endless `def`. A brace-seeking scan never cuts such a declaration, so the whole BODY was
 * stored as the signature and a pure body edit then read as a signature change — the exact
 * failure the whole-declaration store exists to stop. Worse, a multi-line expression body whose
 * next line opened a lambda was cut at that brace and left a dangling `.map`, which no trailing
 * token marks, so two different bodies could compare equal.
 */
const EXPRESSION_BODY_LANGUAGES = new Set(['Kotlin', 'Scala', 'C#', 'Ruby']);

/**
 * Languages where a `:` after the parameter list begins a constructor's INITIALIZER LIST, not a
 * return type: C++ `Bar::Bar(int a) : a_{a} { }` and C# `public Foo(int a) : this(a) { }`. Read as
 * a return type, the `{` of `a_{a}` was taken for a body brace, so the declaration was cut at it
 * — unmarked, leaving `Bar::Bar(int a) : a_`, which two different constructors share.
 */
const INITIALIZER_LIST_LANGUAGES = new Set(['C++', 'C#']);

/**
 * Whether the `=` at `i` is the body separator rather than part of another operator.
 *
 * `==`, `!=`, `<=` and the compound assignments are not it. `=>` is C#'s expression body, but in
 * Scala a top-level `=>` is a FUNCTION TYPE in the return annotation (`def f: Int => Int = …`),
 * so cutting there would drop the return type. `>` is NOT excluded: a `>=` comparison cannot
 * appear in a declaration before its body, while a generic return type ends in `>` and
 * `fun g(): List<Int>= listOf(1)` has to be cut.
 */
function isBodySeparatorEquals(text: string, i: number, language: string): boolean {
  if (text[i] !== '=') return false;
  if (text[i + 1] === '=') return false;
  if (text[i + 1] === '>' && language !== 'C#') return false;
  const prev = text[i - 1];
  return prev === undefined || !'=!<+-*/%&|^:~'.includes(prev);
}

/** Characters after which a `/` opens a REGEX literal, not a division or a comment. */
const REGEX_POSITION = new Set(['=', '(', ',', '[', ':', '?', '|', '&', '!', '{', ';', '>', '']);
/** Languages that have a regular-expression literal at all. */
const REGEX_LITERAL_LANGUAGES = new Set(['TypeScript', 'JavaScript']);

/** Index just past the regex literal opening at `i`, or -1 when none does. */
function skipRegex(text: string, i: number, end: number): number {
  let inClass = false;
  for (let j = i + 1; j < end; j++) {
    const ch = text[j];
    if (ch === '\\') { j++; continue; }
    if (ch === '\n') return -1;
    if (inClass) { if (ch === ']') inClass = false; continue; }
    if (ch === '[') { inClass = true; continue; }
    // A regex cannot be empty, so `//` at `i` is a comment and never reaches here.
    if (ch === '/') return j + 1;
  }
  return -1;
}

function skipLiteral(text: string, i: number, end: number, language: string, depth = 0): number {
  const c = text[i];
  const hash = language === 'Python' || language === 'Ruby';
  if (!hash && c === '/' && text[i + 1] === '/') { const e = text.indexOf('\n', i); return e === -1 || e > end ? end : e; }
  if (!hash && c === '/' && text[i + 1] === '*') { const e = text.indexOf('*/', i + 2); return e === -1 || e + 2 > end ? end : e + 2; }
  if (hash && c === '#') { const e = text.indexOf('\n', i); return e === -1 || e > end ? end : e; }
  // A default value may be a regex, and `/['"]/` holds quotes that are not string quotes.
  // Only the JS family HAS regex literals: reading `p<q>/r` in C++ as one consumed the closing
  // paren and the body brace.
  if (c === '/' && REGEX_LITERAL_LANGUAGES.has(language) && REGEX_POSITION.has(prevSignificant(text, i))) {
    const r = skipRegex(text, i, end);
    if (r !== -1) return r;
  }
  if (c === "'" && CHAR_LITERAL_LANGUAGES.has(language) && !charLiteralAt(text, i, end)) return -1;
  if (c !== '"' && c !== "'" && c !== '`') return -1;
  // A Python/Ruby triple-quoted string: its closer is the same three characters.
  const triple = (c === '"' || c === "'") && text[i + 1] === c && text[i + 2] === c;
  if (triple) {
    const close = text.indexOf(c + c + c, i + 3);
    return close === -1 || close + 3 > end ? end : close + 3;
  }
  for (let j = i + 1; j < end; j++) {
    if (text[j] === '\\') { j++; continue; }
    if (c === '`' && text[j] === '$' && text[j + 1] === '{') {
      if (depth >= MAX_LITERAL_DEPTH) return end;
      const close = matchBrace(text, j + 1, end, language, depth + 1);
      if (close === -1) return end;
      j = close;
      continue;
    }
    if (text[j] === c) return j + 1;
  }
  return end;
}

/** Index of the `}` closing the `{` at `open` (before `end`), or -1. */
function matchBrace(text: string, open: number, end: number, language: string, depth = 0): number {
  let level = 0;
  for (let i = open; i < end; i++) {
    const q = skipLiteral(text, i, end, language, depth);
    if (q !== -1) { i = q - 1; continue; }
    const ch = text[i];
    if (ch === '{') level++;
    else if (ch === '}') { level--; if (level === 0) return i; }
  }
  return -1;
}

/** The last non-whitespace character before `i`, or '' at the start. */
function prevSignificant(text: string, i: number): string {
  for (let j = i - 1; j >= 0; j--) if (!/\s/.test(text[j])) return text[j];
  return '';
}

/** The identifier ending just before `i`, or ''. */
function prevWord(text: string, i: number): string {
  let j = i - 1;
  while (j >= 0 && /\s/.test(text[j])) j--;
  let k = j;
  while (k >= 0 && /[A-Za-z_]/.test(text[k])) k--;
  return text.slice(k + 1, j + 1);
}

/**
 * Characters after which a `{` opens a TYPE, not a function body: a type annotation or a type
 * argument (`: { a: 1 }`, `Promise<{ total: number }>`, `A | { b: 2 }`, `Map<string, { x: 1 }>`,
 * a generic default `<T = { a: 1 }>`, a conditional type's branch). Angle brackets are NOT
 * depth-tracked, because `<` is also a comparison; this one-character test decides the same
 * cases without having to tell them apart.
 */
const TYPE_POSITION_BEFORE_BRACE = new Set([':', '<', '(', '[']);

/**
 * A `,` precedes a type brace only while a type-argument list is open (`Map<string, { x: 1 }>`);
 * a `(` or `[` list is depth-tracked and covered already. At depth zero with no `<` open, the
 * `,` before a brace is Rust's trailing where-clause comma (`where T: Clone, { … }`), and
 * reading that brace as a type skipped the WHOLE BODY into the stored signature — balanced, so
 * never marked shortened, so a pure body edit read as a signature change.
 */
function commaInsideATypeArgumentList(text: string, i: number, language: string): boolean {
  return prevSignificant(text, i) === ',' && insideTypeArguments(text, i, language);
}

/**
 * Characters after which a `{` opens a type only INSIDE a type: `<T = { a: 1 }>` (a generic
 * default) and `A | { b: 2 }` / `A & { b: 2 }` (a union or intersection in an annotation).
 * Outside one, each precedes a BODY: Scala's `def f(x: Int) = { … }`, JavaScript's
 * `const o = { … }`, C++'s ref-qualified `int size() const & { … }`. Reading those as types
 * stored the whole function as its own signature.
 */
const TYPE_POSITION_INSIDE_A_TYPE = new Set(['=', '|', '&']);

/**
 * Whether a type-argument list is open at `i`: more `<` than `>` before it, counting neither
 * as part of `=>`, `->`, `<=`, `>=`, `<<` or `>>`. Approximate by nature — `<` is also a
 * comparison — and used ONLY to decide the characters above, never to end a declaration.
 */
function insideTypeArguments(text: string, i: number, language: string): boolean {
  let open = 0;
  for (let j = 0; j < i; j++) {
    const q = skipLiteral(text, j, i, language);
    if (q !== -1) { j = q - 1; continue; }
    const c = text[j];
    const next = text[j + 1];
    if ((c === '=' || c === '-' || c === '<' || c === '>' || c === '!') && (next === '>' || next === '=' || next === c)) { j++; continue; }
    if (c === '<') open++;
    // Clamped at zero: a lone comparison `>` in a default value (`a = b > c`) is not a closer, and
    // letting it go negative hid the `<` of a REAL type-argument list that followed — which cut a
    // complete `Map<string, { x: number }>` down to `Map<string,` and marked it.
    else if (c === '>') open = Math.max(0, open - 1);
  }
  return open > 0;
}

/**
 * `?` belongs to the set above only in TypeScript, where it opens a conditional type's branch.
 * In Kotlin and Swift `?` is a POSTFIX on the return type (`): Int? {`, `-> [String]? {`), so
 * reading the brace after it as a type swallowed the whole function body.
 */
const CONDITIONAL_TYPE_LANGUAGES = new Set(['TypeScript', 'JavaScript']);

/**
 * Keywords after which a `{` opens a TYPE: `T extends { a: 1 }`, `keyof { a: 1 }`, `infer`,
 * `asserts`, `is`, `satisfies`, `as`, `in`, `readonly`, and Go's `struct` / `interface`.
 * A one-character test cannot see these, and cutting at such a brace left a signature with an
 * open `<` that compared EQUAL to the other side's identical cut.
 */
const TYPE_KEYWORD_BEFORE_BRACE = new Set([
  'extends', 'keyof', 'typeof', 'infer', 'asserts', 'is', 'satisfies', 'as', 'in', 'readonly',
  'implements', 'new',
]);

/**
 * Go writes an anonymous composite type as `struct{…}` / `interface{…}`. The words are NOT in
 * the set above, because C#'s `where T : struct {` and a TypeScript `): struct {` put the same
 * word before a real body brace, and reading that as a type swallowed the body.
 */
const GO_COMPOSITE_KEYWORDS = new Set(['struct', 'interface']);

/** The last non-whitespace character before the `=>` that ends just before `i`. */
function prevSignificantBeforeArrow(text: string, i: number): string {
  let seen = 0;
  for (let j = i - 1; j >= 0; j--) {
    if (/\s/.test(text[j])) continue;
    if (seen < 2) { seen++; continue; }
    return text[j];
  }
  return '';
}

/** The two last non-whitespace characters before `i`, in source order. */
function prevTwoSignificant(text: string, i: number): string {
  const out: string[] = [];
  for (let j = i - 1; j >= 0 && out.length < 2; j--) if (!/\s/.test(text[j])) out.push(text[j]);
  return out.reverse().join('');
}

/**
 * The index in `text` (bounded by `end`) where the declaration that starts at 0 ends: the `{`
 * that opens its body, a `;` that ends a body-less declaration (an overload, an abstract or
 * interface member), or `end`.
 *
 * Strings, templates, and comments are skipped, so a brace inside one never ends the
 * declaration. A `{` in a type position is skipped WHOLE, which is what the old "first `{` at
 * brace depth zero" rule got wrong: it cut `Promise<{ total: number }>` down to `Promise<`.
 */
function declarationEnd(text: string, end: number, language: string): number {
  let parens = 0;
  // Where the return-type annotation began, and where the group closing just before the
  // current position opened — together they tell `(): () => { a: number } {` (the brace opens
  // a RETURN TYPE) from `const g = (a): T => { … }` (the brace opens the arrow's BODY). In the
  // first the `()` before the arrow opens inside the annotation; in the second the arrow's
  // parameter list opened before it.
  let returnTypeFrom = -1;
  let lastGroupOpenedAt = -1;
  // Where the declaration's FIRST top-level group closed. A `:` whose preceding `)` is any
  // other group's is not a return type — a ternary's `:` in `const f = g() ? h() : (a) => {…}`
  // follows the `)` of `h()`, and taking it for one made the arrow's body read as a type.
  let firstGroupClosedAt = -1;
  let lastGroupClosedAt = -1;
  const openStack: number[] = [];
  for (let i = 0; i < end; i++) {
    const q = skipLiteral(text, i, end, language);
    if (q !== -1) { i = q - 1; continue; }
    const ch = text[i];
    if (ch === '(' || ch === '[') { parens++; openStack.push(i); continue; }
    if (ch === ')' || ch === ']') {
      parens = Math.max(0, parens - 1);
      lastGroupOpenedAt = openStack.pop() ?? -1;
      lastGroupClosedAt = i;
      if (parens === 0 && firstGroupClosedAt === -1) firstGroupClosedAt = i;
      continue;
    }
    // Only a `:` that follows a parameter list begins a RETURN type. `const h: Handler = …`
    // puts the variable's own annotation at depth 0 too, and taking that for a return type
    // made the arrow's BODY brace read as a type — storing the whole function as its signature.
    if (ch === ':' && parens === 0 && INITIALIZER_LIST_LANGUAGES.has(language)
      && prevSignificant(text, i) === ')' && lastGroupClosedAt === firstGroupClosedAt) return i;
    if (ch === ':' && parens === 0 && returnTypeFrom === -1
      && prevSignificant(text, i) === ')' && lastGroupClosedAt === firstGroupClosedAt) returnTypeFrom = i;
    // The `;` is KEPT: a declaration written without a body is a contract an implementer or a
    // declaration-merge must match, and that is the only record of it (see
    // `isImplementableDeclaration` in public-surface.ts).
    if (ch === ';' && parens === 0) return i + 1;
    // Kotlin/Scala `= a + b`, C# `=> a + b`: the body starts here, so the declaration ends here.
    // Only once the parameter list has closed, or with whitespace in front: Scala's setter
    // `def value_=(v: Int): Unit = …` carries an `=` in its own NAME, and cutting there stored
    // `def value_`, which every overload of that setter shares.
    if (parens === 0 && EXPRESSION_BODY_LANGUAGES.has(language) && isBodySeparatorEquals(text, i, language)
      && (firstGroupClosedAt !== -1 || /\s/.test(text[i - 1] ?? ' '))) return i;
    if (ch !== '{') continue;
    const typePosition = parens > 0
      || TYPE_POSITION_BEFORE_BRACE.has(prevSignificant(text, i))
      || commaInsideATypeArgumentList(text, i, language)
      || (TYPE_POSITION_INSIDE_A_TYPE.has(prevSignificant(text, i))
        && (returnTypeFrom !== -1 || insideTypeArguments(text, i, language)))
      || (prevSignificant(text, i) === '?' && CONDITIONAL_TYPE_LANGUAGES.has(language))
      // `(): () => { a: number } {` — the brace after the arrow opens the RETURN type, but
      // only when the arrow belongs to that annotation rather than to the function itself.
      || (prevTwoSignificant(text, i) === '=>' && returnTypeFrom !== -1
        && CONDITIONAL_TYPE_LANGUAGES.has(language)
        && prevSignificantBeforeArrow(text, i) === ')' && lastGroupOpenedAt > returnTypeFrom)
      // `T extends { a: 1 }`, `keyof { a: 1 }`.
      || TYPE_KEYWORD_BEFORE_BRACE.has(prevWord(text, i))
      // Go's `struct{…}` / `interface{…}`.
      || (language === 'Go' && GO_COMPOSITE_KEYWORDS.has(prevWord(text, i)));
    if (!typePosition) return i;
    const close = matchBrace(text, i, end, language);
    if (close === -1) return i;
    i = close;
  }
  return end;
}

/**
 * Tokens a complete declaration never ends with. A declaration cut inside a type ends in one of
 * them (`function f<T extends`, `function pick<K extends keyof`, `function h(): () =>` is NOT
 * one — an arrow legitimately ends a declaration), and that is a far more reliable signal of a
 * bad cut than counting `<` against `>`: a `<` may be a comparison in a default value, and a
 * `>>` may be two closers of a nested generic.
 */
const DANGLING_CUT_TOKENS = new Set(['<', ',', '|', ':', '+', '*', '.']);
/**
 * `?` ends a cut conditional type in TypeScript, but a complete nullable return in
 * Kotlin/Swift; `=` ends a cut generic default in TypeScript, but a COMPLETE declaration in
 * Scala and Kotlin, where `=` is the body separator the way `{` is elsewhere.
 */
const DANGLING_CUT_TOKENS_CONDITIONAL = new Set(['?', '=']);
/**
 * A trailing `*` ends a cut expression in most languages, but a COMPLETE pointer return type in
 * C and C++ (`auto a() -> int*`). Marking that complete declaration shortened told every reader
 * never to compare it, so no edit to such a function could ever be classified.
 */
const POINTER_RETURN_LANGUAGES = new Set(['C', 'C++']);
/**
 * Rust and Swift allow a trailing comma after the last where-clause bound
 * (`where T: Clone, { … }`), so a declaration ending in `,` after a `where` is COMPLETE. Marking
 * it shortened would tell every reader never to compare it.
 */
function endsAtAWhereClauseComma(tail: string, language: string): boolean {
  return (language === 'Rust' || language === 'Swift')
    && tail.endsWith(',') && /\bwhere\b/.test(tail);
}
const DANGLING_CUT_WORDS = new Set([
  'extends', 'keyof', 'typeof', 'infer', 'asserts', 'satisfies', 'as', 'implements',
]);

/**
 * Whether the scanner reached a real end rather than cutting inside the declaration: every
 * bracket it opened is closed, and the text does not trail off mid-type.
 */
function declarationBalanced(text: string, language: string): boolean {
  let round = 0, square = 0, curly = 0;
  for (let i = 0; i < text.length; i++) {
    const q = skipLiteral(text, i, text.length, language);
    if (q !== -1) { i = q - 1; continue; }
    switch (text[i]) {
      case '(': round++; break;
      case ')': round--; break;
      case '[': square++; break;
      case ']': square--; break;
      case '{': curly++; break;
      case '}': curly--; break;
    }
    if (round < 0 || square < 0 || curly < 0) return false;
  }
  if (round !== 0 || square !== 0 || curly !== 0) return false;
  const tail = text.trimEnd();
  // `=>` and `->` do end a declaration (an arrow function, a Rust/C++ return type).
  if (tail.endsWith('=>') || tail.endsWith('->')) return true;
  if (endsAtAWhereClauseComma(tail, language)) return true;
  const last = tail.slice(-1);
  // A trailing `*` ends a complete C/C++ pointer return — but only when no `<` is still open:
  // angle brackets are deliberately not depth-tracked, so a cut inside `std::vector<int*` is
  // "balanced", and the `*` was the only signal left that it was a cut at all.
  // A comparison inside the parameter list (`auto f(int a = b < c) -> int*`) is not an open
  // type-argument list: counting it withdrew the exemption from a complete declaration, so no
  // edit to that function could ever be compared.
  const pointerReturn = last === '*' && POINTER_RETURN_LANGUAGES.has(language)
    && !openTypeArgumentsOutsideGroups(tail, language);
  if (DANGLING_CUT_TOKENS.has(last) && !pointerReturn) return false;
  if (DANGLING_CUT_TOKENS_CONDITIONAL.has(last) && CONDITIONAL_TYPE_LANGUAGES.has(language)) return false;
  return !DANGLING_CUT_WORDS.has(prevWord(tail, tail.length));
}

/**
 * Languages whose arrow function writes its body after `=>` with no brace. The `=` rule above
 * does NOT apply to them — `const f = (a) => …` carries an assignment `=`, not a body separator —
 * so the body had no terminator at all and the WHOLE expression was stored as the signature,
 * which made every body edit read as a signature change.
 */
const ARROW_BODY_LANGUAGES = new Set(['TypeScript', 'JavaScript']);

/**
 * Whether a type-argument list is open OUTSIDE every bracket group of `text` — the question the
 * C/C++ pointer exemption below asks of a declaration's tail.
 *
 * Neither window over the text works on its own: measuring from the first `)` counts a
 * comparison in a `noexcept(a < b)` clause, and measuring from the last one puts the still-open
 * `<` of a CUT return type (`-> std::pair<std::function<void(int)>, char*`) outside the window,
 * which left a real cut unmarked — and two cuts at the same offset compare equal. A `<` inside
 * any bracket group is a comparison or a nested argument that the group closes; only one at
 * group depth zero can still be open at the end.
 */
function openTypeArgumentsOutsideGroups(text: string, language: string): boolean {
  // Past the parameter list only: a `template <typename T, typename U = std::map<T, T>>` header
  // is not inside parentheses, and counting its `<` marked a complete declaration.
  const groups = topLevelGroups(text, language);
  const from = groups.length ? groups[0].close + 1 : 0;
  let open = 0;
  let depth = 0;
  for (let i = from; i < text.length; i++) {
    const q = skipLiteral(text, i, text.length, language);
    if (q !== -1) { i = q - 1; continue; }
    const c = text[i];
    const next = text[i + 1];
    // `>>` closes TWO template arguments in C++ (`std::vector<std::vector<int>>`). Skipping it
    // whole as a shift operator left both open, so every nested-template pointer return was
    // marked and could never be compared again.
    if (c === '>' && next === '>' && depth === 0 && open > 0) { open = Math.max(0, open - 2); i++; continue; }
    if ((c === '=' || c === '-' || c === '<' || c === '>' || c === '!') && (next === '>' || next === '=' || next === c)) { i++; continue; }
    if (c === '(' || c === '[') depth++;
    else if (c === ')' || c === ']') depth = Math.max(0, depth - 1);
    else if (depth === 0) {
      if (c === '<') open++;
      else if (c === '>') open = Math.max(0, open - 1);
    }
  }
  return open > 0;
}

/** `=`, as an assignment: not one half of `==`, `=>`, `<=`, `>=`, `!=` or a compound operator. */
function plainAssignmentAt(text: string, i: number): boolean {
  if (text[i] !== '=' || text[i + 1] === '=' || text[i + 1] === '>') return false;
  return !'=!<>+-*/%&|^~?:'.includes(text[i - 1] ?? ' ');
}

/** Index of the first code character at or after `i`: whitespace and both comment forms skipped. */
function afterTrivia(text: string, i: number, language: string): number {
  for (;;) {
    while (i < text.length && /\s/.test(text[i])) i++;
    if (text[i] === '/' && (text[i + 1] === '*' || text[i + 1] === '/')) {
      const q = skipLiteral(text, i, text.length, language);
      if (q === -1 || q <= i) return i;
      i = q;
      continue;
    }
    return i;
  }
}

/**
 * Whether `prefix` is a declaration's head up to an arrow function's own: an assignment `=`,
 * then only trivia, `async` and a type-parameter list.
 *
 * Scanned FORWARD from the last plain `=`, through {@link skipLiteral}. A pattern
 * (`(?:<[^<>]*>\s*)?`) cannot match a type-parameter list that holds a `<` of its own
 * (`<T extends Record<string, unknown>>`), and a backwards `>`-depth walk cannot either: a `>`
 * inside a string in that list (`<T extends { a: '>' }>`) unbalanced it. Both misses stored the
 * whole BODY as the signature, which was then reported as the declaration's return type.
 */
function isAssignedArrowHead(prefix: string, language: string): boolean {
  let eq = -1;
  let angle = 0;
  for (let i = 0; i < prefix.length; i++) {
    const q = skipLiteral(prefix, i, prefix.length, language);
    if (q !== -1) { i = q - 1; continue; }
    const c = prefix[i];
    const next = prefix[i + 1];
    if ((c === '=' || c === '-' || c === '<' || c === '>' || c === '!') && (next === '>' || next === '=' || next === c)) { i++; continue; }
    if (c === '<') { angle++; continue; }
    if (c === '>') { angle = Math.max(0, angle - 1); continue; }
    // A `=` inside an unclosed type-parameter list is a GENERIC DEFAULT, not the declaration's
    // assignment: `function c19<T = (a: string) => number>(fn: T)` read `(a: string)` as an
    // arrow's parameter list and cut the declaration there — balanced, unmarked, so an added
    // required parameter past the cut compared equal and read `non-breaking`.
    if (angle === 0 && plainAssignmentAt(prefix, i)) eq = i;
  }
  if (eq === -1) return false;
  let i = afterTrivia(prefix, eq + 1, language);
  if (prefix.startsWith('async', i) && !/[\w$]/.test(prefix[i + 'async'.length] ?? '')) {
    i = afterTrivia(prefix, i + 'async'.length, language);
  }
  if (prefix[i] === '<') {
    let depth = 0;
    for (; i < prefix.length; i++) {
      const q = skipLiteral(prefix, i, prefix.length, language);
      if (q !== -1) { i = q - 1; continue; }
      if (prefix[i] === '<') depth++;
      else if (prefix[i] === '>') { depth--; if (depth === 0) { i++; break; } }
    }
    if (depth !== 0) return false;
    i = afterTrivia(prefix, i, language);
  }
  return i === prefix.length;
}

/** The same head with ONE unparenthesized parameter after it: `= x`, `= async x`. */
const BARE_ARROW_PARAM = /=\s*(?:async\s+)?[A-Za-z_$][\w$]*\s*$/;

/** Every `=>` written at the outer level of `text`, in order. */
function topLevelArrows(text: string, language: string): number[] {
  const found: number[] = [];
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const q = skipLiteral(text, i, text.length, language);
    if (q !== -1) { i = q - 1; continue; }
    const ch = text[i];
    if (ch === '=' && text[i + 1] === '>') { if (depth === 0) found.push(i); i++; continue; }
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') depth = Math.max(0, depth - 1);
  }
  return found;
}

/** Every group of parentheses at the outer level of `text`, in order. */
function topLevelGroups(text: string, language: string): Array<{ open: number; close: number }> {
  const found: Array<{ open: number; close: number }> = [];
  let depth = 0;
  let open = -1;
  for (let i = 0; i < text.length; i++) {
    const q = skipLiteral(text, i, text.length, language);
    if (q !== -1) { i = q - 1; continue; }
    if (text[i] === '(') { if (depth === 0) open = i; depth++; }
    else if (text[i] === ')') { depth = Math.max(0, depth - 1); if (depth === 0 && open !== -1) { found.push({ open, close: i }); open = -1; } }
  }
  return found;
}

/**
 * Index just past an arrow function's parameter list, when `decl` declares one; undefined when it
 * declares no arrow function at all. Both written forms are read: a parenthesized list
 * (`= (a, b) =>`) and the single unparenthesized parameter the grammar also allows (`= x =>`),
 * which has no parentheses to find and so was left with its whole body stored as the signature.
 */
function arrowParamsEnd(decl: string, language: string): number | undefined {
  // The FIRST top-level group is not always the parameter list: a function-typed annotation
  // carries one of its own (`let c: () => number = () => Date.now()`), and reading that one left
  // the whole body stored, which a body-only edit then reported as an unprovable signature change.
  for (const g of topLevelGroups(decl, language)) {
    if (isAssignedArrowHead(decl.slice(0, g.open), language)) return g.close + 1;
  }
  for (const a of topLevelArrows(decl, language)) {
    if (BARE_ARROW_PARAM.test(decl.slice(0, a))) return a;
  }
  return undefined;
}

/**
 * Whether `segment` is one parameter list: a single identifier, or a lone parenthesized group
 * with only `async`, trivia and a return annotation around it. Used only for the text BETWEEN
 * two arrows, where a further arrow proves the segment is a parameter list rather than a
 * parenthesized expression body.
 *
 * `async` and the annotation have to be allowed: rejecting them stopped the chain walk at the
 * first arrow, which stored a head both sides of a diff shared, so a removed inner parameter
 * compared EQUAL and was reported as no change at all.
 */
function isParameterSegment(segment: string, language: string): boolean {
  const t = segment.trim();
  if (/^[A-Za-z_$][\w$]*$/.test(t)) return true;
  let i = afterTrivia(t, 0, language);
  if (t.startsWith('async', i) && !/[\w$]/.test(t[i + 'async'.length] ?? '')) {
    i = afterTrivia(t, i + 'async'.length, language);
  }
  const group = topLevelGroups(t.slice(i), language)[0];
  if (!group || group.open !== 0) return false;
  const rest = t.slice(i + group.close + 1).trim();
  return rest.length === 0 || rest.startsWith(':');
}

/**
 * `decl` with an arrow function's expression body removed.
 *
 * Which `=>` separates the body is read from whether a RETURN ANNOTATION was written. Without one
 * (`const f = (a) => a + 1`) the first top-level arrow is the body's — EXCEPT where a further
 * top-level arrow follows a lone parameter list (`= (a) => (b) => a + b`), which proves that list
 * is curried parameters and not a body: the whole chain of parameter lists is kept, so a change
 * inside an inner list is still a change. Cutting at the first arrow instead stored a head
 * (`const curried = (a: number)`) that is balanced and unmarked, so two declarations differing
 * only in an inner list compared EQUAL and a real break was reported as no change at all.
 * With an annotation (`const f = (a): (x: number) => void => cb`) the annotation may carry arrows
 * of its own, and the LAST one separates the body. A curried body under an annotation
 * (`: Fn => (b) => b`) is the one shape neither reading settles; there the inner parameter list
 * stays, and only the expression past it is dropped. An arrow with nothing after it already had
 * its brace body cut, and keeps the arrow — it is the record that the declaration is not body-less.
 */
function cutAtArrowBody(decl: string, language: string): string {
  const after = arrowParamsEnd(decl, language);
  if (after === undefined) return decl;
  const arrows: number[] = [];
  let depth = 0;
  let annotated = false;
  for (let i = after; i < decl.length; i++) {
    const q = skipLiteral(decl, i, decl.length, language);
    if (q !== -1) { i = q - 1; continue; }
    const ch = decl[i];
    if (ch === '=' && decl[i + 1] === '>') {
      if (depth === 0) arrows.push(i);
      i++;
      continue;
    }
    if (ch === ':' && depth === 0 && arrows.length === 0) annotated = true;
    if (ch === '(' || ch === '[' || ch === '{' || ch === '<') depth++;
    else if (ch === ')' || ch === ']' || ch === '}' || ch === '>') depth = Math.max(0, depth - 1);
  }
  let at = annotated ? arrows[arrows.length - 1] : arrows[0];
  if (!annotated) {
    for (let k = 0; k + 1 < arrows.length; k++) {
      if (!isParameterSegment(decl.slice(arrows[k] + 2, arrows[k + 1]), language)) break;
      at = arrows[k + 1];
    }
  }
  if (at === undefined) return decl;
  // The arrow goes with the body in BOTH written forms. Keeping it for a brace body
  // (`=> { … }` → `… =>`) made converting an expression body to a block one — a refactor with no
  // contract effect at all — read as a declaration change, and left the signature unusable to
  // the session ledger, which rejects any signature holding `=>`.
  return decl.slice(0, at).trimEnd();
}

/**
 * `text` up to the `{` that opens a body or the `;` that ends a body-less declaration — the
 * same rule {@link extractDeclaration} reads a declaration with, for a reader that already has
 * the declaration text (the signature parser). A brace that opens a TYPE is kept.
 */
export function cutAtBodyBrace(text: string, language = 'TypeScript'): string {
  return text.slice(0, declarationEnd(text, text.length, language));
}

/**
 * Whether a `;` is the next code after `at`, on the SAME line. Blanks and block comments may
 * come between; a newline may not — a `;` on a later line belongs to the next statement
 * (semicolon-less style), not to this declaration.
 *
 * Written as a scan rather than a regular expression: the pattern that expresses it
 * (`(?:[^\S\n]|\/\*[^\n]*?\*\/)*;`) backtracks exponentially on a run of `*//*`.
 */
function semicolonFollows(source: string, at: number): boolean {
  const limit = Math.min(source.length, at + 512);
  let i = at;
  while (i < limit) {
    const c = source[i];
    if (c === ' ' || c === '\t' || c === '\r') { i++; continue; }
    if (c === '/' && source[i + 1] === '*') {
      const close = source.indexOf('*/', i + 2);
      // An unterminated comment, one running past the window, or one spanning a line: stop.
      if (close === -1 || close + 2 > limit || source.lastIndexOf('\n', close) > i) return false;
      i = close + 2;
      continue;
    }
    return c === ';';
  }
  return false;
}

/** `text` with every Lua comment (`--[[ … ]]`, `-- … \n`) replaced by spaces, length preserved. */
function blankLuaComments(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '-' && text[i + 1] === '-') {
      const long = /^--\[(=*)\[/.exec(text.slice(i));
      if (long) {
        const close = text.indexOf(`]${long[1]}]`, i + long[0].length);
        const end = close === -1 ? text.length : close + long[1].length + 2;
        for (let j = i; j < end; j++) out += text[j] === '\n' ? '\n' : ' ';
        i = end - 1;
        continue;
      }
      while (i < text.length && text[i] !== '\n') { out += ' '; i++; }
      if (i < text.length) out += '\n';
      continue;
    }
    out += text[i];
  }
  return out;
}

/**
 * `text` with every LINE comment replaced by spaces, the newline kept.
 *
 * A stored declaration has its whitespace collapsed, which puts a `//` (or `#`) comment and
 * everything after it on one line — so every reader downstream sees a comment that never ends.
 * A parameter list commented line by line, the commonest shape there is, parsed as `unparsed`
 * forever, and a symbol whose signature can never be parsed is a symbol whose breaks can never
 * be assessed. Block comments survive the collapse and are kept as written.
 */
function blankLineComments(text: string, language: string): string {
  // Python, NOT Ruby. `skipLiteral` reads no Ruby percent-literal (`%w[a#b]`), regex literal
  // (`/\A#\d+\z/`) or character literal (`?#`), so a `#` inside one of those read as a comment
  // and the rest of the declaration was blanked — leaving it unbalanced, hence MARKED, hence
  // never comparable again. Ruby keeps the behaviour it had before this function existed.
  const hash = language === 'Python';
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const q = skipLiteral(text, i, text.length, language);
    if (q === -1) { out += text[i]; continue; }
    const isLineComment = hash ? text[i] === '#' : text[i] === '/' && text[i + 1] === '/';
    if (isLineComment) for (let j = i; j < q; j++) out += text[j] === '\n' ? '\n' : ' ';
    else out += text.slice(i, q);
    i = q - 1;
  }
  return out;
}

/**
 * Extract the function declaration (signature without body) from
 * `source.slice(startIndex, endIndex)`.
 *
 * Strategy:
 * - Python: everything up to the first `:` that ends the `def` line
 * - every other language: everything up to the `{` that opens the body, or the `;` of a
 *   body-less declaration (the `;` is kept: it is the only record that the declaration has no
 *   body) — balanced, so a brace inside a type, a string, or a comment does not end it
 *   (change: parse-clients-and-types-from-syntax, SignaturesAreNeverTruncated)
 *
 * Whitespace is normalized (multiple spaces/newlines → single space). A declaration longer
 * than {@link MAX_SIGNATURE_LENGTH} is cut and marked with {@link SIGNATURE_SHORTENED_MARK},
 * so a reader can tell a complete signature from one it must not compare.
 */
export function extractDeclaration(
  source: string,
  startIndex: number,
  endIndex: number,
  language: string
): string {
  const slice = source.slice(startIndex, Math.min(endIndex, startIndex + DECLARATION_SCAN_LIMIT));

  let decl: string;

  if (language === 'Python') {
    // Take up to (not including) the first `:` that ends the def line. Bracket depth is
    // tracked so a colon inside a type annotation (`def f(x: int) -> dict[str, int]:`) is not
    // the end, and strings/comments are skipped so a colon inside one is not either.
    let depth = 0;
    let end = -1;
    for (let i = 0; i < slice.length; i++) {
      const q = skipLiteral(slice, i, slice.length, 'Python');
      if (q !== -1) { i = q - 1; continue; }
      const ch = slice[i];
      if (ch === '(' || ch === '[' || ch === '{') depth++;
      else if (ch === ')' || ch === ']' || ch === '}') depth--;
      else if (ch === ':' && depth === 0) {
        end = i;
        break;
      }
    }
    decl = end !== -1 ? slice.slice(0, end) : slice;
  } else if (language === 'Ruby') {
    // A Ruby body opens with no brace and closes with `end`, so a brace-seeking scan ran to
    // the end of the method and stored the body as the signature. The `def` line IS the
    // declaration: stop at the first newline outside a literal.
    let stop = slice.length;
    let depth = 0;
    for (let i = 0; i < slice.length; i++) {
      const q = skipLiteral(slice, i, slice.length, 'Ruby');
      if (q !== -1) { i = q - 1; continue; }
      const ch = slice[i];
      if (ch === '(' || ch === '[' || ch === '{') { depth++; continue; }
      if (ch === ')' || ch === ']' || ch === '}') { depth = Math.max(0, depth - 1); continue; }
      // `def initialize(name); @name = name; end` is one line, and the `;` ends the
      // declaration exactly as it does in a brace language.
      if ((ch === '\n' || (ch === ';' && depth === 0))) { stop = i; break; }
      // `def find(id) = store[id]` — an endless method's body follows the `=`. Only after the
      // parameter list has closed, or on a `def name` with no parameters at all: `def name=(v)`
      // and `def []=(k, v)` carry the `=` in their NAME, and a parenless `def greet name = "x"`
      // is a DEFAULT VALUE, which belongs to the declaration.
      if (depth === 0 && isBodySeparatorEquals(slice, i, 'Ruby')
        && (prevSignificant(slice, i) === ')' || /^def\s+[A-Za-z_]\w*[?!]?\s+$/.test(slice.slice(0, i)))) { stop = i; break; }
    }
    decl = slice.slice(0, stop);
  } else if (language === 'Lua') {
    // A Lua body opens with no brace and closes with `end`, so a brace-seeking scan ran to the
    // end of the function and stored the whole body as the signature — balanced text, so it was
    // not even marked, and a body-only edit read as a signature change. The parameter list ends
    // the declaration; where none is written, the first newline does.
    // Read from a copy whose COMMENTS are blanked (`skipLiteral` knows no Lua comment): a comment
    // holding parentheses before the parameter list was read as the parameter list itself, which
    // made a real parameter change compare equal — a false "no change".
    const scan = blankLuaComments(slice);
    const group = topLevelGroups(scan, 'Lua')[0];
    if (group) decl = scan.slice(0, group.close + 1);
    else {
      const nl = scan.indexOf('\n');
      decl = nl === -1 ? scan : scan.slice(0, nl);
    }
  } else {
    const stop = declarationEnd(slice, slice.length, language);
    decl = slice.slice(0, stop);
    // A declaration whose span holds no body and no `;` may still be written with one just
    // past it: tree-sitter's `method_signature` node ENDS BEFORE the `;` of
    // `interface Repo { find(id: string): Dog; }`. Without this the `;` — the only record
    // that an implementer must match the declaration — is dropped for exactly the members the
    // rule is written for (`isImplementableDeclaration` in public-surface.ts).
    if (stop === slice.length && semicolonFollows(source, endIndex)) decl += ';';
  }

  if (ARROW_BODY_LANGUAGES.has(language)) decl = cutAtArrowBody(decl, language);

  // Blanked BEFORE the collapse below, which would otherwise hide the rest of the declaration
  // behind a line comment for every reader after this one.
  if (language !== 'Lua') decl = blankLineComments(decl, language);

  // Normalize whitespace
  const flat = decl.replace(/\s+/g, ' ').trim();
  if (flat.length > MAX_SIGNATURE_LENGTH) return flat.slice(0, MAX_SIGNATURE_LENGTH - 1) + SIGNATURE_SHORTENED_MARK;
  // An unbalanced result is a cut the scanner could not complete — a brace in a position it
  // does not know, or a literal it read wrongly. Mark it so no reader compares it: two sides
  // cut at the same point are EQUAL, which would report a real break as no change at all.
  // Checked on `decl`, NOT on `flat`: collapsing whitespace puts a `//` comment and everything
  // after it on one line, which hides the rest of the declaration from the check.
  if (language !== 'Python' && !declarationBalanced(decl, language)) return flat + SIGNATURE_SHORTENED_MARK;
  return flat;
}

/** Longest deprecation hint kept: a replacement pointer, not documentation. */
export const MAX_DEPRECATION_HINT = 200;

function boundHint(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > MAX_DEPRECATION_HINT ? `${flat.slice(0, MAX_DEPRECATION_HINT - 1)}…` : flat;
}

/**
 * Languages whose standard deprecation marker {@link extractDeprecation} reads (change:
 * add-deprecation-propagation). The language-support registry derives `deprecationMarkers`
 * from this set, so the matrix cannot claim a language this function does not read.
 */
export const DEPRECATION_MARKER_LANGUAGES: ReadonlySet<string> = new Set(['TypeScript', 'JavaScript', 'Go', 'Python']);

/**
 * The language's standard deprecation marker on the declaration at `startIndex`, or undefined
 * (change: add-deprecation-propagation). Only the structural conventions are read, never the
 * word "deprecated" in prose:
 *   - TypeScript / JavaScript: a JSDoc `@deprecated` tag at the start of a line of the
 *     `/** … *\/` block immediately before the declaration;
 *   - Go: a `// Deprecated:` paragraph in the comment immediately before (staticcheck SA1019);
 *   - Python: a `@deprecated(…)`, `@warnings.deprecated(…)`, or `@typing_extensions.deprecated(…)`
 *     decorator (PEP 702). The node's start already includes its decorators.
 * `hint` is the marker's remaining text (the replacement pointer), whitespace-collapsed and
 * bounded; empty when the marker carries none.
 */
/** Modifiers and a simple `const name: T =` binding between a JSDoc block and the node start. */
const TS_DECLARATION_PREFIX =
  /(?:\b(?:export|default|declare|async|public|private|protected|static|readonly|abstract|override)\s+)*(?:\b(?:const|let|var)\s+[\w$]+\s*(?::[^=;{}()]*)?=\s*)?$/;

export function extractDeprecation(
  source: string,
  startIndex: number,
  language: string,
): { hint: string } | undefined {
  if (!DEPRECATION_MARKER_LANGUAGES.has(language)) return undefined;

  if (language === 'Python') {
    // Decorators run from the node start to its `def` line; look no further than that.
    const head = source.slice(startIndex, Math.min(source.length, startIndex + 2000));
    const def = /^[ \t]*(?:async[ \t]+)?def[ \t]/m.exec(head);
    const decorators = def ? head.slice(0, def.index) : '';
    const m = /^[ \t]*@(?:(?:warnings|typing_extensions)\.)?deprecated\b[ \t]*(\()?/m.exec(decorators);
    if (!m) return undefined;
    if (!m[1]) return { hint: '' };
    const arg = /^\s*(?:reason\s*=\s*)?(?:[rRuU]?)(["'])((?:\\.|(?!\1)[^\\\n])*)\1/.exec(decorators.slice(m.index + m[0].length));
    return { hint: arg ? boundHint(arg[2]) : '' };
  }

  let pos = startIndex - 1;
  if (language !== 'Go') {
    // A TS/JS node can start after `export` / modifiers, or be the value of `const name =`; the
    // JSDoc block sits before all of that. Bounded window, end-anchored: no backtracking blow-up.
    const windowStart = Math.max(0, startIndex - 300);
    const prefix = TS_DECLARATION_PREFIX.exec(source.slice(windowStart, startIndex));
    if (prefix) pos = windowStart + prefix.index - 1;
  }
  while (pos >= 0 && /\s/.test(source[pos])) pos--;
  if (pos < 0) return undefined;

  if (language === 'Go') {
    // Contiguous `//` lines immediately before the declaration, top to bottom.
    const lines: string[] = [];
    let lineEnd = pos;
    while (lineEnd >= 0) {
      let lineStart = lineEnd;
      while (lineStart > 0 && source[lineStart - 1] !== '\n') lineStart--;
      const trimmed = source.slice(lineStart, lineEnd + 1).trim();
      if (!trimmed.startsWith('//')) break;
      lines.unshift(trimmed.slice(2).trim());
      lineEnd = lineStart - 1;
      while (lineEnd >= 0 && (source[lineEnd] === '\n' || source[lineEnd] === '\r')) lineEnd--;
    }
    for (let i = 0; i < lines.length; i++) {
      // A paragraph starts the comment or follows a blank `//` line.
      if (!lines[i].startsWith('Deprecated:') || (i > 0 && lines[i - 1] !== '')) continue;
      const para = [lines[i].slice('Deprecated:'.length)];
      for (let j = i + 1; j < lines.length && lines[j] !== ''; j++) para.push(lines[j]);
      return { hint: boundHint(para.join(' ')) };
    }
    return undefined;
  }

  // TypeScript / JavaScript: the JSDoc block that ends right before the declaration.
  if (source[pos] !== '/' || source[pos - 1] !== '*') return undefined;
  const openIdx = source.lastIndexOf('/**', pos - 1);
  if (openIdx === -1 || source.indexOf('*/', openIdx + 3) !== pos - 1) return undefined;
  const lines = source.slice(openIdx + 3, pos - 1).split('\n').map(l => l.replace(/^\s*\*?\s?/, '').trim());
  const at = lines.findIndex(l => /^@deprecated\b/.test(l));
  if (at === -1) return undefined;
  const text = [lines[at].slice('@deprecated'.length)];
  for (let j = at + 1; j < lines.length && !lines[j].startsWith('@'); j++) text.push(lines[j]);
  return { hint: boundHint(text.join(' ')) };
}

/** `{ deprecation }` when the declaration is marked deprecated, else nothing (add-deprecation-propagation). */
export function deprecationOf(content: string, startIndex: number, language: string): { deprecation?: string } {
  const d = extractDeprecation(content, startIndex, language);
  return d ? { deprecation: d.hint } : {};
}
