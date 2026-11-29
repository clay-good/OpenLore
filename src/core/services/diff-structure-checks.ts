/**
 * Diff-scoped structure checks for `verify_change` (change: add-verification-feedback-loop, group 2).
 *
 * Three facts, each about what THIS diff adds, never about what was already there:
 *
 * - `newArchitectureViolations`: the declared edge rules (`layers`, `forbidden`, `allowedOnly`)
 *   broken by an import edge the diff adds. A violation already present at the base is not one.
 * - `introducedCycles` (`cycle-introduced`): a runtime import cycle that contains a runtime import
 *   edge the base did not have. Such a cycle cannot have existed at the base, so the claim is exact;
 *   a cycle that only re-uses base edges is never reported.
 * - `addedSecrets` (`secret-added`): the self-identifying credential patterns of
 *   `secret-redaction.ts` on lines the diff adds. The finding names file, line, and pattern kind,
 *   never the value.
 *
 * Every comparison is against the merge-base (the commit the diff is taken from). A file the diff
 * renames is compared with its base path, both for its lines and for the import edges into it, so a
 * move is never read as new code. Edges come from the index's dependency graph for files the diff
 * does not change, and from the import parser on the base blob and on the working-tree file for
 * files it does change. Whatever could not be compared is returned as `notAssessed` / `partial`,
 * never as clean. Read-only and offline.
 */

import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import type { GovernanceFinding } from './mcp-handlers/enforcement-policy.js';
import { detectSelfIdentifyingSecrets } from './secret-redaction.js';

/** A changed file, root-relative. `oldPath`: its base path when the diff renames it. */
export interface DiffFile { path: string; status: 'added' | 'modified' | 'deleted' | 'renamed' | string; oldPath?: string }

/** Changed files compared (imports, added lines); past it the rest are disclosed. */
const MAX_PARSED_FILES = 500;
/** Bytes of one file read for its imports or its added lines. */
const MAX_FILE_BYTES = 1024 * 1024;
/** Added lines longer than this are not scanned for credentials (minified or generated text). */
const MAX_SCANNED_LINE = 4096;
/** Cycles reported; the rest are counted. */
const MAX_CYCLES = 20;
/** Candidate cycles confirmed against the files' contents; past it they are not assessed. */
const MAX_CYCLE_CANDIDATES = 40;

type Adjacency = Map<string, Map<string, { typeOnly: boolean }>>;

/** Root-relative import edges at the base and in the working tree, for the files the diff changes. */
export interface ImportEdgeDelta {
  /** The working-tree import graph: unchanged files from the index, changed files re-parsed. */
  head: Adjacency;
  /**
   * Edges (from → to, root-relative) whose target the base file did not import at all. A file the
   * diff moved is compared under its base path, so a move adds no edge.
   */
  added: Array<{ from: string; to: string; typeOnly: boolean }>;
  /** Runtime edges the base did not have as runtime edges (new, or a type-only import made runtime). */
  runtimeAdded: Array<{ from: string; to: string }>;
  /** Every file the working-tree graph knows (index nodes, plus added files, minus deleted ones). */
  nodes: string[];
  /** Changed code files whose imports could not be compared, with the reason. */
  notAssessed: Array<{ file: string; reason: string }>;
  /** A file's runtime and type imports parsed from its working-tree content (undefined: unread). */
  headImports?: (rel: string) => Promise<Map<string, boolean> | undefined>;
  /** Files' imports parsed from their base content, by working-tree name (null: absent at the base). */
  baseImports?: (rels: readonly string[]) => Promise<Array<Map<string, boolean> | null | undefined>>;
}

const slash = (p: string) => p.replace(/\\/g, '/');

function addEdge(adj: Adjacency, from: string, to: string, typeOnly: boolean): void {
  if (from === to) return;
  const out = adj.get(from) ?? adj.set(from, new Map()).get(from)!;
  const prior = out.get(to);
  // One runtime import makes the edge a runtime edge.
  out.set(to, { typeOnly: prior ? prior.typeOnly && typeOnly : typeOnly });
}

/**
 * Blobs of root-relative paths at `commit`. `rev:path` is read from the repository top, so each
 * path is given as `./path` (relative to the root, which may sit below a monorepo top).
 */
export async function baseBlobs(root: string, commit: string, paths: readonly string[]): Promise<Map<string, string>> {
  const { readBlobsAtRef, readBlobsPerFile } = await import('../../utils/git-blobs.js');
  const dotted = paths.map(p => `./${p}`);
  let blobs: Map<string, string>;
  try { blobs = await readBlobsAtRef(root, commit, dotted); } catch { blobs = await readBlobsPerFile(root, commit, dotted).catch(() => new Map()); }
  return new Map([...blobs].map(([k, v]) => [k.replace(/^\.\//, ''), v]));
}

/** Added files read to find a move: past it, an added file is not paired. */
const MAX_MOVE_CANDIDATES = 200;

/** Languages whose imports the dependency graph resolves to files. */
const FILE_RESOLVED = /\.(?:[cm]?[jt]sx?|py|pyw|java)$/i;
/** Languages with imports that resolve by package or module, not to a file. */
const PACKAGE_RESOLVED = /\.(?:go|rs|cs|rb|php|swift|scala|kts?|dart|ex|exs|hs|ml|fs|c|cc|cpp|h|hpp)$/i;

/** Why a file's imports cannot be compared at file level, or undefined when they can. */
function unresolvableLanguage(rel: string): string | undefined {
  if (/\.kts?$/i.test(rel)) return 'Kotlin imports resolve through the package index, which this comparison does not build';
  if (!FILE_RESOLVED.test(rel)) return 'its language imports by package, which this comparison does not resolve to files';
  return undefined;
}

/** The `paths` alias prefixes of the root's tsconfig.json / jsconfig.json (`@/*` → `@/`). */
async function tsconfigAliases(root: string): Promise<string[]> {
  const { readFileConfined } = await import('../../utils/path-confinement.js');
  const out: string[] = [];
  for (const name of ['tsconfig.json', 'jsconfig.json']) {
    const text = await readFileConfined(root, name, 1024 * 1024).catch(() => undefined);
    if (!text) continue;
    // Comments and trailing commas are allowed in a tsconfig: read the `paths` keys only.
    const block = /"paths"\s*:\s*\{([^}]*)\}/.exec(text)?.[1] ?? '';
    for (const m of block.matchAll(/"([^"]+)"\s*:/g)) out.push(m[1].replace(/\*.*$/, ''));
  }
  return [...new Set(out.filter(Boolean))];
}

/** A non-relative JS/TS import that a path alias names (unresolved here), or undefined. */
function aliasedImport(rel: string, imports: ReadonlyArray<{ source: string; isRelative: boolean }>, aliases: readonly string[]): string | undefined {
  if (!/\.[cm]?[jt]sx?$/i.test(rel)) return undefined;
  return imports.find(i => !i.isRelative && (aliases.some(a => i.source === a.replace(/\/$/, '') || i.source.startsWith(a)) || /^[~#]\//.test(i.source)))?.source;
}

/**
 * Whether an import runs when the file loads. Not: a dynamic import; a type-only import, or a
 * TypeScript import whose every specifier is `type`; a Python import that is indented (inside a
 * function, or under `if TYPE_CHECKING:`).
 */
function runsAtLoad(rel: string, imp: { isDynamic?: boolean; isTypeOnly?: boolean; line?: number }, lines: readonly string[]): boolean {
  if (imp.isDynamic || imp.isTypeOnly) return false;
  const text = imp.line ? lines[imp.line - 1] ?? '' : '';
  if (/\.pyw?$/i.test(rel)) return !/^\s/.test(text);
  const named = /\bimport\s*\{([^}]*)\}/.exec(text);
  if (named && !/^\s*import\s+type\b/.test(text)) {
    const specs = named[1].split(',').map(x => x.trim()).filter(Boolean);
    if (specs.length && specs.every(x => /^type\s/.test(x)) && !/\bimport\s+\w+\s*,/.test(text)) return false;
  }
  return true;
}

/**
 * Pair each file the diff deletes with a file it adds that has the same content (a move git did
 * not record as a rename: `mv` without `git add`). Returns new path → base path.
 */
async function contentMoves(root: string, baseCommit: string, files: readonly DiffFile[]): Promise<Map<string, string>> {
  const deleted = files.filter(f => f.status === 'deleted').map(f => f.path);
  const added = files.filter(f => f.status === 'added').map(f => f.path);
  const moves = new Map<string, string>();
  if (!deleted.length || !added.length) return moves;
  const { readFileConfined } = await import('../../utils/path-confinement.js');
  const blobs = await baseBlobs(root, baseCommit, deleted.slice(0, MAX_MOVE_CANDIDATES));
  const byText = new Map<string, string[]>();
  for (const [path, text] of blobs) (byText.get(text) ?? byText.set(text, []).get(text)!).push(path);
  for (const a of added.slice(0, MAX_MOVE_CANDIDATES)) {
    const text = await readFileConfined(root, a, MAX_FILE_BYTES).catch(() => undefined);
    const from = text === undefined ? undefined : byText.get(text);
    // Only an unambiguous pair: one deleted file with exactly this content.
    if (from?.length === 1) moves.set(a, from[0]);
  }
  return moves;
}

/**
 * The import edges the diff adds. Null when the index has no dependency graph (nothing to compare
 * the changed files against). `baseCommit` is the commit the diff is taken from.
 */
export async function importEdgeDelta(
  root: string,
  baseCommit: string,
  input: readonly DiffFile[],
  /**
   * Files the diff does not change whose index edges may be older than the base (the index was
   * built at another commit): re-parsed, so the graph the cycle search walks is current. `unknown`:
   * the index commit is not known, so no edge from the index can be trusted to be current.
   */
  stale: readonly string[] | 'unknown' = [],
): Promise<ImportEdgeDelta | null> {
  const { loadDepGraph } = await import('./mcp-handlers/architecture.js');
  const graph = await loadDepGraph(root);
  if (!graph || !Array.isArray(graph.nodes) || !Array.isArray(graph.edges)) return null;
  const relOf = new Map<string, string>();
  for (const n of graph.nodes) if (n?.id && n.file?.path) relOf.set(n.id, slash(n.file.path));
  const indexed = new Set(relOf.values());

  const { ImportExportParser } = await import('../analyzer/import-parser.js');
  const { computeFileImportEdges } = await import('../analyzer/dependency-graph.js');
  const { readFileConfined } = await import('../../utils/path-confinement.js');
  const parser = new ImportExportParser();
  const canonRoot = await realpath(root).catch(() => root);

  // A delete + add pair with identical content is a move: graded as a rename.
  const moves = await contentMoves(root, baseCommit, input);
  const movedFrom = new Set(moves.values());
  const files: DiffFile[] = input
    .filter(f => !(f.status === 'deleted' && movedFrom.has(f.path)))
    .map(f => (moves.has(f.path) ? { path: f.path, status: 'renamed', oldPath: moves.get(f.path)! } : f));
  /** Base path → working-tree path, for every rename: a base edge into a moved file is that file. */
  const renamed = new Map(files.filter(f => f.oldPath && f.oldPath !== f.path).map(f => [f.oldPath!, f.path]));
  const toHead = (basePath: string) => renamed.get(basePath) ?? basePath;

  const deleted = new Set(files.filter(f => f.status === 'deleted').map(f => f.path));
  const notAssessed: Array<{ file: string; reason: string }> = [];
  // A code file the analyzer reads (a language it detects): the others have no imports to compare.
  const hasImports = (p?: string) => !!p && (FILE_RESOLVED.test(p) || PACKAGE_RESOLVED.test(p));
  if (stale === 'unknown') notAssessed.push({ file: '(index)', reason: 'the commit the index was built at is not known, so edges of the files this diff does not change may be stale' });
  const inDiff = new Set(files.flatMap(f => [f.path, ...(f.oldPath ? [f.oldPath] : [])]));
  // A stale file is the same at the base and in the working tree (the diff does not change it):
  // parsed at both, it adds no edge, and its edges are current.
  const staleCode = (stale === 'unknown' ? [] : stale).filter(p => !inDiff.has(p) && hasImports(p)).map((p): DiffFile => ({ path: p, status: 'modified' }));
  const code: DiffFile[] = [...files.filter(f => hasImports(f.path) || hasImports(f.oldPath)), ...staleCode];
  const parsed = code.slice(0, MAX_PARSED_FILES);
  for (const f of code.slice(MAX_PARSED_FILES)) notAssessed.push({ file: f.path, reason: `past the first ${MAX_PARSED_FILES} changed code files` });
  // An added code file while another code file was deleted, not paired as a move: it may be a
  // moved and edited file, so its edges (and the edges into it) are not claimed as new.
  const unpairedDeletes = [...deleted].some(d => hasImports(d));
  const ambiguous = new Set(unpairedDeletes ? parsed.filter(f => f.status === 'added').map(f => f.path) : []);
  for (const a of ambiguous) notAssessed.push({ file: a, reason: 'added while another code file was deleted, so it may be a moved file; its imports were not compared' });

  const headNodes = new Set([...indexed].filter(p => !renamed.has(p)));
  for (const f of parsed) if (f.status !== 'deleted') headNodes.add(f.path);
  for (const d of deleted) headNodes.delete(d);
  const baseNodes = new Set(indexed);
  for (const f of parsed) {
    if (f.status === 'added') baseNodes.delete(f.path);
    else baseNodes.add(f.oldPath ?? f.path);
    if (f.oldPath && f.oldPath !== f.path) baseNodes.delete(f.path);
  }

  const aliases = await tsconfigAliases(root);
  /** Export name → kind of a file, at the base or in the working tree (undefined when unread). */
  const kindCache = new Map<string, Promise<Map<string, string> | undefined>>();
  const exportKinds = (rel: string, side: 'base' | 'head') => {
    const key = `${side}\0${rel}`;
    let p = kindCache.get(key);
    if (!p) {
      p = (async () => {
        const text = side === 'head'
          ? await readFileConfined(root, rel, MAX_FILE_BYTES).catch(() => undefined)
          : (await baseBlobs(root, baseCommit, [rel])).get(rel);
        if (text === undefined) return undefined;
        try { return new Map(parser.parseContent(abs(rel), text).exports.map(x => [x.name, x.kind as string])); } catch { return undefined; }
      })();
      kindCache.set(key, p);
    }
    return p;
  };
  const abs = (rel: string) => join(canonRoot, rel);
  const relFromAbs = (a: string) => slash(a.startsWith(canonRoot) ? a.slice(canonRoot.length).replace(/^[\\/]/, '') : a);
  const headSet = new Set([...headNodes].map(abs));
  const baseSet = new Set([...baseNodes].map(abs));
  // The files of the base commit: a base import resolves against them, not against the working
  // tree, where a file the diff moved or deleted is gone.
  const baseTree = new Set<string>();
  {
    const { execFileGit } = await import('../../utils/git-exec.js');
    const { gitPathArgs } = await import('../../utils/git-args.js');
    const { stdout } = await execFileGit('git', gitPathArgs('ls-tree', '-r', '-z', '--name-only', baseCommit), { cwd: root, maxBuffer: 256 * 1024 * 1024 });
    for (const p of String(stdout).split('\0')) if (p) baseTree.add(abs(p));
  }
  const edgesOf = async (rel: string, content: string, set: ReadonlySet<string>, isFile?: (p: string) => boolean): Promise<Array<{ to: string; typeOnly: boolean }> | string> => {
    const why = unresolvableLanguage(rel);
    if (why) return why;
    try {
      const parsedFile = parser.parseContent(abs(rel), content);
      const alias = aliasedImport(rel, parsedFile.imports, aliases);
      if (alias) return `it imports '${alias}' through a path alias, which this comparison does not resolve`;
      // Only an import that runs when the file loads can close a load-time cycle: a dynamic import,
      // a type-only one (TypeScript erases it), and a Python import inside a function or under
      // `if TYPE_CHECKING:` do not. They are kept as type-only edges (an architecture rule still
      // sees them).
      const lines = content.split(/\r?\n/);
      const analysis = { ...parsedFile, imports: parsedFile.imports.map(i => (runsAtLoad(rel, i, lines) ? i : { ...i, isTypeOnly: true })) };
      const out = await computeFileImportEdges(abs(rel), analysis, set as Set<string>, canonRoot, undefined, undefined, undefined, isFile);
      // TypeScript also erases an import whose every name is a type or an interface of the target
      // (`import { Bar }` of an interface). Read from the target's own content at the same side.
      if (/\.[cm]?tsx?$/i.test(rel)) {
        for (const e of out) {
          if (e.isTypeOnly || !e.importedNames?.length || e.importedNames.some(n => n === '*' || n === 'default')) continue;
          const kinds = await exportKinds(relFromAbs(e.target), isFile ? 'base' : 'head');
          if (kinds && e.importedNames.every(n => kinds.get(n) === 'type' || kinds.get(n) === 'interface')) e.isTypeOnly = true;
        }
      }
      return out.map(e => ({ to: relFromAbs(e.target), typeOnly: e.isTypeOnly === true }));
    } catch (e) {
      return e instanceof Error ? e.message.split('\n')[0] : String(e);
    }
  };

  // Base blobs of the changed files that existed there (at their base path).
  const basePaths = parsed.filter(f => f.status !== 'added').map(f => f.oldPath ?? f.path);
  const blobs = await baseBlobs(root, baseCommit, basePaths);

  const headEdges = new Map<string, Array<{ to: string; typeOnly: boolean }>>();
  /** Per working-tree path: the base file's targets, mapped through the renames. */
  const baseTargets = new Map<string, Map<string, boolean>>();
  const comparable = new Set<string>();
  for (const f of parsed) {
    if (ambiguous.has(f.path)) continue;
    let head: Array<{ to: string; typeOnly: boolean }> | string = [];
    if (f.status !== 'deleted') {
      const text = await readFileConfined(root, f.path, MAX_FILE_BYTES).catch((e: unknown) => ({ error: e instanceof Error ? e.message.split('\n')[0] : String(e) }));
      head = typeof text === 'string' ? await edgesOf(f.path, text, headSet) : `the working-tree file could not be read (${text.error})`;
    }
    let base: Array<{ to: string; typeOnly: boolean }> | string = [];
    if (f.status !== 'added') {
      const text = blobs.get(f.oldPath ?? f.path);
      base = text === undefined ? 'the base revision could not be read' : await edgesOf(f.oldPath ?? f.path, text, baseSet, p => baseTree.has(p));
    }
    if (typeof head === 'string' || typeof base === 'string') {
      // Neither side is guessed: the file's index edges stand for both, so no delta is claimed.
      notAssessed.push({ file: f.path, reason: typeof head === 'string' ? head : base as string });
      continue;
    }
    comparable.add(f.path);
    headEdges.set(f.path, head);
    const targets = new Map<string, boolean>();
    // target → whether the base imported it only as a type.
    for (const e of base) targets.set(toHead(e.to), (targets.get(toHead(e.to)) ?? true) && e.typeOnly);
    baseTargets.set(f.path, targets);
  }

  // The working-tree graph: every index import edge whose source the diff did not re-parse, then
  // the re-parsed edges. HTTP and call-synthesized edges are not imports. An index edge into a file
  // the diff renamed is the same import of the moved file.
  const head: Adjacency = new Map();
  for (const e of graph.edges as Array<{ source: string; target: string; isTypeOnly?: boolean; httpEdge?: unknown; isCallEdge?: boolean }>) {
    if (e.httpEdge !== undefined || e.isCallEdge === true) continue;
    const fromBase = relOf.get(e.source);
    const toBase = relOf.get(e.target);
    if (!fromBase || !toBase) continue;
    // An importer the diff did not change still names the old path of a file the diff moved, so
    // that import no longer resolves: the edge is gone, not moved.
    if (renamed.has(toBase) && !comparable.has(toHead(fromBase))) continue;
    const from = toHead(fromBase);
    const to = toHead(toBase);
    if (comparable.has(from) || ambiguous.has(from) || !headNodes.has(from) || !headNodes.has(to)) continue;
    addEdge(head, from, to, e.isTypeOnly === true);
  }
  const added: ImportEdgeDelta['added'] = [];
  for (const [from, edges] of headEdges) {
    for (const e of edges) {
      if (ambiguous.has(e.to)) continue;
      addEdge(head, from, e.to, e.typeOnly);
      if (!baseTargets.get(from)!.has(e.to)) added.push({ from, to: e.to, typeOnly: e.typeOnly });
    }
  }
  const unique = new Map<string, { from: string; to: string; typeOnly: boolean }>();
  for (const e of added) unique.set(`${e.from}\0${e.to}`, { ...e, typeOnly: head.get(e.from)?.get(e.to)?.typeOnly ?? e.typeOnly });
  const runtimeAdded: ImportEdgeDelta['runtimeAdded'] = [];
  for (const [from, out] of head) {
    const base = baseTargets.get(from);
    if (!base) continue;
    for (const [to, info] of out) {
      // New at runtime: not imported at the base, or imported there only as a type.
      if (!info.typeOnly && (!base.has(to) || base.get(to) === true)) runtimeAdded.push({ from, to });
    }
  }
  const order = (a: { from: string; to: string }, b: { from: string; to: string }) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to);

  // Exact readers for a reported cycle: a file's runtime imports parsed from its own content, in the
  // working tree or at the base, never from the index (which may be older than either).
  const toMap = (edges: Array<{ to: string; typeOnly: boolean }>) => {
    const m = new Map<string, boolean>();
    for (const e of edges) m.set(e.to, (m.get(e.to) ?? true) && e.typeOnly);
    return m;
  };
  const headCache = new Map<string, Promise<Map<string, boolean> | undefined>>();
  const headImports = (rel: string) => {
    let p = headCache.get(rel);
    if (!p) {
      p = (async () => {
        const known = headEdges.get(rel);
        if (known) return toMap(known);
        const text = await readFileConfined(root, rel, MAX_FILE_BYTES).catch(() => undefined);
        if (text === undefined) return undefined;
        const edges = await edgesOf(rel, text, headSet);
        return typeof edges === 'string' ? undefined : toMap(edges);
      })();
      headCache.set(rel, p);
    }
    return p;
  };
  const baseOf = new Map([...renamed].map(([b, h]) => [h, b]));
  const baseCache = new Map<string, Map<string, boolean> | null | undefined>();
  /** At the base, by working-tree name: null when the file did not exist there; undefined when unread. */
  const baseImports = async (rels: readonly string[]) => {
    const todo = rels.filter(r => !baseCache.has(r));
    const paths = todo.map(r => baseOf.get(r) ?? r);
    const present = todo.filter((_, i) => baseTree.has(abs(paths[i])));
    for (const r of todo) if (!present.includes(r)) baseCache.set(r, null);
    const texts = await baseBlobs(root, baseCommit, present.map(r => baseOf.get(r) ?? r));
    for (const r of present) {
      const bp = baseOf.get(r) ?? r;
      const text = texts.get(bp);
      const edges = text === undefined ? 'unread' : await edgesOf(bp, text, baseSet, q => baseTree.has(q));
      baseCache.set(r, typeof edges === 'string' ? undefined : new Map([...toMap(edges)].map(([t, ty]) => [toHead(t), ty])));
    }
    return rels.map(r => baseCache.get(r));
  };
  return { head, added: [...unique.values()].sort(order), runtimeAdded: runtimeAdded.sort(order), nodes: [...headNodes].sort(), notAssessed, headImports, baseImports };
}

/** The edge-rule kinds a single added edge can break. */
const EDGE_RULE_KINDS = new Set(['layers', 'forbidden', 'allowedOnly']);

/**
 * Architecture-rule violations on the import edges the diff adds. Inert (no findings, no
 * boundary) when no rule is declared. When rules are declared but the edges or the rules could not
 * be read, the answer is an error; when some changed files were not compared, it is `partial`.
 */
export async function newArchitectureViolations(root: string, delta: ImportEdgeDelta | { error: string }): Promise<{ findings: GovernanceFinding[]; boundaries: string[]; partial?: true } | { error: string }> {
  const { readOpenLoreConfig } = await import('./config-manager.js');
  const { confinedOpenspecRel } = await import('../../utils/openspec-dir.js');
  const { loadArchitectureRules } = await import('../architecture/rules.js');
  const { scanViolations } = await import('../architecture/check.js');
  const { architectureViolationFindings } = await import('./mcp-handlers/architecture.js');
  const config = await readOpenLoreConfig(root).catch(() => null);
  const rules = await loadArchitectureRules(root, { openspecPath: confinedOpenspecRel(root, config?.openspecPath) });
  if (rules.assessmentComplete === false) {
    return { error: 'the architecture rules could not be fully read (check_architecture names the problem)' };
  }
  const boundaries: string[] = [];
  const edgeRules = rules.rules.filter(r => EDGE_RULE_KINDS.has(r.kind));
  const other = [...new Set(rules.rules.filter(r => !EDGE_RULE_KINDS.has(r.kind)).map(r => r.kind))];
  if (other.length) boundaries.push(`Architecture rules of kind ${other.join(', ')} are not graded per diff here; check_architecture reports them for the whole repository.`);
  if (!edgeRules.length) return { findings: [], boundaries };
  if ('error' in delta) return { error: delta.error };
  const partial = delta.notAssessed.length > 0;
  if (partial) boundaries.push(`Imports of ${delta.notAssessed.length} changed file(s) were not compared, so an architecture violation they add is not assessed.`);
  if (!delta.added.length) return { findings: [], boundaries, ...(partial ? { partial: true as const } : {}) };
  // Only the added edges: every violation found is one this diff adds.
  const graph = {
    nodes: delta.nodes.map(p => ({ id: p, file: { path: p, absolutePath: p }, metrics: { inDegree: 0, outDegree: 0 } })),
    edges: delta.added.map(e => ({ source: e.from, target: e.to, isTypeOnly: e.typeOnly })),
  } as unknown as Parameters<typeof scanViolations>[0];
  const scan = scanViolations(graph, { ...rules, rules: edgeRules });
  return { findings: architectureViolationFindings(scan.violations), boundaries, ...(partial ? { partial: true as const } : {}) };
}

/** Strongly connected components of the runtime edges (iterative Tarjan): node → component id. */
function runtimeComponents(adj: Adjacency): Map<string, number> {
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const comp = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  let next = 0;
  let compId = 0;
  const runtimeOut = (n: string) => [...(adj.get(n) ?? new Map())].filter(([, i]) => !i.typeOnly).map(([t]) => t);
  for (const start of adj.keys()) {
    if (index.has(start)) continue;
    const frames: Array<{ node: string; out: string[]; i: number }> = [{ node: start, out: runtimeOut(start), i: 0 }];
    index.set(start, next); low.set(start, next); next++; stack.push(start); onStack.add(start);
    while (frames.length) {
      const f = frames[frames.length - 1];
      if (f.i < f.out.length) {
        const w = f.out[f.i++];
        if (!index.has(w)) {
          index.set(w, next); low.set(w, next); next++; stack.push(w); onStack.add(w);
          frames.push({ node: w, out: runtimeOut(w), i: 0 });
        } else if (onStack.has(w)) low.set(f.node, Math.min(low.get(f.node)!, index.get(w)!));
        continue;
      }
      frames.pop();
      if (frames.length) { const p = frames[frames.length - 1].node; low.set(p, Math.min(low.get(p)!, low.get(f.node)!)); }
      if (low.get(f.node) === index.get(f.node)) {
        let w: string;
        do { w = stack.pop()!; onStack.delete(w); comp.set(w, compId); } while (w !== f.node);
        compId++;
      }
    }
  }
  return comp;
}

/**
 * `cycle-introduced`: for each runtime import edge u → v that is new at runtime, the shortest
 * runtime path v → … → u in the working-tree graph closes a cycle that did not exist at the base
 * (it holds an edge the base did not have at runtime). Only edges whose ends share a strongly
 * connected component are searched, and the search stays inside that component.
 */
export function introducedCycles(delta: ImportEdgeDelta): { findings: GovernanceFinding[]; omitted: number } {
  const comp = runtimeComponents(delta.head);
  const sortedOut = new Map<string, string[]>();
  const outOf = (n: string): string[] => {
    let o = sortedOut.get(n);
    if (!o) { o = [...(delta.head.get(n) ?? new Map())].filter(([, i]) => !i.typeOnly).map(([t]) => t).sort(); sortedOut.set(n, o); }
    return o;
  };
  const cycles = new Map<string, string[]>();
  for (const e of delta.runtimeAdded) {
    if (e.from === e.to) continue;
    const c = comp.get(e.from);
    if (c === undefined || comp.get(e.to) !== c) continue;
    // Breadth-first from v to u over runtime edges inside the component: the shortest path.
    const prev = new Map<string, string>([[e.to, '']]);
    const queue = [e.to];
    let found = false;
    for (let qi = 0; qi < queue.length && !found; qi++) {
      for (const next of outOf(queue[qi])) {
        if (prev.has(next) || comp.get(next) !== c) continue;
        prev.set(next, queue[qi]);
        if (next === e.from) { found = true; break; }
        queue.push(next);
      }
    }
    if (!found) continue;
    const path: string[] = [];
    for (let n: string | undefined = e.from; n; n = prev.get(n) || undefined) path.unshift(n);
    // path: v … u, so the cycle is u → v → … → u. Rotated to start at its smallest path, so one
    // cycle closed by two new edges is reported once.
    const open = [e.from, ...path.slice(0, -1)];
    const min = open.reduce((m, x) => (x < m ? x : m), open[0]);
    const i = open.indexOf(min);
    const rotated = [...open.slice(i), ...open.slice(0, i), min];
    const key = rotated.join('\0');
    if (!cycles.has(key)) cycles.set(key, rotated);
  }
  const all = [...cycles.values()].sort((a, b) => a.length - b.length || a.join('\0').localeCompare(b.join('\0')));
  const findings: GovernanceFinding[] = all.slice(0, MAX_CYCLE_CANDIDATES).map(c => ({
    code: 'cycle-introduced',
    severity: 'warning',
    source: 'diff-structure',
    subject: c.join(' → '),
    discriminator: c.join('→'),
    message: `This diff closes an import cycle: ${c.join(' → ')}.`,
    location: { path: c[0] },
  }));
  return { findings, omitted: Math.max(0, all.length - MAX_CYCLE_CANDIDATES) };
}

/** Base files parsed to prove one cycle new; past it, the cycle is not assessed. */
const MAX_BASE_REACH = 1500;

/**
 * Keep only the cycles that are exact and new. Exact: every edge of the cycle is a runtime import in
 * the file's working-tree content (the index may be older than the working tree). New: at the base,
 * one of its files did not exist, or its files could not all reach each other by runtime imports
 * parsed from their base content (otherwise they already formed a cycle there). A cycle that cannot
 * be decided within the read budget is counted as not assessed, never reported.
 */
export async function confirmCycles(
  delta: ImportEdgeDelta,
  found: { findings: GovernanceFinding[]; omitted: number },
  /** Stop reading files at this time (epoch ms); the cycles left are not assessed. */
  until = Number.POSITIVE_INFINITY,
): Promise<{ findings: GovernanceFinding[]; omitted: number; unassessed: number }> {
  if (!delta.headImports || !delta.baseImports) return { ...found, unassessed: 0 };
  // Candidates past the candidate cap were never confirmed: they are not assessed, not "more cycles".
  const confirmed: GovernanceFinding[] = [];
  let unassessed = 0;
  /** Whether `from` reaches `to` at the base by runtime imports; undefined past the budget or unread. */
  const reachesAtBase = async (from: string, to: string): Promise<boolean | undefined> => {
    const seen = new Set([from]);
    let frontier = [from];
    while (frontier.length) {
      if (seen.size > MAX_BASE_REACH) return undefined;
      const maps = await delta.baseImports!(frontier);
      const next: string[] = [];
      for (const m of maps) {
        if (m === undefined) return undefined;
        if (m === null) continue;
        for (const [t, typeOnly] of m) {
          if (typeOnly || seen.has(t)) continue;
          if (t === to) return true;
          seen.add(t);
          next.push(t);
        }
      }
      frontier = next.sort();
    }
    return false;
  };
  for (const [k, f] of found.findings.entries()) {
    // Past the time given, nothing more is read (a caller that gave up must not keep spawning git).
    if (Date.now() > until) { unassessed += found.findings.length - k; break; }
    const cycle = (f.discriminator ?? '').split('→');
    let exact = true;
    let decided = true;
    for (let i = 0; i + 1 < cycle.length; i++) {
      const m = await delta.headImports(cycle[i]);
      if (!m) { decided = false; break; }
      if (m.get(cycle[i + 1]) !== false) { exact = false; break; }
    }
    if (!decided) { unassessed++; continue; }
    if (!exact) continue;
    const nodes = [...new Set(cycle)];
    const atBase = await delta.baseImports(nodes);
    if (atBase.some(m => m === undefined)) { unassessed++; continue; }
    if (atBase.some(m => m === null)) { confirmed.push(f); continue; }
    // One base cycle held them all when the first reaches every other and every other reaches it.
    let wasCycle: boolean | undefined = true;
    for (const n of nodes.slice(1)) {
      const there = await reachesAtBase(nodes[0], n);
      const back = there ? await reachesAtBase(n, nodes[0]) : there;
      if (there === undefined || back === undefined) { wasCycle = undefined; break; }
      if (!there || !back) { wasCycle = false; break; }
    }
    if (wasCycle === undefined) { unassessed++; continue; }
    if (!wasCycle) confirmed.push(f);
  }
  return { findings: confirmed.slice(0, MAX_CYCLES), omitted: Math.max(0, confirmed.length - MAX_CYCLES), unassessed: unassessed + found.omitted };
}

/** Added lines of each changed file, and the files whose lines could not be read. */
export interface AddedLines {
  lines: Map<string, Array<{ line: number; text: string }>>;
  notRead: Array<{ file: string; reason: string }>;
}

/**
 * `secret-added`: a self-identifying credential on a line the diff adds. Test files are not
 * scanned (their fixtures hold example keys); what is skipped is disclosed and makes the answer
 * `partial`. A credential whose text the base version of the file (or a file the diff deletes)
 * already holds is not new: an edited line keeps its old key. A private-key opening line counts only
 * when key material follows it. The subject is the file and the discriminator the kind and a hash of
 * the line, so the finding keeps one identity when lines are added above it; the value is never in
 * the finding.
 */
export async function addedSecrets(
  added: AddedLines,
  isTest: (file: string) => boolean,
  priorText: (file: string) => Promise<string | undefined> = async () => '',
): Promise<{ findings: GovernanceFinding[]; boundaries: string[]; partial?: true }> {
  const findings: GovernanceFinding[] = [];
  const boundaries: string[] = [];
  let testFiles = 0;
  let longLines = 0;
  let unreadPrior = 0;
  for (const [file, lines] of [...added.lines].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (!lines.length) continue;
    if (isTest(file)) { testFiles++; continue; }
    let prior: string | undefined | null = null;
    for (let i = 0; i < lines.length; i++) {
      const { line, text } = lines[i];
      if (text.length > MAX_SCANNED_LINE) { longLines++; continue; }
      const hits = detectSelfIdentifyingSecrets(text).filter(d => {
        if (d.kind !== 'private-key') return true;
        // Key material on the next line: base64, or a PEM header field.
        const next = lines[i + 1];
        return !!next && next.line === line + 1 && /^(?:[A-Za-z0-9+/=]{16,}|Proc-Type:|Comment:)/.test(next.text.trim());
      });
      if (!hits.length) continue;
      if (prior === null) prior = await priorText(file).catch(() => undefined);
      const fresh = hits.filter(d => !(prior && prior.includes(text.slice(d.index, d.index + d.length))));
      if (prior === undefined && hits.length) unreadPrior++;
      // One finding per kind on the line, identified by a hash of the credential itself (so an edit
      // elsewhere on the line, or a move, keeps its identity); the hash is computed in memory only.
      const byKind = new Map<string, string>();
      for (const d of fresh) if (!byKind.has(d.kind)) byKind.set(d.kind, createHash('sha256').update(text.slice(d.index, d.index + d.length)).digest('hex').slice(0, 16));
      for (const [kind, valueHash] of byKind) {
        findings.push({
          code: 'secret-added',
          severity: 'error',
          source: 'diff-structure',
          subject: file,
          discriminator: `${kind}:${valueHash}`,
          message: `${file}:${line} adds text that matches the ${kind} credential pattern (the value is not repeated here).`,
          location: { path: file, line },
        });
      }
    }
  }
  if (testFiles) boundaries.push(`Added lines in ${testFiles} test file(s) were not scanned for credentials.`);
  if (longLines) boundaries.push(`${longLines} added line(s) over ${MAX_SCANNED_LINE} characters were not scanned for credentials.`);
  if (added.notRead.length) boundaries.push(`The added lines of ${added.notRead.length} changed file(s) were not read (${added.notRead.slice(0, 3).map(n => `${n.file}: ${n.reason}`).join('; ')}${added.notRead.length > 3 ? '; …' : ''}), so they were not scanned for credentials.`);
  if (unreadPrior) boundaries.push(`The base version of ${unreadPrior} file(s) with a credential pattern could not be read, so whether the credential was already there is not known; it is reported.`);
  // Test files are left out by design (their fixtures hold example keys), so skipping them is not a
  // gap: the check is partial only when a file it scans was not read.
  const partial = longLines > 0 || added.notRead.length > 0;
  return { findings, boundaries, ...(partial ? { partial: true as const } : {}) };
}

/** Undo git's C-style quoting of a path (`"caf\303\251.ts"`); unquoted paths pass through. */
export function unquoteGitPath(p: string): string {
  if (!p.startsWith('"') || !p.endsWith('"')) return p;
  const body = p.slice(1, -1);
  const bytes: number[] = [];
  const esc: Record<string, number> = { n: 10, t: 9, r: 13, '"': 34, '\\': 92, a: 7, b: 8, f: 12, v: 11 };
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch !== '\\') { bytes.push(...Buffer.from(ch, 'utf8')); continue; }
    const n = body[i + 1];
    if (/[0-7]/.test(n ?? '')) { bytes.push(parseInt(body.slice(i + 1, i + 4), 8)); i += 3; continue; }
    if (n !== undefined && n in esc) { bytes.push(esc[n]); i++; continue; }
    bytes.push(92);
  }
  return Buffer.from(bytes).toString('utf8');
}

/**
 * Parse `git diff -U0` output into the added lines per working-tree path. Headers are read only
 * between hunks; inside a hunk the line counts of its `@@` header decide where it ends, so an added
 * line that starts with `+++` is content, not a header.
 */
export function parseAddedLines(diff: string): { lines: Map<string, Array<{ line: number; text: string }>>; binary: string[] } {
  const lines = new Map<string, Array<{ line: number; text: string }>>();
  const binary: string[] = [];
  let file: string | undefined;
  let oldLeft = 0;
  let newLeft = 0;
  let next = 0;
  for (const raw of diff.split('\n')) {
    if (oldLeft > 0 || newLeft > 0) {
      if (raw.startsWith('\\')) continue; // "\ No newline at end of file"
      if (raw.startsWith('+')) {
        newLeft--;
        if (file !== undefined) (lines.get(file) ?? lines.set(file, []).get(file)!).push({ line: next, text: raw.slice(1) });
        next++;
      } else if (raw.startsWith('-')) oldLeft--;
      else { oldLeft--; newLeft--; next++; } // context (none with -U0)
      continue;
    }
    if (raw.startsWith('diff --git ')) { file = undefined; continue; }
    if (raw.startsWith('+++ ')) {
      const name = unquoteGitPath(raw.slice(4).replace(/\t$/, ''));
      file = name === '/dev/null' ? undefined : name.replace(/^b\//, '');
      continue;
    }
    if (raw.startsWith('Binary files ')) {
      const m = / and (b\/.+|"b\/.+") differ$/.exec(raw);
      if (m) binary.push(unquoteGitPath(m[1]).replace(/^b\//, ''));
      continue;
    }
    const h = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(raw);
    if (h) {
      oldLeft = h[1] === undefined ? 1 : Number(h[1]);
      next = Number(h[2]);
      newLeft = h[3] === undefined ? 1 : Number(h[3]);
    }
  }
  return { lines, binary };
}

/**
 * Per root-relative file, the lines (number and text) the diff from `baseCommit` (the merge-base)
 * adds in the working tree. A file the diff renames is compared with its base path, so a move adds
 * no line. A file not yet added to git is all added, except lines it shares with a file the diff
 * deletes (a move git cannot see). Files it cannot read are listed in `notRead`, never dropped.
 */
export async function addedLineText(root: string, baseCommit: string, files: readonly DiffFile[], untracked: readonly string[]): Promise<AddedLines> {
  const lines = new Map<string, Array<{ line: number; text: string }>>();
  const notRead: AddedLines['notRead'] = [];
  const untrackedSet = new Set(untracked);
  const tracked = files.filter(f => f.status !== 'deleted' && !untrackedSet.has(f.path));
  const deleted = files.filter(f => f.status === 'deleted').map(f => f.path);
  const kept = tracked.slice(0, MAX_PARSED_FILES);
  for (const f of tracked.slice(MAX_PARSED_FILES)) notRead.push({ file: f.path, reason: `past the first ${MAX_PARSED_FILES} changed files` });
  if (kept.length) {
    const { execFileGit } = await import('../../utils/git-exec.js');
    const { gitPathArgs } = await import('../../utils/git-args.js');
    // The base side of every pair: the old path of a rename, and the deleted files a rename may
    // come from, so git pairs them.
    // Bounded: a diff that deletes thousands of files must not overflow the argument list.
    const paths = [...new Set([...kept.flatMap(f => [f.path, ...(f.oldPath ? [f.oldPath] : [])]), ...deleted.slice(0, MAX_PARSED_FILES)])];
    // Fixed output whatever the user's git config: prefixes, unquoted paths (gitPathArgs), no external diff.
    const args = gitPathArgs('diff', '-U0', '--no-color', '--no-ext-diff', '--no-textconv', '-M',
      '--src-prefix=a/', '--dst-prefix=b/', '--relative', baseCommit, '--', ...paths);
    const { stdout } = await execFileGit('git', args, { cwd: root, maxBuffer: 64 * 1024 * 1024 });
    const parsed = parseAddedLines(String(stdout));
    const want = new Set(kept.map(f => f.path));
    for (const [f, ls] of parsed.lines) if (want.has(f)) lines.set(f, ls);
    for (const b of parsed.binary) if (want.has(b)) notRead.push({ file: b, reason: 'a binary file' });
  }
  // Lines of the files the diff deletes: a line an untracked file shares with one is moved, not new.
  let deletedLines = new Set<string>();
  if (deleted.length && untracked.length) {
    const blobs = await baseBlobs(root, baseCommit, deleted.slice(0, MAX_PARSED_FILES));
    deletedLines = new Set([...blobs.values()].flatMap(t => t.split(/\r?\n/).map(l => l.trim()).filter(Boolean)));
  }
  const { readFileConfined } = await import('../../utils/path-confinement.js');
  for (const f of untracked.slice(0, MAX_PARSED_FILES)) {
    const text = await readFileConfined(root, f, MAX_FILE_BYTES).catch((e: unknown) => ({ error: e instanceof Error ? e.message.split('\n')[0] : String(e) }));
    if (typeof text !== 'string') { notRead.push({ file: f, reason: `it could not be read (${text.error})` }); continue; }
    if (text.includes('\0')) { notRead.push({ file: f, reason: 'a binary file' }); continue; }
    const all = text.split(/\r?\n/);
    if (all.length && all[all.length - 1] === '') all.pop(); // the final newline ends a line, it starts none
    lines.set(f, all.map((t, i) => ({ line: i + 1, text: t })).filter(l => !deletedLines.has(l.text.trim())));
  }
  for (const f of untracked.slice(MAX_PARSED_FILES)) notRead.push({ file: f, reason: `past the first ${MAX_PARSED_FILES} untracked files` });
  return { lines, notRead };
}
