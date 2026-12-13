/**
 * check-call-site-recall.ts — how many of the call sites the TypeScript compiler finds does the call
 * graph record, and how many of the graph's call edges does the compiler confirm? (change:
 * record-every-call-site, task 4.1)
 *
 * Samples functions and methods the index holds outside test files, ordered by a seeded hash of each
 * id, so two indexes of the same source are compared on the same functions. For each, the compiler's references that are
 * calls (`f()`, `x.f()`, `new F()`) in non-test files are the truth, as `file:line`. The graph's
 * call edges into the function from non-test callers are the answer, as `file:line`.
 *   recall    = compiler call sites the graph records / compiler call sites
 *   precision = graph call sites the compiler confirms / graph call sites
 * Precision is a lower bound: the compiler misses some dynamic dispatch the graph resolves.
 *
 * Run on an analyzed repository (`openlore analyze` first):
 *   npx tsx scripts/check-call-site-recall.ts [repoDir] [--sample 150] [--seed 1] [--json] [--misses]
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import { readCachedContext } from '../src/core/services/mcp-handlers/utils.js';
import { ARTIFACT_DEPENDENCY_GRAPH, OPENLORE_ANALYSIS_SUBDIR, OPENLORE_DIR } from '../src/constants.js';
import { isTestFile } from '../src/core/analyzer/test-file.js';
import { configureLogger } from '../src/utils/logger.js';
import { seededOrder } from '../src/bench/accuracy/sample.js';
import { ISOLATED_GIT_ENV } from '../src/bench/accuracy/edit-replay.js';
import { declaredNamePosition, rootCompilerOptions } from '../src/bench/accuracy/ts-oracle.js';
import type { SerializedCallGraph } from '../src/core/analyzer/call-graph-types.js';

const TS_FILE = /\.(?:[cm]?ts|tsx|[cm]?js|jsx)$/;

function languageService(root: string, files: string[]): ts.LanguageService {
  const options = rootCompilerOptions(root);
  options.allowJs = true;
  options.noEmit = true;
  const host: ts.LanguageServiceHost = {
    getScriptFileNames: () => files,
    getScriptVersion: () => '1',
    getScriptSnapshot: f => (ts.sys.fileExists(f) ? ts.ScriptSnapshot.fromString(ts.sys.readFile(f) ?? '') : undefined),
    getCurrentDirectory: () => root,
    getCompilationSettings: () => options,
    getDefaultLibFileName: o => ts.getDefaultLibFilePath(o),
    fileExists: ts.sys.fileExists,
    readFile: ts.sys.readFile,
    readDirectory: ts.sys.readDirectory,
    directoryExists: ts.sys.directoryExists,
    getDirectories: ts.sys.getDirectories,
  };
  return ts.createLanguageService(host, ts.createDocumentRegistry());
}

/** The identifier at `pos`, when it is the callee of a call or `new`. */
function isCallAt(sf: ts.SourceFile, pos: number): boolean {
  let found: ts.Node | undefined;
  const visit = (node: ts.Node): void => {
    if (pos < node.getStart(sf) || pos >= node.getEnd()) return;
    if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) { found = node; return; }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  if (!found) return false;
  let callee: ts.Node = found;
  if (ts.isPropertyAccessExpression(found.parent) && found.parent.name === found) callee = found.parent;
  const p = callee.parent;
  return (ts.isCallExpression(p) || ts.isNewExpression(p)) && p.expression === callee;
}

export interface RecallReport {
  root: string;
  seed: number;
  sampled: number;
  /** Functions passed over because the compiler finds no declared name for them. */
  notLocated: number;
  population: number;
  compilerCallSites: number;
  graphCallSites: number;
  /** Compiler call sites the graph records. */
  found: number;
  /** Graph call sites the compiler confirms. */
  confirmed: number;
  recall: number;
  precision: number;
  misses: string[];
  unconfirmed: string[];
}

/** Recall and precision of the call graph of `root` against the compiler, on a seeded sample. */
export async function measureCallSiteRecall(root: string, opts: { sample?: number; seed?: number } = {}): Promise<RecallReport> {
  const sampleSize = opts.sample ?? 150;
  const seed = opts.seed ?? 1;
  configureLogger({ quiet: true });
  const ctx = await readCachedContext(root);
  const cg = ctx?.callGraph as SerializedCallGraph | undefined;
  if (!cg) throw new Error(`No index at ${root}. Run \`openlore analyze\` first.`);

  const tracked = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: root, encoding: 'utf8', env: ISOLATED_GIT_ENV, maxBuffer: 1 << 28 })
    .split('\0').filter(f => TS_FILE.test(f) && !f.endsWith('.d.ts') && !f.includes('node_modules/'));
  const service = languageService(root, tracked.map(f => join(root, f)));
  const program = service.getProgram();
  // Every file the index read: the dependency graph lists files with no function too, which is
  // where module code lives. A file the index skipped is a separate gap and is not counted.
  const indexedFiles = new Set(cg.nodes.filter(n => !n.isExternal).map(n => n.filePath));
  try {
    const dep = JSON.parse(readFileSync(join(root, OPENLORE_DIR, OPENLORE_ANALYSIS_SUBDIR, ARTIFACT_DEPENDENCY_GRAPH), 'utf8')) as { nodes?: Array<{ file?: { path?: string } }> };
    for (const n of dep.nodes ?? []) if (n.file?.path) indexedFiles.add(n.file.path);
  } catch { /* no dependency graph: files with a node only */ }

  // The population in a seeded order that depends only on each id, so two indexes of the same
  // source sample the same functions.
  const population = cg.nodes
    .filter(n => !n.isExternal && !n.isTest && !n.isModule && n.name !== '<module>' && TS_FILE.test(n.filePath)
      && !isTestFile(n.filePath) && n.name !== 'constructor' && /^[A-Za-z_$][\w$]*$/.test(n.name));
  const pool = seededOrder(population, n => n.id, seed);

  const byId = new Map(cg.nodes.map(n => [n.id, n]));
  let truthTotal = 0, found = 0, graphTotal = 0, confirmed = 0, sampled = 0, notLocated = 0;
  const misses: string[] = [];
  const unconfirmed: string[] = [];
  for (const n of pool) {
    if (sampled >= sampleSize) break;
    const abs = join(root, n.filePath);
    const sf = program?.getSourceFile(abs);
    const at = sf ? declaredNamePosition(sf, n) : -1;
    if (at < 0) { notLocated++; continue; }
    sampled++;
    const truth = new Set<string>();
    for (const group of service.findReferences(abs, at) ?? []) {
      for (const ref of group.references) {
        if (ref.isDefinition) continue;
        const rel = ref.fileName.startsWith(`${root}/`) ? ref.fileName.slice(root.length + 1) : ref.fileName;
        // Only files the index covers: a file it skipped is a separate gap.
        if (isTestFile(rel) || !indexedFiles.has(rel)) continue;
        const sf = program.getSourceFile(ref.fileName);
        if (!sf || !isCallAt(sf, ref.textSpan.start)) continue;
        truth.add(`${rel}:${sf.getLineAndCharacterOfPosition(ref.textSpan.start).line + 1}`);
      }
    }
    const graph = new Set<string>();
    for (const e of cg.edges) {
      if (e.calleeId !== n.id || (e.kind && e.kind !== 'calls') || e.line === undefined) continue;
      const caller = byId.get(e.callerId);
      if (!caller || caller.isTest || isTestFile(caller.filePath)) continue;
      graph.add(`${caller.filePath}:${e.line}`);
    }
    truthTotal += truth.size;
    graphTotal += graph.size;
    for (const t of truth) { if (graph.has(t)) found++; else misses.push(`${n.id} ← ${t}`); }
    for (const g of graph) { if (truth.has(g)) confirmed++; else unconfirmed.push(`${n.id} ← ${g}`); }
  }
  const pct = (a: number, b: number) => (b === 0 ? 100 : Math.round((a / b) * 1000) / 10);
  return {
    root, seed, sampled, notLocated, population: population.length,
    compilerCallSites: truthTotal, graphCallSites: graphTotal, found, confirmed,
    recall: pct(found, truthTotal), precision: pct(confirmed, graphTotal),
    misses, unconfirmed,
  };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const flag = (name: string): string | undefined => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
  const showMisses = args.includes('--misses');
  const valueArgs = new Set([flag('--sample'), flag('--seed')]);
  const root = resolve(args.find(a => !a.startsWith('--') && !valueArgs.has(a)) ?? process.cwd());
  const { misses, unconfirmed, ...report } = await measureCallSiteRecall(root, { sample: Number(flag('--sample') ?? 150), seed: Number(flag('--seed') ?? 1) });
  if (args.includes('--json')) console.log(JSON.stringify({ ...report, ...(showMisses ? { misses, unconfirmed } : {}) }, null, 2));
  else {
    console.log(`Sampled ${report.sampled} of ${report.population} functions (seed ${report.seed}).`);
    console.log(`Recall: ${report.recall}% (${report.found} of ${report.compilerCallSites} compiler call sites recorded)`);
    console.log(`Precision: ${report.precision}% (${report.confirmed} of ${report.graphCallSites} graph call sites confirmed by the compiler)`);
    if (showMisses) { for (const m of misses) console.log(`  miss ${m}`); for (const u of unconfirmed) console.log(`  unconfirmed ${u}`); }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(err => { console.error(err instanceof Error ? err.message : err); process.exitCode = 2; });
}
