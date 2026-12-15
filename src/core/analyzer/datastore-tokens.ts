/**
 * A small linear lexer for the datastore access scan (change: add-datastore-access-graph).
 *
 * The access patterns are matched on TOKENS, never on repository text with a regular expression:
 * a token stream has no backtracking, so a hostile file costs one pass whatever it contains.
 * Comments are dropped, a string literal is one token (its text kept, for a literal table name or
 * a SQL-shaped string), and brackets are paired once so a pattern can step over an argument list
 * in O(1).
 *
 * This is not a parser. It does not know a language's grammar; it knows enough of four lexical
 * families (JS/TS, Java, Python, Prisma schema) to never read a comment or a string as code.
 */

export type LexLang = 'js' | 'java' | 'py' | 'prisma';

export interface Tok {
  /** `id` identifier or keyword, `str` string literal, `num` number, `p` one punctuation character. */
  k: 'id' | 'str' | 'num' | 'p';
  /** Identifier text, punctuation character, or the string's raw content (quotes removed). */
  t: string;
  /** 1-based line of the token's first character. */
  line: number;
  /** 0-based column of the token's first character (Python block structure reads it). */
  col: number;
  /** A string with interpolation (template `${}`, f-string): its text is not the run-time value. */
  dyn?: boolean;
}

export interface LexResult {
  toks: Tok[];
  /** Index of each bracket's partner (`(`↔`)`, `[`↔`]`, `{`↔`}`), or -1. */
  match: Int32Array;
  /** The token cap was reached: the stream is a prefix of the file. */
  truncated: boolean;
  /** Steps a scan of this file may still take: see {@link spend}. */
  steps: number;
}

/**
 * Steps allowed for each token. A scan looks ahead from a token (a call chain, an argument list),
 * so text written for it can make every token look at all the others. The budget is a multiple of
 * the file's own size: ordinary code uses about one step a token, and no text costs more than that.
 */
const STEPS_PER_TOKEN = 20;

/** The scan used its steps: what it found so far is a prefix. */
export class ScanLimitError extends Error {}

/** Count `n` steps of look-ahead against the file's budget; throws {@link ScanLimitError} past it. */
export function spend(lexed: LexResult, n: number): void {
  if ((lexed.steps -= n) < 0) throw new ScanLimitError('scan step budget reached');
}

/** Tokens kept per file. A 4 MB file of one-character tokens would otherwise hold millions. */
export const MAX_TOKENS_PER_FILE = 600_000;
/** Longest string literal text kept; a longer literal is cut and marked dynamic (not a name). */
const MAX_STRING_TEXT = 4_096;
/** Template-literal nesting followed before the rest of the template is read as opaque text. */
const MAX_TEMPLATE_DEPTH = 32;

const isIdStart = (c: number): boolean =>
  (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36 || c > 127;
const isDigit = (c: number): boolean => c >= 48 && c <= 57;
const isIdPart = (c: number): boolean => isIdStart(c) || isDigit(c);

/** Punctuation and keywords after which a `/` starts a JS regex literal, not a division. */
const REGEX_AFTER_PUNCT = new Set(['(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '+', '-', '*', '%', '<', '>', '~', '^']);
const REGEX_AFTER_WORD = new Set(['return', 'typeof', 'case', 'in', 'of', 'delete', 'void', 'throw', 'new', 'yield', 'await']);
const PY_STRING_PREFIX = new Set(['r', 'b', 'u', 'f', 'rb', 'br', 'fr', 'rf']);

export function lex(src: string, lang: LexLang, maxTokens = MAX_TOKENS_PER_FILE): LexResult {
  const toks: Tok[] = [];
  const n = src.length;
  let i = 0;
  let line = 1;
  let lineStart = 0;
  let truncated = false;
  /** A regex scan that found no closer on its line is not retried before this offset. */
  let noRegexBefore = 0;

  const push = (k: Tok['k'], t: string, at: number, atLine: number, atLineStart: number, dyn?: boolean): void => {
    toks.push(dyn ? { k, t, line: atLine, col: at - atLineStart, dyn } : { k, t, line: atLine, col: at - atLineStart });
  };
  const strText = (from: number, to: number): { t: string; cut: boolean } =>
    to - from > MAX_STRING_TEXT ? { t: src.slice(from, from + MAX_STRING_TEXT), cut: true } : { t: src.slice(from, to), cut: false };
  /** Advance over `[from, to)` counting newlines. */
  const countLines = (from: number, to: number): void => {
    for (let j = from; j < to; j++) if (src.charCodeAt(j) === 10) { line++; lineStart = j + 1; }
  };

  while (i < n) {
    if (toks.length >= maxTokens) { truncated = true; break; }
    const c = src.charCodeAt(i);
    if (c === 10) { line++; lineStart = i + 1; i++; continue; }
    if (c === 32 || c === 9 || c === 13 || c === 12 || c === 0xfeff) { i++; continue; }

    // ── comments ──
    if (lang === 'py' ? c === 35 : (c === 47 && src.charCodeAt(i + 1) === 47)) {
      const nl = src.indexOf('\n', i);
      i = nl === -1 ? n : nl;
      continue;
    }
    if (lang !== 'py' && c === 47 && src.charCodeAt(i + 1) === 42) {
      const end = src.indexOf('*/', i + 2);
      const stop = end === -1 ? n : end + 2;
      countLines(i, stop);
      i = stop;
      continue;
    }

    // ── strings ──
    if (c === 34 || c === 39) {
      const at = i, atLine = line, atLineStart = lineStart;
      const triple = src.charCodeAt(i + 1) === c && src.charCodeAt(i + 2) === c && (lang === 'py' || (lang === 'java' && c === 34));
      let dyn = false;
      if (lang === 'py') {
        // A prefix (`f`, `rb`, …) was lexed as the identifier just before the quote.
        const prev = toks[toks.length - 1];
        if (prev && prev.k === 'id' && prev.line === line && prev.col + prev.t.length === i - lineStart && PY_STRING_PREFIX.has(prev.t.toLowerCase())) {
          dyn = prev.t.toLowerCase().includes('f');
          toks.pop();
        }
      }
      let end: number;
      let bodyFrom: number;
      if (triple) {
        bodyFrom = i + 3;
        const close = src.indexOf(src.slice(i, i + 3), bodyFrom);
        end = close === -1 ? n : close;
        countLines(bodyFrom, end);
        i = close === -1 ? n : close + 3;
      } else {
        bodyFrom = i + 1;
        let j = bodyFrom;
        while (j < n) {
          const d = src.charCodeAt(j);
          if (d === 92) {
            // An escaped line break continues the string: the line count must still move.
            if (src.charCodeAt(j + 1) === 10) { line++; lineStart = j + 2; }
            j += 2;
            continue;
          }
          if (d === c || d === 10) break;
          j++;
        }
        end = Math.min(j, n);
        i = end < n && src.charCodeAt(end) === c ? end + 1 : end;
      }
      const s = strText(bodyFrom, end);
      push('str', s.t, at, atLine, atLineStart, dyn || s.cut);
      continue;
    }
    if (c === 96 && lang === 'js') {
      // Template literal. `${…}` makes it dynamic; nested templates and braces are stepped over
      // with an explicit stack, so depth costs memory bounded by MAX_TEMPLATE_DEPTH, not recursion.
      const at = i, atLine = line, atLineStart = lineStart;
      let dyn = false;
      const stack: number[] = [-1]; // -1: inside template text; >=0: inside `${}` at that brace depth
      let j = i + 1;
      while (j < n && stack.length > 0) {
        const d = src.charCodeAt(j);
        const top = stack[stack.length - 1];
        if (d === 10) { line++; lineStart = j + 1; j++; continue; }
        if (top === -1) {
          if (d === 92) { j += 2; continue; }
          if (d === 96) { stack.pop(); j++; continue; }
          if (d === 36 && src.charCodeAt(j + 1) === 123) {
            dyn = true;
            if (stack.length < MAX_TEMPLATE_DEPTH) stack.push(0);
            j += 2;
            continue;
          }
          j++;
        } else {
          if (d === 123) { stack[stack.length - 1] = top + 1; j++; continue; }
          if (d === 125) { if (top === 0) stack.pop(); else stack[stack.length - 1] = top - 1; j++; continue; }
          if (d === 96) { if (stack.length < MAX_TEMPLATE_DEPTH) stack.push(-1); j++; continue; }
          if (d === 34 || d === 39) {
            j++;
            while (j < n) {
              const e = src.charCodeAt(j);
              if (e === 92) { j += 2; continue; }
              if (e === d || e === 10) break;
              j++;
            }
            if (j < n && src.charCodeAt(j) === d) j++;
            continue;
          }
          j++;
        }
      }
      const s = strText(at + 1, Math.max(at + 1, Math.min(j, n) - 1));
      push('str', s.t, at, atLine, atLineStart, dyn || s.cut);
      i = Math.min(j, n);
      continue;
    }

    // ── JS regex literal: read as one opaque token so its quotes and slashes are not code ──
    if (c === 47 && lang === 'js' && i >= noRegexBefore) {
      const prev = toks[toks.length - 1];
      const regexHere = !prev || (prev.k === 'p' ? REGEX_AFTER_PUNCT.has(prev.t) : prev.k === 'id' && REGEX_AFTER_WORD.has(prev.t));
      if (regexHere) {
        let j = i + 1;
        let inClass = false;
        let closed = false;
        while (j < n) {
          const d = src.charCodeAt(j);
          if (d === 10) break;
          if (d === 92) { j += 2; continue; }
          if (d === 91) inClass = true;
          else if (d === 93) inClass = false;
          else if (d === 47 && !inClass) { closed = true; break; }
          j++;
        }
        if (closed) {
          push('num', '/regex/', i, line, lineStart);
          i = j + 1;
          continue;
        }
        noRegexBefore = j; // no closer on this line: every `/` up to here is plain punctuation
      }
    }

    if (isIdStart(c)) {
      let j = i + 1;
      while (j < n && isIdPart(src.charCodeAt(j))) j++;
      push('id', src.slice(i, j), i, line, lineStart);
      i = j;
      continue;
    }
    if (isDigit(c)) {
      let j = i + 1;
      while (j < n && (isIdPart(src.charCodeAt(j)) || src.charCodeAt(j) === 46)) j++;
      push('num', src.slice(i, j), i, line, lineStart);
      i = j;
      continue;
    }
    push('p', src[i], i, line, lineStart);
    i++;
  }

  // Pair brackets once. A closer that does not match the open bracket on top is left unpaired.
  const match = new Int32Array(toks.length).fill(-1);
  const open: number[] = [];
  for (let k = 0; k < toks.length; k++) {
    const t = toks[k];
    if (t.k !== 'p') continue;
    if (t.t === '(' || t.t === '[' || t.t === '{') open.push(k);
    else if (t.t === ')' || t.t === ']' || t.t === '}') {
      const want = t.t === ')' ? '(' : t.t === ']' ? '[' : '{';
      const top = open[open.length - 1];
      if (top !== undefined && toks[top].t === want) { open.pop(); match[top] = k; match[k] = top; }
    }
  }
  return { toks, match, truncated, steps: (toks.length + 1_000) * STEPS_PER_TOKEN };
}

/** True when token `i` is punctuation `ch`. */
export const isP = (toks: readonly Tok[], i: number, ch: string): boolean => {
  const t = toks[i];
  return t !== undefined && t.k === 'p' && t.t === ch;
};

/** The identifier text at `i`, or undefined. */
export const idAt = (toks: readonly Tok[], i: number): string | undefined => {
  const t = toks[i];
  return t !== undefined && t.k === 'id' ? t.t : undefined;
};

/** A static string literal's text at `i`, or undefined (a dynamic string is not a name). */
export const strAt = (toks: readonly Tok[], i: number): string | undefined => {
  const t = toks[i];
  return t !== undefined && t.k === 'str' && !t.dyn ? t.t : undefined;
};

/**
 * Split the bracket opened at `open` into its top-level comma-separated ranges `[from, to)`.
 * Undefined when the bracket is unpaired. An empty bracket yields no range.
 */
export function splitArgs(lexed: LexResult, open: number): Array<[number, number]> | undefined {
  const close = lexed.match[open];
  if (close === undefined || close < 0) return undefined;
  const out: Array<[number, number]> = [];
  let from = open + 1;
  let steps = 1;
  for (let k = open + 1; k < close; k++) {
    steps++;
    const t = lexed.toks[k];
    if (t.k !== 'p') continue;
    if (t.t === '(' || t.t === '[' || t.t === '{') { const m = lexed.match[k]; if (m > k) k = m; continue; }
    if (t.t === ',') { if (k > from) out.push([from, k]); from = k + 1; }
  }
  if (close > from) out.push([from, close]);
  spend(lexed, steps);
  return out;
}

export interface ObjectKeys {
  /** Top-level literal keys in source order, each with its value's token range `[from, to)`. */
  keys: Array<{ name: string; from: number; to: number }>;
  /** A spread, a computed key or an unreadable entry: the key list is not the whole object. */
  opaque: boolean;
}

/** Read the top-level keys of the object literal opened at `open` (`{`). Undefined when it is not one. */
export function objectKeys(lexed: LexResult, open: number): ObjectKeys | undefined {
  if (!isP(lexed.toks, open, '{')) return undefined;
  const parts = splitArgs(lexed, open);
  if (!parts) return undefined;
  const out: ObjectKeys = { keys: [], opaque: false };
  for (const [from, to] of parts) {
    const first = lexed.toks[from];
    const name = first.k === 'id' ? first.t : first.k === 'str' && !first.dyn ? first.t : undefined;
    if (name === undefined) { out.opaque = true; continue; }
    if (to === from + 1) out.keys.push({ name, from, to }); // shorthand `{ a }`
    else if (isP(lexed.toks, from + 1, ':')) out.keys.push({ name, from: from + 2, to });
    else out.opaque = true; // a method, a getter, or something this reader does not know
  }
  return out;
}
