/**
 * Does each known use of a changed export still fit its new declaration?
 * (change: make-stop-quiet-and-fast, task 2.1.)
 *
 * The public-surface diff says an export changed and names the files that use it. That alone does
 * not say anything breaks: a session that added a required parameter and updated every caller has
 * nothing left to fix, and handing it back costs the agent a turn for no repair. This module
 * answers the narrower question the hand-back rule needs — is any KNOWN use incompatible with the
 * NEW declaration — and says so per use, with the line.
 *
 * It never reads the persisted index for the answer. Right after the agent's edits the index's
 * call-site argument counts are the ones from BEFORE them, which is exactly the state that made
 * the old rule wrong. Instead the defining file and the consumer files are re-extracted from the
 * working tree in ONE bounded {@link CallGraphBuilder} build, and the fresh edges are judged with
 * the same conservative rule as `edit-arity-mismatch` (`edit-verdict.ts`): only an exact,
 * unambiguous arity on both sides, a precisely resolved call site, and an exact argument count can
 * make a use incompatible. Anything else is `unchecked` — never silently compatible.
 *
 * The verdict is advisory evidence for one caller (the before-stop hand-back rule). It computes no
 * new finding code and changes no severity.
 */

import { CallGraphBuilder, serializeCallGraph } from '../../analyzer/call-graph.js';
import type { CallEdge, FunctionNode, SerializedCallGraph } from '../../analyzer/call-graph-types.js';
import { detectLanguage } from '../../analyzer/signature-extractor.js';
import { parseSignature, type SurfaceChangeKind } from '../../analyzer/public-surface.js';
import { readFileConfined } from '../../../utils/path-confinement.js';

/** The confidence tiers a precise verdict may rest on (the `edit-verdict.ts` set). */
const PRECISE_CALL_CONFIDENCES = new Set<CallEdge['confidence']>(['import', 're_export', 'same_file', 'self_cls']);

/** Files read and parsed for one whole check: a stop must stay inside its own limit. */
export const MAX_USE_FILES = 60;
/**
 * Bytes read for one whole check. Parsing costs roughly in proportion to this, and the whole
 * before-stop moment has 20 seconds for every check: measured on this branch, 4 MB of TypeScript
 * took 6.8 s to build, 1.5 MB takes 2.4 s. Uses past the cap are reported unchecked, never fitting.
 */
const MAX_USE_BYTES = 1536 * 1024;
/** Bytes read for one file: one generated or minified consumer must not take the whole budget. */
const MAX_USE_FILE_BYTES = 256 * 1024;
/**
 * Uses listed in a verdict; the totals stay exact past it. Exported: a caller that adds uses of
 * its own must keep the same cap, or one changed export fills the stop line (round 2 review).
 */
export const MAX_LISTED = 5;

/** One use of a changed export, as the consumer census found it. */
export interface KnownUse {
  /** Root-relative file of the using code. */
  file: string;
  /** How the census bound it (`call`, `import`, `module-import`, `unresolved-call`). */
  via?: string;
}

/** A changed export whose known uses are to be checked. */
export interface ChangedExportUses {
  name: string;
  /** Root-relative file of the declaration at HEAD. */
  file: string;
  changeKind: SurfaceChangeKind;
  /** The base-ref signature, when the symbol existed before. */
  before?: string;
  /** The head signature, when the symbol exists after. */
  after?: string;
  uses: readonly KnownUse[];
  /**
   * Call sites the index binds to this symbol's NAME ONLY (`confidence: 'external'`): a caller
   * that reached it through a dynamic `import()`, a computed member, or a module the index could
   * not resolve. None of them is in {@link uses} — the consumer census is built from resolved
   * edges and imports — so without them a census that lists one of two callers reads as complete
   * and a real break is never handed back (round 2 review). The binding is unproven, so a
   * mismatch here is `unchecked`, never a break.
   */
  nameOnlyCalls?: ReadonlyArray<{ file: string; line?: number; argCount?: number; argCountLowerBound?: boolean }>;
  /** Name-only call sites past the cap, so a verdict never reads as if it weighed them all. */
  nameOnlyCallsTruncated?: number;
}

/** One use named in a verdict. */
export interface NamedUse {
  file: string;
  line?: number;
  /** Why it is incompatible, or why it could not be checked. */
  detail: string;
  /**
   * The federated sibling repository the use is in, when it is not in this one. `file` is then
   * relative to that repository, and the cited-file freshness check skips it.
   */
  repo?: string;
}

/**
 * Whether the known uses of one changed export fit its new declaration.
 *
 * `incompatible` is a proven break at a named line. `unchecked` is a use this rule cannot settle —
 * spread arguments, a changed parameter or return type, a binding with no call it can attribute, a
 * file it could not read. `fits` counts the uses checked and found compatible. All three empty
 * means the export has no known use at all.
 */
export interface UseCompatibility {
  incompatible: NamedUse[];
  unchecked: NamedUse[];
  fits: number;
  /** Total incompatible uses, when more were found than `incompatible` lists. */
  incompatibleTotal?: number;
  /** Total unchecked uses, when more were found than `unchecked` lists. */
  uncheckedTotal?: number;
}

/** `required`/`total` call arity, when the declaration states one exactly. */
interface ExactArity { required: number; total: number }

/**
 * The exact call arity of a graph node, or undefined when it is not exact: no AST arity, an
 * overload, a variadic parameter, or an optional/defaulted one. The same refusals as
 * `edit-arity-mismatch`: an inexact arity can never prove a call wrong.
 */
function exactArity(node: FunctionNode | undefined): ExactArity | undefined {
  const a = node?.callArity;
  if (!a || a.overloaded || a.variadic || a.hasOptionalOrDefault) return undefined;
  return { required: a.required, total: a.total };
}

/**
 * Whether a parameter or the return type changed between the two signatures. An argument count
 * says nothing about a type, so such a change leaves every use unchecked. Unparsable on either
 * side counts as changed: nothing was proven about it.
 */
export function typeChanged(before: string | undefined, after: string | undefined, language: string): boolean {
  if (before === undefined || after === undefined) return true;
  if (before === after) return false;
  const b = parseSignature(before, language);
  const h = parseSignature(after, language);
  if (b.confidence === 'unparsed' || h.confidence === 'unparsed') return true;
  if (b.returnType !== h.returnType) return true;
  for (let i = 0; i < Math.min(b.params.length, h.params.length); i++) {
    if (b.params[i].type !== h.params[i].type) return true;
  }
  return false;
}

/**
 * One index over the whole graph: the declaring node of each `file::name`, and every call edge by
 * callee and by calling file. Built ONCE per {@link checkKnownUses}: rescanning all nodes and all
 * edges for each changed export is quadratic, and this runs inside the stop's budget.
 */
interface GraphIndex {
  nodeOf: Map<string, FunctionNode>;
  callsTo: Map<string, Map<string, CallEdge[]>>;
}

function indexGraph(graph: SerializedCallGraph): GraphIndex {
  const nodeOf = new Map<string, FunctionNode>();
  const fileOf = new Map<string, string>();
  for (const n of graph.nodes) {
    fileOf.set(n.id, n.filePath);
    const key = `${n.filePath}::${n.name}`;
    if (!n.isExternal && !nodeOf.has(key)) nodeOf.set(key, n);
  }
  const callsTo = new Map<string, Map<string, CallEdge[]>>();
  for (const e of graph.edges) {
    const file = fileOf.get(e.callerId);
    if (file === undefined) continue;
    const byFile = callsTo.get(e.calleeId) ?? callsTo.set(e.calleeId, new Map()).get(e.calleeId)!;
    (byFile.get(file) ?? byFile.set(file, []).get(file)!).push(e);
  }
  return { nodeOf, callsTo };
}

/**
 * The binding statements this rule recognizes. Each one must match a WHOLE statement, so what is
 * left after removing them is code. Deliberately narrow: an occurrence this cannot account for
 * leaves the name standing, which makes the file a use.
 */
const BINDING_CLAUSES: readonly RegExp[] = [
  // `import { a, b } from 'm'`, `export { a } from 'm'`, `export type { a } from 'm'`, over any
  // number of lines. No nested brace can appear in a clause, which bounds the match.
  /\b(?:import|export)\s+(?:type\s+)?\{[^{}]*\}\s*from\s*['"][^'"\n]*['"]\s*;?/g,
  // `export * from 'm'`, `export * as ns from 'm'`.
  /\bexport\s+\*(?:\s+as\s+[\w$]+)?\s+from\s*['"][^'"\n]*['"]\s*;?/g,
  // `import d from 'm'`, `import * as ns from 'm'`, `import d, { a } from 'm'`, `import 'm'`. The
  // body may hold no `;`, `(`, `)`, `=` or brace beyond the clause, so it cannot run past the
  // statement into code.
  /\bimport[ \t]+(?:type[ \t]+)?[\w$*,{} \t]*?from[ \t]*['"][^'"\n]*['"][ \t]*;?/g,
  /\bimport[ \t]*['"][^'"\n]*['"][ \t]*;?/g,
  // Python and other languages with no specifier string: `from pkg.mod import a, b`, with or
  // without parentheses, and `import pkg.mod as alias`. Whole line, by itself.
  /^[ \t]*from\s+[\w.]+\s+import\s+\(?[\w\s,*]*\)?[ \t]*$/gm,
  /^[ \t]*import\s+[\w.]+(?:\s+as\s+[\w$]+)?[ \t]*$/gm,
];

/**
 * Whether `text` binds `name` and never uses it: the name occurs only inside a binding statement.
 *
 * The call graph cannot answer this. A barrel (`export { greet } from './api.js'`) and a file that
 * calls the symbol through a local binding (`const f = greet; f('x')`) both leave NO edge of that
 * name, and a file whose parse failed leaves no edge at all — so "no edge" is not proof that the
 * file passes no argument, and treating it as proof silenced real breaks (round 3 review).
 *
 * The rule REMOVES the binding statements it recognizes and then asks whether the name still
 * occurs. It therefore fails closed: a shape it does not recognize, a statement joined to an
 * import by a semicolon, a minified line, `import.meta`, a dynamic `import(`, a comment or a
 * string holding the name — each leaves the name standing and makes the file a use. Excusing the
 * REST of a line that merely began with `import` is what let six real breaks through the first
 * attempt at this (round 4 review). A wrong `true` is a break nobody mentions; a wrong `false`
 * costs one hand-back the agent can dismiss.
 */
export function bindsWithoutUsing(text: string, name: string): boolean {
  const occurs = new RegExp(`(?<![\\w$])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w$])`);
  if (!occurs.test(text)) return true;
  let rest = text;
  for (const clause of BINDING_CLAUSES) rest = rest.replace(clause, ' ');
  return !occurs.test(rest);
}

/** An empty verdict: nothing was checked and nothing is claimed. */
function emptyVerdict(): UseCompatibility {
  return { incompatible: [], unchecked: [], fits: 0 };
}

/** Cap the listed uses, keeping the exact totals. */
function capped(v: { incompatible: NamedUse[]; unchecked: NamedUse[]; fits: number }): UseCompatibility {
  return {
    incompatible: v.incompatible.slice(0, MAX_LISTED),
    unchecked: v.unchecked.slice(0, MAX_LISTED),
    fits: v.fits,
    ...(v.incompatible.length > MAX_LISTED ? { incompatibleTotal: v.incompatible.length } : {}),
    ...(v.unchecked.length > MAX_LISTED ? { uncheckedTotal: v.unchecked.length } : {}),
  };
}

/**
 * Judge one changed export's uses against a freshly built graph of the working tree.
 *
 * Exported for tests: `graph` is the build over the defining and consumer files, `readFiles` the
 * files that build actually covers (a use in a file left out is unchecked, never compatible).
 */
export function judgeUses(change: ChangedExportUses, graph: SerializedCallGraph | undefined, readFiles: ReadonlySet<string>, index?: GraphIndex, textOf?: ReadonlyMap<string, string>): UseCompatibility {
  const incompatible: NamedUse[] = [];
  const unchecked: NamedUse[] = [];
  let fits = 0;
  if (!change.uses.length) return emptyVerdict();

  // A declaration that is gone (removed, renamed away, or no longer exported) cannot accept any
  // use of the old name: every known use is a break, whatever its shape.
  if (change.changeKind === 'removed' || change.changeKind === 'renamed' || change.changeKind === 'visibility-reduced') {
    const gone = change.changeKind === 'renamed'
      ? `still uses ${change.name}, which this diff renamed`
      : change.changeKind === 'visibility-reduced'
        ? `uses ${change.name}, which this diff stopped exporting`
        : `uses ${change.name}, which this diff removed`;
    for (const u of change.uses) incompatible.push({ file: u.file, detail: gone });
    return capped({ incompatible, unchecked, fits });
  }

  // Only a surviving declaration whose signature changed may be judged on an argument count. Any
  // other kind (today `added`, and whatever is added to the union later) is left unchecked: an
  // arity says nothing about it, and `fits` must never be reached by a kind nobody weighed.
  if (change.changeKind !== 'signature') {
    for (const u of change.uses) unchecked.push({ file: u.file, detail: `a ${change.changeKind} export is not checked against an argument count` });
    return capped({ incompatible, unchecked, fits });
  }

  if (!graph) {
    for (const u of change.uses) unchecked.push({ file: u.file, detail: 'the working tree could not be re-read to check this use' });
    return capped({ incompatible, unchecked, fits });
  }

  const idx = index ?? indexGraph(graph);
  const node = idx.nodeOf.get(`${change.file}::${change.name}`);
  const arity = exactArity(node);
  const language = detectLanguage(change.file);
  // One reason for the whole export: the new declaration states no exact arity, or a type changed.
  const blanket = !node
    ? `the new declaration of ${change.name} could not be read from the working tree`
    : !arity
      ? `the new declaration of ${change.name} has no exact argument count (an overload, a variadic, or an optional parameter)`
      : typeChanged(change.before, change.after, language)
        ? `a parameter or return type of ${change.name} changed, which an argument count cannot settle`
        : undefined;
  if (blanket) {
    for (const u of change.uses) unchecked.push({ file: u.file, detail: blanket });
    return capped({ incompatible, unchecked, fits });
  }

  const byFile = idx.callsTo.get(node!.id) ?? new Map<string, CallEdge[]>();
  for (const u of change.uses) {
    if (!readFiles.has(u.file)) {
      unchecked.push({ file: u.file, detail: 'this file was not re-read (past the check\'s read budget)' });
      continue;
    }
    const edges = byFile.get(u.file) ?? [];
    if (!edges.length) {
      // A file that only binds the symbol passes it no argument, so the new arity cannot break it:
      // a barrel that re-exports it, or a module that only re-imports it. That is not an unchecked
      // use — counting it as one forced a `decide` hand-back on a change whose every caller was
      // updated, which is the quiet case this change exists for (round 2 review).
      //
      // The file's TEXT decides, not the graph: a file that calls the symbol through a local
      // binding (`const f = greet; f('x')`) and a file whose parse failed leave no edge of that
      // name either, and dropping those silenced real breaks (round 3 review).
      const text = textOf?.get(u.file);
      if (text !== undefined && bindsWithoutUsing(text, change.name)) continue;
      unchecked.push({ file: u.file, detail: `no call to ${change.name} could be attributed in this file, so its use is not checked` });
      continue;
    }
    for (const e of edges) {
      const line = e.line;
      if (e.argCountLowerBound) {
        unchecked.push({ file: u.file, ...(line ? { line } : {}), detail: `spread arguments make the count at this call a lower bound` });
        continue;
      }
      if (!PRECISE_CALL_CONFIDENCES.has(e.confidence) || (e.kind !== undefined && e.kind !== 'calls') || e.argCount === undefined) {
        unchecked.push({ file: u.file, ...(line ? { line } : {}), detail: `this call site is not resolved precisely enough to check its arguments` });
        continue;
      }
      if (e.argCount >= arity!.required && e.argCount <= arity!.total) { fits++; continue; }
      incompatible.push({
        file: u.file, ...(line ? { line } : {}),
        detail: `supplies ${e.argCount} argument(s) to ${change.name}, whose new arity is ${arity!.required === arity!.total ? arity!.total : `${arity!.required}-${arity!.total}`}`,
      });
    }
  }
  // A call site the index knows only by name, in a file no consumer entry names: a dynamic
  // `import()`, a computed member, an unresolved module. Its binding is unproven, so it is never a
  // break — but when its argument count does not fit the new declaration it is a use this rule
  // cannot settle, and the agent must weigh it rather than be told every use fits. One that fits
  // is left silent: a same-named call elsewhere in the repository is not evidence of anything.
  const consumerFiles = new Set(change.uses.map(u => u.file));
  for (const c of change.nameOnlyCalls ?? []) {
    if (consumerFiles.has(c.file) || c.file === change.file) continue;
    if (c.argCountLowerBound || c.argCount === undefined) continue;
    if (c.argCount >= arity!.required && c.argCount <= arity!.total) continue;
    unchecked.push({
      file: c.file, ...(c.line ? { line: c.line } : {}),
      detail: `a call to ${change.name} by name only supplies ${c.argCount} argument(s), which the new arity ${arity!.required === arity!.total ? arity!.total : `${arity!.required}-${arity!.total}`} does not accept; the index could not prove it binds to this declaration`,
    });
  }
  if (change.nameOnlyCallsTruncated) {
    unchecked.push({
      file: change.file,
      detail: `at least ${change.nameOnlyCallsTruncated} further call site(s) known only by the name ${change.name} were not weighed`,
    });
  }
  return capped({ incompatible, unchecked, fits });
}

/**
 * Check the known uses of every changed export against the working tree.
 *
 * Reads the defining and consumer files (root-relative, confined to `root`) up to
 * {@link MAX_USE_FILES} / {@link MAX_USE_BYTES}, builds ONE call graph over them, and judges each
 * export. A file left out, an unreadable file, or a failed build leaves the uses it covers
 * unchecked. Never throws.
 */
export async function checkKnownUses(root: string, changes: readonly ChangedExportUses[]): Promise<Map<string, UseCompatibility>> {
  const out = new Map<string, UseCompatibility>();
  const key = (c: ChangedExportUses): string => `${c.file}::${c.name}`;
  if (!changes.length) return out;

  // Only a surviving declaration needs the working tree; a removed or renamed one is settled above.
  const needsGraph = changes.filter(c => c.changeKind === 'signature');
  if (!needsGraph.length) {
    for (const c of changes) out.set(key(c), judgeUses(c, undefined, new Set()));
    return out;
  }

  // Declaration files first: without one its export cannot be judged at all. A Set, and it stops
  // at the cap: `includes` over a list that grows with every use is quadratic and synchronous, so
  // no time limit could interrupt it (round 1 review).
  const wantedSet = new Set<string>(needsGraph.map(c => c.file));
  outer: for (const c of needsGraph) {
    for (const u of c.uses) {
      if (wantedSet.size >= MAX_USE_FILES) break outer;
      wantedSet.add(u.file);
    }
  }
  const wanted = [...wantedSet];

  const files: Array<{ path: string; content: string; language: string }> = [];
  const read = new Set<string>();
  let bytes = 0;
  for (const path of wanted.slice(0, MAX_USE_FILES)) {
    const content = await readFileConfined(root, path, MAX_USE_FILE_BYTES).catch(() => undefined);
    if (content === undefined) continue;
    bytes += Buffer.byteLength(content);
    if (bytes > MAX_USE_BYTES) break;
    files.push({ path, content, language: detectLanguage(path) });
    read.add(path);
  }

  let graph: SerializedCallGraph | undefined;
  try {
    graph = files.length ? serializeCallGraph(await new CallGraphBuilder().build(files)) : undefined;
  } catch {
    graph = undefined;
  }
  const index = graph ? indexGraph(graph) : undefined;
  // The text of each file that was read: what proves a file only BINDS the symbol.
  const textOf = new Map(files.map(f => [f.path, f.content]));
  for (const c of changes) out.set(key(c), judgeUses(c, graph, read, index, textOf));
  return out;
}
