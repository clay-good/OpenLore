/**
 * Diff-scoped structure checks for `verify_change` (change: add-verification-feedback-loop, group 2).
 *
 * Three facts, each about what THIS diff adds, never about what was already there:
 *
 * - `newArchitectureViolations`: the declared edge rules (`layers`, `forbidden`, `allowedOnly`)
 *   broken by an import edge the diff adds. A violation already present at the base is not one.
 * - `introducedCycles` (`cycle-introduced`): a runtime import cycle that contains an import edge
 *   the diff adds. A cycle with an edge that did not exist at the base cannot have existed there,
 *   so the claim is exact; a cycle that only re-uses base edges is never reported.
 * - `addedSecrets` (`secret-added`): the self-identifying credential patterns of
 *   `secret-redaction.ts` on lines the diff adds. The finding names file, line, and pattern kind,
 *   never the value.
 *
 * Edges come from the index's dependency graph for files the diff does not change, and from the
 * import parser on the base blob and on the working-tree file for files it does change, resolved
 * with the same resolver the dependency graph uses. Read-only and offline.
 */

import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import type { GovernanceFinding } from './mcp-handlers/enforcement-policy.js';
import { detectSelfIdentifyingSecrets } from './secret-redaction.js';

/** A changed file, root-relative. `oldPath`: its base path when the diff renames it. */
export interface DiffFile { path: string; status: 'added' | 'modified' | 'deleted' | 'renamed' | string; oldPath?: string }

/** Changed code files whose imports are compared; past it the rest are disclosed. */
const MAX_PARSED_FILES = 500;
/** Bytes of one file read for its imports or its added lines. */
const MAX_FILE_BYTES = 1024 * 1024;
/** Added lines longer than this are not scanned for credentials (minified or generated text). */
const MAX_SCANNED_LINE = 4096;
/** Cycles reported; the rest are counted. */
const MAX_CYCLES = 20;

type Adjacency = Map<string, Map<string, { typeOnly: boolean }>>;

/** Root-relative import edges at the base and in the working tree, for the files the diff changes. */
export interface ImportEdgeDelta {
  /** The working-tree import graph: unchanged files from the index, changed files re-parsed. */
  head: Adjacency;
  /** Edges (from → to, root-relative) present in the working tree and absent at the base. */
  added: Array<{ from: string; to: string; typeOnly: boolean }>;
  /** Every file the working-tree graph knows (index nodes, plus added files, minus deleted ones). */
  nodes: string[];
  /** Changed code files whose imports could not be compared, with the reason. */
  notAssessed: Array<{ file: string; reason: string }>;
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
 * The import edges the diff adds. Null when the index has no dependency graph (nothing to compare
 * the changed files against). `baseCommit` is the commit the diff is taken from.
 */
export async function importEdgeDelta(root: string, baseCommit: string, files: readonly DiffFile[]): Promise<ImportEdgeDelta | null> {
  const { loadDepGraph } = await import('./mcp-handlers/architecture.js');
  const graph = await loadDepGraph(root);
  if (!graph || !Array.isArray(graph.nodes) || !Array.isArray(graph.edges)) return null;
  const relOf = new Map<string, string>();
  for (const n of graph.nodes) if (n?.id && n.file?.path) relOf.set(n.id, slash(n.file.path));
  const indexed = new Set(relOf.values());

  const { ImportExportParser } = await import('../analyzer/import-parser.js');
  const { computeFileImportEdges } = await import('../analyzer/dependency-graph.js');
  const { readFileConfined } = await import('../../utils/path-confinement.js');
  const { readBlobsAtRef, readBlobsPerFile } = await import('../../utils/git-blobs.js');
  const { detectLanguage } = await import('../analyzer/signature-extractor.js');
  const parser = new ImportExportParser();
  const canonRoot = await realpath(root).catch(() => root);

  const deleted = new Set(files.filter(f => f.status === 'deleted').map(f => f.path));
  const renamedFrom = new Set(files.filter(f => f.oldPath && f.oldPath !== f.path).map(f => f.oldPath!));
  const notAssessed: Array<{ file: string; reason: string }> = [];
  // A code file the analyzer reads (a language it detects): the others have no imports to compare.
  const code = files.filter(f => detectLanguage(f.path) !== 'unknown' || (f.oldPath && detectLanguage(f.oldPath) !== 'unknown'));
  const parsed = code.slice(0, MAX_PARSED_FILES);
  for (const f of code.slice(MAX_PARSED_FILES)) notAssessed.push({ file: f.path, reason: `past the first ${MAX_PARSED_FILES} changed code files` });

  const headNodes = new Set(indexed);
  for (const f of parsed) if (f.status !== 'deleted') headNodes.add(f.path);
  for (const d of deleted) headNodes.delete(d);
  for (const o of renamedFrom) headNodes.delete(o);
  const baseNodes = new Set(indexed);
  for (const f of parsed) {
    if (f.status === 'added') baseNodes.delete(f.path);
    else baseNodes.add(f.oldPath ?? f.path);
  }
  for (const f of parsed) if (f.oldPath && f.oldPath !== f.path) baseNodes.delete(f.path);

  const abs = (rel: string) => join(canonRoot, rel);
  const relFromAbs = (a: string) => slash(a.startsWith(canonRoot) ? a.slice(canonRoot.length).replace(/^[\\/]/, '') : a);
  const headSet = new Set([...headNodes].map(abs));
  const baseSet = new Set([...baseNodes].map(abs));
  const edgesOf = async (rel: string, content: string, set: ReadonlySet<string>): Promise<Array<{ to: string; typeOnly: boolean }> | string> => {
    // Kotlin resolves only through the package index of the whole graph, which is not rebuilt here.
    if (/\.kts?$/i.test(rel)) return 'Kotlin imports resolve through the package index, which this comparison does not build';
    try {
      const analysis = parser.parseContent(abs(rel), content);
      const out = await computeFileImportEdges(abs(rel), analysis, set as Set<string>, canonRoot);
      return out.map(e => ({ to: relFromAbs(e.target), typeOnly: e.isTypeOnly === true }));
    } catch (e) {
      return e instanceof Error ? e.message.split('\n')[0] : String(e);
    }
  };

  // Base blobs of the changed files that existed there (at their base path).
  const basePaths = parsed.filter(f => f.status !== 'added').map(f => f.oldPath ?? f.path);
  let blobs: Map<string, string>;
  try { blobs = await readBlobsAtRef(root, baseCommit, basePaths); } catch { blobs = await readBlobsPerFile(root, baseCommit, basePaths).catch(() => new Map()); }

  const headEdges = new Map<string, Array<{ to: string; typeOnly: boolean }>>();
  const baseEdges = new Map<string, Array<{ to: string; typeOnly: boolean }>>();
  const comparable = new Set<string>();
  for (const f of parsed) {
    let head: Array<{ to: string; typeOnly: boolean }> | string = [];
    if (f.status !== 'deleted') {
      const text = await readFileConfined(root, f.path, MAX_FILE_BYTES).catch((e: unknown) => ({ error: e instanceof Error ? e.message.split('\n')[0] : String(e) }));
      head = typeof text === 'string' ? await edgesOf(f.path, text, headSet) : `the working-tree file could not be read (${text.error})`;
    }
    let base: Array<{ to: string; typeOnly: boolean }> | string = [];
    if (f.status !== 'added') {
      const text = blobs.get(f.oldPath ?? f.path);
      base = text === undefined ? 'the base revision could not be read' : await edgesOf(f.oldPath ?? f.path, text, baseSet);
    }
    if (typeof head === 'string' || typeof base === 'string') {
      // Neither side is guessed: the file's index edges stand for both, so no delta is claimed.
      notAssessed.push({ file: f.path, reason: typeof head === 'string' ? head : base as string });
      continue;
    }
    comparable.add(f.path);
    headEdges.set(f.path, head);
    baseEdges.set(f.oldPath ?? f.path, base);
  }

  // The working-tree graph: every index import edge whose source the diff did not re-parse, then
  // the re-parsed edges. HTTP and call-synthesized edges are not imports.
  const head: Adjacency = new Map();
  for (const e of graph.edges as Array<{ source: string; target: string; isTypeOnly?: boolean; httpEdge?: unknown; isCallEdge?: boolean }>) {
    if (e.httpEdge !== undefined || e.isCallEdge === true) continue;
    const from = relOf.get(e.source);
    const to = relOf.get(e.target);
    if (!from || !to || comparable.has(from) || !headNodes.has(from) || !headNodes.has(to)) continue;
    addEdge(head, from, to, e.isTypeOnly === true);
  }
  const added: ImportEdgeDelta['added'] = [];
  for (const [from, edges] of headEdges) {
    const f = parsed.find(x => x.path === from)!;
    const before = new Set((baseEdges.get(f.oldPath ?? f.path) ?? []).map(e => e.to));
    for (const e of edges) {
      addEdge(head, from, e.to, e.typeOnly);
      if (!before.has(e.to)) added.push({ from, to: e.to, typeOnly: e.typeOnly });
    }
  }
  // One entry per edge: a file importing the same target twice adds one edge.
  const seen = new Set<string>();
  const unique = added.filter(e => { const k = `${e.from}\0${e.to}`; if (seen.has(k)) return false; seen.add(k); return true; })
    .map(e => ({ ...e, typeOnly: head.get(e.from)?.get(e.to)?.typeOnly ?? e.typeOnly }))
    .sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to));
  return { head, added: unique, nodes: [...headNodes].sort(), notAssessed };
}

/** The edge-rule kinds a single added edge can break. */
const EDGE_RULE_KINDS = new Set(['layers', 'forbidden', 'allowedOnly']);

/**
 * Architecture-rule violations on the import edges the diff adds. Inert (no findings, no
 * boundary) when no rule is declared.
 */
export async function newArchitectureViolations(root: string, delta: ImportEdgeDelta | { error: string }): Promise<{ findings: GovernanceFinding[]; boundaries: string[] }> {
  const { readOpenLoreConfig } = await import('./config-manager.js');
  const { confinedOpenspecRel } = await import('../../utils/openspec-dir.js');
  const { loadArchitectureRules } = await import('../architecture/rules.js');
  const { scanViolations } = await import('../architecture/check.js');
  const { architectureViolationFindings } = await import('./mcp-handlers/architecture.js');
  const config = await readOpenLoreConfig(root).catch(() => null);
  const rules = await loadArchitectureRules(root, { openspecPath: confinedOpenspecRel(root, config?.openspecPath) });
  const boundaries: string[] = [];
  if (rules.assessmentComplete === false) {
    return { findings: [], boundaries: ['The architecture rules could not be fully read, so new architecture violations were not assessed; check_architecture names the problem.'] };
  }
  const edgeRules = rules.rules.filter(r => EDGE_RULE_KINDS.has(r.kind));
  const other = [...new Set(rules.rules.filter(r => !EDGE_RULE_KINDS.has(r.kind)).map(r => r.kind))];
  if (other.length) boundaries.push(`Architecture rules of kind ${other.join(', ')} are not graded per diff here; check_architecture reports them for the whole repository.`);
  if (!edgeRules.length) return { findings: [], boundaries };
  if ('error' in delta) return { findings: [], boundaries: [...boundaries, `New architecture violations were not assessed: ${delta.error}.`] };
  if (delta.notAssessed.length) boundaries.push(`Imports of ${delta.notAssessed.length} changed file(s) were not compared, so an architecture violation they add is not assessed.`);
  if (!delta.added.length) return { findings: [], boundaries };
  // Only the added edges: every violation found is one this diff adds.
  const graph = {
    nodes: delta.nodes.map(p => ({ id: p, file: { path: p, absolutePath: p }, metrics: { inDegree: 0, outDegree: 0 } })),
    edges: delta.added.map(e => ({ source: e.from, target: e.to, isTypeOnly: e.typeOnly })),
  } as unknown as Parameters<typeof scanViolations>[0];
  const scan = scanViolations(graph, { ...rules, rules: edgeRules });
  return { findings: architectureViolationFindings(scan.violations), boundaries };
}

/**
 * `cycle-introduced`: for each runtime import edge u → v the diff adds, the shortest runtime path
 * v → … → u in the working-tree graph closes a cycle that did not exist at the base (it holds an
 * edge the base did not have). Type-only imports are not runtime edges and close no cycle here.
 */
export function introducedCycles(delta: ImportEdgeDelta): { findings: GovernanceFinding[]; omitted: number } {
  const cycles = new Map<string, string[]>();
  for (const e of delta.added) {
    if (e.typeOnly || e.from === e.to) continue;
    // Breadth-first from v to u over runtime edges: the shortest path, deterministic by sorted order.
    const prev = new Map<string, string>([[e.to, '']]);
    const queue = [e.to];
    let found = false;
    for (let qi = 0; qi < queue.length && !found; qi++) {
      const n = queue[qi];
      for (const [next, info] of [...(delta.head.get(n) ?? new Map())].sort((a, b) => a[0].localeCompare(b[0]))) {
        if (info.typeOnly || prev.has(next)) continue;
        prev.set(next, n);
        if (next === e.from) { found = true; break; }
        queue.push(next);
      }
    }
    if (!found) continue;
    const path: string[] = [];
    for (let n: string | undefined = e.from; n; n = prev.get(n) || undefined) path.unshift(n);
    // path: v … u, so the cycle is u → v → … → u. Rotated to start at its smallest path, so one
    // cycle closed by two added edges is reported once.
    const open = [e.from, ...path.slice(0, -1)];
    const min = open.reduce((m, c) => (c < m ? c : m), open[0]);
    const i = open.indexOf(min);
    const rotated = [...open.slice(i), ...open.slice(0, i), min];
    const key = rotated.join('\0');
    if (!cycles.has(key)) cycles.set(key, rotated);
  }
  const all = [...cycles.values()].sort((a, b) => a.length - b.length || a.join('\0').localeCompare(b.join('\0')));
  const findings: GovernanceFinding[] = all.slice(0, MAX_CYCLES).map(c => ({
    code: 'cycle-introduced',
    severity: 'warning',
    source: 'diff-structure',
    subject: c.join(' → '),
    discriminator: c.join('→'),
    message: `This diff closes an import cycle: ${c.join(' → ')}.`,
    location: { path: c[0] },
  }));
  return { findings, omitted: Math.max(0, all.length - MAX_CYCLES) };
}

/**
 * `secret-added`: a self-identifying credential on a line the diff adds. `added` maps each
 * root-relative file to its added lines (line number and text). Test files are not scanned (their
 * fixtures hold example keys); the count left out is disclosed.
 */
export function addedSecrets(added: ReadonlyMap<string, ReadonlyArray<{ line: number; text: string }>>, isTest: (file: string) => boolean): { findings: GovernanceFinding[]; boundaries: string[] } {
  const findings: GovernanceFinding[] = [];
  const boundaries: string[] = [];
  let testFiles = 0;
  let longLines = 0;
  for (const [file, lines] of [...added].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (!lines.length) continue;
    if (isTest(file)) { testFiles++; continue; }
    for (const { line, text } of lines) {
      if (text.length > MAX_SCANNED_LINE) { longLines++; continue; }
      const kinds = [...new Set(detectSelfIdentifyingSecrets(text).map(d => d.kind))];
      for (const kind of kinds) {
        findings.push({
          code: 'secret-added',
          severity: 'error',
          source: 'diff-structure',
          subject: `${file}:${line}`,
          discriminator: kind,
          message: `${file}:${line} adds text that matches the ${kind} credential pattern (the value is not repeated here).`,
          location: { path: file, line },
        });
      }
    }
  }
  if (testFiles) boundaries.push(`Added lines in ${testFiles} test file(s) were not scanned for credentials.`);
  if (longLines) boundaries.push(`${longLines} added line(s) over ${MAX_SCANNED_LINE} characters were not scanned for credentials.`);
  return { findings, boundaries };
}

/**
 * Per root-relative file, the lines (number and text) the diff against `base` adds in the working
 * tree. `git diff -U0` gives the added lines of tracked files; a file not yet added to git is all
 * added. Bounded per file.
 */
export async function addedLineText(root: string, base: string, tracked: readonly string[], untracked: readonly string[]): Promise<Map<string, Array<{ line: number; text: string }>>> {
  const out = new Map<string, Array<{ line: number; text: string }>>();
  if (tracked.length) {
    const { execFileGit } = await import('../../utils/git-exec.js');
    const { gitPathArgs } = await import('../../utils/git-args.js');
    const { stdout } = await execFileGit('git', gitPathArgs('diff', '-U0', '--no-color', '--relative', '--no-ext-diff', '--no-renames', base, '--', ...tracked.slice(0, MAX_PARSED_FILES)), { cwd: root, maxBuffer: 64 * 1024 * 1024 });
    let file: string | undefined;
    let next = 0;
    for (const line of String(stdout).split('\n')) {
      if (line.startsWith('+++ ')) { const m = /^\+\+\+ b\/(.+)$/.exec(line); file = m?.[1]; continue; }
      if (line.startsWith('--- ')) continue;
      const h = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (h) { next = Number(h[1]); continue; }
      if (file && line.startsWith('+')) {
        (out.get(file) ?? out.set(file, []).get(file)!).push({ line: next, text: line.slice(1) });
        next++;
      }
    }
  }
  const { readFileConfined } = await import('../../utils/path-confinement.js');
  for (const f of untracked.slice(0, MAX_PARSED_FILES)) {
    const text = await readFileConfined(root, f, MAX_FILE_BYTES).catch(() => undefined);
    if (text === undefined || text.includes('\0')) continue;
    out.set(f, text.split(/\r?\n/).map((t, i) => ({ line: i + 1, text: t })));
  }
  return out;
}
