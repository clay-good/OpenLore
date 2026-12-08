/**
 * The request body a client call site sends, when it is written as a literal (change:
 * add-contract-graph-projection, LiteralPayloadsAreCheckedAgainstRequiredProperties).
 *
 * From the call's offset, the argument list is scanned with string, template, and comment
 * awareness (no parser): `fetch(url, { body: JSON.stringify({ … }) })`, `fetch(url, { body: { … } })`,
 * and `axios.post|put|patch(url, { … })`, or `JSON.stringify({ … })` there. The body's top-level keys
 * are listed only when every member is a plain or quoted key or a shorthand; a spread, a computed
 * key, or any other body is "not literal", never "conforming".
 */

export type BodyRead =
  | { kind: 'literal'; keys: string[] }
  | { kind: 'not-literal'; reason: string }
  | { kind: 'absent' };

/**
 * The receivers of the PLATFORM `fetch`. The extractor keeps the same list under the same name
 * (`http-route-parser.ts`), and `payload-literal.test.ts` fails if the two ever differ: the
 * extractor reads `global.fetch(u, init)` as the platform fetch and states its method, so a
 * reader that called the same argument a wrapper's would show the agent a false reason. The two
 * are not one import, because Pass-1's import closure keys the fact cache.
 */
export const PLATFORM_FETCH_RECEIVERS: ReadonlySet<string> = new Set(['window', 'globalThis', 'self', 'global']);

/**
 * The receiver written just before the callee at `offset`: `''` for a bare call, the last segment
 * of a dotted path otherwise, `undefined` when the callee is glued to an identifier.
 *
 * Whitespace and `?.` are crossed, because a formatter breaks a long chain right at the dot and
 * `globalThis?.fetch` is the same call. A fixed-width look-behind missed both, and then named
 * `globalThis\n  .fetch` a wrapper while the extractor was reading it as the platform fetch.
 */
/**
 * `from` moved back over whitespace and block comments, or `undefined` when a LINE comment ends
 * at that point. A comment between a receiver and its call (`api. /* why *\/ fetch(…)`) is
 * ordinary formatting, and reading its last character as the token before the call made
 * `api.fetch` read as the bare platform `fetch`. A line comment's own text cannot be told from
 * code by scanning backwards, so the receiver is reported unreadable rather than guessed.
 */
function skipBackOverTrivia(text: string, from: number): number | undefined {
  let i = from;
  for (;;) {
    while (i >= 0 && /\s/.test(text[i])) i--;
    if (i >= 1 && text[i] === '/' && text[i - 1] === '*') {
      const open = text.lastIndexOf('/*', i - 1);
      if (open === -1) return undefined;
      i = open - 1;
      continue;
    }
    // A non-blank character preceded on its own line by `//` is comment text.
    const lineStart = text.lastIndexOf('\n', Math.max(0, i)) + 1;
    if (i >= 0 && text.slice(lineStart, i + 1).includes('//')) return undefined;
    return i;
  }
}

export function receiverBefore(text: string, offset: number): string | undefined {
  // Glued to an identifier is the only `undefined`: the callee is part of a longer name.
  if (offset > 0 && /[\w$]/.test(text[offset - 1])) return undefined;
  let i = skipBackOverTrivia(text, offset - 1);
  if (i === undefined) return undefined;
  if (i < 0 || text[i] !== '.') return '';
  i--;
  if (i >= 0 && text[i] === '?') i--;
  const afterDot = skipBackOverTrivia(text, i);
  if (afterDot === undefined) return undefined;
  i = afterDot;
  const end = i + 1;
  while (i >= 0 && /[\w$.]/.test(text[i])) i--;
  return text.slice(i + 1, end).split('.').at(-1) ?? '';
}

/** The longest argument list scanned. */
const MAX_SCAN = 20_000;

/** Template nesting followed before a call is given up on (adversarial input stays bounded). */
const MAX_DEPTH = 64;

/**
 * Index just past the string, template, or comment opening at `i` (never past `end`), or -1 when
 * none opens there. A template nested deeper than {@link MAX_DEPTH} runs to `end`.
 */
function skipQuoted(text: string, i: number, end = text.length, depth = 0): number {
  const c = text[i];
  if (c === '/' && text[i + 1] === '/') { const e = text.indexOf('\n', i); return e === -1 || e > end ? end : e; }
  if (c === '/' && text[i + 1] === '*') { const e = text.indexOf('*/', i + 2); return e === -1 || e + 2 > end ? end : e + 2; }
  if (c !== '"' && c !== "'" && c !== '`') return -1;
  for (let j = i + 1; j < end; j++) {
    if (text[j] === '\\') { j++; continue; }
    if (c === '`' && text[j] === '$' && text[j + 1] === '{') {
      if (depth >= MAX_DEPTH) return end;
      const close = matchClose(text, j + 1, end, depth + 1);
      if (close === -1) return end;
      j = close;
      continue;
    }
    if (text[j] === c) return j + 1;
  }
  return end;
}

/** Index of the bracket closing the one at `open` (before `end`), or -1. */
function matchClose(text: string, open: number, end = text.length, depth = 0): number {
  const pairs: Record<string, string> = { '(': ')', '[': ']', '{': '}' };
  const stack = [pairs[text[open]]];
  const stop = Math.min(end, open + MAX_SCAN);
  for (let i = open + 1; i < stop; i++) {
    const q = skipQuoted(text, i, stop, depth);
    if (q !== -1) { i = q - 1; continue; }
    const ch = text[i];
    if (pairs[ch]) stack.push(pairs[ch]);
    else if (ch === stack[stack.length - 1]) { stack.pop(); if (!stack.length) return i; }
  }
  return -1;
}

/**
 * Whether `text` holds a comment outside its strings. A `//` or `/*` the scan cannot tell from a
 * regular-expression literal is counted too, so such text is never read as keys (conservative).
 */
function hasComment(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '/' && (text[i + 1] === '/' || text[i + 1] === '*')) return true;
    const q = skipQuoted(text, i);
    if (q !== -1) i = q - 1;
  }
  return false;
}

/** The top-level comma-separated parts of `text` (between brackets), trimmed. */
function splitTop(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const q = skipQuoted(text, i);
    if (q !== -1) { i = q - 1; continue; }
    const ch = text[i];
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') depth--;
    else if (ch === ',' && depth === 0) { parts.push(text.slice(start, i).trim()); start = i + 1; }
  }
  const last = text.slice(start).trim();
  if (last) parts.push(last);
  return parts;
}

const IDENT = /^[A-Za-z_$][\w$]*$/;

/** The keys of an object literal `{ … }`, or why they cannot be listed. */
function objectKeys(expr: string): BodyRead {
  const t = expr.trim();
  if (!t.startsWith('{') || matchClose(t, 0) !== t.length - 1) return { kind: 'not-literal', reason: 'the body is not an object literal' };
  const keys: string[] = [];
  for (const member of splitTop(t.slice(1, -1))) {
    if (member.startsWith('...')) return { kind: 'not-literal', reason: 'the body spreads another object' };
    if (IDENT.test(member)) { keys.push(member); continue; } // shorthand
    const m = /^(?:([A-Za-z_$][\w$]*)|'([^'\\]*)'|"([^"\\]*)")\s*(?::|\()/.exec(member);
    if (!m) return { kind: 'not-literal', reason: 'the body has a computed or unusual key' };
    keys.push(m[1] ?? m[2] ?? m[3]);
  }
  return { kind: 'literal', keys };
}

/** A body expression: an object literal, or `JSON.stringify` of one. */
function bodyExpression(expr: string): BodyRead {
  const t = expr.trim();
  const s = /^JSON\.stringify\s*\(/.exec(t);
  if (s) {
    const open = t.indexOf('(', s.index);
    const close = matchClose(t, open);
    if (close !== t.length - 1) return { kind: 'not-literal', reason: 'the body is not JSON.stringify of a literal' };
    const args = splitTop(t.slice(open + 1, close));
    return args.length ? objectKeys(args[0]) : { kind: 'not-literal', reason: 'JSON.stringify has no argument' };
  }
  return objectKeys(t);
}

/**
 * The body of the client call starting at `offset` in `text`. `client` is the extractor's
 * (`fetch`, `axios`); any other client is not assessed.
 */
export function readCallBody(text: string, offset: number, client: string): BodyRead {
  const open = text.indexOf('(', offset);
  if (open === -1 || open - offset > 200) return { kind: 'not-literal', reason: 'the call could not be located' };
  const close = matchClose(text, open);
  if (close === -1) return { kind: 'not-literal', reason: 'the call could not be read' };
  const callee = text.slice(offset, open);
  const inner = text.slice(open + 1, close);
  // A comment (or a regular expression that reads like one) could hide members: never read as keys.
  if (hasComment(inner)) return { kind: 'not-literal', reason: 'the call holds a comment or a regular expression' };
  const args = splitTop(inner);
  if (client === 'fetch') {
    // The platform `fetch` only: a wrapper (`api.fetch`, `$fetch`) may take the body under
    // another key.
    const receiver = receiverBefore(text, offset);
    const bare = receiver !== undefined && (receiver === '' || PLATFORM_FETCH_RECEIVERS.has(receiver));
    if (!bare) return { kind: 'not-literal', reason: 'the call is a fetch wrapper' };
    // `$fetch` is an ofetch-style client, not the platform `fetch`. ofetch happens to take the
    // body under `body` too, but nothing here PROVES the callee is ofetch rather than a
    // file-local `const $fetch = …`, so its body is not assessed.
    if (callee.trimStart().startsWith('$')) return { kind: 'not-literal', reason: 'the call is an ofetch-style client, whose body key is not proven' };
    if (args.length < 2) return { kind: 'absent' };
    const opts = objectKeys(args[1]);
    if (opts.kind !== 'literal') return { kind: 'not-literal', reason: 'the fetch options are not an object literal' };
    if (opts.keys.some(k => k === 'json' || k === 'data' || k === 'form')) return { kind: 'not-literal', reason: 'the body is passed under another key' };
    if (!opts.keys.includes('body')) return { kind: 'absent' };
    const optsInner = args[1].trim().slice(1, -1);
    const member = splitTop(optsInner).find(m => /^(?:body|'body'|"body")\s*:/.test(m));
    if (!member) return { kind: 'not-literal', reason: 'the body is a shorthand reference' };
    return bodyExpression(member.slice(member.indexOf(':') + 1));
  }
  // `axios.post<Resp>(…)` is the same call: a type argument is not part of the callee's name,
  // and without this an explicitly typed axios call could never have its body read at all.
  // One level of nesting inside the type argument too: `axios.post<Array<string>>(…)`.
  if (client === 'axios' && /\.(?:post|put|patch)\s*(?:<[^<>]*(?:<[^<>]*>[^<>]*)*>)?\s*$/.test(callee)) {
    return args.length < 2 ? { kind: 'absent' } : bodyExpression(args[1]);
  }
  return { kind: 'not-literal', reason: `the body of this ${client} call is not read (fetch, and axios post/put/patch, only)` };
}
