/**
 * The first-touch briefing of a file (change: add-first-touch-file-briefing; ADR-0038).
 *
 * The first time in a session the agent reads a file (`after-read`), or edits one it has not read
 * (`before-edit`), the hook states at most six lines about it, each a fact from the index with its
 * proof, from a closed list:
 *
 *   1. callers in other files: the up-to-3 symbols with the most calling functions outside the file;
 *   2. accepted decisions and memories anchored to it whose anchors are fresh, and one line counting
 *      the drifted or orphaned ones (never their text);
 *   3. contracts served from it: its indexed HTTP routes with their indexed in-repo HTTP callers, and
 *      its symbols used from other packages;
 *   4. at `before-edit` only: the test files that assert on its symbols, or that none does.
 *
 * Exact or silent: a line whose fact is empty is left out; a file not in the index gets nothing.
 * Callers count only resolved edges (import, re-export, type-inferred receivers), never a name-only
 * match. A symbol the session was already served (`orient`, `blast_radius`, …) is left out. When the
 * file changed since the index was built, the first line says so and only the decision and memory
 * lines follow: those are checked against the file's current text, the others are not.
 *
 * Read-only, local, no LLM.
 */
import { createHash } from 'node:crypto';
import { closeSync, constants as fsConstants, existsSync, fstatSync, openSync, readSync } from 'node:fs';
import { join, posix } from 'node:path';
import { OPENLORE_ANALYSIS_SUBDIR, OPENLORE_DIR, SOURCE_SCAN_MAX_FILE_BYTES } from '../../constants.js';
import type { CallEdge, EdgeConfidence, FunctionNode } from '../analyzer/call-graph-types.js';
import { isTestFile } from '../analyzer/test-file.js';
import type { PushedKind, PushedRefs } from './hook-session.js';
import type { EdgeStore } from './edge-store.js';

export type FileBriefingMoment = 'after-read' | 'before-edit';

/** The line kinds of the closed list, in the order they are printed. */
export const FILE_BRIEFING_KINDS = ['stale', 'callers', 'governance', 'governance-withheld', 'routes', 'packages', 'tests'] as const;
export type FileBriefingKind = typeof FILE_BRIEFING_KINDS[number];

export interface FileBriefingLine {
  kind: FileBriefingKind;
  text: string;
  /** What the line names, for the evidence-yield record. */
  pushed?: PushedRefs & { kind: PushedKind };
}

export interface FileBriefingOptions {
  /** Functions already served this session (name and root-relative file): their facts are left out. */
  served?: ReadonlyArray<{ name: string; file: string }>;
}

/** Most lines one briefing prints. */
export const MAX_BRIEFING_LINES = 6;
/** Longest line; the hook's before-edit budget (1,600 characters) holds six of them. */
export const MAX_LINE_CHARS = 250;
/** Symbols, files, and items named per line. */
const MAX_SYMBOLS = 3;
const MAX_CALLER_FILES = 2;
const MAX_GOVERNANCE = 3;
const MAX_ROUTES = 3;
const MAX_TEST_FILES = 3;
/** Symbols whose test evidence is classified (the `select_tests` cap). */
const MAX_EVIDENCE_SYMBOLS = 20;
/** Incoming edges read for one file; past it the caller lines are not assessed. */
const MAX_INCOMING_EDGES = 20_000;

/** Edge resolutions that name the callee exactly. `name_only`, `type_name`, `synthesized` and `external` do not. */
const EXACT_EDGES: ReadonlySet<EdgeConfidence> = new Set<EdgeConfidence>(['import', 're_export', 'type_inference', 'receiver_inferred', 'self_cls']);

/**
 * The proof of a line built from call edges, and its limit: a call in module scope or in an unnamed
 * callback has no calling function in the index, so it is not counted.
 */
const CALL_PROOF = 'Proof: resolved call edges; calls outside named functions are not counted.';

/** Decision statuses that are accepted: approved by a person or the autopilot, or synced to the specs. */
const ACCEPTED_DECISIONS: ReadonlySet<string> = new Set(['approved', 'auto-approved', 'synced']);

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const symbolName = (n: FunctionNode) => (n.className ? `${n.className}.${n.name}` : n.name);

/** Cut a line to the limit on a code point boundary. */
function capLine(text: string): string {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length > MAX_LINE_CHARS ? `${one.slice(0, MAX_LINE_CHARS - 1).replace(/[\uD800-\uDBFF]$/, '')}…` : one;
}

/**
 * The first candidate that fits the line limit, else the last one cut. Candidates go from the most
 * named to the fewest, so a long line drops whole names (and counts them), never half of one.
 */
function fitted(candidates: readonly string[]): string {
  return candidates.find(c => c.length <= MAX_LINE_CHARS) ?? candidates[candidates.length - 1];
}

/** A short, screened quote of repository text (a decision title, a memory's content). */
function quote(text: string, emittedText: (t: string) => string, max = 70): string {
  const clean = emittedText(text.slice(0, 600)).replace(/\s+/g, ' ').trim();
  return `"${clean.length > max ? `${clean.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '')}…` : clean}"`;
}

/** The sha256 of a regular file's bytes (the index's file hash), or undefined when it cannot be read. */
function currentHash(abs: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(abs, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0));
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > SOURCE_SCAN_MAX_FILE_BYTES) return undefined;
    const buf = Buffer.allocUnsafe(st.size);
    let read = 0;
    while (read < st.size) {
      const n = readSync(fd, buf, read, st.size - read, read);
      if (n === 0) break;
      read += n;
    }
    return createHash('sha256').update(buf.subarray(0, read)).digest('hex');
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch { /* closed */ }
  }
}

/**
 * The briefing lines for `file` (root-relative, forward slashes) at `moment`, or none. Never
 * throws: a source that cannot be read gives no line.
 */
export async function renderFileBriefing(root: string, file: string, moment: FileBriefingMoment, opts: FileBriefingOptions = {}): Promise<FileBriefingLine[]> {
  const dir = join(root, OPENLORE_DIR, OPENLORE_ANALYSIS_SUBDIR);
  const { EdgeStore: Store } = await import('./edge-store.js');
  if (!Store.exists(dir)) return [];
  let store: EdgeStore;
  try { store = Store.open(Store.dbPath(dir)); } catch { return []; }
  try {
    if (store.notReady) return [];
    // A file the index did not read is not briefed at all.
    const indexed = store.getFileHash(file);
    if (!indexed) return [];
    const stale = currentHash(join(root, file)) !== indexed || store.isFileStale(file);
    const { emittedText } = await import('./generated-file-guard.js');
    const lines: FileBriefingLine[] = [];
    if (stale) {
      lines.push({ kind: 'stale', text: `${emittedText(file)} changed since the index was built, so its callers, contracts and tests are not shown; run \`openlore analyze\` to index it.` });
    }
    const served = new Set((opts.served ?? []).map(s => `${s.file}\0${s.name}`));
    const nodes = stale ? [] : store.getNodesForFile(file).filter(n => !n.isExternal && !n.isTest && !served.has(`${file}\0${n.name}`));
    const callers = stale ? undefined : callersFromOtherFiles(store, file, nodes);
    if (callers) {
      const line = callersLine(file, callers, emittedText);
      if (line) lines.push(line);
    }
    lines.push(...(await governanceLines(root, file, emittedText)));
    if (!stale) {
      const route = await routesLine(root, file, store, emittedText);
      if (route) lines.push(route);
      if (callers) {
        const pkg = packagesLine(root, file, callers, emittedText);
        if (pkg) lines.push(pkg);
      }
      if (moment === 'before-edit') {
        const tests = await testsLine(root, file, emittedText);
        if (tests) lines.push(tests);
      }
    }
    return lines.slice(0, MAX_BRIEFING_LINES).map(l => ({ ...l, text: capLine(l.text) }));
  } catch {
    return [];
  } finally {
    try { store.close(); } catch { /* closed */ }
  }
}

/** One symbol of the file and the functions in other files that call it over an exact edge. */
interface SymbolCallers { node: FunctionNode; callers: Map<string, string> /* caller id → caller file */ }

/**
 * The symbols of `file` called from functions in other non-test files over an exact edge, or
 * undefined when the file's incoming edges are past the read cap (not assessed, never "none").
 */
function callersFromOtherFiles(store: { getEdgesForFile(f: string): { incoming: CallEdge[] }; getNode(id: string): FunctionNode | null }, file: string, nodes: readonly FunctionNode[]): SymbolCallers[] | undefined {
  const own = new Map(nodes.map(n => [n.id, n]));
  if (!own.size) return [];
  const incoming = store.getEdgesForFile(file).incoming;
  if (incoming.length > MAX_INCOMING_EDGES) return undefined;
  const callerFile = new Map<string, string | null>();
  const fileOf = (id: string): string | null => {
    let f = callerFile.get(id);
    if (f === undefined) {
      const n = store.getNode(id);
      f = n && !n.isExternal && !n.isTest ? n.filePath : null;
      callerFile.set(id, f);
    }
    return f;
  };
  const by = new Map<string, SymbolCallers>();
  for (const e of incoming) {
    if ((e.kind ?? 'calls') !== 'calls' || !EXACT_EDGES.has(e.confidence)) continue;
    const node = own.get(e.calleeId);
    if (!node) continue;
    const from = fileOf(e.callerId);
    if (!from || from === file || isTestFile(from)) continue;
    const entry = by.get(node.id) ?? { node, callers: new Map() };
    entry.callers.set(e.callerId, from);
    by.set(node.id, entry);
  }
  return [...by.values()].sort((a, b) => b.callers.size - a.callers.size || cmp(symbolName(a.node), symbolName(b.node)));
}

/** Caller files, the most calling functions first, then by path. */
function rankedFiles(callers: ReadonlyMap<string, string>): string[] {
  const count = new Map<string, number>();
  for (const f of callers.values()) count.set(f, (count.get(f) ?? 0) + 1);
  return [...count.keys()].sort((a, b) => count.get(b)! - count.get(a)! || cmp(a, b));
}

function callersLine(file: string, symbols: readonly SymbolCallers[], emittedText: (t: string) => string): FileBriefingLine | undefined {
  if (!symbols.length) return undefined;
  const build = (k: number, f: number) => {
    const shown = symbols.slice(0, k);
    const parts = shown.map(s => {
      const files = rankedFiles(s.callers);
      const listed = files.slice(0, f);
      const more = files.length - listed.length;
      const list = listed.length ? ` (${listed.map(emittedText).join(', ')}${more ? `, ${more} more` : ''})` : '';
      return `${emittedText(symbolName(s.node))}: ${plural(s.callers.size, 'calling function')} in ${plural(files.length, 'file')}${list}`;
    });
    const rest = symbols.length - shown.length;
    return {
      shown, f,
      text: `Callers in other files: ${parts.join('; ')}${rest ? `; ${plural(rest, 'more symbol')} with such callers` : ''}. ${CALL_PROOF}`,
    };
  };
  const tries = [];
  for (let k = Math.min(MAX_SYMBOLS, symbols.length); k >= 1; k--) for (let f = MAX_CALLER_FILES; f >= 0; f--) tries.push(build(k, f));
  const text = fitted(tries.map(t => t.text));
  const pick = tries.find(t => t.text === text)!;
  const named = pick.shown.flatMap(s => rankedFiles(s.callers).slice(0, pick.f));
  return {
    kind: 'callers',
    text,
    pushed: { kind: 'first-touch-callers', files: [...new Set(named)], symbols: pick.shown.map(s => ({ name: s.node.name, file })) },
  };
}

/** Accepted decisions and memories anchored to the file: fresh ones named, the rest counted. */
async function governanceLines(root: string, file: string, emittedText: (t: string) => string): Promise<FileBriefingLine[]> {
  try {
    const [{ loadMemoryStore }, { loadDecisionStore }, { AnchorContext }, { memoryFreshness, decisionAnchors }, { isWellFormedMemory }, { supersededDecisionIds }] = await Promise.all([
      import('../decisions/memory-store.js'),
      import('../decisions/store.js'),
      import('../decisions/anchor-adapter.js'),
      import('../decisions/anchor.js'),
      import('./mcp-handlers/memory-triggers.js'),
      import('./mcp-handlers/reversals.js'),
    ]);
    // Read-only: a briefing never moves a damaged store aside.
    const [mem, dec] = await Promise.all([loadMemoryStore(root, { readOnly: true }), loadDecisionStore(root, { readOnly: true })]);
    const touches = (anchors: ReadonlyArray<{ filePath: string }>) => anchors.some(a => a.filePath === file);
    const superseded = supersededDecisionIds(dec.decisions);
    const decisions = dec.decisions
      .filter(d => ACCEPTED_DECISIONS.has(d.status) && !superseded.has(d.id) && touches(decisionAnchors(d)))
      .sort((a, b) => cmp(a.id, b.id));
    const memories = mem.memories.filter(isWellFormedMemory).filter(m => !m.invalidatedAt && touches(m.anchors)).sort((a, b) => cmp(a.id, b.id));
    if (!decisions.length && !memories.length) return [];
    const ctx = AnchorContext.open(root);
    // Without a graph, no anchor can be checked: nothing is served as fact.
    if (!ctx) return [{ kind: 'governance-withheld', text: `${plural(decisions.length + memories.length, 'anchored decision or memory', 'anchored decisions or memories')} on this file could not be checked (no index), so their text is not shown; \`recall\` lists them.` }];
    const fresh: Array<{ kind: 'decision' | 'memory'; id: string; text: string }> = [];
    let withheld = 0;
    try {
      const view = ctx.freshnessView();
      // The worst verdict of all its anchors: a record half of whose ground moved is not served as fact.
      for (const d of decisions) {
        if (memoryFreshness(decisionAnchors(d), view).freshness === 'fresh') fresh.push({ kind: 'decision', id: emittedText(d.id), text: d.title });
        else withheld++;
      }
      for (const m of memories) {
        if (memoryFreshness(m.anchors, view).freshness === 'fresh') fresh.push({ kind: 'memory', id: emittedText(m.id), text: m.content });
        else withheld++;
      }
    } finally {
      ctx.close();
    }
    const out: FileBriefingLine[] = [];
    if (fresh.length) {
      const build = (k: number, q: number) => {
        const more = fresh.length - k;
        const items = fresh.slice(0, k).map(f => `${f.kind} ${f.id}${q ? ` ${quote(f.text, emittedText, q)}` : ''}`);
        return `Anchored to this file: ${items.join('; ')}${more > 0 ? `; ${more} more` : ''}. Proof: their anchors, checked fresh against the current text.`;
      };
      const tries: string[] = [];
      for (let k = Math.min(MAX_GOVERNANCE, fresh.length); k >= 1; k--) for (const q of [70, 40, 0]) tries.push(build(k, q));
      out.push({ kind: 'governance', text: fitted(tries) });
    }
    if (withheld) out.push({ kind: 'governance-withheld', text: `${plural(withheld, 'anchored decision or memory', 'anchored decisions or memories')} on this file ${withheld === 1 ? 'is' : 'are'} drifted or orphaned, so ${withheld === 1 ? 'its' : 'their'} text is not shown; \`recall\` lists them.` });
    return out;
  } catch {
    return [];
  }
}

/** The file's indexed HTTP routes, each with its indexed in-repo HTTP callers. */
async function routesLine(root: string, file: string, store: { getNodesForFile(f: string): FunctionNode[]; getCallers(id: string): CallEdge[]; getNode(id: string): FunctionNode | null }, emittedText: (t: string) => string): Promise<FileBriefingLine | undefined> {
  const { indexedRoutes } = await import('./mcp-handlers/service-contract.js');
  const { HTTP_METHODS } = await import('../analyzer/contract/openapi.js');
  const concrete = new Set<string>(HTTP_METHODS.map(m => m.toUpperCase()));
  const routes = ((await indexedRoutes(root).catch(() => undefined)) ?? [])
    .filter(r => r.file === file && concrete.has(r.method.toUpperCase()))
    .sort((a, b) => cmp(a.path, b.path) || cmp(a.method.toUpperCase(), b.method.toUpperCase()));
  const seen = new Set<string>();
  const unique = routes.filter(r => {
    const k = `${r.method.toUpperCase()} ${r.path}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  if (!unique.length) return undefined;
  const nodes = store.getNodesForFile(file).filter(n => !n.isExternal);
  const parts = unique.slice(0, MAX_ROUTES).map(r => {
    const op = `${r.method.toUpperCase()} ${emittedText(r.path)}`;
    const simple = r.handler.split('.').pop() ?? '';
    const handlers = simple ? nodes.filter(n => n.name === simple) : [];
    // The http_endpoint edges point at the handler node; an inline or ambiguous handler has none to count.
    if (handlers.length !== 1) return `${op} (handler not a single indexed function: its HTTP callers are not assessed)`;
    const sites = store.getCallers(handlers[0].id).filter(e => e.confidence === 'http_endpoint');
    const files = new Set(sites.map(e => store.getNode(e.callerId)?.filePath).filter((f): f is string => !!f));
    return sites.length
      ? `${op} (${emittedText(handlers[0].name)}: ${plural(sites.length, 'HTTP call site')} in ${plural(files.size, 'file')} of this repository ${sites.length === 1 ? 'reaches' : 'reach'} it)`
      : `${op} (${emittedText(handlers[0].name)}: no indexed HTTP call site in this repository reaches it)`;
  });
  const build = (k: number) => {
    const more = unique.length - k;
    return `Serves ${parts.slice(0, k).join('; ')}${more > 0 ? `; ${plural(more, 'more route')}` : ''}. Proof: the route inventory and HTTP call edges; calls outside named functions or this repository are not counted.`;
  };
  return { kind: 'routes', text: fitted(parts.map((_, i) => build(parts.length - i))) };
}

/** The nearest directory at or above `file`'s directory (root-relative, '' for the root) with a package.json. */
function packageOf(root: string, file: string, cache: Map<string, string | null>): string | null {
  const chain: string[] = [];
  let found: string | null = null;
  for (let d = posix.dirname(file); ; d = posix.dirname(d)) {
    const key = d === '.' ? '' : d;
    const known = cache.get(key);
    if (known !== undefined) { found = known; break; }
    chain.push(key);
    if (existsSync(join(root, key, 'package.json'))) { found = key; break; }
    if (key === '') break;
  }
  for (const k of chain) cache.set(k, found);
  return found;
}

/** The file's symbols used from files in other packages (a package: the nearest package.json). */
function packagesLine(root: string, file: string, symbols: readonly SymbolCallers[], emittedText: (t: string) => string): FileBriefingLine | undefined {
  const cache = new Map<string, string | null>();
  const own = packageOf(root, file, cache);
  if (own === null) return undefined;
  const used = symbols.map(s => {
    const files = new Set<string>();
    const pkgs = new Set<string>();
    for (const f of s.callers.values()) {
      const p = packageOf(root, f, cache);
      if (p === null || p === own) continue;
      files.add(f);
      pkgs.add(p);
    }
    return { s, files, pkgs };
  }).filter(u => u.pkgs.size).sort((a, b) => b.files.size - a.files.size || cmp(symbolName(a.s.node), symbolName(b.s.node)));
  if (!used.length) return undefined;
  const build = (k: number, n: number) => {
    const shown = used.slice(0, k);
    const parts = shown.map(u => {
      const pkgs = [...u.pkgs].sort(cmp);
      const list = n ? ` (${pkgs.slice(0, n).map(p => emittedText(p || '.')).join(', ')}${pkgs.length > n ? `, ${pkgs.length - n} more` : ''})` : '';
      return `${emittedText(symbolName(u.s.node))}: ${plural(u.files.size, 'file')} in ${plural(pkgs.length, 'package')}${list}`;
    });
    const rest = used.length - shown.length;
    return { shown, text: `Used from other packages: ${parts.join('; ')}${rest ? `; ${plural(rest, 'more symbol')}` : ''}. ${CALL_PROOF} A package is the nearest package.json.` };
  };
  const tries = [];
  for (let k = Math.min(MAX_SYMBOLS, used.length); k >= 1; k--) for (const n of [2, 1, 0]) tries.push(build(k, n));
  const text = fitted(tries.map(t => t.text));
  const pick = tries.find(t => t.text === text)!;
  return {
    kind: 'packages',
    text,
    // It names packages, not files: only its symbols can show it was followed.
    pushed: { kind: 'first-touch-callers', symbols: pick.shown.map(u => ({ name: u.s.node.name, file })) },
  };
}

/** At before-edit: the test files that assert on the file's symbols, or that none does. */
async function testsLine(root: string, file: string, emittedText: (t: string) => string): Promise<FileBriefingLine | undefined> {
  if (isTestFile(file)) return undefined;
  const { readCachedContext } = await import('./mcp-handlers/utils.js');
  const ctx = await readCachedContext(root).catch(() => null);
  const cg = ctx?.callGraph;
  if (!cg) return undefined;
  const seeds = cg.nodes.filter(n => n.filePath === file && !n.isExternal && !n.isTest).sort((a, b) => cmp(a.id, b.id));
  if (!seeds.length) return undefined;
  const { symbolTestEvidence, newEvidenceCache } = await import('../analyzer/test-evidence.js');
  const cache = newEvidenceCache();
  const assessed = seeds.slice(0, MAX_EVIDENCE_SYMBOLS);
  const asserting = new Set<string>();
  let complete = assessed.length === seeds.length;
  for (const seed of assessed) {
    const ev = await symbolTestEvidence(root, cg, seed, cache);
    for (const r of ev.relationships) if (r.class === 'asserts-on' && r.recognized) asserting.add(r.testFile);
    // Asserting files past the listing cap still count in `strongest`, never in the listed names.
    if (ev.strongest === 'asserts-on' && !ev.relationships.some(r => r.class === 'asserts-on')) complete = false;
    if (!ev.complete) complete = false;
  }
  if (asserting.size) {
    const files = [...asserting].sort(cmp);
    const listed = files.slice(0, MAX_TEST_FILES);
    return {
      kind: 'tests',
      text: `Tests that assert on its symbols: ${listed.map(emittedText).join(', ')}${files.length > listed.length ? `, ${files.length - listed.length} more` : ''}. Proof: asserts-on test evidence.`,
      pushed: { kind: 'first-touch-tests', tests: listed },
    };
  }
  if (!complete) {
    return { kind: 'tests', text: `Asserting tests are not assessed for it: ${seeds.length > MAX_EVIDENCE_SYMBOLS ? `it has ${seeds.length} symbols, past the ${MAX_EVIDENCE_SYMBOLS} classified` : 'a linked test file was past a cap, unreadable, or in an unrecognized framework'}.` };
  }
  return { kind: 'tests', text: `No recognized test asserts on its symbols (${plural(seeds.length, 'symbol')} checked). Proof: test evidence from the index.` };
}
