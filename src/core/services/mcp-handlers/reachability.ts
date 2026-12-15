/**
 * Reachability & Dead-Code Analysis (spec-20) — cross-language mark-and-sweep
 * over the unified call graph.
 *
 * "Is this reachable from any entry point?", "what is dead?", and "what becomes
 * dead if I delete X?" — graph reachability questions grep can't answer (it sees
 * text, not reach) and the model burns tokens guessing at. Reachability is forward
 * BFS from roots; candidate-dead is the unreached remainder; "dead if I delete X"
 * is the set reachable only through X.
 *
 * Prior art: knip / ts-prune do mark-and-sweep, but TS/JS-only. This is the
 * cross-language version over the tree-sitter graph (15+ languages).
 *
 * HONEST LIMITS — output is *candidates*, never deletion authority. Callback /
 * event-channel and route→handler dispatch is now PARTIALLY recovered via
 * synthesized edges (single-language, statically-paired registration+dispatch;
 * spec: add-synthesized-dynamic-dispatch-edges), and polymorphic dispatch through
 * inheritance/interfaces is recovered via Class Hierarchy Analysis (name+arity,
 * declared-type-narrowed where the receiver type is statically recoverable; spec:
 * add-type-hierarchy-resolved-dispatch). A symbol reachable only through such an
 * edge is no longer reported as high-confidence dead. What remains a blind spot:
 * reflection, computed/string-built dispatch (`obj[name]()`), cross-language
 * bridges and cross-language polymorphism, DI/plugin registries with no
 * statically-visible binding, contract wiring the projection refused to bind (a
 * gRPC registration or GraphQL resolver map whose implementation could not be
 * pinned — capped below `high` where the refusal names the symbol, its class or
 * its file; a refusal naming none of those, and a registration style the scan
 * does not read at all, remain uncovered), RTA/VTA-level pruning of the CHA
 * name+arity over-approximation, and externally-consumed public exports — these can still
 * produce false "dead" positives. Roots include tests, imported symbols, files a config invokes, and
 * detected framework entries; every candidate carries a confidence level and a
 * reason; nothing is ever auto-deleted. Pass `directResolvedOnly` to ignore
 * synthesized edges and get the strict directly-resolved reachability instead.
 */

import { moduleLiveness } from './module-liveness.js';
import { emittedText, classifyGeneratedFiles, type GeneratedFileFact } from '../generated-file-guard.js';
import { nextConventionRoots, repoStat } from './framework-conventions.js';
import { loadRouteInventoryRoots, routeHandlerReason, type RouteInventoryRoots } from './route-inventory-roots.js';
import { readFile, stat } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { validateDirectory, readCachedContext, diagnoseIndexUnservable } from './utils.js';
import { resolveFederationScope, findCrossRepoConsumersBatch } from '../../federation/resolver.js';
import { loadTraversalIndex } from './traversal.js';
import { assembleBoundary, computeStaleness, edgeBasisWithinSet, withheldOnPartialIndex, type KnownUnknowableCrossing } from './confidence-boundary.js';
import { loadParseHealthReport, parseHealthBoundary } from './parse-health-boundary.js';
import {
  loadDynamicBoundaryReport,
  dynamicBoundaryCrossing,
  buildQualifier,
  qualificationReason,
} from './dynamic-boundary-disclosure.js';
import { isProjectedLanguage } from '../../analyzer/projected-language.js';
import { isContractLanguage } from '../../analyzer/contract/types.js';
import { collectExternalWiring, type ExternalWiringReport, type WiringReceipt } from '../../analyzer/entry-point-adapters.js';
import { readArtifactBytesBounded } from '../../../utils/bounded-artifact-read.js';
import { extractsImports } from '../../analyzer/import-parser.js';
import { findUnexplainedUses, describeUnexplainedUses, isModuleFile, isModuleLocal } from '../unexplained-uses.js';
import { OPENLORE_DIR, OPENLORE_ANALYSIS_SUBDIR, ARTIFACT_DEPENDENCY_GRAPH } from '../../../constants.js';
import { MODULE_CALLER_LANGUAGES, isModuleCaller } from '../../analyzer/call-graph-types.js';
import type { SerializedCallGraph, FunctionNode } from '../../analyzer/call-graph.js';
import { escapeRegExp } from '../../../utils/misc.js';
import { notFoundMessage } from '../../analyzer/skipped-source.js';

export interface FindDeadCodeInput {
  directory: string;
  /** "What becomes dead if I delete this symbol?" — switches to delete-impact mode. */
  ifDeleted?: string;
  /** Limit candidate-dead results (default 100). */
  maxResults?: number;
  /** Only report candidates whose file path contains this substring. */
  filePattern?: string;
  /**
   * Restrict reachability to directly-resolved edges only: synthesized
   * dynamic-dispatch edges are not traversed (spec: add-synthesized-dynamic-dispatch-edges).
   * Trades completeness for certainty — a symbol reachable only through a
   * synthesized edge is then treated as unreached. Default false.
   */
  directResolvedOnly?: boolean;
  /**
   * Opt in to federation scope: a symbol with no consumer in THIS repo may still
   * be live across the fleet. When set, candidates consumed by another indexed
   * repo are pulled out of candidate-dead and reported as live-via-federation.
   * (change: add-multi-repo-federation)
   */
  federation?: boolean;
  /** Restrict the federation scope to these registry repo names (default: all). */
  federationRepos?: string[];
}

type Confidence = 'high' | 'medium' | 'low';

// Languages where export is explicit and dispatch mostly static — deadness is
// more reliable. Dynamic languages (implicit exports, runtime dispatch) cap low.
const STATIC_LANGS = new Set([
  'TypeScript', 'JavaScript', 'Go', 'Rust', 'Java', 'Kotlin', 'C#', 'Swift', 'C++', 'C', 'Scala', 'Dart',
]);
const DYNAMIC_LANGS = new Set(['Python', 'Ruby', 'PHP', 'Lua', 'Elixir', 'Bash']);

/**
 * Repository files some config invokes (change: add-framework-entry-point-adapters), keyed by their
 * repo-relative path. Every function in such a file is a liveness root: the call graph has no node for
 * module-scope code, so what a wired file runs at load time cannot be told apart from its helpers —
 * and the roots doctrine prefers false-live over false-dead.
 */
export async function loadExternalWiring(absDir: string): Promise<{ report: ExternalWiringReport; byFile: Map<string, WiringReceipt[]> }> {
  const report = await collectExternalWiring(absDir)
    .catch((): ExternalWiringReport => ({ wired: [], boundaries: [], boundariesOmitted: 0, manifestsRead: [] }));
  return { report, byFile: new Map(report.wired.map(w => [w.file, w.receipts])) };
}

/** Caveats every conclusion resting on config-wired roots carries. */
export function externalWiringCaveats(report: ExternalWiringReport): string[] {
  const caveats = [
    'Config wiring is read from the package.json of the repository root and of each DECLARED workspace member (bin, main, module, exports, scripts, jest), tsconfig.json files, vitest/vite/jest setup files, and POSIX-shell .github/workflows run steps. A manifest outside the declared workspace set, framework routing conventions, and other config formats are not read, so code wired only there can appear dead.',
  ];
  if (report.wired.length > 0) {
    caveats.push('Every function in a file a config invokes is treated as live, because module-scope code that passes a function as a value (or, outside TypeScript, JavaScript and Python, calls it) makes no call edge; unused helpers in such a file are not flagged.');
  }
  const unresolved = report.boundaries.length + report.boundariesOmitted;
  if (unresolved > 0) {
    caveats.push(`${unresolved} config reference(s) could not be resolved to a repository file (dynamic, unsupported, missing, outside the repository, or an unreadable config; see externalWiring.boundaries) — code they would wire can appear dead.`);
  }
  return caveats;
}

/**
 * Candidates whose line span lies strictly inside a LIVE function's span in the same file, mapped to
 * that function's name (the innermost one). Spans come from the index; no file is read.
 */
function liveEnclosingFunctions(
  candidates: readonly FunctionNode[],
  codeNodes: readonly FunctionNode[],
  live: ReadonlySet<string>,
): Map<string, string> {
  const out = new Map<string, string>();
  const liveByFile = new Map<string, FunctionNode[]>();
  for (const n of codeNodes) {
    if (!live.has(n.id) || n.startLine === undefined) continue;
    (liveByFile.get(n.filePath) ?? liveByFile.set(n.filePath, []).get(n.filePath)!).push(n);
  }
  for (const c of candidates) {
    if (c.startLine === undefined) continue;
    const end = c.endLine ?? c.startLine;
    let best: FunctionNode | undefined;
    for (const f of liveByFile.get(c.filePath) ?? []) {
      const fEnd = f.endLine ?? f.startLine!;
      const inside = f.startLine! <= c.startLine && end <= fEnd && (f.startLine! < c.startLine || end < fEnd);
      if (inside && (!best || f.startLine! >= best.startLine!)) best = f;
    }
    if (best) out.set(c.id, best.className ? `${best.className}.${best.name}` : best.name);
  }
  return out;
}

/** A candidate file larger than this is not scanned for module-scope uses. */
const MODULE_SCOPE_SCAN_MAX_BYTES = 2 * 1024 * 1024;

/**
 * Candidates whose own file names them at MODULE SCOPE — on a line outside every indexed function's
 * line span — mapped to the first such line. Module-level code has no call-graph node, so a
 * top-level `start()` or `process.on('exit', cleanup)` produces no edge, and the candidate looks
 * uncalled. A textual match (a comment, a string) can only LOWER confidence, the sound direction.
 * One read per candidate file; an unreadable or oversized file contributes nothing.
 */
async function namedAtModuleScope(
  absDir: string,
  candidates: readonly FunctionNode[],
  codeNodes: readonly FunctionNode[],
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const byFile = new Map<string, FunctionNode[]>();
  for (const n of candidates) {
    if (!/^[A-Za-z_$][\w$]*$/.test(n.name)) continue;
    (byFile.get(n.filePath) ?? byFile.set(n.filePath, []).get(n.filePath)!).push(n);
  }
  if (byFile.size === 0) return out;
  const spansByFile = new Map<string, Array<[number, number]>>();
  for (const n of codeNodes) {
    if (!byFile.has(n.filePath) || n.startLine === undefined) continue;
    (spansByFile.get(n.filePath) ?? spansByFile.set(n.filePath, []).get(n.filePath)!).push([n.startLine, n.endLine ?? n.startLine]);
  }
  for (const [file, nodes] of byFile) {
    // One bounded read (no stat-then-read race; a symlink, FIFO or oversized file is refused).
    const read = await readArtifactBytesBounded(join(absDir, file), MODULE_SCOPE_SCAN_MAX_BYTES).catch(() => null);
    if (read?.state !== 'ok') continue;
    const text = read.bytes.toString('utf-8');
    const spans = spansByFile.get(file) ?? [];
    const lines = text.split('\n');
    const names = new Set(nodes.map(n => n.name));
    const firstLine = new Map<string, number>();
    for (let i = 0; i < lines.length && firstLine.size < names.size; i++) {
      const line = i + 1;
      if (spans.some(([a, b]) => line >= a && line <= b)) continue;
      for (const match of lines[i].matchAll(/[A-Za-z_$][\w$]*/g)) {
        const name = match[0];
        if (names.has(name) && !firstLine.has(name)) firstLine.set(name, line);
      }
    }
    for (const n of nodes) {
      const line = firstLine.get(n.name);
      if (line !== undefined) out.set(n.id, line);
    }
  }
  return out;
}

/** Languages a `package.json` manifest can wire. */
const MANIFEST_WIRED_LANGS = new Set(['TypeScript', 'JavaScript']);

/**
 * For each JS/TS candidate file: the repo-relative path of its NEAREST enclosing `package.json`, when
 * that manifest was not read for wiring. Absent when the nearest manifest was read, or when there is
 * none. One `stat` per distinct ancestor directory.
 */
export async function unreadEnclosingManifests(
  absDir: string,
  candidates: readonly FunctionNode[],
  report: ExternalWiringReport,
): Promise<Map<string, string>> {
  const read = new Set(report.manifestsRead);
  const nearestByDir = new Map<string, Promise<string | null>>();
  const nearest = (dir: string): Promise<string | null> => {
    let pending = nearestByDir.get(dir);
    if (!pending) {
      pending = (async () => {
        const manifest = dir === '' ? 'package.json' : `${dir}/package.json`;
        try {
          if ((await stat(join(absDir, manifest))).isFile()) return manifest;
        } catch { /* no manifest here */ }
        if (dir === '') return null;
        const slash = dir.lastIndexOf('/');
        return nearest(slash < 0 ? '' : dir.slice(0, slash));
      })();
      nearestByDir.set(dir, pending);
    }
    return pending;
  };
  const out = new Map<string, string>();
  for (const n of candidates) {
    if (!MANIFEST_WIRED_LANGS.has(n.language) || out.has(n.filePath)) continue;
    const file = wiringKey(n.filePath);
    const slash = file.lastIndexOf('/');
    const manifest = await nearest(slash < 0 ? '' : file.slice(0, slash));
    if (manifest && !read.has(manifest)) out.set(n.filePath, manifest);
  }
  return out;
}

/** A path's directory, trailing slash kept, for the one proven class scope. */
function dirOf(filePath: string): string {
  return filePath.slice(0, filePath.lastIndexOf('/') + 1);
}

/** A graph file path in the adapters' repo-relative spelling. */
export function wiringKey(filePath: string): string {
  return filePath.replaceAll('\\', '/').replace(/^\.\//, '');
}

/** A code node we can reason about (not external, not infrastructure, not a module caller). */
function isCodeNode(n: FunctionNode): boolean {
  return !n.isExternal && !isModuleCaller(n) && !isProjectedLanguage(n.language);
}

/**
 * A TypeScript ambient declaration file (change: root-framework-routes).
 *
 * Every function-shaped thing in a `.d.ts` is a BODYLESS type declaration
 * (`public static create(properties?: ITrace): Trace;`) — there is no code there to
 * be dead, so calling it dead is a category error, not a false negative. The
 * extractor still makes a node for it (another agent owns that walk, and the node is
 * useful for signatures and the public surface); this is the narrowest predicate that
 * keeps such a node out of a deadness verdict, and it is deliberately file-shaped
 * rather than body-shaped so it needs nothing the graph does not already carry.
 */
function isAmbientDeclarationFile(filePath: string): boolean {
  return /\.d\.(ts|mts|cts)$/i.test(filePath.replaceAll('\\', '/'));
}

/** A graph file path in the generated-file guard's own key spelling. */
function generatedKey(filePath: string): string {
  return posix.normalize(filePath.replaceAll('\\', '/')).replace(/^\.\/+/, '').replace(/^\/+/, '');
}

/** Distinct candidate files classified against the generated-file guard, at most. */
const MAX_GENERATED_CLASSIFIED = 5_000;

/**
 * Classify the candidates' own files against the generated-file guard (change:
 * root-framework-routes). A generated file's symbols are driven by whatever generated
 * them — protobuf reflection, Go struct embedding, a runtime registry — never by a
 * direct in-repo call, so a `high` verdict over them carries no signal. They stay
 * candidates (that is the honest answer: nothing here proves a caller), but the
 * confidence is capped and the rule that capped it is named.
 */
async function generatedFactsForCandidates(absDir: string, files: readonly string[]): Promise<{
  facts: Map<string, GeneratedFileFact>; boundaries: string[];
}> {
  const distinct = [...new Set(files)].sort();
  const capped = distinct.length > MAX_GENERATED_CLASSIFIED;
  const { facts, boundaries } = await classifyGeneratedFiles(absDir, distinct.slice(0, MAX_GENERATED_CLASSIFIED))
    .catch(() => ({ facts: new Map<string, GeneratedFileFact>(), boundaries: ['The generated-file guard could not run, so a generated file\'s symbols may be rated as if hand-written.'] }));
  if (capped) {
    boundaries.push(`Candidates span ${distinct.length} files; only the first ${MAX_GENERATED_CLASSIFIED} were classified against the generated-file guard, so a generated file past that point may be rated as if hand-written.`);
  }
  return { facts, boundaries };
}

/**
 * Node-ids invoked by something OUTSIDE the call graph — they are liveness roots,
 * not dead code. Always includes cross-language HTTP handlers (`http_endpoint`
 * edges). When `includeSynthesizedRoutes` is set (default reachability, not strict
 * mode), also includes targets of synthesized `route-handler` edges: a framework
 * invokes a route handler regardless of whether its registration site is itself
 * reached, so a top-level/unenclosed route still keeps its handler live.
 */
function externallyInvokedHandlerIds(cg: SerializedCallGraph, includeSynthesizedRoutes = true): Set<string> {
  const ids = new Set<string>();
  for (const e of cg.edges) {
    if (!e.calleeId) continue;
    if (e.confidence === 'http_endpoint') ids.add(e.calleeId);
    // A function a resource deploys (a Lambda handler) is invoked from outside the code (add-iac-deploy-binding).
    else if (e.kind === 'deploys_symbol') ids.add(e.calleeId);
    // A handler that serves a DECLARED operation is invoked by whoever calls that endpoint, in
    // this repository or outside it (change: add-contract-node-projection). The edge runs
    // handler → operation, so the handler is the CALLER side.
    else if (e.kind === 'implements_endpoint') ids.add(e.callerId);
    else if (includeSynthesizedRoutes && e.confidence === 'synthesized' && e.synthesizedBy === 'route-handler') {
      ids.add(e.calleeId);
    }
  }
  return ids;
}

interface DepSignals {
  /** Symbol names imported by name somewhere (`import { X }`). */
  names: Set<string>;
  /** Repo-relative file paths of modules imported anywhere — a broader "module is
   *  used" signal that catches namespace/default/re-export usage named-import
   *  detection misses. A symbol in a consumed module can't be high-confidence dead. */
  files: Set<string>;
  /**
   * Forward import adjacency, repo-relative path → the paths it imports. Used to compute the set of
   * files that can NAME a candidate's module (change: disclose-dynamic-boundary-regions), which is
   * what keeps a dynamic-boundary qualification scoped to the candidate's own reachable
   * neighbourhood instead of the whole repository.
   */
  imports: Map<string, string[]>;
  /**
   * Go names used from another package, as `path\0name`. A Go use names the file that declares it,
   * so it is never matched by bare name (issue #961). Null when the index predates Go imports.
   */
  goUses: Set<string> | null;
}

/** Whether an import names this symbol. */
function isImported(dep: DepSignals | null, n: FunctionNode): boolean {
  if (dep === null) return false;
  return dep.names.has(n.name) || (!n.className && dep.goUses?.has(`${n.filePath}\0${n.name}`) === true);
}

/** Load the cross-file import signals from the dependency graph. */
async function loadDepSignals(absDir: string): Promise<DepSignals | null> {
  try {
    const raw = await readFile(join(absDir, OPENLORE_DIR, OPENLORE_ANALYSIS_SUBDIR, ARTIFACT_DEPENDENCY_GRAPH), 'utf-8');
    const g = JSON.parse(raw) as {
      nodes?: Array<{ id: string; file?: { path?: string } }>;
      edges?: Array<{ source?: string; target?: string; importedNames?: string[]; isCallEdge?: boolean }>;
      goModules?: unknown[];
    };
    const goUses = g.goModules ? new Set<string>() : null;
    const names = new Set<string>();
    const idToPath = new Map((g.nodes ?? []).map(n => [n.id, n.file?.path ?? '']));
    const files = new Set<string>();
    const imports = new Map<string, string[]>();
    for (const e of g.edges ?? []) {
      const path = e.target ? idToPath.get(e.target) : undefined;
      if (goUses && path?.endsWith('.go') && !e.isCallEdge) {
        for (const n of e.importedNames ?? []) goUses.add(`${path}\0${n}`);
      } else {
        for (const n of e.importedNames ?? []) names.add(n);
        if (path) files.add(path);
      }
      const from = e.source ? idToPath.get(e.source) : undefined;
      if (from && path) {
        const list = imports.get(from);
        if (list) list.push(path);
        else imports.set(from, [path]);
      }
    }
    return { names, files, imports, goUses };
  } catch {
    return null;
  }
}

/** A candidate's module is imported somewhere → tolerant path match against the dep-graph file set. */
function fileImported(filePath: string, importedFiles: Set<string>): boolean {
  if (importedFiles.has(filePath)) return true;
  const a = filePath.replace(/^\/+/, '');
  for (const f of importedFiles) {
    const b = f.replace(/^\/+/, '');
    if (a === b || a.endsWith('/' + b) || b.endsWith('/' + a)) return true;
  }
  return false;
}

/**
 * What a contract registration or resolver map NAMED and the projection REFUSED to bind
 * (change: cap-unbound-contract-handler-confidence).
 *
 * A handler bound to a declared operation is a liveness root; a refused binding roots nothing. So a
 * gRPC `RegisterOrderServiceServer` call or a GraphQL resolver map can name a function literally
 * and that function still reach no root — it looks dead while its wiring is sitting in the source.
 * `find_dead_code` reads this to keep such a symbol out of its HIGH-confidence verdicts, exactly as
 * it does for a node named by an unresolved-ambiguous call site.
 *
 * The buckets, and the bucket RULE, belong to the producer ({@link unboundHandlerNames}): they are
 * computed over the COMPLETE refusal list, because `unresolvedRegistrations.items` is bounded for a
 * READER and a reader's cap must not decide a correctness question. An artifact written before that
 * field existed is read back from the bounded items instead, and then — and only then — the missing
 * remainder forces a repository-wide ceiling: `legacyTruncated` counts the refusals whose names the
 * artifact cannot carry, and no candidate in such a repository is rated high-confidence dead.
 *
 * OpenAPI `unresolvedBindings` are NOT read here: that disclosure names no symbol (the one name on
 * a route, `handlerName`, substitutes the placeholders `handler`/`unknown` when extraction fails,
 * so it cannot ground a symbol match). They stay disclosed in `contractRootsNotAssessed`.
 */
export interface UnboundContractScope {
  symbols: Set<string>;
  /** Class name → the ONE directory it may live in, or `undefined` where no scope is proven. */
  classes: Map<string, string | undefined>;
  files: Set<string>;
  /** Distinct names a FRESH artifact dropped at its own cap; disclosed, not a ceiling trigger. */
  namesOmitted: number;
  /** Refusals a LEGACY (or truncated-items) artifact cannot name. Forces the ceiling. */
  legacyTruncated: number;
}

export function unboundContractSymbols(cg: SerializedCallGraph): UnboundContractScope {
  const symbols = new Set<string>();
  const classes = new Map<string, string | undefined>();
  const files = new Set<string>();
  const complete = cg.contracts?.unboundHandlerNames;
  if (complete) {
    for (const name of complete.symbols ?? []) if (typeof name === 'string') symbols.add(name);
    for (const c of complete.classes ?? []) if (c && typeof c.name === 'string') classes.set(c.name, c.dir);
    for (const f of complete.files ?? []) if (typeof f === 'string') files.add(wiringKey(f));
    const omitted = Number(complete.truncated);
    return { symbols, classes, files, namesOmitted: Number.isFinite(omitted) && omitted > 0 ? omitted : 0, legacyTruncated: 0 };
  }
  // Legacy artifact: the bounded items are all there is. Apply the SAME bucket rule by hand — a
  // refusal that names no function and is not a `not-literal` implementation argument buckets
  // nothing — and count what the bound hid, which the ceiling then answers for.
  let legacyTruncated = 0;
  const lists = [cg.contracts?.unresolvedRegistrations, cg.contracts?.unresolvedResolvers];
  for (const list of lists) {
    if (!list || typeof list !== 'object') continue;
    const items = Array.isArray(list.items) ? list.items : [];
    const total = Number(list.total);
    legacyTruncated += Number.isFinite(total) ? Math.max(0, total - items.length) : 0;
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      const row = item as { symbol?: unknown; symbols?: unknown; className?: unknown; classDir?: unknown; file?: unknown; reason?: unknown };
      let named = false;
      const syms = [...(typeof row.symbol === 'string' ? [row.symbol] : []), ...(Array.isArray(row.symbols) ? row.symbols : [])];
      for (const sym of syms) if (typeof sym === 'string') { symbols.add(sym); named = true; }
      if (typeof row.className === 'string') {
        named = true;
        classes.set(row.className, typeof row.classDir === 'string' ? row.classDir : undefined);
      }
      if (!named && row.reason === 'not-literal' && typeof row.file === 'string') files.add(wiringKey(row.file));
    }
  }
  return { symbols, classes, files, namesOmitted: 0, legacyTruncated };
}

/**
 * Why a Python function is called without its name in source, or null (change:
 * record-every-call-site, which made private names nodes):
 *   - a dunder method the language calls (`__eq__`, `__call__`, `__init__`);
 *   - a name-mangled method (`__hidden` in a class), written `_Class__hidden` outside its class;
 *   - a single-underscore hook a tool calls by convention (`_repr_html_`, `_missing_`).
 */
export function implicitCallReason(node: FunctionNode): string | null {
  if (node.language !== 'Python') return null;
  if (/^__\w+__$/.test(node.name)) return `a Python method the language calls implicitly ("${node.name}"), so no call to it appears in source`;
  if (node.className && /^__\w*[^_\W]_?$/.test(node.name)) {
    return `Python mangles "${node.name}" to "_${node.className.replace(/^_+/, '')}${node.name}" outside its class, so a call by that spelling is not found by name`;
  }
  if (/^_[^_\W](?:\w*[^_\W])?_$/.test(node.name)) return `"${node.name}" is a hook name that tools call by convention (as IPython calls \`_repr_html_\`), so no call to it appears in source`;
  return null;
}

/** Words in a class header that are not base names. */
const HEADER_MODIFIERS = /^(?:public|private|protected|internal|virtual|open|final|sealed|abstract|override|readonly|static|const|mut|unsafe|dyn)$/;

/**
 * The bases a class header names in source (change: fix-unproven-absence-verdicts). Class
 * extraction keeps only bare names, so `extends React.Component<P>`, Python `class W(lib.Widget)`,
 * C# `: System.IDisposable` and Kotlin `: java.lang.Runnable` leave no parent in the index. Every
 * header of the class is read (C# partial classes, Swift extensions), at nesting depth 0 only, so a
 * `{` or `:` inside type parameters or a primary constructor does not end or split it. Handles
 * `extends`, `implements`, `with` (Scala, Dart), `:` (C#, Kotlin, Swift, C++), Ruby `<`, and Python
 * parentheses. Empty when no header is found.
 */
export function classHeaderBases(text: string, language: string, className: string): string[] {
  const name = escapeRegExp(className);
  const flat = (s: string): string => { let t = s; for (let prev = ''; prev !== t;) { prev = t; t = t.replace(/<[^<>]*>|\[[^[\]]*\]/g, ''); } return t; };
  const list = (s: string): string[] => flat(s).split(',').map(b => b.trim()).filter(Boolean);
  if (language === 'Python') {
    const m = new RegExp(`^[ \\t]*class[ \\t]+${name}[ \\t]*\\(([^)]{0,2000})\\)[ \\t]*:`, 'm').exec(text);
    return m ? list(m[1]).filter(b => !b.includes('=')) : [];
  }
  if (language === 'Ruby') {
    const m = new RegExp(`^[ \\t]*class[ \\t]+${name}[ \\t]*<[ \\t]*([\\w:]+)`, 'm').exec(text);
    return m ? [m[1]] : [];
  }
  const out: string[] = [];
  const header = new RegExp(`\\b(?:class|struct|interface|record|object|trait|enum|extension)[ \\t\\r\\n]+${name}\\b`, 'g');
  for (let m = header.exec(text); m; m = header.exec(text)) {
    // The heritage, at depth 0: nested `<…>`, `(…)` and `[…]` are dropped, and it ends at a `{` or
    // `;` at depth 0. Bounded, so no input makes it slow.
    let depth = 0;
    let top = '';
    const end = Math.min(text.length, header.lastIndex + 2000);
    let i = header.lastIndex;
    for (; i < end; i++) {
      const c = text[i];
      if (c === '<' || c === '(' || c === '[') depth++;
      else if ((c === '>' && text[i - 1] !== '=' && text[i - 1] !== '-') || c === ')' || c === ']') depth = Math.max(0, depth - 1);
      else if (depth === 0 && (c === '{' || c === ';')) break;
      else if (depth === 0) top += c;
    }
    if (i === end && end < text.length) continue; // no end of header in reach: not a declaration
    const heritage = top.replace(/\bwhere\b[\s\S]*$/, ''); // C#/Rust/Swift generic constraints
    const start = heritage.search(/\b(?:extends|implements|with)\b|(?<!:):(?!:)/);
    if (start < 0) continue;
    for (const part of heritage.slice(start).split(/\b(?:extends|implements|with)\b|(?<!:):(?!:)|,/)) {
      const word = part.trim().split(/\s+/).find(w => !HEADER_MODIFIERS.test(w));
      const base = word?.match(/^[A-Za-z_$\\][\w$.\\]*(?:::[\w$]+)*/)?.[0];
      if (base) out.push(base);
    }
  }
  return [...new Set(out)];
}

/**
 * Rust source with comments, string bodies and character literals blanked: same length, same line
 * breaks. Lifetimes (`'a`) are code. Bounded by the text: one pass, no regex over the content.
 */
export function maskRust(text: string): string {
  const out = text.split('');
  const blank = (from: number, to: number) => { for (let k = from; k < to && k < out.length; k++) if (out[k] !== '\n') out[k] = ' '; };
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '/' && text[i + 1] === '/') { const e = text.indexOf('\n', i); const stop = e === -1 ? text.length : e; blank(i, stop); i = stop; continue; }
    if (c === '/' && text[i + 1] === '*') {
      let depth = 1; let j = i + 2;
      while (j < text.length && depth > 0) { if (text[j] === '/' && text[j + 1] === '*') { depth++; j += 2; } else if (text[j] === '*' && text[j + 1] === '/') { depth--; j += 2; } else j++; }
      blank(i, j); i = j; continue;
    }
    const raw = (c === 'r' || c === 'b') && !/[\w]/.test(text[i - 1] ?? '') ? /^b?r(#*)"/.exec(text.slice(i, i + 260)) : null;
    if (raw) {
      const close = `"${raw[1]}`;
      const e = text.indexOf(close, i + raw[0].length);
      const stop = e === -1 ? text.length : e + close.length;
      blank(i + raw[0].length, stop - close.length); i = stop; continue;
    }
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      blank(i + 1, j); i = j + 1; continue;
    }
    if (c === "'") {
      const lit = /^'(?:\\(?:u\{[0-9a-fA-F]{1,6}\}|x[0-9a-fA-F]{2}|.)|[^'\\\n])'/.exec(text.slice(i, i + 12));
      if (lit) { blank(i + 1, i + lit[0].length - 1); i += lit[0].length; continue; }
    }
    i++;
  }
  return out.join('');
}

/**
 * The trait a Rust method implements, from the `impl Trait for Type` block that encloses it, or
 * null for an inherent `impl Type` block or none (change: fix-unproven-absence-verdicts). A trait's
 * methods are called through the trait (`Drop`, `Display`, `Iterator`), often by code outside the
 * index. The enclosing block is found by brace depth over the masked text, so an `impl … {` in a
 * comment or string, or a `;` inside the header's types (`[u8; 32]`), cannot misplace it.
 */
export function rustImplTrait(text: string, startIndex: number, masked = maskRust(text)): string | null {
  let depth = 0;
  let brace = -1;
  for (let i = Math.min(startIndex, masked.length) - 1; i >= 0; i--) {
    const c = masked[i];
    if (c === '}') depth++;
    else if (c === '{') { if (depth === 0) { brace = i; break; } depth--; }
  }
  if (brace < 0) return null;
  const from = Math.max(0, brace - 2000);
  const before = masked.slice(from, brace);
  const at = Math.max(before.lastIndexOf('}'), before.lastIndexOf('{'));
  const head = before.slice(at + 1);
  const implAt = head.search(/\bimpl\b/);
  if (implAt < 0) return null;
  const header = text.slice(from + at + 1 + implAt, brace);
  const forType = /^impl\s*(?:<[\s\S]*?>)?\s*!?((?:::)?[\w]+(?:::[\w]+)*)\s*(?:<[\s\S]*?>)?\s+for\s/.exec(header);
  return forType ? forType[1] : null;
}

/**
 * Names a file imports from outside the repository's own modules, with where from (change:
 * fix-unproven-absence-verdicts). A base imported this way is outside the index unless an indexed
 * class of that name sits at that module path, even when another class has its name.
 *   - TypeScript/JavaScript: a bare specifier (not `./`, `../`, `/`, `~/`, `@/` or `#`) is a package.
 *   - Python `from a.b import Y`, Java/Kotlin/Scala/Groovy `import a.b.Y`, PHP `use A\B\Y`: the
 *     module path, checked against the indexed class's file. Relative Python imports are local.
 */
export function packageImports(text: string, language = 'TypeScript'): Map<string, 'package' | string[]> {
  const out = new Map<string, 'package' | string[]>();
  if (language === 'TypeScript' || language === 'JavaScript') {
    const bare = (spec: string) => !/^(?:\.|\/|~\/|@\/|#)/.test(spec);
    const add = (bindings: string) => {
      const names = bindings.replace(/\*\s*as\s+/g, '').replace(/\b[\w$]+\s+as\s+/g, '').match(/[A-Za-z_$][\w$]*/g) ?? [];
      for (const w of names) if (w !== 'type') out.set(w, 'package');
    };
    for (const m of text.matchAll(/^[ \t]*import\s+([^;'"]{0,1000}?)\s+from\s+['"]([^'"\n]+)['"]/gm)) if (bare(m[2])) add(m[1]);
    for (const m of text.matchAll(/\b(?:const|let|var)\s+([^=;]{1,500}?)\s*=\s*require\(\s*['"]([^'"\n]+)['"]\s*\)/g)) if (bare(m[2])) add(m[1]);
  } else if (language === 'Python') {
    for (const m of text.matchAll(/^[ \t]*from[ \t]+([\w.]+)[ \t]+import[ \t]+(\([^)]{0,2000}\)|[^\n#]{1,1000})/gm)) {
      if (m[1].startsWith('.')) continue;
      for (const item of m[2].replace(/[()]/g, '').split(',')) {
        const [orig, alias] = item.trim().split(/\s+as\s+/);
        if (orig && /^\w+$/.test(orig)) out.set((alias ?? orig).trim(), m[1].split('.'));
      }
    }
  } else if (['Java', 'Kotlin', 'Scala', 'Groovy'].includes(language)) {
    for (const m of text.matchAll(/^[ \t]*import[ \t]+(?:static[ \t]+)?([\w.]+)\.(\w+)(?:[ \t]+as[ \t]+(\w+))?[ \t]*;?[ \t]*$/gm)) {
      out.set(m[3] ?? m[2], [...m[1].split('.'), m[2]]);
    }
  } else if (language === 'PHP') {
    for (const m of text.matchAll(/^[ \t]*use[ \t]+\\?([\w\\]+?)(?:[ \t]+as[ \t]+(\w+))?[ \t]*;/gm)) {
      const segs = m[1].split('\\');
      out.set(m[2] ?? segs[segs.length - 1], segs);
    }
  }
  return out;
}

/** Whether an indexed class's file sits at an imported module path (its last two segments). */
function atModulePath(filePath: string, segs: readonly string[]): boolean {
  const noExt = `/${filePath.replace(/\.[^./]+$/, '').replace(/\/__init__$/, '')}`;
  const tail = `/${segs.slice(-2).join('/')}`;
  return noExt.endsWith(tail) || `${noExt}/`.includes(`${tail}/`);
}

/**
 * Bases that define no method a subclass could override and a caller reach through: Python's
 * `object` (its methods are dunders, handled on their own), and the typing markers.
 */
const INERT_BASES = new Map<string, ReadonlySet<string>>([
  ['Python', new Set(['object', 'ABC', 'Generic', 'Protocol'])],
]);

/**
 * The first type outside the index that `node`'s class extends or implements, directly or through
 * classes in the index, or null (change: fix-unproven-absence-verdicts). A method of such a class
 * may override or implement a method of that type, and then code outside the index (a library, a
 * framework) calls it with no edge in the graph. Which methods the outside type declares is not
 * known, so every method but a constructor counts. A base counts as outside the index when it is
 * qualified (`React.Component`, `lib.Widget`: the index keeps class names bare, so a match by name
 * could be a different class), when the class's file imports it from a package, or when no class
 * of that name is indexed. `read` returns a file's text, for the class headers (see
 * {@link classHeaderBases}) and imports; without it only the index's bare names are used.
 */
export async function externalBaseOf(
  cg: SerializedCallGraph,
  node: FunctionNode,
  read: (filePath: string) => Promise<string | null> | string | null = () => null,
): Promise<string | { unread: string } | null> {
  if (!node.className || node.name === 'constructor' || node.name === '__init__') return null;
  const classes = (cg.classes ?? []).filter(c => !c.isModule);
  const own = classes.filter(c => c.name === node.className && (c.filePath === node.filePath || c.methodIds.includes(node.id)));
  if (own.length === 0) return null;
  const inert = INERT_BASES.get(node.language) ?? new Set<string>();
  const seen = new Set(own.map(c => c.id));
  const queue = [...own];
  while (queue.length > 0) {
    const cls = queue.shift()!;
    const text = await read(cls.filePath);
    // A class file that cannot be read hides its header: its bases are unknown, not absent.
    if (text === null) return { unread: cls.filePath };
    const imported = text ? packageImports(text, cls.language) : new Map<string, 'package' | string[]>();
    for (const raw of new Set([...cls.parentClasses, ...cls.interfaces, ...(text ? classHeaderBases(text, cls.language, cls.name) : [])])) {
      if (raw.includes('=')) continue; // a Python keyword argument (`metaclass=…`) is not a base
      const base = raw.replace(/<.*$|\[.*$|\(.*$/s, '').trim();
      if (!base || inert.has(base)) continue;
      if (/\.|::|\\/.test(base)) return base;
      const from = imported.get(base);
      if (from === 'package') return base;
      const inIndex = classes.filter(c => c.name === base && (!from || atModulePath(c.filePath, from)));
      if (inIndex.length === 0) return base;
      for (const c of inIndex) if (!seen.has(c.id)) { seen.add(c.id); queue.push(c); }
    }
  }
  return null;
}

/**
 * Why code outside the index may call each method, as a clause per node id, for the methods where
 * it may (change: fix-unproven-absence-verdicts): its class extends or implements a type outside
 * the index ({@link externalBaseOf}); it sits in a Rust `impl Trait for Type` block; or it is an
 * exported Go method, which may satisfy an interface outside the index, since Go interfaces are
 * satisfied implicitly. Each file is read once (bounded, no symlinks); one that cannot be read falls
 * back to the index's bare names.
 */
export async function externalBasesFor(absDir: string, cg: SerializedCallGraph, nodes: readonly FunctionNode[], read = boundedReader(absDir)): Promise<Map<string, string>> {
  const masks = new Map<string, string>();
  const traits = new Set((cg.classes ?? []).map(c => c.name));
  const out = new Map<string, string>();
  for (const n of nodes) {
    if (n.isExternal) continue;
    if (n.language === 'Go' && n.className && /^[A-Z]/.test(n.name)) {
      out.set(n.id, 'an exported Go method, which may satisfy an interface outside the index (Go interfaces are satisfied implicitly)');
      continue;
    }
    if (n.language === 'Rust') {
      const text = await read(n.filePath);
      if (text === null) {
        out.set(n.id, `a Rust method in ${n.filePath}, which could not be read (${UNREAD_LIMIT}) to check whether it implements a trait`);
        continue;
      }
      if (!masks.has(n.filePath)) masks.set(n.filePath, maskRust(text));
      const trait = rustImplTrait(text, n.startIndex, masks.get(n.filePath));
      if (trait && (trait.includes('::') || !traits.has(trait))) {
        out.set(n.id, `a method of an \`impl ${trait} for …\` block, and ${trait} is a trait outside the index`);
        continue;
      }
    }
    // A JavaScript `#name` method cannot be reached from outside its class body. A `private` keyword
    // proves nothing: frameworks call private members by reflection (Unity `Update`, Java
    // `readObject`), so it keeps the hedge.
    if (n.className && JS_LIKE_FILE.test(n.filePath) && n.name.startsWith('#')) continue;
    const base = await externalBaseOf(cg, n, read);
    if (typeof base === 'string') out.set(n.id, `a method of a class that extends or implements ${base}, a type outside the index`);
    else if (base) out.set(n.id, `a method of a class in ${base.unread}, which could not be read (${UNREAD_LIMIT}) to check its bases`);
  }
  return out;
}

const JS_LIKE_FILE = /\.(?:[cm]?[jt]sx?)$/;
/** The file pattern where each name is the constructor, named for the language, not the class. */
const CONSTRUCTOR_FILES: Record<string, RegExp> = { constructor: JS_LIKE_FILE, __construct: /\.php$/, initialize: /\.rb$/ };
const isConstructor = (n: FunctionNode): boolean =>
  Object.hasOwn(CONSTRUCTOR_FILES, n.name) && CONSTRUCTOR_FILES[n.name].test(n.filePath);
const WORD_NAME = /^[A-Za-z_$][\w$]*$/;

/** Why a file is not read for the implicit-call checks. */
const UNREAD_LIMIT = `over ${MODULE_SCOPE_SCAN_MAX_BYTES / (1024 * 1024)} MiB, a link, or unreadable`;

/**
 * A cached, bounded reader of repository files (no symlinks, at most `MODULE_SCOPE_SCAN_MAX_BYTES`),
 * shared by one query's checks so each file is read once. Null when the file is refused (too large,
 * a link, unreadable); empty when it no longer exists, since a deleted file can hold no declaration.
 */
export function boundedReader(absDir: string): (filePath: string) => Promise<string | null> {
  const texts = new Map<string, Promise<string | null>>();
  return (filePath: string) => {
    let got = texts.get(filePath);
    if (!got) {
      got = readArtifactBytesBounded(join(absDir, filePath), MODULE_SCOPE_SCAN_MAX_BYTES)
        .then(r => (r.state === 'ok' ? r.bytes.toString('utf-8') : r.state === 'absent' ? '' : null), () => null);
      texts.set(filePath, got);
    }
    return got;
  };
}

/**
 * TypeScript and JavaScript functions that are members of an object value, as a phrase per node id
 * (change: fix-unproven-absence-verdicts): a method of an object literal or object type
 * (`renderCall(args) { … }`), or a function assigned to a property (`r.onload = () => …`). Whatever
 * receives the object can call the function by its key, often code outside the index (a plugin host,
 * the browser), so no search of this repository can show that no caller exists.
 */
export async function objectMembersFor(absDir: string, nodes: readonly FunctionNode[], read = boundedReader(absDir)): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const n of nodes) {
    if (n.className || n.isExternal || !JS_LIKE_FILE.test(n.filePath)) continue;
    if (n.name.includes('.')) {
      out.set(n.id, `a function assigned to the property "${n.name.slice(n.name.lastIndexOf('.') + 1)}"`);
      continue;
    }
    const text = await read(n.filePath);
    if (text === null) {
      out.set(n.id, `a function in ${n.filePath}, which could not be read (${UNREAD_LIMIT}) to check whether it is a member of an object`);
      continue;
    }
    const head = text.slice(n.startIndex, n.startIndex + 200);
    const name = escapeRegExp(n.name);
    if (!/^(?:async\s+)?function\b/.test(head)
      && new RegExp(`^(?:async\\s+)?(?:get\\s+|set\\s+)?\\*?\\s*${name}\\s*\\??\\s*[(<]`).test(head)) {
      out.set(n.id, 'a method of an object literal or object type');
    }
  }
  return out;
}

/** What {@link unexplainedChainUses} found for one subject: its own uses, or those of a symbol that reaches it. */
export interface ChainUse { via: FunctionNode; count: number; detail: string }

/**
 * Uses the call graph does not explain, for each subject (change: fix-unproven-absence-verdicts).
 * With `throughCallers`, the search also covers every symbol that reaches the subject: "dead"
 * rests on each of those being dead too, and one with an unexplained use may be live. All names
 * are searched in one pass. An incomplete search, or a chain over `maxChain`, gives a reason and
 * no per-subject answer: nothing can then be called unused.
 */
export async function unexplainedChainUses(
  absDir: string,
  cg: SerializedCallGraph,
  subjects: readonly FunctionNode[],
  opts: { throughCallers: boolean; maxChain?: number; onlyFiles?: (file: string) => boolean },
): Promise<{ complete: false; reason: string } | { complete: true; bySubject: Map<string, ChainUse> }> {
  const byId = new Map(cg.nodes.map(n => [n.id, n]));
  const callersOf = new Map<string, Array<{ callerId: string; line?: number }>>();
  for (const e of cg.edges) {
    if (!e.calleeId) continue;
    const list = callersOf.get(e.calleeId) ?? [];
    list.push({ callerId: e.callerId, line: e.line });
    callersOf.set(e.calleeId, list);
  }
  const chains = new Map<string, FunctionNode[]>();
  const all = new Map<string, FunctionNode>();
  for (const subject of subjects) {
    const chain: FunctionNode[] = [subject];
    if (opts.throughCallers) {
      const seen = new Set([subject.id]);
      for (let i = 0; i < chain.length; i++) {
        for (const c of callersOf.get(chain[i].id) ?? []) {
          const caller = byId.get(c.callerId);
          // Module code has no name to search for, so it does not lengthen the chain.
          if (!caller || seen.has(caller.id) || caller.isExternal || isModuleCaller(caller)) continue;
          seen.add(caller.id);
          chain.push(caller);
          if (opts.maxChain !== undefined && chain.length > opts.maxChain) {
            return { complete: false, reason: `"${subject.name}" is reached by more than ${opts.maxChain} symbols, too many to check` };
          }
        }
      }
    }
    chains.set(subject.id, chain);
    for (const n of chain) all.set(n.id, n);
  }
  // Another symbol's declaration of the same name is not a use of this one.
  const declaredAt = new Map<string, Array<{ id: string; file: string; line: number }>>();
  for (const n of cg.nodes) {
    if (n.isExternal || n.startLine == null) continue;
    const list = declaredAt.get(n.name) ?? [];
    list.push({ id: n.id, file: n.filePath, line: n.startLine });
    declaredAt.set(n.name, list);
  }
  // A top-level TypeScript or JavaScript declaration with no `export`, in a module, can only be
  // named in its own file (design rule 2), so other files are not searched for it. Test files are
  // still searched (see `ownFileOnly`). The module test runs once per file.
  const ownFile = new Set<string>();
  const read = boundedReader(absDir);
  const moduleFiles = new Map<string, boolean>();
  for (const n of all.values()) {
    if (n.className || !JS_LIKE_FILE.test(n.filePath)) continue;
    const text = await read(n.filePath);
    if (text === null) continue;
    if (!moduleFiles.has(n.filePath)) moduleFiles.set(n.filePath, isModuleFile(n.filePath, text));
    if (isModuleLocal(n.filePath, text, n.name, n.startIndex, moduleFiles.get(n.filePath))) ownFile.add(n.id);
  }
  // A constructor is called through its class's name (`new ApiClient()`), never its own, so the class
  // name is searched; the class's own declaration line is not a use.
  const searchName = (n: FunctionNode): string =>
    n.className && isConstructor(n) && WORD_NAME.test(n.className) ? n.className : n.name;
  const classLines = new Map<string, Array<{ file: string; line: number }>>();
  for (const n of all.values()) {
    if (searchName(n) === n.name) continue;
    const text = await read(n.filePath);
    const lines: Array<{ file: string; line: number }> = [];
    if (text) {
      const header = new RegExp(`\\bclass[ \\t]+${escapeRegExp(n.className!)}\\b`, 'g');
      for (let m = header.exec(text); m; m = header.exec(text)) lines.push({ file: n.filePath, line: text.slice(0, m.index).split('\n').length });
    }
    classLines.set(n.id, lines);
  }
  const targets = [...all.values()].map(n => ({
    id: n.id, name: searchName(n), filePath: n.filePath, startIndex: n.startIndex, endIndex: n.endIndex,
    ...(ownFile.has(n.id) ? { ownFileOnly: true } : {}),
    explainedSites: [
      ...(classLines.get(n.id) ?? []),
      ...(callersOf.get(n.id) ?? [])
        .filter(c => c.line != null && byId.has(c.callerId))
        .map(c => ({ file: byId.get(c.callerId)!.filePath, line: c.line as number })),
      ...(declaredAt.get(n.name) ?? []).filter(d => d.id !== n.id).map(d => ({ file: d.file, line: d.line })),
    ],
  }));
  const bySubject = new Map<string, ChainUse>();
  if (targets.length === 0) return { complete: true, bySubject };
  const scan = await findUnexplainedUses(absDir, targets, opts.onlyFiles ? { onlyFiles: opts.onlyFiles } : {});
  if (!scan.complete) return { complete: false, reason: scan.reason ?? 'the search was incomplete' };
  for (const [id, chain] of chains) {
    for (const n of chain) {
      const found = scan.uses.get(n.id);
      if (!found) continue;
      const own = describeUnexplainedUses(searchName(n), found);
      bySubject.set(id, { via: n, count: found.count, detail: n.id === id ? own : `its caller ${n.name} (${n.filePath}) may be live: ${own}` });
      break;
    }
  }
  return { complete: true, bySubject };
}

/**
 * Why `node` is a liveness root whose callers are outside the code graph, or null (change:
 * fix-unproven-absence-verdicts). The same roots {@link deadCodeIds} seeds from, except tests and
 * imported names, which are callers inside the repository rather than callers outside it. Such a
 * symbol is never confirmed safe to change: whoever calls the route, operation, entry point or
 * configured file is not in the graph.
 */
export async function entryPointReason(absDir: string, cg: SerializedCallGraph, node: FunctionNode): Promise<string | null> {
  for (const e of cg.edges) {
    if (e.kind === 'implements_endpoint' && e.callerId === node.id && e.calleeId) {
      const operation = cg.nodes.find(n => n.id === e.calleeId)?.name ?? e.calleeId;
      return `it serves the declared operation ${operation}, whose callers are outside the code graph`;
    }
  }
  if (externallyInvokedHandlerIds(cg).has(node.id)) {
    return 'it is invoked from outside the code (a route, a matched HTTP endpoint or a deployed handler)';
  }
  const routes = await loadRouteInventoryRoots(absDir, [node]);
  if (routes.rootIds.has(node.id)) return 'it is a framework route handler that the route inventory names';
  const convention = (await nextConventionRoots([node], boundedReader(absDir), repoStat(absDir))).get(node.id);
  if (convention) return convention;
  if (node.name === 'main' || node.name === 'Main' || node.name === 'default') return `it is an entry point (\`${node.name}\`)`;
  const wiring = await loadExternalWiring(absDir);
  const receipts = wiring.byFile.get(wiringKey(node.filePath));
  if (receipts?.length) return `its file is invoked by configuration (${receipts[0].config}, ${receipts[0].key})`;
  return null;
}

/**
 * The candidate dead-code id set: code nodes (excluding tests) not reachable from
 * any liveness root (tests, by-name imports, HTTP handlers, main-like, config-wired files). Shares the
 * documented roots definition with {@link handleFindDeadCode} so `find_dead_code`
 * and landmark signals agree on what "dead" means. Candidate ids only — deadness
 * is a signal, never deletion authority (see module header).
 */
export async function deadCodeIds(
  absDir: string,
  cg: SerializedCallGraph,
  opts?: { directResolvedOnly?: boolean; externalWiring?: Map<string, WiringReceipt[]> },
): Promise<Set<string>> {
  return (await deadCodeAnalysis(absDir, cg, opts)).dead;
}

/**
 * {@link deadCodeIds} and, apart from it, the code reached only through module code whose loading is
 * not shown (change: record-every-call-site): such code is neither live nor dead, so it is in
 * neither set.
 */
export async function deadCodeAnalysis(
  absDir: string,
  cg: SerializedCallGraph,
  opts?: { directResolvedOnly?: boolean; externalWiring?: Map<string, WiringReceipt[]> },
): Promise<{ dead: Set<string>; unproven: Map<string, string | null> }> {
  // Strict mode (opt-in): drop synthesized dynamic-dispatch edges from both the
  // reachability walk AND the synthesized route-handler roots, so a caller that
  // computes its own partition with `directResolvedOnly` gets a dead set grounded
  // on the SAME edge basis (otherwise the two conclusions can disagree). Default
  // (no opts) preserves the prior non-strict behavior byte-for-byte.
  const strict = opts?.directResolvedOnly === true;
  const dep = await loadDepSignals(absDir);
  const traversal = await loadTraversalIndex(absDir, cg);
  const handlerRootIds = externallyInvokedHandlerIds(cg, !strict);
  const wiredFiles = opts?.externalWiring ?? (await loadExternalWiring(absDir)).byFile;
  const codeNodes = cg.nodes.filter(isCodeNode);
  // Framework route handlers from the route inventory (change: root-framework-routes).
  // Applied in strict mode too: an inventoried route is a decorator literally above the
  // declaration, not a synthesized edge, so `directResolvedOnly` does not exclude it.
  const routeRoots = await loadRouteInventoryRoots(absDir, codeNodes);
  const conventionRoots = await nextConventionRoots(codeNodes, boundedReader(absDir), repoStat(absDir));
  const isMainLike = (n: FunctionNode) => n.name === 'main' || n.name === 'Main' || n.name === 'default';
  const isRoot = (n: FunctionNode): boolean =>
    !!n.isTest || handlerRootIds.has(n.id) || routeRoots.rootIds.has(n.id) || conventionRoots.has(n.id) || isMainLike(n) ||
    wiredFiles.has(wiringKey(n.filePath)) ||
    isImported(dep, n);
  const seedIds = codeNodes.filter(isRoot).map(r => r.id).sort();
  const { live, unproven } = moduleLiveness({
    nodes: cg.nodes, edges: cg.edges, seedIds,
    reach: ids => traversal.reachAll(ids, 'forward', { directResolvedOnly: strict }),
    isWiredFile: f => wiredFiles.has(wiringKey(f)),
    imports: dep?.imports ?? null,
  });
  const dead = new Set(codeNodes
    .filter(n => !n.isTest && !live.has(n.id) && !unproven.has(n.id) && !isAmbientDeclarationFile(n.filePath))
    .map(n => n.id));
  return { dead, unproven };
}

export async function handleFindDeadCode(input: FindDeadCodeInput): Promise<unknown> {
  const absDir = await validateDirectory(input.directory);
  const ctx = await readCachedContext(absDir);
  if (!ctx) return await diagnoseIndexUnservable(absDir);
  // A partial first-run index cannot ground a negative conclusion (change:
  // refine-first-run-partial-serving).
  const withheld = withheldOnPartialIndex(ctx, 'dead-code candidates');
  if (withheld) return withheld;
  if (!ctx.callGraph) return { error: 'Call graph not available. Re-run analyze_codebase.' };

  const cg = ctx.callGraph as SerializedCallGraph;
  const dep = await loadDepSignals(absDir);
  const importedNames = dep?.names ?? null;
  const importedFiles = dep?.files ?? null;
  const nodeMap = new Map(cg.nodes.map(n => [n.id, n]));
  const traversal = await loadTraversalIndex(absDir, cg);
  const edgeFilter = { directResolvedOnly: input.directResolvedOnly };

  // Map each node reached *into* by a synthesized edge → the rule that produced it.
  // Used (in non-strict mode) to cap confidence at `low` for any candidate-dead
  // node that has an incoming synthesized edge whose source is itself unreached —
  // so a synthesized-dispatch target is never reported as high-confidence dead.
  const synthRuleByCallee = new Map<string, string>();
  if (!input.directResolvedOnly) {
    for (const e of cg.edges) {
      if (e.confidence === 'synthesized' && e.calleeId) {
        synthRuleByCallee.set(e.calleeId, e.synthesizedBy ?? 'synthesized');
      }
    }
  }

  // Nodes named as a candidate by an unresolved-ambiguous call site (change:
  // harden-call-resolution-ambiguity). Such a node has a *potential* caller the
  // resolver refused to bind — it may well be live via that call. It is therefore
  // never reported as high-confidence dead, mirroring the synthesized-edge downgrade.
  // Applies in both strict and non-strict mode (ambiguity is a resolution gap, not a
  // synthesized-edge artifact).
  const ambiguousCandidateIds = new Set<string>();
  for (const site of cg.ambiguousSites ?? []) {
    for (const id of site.candidateIds) ambiguousCandidateIds.add(id);
  }

  // Symbols a contract registration or resolver map named and the projection refused to bind
  // (change: cap-unbound-contract-handler-confidence). See {@link unboundContractSymbols}: such a
  // symbol is wired up in the source but roots nothing, so it is never high-confidence dead.
  const unboundContract = unboundContractSymbols(cg);
  // Cross-language bindings (change: add-ffi-boundary-edges): a declared binding or a function a
  // computed foreign name may reach is never high-confidence dead — its callers may sit outside the graph.
  const { loadFfiIndex, ffiCrossingFor, ffiCrossingForSet } = await import('./ffi-disclosure.js');
  const ffiIndex = await loadFfiIndex(absDir);

  // ── Roots (liveness seeds) — conservative: prefer false-live over false-dead ──
  // tests (they invoke code) · symbols imported by another file · HTTP route
  // handlers · synthesized route handlers (framework-invoked entry points; omitted
  // in strict mode) · main-like entry functions · functions in files a config
  // invokes (package.json, tsconfig, test-runner config, CI run steps).
  const httpHandlerIds = externallyInvokedHandlerIds(cg, !input.directResolvedOnly);
  const deployedIds = new Set(cg.edges.filter(e => e.kind === 'deploys_symbol' && e.calleeId).map(e => e.calleeId));
  // An `implements_endpoint` edge has THREE producers — an OpenAPI/HTTP route, a gRPC server
  // registration, and a GraphQL resolver map — so the roots it keeps live are not all HTTP
  // handlers. Label each by the PROTOCOL of the contract it serves, read positively off the
  // callee contract node's `language` ('OpenAPI' | 'Protobuf' | 'GraphQL'), never by absence.
  const grpcHandlerIds = new Set<string>();
  const graphqlResolverIds = new Set<string>();
  for (const e of cg.edges) {
    if (e.kind !== 'implements_endpoint' || !e.calleeId) continue;
    const language = nodeMap.get(e.calleeId)?.language;
    if (!isContractLanguage(language)) continue;
    if (language === 'Protobuf') grpcHandlerIds.add(e.callerId);
    else if (language === 'GraphQL') graphqlResolverIds.add(e.callerId);
  }
  const wiring = await loadExternalWiring(absDir);
  const isWired = (n: FunctionNode) => wiring.byFile.has(wiringKey(n.filePath));
  const isMainLike = (n: FunctionNode) => n.name === 'main' || n.name === 'Main' || n.name === 'default';

  const codeNodes = cg.nodes.filter(isCodeNode);
  // Framework route handlers the route inventory already found (change: root-framework-routes) —
  // `get_route_inventory` and this answer read the same build and must not contradict each other.
  // Only a handler that pins to exactly ONE declaration in its file is rooted; every refusal is
  // counted in `routeRootsNotAssessed` rather than guessed.
  const routeRoots: RouteInventoryRoots = await loadRouteInventoryRoots(absDir, codeNodes);
  // Functions Next.js calls by file and export name (change: root-nextjs-conventions).
  const conventionRoots = await nextConventionRoots(codeNodes, boundedReader(absDir), repoStat(absDir));
  const isRoot = (n: FunctionNode): boolean =>
    !!n.isTest ||
    httpHandlerIds.has(n.id) ||
    routeRoots.rootIds.has(n.id) ||
    conventionRoots.has(n.id) ||
    isMainLike(n) ||
    isWired(n) ||
    isImported(dep, n);

  const roots = codeNodes.filter(isRoot);
  const rootIds = [...roots].map(r => r.id).sort();
  // Module code runs when its file is loaded (change: record-every-call-site).
  const moduleLive = moduleLiveness({
    nodes: cg.nodes, edges: cg.edges, seedIds: rootIds,
    reach: ids => traversal.reachAll(ids, 'forward', edgeFilter),
    isWiredFile: f => wiring.byFile.has(wiringKey(f)),
    imports: dep?.imports ?? null,
  });
  const live = moduleLive.live;

  const exportSignal: 'dependency-graph' | 'none' = importedNames !== null ? 'dependency-graph' : 'none';
  const languages = [...new Set(codeNodes.map(n => n.language))].sort();

  // Confidence boundary: the liveness partition (and so every dead verdict) rests
  // on the edges traversed within the reachable set. Synthesized edges among them
  // mean a candidate's deadness leaned on a heuristic; disclose it. (spec:
  // add-confidence-boundary-disclosure)
  const liveBasis = edgeBasisWithinSet(cg.edges, live);
  const staleness = await computeStaleness(absDir);
  const boundaryParts = { basis: liveBasis, staleness, integrity: ctx?.integrity };
  // Dynamic-boundary sites (change: disclose-dynamic-boundary-regions). Read once per invocation —
  // and not at all beyond this, since a repository with no site has no artifact. The crossing itself
  // is assembled per answer, from the files THAT answer touched, never from the repository.
  // Strict mode folds bound literal-reflection constructs back in as sites: it ignores their edges
  // (change: resolve-literal-reflective-dispatch).
  const dynamicReport = await loadDynamicBoundaryReport(absDir, undefined, { directResolvedOnly: input.directResolvedOnly });
  const qualifyDynamic = buildQualifier(dynamicReport, dep?.imports ?? new Map());

  // ── Delete-impact mode: "what becomes dead if I delete X?" ──────────────────
  if (input.ifDeleted !== undefined) {
    const target = codeNodes.find(n => n.name === input.ifDeleted)
      ?? codeNodes.find(n => n.name.toLowerCase() === input.ifDeleted!.toLowerCase());
    if (!target) {
      return { error: await notFoundMessage(absDir, [input.ifDeleted], `Symbol "${input.ifDeleted}" not found in the code graph.`) };
    }

    // Which module code is loaded is decided again without the target: a file loaded only because
    // the target was live is not loaded any more (change: record-every-call-site).
    const without = moduleLiveness({
      nodes: cg.nodes, edges: cg.edges, seedIds: rootIds.filter(id => id !== target.id),
      reach: ids => traversal.reachAll(ids, 'forward', edgeFilter, target.id),
      isWiredFile: f => wiring.byFile.has(wiringKey(f)),
      imports: dep?.imports ?? null,
    });
    const liveWithout = without.live;
    // Module code whose loading is not shown may still call it, so it is not shown to become dead.
    const becomesDeadNodes = [...live]
      .filter(id => id !== target.id && !liveWithout.has(id) && !without.reachedByUnloaded.has(id))
      .map(id => nodeMap.get(id))
      .filter((n): n is FunctionNode => !!n && isCodeNode(n) && !n.isTest);
    const becomesDead = becomesDeadNodes
      .map(n => ({ name: n.name, file: n.filePath, language: n.language, fanIn: n.fanIn }))
      .sort((a, b) => a.file.localeCompare(b.file) || a.name.localeCompare(b.name));

    // Delete-impact is a within-repo reachability question; federation scope (a
    // cross-repo *liveness* signal) does not apply. Disclose rather than silently
    // drop an opt-in flag — a cross-repo consumer is surfaced by the candidate-dead
    // mode (omit `ifDeleted`), not here.
    const federationRequested = input.federation === true || (input.federationRepos?.length ?? 0) > 0;
    return {
      target: target.name,
      file: target.filePath,
      becomesDeadIfDeleted: becomesDead,
      count: becomesDead.length,
      note: becomesDead.length === 0
        ? 'Nothing else becomes unreachable — every other node has an independent path to a root (or is itself a root).'
        : 'These nodes are reachable only through the target. Deleting it orphans them — verify before removing (dynamic callers are invisible here).',
      ...(federationRequested ? { federationNote: 'Federation scope is not applied in delete-impact (ifDeleted) mode — it is a within-repo reachability query. To see cross-repo consumers that keep a symbol live, call find_dead_code with federation and without ifDeleted, or analyze_impact with federation.' } : {}),
      soundness: deadCodeSoundness(exportSignal, languages, wiring.report, unboundContract),
      confidenceBoundary: assembleBoundary({
        ...boundaryParts,
        extraCrossings: [
          ...crossingsOf(dynamicBoundaryCrossing(
            dynamicReport,
            [target.filePath, ...becomesDead.map(n => n.file)],
          )),
          // A listed binding may be called from another language, so "becomes dead" is not established.
          ...crossingsOf(ffiCrossingForSet(ffiIndex, becomesDeadNodes, 'listed symbol(s)')),
        ],
      }),
    };
  }

  // ── Candidate dead-code report ──────────────────────────────────────────────
  let candidates = codeNodes.filter(n => !n.isTest && !live.has(n.id));
  // A pattern that matches nothing scopes the report to an EMPTY set, and an empty report
  // over an empty scope said "no dead code here" without ever saying it looked nowhere
  // (change: never-claim-complete-beside-a-refusal). Counted over every indexed file, not
  // only the candidates, so "your pattern is wrong" is distinguishable from "that region
  // has no dead code".
  let filePatternMatch: { pattern: string; matchedFiles: number; detail?: string } | undefined;
  if (input.filePattern) {
    const pattern = input.filePattern;
    const matched = new Set<string>();
    for (const n of codeNodes) if (n.filePath.includes(pattern)) matched.add(n.filePath);
    candidates = candidates.filter(n => n.filePath.includes(pattern));
    filePatternMatch = {
      pattern,
      matchedFiles: matched.size,
      ...(matched.size === 0
        ? {
            detail:
              `filePattern "${pattern}" matched 0 of the indexed files, so this report covers an empty scope. ` +
              'An empty candidateDead here means "nothing was examined", NOT "nothing is dead" — the pattern is a '
              + 'plain substring of the repo-relative path, not a glob.',
          }
        : {}),
    };
  }
  // A `.d.ts` declaration is bodyless — there is no code there to be dead, so it is not a
  // candidate at all (change: root-framework-routes). Disclosed as a count (within the same
  // `filePattern` scope as the candidates), not dropped silently.
  const ambientDeclarations = candidates.filter(n => isAmbientDeclarationFile(n.filePath));
  candidates = candidates.filter(n => !isAmbientDeclarationFile(n.filePath));
  const generated = await generatedFactsForCandidates(absDir, candidates.map(n => n.filePath));
  const parseHealthReport = await loadParseHealthReport(absDir);
  const scriptContainerFiles = new Set(
    (parseHealthReport?.scriptContainers ?? [])
      .flatMap(boundary => boundary.files ?? [])
      .map(file => file.filePath),
  );

  const unreadManifest = await unreadEnclosingManifests(absDir, candidates, wiring.report);
  const moduleScopeNamed = await namedAtModuleScope(absDir, candidates, codeNodes);
  const liveEnclosing = liveEnclosingFunctions(candidates, codeNodes, live);
  // Classes with a live instance member. Their constructor ran — an instance method cannot be
  // reached without an instance — but `new X()` is not a call edge, so the constructor itself had
  // no caller and read as dead.
  const liveClasses = new Set(
    codeNodes.filter(n => n.className && live.has(n.id)).map(n => `${n.filePath}::${n.className}`),
  );

  const read = boundedReader(absDir);
  const externalBases = await externalBasesFor(absDir, cg, candidates, read);
  const objectMembers = await objectMembersFor(absDir, candidates, read);
  const ffiHedged: FunctionNode[] = [];
  const nodeOfEntry = new Map<object, FunctionNode>();
  const ranked = candidates
    .map(n => {
      const noCaller = (n.fanIn ?? 0) === 0;
      const dynamic = DYNAMIC_LANGS.has(n.language) || !STATIC_LANGS.has(n.language);
      const moduleUsed = importedFiles !== null && fileImported(n.filePath, importedFiles);
      // The dependency graph records imports only for the languages the import parser reads. For a
      // Rust or Go file, "no file imports it by name" means nothing was looked for — not evidence.
      const importSignal = importedNames !== null && extractsImports(n.filePath);
      const reasons: string[] = [];
      if (noCaller) reasons.push('no internal caller');
      else reasons.push('reachable only from other candidate-dead code');
      if (importSignal && !importedNames.has(n.name)) reasons.push('not imported by name from any other file');
      else if (dep?.goUses && n.language === 'Go') {
        reasons.push('no resolved import of its package uses it by name; a use inside its own package that is not a call is not checked');
      } else if (importedNames !== null && !importSignal) {
        reasons.push(`imports are not extracted for ${n.language}, so whether another file uses it by name is unknown`);
      }
      if (moduleUsed) reasons.push('but its module IS imported elsewhere (symbol-level usage unresolved — e.g. namespace/default import or external API)');
      // The inventory's own word overrides the generic clause: a symbol it calls a route
      // handler must never be told it is "not a route handler" (change: root-framework-routes).
      if (routeRoots.namedButUnresolvedIds.has(n.id)) reasons.push(routeHandlerReason());
      else reasons.push('not a test, route handler, or main entry');

      // Conservative: a symbol whose module is consumed elsewhere can't be high —
      // named-import detection misses namespace/default/re-export usage.
      let confidence: Confidence;
      if (dynamic) confidence = 'low';
      else if (moduleUsed) confidence = 'low';
      else if (!importSignal) confidence = 'medium';
      else confidence = noCaller ? 'high' : 'medium';

      // A candidate reached into by a synthesized dynamic-dispatch edge (its
      // dispatcher itself unreached) is never high-confidence dead — it is a known
      // dynamic-dispatch blind spot, downgraded to low with the rule named.
      const synthRule = synthRuleByCallee.get(n.id);
      if (synthRule) {
        confidence = 'low';
        reasons.push(`reachable via a synthesized ${synthRule} edge whose dispatcher is not itself reached — likely live through dynamic dispatch`);
      }

      // Reached only through module code whose file is not shown to be loaded (change:
      // record-every-call-site): that code may run, so this is not shown to be dead.
      if (moduleLive.unproven.has(n.id)) {
        confidence = 'low';
        const file = moduleLive.unproven.get(n.id);
        reasons.push(`${file ? `called by module code in ${file}` : 'reached through module code'}, and how that file is loaded is not shown — the module code may run, so it may be live`);
      }

      // A node named by an unresolved-ambiguous call site has a potential caller the
      // resolver refused to bind — never high-confidence dead (change:
      // harden-call-resolution-ambiguity).
      if (ambiguousCandidateIds.has(n.id)) {
        confidence = 'low';
        reasons.push('listed as a candidate by an unresolved-ambiguous call site — a potential caller was not bound, so it may be live');
      }

      const ffi = ffiCrossingFor(ffiIndex, n);
      if (ffi) {
        ffiHedged.push(n);
        confidence = 'low';
        reasons.push(ffi.detail);
      }

      // An inventoried handler the join refused to pin may well be the one serving the route.
      if (routeRoots.namedButUnresolvedIds.has(n.id)) confidence = 'low';

      // A generated file's symbols are driven by whatever generated them, never by a direct
      // in-repo call — `high` over them carries no signal (change: root-framework-routes).
      const gen = generated.facts.get(generatedKey(n.filePath));
      if (gen) {
        confidence = 'low';
        const why = gen.kind === 'vendored'
          ? 'third-party code vendored into this repository, whose callers need not be in it'
          : 'its symbols are driven by whatever generated them (reflection, embedding, a runtime registry), not by an in-repo call';
        reasons.push(`in a ${gen.kind} file (${gen.rule} rule, matched ${JSON.stringify(gen.matched)}, certainty ${gen.certainty}) — ${why}`);
      }

      // A symbol a gRPC registration or a GraphQL resolver map NAMED, whose binding the projection
      // refused to make (change: cap-unbound-contract-handler-confidence). A bound handler is a
      // liveness root; this one is not, so it can reach no root while its wiring names it in the
      // source. Never high-confidence dead, mirroring the unresolved-ambiguous downgrade. None of
      // the three reasons interpolates the repository's own text — the row already carries `name`,
      // `file` and `className`, and `contractRootsNotAssessed` names the registration site.
      if (unboundContract.symbols.has(n.name)) {
        confidence = 'low';
        reasons.push('a contract registration or resolver map writes this name and the binding was refused (see contractRootsNotAssessed) — the wiring that would root it was not bound, so it may be live');
      }
      // Matched by class NAME, narrowed to the one directory the projection's scope rule proves
      // (a Go registration naming an unqualified type means its own package). Where no such proof
      // exists the match is by name alone, which the reason says rather than asserting identity.
      if (n.className && unboundContract.classes.has(n.className)) {
        const dir = unboundContract.classes.get(n.className);
        if (dir === undefined || dirOf(wiringKey(n.filePath)) === dirOf(wiringKey(dir))) {
          confidence = 'low';
          reasons.push(`its class name matches the implementation a contract registration named${dir === undefined ? ', by name alone' : ' in this directory'}, and that registration could not be bound (see contractRootsNotAssessed) — the registration may serve this method`);
        }
      }
      // The refusal named no function at all — the registration or resolver map handed over a
      // variable, so what it binds is not written there. The file that declares it is the honest
      // granularity (such an object is written where it is registered), so every candidate in that
      // file is capped rather than one guessed name. This over-caps unrelated candidates in the
      // same file; `soundness.caveats` says so.
      if (unboundContract.files.has(wiringKey(n.filePath))) {
        confidence = 'low';
        reasons.push('declared in a file holding a contract registration or resolver map whose implementation argument could not be read (see contractRootsNotAssessed) — it may name this symbol, and which symbol cannot be said');
      }

      // The nearest package manifest above this file was never read for wiring — it is neither the
      // root's nor a declared workspace member's (or it could not be parsed) — so its `main`, `bin`
      // or `exports` may name this very file as the package's entry point. Never high-confidence
      // dead: the reader does not search the tree for manifests to root, but it must not rate what
      // such a manifest could wire as certainly unused either.
      // Its own file names it outside every indexed function — a top-level `main()`, `start()`
      // or `process.on('exit', cleanup)`. Module-scope code has no call-graph node, so that call
      // is no edge at all, and "no internal caller" was read as certain.
      // Defined INSIDE a live function: a closure, a returned visitor's `enter`/`leave`, a handler
      // object's method. That function hands it out as a value, so whatever calls it — a library,
      // a framework, an event loop — is outside the graph. Not high-confidence dead.
      if ((n.name === 'constructor' || n.name === '__init__') && n.className
        && liveClasses.has(`${n.filePath}::${n.className}`)) {
        confidence = 'low';
        reasons.push(`a constructor of \`${n.className}\`, which has live members — the class is instantiated, and \`new ${n.className}(…)\` is not a call edge`);
      }

      const enclosing = liveEnclosing.get(n.id);
      if (enclosing) {
        confidence = 'low';
        reasons.push(`defined inside \`${enclosing}\`, which is live — it is a value that function creates (a callback, visitor or returned closure), and what calls it is not visible`);
      }

      // In a language with module callers a module-level CALL is an edge (and, from a file not
      // shown loaded, already gave the reason above); a module-level use that is not a call, such
      // as `process.on('exit', cleanup)`, is still no edge.
      const moduleLine = moduleScopeNamed.get(n.id);
      if (moduleLine !== undefined && !moduleLive.unproven.has(n.id)) {
        confidence = 'low';
        reasons.push(MODULE_CALLER_LANGUAGES.has(n.language)
          ? `its file names it at module scope (line ${moduleLine}), outside every indexed function — a function passed there as a value is not a call edge`
          : `its file names it at module scope (line ${moduleLine}), outside every indexed function — module-level code has no call-graph node, so that use is not an edge`);
      }

      const manifest = unreadManifest.get(n.filePath);
      if (manifest) {
        confidence = 'low';
        reasons.push(`inside the package declared by ${manifest}, which was not read for wiring (only the root and declared workspace manifests are) — its main/bin/exports may make this an entry point`);
      }

      // A method of a class built on a type outside the index may override a method that a library
      // or framework calls, with no edge in the graph (change: fix-unproven-absence-verdicts).
      const externalBase = externalBases.get(n.id);
      if (externalBase) {
        confidence = 'low';
        reasons.push(`${externalBase} — code outside the index may call it`);
      }
      const implicit = implicitCallReason(n);
      if (implicit) {
        confidence = 'low';
        reasons.push(implicit);
      }
      const objectMember = objectMembers.get(n.id);
      if (objectMember) {
        confidence = 'low';
        reasons.push(`${objectMember} — whatever receives the object can call it by its key, often code outside the index`);
      }

      if (scriptContainerFiles.has(n.filePath)) {
        confidence = 'low';
        reasons.push('script-container templates and framework macros are unanalyzed and may invoke this symbol');
      }

      // A dynamic-boundary site that can reach this symbol (change:
      // disclose-dynamic-boundary-regions). Two properties make this a refinement, not a third
      // downgrade:
      //   - `low` is the floor every cap here shares, so a candidate a whole-language or
      //     synthesized-dispatch rule already capped is not made "more dead" by this one;
      //   - the standing caveats say only THAT reflection may hide a caller. This ADDS the specific
      //     site alongside them, so the reader learns WHICH construct bounds this answer. Nothing
      //     is removed: the dynamic-language rule contributes no per-candidate reason to replace,
      //     and `deadCodeSoundness` still emits its blanket caveat for the whole report.
      // A language with no matcher records no sites, so this simply never fires for it and the
      // shipped language-level cap remains its floor.
      const dynamicHit = qualifyDynamic(n.filePath, n.language);
      if (dynamicHit) {
        confidence = 'low';
        reasons.push(qualificationReason(dynamicHit));
      }

      // Repository-wide ceiling, for an index whose artifact cannot name every refusal (one written
      // before `unboundHandlerNames` existed, or whose own name cap was reached). An unnamed
      // refusal may be this very candidate and nothing here can tell, so `high` is withheld for the
      // whole repository. A current artifact names them all and reaches this never.
      const unnamedRefusals = unboundContract.legacyTruncated + unboundContract.namesOmitted;
      if (unnamedRefusals > 0 && confidence === 'high') {
        confidence = 'medium';
        reasons.push(`${unnamedRefusals} refused contract binding(s) are not named by this index (see contractRootsNotAssessed.refusalsNotNamed), so no candidate in this repository is rated high-confidence dead — re-run \`openlore analyze\` to name them`);
      }

      const entry = {
        name: n.name, file: n.filePath, language: n.language, className: n.className ?? null,
        fanIn: n.fanIn ?? 0, startLine: n.startLine ?? null,
        confidence, reason: reasons.join('; '),
      };
      nodeOfEntry.set(entry, n);
      return entry;
    });

  // A second source for absence (change: fix-unproven-absence-verdicts): a high-confidence
  // candidate whose name, or the name of a symbol that reaches it, is used where the graph has no
  // edge may be live. Such a candidate is `low` and names the use; when the search is incomplete,
  // no candidate is `high`.
  const high = ranked.filter(r => r.confidence === 'high');
  let absenceIncomplete: string | undefined;
  const withUse = new Set<object>();
  if (high.length > 0) {
    const uses = await unexplainedChainUses(absDir, cg, high.map(r => nodeOfEntry.get(r)!), { throughCallers: true });
    if (!uses.complete) {
      for (const r of high) {
        r.confidence = 'medium';
        r.reason += `; uses outside the call graph could not be ruled out (${uses.reason})`;
      }
      absenceIncomplete = uses.reason;
    } else {
      for (const r of high) {
        const found = uses.bySubject.get(nodeOfEntry.get(r)!.id);
        if (!found) continue;
        r.confidence = 'low';
        r.reason += `; ${found.detail}`;
        withUse.add(r);
      }
    }
  }
  ranked.sort((a, b) =>
    ({ high: 0, medium: 1, low: 2 })[a.confidence] - ({ high: 0, medium: 1, low: 2 })[b.confidence] ||
    a.file.localeCompare(b.file) || a.name.localeCompare(b.name));

  // Federation (opt-in): a symbol with no consumer in THIS repo can still be live
  // fleet-wide. Pull any candidate consumed by another indexed repo out of the
  // candidate-dead set and report it as live-via-federation, with named coverage.
  // (change: add-multi-repo-federation)
  let finalRanked = ranked;
  let federationBlock: Record<string, unknown> | undefined;
  const fedScope = resolveFederationScope(absDir, { federation: input.federation, federationRepos: input.federationRepos });
  if (fedScope.active && ranked.length > 0) {
    const names = [...new Set(ranked.map(r => r.name))];
    const batch = await findCrossRepoConsumersBatch(fedScope, names);
    const liveNames = new Set([...batch.bySymbol.entries()].filter(([, v]) => v.length > 0).map(([k]) => k));
    const liveViaFederation = ranked
      .filter(r => liveNames.has(r.name))
      .map(r => ({
        name: r.name,
        file: r.file,
        consumers: (batch.bySymbol.get(r.name) ?? []).map(c => ({ repo: c.repo, caller: c.caller.name, file: c.caller.file })),
      }));
    finalRanked = ranked.filter(r => !liveNames.has(r.name));
    federationBlock = {
      liveViaFederation,
      keptAliveCount: liveViaFederation.length,
      reposConsulted: batch.coverage.reposConsulted.map(r => r.name),
      reposSkipped: batch.coverage.reposSkipped.map(r => ({ name: r.name, state: r.state, reason: r.reason })),
      // Disclose the consumer cap, matching analyze_impact — never silently drop.
      ...(batch.truncated > 0 ? { truncated: batch.truncated } : {}),
      caveats: batch.coverage.caveats,
    };
  } else if (fedScope.active) {
    federationBlock = {
      liveViaFederation: [],
      keptAliveCount: 0,
      reposConsulted: [],
      reposSkipped: [],
      caveats: [],
    };
  }

  // Counted over the candidates listed, after federation took out the ones another repository uses.
  const listedWithUse = finalRanked.filter(r => withUse.has(r)).length;
  const absenceCrossing: KnownUnknowableCrossing | undefined = absenceIncomplete !== undefined
    ? { kind: 'unexplained-uses', count: 0, detail: `Uses outside the call graph could not be ruled out, so no candidate is high confidence: ${absenceIncomplete}.` }
    : listedWithUse > 0
      ? { kind: 'unexplained-uses', count: listedWithUse, detail: `${listedWithUse} candidate(s) with no caller in the graph have uses the graph does not explain, so they are rated low; each names its uses.` }
      : undefined;

  const limit = Math.max(1, Math.min(input.maxResults ?? 100, 1000));
  const byConfidence = {
    high: finalRanked.filter(r => r.confidence === 'high').length,
    medium: finalRanked.filter(r => r.confidence === 'medium').length,
    low: finalRanked.filter(r => r.confidence === 'low').length,
  };

  // Parse-health boundary (change: add-parse-health-boundary-disclosure): a candidate whose file
  // parsed with errors may be FALSELY dead — a swallowed parse error can drop the very caller that
  // keeps it live. Disclose it so the candidate is not trusted as absent. Absent on a clean repo.
  const parseHealthNote = parseHealthBoundary(
    parseHealthReport,
    finalRanked.map(r => r.file),
  );

  return {
    stats: {
      analyzed: codeNodes.filter(n => !n.isTest).length,
      roots: roots.length,
      reachable: [...live].filter(id => { const n = nodeMap.get(id); return !!n && isCodeNode(n) && !n.isTest; }).length,
      candidateDead: finalRanked.length,
    },
    rootKinds: {
      tests: roots.filter(r => r.isTest).length,
      imported: roots.filter(r => !r.isTest && isImported(dep, r)).length,
      // The three contract counts are disjoint by precedence (gRPC → GraphQL → HTTP), the way
      // `deployed` already takes precedence over all of them. `httpHandlers` is the HTTP lane AND
      // the fallback lane: a binding whose contract node carries no readable format tag stays here
      // rather than dropping out of every count. Every framework the route inventory names is an
      // HTTP routing framework, so its roots count in the HTTP lane too.
      grpcHandlers: roots.filter(r => grpcHandlerIds.has(r.id) && !deployedIds.has(r.id)).length,
      graphqlResolvers: roots.filter(r => graphqlResolverIds.has(r.id) && !deployedIds.has(r.id) && !grpcHandlerIds.has(r.id)).length,
      httpHandlers: roots.filter(r => (httpHandlerIds.has(r.id) || routeRoots.rootIds.has(r.id)) && !deployedIds.has(r.id) && !grpcHandlerIds.has(r.id) && !graphqlResolverIds.has(r.id)).length,
      externallyWired: roots.filter(isWired).length,
      frameworkConventions: roots.filter(r => conventionRoots.has(r.id)).length,
      deployed: roots.filter(r => deployedIds.has(r.id)).length,
    },
    // Function resources whose handler binds to no indexed function: the code they run can look dead.
    ...(cg.unresolvedDeployBindings?.length ? {
      unresolvedDeployBindings: {
        count: cg.unresolvedDeployBindings.length,
        items: cg.unresolvedDeployBindings.slice(0, 20).map(u => ({ ...u, resource: emittedText(u.resource), file: emittedText(u.file), ...(u.handler ? { handler: emittedText(u.handler) } : {}), reason: emittedText(u.reason) })),
        note: 'These function resources name a handler that binds to no indexed function (an expression, a build-output path, or a missing file); the code they run can appear dead.',
      },
    } : {}),
    // A declared operation whose handler could not be pinned to one node keeps NO function live,
    // so a handler that really does serve a declared endpoint can appear dead; an unread
    // specification, or a projection that was not assessed, has the same effect
    // (change: add-contract-node-projection).
    ...((cg.contracts?.unresolvedBindings.total || cg.contracts?.unreadSpecifications.total || cg.contracts?.notAssessed?.length
      || cg.contracts?.unresolvedRegistrations?.total || cg.contracts?.unresolvedResolvers?.total
      || cg.contracts?.unboundGraphqlOperations?.total || cg.contracts?.unboundRpcs?.total) ? {
      contractRootsNotAssessed: {
        unresolvedBindings: cg.contracts.unresolvedBindings.total,
        // A gRPC registration that named a service but bound no method (a variable, a factory
        // call, an ambiguous type) leaves the implementation unrooted, exactly as an unresolved
        // route does (change: add-contract-graph-projection).
        ...(cg.contracts.unresolvedRegistrations?.total ? {
          unresolvedRegistrations: cg.contracts.unresolvedRegistrations.total,
          unresolvedRegistrationItems: cg.contracts.unresolvedRegistrations.items.slice(0, 10).map(u => ({
            file: emittedText(u.file), line: u.line, service: emittedText(u.service), reason: u.reason,
            ...(u.rpc ? { rpc: emittedText(u.rpc) } : {}),
            // What was left unrooted, so a reader sees which candidate-dead rows this explains.
            ...(u.symbol ? { symbol: emittedText(u.symbol) } : {}),
            ...(u.symbols?.length ? { symbols: u.symbols.slice(0, 10).map(emittedText) } : {}),
            ...(u.className ? { className: emittedText(u.className) } : {}),
          })),
        } : {}),
        unresolvedBindingItems: cg.contracts.unresolvedBindings.items.slice(0, 10).map(u => ({
          file: emittedText(u.file), line: u.line, method: emittedText(u.method),
          path: emittedText(u.path), operation: emittedText(u.operation),
        })),
        unreadSpecifications: cg.contracts.unreadSpecifications.items.slice(0, 5).map(u => ({ file: emittedText(u.file), reason: emittedText(u.reason) })),
        // A GraphQL resolver-map entry that bound nothing leaves its function unrooted the same way.
        ...(cg.contracts.unresolvedResolvers?.total ? {
          unresolvedResolvers: cg.contracts.unresolvedResolvers.total,
          unresolvedResolverItems: cg.contracts.unresolvedResolvers.items.slice(0, 10).map(u => ({
            file: emittedText(u.file), line: u.line, root: emittedText(u.root), reason: u.reason,
            ...(u.field ? { field: emittedText(u.field) } : {}),
            ...(u.symbol ? { symbol: emittedText(u.symbol) } : {}),
          })),
        } : {}),
        // Operations and RPCs no resolver map or registration binds: the code that serves them (a
        // code-first server, a style not read) is not rooted by them, so it may be listed here.
        ...(cg.contracts.unboundGraphqlOperations?.total ? { unboundGraphqlOperations: cg.contracts.unboundGraphqlOperations.total } : {}),
        ...(cg.contracts.unboundRpcs?.total ? { unboundRpcs: cg.contracts.unboundRpcs.total } : {}),
        // The ceiling, stated once whether or not a candidate reached the `high` branch.
        ...(unboundContract.legacyTruncated + unboundContract.namesOmitted > 0 ? {
          refusalsNotNamed: unboundContract.legacyTruncated + unboundContract.namesOmitted,
          refusalsNotNamedNote: 'This index cannot name these refused bindings (an artifact written before the names were carried, or past the name cap), so no candidate in this repository is rated high-confidence dead. Re-run `openlore analyze`.',
        } : {}),
        ...(cg.contracts.notAssessed?.length ? { notAssessed: cg.contracts.notAssessed.map(emittedText) } : {}),
        ...(cg.contracts.notes?.length ? { notes: cg.contracts.notes.map(emittedText) } : {}),
        note: 'A handler bound to a declared operation is a liveness root. These bindings were NOT made, so a handler that serves a declared endpoint may be listed as a candidate here — a candidate a refused registration or resolver names by symbol or class, or that is declared in the file of one whose implementation argument could not be read, is never rated high-confidence dead. Run `openlore analyze` after a specification changes; `certify_service_contract` grades the parity.',
      },
    } : {}),
    // What the route-inventory join rooted, and every route it refused to pin to one declaration
    // (change: root-framework-routes).
    routeInventoryRoots: {
      routesRead: routeRoots.routesRead,
      rooted: routeRoots.rootIds.size,
      byFramework: routeRoots.byFramework,
      ...(routeRoots.artifactBoundary ? { boundary: routeRoots.artifactBoundary } : {}),
    },
    ...(routeRoots.notAssessed ? { routeRootsNotAssessed: routeRoots.notAssessed } : {}),
    // `.d.ts` declarations are bodyless type declarations, not code — excluded from the
    // candidate set rather than rated, and counted here so the exclusion is visible.
    ...(ambientDeclarations.length > 0 ? {
      declarationsExcluded: {
        count: ambientDeclarations.length,
        files: [...new Set(ambientDeclarations.map(n => n.filePath))].sort().slice(0, 20),
        note: 'Declarations in TypeScript ambient declaration files (`.d.ts`) are bodyless — there is no code in them to be dead — so they are not dead-code candidates. Use `certify_public_surface` for the exported contract\'s shape.',
      },
    } : {}),
    // Receipts for every config-wired file that kept code live, and every config reference that
    // could not be resolved (change: add-framework-entry-point-adapters).
    externalWiring: externalWiringBlock(wiring.report, roots.filter(isWired)),
    byConfidence,
    candidateDead: finalRanked.slice(0, limit),
    ...(filePatternMatch ? { filePatternMatch } : {}),
    truncated: finalRanked.length > limit ? finalRanked.length - limit : 0,
    coverage: { languages, exportSignal },
    ...(federationBlock ? { federation: federationBlock } : {}),
    soundness: deadCodeSoundness(exportSignal, languages, wiring.report, unboundContract, [
      ...(routeRoots.artifactBoundary ? [routeRoots.artifactBoundary] : []),
      ...(routeRoots.notAssessed ? [`${routeRoots.notAssessed.total} inventoried route(s) did not pin to one declaration, so they rooted nothing (see routeRootsNotAssessed) — a handler that really serves a route can appear here.`] : []),
      ...generated.boundaries,
    ]),
    ...(parseHealthNote ? { parseHealthBoundary: parseHealthNote } : {}),
    confidenceBoundary: assembleBoundary({
      ...boundaryParts,
      extraCrossings: [
        ...crossingsOf(dynamicBoundaryCrossing(
          dynamicReport,
          finalRanked.map(r => r.file),
        )),
        // The listed bindings, and exported symbols a computed foreign name may reach.
        ...crossingsOf(ffiCrossingForSet(ffiIndex, ffiHedged.filter(n => finalRanked.some(r => r.name === n.name && r.file === n.filePath)), 'listed symbol(s)')),
        ...crossingsOf(absenceCrossing),
      ],
    }),
  };
}

/** `extraCrossings` takes a list; a helper keeps every call site from repeating the same ternary. */
function crossingsOf(crossing: KnownUnknowableCrossing | undefined): KnownUnknowableCrossing[] {
  return crossing ? [crossing] : [];
}

/** Files listed in the `externalWiring` receipt block, at most. */
const MAX_WIRED_FILES_LISTED = 50;

function externalWiringBlock(report: ExternalWiringReport, wiredRoots: FunctionNode[]): Record<string, unknown> {
  const rootsByFile = new Map<string, number>();
  for (const r of wiredRoots) rootsByFile.set(wiringKey(r.filePath), (rootsByFile.get(wiringKey(r.filePath)) ?? 0) + 1);
  const files = report.wired
    .filter(w => rootsByFile.has(w.file))
    .map(w => ({ file: w.file, receipts: w.receipts, roots: rootsByFile.get(w.file)! }));
  return {
    files: files.slice(0, MAX_WIRED_FILES_LISTED),
    ...(files.length > MAX_WIRED_FILES_LISTED ? { filesOmitted: files.length - MAX_WIRED_FILES_LISTED } : {}),
    boundaries: report.boundaries,
    ...(report.boundariesOmitted > 0 ? { boundariesOmitted: report.boundariesOmitted } : {}),
  };
}

function deadCodeSoundness(
  exportSignal: 'dependency-graph' | 'none',
  languages: string[],
  wiring?: ExternalWiringReport,
  contract?: UnboundContractScope,
  extra: readonly string[] = [],
): { posture: string; caveats: string[] } {
  const caveats = [
    'These are CANDIDATES, not deletion authority — never auto-delete based on this.',
    'Dynamic dispatch, reflection, DI, plugin registries, and framework routing invoke code invisibly to static analysis; such symbols can be flagged dead falsely.',
    'Public API consumed OUTSIDE this repo is not visible as a root and may appear dead — treat exported library symbols with caution.',
  ];
  if (exportSignal === 'none') {
    caveats.push('No dependency graph found — the "imported elsewhere" liveness signal is unavailable, so confidence is reduced. Run analyze_codebase to generate it.');
  }
  if (wiring) caveats.push(...externalWiringCaveats(wiring));
  // The contract cap's own boundary, for the READER of the response and not only the source: it
  // fires where a refusal names the symbol, its class or its file, and nowhere else.
  if (contract && (contract.symbols.size || contract.classes.size || contract.files.size)) {
    caveats.push('A refused contract binding (a gRPC registration or GraphQL resolver map the projection could not bind) caps a candidate only where the refusal names its symbol, its class, or the file that declares the registration — so this cap is a LOWER BOUND: an implementation object assembled in another module, and a registration style the scan does not read at all (see contractRootsNotAssessed.unboundRpcs), are not covered. Where the refusal names only a file, unrelated candidates in it are capped too.');
  }
  if (contract && contract.legacyTruncated + contract.namesOmitted > 0) {
    caveats.push(`${contract.legacyTruncated + contract.namesOmitted} refused contract binding(s) are not named by this index, so NO candidate here is rated high-confidence dead. Re-run \`openlore analyze\`.`);
  }
  const dynamic = languages.filter(l => DYNAMIC_LANGS.has(l));
  if (dynamic.length > 0) {
    caveats.push(`Dynamic languages present (${dynamic.join(', ')}): implicit exports and runtime dispatch make deadness unreliable — those candidates are capped at low confidence.`);
  }
  caveats.push(...extra);
  return { posture: 'candidates-not-authority', caveats };
}
