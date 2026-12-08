/**
 * The first-touch briefing of a file (change: add-first-touch-file-briefing; ADR-0038).
 *
 * The first time in a session the agent reads a file (`after-read`), or edits one it has not read
 * (`before-edit`), the hook states at most six lines about it, each a fact from the index with its
 * proof, from a closed list:
 *
 *   1. callers in other files: the up-to-3 symbols with the most calling functions outside the file
 *      (resolved edges only, never a name-only match; a lower bound);
 *   2. accepted decisions and memories anchored to it that `recall` would serve as authoritative,
 *      and one line counting the others (never their text);
 *   3. contracts served from it: its indexed HTTP routes with their indexed in-repo HTTP callers, and
 *      its symbols used from other packages;
 *   4. at `before-edit` only: the test files that assert on its symbols, or that none the index
 *      knows does. (An edit of a file already read gets this line alone, once.)
 *
 * Exact or silent: a line whose fact is empty is left out; a file not in the index gets nothing; a
 * fact the index cannot vouch for now says "not assessed" and why. A symbol an OpenLore tool served
 * in this worktree since the session's record started is left out. When the file changed since the
 * index was built (or sits in its stale region, or cannot be read), the first line says so and only
 * the decision and memory lines follow: those are checked against the file's current text.
 *
 * Read-only, local, no LLM.
 */
import { MODULE_CALLER_NAME } from '../analyzer/call-graph-types.js';
import { isModuleCaller } from '../analyzer/call-graph-types.js';
import { createHash } from 'node:crypto';
import { closeSync, constants as fsConstants, existsSync, fstatSync, lstatSync, openSync, readSync, statSync } from 'node:fs';
import { join, posix } from 'node:path';
import { ARTIFACT_REPO_STRUCTURE, ARTIFACT_ROUTE_INVENTORY, OPENLORE_ANALYSIS_SUBDIR, OPENLORE_DIR, SOURCE_SCAN_MAX_FILE_BYTES } from '../../constants.js';
import type { CallEdge, EdgeConfidence, FunctionNode } from '../analyzer/call-graph-types.js';
import { isTestFile } from '../analyzer/test-file.js';
import { isProjectedLanguage } from '../analyzer/projected-language.js';
import type { PushedKind, PushedRefs } from './hook-session.js';
import type { EdgeStore } from './edge-store.js';

export type FileBriefingMoment = 'after-read' | 'before-edit';

/** The line kinds of the closed list, in the order they are printed. */
export const FILE_BRIEFING_KINDS = ['stale', 'callers', 'governance', 'governance-withheld', 'routes', 'packages', 'tests', 'not-assessed'] as const;
export type FileBriefingKind = typeof FILE_BRIEFING_KINDS[number];

export interface FileBriefingLine {
  kind: FileBriefingKind;
  text: string;
  /** What the line names, for the evidence-yield record. */
  pushed?: PushedRefs & { kind: PushedKind };
}

export interface FileBriefingOptions {
  /** Only the edit moment's tests line (an edit of a file whose briefing was stated at its read). */
  only?: 'tests';
  /**
   * Functions already served this session (name, root-relative file, and the served span when
   * known): their facts are left out. A served span names one symbol; without one, a name names a
   * symbol only when it is unique in its file.
   */
  served?: ReadonlyArray<{ name: string; file: string; start?: number; end?: number }>;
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
 * The proof of a line built from call edges. A call in module scope or in an unnamed callback is
 * counted as module code of its file (change: record-every-call-site).
 */
const CALL_PROOF = 'Proof: resolved call edges; a lower bound (tests and unresolved calls not counted).';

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

/**
 * A short, screened quote of repository text (a decision title, a memory's content), as a JSON
 * string: a quote mark inside it is escaped, so it cannot close the quote and write the line's own
 * words.
 */
function quote(text: string, emittedText: (t: string) => string, max = 70): string {
  const clean = emittedText(text.slice(0, 600)).replace(/\s+/g, ' ').trim();
  return JSON.stringify(clean.length > max ? `${clean.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '')}…` : clean);
}

/**
 * A repository-controlled name (a path, a symbol, a package directory) printed as it is only when it
 * is one short token of printable ASCII that the screen leaves unchanged. A name with spaces or other
 * text could carry prose into the line as if it were OpenLore's own fact: such a name is not printed
 * (it is still counted).
 */
const SAFE_NAME = /^[\x21-\x7e]{1,200}$/;
function safeName(name: string, emittedText: (t: string) => string): string | undefined {
  return SAFE_NAME.test(name) && emittedText(name) === name ? name : undefined;
}
/** A route path is printed only when it is a URL path: `/`, then URL characters, no spaces. */
const URL_PATH = /^\/[\x21-\x7e]{0,199}$/;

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

/** Why the index does not describe the file's current text. */
type StaleState = 'changed' | 'region' | 'unreadable';

const STALE_TEXT: Record<StaleState, (file: string) => string> = {
  changed: f => `${f} changed since the index was built, so its callers, contracts and tests are not shown; run \`openlore analyze\` to index it.`,
  region: f => `${f} is in the index's stale region (a change elsewhere was not recomputed), so its callers, contracts and tests are not shown.`,
  unreadable: f => `${f} could not be read, so its callers, contracts and tests are not assessed.`,
};

/**
 * When the last full index build wrote its artifacts, or undefined: the time of
 * `repo-structure.json`, which every full build writes and the watcher never does. The watcher keeps
 * the edge store (callers) current, and republishes `generation.json` after each flush, but never
 * rewrites the route inventory or the call graph in `llm-context.json`, which the routes and tests
 * lines read.
 */
function fullBuildAt(root: string): number | undefined {
  try {
    const st = lstatSync(join(root, OPENLORE_DIR, OPENLORE_ANALYSIS_SUBDIR, ARTIFACT_REPO_STRUCTURE));
    return st.isFile() ? st.mtimeMs : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Margin for coarse file times (FAT keeps 2 s, HFS+ 1 s): a file written within it of the build is
 * not taken as read by the build.
 */
const MTIME_MARGIN_MS = 2_000;

/** A repository-relative path (an absolute or `..` path from a supplied index is never opened). */
function inRepo(rel: string): boolean {
  return !!rel && !posix.isAbsolute(rel) && !/^[A-Za-z]:/.test(rel) && !rel.includes('\\') && !rel.split('/').includes('..');
}

/**
 * Whether `rel` was last written clearly before `at` (so a full build ending at `at` read it as it is
 * now). The margin covers coarse file times and a write in the build's last moments; a file inside
 * it is "not assessed", never taken as read.
 */
function unchangedSince(root: string, rel: string, at: number | undefined): boolean {
  if (at === undefined || !inRepo(rel)) return false;
  try { return statSync(join(root, rel)).mtimeMs + MTIME_MARGIN_MS < at; } catch { return false; }
}

/**
 * Whether the index's edge-store facts for `rel` describe its current text: its current hash is the
 * one the store holds (a full build's, or the watcher's after it). Compared every time: a file edited
 * while a long build ran has a time before the build's end, but not the bytes the build read.
 */
function storeCurrent(root: string, rel: string, store: Pick<EdgeStore, 'getFileHash'>): boolean {
  if (!inRepo(rel)) return false;
  const indexed = store.getFileHash(rel);
  return !!indexed && currentHash(join(root, rel)) === indexed;
}

/** Caller files read for freshness per briefing; past it the callers are not assessed. */
const MAX_CALLER_FILES_CHECKED = 200;

/** Whether the route inventory is the last full build's (a build that finds no route leaves an older file). */
function inventoryCurrent(root: string, builtAt: number | undefined): boolean {
  if (builtAt === undefined) return false;
  try {
    const st = lstatSync(join(root, OPENLORE_DIR, OPENLORE_ANALYSIS_SUBDIR, ARTIFACT_ROUTE_INVENTORY));
    return st.isFile() && Math.abs(st.mtimeMs - builtAt) <= 60_000;
  } catch {
    return false;
  }
}

/** The file's nodes minus the ones already served (see {@link FileBriefingOptions.served}). */
function unserved(nodes: readonly FunctionNode[], file: string, served: NonNullable<FileBriefingOptions['served']>): FunctionNode[] {
  const mine = served.filter(s => s.file === file);
  if (!mine.length) return [...nodes];
  const named = (name: string) => nodes.filter(n => n.name === name).length;
  return nodes.filter(n => !mine.some(s => s.name === n.name && (s.start !== undefined && s.end !== undefined
    ? s.start === n.startIndex && s.end === n.endIndex
    : named(n.name) === 1)));
}

/**
 * The briefing lines for `file` (root-relative, forward slashes) at `moment`: none when there is
 * nothing to say or the file is not in the index, and undefined when the index cannot be read (no
 * index, a store that is not ready, an error), so the caller can try again later. Never throws.
 */
export async function renderFileBriefing(root: string, file: string, moment: FileBriefingMoment, opts: FileBriefingOptions = {}): Promise<FileBriefingLine[] | undefined> {
  const dir = join(root, OPENLORE_DIR, OPENLORE_ANALYSIS_SUBDIR);
  const { EdgeStore: Store } = await import('./edge-store.js');
  if (!Store.exists(dir)) return undefined;
  let store: EdgeStore;
  try { store = Store.open(Store.dbPath(dir)); } catch { return undefined; }
  try {
    if (store.notReady) return undefined;
    // A file the index did not read is not briefed at all.
    const indexed = store.getFileHash(file);
    if (!indexed) return [];
    const current = currentHash(join(root, file));
    const state: StaleState | undefined = current === undefined ? 'unreadable' : current !== indexed ? 'changed' : store.isFileStale(file) ? 'region' : undefined;
    const { emittedText } = await import('./generated-file-guard.js');
    const lines: FileBriefingLine[] = [];
    if (state) lines.push({ kind: 'stale', text: STALE_TEXT[state](safeName(file, emittedText) ?? 'This file') });
    // The edit of a file already briefed at its read gets the tests line only. A file changed since
    // has none (its tests are not assessed): it gets the stale line, which corrects what the read
    // said (a read whose briefing already said it was stale marks its tests line as stated).
    if (state && opts.only === 'tests') return lines;
    const own = state ? [] : store.getNodesForFile(file).filter(n => !n.isExternal && !n.isTest && !isModuleCaller(n));
    const built = state ? undefined : fullBuildAt(root);
    const tests = opts.only === 'tests';
    let callers = state || tests ? undefined : callersFromOtherFiles(store, file, unserved(own, file, opts.served ?? []));
    if (callers?.length) {
      // A caller file that changed since the index was built may no longer call (or call more).
      const files = [...new Set(callers.flatMap(c => [...c.callers.values()]))];
      const changed = files.length > MAX_CALLER_FILES_CHECKED ? files.length : files.filter(f => !storeCurrent(root, f, store)).length;
      if (changed) {
        lines.push({ kind: 'callers', text: files.length > MAX_CALLER_FILES_CHECKED
          ? `Callers in other files are not assessed: ${files.length} caller files, past the ${MAX_CALLER_FILES_CHECKED} checked for changes.`
          : `Callers in other files are not assessed: ${plural(changed, 'caller file')} changed since the index was built (\`openlore analyze\`).` });
        callers = undefined;
      } else {
        const line = callersLine(file, callers, emittedText);
        if (line) lines.push(line);
      }
    }
    if (!tests) lines.push(...(await governanceLines(root, file, emittedText)));
    if (!state) {
      const covered = unchangedSince(root, file, built);
      const routes = !tests && inventoryCurrent(root, built) ? await fileRoutes(root, file) : [];
      const wantTests = moment === 'before-edit' && !isTestFile(file) && own.length > 0;
      if (routes.length && covered) {
        const line = routesLine(routes, store, emittedText, f => storeCurrent(root, f, store));
        if (line) lines.push(line);
      }
      if (callers) {
        const pkg = packagesLine(root, file, callers, emittedText);
        if (pkg) lines.push(pkg);
      }
      if (wantTests && covered) {
        const line = await testsLine(root, file, built!, store, emittedText);
        if (line) lines.push(line);
      }
      const notAssessed = [routes.length && !covered ? 'routes' : '', wantTests && !covered ? 'tests' : ''].filter(Boolean);
      if (notAssessed.length) {
        lines.push({ kind: 'not-assessed', text: `Its ${notAssessed.join(' and ')} are not assessed: it may have changed after the last full index build (\`openlore analyze --reanalyze\` records it).` });
      }
    }
    return lines.slice(0, MAX_BRIEFING_LINES).map(l => ({ ...l, text: capLine(l.text) }));
  } catch {
    return undefined;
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
function callersFromOtherFiles(store: { getCallersForIds(ids: string[]): CallEdge[]; getNode(id: string): FunctionNode | null }, file: string, nodes: readonly FunctionNode[]): SymbolCallers[] | undefined {
  const own = new Map(nodes.map(n => [n.id, n]));
  if (!own.size) return [];
  const incoming = store.getCallersForIds([...own.keys()]);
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
    // A caller path that is not repository-relative came from a supplied index, not this repository.
    if (!from || from === file || isTestFile(from) || posix.isAbsolute(from) || /^[A-Za-z]:/.test(from) || from.split('/').includes('..')) continue;
    const entry = by.get(node.id) ?? { node, callers: new Map() };
    entry.callers.set(e.callerId, from);
    by.set(node.id, entry);
  }
  return [...by.values()].sort((a, b) => b.callers.size - a.callers.size || cmp(symbolName(a.node), symbolName(b.node)));
}

/**
 * The calling functions and, apart from them, the files whose module code calls the symbol
 * (change: record-every-call-site): module code is not a calling function.
 */
function callerCount(callers: ReadonlyMap<string, string>): string {
  const mod = [...callers.keys()].filter(id => id.endsWith(`::${MODULE_CALLER_NAME}`)).length;
  const fns = callers.size - mod;
  // The file count follows (" in N files"), so module code is named without one.
  const modText = 'module code';
  if (!mod) return plural(fns, 'calling function');
  return fns ? `${plural(fns, 'calling function')} and ${modText}` : modText;
}

/** Caller files, the most calling functions first, then by path. */
function rankedFiles(callers: ReadonlyMap<string, string>): string[] {
  const count = new Map<string, number>();
  for (const f of callers.values()) count.set(f, (count.get(f) ?? 0) + 1);
  return [...count.keys()].sort((a, b) => count.get(b)! - count.get(a)! || cmp(a, b));
}

function callersLine(file: string, symbols: readonly SymbolCallers[], emittedText: (t: string) => string): FileBriefingLine | undefined {
  if (!symbols.length) return undefined;
  // Only symbols and files whose names can be printed as they are (see `safeName`).
  const named = symbols.filter(s => safeName(symbolName(s.node), emittedText));
  if (!named.length) return undefined;
  const printable = (s: SymbolCallers) => rankedFiles(s.callers).filter(f => safeName(f, emittedText));
  const build = (k: number, f: number) => {
    const shown = named.slice(0, k);
    const parts = shown.map(s => {
      const files = rankedFiles(s.callers);
      const listed = printable(s).slice(0, f);
      const more = files.length - listed.length;
      const list = listed.length ? ` (${listed.join(', ')}${more ? `, ${more} more` : ''})` : '';
      return `${symbolName(s.node)}: ${callerCount(s.callers)} in ${plural(files.length, 'file')}${list}`;
    });
    const rest = symbols.length - shown.length;
    return {
      shown, f,
      text: `Callers in other files: ${parts.join('; ')}${rest ? `; ${plural(rest, 'more symbol')} with such callers` : ''}. ${CALL_PROOF}`,
    };
  };
  const tries = [];
  for (let k = Math.min(MAX_SYMBOLS, named.length); k >= 1; k--) for (let f = MAX_CALLER_FILES; f >= 0; f--) tries.push(build(k, f));
  const text = fitted(tries.map(t => t.text));
  const pick = tries.find(t => t.text === text)!;
  const listedFiles = pick.shown.flatMap(s => printable(s).slice(0, pick.f));
  return {
    kind: 'callers',
    text,
    pushed: { kind: 'first-touch-callers', files: [...new Set(listedFiles)], symbols: pick.shown.map(s => ({ name: s.node.name, file })) },
  };
}

/**
 * Accepted decisions and memories anchored to the file: the ones `recall` would serve as
 * authoritative are named, the rest counted. Withheld: an anchor that drifted or is orphaned, an
 * anchor with no recorded hash (existence is all it proves), a memory whose stored claims do not
 * hold, a memory citing a superseded decision, and records that contradict each other on a symbol.
 */
async function governanceLines(root: string, file: string, emittedText: (t: string) => string): Promise<FileBriefingLine[]> {
  try {
    const [{ loadMemoryStore }, { loadDecisionStore }, { AnchorContext }, { memoryFreshness, decisionAnchors, findUnreconciled }, { isWellFormedMemory }, { supersededDecisionIds }, { buildRetirementGraph, staleRefsInText }, { checkClaims }] = await Promise.all([
      import('../decisions/memory-store.js'),
      import('../decisions/store.js'),
      import('../decisions/anchor-adapter.js'),
      import('../decisions/anchor.js'),
      import('./mcp-handlers/memory-triggers.js'),
      import('./mcp-handlers/reversals.js'),
      import('./mcp-handlers/stale-decision-reference.js'),
      import('./mcp-handlers/memory-claims.js'),
    ]);
    // Read-only: a briefing never moves a damaged store aside.
    const [mem, dec] = await Promise.all([loadMemoryStore(root, { readOnly: true }), loadDecisionStore(root, { readOnly: true })]);
    const superseded = supersededDecisionIds(dec.decisions);
    const decisions = dec.decisions.filter(d => ACCEPTED_DECISIONS.has(d.status) && !superseded.has(d.id)).sort((a, b) => cmp(a.id, b.id));
    const memories = mem.memories.filter(isWellFormedMemory).filter(m => !m.invalidatedAt).sort((a, b) => cmp(a.id, b.id));
    const recorded = (anchors: ReadonlyArray<{ filePath: string }>) => anchors.some(a => a.filePath === file);
    if (!decisions.some(d => recorded(decisionAnchors(d))) && !memories.some(m => recorded(m.anchors))) {
      // A symbol anchor may have moved here from another file: only a graph can tell.
      if (!decisions.length && !memories.length) return [];
    }
    const ctx = AnchorContext.open(root);
    // Without a graph, no anchor can be checked: nothing is served as fact.
    if (!ctx) {
      const n = decisions.filter(d => recorded(decisionAnchors(d))).length + memories.filter(m => recorded(m.anchors)).length;
      return n ? [{ kind: 'governance-withheld', text: `${plural(n, 'anchored decision or memory', 'anchored decisions or memories')} on this file could not be checked (no index), so their text is not shown; \`recall\` lists them.` }] : [];
    }
    type Item = { kind: 'decision' | 'memory'; id: string; text: string; anchors: readonly import('../../types/index.js').StructuralAnchor[] };
    const fresh: Item[] = [];
    let withheld = 0;
    try {
      // Where the anchor is now: a symbol that moved files is briefed in its new file.
      const here = (anchors: ReadonlyArray<import('../../types/index.js').StructuralAnchor>) => anchors.some(a => ctx.resolvedFileOf(a) === file);
      const view = ctx.freshnessView();
      const retirement = buildRetirementGraph(dec.decisions);
      const checked = (anchors: ReadonlyArray<import('../../types/index.js').StructuralAnchor>) =>
        anchors.every(a => a.contentHash !== undefined) && memoryFreshness(anchors, view).freshness === 'fresh';
      for (const d of decisions) {
        const anchors = decisionAnchors(d);
        if (!here(anchors)) continue;
        if (checked(anchors)) fresh.push({ kind: 'decision', id: d.id, text: d.title, anchors });
        else withheld++;
      }
      const claimMemo = new Map<string, Promise<import('./mcp-handlers/memory-claims.js').ClaimCheck>>();
      for (const m of memories) {
        if (!here(m.anchors)) continue;
        // The cheap checks first: a claim is checked only for a memory that could be served.
        const servable = checked(m.anchors) && !staleRefsInText(m.content, retirement).length
          && (!m.claims?.length || (await checkClaims(root, m.claims, claimMemo)).every(c => c.verdict === 'evidence-holds'));
        if (servable) fresh.push({ kind: 'memory', id: m.id, text: m.content, anchors: m.anchors });
        else withheld++;
      }
      // Two records on one symbol are flagged by recall, never served as if they agreed.
      const contested = new Set(findUnreconciled(fresh.map(f => ({ id: f.id, anchors: f.anchors, freshness: 'fresh' as const }))).flatMap(g => g.memberIds));
      for (let i = fresh.length - 1; i >= 0; i--) if (contested.has(fresh[i].id)) { fresh.splice(i, 1); withheld++; }
    } finally {
      ctx.close();
    }
    const out: FileBriefingLine[] = [];
    if (fresh.length) {
      const build = (k: number, q: number) => {
        const more = fresh.length - k;
        const items = fresh.slice(0, k).map(f => `${f.kind} ${safeName(f.id, emittedText) ?? '(id not shown)'}${q ? ` ${quote(f.text, emittedText, q)}` : ''}`);
        return `Anchored to this file: ${items.join('; ')}${more > 0 ? `; ${more} more` : ''}. Proof: their anchors, checked fresh against the current text.`;
      };
      const tries: string[] = [];
      for (let k = Math.min(MAX_GOVERNANCE, fresh.length); k >= 1; k--) for (const q of [70, 40, 0]) tries.push(build(k, q));
      out.push({ kind: 'governance', text: fitted(tries) });
    }
    if (withheld) out.push({ kind: 'governance-withheld', text: `${plural(withheld, 'anchored decision or memory', 'anchored decisions or memories')} on this file ${withheld === 1 ? 'is' : 'are'} not served as fact (drifted, orphaned, unhashed, contested, or its claims do not hold); \`recall\` lists them.` });
    return out;
  } catch {
    return [];
  }
}

type Route = { method: string; path: string; file: string; handler: string };

/** Every indexed route with a concrete method. */
async function allRoutes(root: string): Promise<Route[]> {
  const { indexedRoutes } = await import('./mcp-handlers/service-contract.js');
  const { HTTP_METHODS } = await import('../analyzer/contract/openapi.js');
  const concrete = new Set<string>(HTTP_METHODS.map(m => m.toUpperCase()));
  return ((await indexedRoutes(root).catch(() => undefined)) ?? []).filter(r => concrete.has(r.method.toUpperCase()));
}

/** The file's indexed routes, one per method and path. */
async function fileRoutes(root: string, file: string): Promise<Route[]> {
  const seen = new Set<string>();
  return (await allRoutes(root))
    .filter(r => r.file === file)
    .sort((a, b) => cmp(a.path, b.path) || cmp(a.method.toUpperCase(), b.method.toUpperCase()))
    .filter(r => {
      const k = `${r.method.toUpperCase()} ${r.path}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
}

/**
 * The file's HTTP routes, each with its indexed in-repo HTTP callers when they can be told apart:
 * an HTTP call edge points at the handler, not the route, so a handler serving several routes has
 * no per-route count.
 */
function routesLine(routes: readonly Route[], store: { getNodesForFile(f: string): FunctionNode[]; getCallers(id: string): CallEdge[]; getNode(id: string): FunctionNode | null }, emittedText: (t: string) => string, current: (file: string) => boolean): FileBriefingLine | undefined {
  if (!routes.length) return undefined;
  const nodes = store.getNodesForFile(routes[0].file).filter(n => !n.isExternal);
  const simple = (r: Route) => r.handler.split('.').pop() ?? '';
  // A route whose path is not a URL path (free text a router accepts) is not printed: it is counted.
  const printable = routes.filter(r => URL_PATH.test(r.path) && emittedText(r.path) === r.path && /^[A-Za-z]{1,10}$/.test(r.method));
  const hidden = routes.length - printable.length;
  if (!printable.length) return undefined;
  const parts = printable.slice(0, MAX_ROUTES).map(r => {
    const op = `${r.method.toUpperCase()} ${r.path}`;
    const name = simple(r);
    const handlers = name ? nodes.filter(n => n.name === name) : [];
    // The http_endpoint edges point at the handler node; an inline or ambiguous handler has none to count.
    if (handlers.length !== 1) return `${op} (its handler is not one indexed function in this file: HTTP callers not assessed)`;
    const h = safeName(handlers[0].name, emittedText) ?? 'its handler';
    // Routes of this file (one per method and path) whose handler is this same function.
    const shared = routes.filter(x => simple(x) === name).length;
    if (shared > 1) return `${op} (${h}, which serves ${shared} routes: HTTP callers not assessed per route)`;
    const sites = store.getCallers(handlers[0].id).filter(e => e.confidence === 'http_endpoint');
    if (!sites.length) return `${op} (${h})`;
    const files = new Set(sites.map(e => store.getNode(e.callerId)?.filePath).filter((f): f is string => !!f));
    if ([...files].some(f => !current(f))) return `${op} (${h}: HTTP callers not assessed, a caller file changed since the index)`;
    return `${op} (${h}: ${plural(sites.length, 'indexed HTTP call site')} in ${plural(files.size, 'file')} ${sites.length === 1 ? 'reaches' : 'reach'} it)`;
  });
  const build = (k: number) => {
    const more = printable.length - k + hidden;
    return `Serves ${parts.slice(0, k).join('; ')}${more > 0 ? `; ${plural(more, 'more route')}` : ''}. Proof: the route inventory and HTTP call edges; calls outside named functions or this repository are not counted.`;
  };
  return { kind: 'routes', text: fitted(parts.map((_, i) => build(parts.length - i))) };
}

/** The nearest directory at or above `file`'s directory (root-relative, '' for the root) with a package.json. */
function packageOf(root: string, file: string, cache: Map<string, string | null>): string | null {
  const chain: string[] = [];
  let found: string | null = null;
  // Only a repository-relative path is walked (an absolute or `..` path from a supplied index is not
  // this repository's), and the walk ends at the top whatever the path.
  if (posix.isAbsolute(file) || /^[A-Za-z]:/.test(file) || file.split('/').includes('..')) return null;
  for (let d = posix.dirname(file); ; d = posix.dirname(d)) {
    const key = d === '.' || d === '/' ? '' : d;
    const known = cache.get(key);
    if (known !== undefined) { found = known; break; }
    chain.push(key);
    if (existsSync(join(root, key, 'package.json'))) { found = key; break; }
    if (key === '' || posix.dirname(d) === d) break;
  }
  for (const k of chain) cache.set(k, found);
  return found;
}

/** The file's symbols used from files in other packages (a package: the nearest package.json). */
function packagesLine(root: string, file: string, symbols: readonly SymbolCallers[], emittedText: (t: string) => string): FileBriefingLine | undefined {
  const cache = new Map<string, string | null>();
  const own = packageOf(root, file, cache);
  if (own === null) return undefined;
  const used = symbols.filter(s => safeName(symbolName(s.node), emittedText)).map(s => {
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
      const names = pkgs.map(p => safeName(p || '.', emittedText)).filter((p): p is string => !!p).slice(0, n);
      const list = names.length ? ` (${names.join(', ')}${pkgs.length > names.length ? `, ${pkgs.length - names.length} more` : ''})` : '';
      return `${symbolName(u.s.node)}: ${plural(u.files.size, 'file')} in ${plural(pkgs.length, 'package')}${list}`;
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

/**
 * At before-edit: the test files that assert on the file's symbols, or that none does. "None" is
 * said only when every symbol was classified completely and no test file the index knows changed
 * after the last full build (`builtAt`); otherwise the line says what was not assessed.
 */
async function testsLine(root: string, file: string, builtAt: number, store: Pick<EdgeStore, 'getFileHash' | 'getCallersForIds'>, emittedText: (t: string) => string): Promise<FileBriefingLine | undefined> {
  const { readCachedContext } = await import('./mcp-handlers/utils.js');
  const ctx = await readCachedContext(root).catch(() => null);
  const cg = ctx?.callGraph;
  if (!cg) return { kind: 'tests', text: 'Asserting tests are not assessed for it: the test evidence in the index could not be read.' };
  // Only CODE symbols can have a test that asserts on them. A projected declaration (an OpenAPI
  // operation, a Terraform resource) rides on the same node primitives, so counting it said "no
  // test asserts on its symbols" before an edit to `openapi.yaml` — a line about nothing.
  const seeds = cg.nodes.filter(n => n.filePath === file && !n.isExternal && !n.isTest && !isProjectedLanguage(n.language)).sort((a, b) => cmp(a.id, b.id));
  if (!seeds.length) return undefined;
  const { symbolTestEvidence, newEvidenceCache } = await import('../analyzer/test-evidence.js');
  const cache = newEvidenceCache();
  const assessed = seeds.slice(0, MAX_EVIDENCE_SYMBOLS);
  const asserting = new Set<string>();
  const gaps = new Set<string>();
  if (assessed.length < seeds.length) gaps.add(`${seeds.length} symbols, past the ${MAX_EVIDENCE_SYMBOLS} classified`);
  // A test file changed after the full build may hold links the index does not have.
  // The test files the index links: those with test functions, and those `tested_by` edges name
  // (a test made only of callbacks has no function node).
  const nodeFile = new Map(cg.nodes.map(n => [n.id, n.filePath]));
  const testFiles = [...new Set([
    ...cg.nodes.filter(n => n.isTest).map(n => n.filePath),
    ...cg.edges.filter(e => e.kind === 'tested_by').map(e => (e.calleeId.endsWith('::*') ? e.calleeId.slice(0, -3) : nodeFile.get(e.calleeId))).filter((f): f is string => !!f),
  ])];
  // By time (an edit after the build) and by bytes (an edit while a long build ran: its time is
  // before the build's end, its bytes are not the ones the build read).
  if (testFiles.some(t => !unchangedSince(root, t, builtAt))) gaps.add('a test file may have changed after the last full index build');
  else if (testFiles.some(t => { const h = store.getFileHash(t); return !h || h !== currentHash(join(root, t)); })) gaps.add('a test file differs from the indexed one');
  const linked = new Set<string>();
  // A test that imports the symbols through a barrel or re-export is not linked to them; when the
  // index shows such a re-export, "none" is not said.
  if (store.getCallersForIds(seeds.map(n => n.id)).some(e => e.confidence === 're_export')) gaps.add('its symbols are re-exported, and a test through the re-export is not linked');
  for (const seed of assessed) {
    const ev = await symbolTestEvidence(root, cg, seed, cache);
    for (const r of ev.relationships) {
      linked.add(r.testFile);
      if (r.class === 'asserts-on' && r.recognized) asserting.add(r.testFile);
    }
    // Relationships past the listing cap count in `strongest`, never in the listed names.
    if (ev.omittedRelationships > 0 || ev.omittedFiles > 0) gaps.add('some linked tests were past a cap');
    if (!ev.complete) gaps.add('a linked test file was past a cap, unreadable, or in an unrecognized framework');
  }
  // A linked test whose text is not the one the index read (a copied index, an edit the watcher
  // took into the edge store only) may link otherwise than the index says.
  if ([...linked].some(t => { const h = store.getFileHash(t); return !inRepo(t) || (!!h && h !== currentHash(join(root, t))); })) gaps.add('a linked test file differs from the indexed one');
  const gap = [...gaps][0];
  if (asserting.size) {
    const files = [...asserting].sort(cmp);
    const printable = files.filter(f => safeName(f, emittedText));
    // Fitted: fewer names, then the shorter reason, never a cut name or a lost proof.
    const build = (n: number, why: boolean) => {
      const listed = printable.slice(0, n);
      const names = listed.length ? `${listed.join(', ')}${files.length > listed.length ? `, ${files.length - listed.length} more` : ''}` : plural(files.length, 'file');
      return { listed, text: `Tests that assert on its symbols: ${names}${gap ? (why ? ` (more may exist: ${gap})` : ' (more may exist)') : ''}. Proof: asserts-on test evidence.` };
    };
    const tries = [];
    for (let n = Math.min(MAX_TEST_FILES, printable.length); n >= 0; n--) for (const why of [true, false]) tries.push(build(n, why));
    const text = fitted(tries.map(t => t.text));
    const pick = tries.find(t => t.text === text)!;
    return { kind: 'tests', text, ...(pick.listed.length ? { pushed: { kind: 'first-touch-tests' as const, tests: pick.listed } } : {}) };
  }
  if (gap) return { kind: 'tests', text: `Asserting tests are not assessed for it: ${gap}.` };
  // Exact about the index: a test file the last full build did not see is not in it.
  return { kind: 'tests', text: `No test the index links asserts on its symbols (${plural(seeds.length, 'symbol')} checked; a test importing them through a re-export is not linked). Proof: test evidence from the index.` };
}
