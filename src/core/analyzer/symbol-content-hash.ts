/**
 * Normalized per-symbol content hashes (change: add-symbol-content-hashes).
 *
 * A symbol's hash is taken over the parse tree its extractor already built, never the raw bytes:
 * the pre-order stream of node types, leaf token texts, and open/close markers for every node the
 * symbol's span fully contains. Comments are left out, and whitespace between tokens never enters
 * the stream, so a re-indent, a rewrapped argument list, or a rewritten comment hashes identically.
 * The open/close markers keep the tree SHAPE in the stream, which is what makes this sound for
 * layout-significant languages: moving a Python statement out of an `if` block leaves the tokens
 * alone but changes the nesting, so it changes the hash.
 *
 * The same walk yields a RESIDUAL hash over everything no symbol span contains — imports,
 * module-level statements, class fields, decorators outside a span — and, separately, a LAYOUT: the
 * sequence of symbol spans and residual runs as they occur in the file. The two are kept apart on
 * purpose. If the residual carried a marker per span, adding or deleting one function would move it
 * and every other symbol in the file would read as changed; with the layout beside it, an added
 * symbol is just a new entry, while moving module-level code across a symbol (`main()` before
 * versus after a definition — a real difference in every language that executes a module top to
 * bottom) still shows up. Every non-comment token of the file lands in exactly one of the two, so two
 * revisions whose symbol hashes and residual hash all agree have the same non-comment tree. That is
 * the property a symbol-level changed-set rests on: a change can only hide from the per-symbol
 * hashes by showing up in the residual.
 *
 * Text a node owns but no child covers (a template literal's raw text in some grammars) is hashed
 * too: verbatim inside string-like nodes, where whitespace is content, and whitespace-collapsed
 * elsewhere. Text in comment syntax that changes how the file is built, parsed, or run — a shebang,
 * a Go pragma, a Ruby `frozen_string_literal` magic comment, an encoding cookie, `@ts-expect-error`,
 * `@jsx`, a lint or coverage pragma — is kept as a token rather than dropped; see
 * {@link DIRECTIVE_COMMENT} for the closed list and the limit it names.
 *
 * Hashing discipline matches `decisions/anchor.ts` `hashSpan` (sha256, first 16 hex characters),
 * but the hash is a different one: `hashSpan` is deliberately unnormalized and stays the freshness
 * baseline. Equality is the only comparison made on these hashes. There is no score or threshold.
 *
 * Computed only when a caller asks for it (see {@link withContentHashes}); a normal analyze never
 * pays for the walk.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, type Hash } from 'node:crypto';

/** The minimal parse-tree view the hash walk needs. Real tree-sitter nodes satisfy it. */
export interface HashTreeNode {
  type: string;
  startIndex: number;
  endIndex: number;
  childCount?: number;
  child?(i: number): HashTreeNode | null;
  children?: HashTreeNode[];
}

/** A symbol span to hash: an extracted function node's id and character range. */
export interface HashSpan {
  id: string;
  startIndex: number;
  endIndex: number;
}

/**
 * One top-level import statement, hashed on its own rather than into the residual. An import that is
 * purely ADDED — it takes a name that no other import bound — cannot change what the file's existing
 * symbols do, so hashing imports apart lets an ordinary "new import plus an edited function" diff
 * stay symbol-exact instead of collapsing the whole file. A removed or rewritten import DOES rebind
 * a name the existing symbols may use, and is a module-level change like any other.
 */
export interface ImportStatementHash {
  hash: string;
  /** Identifier texts inside the statement — an over-approximation of what it binds. */
  names: string[];
  /**
   * False when the statement binds nothing nameable, so it cannot be treated as purely additive: a
   * bare side-effect import (`import './polyfill'`), a Go blank import (`import _ "x"`), or a
   * WILDCARD (`from x import *`, `use x::*`, `import java.util.*`, `using namespace x`) — a wildcard
   * binds names this walk cannot enumerate, so it may shadow what the file's other symbols resolve.
   */
  binds: boolean;
}

/** Node types that are a language's import/use statement. */
const IMPORT_TYPE = /^(import|use|using|require)[_a-z]*$|_(import|use|using)_?[a-z]*$/i;

/** Languages whose import statement binds a name taken from the module path itself. */
const PATH_BOUND_IMPORT_LANGUAGES = new Set(['Go']);

/** A text that is exactly one identifier, nothing else. */
const IDENTIFIER_ONLY = /^[\p{L}_$][\p{L}\p{N}_$]*$/u;

/** Why a file's residual hash could not be computed. */
export type ResidualUnavailableReason = 'invalid-span' | 'span-not-contiguous';

/** Per-file result: one hash per symbol (in input order) plus the residual. */
export interface FileContentHashes {
  /** One entry per input span, same order. Ids may repeat when an extractor emits a twin. */
  symbols: Array<{ id: string; hash: string }>;
  /**
   * Hash of every token outside every symbol span: imports, module-level statements, class bodies.
   * It carries no marker for the spans themselves, so adding or removing a symbol leaves it alone.
   */
  residual?: string;
  /** Top-level import statements, hashed individually and excluded from the residual and layout. */
  imports: ImportStatementHash[];
  /**
   * Identifiers named by module-level code OUTSIDE the import statements — the names the file's
   * module level could be binding or handing around (`const h = get;`, a handler table). An
   * import's own names are in {@link ImportStatementHash.names} instead: the statement that binds a
   * name is not evidence that other module-level code uses it. Collected from the walk, so comments
   * and layout never enter it, in every language the walk covers. A string literal whose whole content is an identifier counts: a handler table keyed
   * by name is exactly the binding this evidence exists to catch.
   */
  residualNames: string[];
  /**
   * The file's shape: `T:<n>` for a run of `n` residual tokens, `S:<id>` for a run of one span's
   * tokens, `I:<hash>` for one import statement, in file order. Comparing two revisions' layouts projected onto the symbols they share
   * (dropping the other spans and summing the runs that then adjoin) is what detects a reordering,
   * or module-level code moving across a symbol — `main()` before a definition versus after it,
   * which no token or residual hash can see because the tokens themselves are identical.
   */
  layout: string[];
  /** Set when `residual` is absent. */
  residualUnavailable?: ResidualUnavailableReason;
}

const requested = new AsyncLocalStorage<boolean>();

/**
 * Run `fn` with content hashing switched on for every extraction it awaits. Scoped with
 * `AsyncLocalStorage` rather than a module flag, so a concurrent full build in the same process
 * (the MCP daemon) never starts hashing, and the worker-pool lane never sees it at all.
 */
export function withContentHashes<T>(fn: () => Promise<T>): Promise<T> {
  return requested.run(true, fn);
}

/** True inside {@link withContentHashes}. The extractors check this before walking. */
export function contentHashesRequested(): boolean {
  return requested.getStore() === true;
}

/** Where one extraction's fact skeleton lands; `walks` counts the roots it saw. */
interface SkeletonSink { skeleton?: string; walks: number }

const skeletonSink = new AsyncLocalStorage<SkeletonSink>();

/**
 * Run `fn` (one file's extraction) and return the {@link computeFactSkeleton} of the tree it
 * parsed (change: add-incremental-early-cutoff). The skeleton is `undefined` unless exactly one tree
 * was walked: a script container extracts several lanes, and no single walk describes it. Scoped
 * like {@link withContentHashes}, so a concurrent build in the same process never walks.
 */
export async function withFactSkeleton<T>(fn: () => Promise<T>): Promise<{ value: T; skeleton: string | undefined }> {
  const sink: SkeletonSink = { walks: 0 };
  const value = await skeletonSink.run(sink, fn);
  return { value, skeleton: sink.walks === 1 ? sink.skeleton : undefined };
}

/** Called by every extractor with its parsed root. A no-op outside {@link withFactSkeleton}. */
export function recordFactSkeleton(root: HashTreeNode, content: string): void {
  const sink = skeletonSink.getStore();
  if (!sink) return;
  sink.walks++;
  sink.skeleton = computeFactSkeleton(root, content);
}

function hash16(h: Hash): string {
  return h.digest('hex').slice(0, 16);
}

/** Node types whose uncovered text is content (whitespace included), not layout. */
const STRING_LIKE = /string|template|heredoc|literal|regex|sigil|char|interpolat|raw_text|text/i;

/**
 * Comments that are not comments: text in comment syntax that changes how the file is built, parsed,
 * or run. They are hashed as code. The list is a closed, documented allowlist rather than a guess —
 * an unrecognized directive still hashes away, which is the one disclosed limit of this hash (a
 * language's own directive that is not listed here reads as a comment). Additions are cheap and
 * safe: keeping more text can only ever report a change that did not happen, never hide one.
 */
const DIRECTIVE_COMMENT: readonly RegExp[] = [
  /^#!/,                                              // shebang — chooses the interpreter
  /^\/\/(go:|export\s|extern\s|line\s)/,                // Go pragmas and cgo
  /^(\/\/|#)\s*\+build\b/,                             // legacy Go build tags
  /^\/\/\/\s*</,                                        // TypeScript triple-slash directives
  /@ts-(ignore|expect-error|nocheck|check)\b/,
  /@(jsx|jsxImportSource|jsxRuntime|flow)\b/,
  /eslint-(disable|enable)|^\/[/*]\s*eslint\s/,
  /prettier-ignore|@format\b|@formatter:(on|off)|clang-format (on|off)/,
  /@__PURE__|webpackChunkName|webpackIgnore|vite-ignore|@vite-ignore/,
  /(istanbul|c8|v8|coverage) ignore/,
  /NOLINT|noinspection\b|@SuppressWarnings/,
  /^#\s*(-\*-\s*coding|coding[:=]|encoding[:=])/,       // Python / Ruby encoding cookie
  /^#\s*frozen_string_literal\s*:/,                    // Ruby: literals become frozen
  /^#\s*(type:|noqa|pragma|pylint:|mypy:|ruff:|fmt:|nosec|rubocop:|shellcheck\b)/,
  /^#\s*(warn_indent|encoding)\s*:/,
];

/**
 * More comments that a tool or the run time reads (change: add-behavior-neutral-change-verdict).
 * The symbol content hash keeps these too, because it is the proof behind "this symbol changed only
 * in comments or layout": a comment a linter, type checker, bundler, coverage tool, test runner or
 * license scanner reads is not one. The fact skeleton does not use this list. It answers a
 * different question (what OpenLore's own readers see), and {@link DIRECTIVE_COMMENT} is enough
 * for it. Each rule is one flat alternation with no nested quantifier, so a hostile comment costs
 * linear time.
 */
const TOOL_READ_COMMENT: readonly RegExp[] = [
  /^\/\*line\s/,                                       // Go line directive, block form
  /@(jsxFrag|noflow|deno-types|preserve)\b|\$Flow[A-Z]|^\/\*!/,
  /^\/\*\s*(globals?|exported|jshint|jslint)\s/,
  /\bformat:\s?(on|off)\b|spotless:(on|off)/,
  /[@#]__[A-Z_]+__|webpack[A-Z]|[#@]\s?source(Mapping)?URL=/,
  /codecov ignore|_EXCL_|:nocov:|COVERAGE-O(N|FF)/,
  /NOLINT|nolint|NOSONAR|NOPMD|CHECKSTYLE|ReSharper|nosemgrep|[Ss]uppress|scala(style|fix|fmt)/,
  // The common `<tool>:disable`, `<tool>-ignore`, `<tool>: skip` shape of a lint or format directive.
  /[:-]\s?(disable|enable|ignore|skip)\b|\b(disable|ignore)(_for_file)?[:-]/,
  /[Ff]all[- ]?through|FALL[- ]?THROUGH|falls? ?thr(ough|u)\b/,  // read by -Wimplicit-fallthrough and javac lint
  // Ruby magic comments (also in the `-*- name: value -*-` form) and the Sorbet sigil.
  /frozen_string_literal|shareable_constant_value|warn_indent|^#\s*typed\s*:/,
  /swift-tools-version|sourcery:|^--!/,                // SwiftPM manifest version, Sourcery annotations, Luau directives
  // Python and shell tool directives. Not anchored: `# why  # noqa` is one comment node, and the
  // tools find their directive anywhere in it.
  /#\s*(type:|noqa|pragma|pylint:|mypy:|pyright:|pytype:|ruff:|flake8:|isort:|yapf:|fmt:|nosec|rubocop:|shellcheck\b|cython:|distutils:)/,
  /@(jest|vitest)-environment\b|@(deprecated|internal|generated)\b/,  // read by test runners, declaration emit, and diff checks
  /DO NOT EDIT|Code generated|[Aa]uto-?generated/,     // generated-file markers tools test for
  /SPDX-|[Cc]opyright|COPYRIGHT|[Ll]icen[sc]e|LICEN[SC]E/,  // license headers that compliance tools read
];

/**
 * Comments one language's own tools or run time read, beyond {@link TOOL_READ_COMMENT}. Each is
 * hashed as code. Rust doc comments are `#[doc]` attributes: a derive macro reads them (a CLI's
 * help text) and `cargo test` runs the examples in them. A PHP docblock is returned by reflection
 * (`getDocComment()`), which is how annotation-driven frameworks route and map. A JSDoc type tag in
 * a JavaScript file is that file's type declaration under `checkJs`.
 */
const LANGUAGE_KEPT_COMMENT: Readonly<Record<string, RegExp>> = {
  Rust: /^(\/\/[/!]|\/\*[*!])/,
  // `#[` is an attribute; a grammar that predates attributes reads it as a comment.
  PHP: /^(\/\*\*|#\[)/,
  JavaScript: /@(type|typedef|param|arg|argument|returns?|template|satisfies|callback|overload|enum|import|this|extends|augments|implements)\b/,
};

/**
 * True when every comment of the file is hashed as code: a Go file that imports "C", whose
 * preamble comment is C source that cgo compiles.
 */
function keepsEveryComment(language: string, content: string): boolean {
  return language === 'Go' && content.includes('"C"');
}

function isComment(type: string): boolean {
  return type.toLowerCase().includes('comment');
}

/** A comment the fact skeleton leaves out: any comment that is not a {@link DIRECTIVE_COMMENT}. */
function isDroppedComment(type: string, text: () => string): boolean {
  if (!isComment(type)) return false;
  const body = text().trimStart();
  return !DIRECTIVE_COMMENT.some(rule => rule.test(body));
}

/**
 * A comment whose text can hold code that runs. A grammar ends a line comment at a line feed, and
 * a compiler may end it sooner: at a lone carriage return (Python, Java), at another Unicode line
 * break, at a Java `\\u000a` escape, which is read before comments are. C has the opposite: a
 * backslash at the end of a line (also written `??/`, also before spaces) joins the next line to
 * it, which continues a line comment and can end a block comment. Such a comment is hashed, so it
 * is a change.
 */
const LINE_BREAK_IN_COMMENT = /\r(?!\n)|[\v\f\u0085\u2028\u2029]|\\u|\?\?\/|\\[ \t]*\r?(?:\n|$)/;

/**
 * A comment the symbol content hash leaves out. Stricter than {@link isDroppedComment}: it also
 * keeps {@link TOOL_READ_COMMENT}, the language's own {@link LANGUAGE_KEPT_COMMENT}, and every
 * comment of a file for which `keepAll` is set.
 */
function isNeutralComment(type: string, text: () => string, language: string, keepAll: boolean): boolean {
  if (keepAll || !isDroppedComment(type, text)) return false;
  const full = text();
  // The carriage return of a CRLF line ending is the last character of a line comment.
  if (LINE_BREAK_IN_COMMENT.test(full.endsWith('\r') ? full.slice(0, -1) : full)) return false;
  const body = full.trimStart();
  // PHP ends a line comment at `?>`, also where the grammar does not see it.
  if (language === 'PHP' && !body.startsWith('/*') && body.includes('?>')) return false;
  return !LANGUAGE_KEPT_COMMENT[language]?.test(body) && !TOOL_READ_COMMENT.some(rule => rule.test(body));
}

/**
 * Child count past which a node's child array is read once instead of indexing each child: the
 * binding answers `child(i)` by scanning from the first child, so indexing every child of a node
 * with k children is O(k²) — a binary file's single ERROR node took hours.
 */
const WIDE_NODE_CHILDREN = 64;

function childrenOf(n: HashTreeNode): HashTreeNode[] {
  if (typeof n.childCount === 'number' && typeof n.child === 'function'
    && (n.childCount <= WIDE_NODE_CHILDREN || !n.children)) {
    const out: HashTreeNode[] = [];
    for (let i = 0; i < n.childCount; i++) {
      const c = n.child(i);
      if (c) out.push(c);
    }
    return out;
  }
  return n.children ?? [];
}

/** Length-framed token, so no two different token sequences concatenate to the same bytes. */
function frame(kind: string, a: string, b = ''): string {
  return `${kind}${a.length}:${a}${b.length}:${b}`;
}

interface Frame {
  node: HashTreeNode;
  kids: HashTreeNode[];
  next: number;
  prevEnd: number;
  stringLike: boolean;
  /** Indexes into `spans` that fully contain this node. */
  within: number[];
  /** End of the last child that was hashed, or -1 before the first. Read only for {@link LINE_BREAK_IS_SYNTAX}. */
  keptEnd: number;
}

/**
 * Languages where a line break inside an expression can end the statement, and where the grammar
 * does not reliably say so: Kotlin reads `return a` + newline + `+ b` as two statements, and its
 * grammar parses them as one sum; Scala 2 and Scala 3 disagree on the same text; Swift decides
 * prefix or infix by the whitespace around an operator. For these, whether a line break lies
 * between two tokens of one expression is hashed, so re-wrapping an expression is a change and only
 * re-indenting, blank lines, and comments between statements hash away. Keeping more never hides a
 * change. For every other language the hash follows the grammar's own reading of line breaks.
 */
const LINE_BREAK_IS_SYNTAX = new Set(['Kotlin', 'Scala', 'Swift']);

/**
 * Hash every span over `root`, and the residual. Iterative (never recursive): a deeply nested
 * expression must not overflow the stack. Deterministic: the same tree yields the same hashes.
 */
export function computeFileContentHashes(
  root: HashTreeNode,
  spans: readonly HashSpan[],
  content: string,
  /** Selects the import binding rule and the comments this language's tools read. */
  language = '',
): FileContentHashes {
  const hashers = spans.map(() => createHash('sha256'));
  const residual = createHash('sha256');
  const keepAll = keepsEveryComment(language, content);
  const breakIsSyntax = LINE_BREAK_IS_SYNTAX.has(language);
  let residualUnavailable: ResidualUnavailableReason | undefined;
  if (spans.some(s => !(s.startIndex >= 0 && s.endIndex >= s.startIndex && s.endIndex <= content.length))) {
    residualUnavailable = 'invalid-span';
  }

  // Outermost-first order: earlier start, then the wider span, then id and input position.
  const outerFirst = spans.map((_, i) => i).sort((a, b) =>
    spans[a].startIndex - spans[b].startIndex ||
    spans[b].endIndex - spans[a].endIndex ||
    (spans[a].id < spans[b].id ? -1 : spans[a].id > spans[b].id ? 1 : 0) ||
    a - b);
  const rank = new Array<number>(spans.length);
  outerFirst.forEach((spanIndex, r) => { rank[spanIndex] = r; });
  let cursor = 0;
  let active: number[] = [];

  // Layout: the run structure of the file. `placed` catches a span whose tokens are interleaved with
  // residual tokens, which would make the two signals impossible to compare revision to revision.
  const placed = new Set<number>();
  const layout: string[] = [];
  const residualNames = new Set<string>();

  const containing = (n: HashTreeNode): number[] => {
    while (cursor < outerFirst.length && spans[outerFirst[cursor]].startIndex <= n.startIndex) active.push(outerFirst[cursor++]);
    active = active.filter(i => spans[i].endIndex >= n.startIndex);
    return active.filter(i => spans[i].startIndex <= n.startIndex && n.endIndex <= spans[i].endIndex);
  };

  /** An identifier a module-level token names, or a string literal that is exactly an identifier. */
  const noteResidualName = (type: string, text: string): void => {
    if (IDENTIFIER_ONLY.test(text) && /identifier|name/i.test(type)) { residualNames.add(text); return; }
    if (!/string|literal|char/i.test(type)) return;
    const unquoted = text.replace(/^['"`]|['"`]$/g, '');
    if (IDENTIFIER_ONLY.test(unquoted)) residualNames.add(unquoted);
  };

  const emit = (within: number[], token: string): void => {
    if (within.length === 0) {
      residual.update(token);
      const last = layout[layout.length - 1];
      if (last !== undefined && last.startsWith('T:')) layout[layout.length - 1] = `T:${Number(last.slice(2)) + 1}`;
      else layout.push('T:1');
      return;
    }
    for (const i of within) hashers[i].update(token);
  };

  /** A node fully inside a span whose parent is not: record where that span's run starts. */
  const markRun = (within: number[]): void => {
    const outer = within.reduce((best, i) => (rank[i] < rank[best] ? i : best), within[0]);
    const entry = `S:${spans[outer].id}`;
    if (layout[layout.length - 1] === entry) return;
    if (placed.has(outer)) residualUnavailable ??= 'span-not-contiguous';
    placed.add(outer);
    layout.push(entry);
  };

  const emitGap = (f: Frame, from: number, to: number): void => {
    if (to <= from) return;
    const raw = content.slice(from, to);
    const text = f.stringLike ? raw : raw.replace(/\s+/g, ' ').trim();
    if (text.length > 0) emit(f.within, frame('G', text));
  };

  const imports: ImportStatementHash[] = [];
  /** Hash one import statement on its own; its tokens never reach the residual or the layout. */
  const takeImport = (n: HashTreeNode): void => {
    const h = createHash('sha256');
    const names: string[] = [];
    const statementText = content.slice(n.startIndex, n.endIndex);
    // A wildcard binds names this walk cannot enumerate. `*` in an import statement is a wildcard in
    // every language that has one; C++'s `using namespace` is the same idea spelled without a star.
    // A namespace import (`import * as ns from './x'`) binds exactly one name, `ns` — it is not a
    // wildcard, even though it spells one.
    const namespaceImport = /\*\s*as\s+[\p{L}_$]/u.test(statementText);
    let wildcard = (!namespaceImport && statementText.includes('*')) || /\busing\s+namespace\b/.test(statementText);
    // A blank binding (`import _ "net/http/pprof"`) exists ONLY to run the package's init, and Go's
    // DOT import (`import . "math"`) injects every exported name of the package into file scope —
    // a wildcard by another spelling. Neither binds a name this walk can enumerate.
    let blank = false;
    const stack: HashTreeNode[] = [n];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      const text = content.slice(cur.startIndex, cur.endIndex);
      const comment = isComment(cur.type);
      if (comment && isNeutralComment(cur.type, () => text, language, keepAll)) continue;
      // A kept comment is one token, children and all: see `enter`.
      const kids = comment ? [] : childrenOf(cur);
      if (kids.length === 0) {
        h.update(frame('L', cur.type, text));
        if (/wildcard|asterisk|glob/i.test(cur.type)) wildcard = true;
        if (text === '_') blank = true;
        else if (text === '.' && PATH_BOUND_IMPORT_LANGUAGES.has(language)) wildcard = true;
        else if (/identifier|name/i.test(cur.type) && IDENTIFIER_ONLY.test(text)) names.push(text);
        // Where a language binds an import by its module PATH — Go's `import "net/http"` binds
        // `http` — the string is the binding, and without this the additive-import rule could never
        // fire for that language at all. Elsewhere a bare string import (`import './polyfill'`)
        // binds nothing and only runs code, which must stay a module-level change.
        else if (PATH_BOUND_IMPORT_LANGUAGES.has(language) && /string|literal/i.test(cur.type)) {
          const segment = text.replace(/^['"`]|['"`]$/g, '').split('/').pop() ?? '';
          if (IDENTIFIER_ONLY.test(segment)) names.push(segment);
        }
        continue;
      }
      h.update(frame('(', cur.type));
      for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
    }
    const hash = hash16(h);
    // The statement's PLACE is recorded in the layout: an import that MOVES (across module-level
    // code, or past another import) is a real change, and it would otherwise be hashed nowhere.
    layout.push(`I:${hash}`);
    imports.push({ hash, names: [...new Set(names)].sort(), binds: !wildcard && !blank && names.length > 0 });
  };

  const stack: Frame[] = [];
  const enter = (n: HashTreeNode, parentWithin: number[], parent?: Frame): void => {
    // A dropped comment takes its whole subtree with it (Rust doc comments have children).
    const comment = isComment(n.type);
    if (comment && isNeutralComment(n.type, () => content.slice(n.startIndex, n.endIndex), language, keepAll)) return;
    if (parent) {
      // A line break between this token and the last one hashed, inside one expression (see
      // {@link LINE_BREAK_IS_SYNTAX}). A dropped comment between the two is part of the gap.
      if (breakIsSyntax && parent.keptEnd >= 0 && !parent.stringLike && !STATEMENT_CONTAINER.has(parent.node.type)
          && LINE_BREAK.test(content.slice(parent.keptEnd, n.startIndex))) {
        emit(parent.within, frame('N', ''));
      }
      parent.keptEnd = Math.max(parent.keptEnd, n.endIndex);
    }
    // A kept comment is one token, children and all. Its children are comment nodes too (a Rust doc
    // comment holds its text in a `doc_comment` child), and judged one by one they would be dropped.
    const kids = comment ? [] : childrenOf(n);
    const within = containing(n);
    // A top-level import is hashed on its own (see {@link ImportStatementHash}).
    if (within.length === 0 && parentWithin.length === 0 && stack.length === 1 && IMPORT_TYPE.test(n.type)) {
      takeImport(n);
      return;
    }
    if (within.length > 0 && parentWithin.length === 0) markRun(within);
    if (kids.length === 0) {
      const text = content.slice(n.startIndex, n.endIndex);
      if (within.length === 0) noteResidualName(n.type, text);
      emit(within, frame('L', n.type, text));
      return;
    }
    emit(within, frame('(', n.type));
    stack.push({ node: n, kids, next: 0, prevEnd: n.startIndex, stringLike: STRING_LIKE.test(n.type), within, keptEnd: -1 });
  };

  enter(root, []);
  while (stack.length > 0) {
    const f = stack[stack.length - 1];
    if (f.next < f.kids.length) {
      const child = f.kids[f.next++];
      emitGap(f, f.prevEnd, child.startIndex);
      f.prevEnd = Math.max(f.prevEnd, child.endIndex);
      enter(child, f.within, f);
      continue;
    }
    emitGap(f, f.prevEnd, f.node.endIndex);
    emit(f.within, frame(')', f.node.type));
    stack.pop();
  }

  return {
    symbols: spans.map((s, i) => ({ id: s.id, hash: hash16(hashers[i]) })),
    layout,
    imports,
    residualNames: [...residualNames].sort(),
    ...(residualUnavailable ? { residualUnavailable } : { residual: hash16(residual) }),
  };
}

/**
 * Parents whose children are statements or declarations — a program, a block, a class body. A
 * comment is dropped from the fact skeleton only when it is a child of one of these, so a comment
 * inside an expression (between call arguments, inside a decorator) always stays in the skeleton:
 * a reader that takes "the first argument" or the text of an argument list would see it. A grammar
 * whose container type is missing here only keeps more comments, which never hides a change.
 */
const STATEMENT_CONTAINER = new Set([
  'program', 'module', 'source_file', 'source', 'translation_unit', 'compilation_unit', 'chunk',
  'statements', 'block', 'statement_block', 'compound_statement', 'declaration_list',
  'field_declaration_list', 'class_body', 'enum_body', 'interface_body', 'protocol_body',
  'enum_class_body', 'function_body', 'body_statement', 'do_block', 'template_body', 'do_group',
  'statement_list', 'enum_body_declarations',
]);

/**
 * Bounded whitespace quantifiers that the analyzer's cross-file readers use (`\s{1,80}`,
 * `\s{0,200}`). A line break inside an expression is recorded with the length class of its
 * whitespace, cut at these bounds, so a reader whose match depends on that length sees the same
 * class on both sides. `fact-digest.test.ts` fails when a reader adds a bound not listed here.
 */
export const FACT_SKELETON_WHITESPACE_BOUNDS: readonly number[] = [80, 200];

function whitespaceClass(length: number): number {
  let cls = 0;
  for (const bound of FACT_SKELETON_WHITESPACE_BOUNDS) if (length > bound) cls++;
  return cls;
}

interface SkeletonFrame {
  node: HashTreeNode;
  kids: HashTreeNode[];
  next: number;
  /** End of the last child handled (kept or dropped): where the rest of the current gap starts. */
  prevEnd: number;
  /** Whitespace of the current gap that lies before a dropped comment. */
  pendingGap: string;
  /** The current gap spans a dropped comment or a line break carried up from a child's tail. */
  gapBreaks: boolean;
  stringLike: boolean;
  container: boolean;
}

/** A comment alone at the start or end of its line, so dropping it moves no token onto another line. */
function lineIsolated(content: string, start: number, end: number): boolean {
  let i = start - 1;
  while (i >= 0 && (content[i] === ' ' || content[i] === '\t')) i--;
  if (i < 0 || content[i] === '\n' || content[i] === '\r') return true;
  let j = end;
  while (j < content.length && (content[j] === ' ' || content[j] === '\t')) j++;
  return j >= content.length || content[j] === '\n' || content[j] === '\r';
}

const LINE_BREAK = /[\n\r]/;

/**
 * The fact skeleton of one parsed file (change: add-incremental-early-cutoff): a sha256 over the
 * tree as every reader of the file can see it, leaving out only what no reader depends on.
 *
 * In the stream: every node's type with open and close markers (so a Python statement moved out of
 * a block changes it), every leaf's text verbatim, every comment that is not a dropped one, the
 * text a node owns but no child covers, the exact whitespace between two tokens on one line, and a
 * marker for every line break between two tokens (inside an expression, with the length class of
 * its whitespace — {@link FACT_SKELETON_WHITESPACE_BOUNDS}).
 *
 * Left out: the AMOUNT of whitespace at a line break between two statements (re-indent, blank
 * lines, trailing spaces), the whitespace and dropped comments before the first token and after
 * the last, and the text of a dropped comment: a child of a statement container
 * ({@link STATEMENT_CONTAINER}), alone at the start or end of its line, and not a directive
 * ({@link DIRECTIVE_COMMENT}). So two revisions with equal skeletons have the same tokens, grouped
 * onto lines the same way, in the same tree, and differ only in those comments and in indentation. Positions
 * never enter the stream. Iterative, never recursive.
 */
export function computeFactSkeleton(root: HashTreeNode, content: string): string {
  const walkable = root as HashTreeNode & { walk?: () => SkeletonCursor };
  // tree-sitter's cursor visits the same children in the same order without allocating a node
  // object for each — the walk's dominant cost. The node adapter serves the minimal tree shape.
  const cursor = typeof walkable.walk === 'function' ? walkable.walk() : nodeCursor(root);
  try {
    return skeletonOf(cursor, content);
  } finally {
    // A WASM grammar's cursor holds memory outside the JS heap until it is deleted.
    (cursor as { delete?: () => void }).delete?.();
  }
}

/** The cursor moves the skeleton walk needs (a subset of tree-sitter's `TreeCursor`). */
interface SkeletonCursor {
  readonly nodeType: string;
  readonly startIndex: number;
  readonly endIndex: number;
  gotoFirstChild(): boolean;
  gotoNextSibling(): boolean;
  gotoParent(): boolean;
}

/** A {@link SkeletonCursor} over {@link HashTreeNode}s. Exported for the equivalence test. */
export function nodeCursor(root: HashTreeNode): SkeletonCursor {
  const path: Array<{ node: HashTreeNode; siblings: HashTreeNode[]; index: number }> = [{ node: root, siblings: [root], index: 0 }];
  const top = () => path[path.length - 1];
  return {
    get nodeType() { return top().node.type; },
    get startIndex() { return top().node.startIndex; },
    get endIndex() { return top().node.endIndex; },
    gotoFirstChild() {
      const kids = childrenOf(top().node);
      if (kids.length === 0) return false;
      path.push({ node: kids[0], siblings: kids, index: 0 });
      return true;
    },
    gotoNextSibling() {
      const t = top();
      if (path.length === 1 || t.index + 1 >= t.siblings.length) return false;
      t.index++;
      t.node = t.siblings[t.index];
      return true;
    },
    gotoParent() {
      if (path.length === 1) return false;
      path.pop();
      return true;
    },
  };
}

/** Test hook: the skeleton over an explicit cursor (the node adapter, to compare with `walk()`). */
export function computeFactSkeletonWith(cursor: SkeletonCursor, content: string): string {
  return skeletonOf(cursor, content);
}

function skeletonOf(cursor: SkeletonCursor, content: string): string {
  const h = createHash('sha256');
  // Batched: one hash update per few thousand tokens instead of one per token.
  let parts: string[] = [];
  const out = (token: string): void => {
    parts.push(token);
    if (parts.length >= 4096) { h.update(parts.join('')); parts = []; }
  };
  const stack: SkeletonFrame[] = [];
  /** Nothing has been emitted yet: whitespace and dropped comments before the first token vanish. */
  let atStart = true;

  const flushGap = (f: SkeletonFrame, to: number): void => {
    const raw = f.pendingGap + (to > f.prevEnd ? content.slice(f.prevEnd, to) : '');
    const breaks = f.gapBreaks || LINE_BREAK.test(raw);
    f.pendingGap = '';
    f.gapBreaks = false;
    if (f.stringLike) {
      if (raw.length > 0) out(frame('G', raw));
      return;
    }
    if (/\S/.test(raw)) { out(frame('G', raw)); return; }
    if (atStart) return;
    if (!breaks) { if (raw.length > 0) out(frame('W', raw)); return; }
    out(frame('N', f.container ? '' : String(whitespaceClass(raw.length))));
  };

  /**
   * Handle the node under the cursor as a child of `parent` (or as the root). Returns true when
   * the cursor descended into it (its frame is pushed and the cursor is on its first child).
   */
  const visit = (parent: SkeletonFrame | undefined): boolean => {
    const type = cursor.nodeType;
    const start = cursor.startIndex;
    const end = cursor.endIndex;
    if (parent) {
      if (parent.container && !parent.stringLike && isComment(type)
          && isDroppedComment(type, () => content.slice(start, end)) && lineIsolated(content, start, end)) {
        // Neither the comment's text nor a gap of its own: the whitespace on both sides of it is
        // one gap, which a line break always crosses (that is what `lineIsolated` checked).
        if (start > parent.prevEnd) parent.pendingGap += content.slice(parent.prevEnd, start);
        parent.prevEnd = Math.max(parent.prevEnd, end);
        parent.gapBreaks = true;
        return false;
      }
      flushGap(parent, start);
      parent.prevEnd = Math.max(parent.prevEnd, end);
    }
    if (isComment(type)) {
      // A kept comment is one token, children and all (Rust doc comments have children).
      out(frame('C', type, content.slice(start, end)));
      atStart = false;
      return false;
    }
    if (!cursor.gotoFirstChild()) {
      out(frame('L', type, content.slice(start, end)));
      atStart = false;
      return false;
    }
    out(frame('(', type));
    stack.push({
      node: { type, startIndex: start, endIndex: end }, kids: [], next: 0, prevEnd: start, pendingGap: '',
      gapBreaks: false, stringLike: STRING_LIKE.test(type), container: STATEMENT_CONTAINER.has(type),
    });
    return true;
  };

  /** Close the frame on top of the stack (its children are done). */
  const close = (): void => {
    const f = stack.pop()!;
    const tail = f.pendingGap + (f.node.endIndex > f.prevEnd ? content.slice(f.prevEnd, f.node.endIndex) : '');
    if (f.stringLike || /\S/.test(tail)) {
      flushGap(f, f.node.endIndex);
    } else {
      // Whitespace at the very end of a node belongs to the parent's gap before its next child.
      const parent = stack[stack.length - 1];
      if (parent) {
        parent.pendingGap += tail;
        parent.gapBreaks ||= f.gapBreaks;
      }
    }
    out(frame(')', f.node.type));
  };

  const rootEnd = cursor.endIndex;
  if (visit(undefined)) {
    // The cursor is on the first child of the frame on top of the stack.
    for (;;) {
      if (visit(stack[stack.length - 1])) continue;
      // Done with this node: move to its next sibling, closing finished frames on the way up.
      let advanced = false;
      while (stack.length > 0) {
        if (cursor.gotoNextSibling()) { advanced = true; break; }
        close();
        if (stack.length === 0) break;
        cursor.gotoParent();
      }
      if (!advanced) break;
    }
  }
  // Text after the root (outside every node) is content too, unless it is only whitespace.
  const after = content.slice(rootEnd);
  if (/\S/.test(after)) out(frame('G', after));
  h.update(parts.join(''));
  return h.digest('hex');
}
