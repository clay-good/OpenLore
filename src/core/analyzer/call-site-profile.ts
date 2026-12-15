/**
 * How the repository calls one function (change: add-call-site-usage-profile).
 *
 * `orient` says WHO calls a function. This module says HOW: over the call sites the index resolved
 * precisely, it re-reads each site from the working tree, parses the call expression, and counts
 * four facets — the number of arguments, the option names written at the call, what is done with
 * the result, and whether the call is inside a `try` block.
 *
 * The counts are descriptive. They report what the call sites look like, never what a correct call
 * is, and they raise no finding.
 *
 * Every count is exact or the site is left out and counted in `excluded` with its reason:
 *
 * - A site is read only from a file whose bytes hash to what the index recorded. A file that
 *   changed since the index was built, or that an index without content hashes cannot vouch for,
 *   contributes no shape: the index's line and resolution may no longer describe it.
 * - A site is counted only when the calls named like it that start on its line are exactly as many
 *   as the index recorded there. Anything else is "site not found", never a nearest guess.
 * - Only the confidence tiers a precise verdict may rest on are counted. Synthesized, name-only and
 *   receiver-inferred edges, and sites the resolver refused to bind, are excluded with a count.
 *
 * Work is bounded per request (files, bytes), per function (sites) and per file walk (nodes); every
 * bound that is reached is a counted exclusion, so a short profile never reads as a whole one.
 */

import { createHash } from 'node:crypto';
import { dirname } from 'node:path';
import type Parser from 'tree-sitter';
import type { AmbiguousCallSite, CallEdge, FunctionNode } from './call-graph-types.js';
import { readNamedChildren } from './ast-children.js';
import { getExceptionParser } from './exception-flow.js';
import { parseWithBudget, type BudgetableParser } from './extraction-budget.js';
import { sameNode } from './same-node.js';
import { STYLE_EVIDENCE_FLOOR } from './style-fingerprint.js';
import { isTestFile } from './test-file.js';
import { readFileConfined } from '../../utils/path-confinement.js';

type Node = Parser.SyntaxNode;

/** The languages whose call expressions this module reads. Any other language gets no profile. */
export const CALL_PROFILE_LANGUAGES: ReadonlySet<string> = new Set(['TypeScript', 'JavaScript', 'Python']);

/**
 * The confidence tiers a count may rest on: the cost-1 tiers, the same set `edit-verdict.ts` and
 * `use-compatibility.ts` judge an argument count on. A receiver-inferred or type-inferred edge is
 * strong evidence, and still one inference away from the callee's own name.
 */
const PRECISE_CALL_CONFIDENCES: ReadonlySet<CallEdge['confidence']> = new Set(['import', 're_export', 'same_file', 'self_cls']);

/** Call sites profiled for one function; sites past it are counted as `past-cap`. */
export const MAX_PROFILE_SITES = 200;
/** Files read and parsed in one request, shared by every function it profiles. */
export const MAX_PROFILE_FILES = 40;
/** Bytes read in one request. */
const MAX_PROFILE_BYTES = 1024 * 1024;
/** Bytes read for one file: a generated or minified caller must not take the whole budget. */
const MAX_PROFILE_FILE_BYTES = 256 * 1024;
/**
 * Wall-clock time one request spends reading and parsing. A safety net under the deterministic
 * caps above, for a loaded machine: past it, the files not yet read are counted as `file-unread`.
 */
const MAX_PROFILE_MS = 2_000;
/** Syntax nodes visited by one walk of one file. */
const MAX_WALK_NODES = 100_000;
/** Option names listed in a profile, most frequent first. */
const MAX_PROFILE_OPTIONS = 5;
/** Option names read at one call site. */
const MAX_SITE_OPTIONS = 32;
/** Example call sites listed in a profile. */
export const MAX_PROFILE_EXAMPLES = 3;

export type ResultUse = 'awaited' | 'returned' | 'assigned' | 'discarded' | 'other';

/** Why a call site is not in the counts. */
export type ExclusionReason =
  /** The edge was recovered by a synthesis rule (an event or message hop), not a resolved call. */
  | 'synthesized'
  /** The callee was bound by name alone. */
  | 'name-only'
  /** The callee was bound through an inferred receiver type, or another non-precise tier. */
  | 'inferred'
  /** The resolver refused to bind the site: more than one definition was viable. */
  | 'ambiguous'
  /** The index recorded no line for the site. */
  | 'no-line'
  /** The calling code is in a language this module does not read. */
  | 'other-language'
  /** The calling file changed since the index was built, or the index holds no hash for it. */
  | 'file-changed'
  /** The calling file was not read: unreadable, too large, or past the request's read budget. */
  | 'file-unread'
  /** The calling file did not parse, or the site sits in a syntax error. */
  | 'parse-failed'
  /** The calls on the recorded line do not match what the index recorded there. */
  | 'site-not-found'
  /** Past {@link MAX_PROFILE_SITES}. */
  | 'past-cap';

/** One call site as read from the working tree. */
export interface CallSiteShape {
  file: string;
  line: number;
  isTest: boolean;
  /** Arguments written at the call; undefined when a spread makes the count a lower bound. */
  argCount?: number;
  /** Option names written at the call: object-literal keys (TS/JS), keyword arguments (Python). */
  options: string[];
  /** True when an option could not be listed: an object spread, a computed key, `**kwargs`. */
  optionsOpen: boolean;
  resultUse: ResultUse;
  inTry: boolean;
}

/**
 * The profile as served. Counts are over `sites`, the call sites that were read; `excluded` counts
 * the call sites that are not in them, by reason.
 */
export interface CallProfile {
  /** One line, for a reader that takes nothing else. */
  summary: string;
  /** Call sites read and counted. Every count below is out of this number. */
  sites: number;
  /** Call sites not counted, by {@link ExclusionReason}. */
  excluded?: Record<string, number>;
  /** Sites by number of arguments. Sums to `sites - uncountable`. */
  argCounts?: Record<string, number>;
  /** Sites whose argument count is a lower bound (a spread argument). */
  uncountable?: number;
  /** Sites that write each option name at the call, most frequent first. */
  options?: Record<string, number>;
  /** Sites where an option could not be listed (an object spread, a computed key, `**kwargs`). */
  optionsUncountable?: number;
  /** Sites by what is done with the result. Sums to `sites`. */
  resultUse?: Partial<Record<ResultUse, number>>;
  /** Sites lexically inside a `try` block of the calling function. */
  inTry?: number;
  /** Up to {@link MAX_PROFILE_EXAMPLES} call sites as `file:line`. */
  examples?: string[];
}

export interface CallProfileResult {
  /** Absent below the evidence floor. Without counts when too few sites could be read. */
  profile?: CallProfile;
  /** Every site that was read, in the fixed example order. */
  shapes: CallSiteShape[];
  excluded: Partial<Record<ExclusionReason, number>>;
}

/** What the module needs from the index. `EdgeStore` satisfies it. */
export interface CallProfileSource {
  getCallers(id: string): readonly CallEdge[];
  getNode(id: string): Pick<FunctionNode, 'filePath' | 'language' | 'isTest'> | null | undefined;
  /** The sha256 of the file's bytes when it was indexed; null when the index holds none. */
  getFileHash(filePath: string): string | null;
  /** True when the index marked the file's graph facts as not authoritative. */
  isFileStale?(filePath: string): boolean;
}

export interface CallProfileLimits {
  maxFiles?: number;
  maxBytes?: number;
  maxMs?: number;
}

type FileState =
  | { ok: true; root: Node; language: string }
  | { ok: false; reason: ExclusionReason };

/** A function name as the summary prints it; anything unusual is not echoed. */
function displayName(name: string): string {
  return /^[\w$.#]{1,80}$/.test(name) ? `\`${name}\`` : 'this function';
}

const OPTION_NAME = /^[A-Za-z_$][\w$]{0,39}$/;

/** Screens a name read from source before it is served; a name it changes is not listed. */
type Screen = (text: string) => string;

const USE_WORDS: Record<ResultUse, string> = {
  awaited: 'awaited',
  returned: 'result returned',
  assigned: 'result assigned',
  discarded: 'result discarded',
  other: 'result used inline',
};
const USE_ORDER: readonly ResultUse[] = ['awaited', 'returned', 'assigned', 'discarded', 'other'];

const TS_TRANSPARENT = new Set(['parenthesized_expression', 'non_null_expression', 'as_expression', 'satisfies_expression', 'type_assertion']);
const TS_FUNCTION_BOUNDARY = new Set([
  'function_declaration', 'function_expression', 'function', 'arrow_function', 'method_definition',
  'generator_function', 'generator_function_declaration', 'class_body',
]);
const PY_FUNCTION_BOUNDARY = new Set(['function_definition', 'lambda', 'class_definition']);
const ASSIGN_RIGHT = new Set(['assignment_expression', 'augmented_assignment_expression', 'assignment', 'augmented_assignment']);

/** The field of `parent` whose value the parent passes on: read once per parent, as the binding scans its children for it. */
function valueField(parent: Node): Node | null {
  const t = parent.type;
  const field = t === 'arrow_function' ? 'body' : t === 'variable_declarator' || t === 'named_expression' ? 'value' : ASSIGN_RIGHT.has(t) ? 'right' : undefined;
  return field === undefined ? null : parent.childForFieldName(field);
}

/**
 * How the value of `child` is used, given its parent, the parent's {@link valueField}, and how the
 * parent's own value is used.
 */
function useOfChild(parent: Node, value: Node | null, parentUse: ResultUse, child: Node, python: boolean): ResultUse {
  const t = parent.type;
  if (t === 'parenthesized_expression' || (!python && TS_TRANSPARENT.has(t))) return parentUse;
  if (t === 'await_expression' || t === 'await') return 'awaited';
  if (t === 'return_statement') return 'returned';
  if (t === 'expression_statement') return 'discarded';
  if (t === 'arrow_function') {
    return child.type !== 'statement_block' && sameNode(value, child) ? 'returned' : 'other';
  }
  if (t === 'variable_declarator' || t === 'named_expression') {
    return sameNode(value, child) ? 'assigned' : 'other';
  }
  if (ASSIGN_RIGHT.has(t)) return sameNode(value, child) ? 'assigned' : 'other';
  return 'other';
}

/** The simple name a call is made by, and whether the call is written `await f<T>(x)`. */
function calleeOf(call: Node, python: boolean): { name?: string; awaitedCallee?: boolean } {
  if (python) {
    const fn = call.childForFieldName('function');
    if (fn?.type === 'identifier') return { name: fn.text };
    if (fn?.type === 'attribute') {
      const attr = fn.childForFieldName('attribute');
      return attr?.type === 'identifier' ? { name: attr.text } : {};
    }
    return {};
  }
  if (call.type === 'new_expression') {
    const ctor = call.childForFieldName('constructor');
    return ctor?.type === 'identifier' ? { name: ctor.text } : {};
  }
  let fn = call.childForFieldName('function');
  let awaitedCallee = false;
  // `await f<T>(x)` parses as a call whose callee is `await f`; it is an awaited call.
  if (fn?.type === 'await_expression') {
    fn = fn.namedChildren[0] ?? null;
    awaitedCallee = true;
  }
  if (fn?.type === 'identifier') return { name: fn.text, awaitedCallee };
  if (fn?.type === 'member_expression') {
    const prop = fn.childForFieldName('property');
    return prop?.type === 'property_identifier' ? { name: prop.text, awaitedCallee } : {};
  }
  return {};
}

/** A string literal's content when it is a plain name; undefined otherwise. */
function stringKey(node: Node): string | undefined {
  const text = node.endIndex - node.startIndex <= 48 ? node.text : '';
  const m = /^(['"])([A-Za-z_$][\w$]*)\1$/.exec(text);
  return m?.[2];
}

/** The arguments of one call: their count, the option names written, and what could not be listed. */
function argumentsOf(call: Node, python: boolean, screen: Screen): Pick<CallSiteShape, 'argCount' | 'options' | 'optionsOpen'> | undefined {
  const group = call.childForFieldName('arguments');
  if (!group) {
    // `new Foo` passes nothing. A call with no argument list is not a call this module reads.
    return call.type === 'new_expression' ? { argCount: 0, options: [], optionsOpen: false } : undefined;
  }
  // `f(x for x in xs)`: one argument, a generator.
  if (python && group.type === 'generator_expression') return { argCount: 1, options: [], optionsOpen: false };
  // A tagged template (`f\`...\``) has a template for arguments: not an argument list.
  if (group.type !== (python ? 'argument_list' : 'arguments')) return undefined;

  let count = 0;
  let spread = false;
  let optionsOpen = false;
  const options = new Set<string>();
  const addOption = (name: string | undefined): void => {
    // A name that is not a plain identifier, or that the screen changes, is not echoed.
    if (name !== undefined && OPTION_NAME.test(name) && screen(name) === name && options.size < MAX_SITE_OPTIONS) options.add(name);
    else optionsOpen = true;
  };
  for (const arg of readNamedChildren(group)) {
    if (arg.type === 'comment') continue;
    if (python) {
      if (arg.type === 'list_splat') { spread = true; continue; }
      if (arg.type === 'dictionary_splat') { spread = true; optionsOpen = true; continue; }
      count++;
      if (arg.type === 'keyword_argument') addOption(arg.childForFieldName('name')?.text);
      continue;
    }
    if (arg.type === 'spread_element') { spread = true; continue; }
    count++;
    if (arg.type !== 'object') continue;
    for (const member of readNamedChildren(arg)) {
      if (member.type === 'comment') continue;
      if (member.type === 'shorthand_property_identifier') addOption(member.text);
      else if (member.type === 'pair' || member.type === 'method_definition') {
        const key = member.childForFieldName(member.type === 'pair' ? 'key' : 'name');
        addOption(key?.type === 'property_identifier' ? key.text : key?.type === 'string' ? stringKey(key) : undefined);
      } else optionsOpen = true;
    }
  }
  return { ...(spread ? {} : { argCount: count }), options: [...options].sort(), optionsOpen };
}

interface FoundCall {
  name: string;
  row: number;
  shape: Pick<CallSiteShape, 'argCount' | 'options' | 'optionsOpen' | 'resultUse' | 'inTry'>;
  /** The call sits in a syntax error: its shape is not trusted. */
  broken: boolean;
}

/**
 * Every call that starts on one of `rows` (0-based, sorted), found in ONE top-down walk that
 * carries each node's context down with it. No `.parent` read: the binding re-walks from the root
 * for each one. Returns undefined when the walk passed {@link MAX_WALK_NODES} or `expired` says so.
 */
function callsOnRows(root: Node, rows: readonly number[], python: boolean, screen: Screen, expired: () => boolean): FoundCall[] | undefined {
  const wanted = new Set(rows);
  /** True when some wanted row lies in [start, end]. */
  const spansWanted = (start: number, end: number): boolean => {
    let lo = 0;
    let hi = rows.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (rows[mid] < start) lo = mid + 1;
      else hi = mid;
    }
    return lo < rows.length && rows[lo] <= end;
  };
  const boundary = python ? PY_FUNCTION_BOUNDARY : TS_FUNCTION_BOUNDARY;
  const found: FoundCall[] = [];
  const stack: Array<{ node: Node; use: ResultUse; inTry: boolean; broken: boolean }> = [
    { node: root, use: 'other', inTry: false, broken: false },
  ];
  let visited = 0;
  while (stack.length) {
    const { node, use, inTry, broken } = stack.pop()!;
    if (++visited > MAX_WALK_NODES || (visited % 256 === 0 && expired())) return undefined;
    const type = node.type;
    const startRow = node.startPosition.row;
    const isCall = python ? type === 'call' : type === 'call_expression' || type === 'new_expression';
    if (isCall && wanted.has(startRow)) {
      const callee = calleeOf(node, python);
      if (callee.name !== undefined) {
        // A call whose arguments cannot be read (a tagged template) is still a call of that name
        // on that line: it is kept, unread, so the line's count is over every such call.
        const args = argumentsOf(node, python, screen);
        found.push({
          name: callee.name,
          row: startRow,
          shape: { ...(args ?? { options: [], optionsOpen: false }), resultUse: callee.awaitedCallee ? 'awaited' : use, inTry },
          broken: broken || node.hasError || !args,
        });
      }
    }
    const isBoundary = boundary.has(type);
    const tryBody = type === 'try_statement' ? node.childForFieldName('body') : null;
    const childBroken = broken || node.isError;
    const value = valueField(node);
    for (const child of readNamedChildren(node)) {
      if (!spansWanted(child.startPosition.row, child.endPosition.row)) continue;
      stack.push({
        node: child,
        use: isBoundary && type !== 'arrow_function' ? 'other' : useOfChild(node, value, use, child, python),
        inTry: tryBody && sameNode(tryBody, child) ? true : isBoundary ? false : inTry,
        broken: childBroken,
      });
    }
  }
  return found;
}

/** `n/m` */
const of = (n: number, m: number): string => `${n}/${m}`;

/** The largest entry of a count record; ties go to the first key in `order`. */
function dominant<K extends string>(counts: Partial<Record<K, number>>, order: readonly K[]): [K, number] | undefined {
  let best: [K, number] | undefined;
  for (const k of order) {
    const n = counts[k] ?? 0;
    if (n > 0 && (!best || n > best[1])) best = [k, n];
  }
  return best;
}

/** Production before test, then path, then line: the fixed order of sites and examples. */
function siteOrder(a: { isTest: boolean; file: string; line: number }, b: { isTest: boolean; file: string; line: number }): number {
  return Number(a.isTest) - Number(b.isTest) || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0) || a.line - b.line;
}

/** Up to three examples: production before test, a new directory before a repeated one, then path order. */
export function pickExamples(shapes: readonly CallSiteShape[]): string[] {
  const ordered = [...shapes].sort(siteOrder);
  const picked: CallSiteShape[] = [];
  const dirs = new Set<string>();
  for (const pool of [ordered.filter(s => !s.isTest), ordered.filter(s => s.isTest)]) {
    for (const s of pool) {
      if (picked.length >= MAX_PROFILE_EXAMPLES) break;
      const dir = dirname(s.file);
      if (dirs.has(dir)) continue;
      dirs.add(dir);
      picked.push(s);
    }
    for (const s of pool) {
      if (picked.length >= MAX_PROFILE_EXAMPLES) break;
      if (!picked.includes(s)) picked.push(s);
    }
  }
  return picked.map(s => `${s.file}:${s.line}`);
}

/** Fold the sites that were read into the served profile. */
function foldProfile(
  name: string,
  shapes: readonly CallSiteShape[],
  excluded: Partial<Record<ExclusionReason, number>>,
  floor: number,
): CallProfile {
  const total = shapes.length;
  const excludedTotal = Object.values(excluded).reduce((a, b) => a + (b ?? 0), 0);
  const excludedSorted = Object.fromEntries(Object.entries(excluded).filter(([, n]) => (n ?? 0) > 0).sort(([a], [b]) => a.localeCompare(b))) as Record<string, number>;
  const withExcluded = excludedTotal > 0 ? { excluded: excludedSorted } : {};
  const shown = displayName(name);
  if (total < floor) {
    return {
      summary: `${shown}: call sites not profiled: ${total} of ${total + excludedTotal} could be read, below the floor of ${floor}.`,
      sites: total,
      ...withExcluded,
    };
  }

  const argCounts: Record<string, number> = {};
  let uncountable = 0;
  const optionCounts = new Map<string, number>();
  let optionsUncountable = 0;
  const resultUse: Partial<Record<ResultUse, number>> = {};
  let inTry = 0;
  for (const s of shapes) {
    if (s.argCount === undefined) uncountable++;
    else argCounts[String(s.argCount)] = (argCounts[String(s.argCount)] ?? 0) + 1;
    for (const o of s.options) optionCounts.set(o, (optionCounts.get(o) ?? 0) + 1);
    if (s.optionsOpen) optionsUncountable++;
    resultUse[s.resultUse] = (resultUse[s.resultUse] ?? 0) + 1;
    if (s.inTry) inTry++;
  }
  const options = [...optionCounts]
    .sort(([a, x], [b, y]) => y - x || (a < b ? -1 : 1))
    .slice(0, MAX_PROFILE_OPTIONS);

  const parts: string[] = [`${total} call site${total === 1 ? '' : 's'} read`];
  const use = dominant(resultUse, USE_ORDER);
  if (use) parts.push(`${USE_WORDS[use[0]]} ${of(use[1], total)}`);
  const argKeys = Object.keys(argCounts).sort((a, b) => Number(a) - Number(b));
  const arg = dominant(argCounts, argKeys);
  if (arg) parts.push(`${arg[0]} argument${arg[0] === '1' ? '' : 's'} ${of(arg[1], total)}`);
  if (uncountable > 0) parts.push(`argument count not known (spread) ${of(uncountable, total)}`);
  for (const [o, n] of options.slice(0, 2)) parts.push(`\`${o}\` named ${of(n, total)}`);
  parts.push(`inside \`try\` ${of(inTry, total)}`);
  if (excludedTotal > 0) parts.push(`${excludedTotal} more call site${excludedTotal === 1 ? '' : 's'} not assessed`);

  return {
    summary: `${shown}: ${parts.join('; ')}.`,
    sites: total,
    ...withExcluded,
    argCounts: Object.fromEntries(argKeys.map(k => [k, argCounts[k]])),
    ...(uncountable > 0 ? { uncountable } : {}),
    ...(options.length ? { options: Object.fromEntries(options) } : {}),
    ...(optionsUncountable > 0 ? { optionsUncountable } : {}),
    resultUse: Object.fromEntries(USE_ORDER.filter(k => resultUse[k]).map(k => [k, resultUse[k]])),
    inTry,
    examples: pickExamples(shapes),
  };
}

/**
 * One request's profiling: the read budget and the parsed files are shared by every function the
 * request profiles, so a briefing over several functions reads each calling file once.
 */
export class CallProfileSession {
  private readonly files = new Map<string, FileState>();
  private filesRead = 0;
  private bytesRead = 0;
  private ambiguousByCandidate: Map<string, number> | undefined;
  private ambiguousOpenByName: Map<string, number> | undefined;
  private readonly maxFiles: number;
  private readonly maxBytes: number;
  private readonly maxMs: number;
  /** When the first file was read; the time limit runs from there. */
  private startedAt: number | undefined;

  constructor(
    private readonly root: string,
    private readonly source: CallProfileSource,
    private readonly opts: {
      /** Sites the resolver refused to bind (`SerializedCallGraph.ambiguousSites`). */
      ambiguousSites?: readonly AmbiguousCallSite[];
      /** Screens a name read from source before it is served (`emittedText`). */
      screen?: Screen;
      limits?: CallProfileLimits;
      floor?: number;
    } = {},
  ) {
    this.maxFiles = Math.min(opts.limits?.maxFiles ?? MAX_PROFILE_FILES, MAX_PROFILE_FILES);
    this.maxBytes = Math.min(opts.limits?.maxBytes ?? MAX_PROFILE_BYTES, MAX_PROFILE_BYTES);
    // Not clamped: it is a guard on the clock, and a test of the exact counts must not depend on it.
    this.maxMs = opts.limits?.maxMs ?? MAX_PROFILE_MS;
  }

  /** Sites the resolver refused to bind that name `target` as a candidate, or may (a capped list). */
  private ambiguousFor(target: { id: string; name: string }): number {
    if (!this.ambiguousByCandidate) {
      this.ambiguousByCandidate = new Map();
      this.ambiguousOpenByName = new Map();
      for (const site of this.opts.ambiguousSites ?? []) {
        for (const id of site.candidateIds) this.ambiguousByCandidate.set(id, (this.ambiguousByCandidate.get(id) ?? 0) + 1);
        // A candidate list cut at its cap may hold the target without naming it.
        if (site.candidateCount > site.candidateIds.length) {
          this.ambiguousOpenByName.set(site.calleeName, (this.ambiguousOpenByName.get(site.calleeName) ?? 0) + 1);
        }
      }
    }
    const simple = target.name.split('.').pop() ?? target.name;
    return (this.ambiguousByCandidate.get(target.id) ?? 0) + (this.ambiguousOpenByName!.get(simple) ?? 0);
  }

  /** Read and parse one calling file, once per request; a refusal is remembered too. */
  private async fileState(file: string, language: string): Promise<FileState> {
    const known = this.files.get(file);
    if (known) return known;
    const state = await this.readFile(file, language);
    this.files.set(file, state);
    return state;
  }

  /** Whether the time limit has passed since the first file was read. */
  private expired(): boolean {
    return this.startedAt !== undefined && Date.now() - this.startedAt > this.maxMs;
  }

  private async readFile(file: string, language: string): Promise<FileState> {
    // No hash, no shape: nothing says the index's lines and bindings still describe this file.
    const indexed = this.source.getFileHash(file);
    if (indexed === null || this.source.isFileStale?.(file) === true) return { ok: false, reason: 'file-changed' };
    if (this.filesRead >= this.maxFiles || this.bytesRead >= this.maxBytes) return { ok: false, reason: 'file-unread' };
    this.startedAt ??= Date.now();
    if (this.expired()) return { ok: false, reason: 'file-unread' };
    this.filesRead++;
    let content: string;
    try {
      content = await readFileConfined(this.root, file, MAX_PROFILE_FILE_BYTES);
    } catch {
      return { ok: false, reason: 'file-unread' };
    }
    const bytes = Buffer.from(content, 'utf8');
    this.bytesRead += bytes.byteLength;
    if (createHash('sha256').update(bytes).digest('hex') !== indexed) return { ok: false, reason: 'file-changed' };
    try {
      const parser = await getExceptionParser(language, file);
      if (!parser) return { ok: false, reason: 'parse-failed' };
      const tree = parseWithBudget(parser as unknown as BudgetableParser<Parser.Tree>, content);
      return tree?.rootNode ? { ok: true, root: tree.rootNode, language } : { ok: false, reason: 'parse-failed' };
    } catch {
      return { ok: false, reason: 'parse-failed' };
    }
  }

  /**
   * Profile the call sites of one function.
   *
   * Returns no `profile` when fewer resolved sites exist than the floor: nothing is read then,
   * unless `readBelowFloor` asks for the shapes anyway (a caller that judges each site by itself).
   */
  async profile(
    target: { id: string; name: string },
    options: { readBelowFloor?: boolean } = {},
  ): Promise<CallProfileResult> {
    const floor = this.opts.floor ?? STYLE_EVIDENCE_FLOOR;
    const excluded: Partial<Record<ExclusionReason, number>> = {};
    const exclude = (reason: ExclusionReason, n = 1): void => { if (n > 0) excluded[reason] = (excluded[reason] ?? 0) + n; };

    interface Site { file: string; language: string; line: number; name: string; isTest: boolean }
    const sites: Site[] = [];
    for (const e of this.source.getCallers(target.id)) {
      // Only a call is a call site: a `tested_by` or `references` edge is another relation.
      if (e.kind !== undefined && e.kind !== 'calls') continue;
      if (e.confidence === 'synthesized') { exclude('synthesized'); continue; }
      if (e.confidence === 'name_only') { exclude('name-only'); continue; }
      if (!PRECISE_CALL_CONFIDENCES.has(e.confidence)) { exclude('inferred'); continue; }
      const caller = this.source.getNode(e.callerId);
      if (!caller || typeof caller.filePath !== 'string') { exclude('site-not-found'); continue; }
      if (!CALL_PROFILE_LANGUAGES.has(caller.language)) { exclude('other-language'); continue; }
      if (typeof e.line !== 'number' || !Number.isInteger(e.line) || e.line < 1) { exclude('no-line'); continue; }
      sites.push({
        file: caller.filePath, language: caller.language, line: e.line,
        name: e.calleeName.split('.').pop() ?? e.calleeName,
        isTest: caller.isTest === true || isTestFile(caller.filePath),
      });
    }
    exclude('ambiguous', this.ambiguousFor(target));

    if (sites.length < floor && !options.readBelowFloor) return { shapes: [], excluded };

    sites.sort(siteOrder);
    exclude('past-cap', Math.max(0, sites.length - MAX_PROFILE_SITES));
    const byFile = new Map<string, Site[]>();
    for (const s of sites.slice(0, MAX_PROFILE_SITES)) (byFile.get(s.file) ?? byFile.set(s.file, []).get(s.file)!).push(s);

    const shapes: CallSiteShape[] = [];
    for (const [file, fileSites] of byFile) {
      const state = await this.fileState(file, fileSites[0].language);
      if (!state.ok) { exclude(state.reason, fileSites.length); continue; }
      const python = state.language === 'Python';
      const rows = [...new Set(fileSites.map(s => s.line - 1))].sort((a, b) => a - b);
      const calls = callsOnRows(state.root, rows, python, this.opts.screen ?? (t => t), () => this.expired());
      if (!calls) { exclude(this.expired() ? 'file-unread' : 'parse-failed', fileSites.length); continue; }
      // A site is counted only when the calls of its name that start on its line are exactly as
      // many as the index recorded there: then each recorded site is one of them, whichever.
      const key = (row: number, name: string): string => `${row}\0${name}`;
      const foundAt = new Map<string, FoundCall[]>();
      for (const c of calls) (foundAt.get(key(c.row, c.name)) ?? foundAt.set(key(c.row, c.name), []).get(key(c.row, c.name))!).push(c);
      const recordedAt = new Map<string, Site[]>();
      for (const s of fileSites) (recordedAt.get(key(s.line - 1, s.name)) ?? recordedAt.set(key(s.line - 1, s.name), []).get(key(s.line - 1, s.name))!).push(s);
      for (const [k, recorded] of recordedAt) {
        const found = foundAt.get(k) ?? [];
        if (found.length !== recorded.length) { exclude('site-not-found', recorded.length); continue; }
        if (found.some(c => c.broken)) { exclude('parse-failed', recorded.length); continue; }
        for (let i = 0; i < recorded.length; i++) {
          shapes.push({ file, line: recorded[i].line, isTest: recorded[i].isTest, ...found[i].shape });
        }
      }
    }
    shapes.sort(siteOrder);
    // Below the floor on resolved sites there is no profile at all; at or above it there is one,
    // with counts when enough sites could be read and with only the exclusions when not.
    const profile = sites.length >= floor ? foldProfile(target.name, shapes, excluded, floor) : undefined;
    return { ...(profile ? { profile } : {}), shapes, excluded };
  }
}
