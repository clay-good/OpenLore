/**
 * Log and error message templates (change: add-log-anchor-conclusions).
 *
 * During the Pass-1 walk, each logging call in a closed per-language callee table, and each `throw`
 * / `raise` whose message is a string or template literal, yields a record: the message's ordered
 * CONSTANT parts, its file and lines, and the enclosing symbol. A log line printed at run time then
 * resolves to its emitter by ordered containment of those parts (`services/log-origin.ts`).
 *
 * Every part is a verbatim substring of the source. Anything that is not — an interpolation, an
 * escape sequence, a printf or `str.format` placeholder, a non-literal operand of a concatenation —
 * is a GAP between parts, never part text. That is what keeps a match exact: a gap only ever makes a
 * template less specific, and the read side can re-check every part against the file on disk.
 *
 * A message with no constant part (`logger.info(buildMessage(ctx))`) is counted per file as
 * unmatchable. A language outside {@link LOG_TEMPLATE_LANGUAGES} yields nothing (no records, no
 * count). The walk adds no parse: it runs two queries over the tree the extractor already holds.
 */

import { createHash } from 'node:crypto';
import { checkExtractionBudget } from './extraction-budget.js';

/** The hash a file's templates are bound to: sha256 of its text, as UTF-8. */
export function contentHashOf(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** Languages whose files yield template records. Every other language yields none. */
export const LOG_TEMPLATE_LANGUAGES: ReadonlySet<string> = new Set(['TypeScript', 'JavaScript', 'Python']);

/**
 * Logger receivers, by the last segment of the receiver (`this.logger.error` → `logger`), lower-cased
 * and without leading `_`/`$`. A receiver whose last segment ends in `logger` (`auditLogger`) counts
 * too. A closed table: a custom wrapper is missed until it is added here.
 */
const LOGGER_RECEIVERS: ReadonlySet<string> = new Set([
  'console', 'log', 'logger', 'logging', 'winston', 'pino', 'bunyan', 'consola', 'signale', 'loglevel',
]);

/** Logger methods that take a message. */
const LOGGER_METHODS: ReadonlySet<string> = new Set([
  'error', 'warn', 'warning', 'info', 'debug', 'trace', 'fatal', 'log', 'critical', 'exception', 'verbose', 'notice',
]);

/** Records kept per file; a file past it is marked `truncated` (a generated file, a fixture). */
export const MAX_TEMPLATES_PER_FILE = 2000;
/** Longest part kept; a longer part is cut at this length (its prefix is still a verbatim substring). */
const MAX_PART_CHARS = 200;
/** Parts kept per template; later parts are dropped (fewer parts only make a template less specific). */
const MAX_PARTS = 16;

/** One message template: ordered constant parts, where, and in what. */
export interface LogTemplateRecord {
  /** Ordered constant parts; each is a verbatim substring of the source between `line` and `endLine`. */
  parts: string[];
  line: number;
  endLine: number;
  /** The enclosing function (`Class.method` or `name`); absent at module level. */
  symbol?: string;
  /** A logging call or a thrown/raised error. */
  kind: 'log' | 'throw';
  /** The callee as written, shortened: `logger.error`, `new PaymentError`, `ValueError`. */
  via: string;
}

/** One file's templates, as Pass 1 stores them. */
export interface FileLogTemplates {
  /**
   * sha256 of the text the records were extracted from. A reader states a record only while the
   * file on disk has this hash, so its lines, enclosing symbol, and callee are exactly as recorded.
   */
  contentHash: string;
  records: LogTemplateRecord[];
  /** Messages with no constant part. */
  unmatchable: number;
  /** More than {@link MAX_TEMPLATES_PER_FILE} messages: the rest were not recorded. */
  truncated?: true;
}

/** The node shape this module reads; native tree-sitter nodes satisfy it. */
export interface LogTemplateNode {
  type: string;
  text: string;
  startIndex: number;
  endIndex: number;
  startPosition: { row: number };
  endPosition: { row: number };
  namedChildren: LogTemplateNode[];
  children: LogTemplateNode[];
  childForFieldName(name: string): LogTemplateNode | null;
}
export interface LogTemplateMatch { captures: Array<{ name: string; node: LogTemplateNode }> }

const TS_QUERY = `
(call_expression
  function: (member_expression object: (_) @recv property: (property_identifier) @method)
  arguments: (arguments) @args) @call
(throw_statement) @throw
`;

const PY_QUERY = `
(call
  function: (attribute object: (_) @recv attribute: (identifier) @method)
  arguments: (argument_list) @args) @call
(raise_statement) @throw
`;

/** The query for a language, or undefined for a language outside the table. */
export function logTemplateQueryFor(language: string): string | undefined {
  if (!LOG_TEMPLATE_LANGUAGES.has(language)) return undefined;
  return language === 'Python' ? PY_QUERY : TS_QUERY;
}

/** A gap between constant parts. */
const GAP = Symbol('gap');
type Segment = string | typeof GAP;

/**
 * How a literal's text is split into parts beyond escapes. `printf` names the placeholder syntax
 * the runtime formats, and is set only where it formats: Node's `util.format` and Python `logging`
 * format only when arguments follow the message; Python's `%` operator always does.
 */
interface SplitRules { printf: false | 'node' | 'python'; braces: boolean }

// An escape sequence, consumed whole so no escape character leaks into a part.
const ESCAPE_RE = /\\(?:u\{[0-9a-fA-F]*\}?|u[0-9a-fA-F]{0,4}|U[0-9a-fA-F]{0,8}|x[0-9a-fA-F]{0,2}|N\{[^}]*\}?|[0-7]{1,3}|\r\n|[\s\S])?/g;
// Node `util.format` placeholders: exactly the conversions it formats, `%%` included.
const NODE_PRINTF_RE = /%[sdifjoOc%]/g;
// Python %-format conversions (`logging` and the `%` operator), with key, flags, width, precision.
const PY_PRINTF_RE = /%(?:\([^)%\n]{0,64}\))?[-#0 +]*(?:\d+|\*)?(?:\.(?:\d+|\*))?[hlL]?[diouxXeEfFgGcrsa%]/g;
// A `str.format` field, or a doubled brace (a literal brace in an f-string or a format string).
// One level of nesting covers a nested format spec (`{0:>{1}}`).
const BRACE_RE = /\{\{|\}\}|\{(?:[^{}]|\{[^{}]*\})*\}/g;

function splitText(text: string, rules: SplitRules): Segment[] {
  const out: Segment[] = [];
  const res = [ESCAPE_RE, ...(rules.printf === 'node' ? [NODE_PRINTF_RE] : rules.printf === 'python' ? [PY_PRINTF_RE] : []), ...(rules.braces ? [BRACE_RE] : [])];
  let pieces: Segment[] = [text];
  for (const re of res) {
    const next: Segment[] = [];
    for (const p of pieces) {
      if (p === GAP) { next.push(GAP); continue; }
      let last = 0;
      re.lastIndex = 0;
      for (let m = re.exec(p); m; m = re.exec(p)) {
        if (m[0].length === 0) { re.lastIndex++; continue; }
        next.push(p.slice(last, m.index), GAP);
        last = m.index + m[0].length;
      }
      next.push(p.slice(last));
    }
    pieces = next;
  }
  // A literal newline in the source text ends a part too: a printed line never holds one.
  for (const p of pieces) {
    if (p === GAP) { out.push(GAP); continue; }
    const lines = p.split(/\r?\n/);
    lines.forEach((l, i) => { if (i) out.push(GAP); out.push(l); });
  }
  return out;
}

/** The body of a literal minus the ranges of its interpolation children, as segments. */
function literalBody(node: LogTemplateNode, open: number, close: number, holeTypes: ReadonlySet<string>, rules: SplitRules): Segment[] {
  const text = node.text;
  const end = text.length - close;
  const out: Segment[] = [];
  let pos = open;
  for (const child of node.children) {
    if (!holeTypes.has(child.type)) continue;
    const s = child.startIndex - node.startIndex;
    const e = child.endIndex - node.startIndex;
    if (s < pos || e > end) continue; // not inside the body: unexpected shape, ignored
    out.push(...splitText(text.slice(pos, s), rules), GAP);
    pos = e;
  }
  out.push(...splitText(text.slice(pos, end), rules));
  return out;
}

const TS_HOLES: ReadonlySet<string> = new Set(['template_substitution']);
const PY_HOLES: ReadonlySet<string> = new Set(['interpolation']);

/**
 * The message segments of an expression, or undefined when it is not a string-like expression (a
 * variable, a call, a number). A concatenation counts when at least one operand is a literal.
 */
/** Nesting a message expression may have (a concatenation chain is one level per operand). */
const MAX_MESSAGE_DEPTH = 64;
/** A message nested past {@link MAX_MESSAGE_DEPTH}: counted as unmatchable, never a partial template. */
class MessageTooDeep extends Error {}

function messageSegments(node: LogTemplateNode, language: string, rules: SplitRules, depth = 0): Segment[] | undefined {
  if (depth > MAX_MESSAGE_DEPTH) throw new MessageTooDeep();
  if (language !== 'Python') {
    if (node.type === 'string') return literalBody(node, 1, 1, TS_HOLES, rules);
    if (node.type === 'template_string') return literalBody(node, 1, 1, TS_HOLES, rules);
    if (node.type === 'parenthesized_expression' && node.namedChildren.length === 1) return messageSegments(node.namedChildren[0], language, rules, depth + 1);
    if (node.type === 'binary_expression' && node.childForFieldName('operator')?.type === '+') {
      return concatSegments(node, language, rules, depth + 1);
    }
    return undefined;
  }
  if (node.type === 'string') {
    const start = node.children.find(c => c.type === 'string_start');
    const finish = node.children.find(c => c.type === 'string_end');
    if (!start || !finish) return undefined;
    const isF = /f/i.test(start.text);
    // A doubled brace is a literal brace in an f-string; split there like an escape.
    return literalBody(node, start.text.length, finish.text.length, PY_HOLES, { ...rules, braces: rules.braces || isF });
  }
  if (node.type === 'concatenated_string') {
    const out: Segment[] = [];
    for (const c of node.namedChildren) {
      const s = messageSegments(c, language, rules, depth + 1);
      out.push(GAP, ...(s ?? []));
    }
    return out;
  }
  if (node.type === 'parenthesized_expression' && node.namedChildren.length === 1) return messageSegments(node.namedChildren[0], language, rules, depth + 1);
  if (node.type === 'binary_operator') {
    const op = node.childForFieldName('operator')?.type;
    if (op === '+') return concatSegments(node, language, rules, depth + 1);
    // `"bad %s" % x`: the left literal with printf placeholders as gaps.
    if (op === '%') {
      const left = node.childForFieldName('left');
      const s = left ? messageSegments(left, language, { ...rules, printf: 'python' }, depth + 1) : undefined;
      return s ? [...s, GAP] : undefined;
    }
    return undefined;
  }
  // `"a {} b".format(c)`: the receiver literal with fields as gaps.
  if (node.type === 'call') {
    const fn = node.childForFieldName('function');
    if (fn?.type === 'attribute' && fn.childForFieldName('attribute')?.text === 'format') {
      const obj = fn.childForFieldName('object');
      const s = obj ? messageSegments(obj, language, { ...rules, braces: true }, depth + 1) : undefined;
      return s ? [...s, GAP] : undefined;
    }
  }
  return undefined;
}

function concatSegments(node: LogTemplateNode, language: string, rules: SplitRules, depth: number): Segment[] | undefined {
  const left = node.childForFieldName('left');
  const right = node.childForFieldName('right');
  const l = left ? messageSegments(left, language, rules, depth + 1) : undefined;
  const r = right ? messageSegments(right, language, rules, depth + 1) : undefined;
  if (!l && !r) return undefined;
  return [...(l ?? [GAP]), GAP, ...(r ?? [GAP])];
}

/** Ordered non-blank parts of a segment list, bounded. */
function partsOf(segments: Segment[]): string[] {
  const parts: string[] = [];
  for (const s of segments) {
    if (s === GAP || !s.trim()) continue;
    parts.push(s.length > MAX_PART_CHARS ? s.slice(0, MAX_PART_CHARS) : s);
    if (parts.length >= MAX_PARTS) break;
  }
  return parts;
}

const LEVEL_NAME_RE = /^(['"`])(?:error|warn|warning|info|debug|trace|fatal|verbose|silly|http|notice|critical)\1$/i;

/**
 * The message argument: the first string-like one of the first two, else undefined. A level name
 * first (`logger.log('error', msg)`) is skipped. `rulesFor` gets whether positional arguments follow
 * the message, which decides whether the runtime formats its placeholders.
 */
function messageArgument(args: LogTemplateNode, language: string, rulesFor: (argsFollow: boolean) => SplitRules, levelFirst = false): { segments?: Segment[]; present: boolean } {
  let named = args.namedChildren.filter(c => c.type !== 'comment');
  if (!named.length) return { present: false };
  if (levelFirst && named.length > 1 && LEVEL_NAME_RE.test(named[0].text)) named = named.slice(1);
  try {
    for (let i = 0; i < Math.min(2, named.length); i++) {
      if (!messageSegments(named[i], language, { printf: false, braces: false })) continue;
      const argsFollow = named.slice(i + 1).some(a => a.type !== 'keyword_argument' && a.type !== 'dictionary_splat');
      return { segments: messageSegments(named[i], language, rulesFor(argsFollow)), present: true };
    }
  } catch (error) {
    if (!(error instanceof MessageTooDeep)) throw error;
  }
  return { present: true };
}

function receiverKey(recv: string): string {
  const last = recv.slice(recv.lastIndexOf('.') + 1).replace(/^[_$]+/, '').toLowerCase();
  return last;
}

/** Whether `recv.method(...)` is a logging call per the closed table. */
export function isLoggerCall(recv: string, method: string): boolean {
  if (!LOGGER_METHODS.has(method)) return false;
  const key = receiverKey(recv);
  return LOGGER_RECEIVERS.has(key) || (key.endsWith('logger') && key.length > 'logger'.length);
}

/**
 * Extract the templates of one file from the matches of {@link logTemplateQueryFor}'s query over
 * its tree. `enclosing` names the function holding a position (the walk's own lookup). Undefined
 * for a language outside the table, and when the file has no message at all.
 */
export function extractLogTemplates(
  language: string,
  matches: readonly LogTemplateMatch[],
  enclosing: (startIndex: number) => string | undefined,
  content: string,
): FileLogTemplates | undefined {
  if (!LOG_TEMPLATE_LANGUAGES.has(language)) return undefined;
  const records: LogTemplateRecord[] = [];
  let unmatchable = 0;
  let truncated = false;
  const seen = new Set<number>();
  let visited = 0;
  const add = (site: LogTemplateNode, kind: LogTemplateRecord['kind'], via: string, msg: { segments?: Segment[]; present: boolean }) => {
    if (!msg.present) return;
    const parts = msg.segments ? partsOf(msg.segments) : [];
    if (!parts.length) { unmatchable++; return; }
    if (records.length >= MAX_TEMPLATES_PER_FILE) { truncated = true; return; }
    const symbol = enclosing(site.startIndex)?.replace(/\s+/g, '');
    records.push({
      parts, line: site.startPosition.row + 1, endLine: site.endPosition.row + 1,
      ...(symbol ? { symbol } : {}), kind, via,
    });
  };
  for (const m of matches) {
    if (++visited % 256 === 0) checkExtractionBudget();
    const throwNode = m.captures.find(c => c.name === 'throw')?.node;
    if (throwNode) {
      if (seen.has(throwNode.startIndex)) continue;
      seen.add(throwNode.startIndex);
      const value = throwNode.namedChildren.find(c => c.type !== 'comment');
      if (!value) continue;
      const rules: SplitRules = { printf: false, braces: false };
      // `throw "text"` / `` throw `text ${x}` ``.
      let direct: Segment[] | undefined;
      try { direct = messageSegments(value, language, rules); } catch (error) {
        if (!(error instanceof MessageTooDeep)) throw error;
        add(throwNode, 'throw', 'throw', { present: true });
        continue;
      }
      if (direct && value.type !== 'call') { add(throwNode, 'throw', 'throw', { segments: direct, present: true }); continue; }
      // `throw new E(msg)`, `throw E(msg)`, `raise E(msg)`.
      const isNew = value.type === 'new_expression';
      if (!isNew && value.type !== 'call_expression' && value.type !== 'call') continue; // `throw err`: no message
      const ctor = value.childForFieldName(isNew ? 'constructor' : 'function');
      const args = value.childForFieldName('arguments');
      if (!ctor || !args) continue;
      // One line: a constructor written across lines (`new errors\n  .PaymentError`) is still one name.
      const written = ctor.text.replace(/\s+/g, '');
      const name = written.length > 60 ? `${written.slice(0, 59)}…` : written;
      add(throwNode, 'throw', isNew ? `new ${name}` : name, messageArgument(args, language, () => rules));
      continue;
    }
    const call = m.captures.find(c => c.name === 'call')?.node;
    const recv = m.captures.find(c => c.name === 'recv')?.node;
    const method = m.captures.find(c => c.name === 'method')?.node;
    const args = m.captures.find(c => c.name === 'args')?.node;
    if (!call || !recv || !method || !args) continue;
    if (!isLoggerCall(recv.text, method.text)) continue;
    if (seen.has(call.startIndex)) continue;
    seen.add(call.startIndex);
    // A logger formats printf placeholders (Node `util.format`, Python `logging`) only when arguments
    // follow the message; then they are gaps. With none, a `%` is printed as written.
    const printf = language === 'Python' ? 'python' as const : 'node' as const;
    add(call, 'log', `${receiverKey(recv.text)}.${method.text}`,
      messageArgument(args, language, argsFollow => ({ printf: argsFollow ? printf : false, braces: false }), method.text === 'log'));
  }
  if (!records.length && !unmatchable) return undefined;
  return { contentHash: contentHashOf(content), records, unmatchable, ...(truncated ? { truncated: true as const } : {}) };
}

// ── The persisted report ─────────────────────────────────────────────────────

/** Bump when the shape of {@link LogTemplateReport} changes; a reader refuses another version. */
export const LOG_TEMPLATE_SCHEMA_VERSION = 1;

/** One file's entry in `log-templates.json`. */
export interface LogTemplateFileEntry extends FileLogTemplates { file: string; language: string }

/** `log-templates.json`: every template, by file, in path order. */
export interface LogTemplateReport {
  version: number;
  /** The languages templates are extracted for; other languages are not assessed. */
  languages: string[];
  /** Files of each template language that Pass 1 walked. */
  filesScanned: Record<string, number>;
  files: LogTemplateFileEntry[];
}

/**
 * Roll the per-file templates up into the persisted report, or undefined when Pass 1 walked no
 * file of a template language (then there is nothing to state either way). Path order, so two runs
 * on the same tree write the same bytes.
 */
export function buildLogTemplateReport(
  byFile: ReadonlyMap<string, FileLogTemplates & { language: string }> | undefined,
  filesScanned: Readonly<Record<string, number>> | undefined,
): LogTemplateReport | undefined {
  if (!filesScanned || !Object.keys(filesScanned).length) return undefined;
  const files = [...(byFile ?? new Map()).entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([file, t]) => ({
      file, language: t.language, contentHash: t.contentHash, records: t.records, unmatchable: t.unmatchable,
      ...(t.truncated ? { truncated: true as const } : {}),
    }));
  const scanned: Record<string, number> = {};
  for (const k of Object.keys(filesScanned).sort()) scanned[k] = filesScanned[k];
  return { version: LOG_TEMPLATE_SCHEMA_VERSION, languages: [...LOG_TEMPLATE_LANGUAGES].sort(), filesScanned: scanned, files };
}
