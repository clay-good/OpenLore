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
import ts from 'typescript';
import { readCachedContext } from '../src/core/services/mcp-handlers/utils.js';
import { ARTIFACT_DEPENDENCY_GRAPH, OPENLORE_ANALYSIS_SUBDIR, OPENLORE_DIR } from '../src/constants.js';
import { isTestFile } from '../src/core/analyzer/test-file.js';
import { configureLogger } from '../src/utils/logger.js';
import { escapeRegExp } from '../src/utils/misc.js';
import type { FunctionNode, SerializedCallGraph } from '../src/core/analyzer/call-graph-types.js';

const args = process.argv.slice(2);
const flag = (name: string): string | undefined => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const asJson = args.includes('--json');
const showMisses = args.includes('--misses');
const sampleSize = Number(flag('--sample') ?? 150);
const seed = Number(flag('--seed') ?? 1);
const valueArgs = new Set([flag('--sample'), flag('--seed')]);
const root = resolve(args.find(a => !a.startsWith('--') && !valueArgs.has(a)) ?? process.cwd());
const TS_FILE = /\.(?:[cm]?ts|tsx|[cm]?js|jsx)$/;

/** A seeded hash of a function id: ordering by it picks the same functions from two indexes
 *  wherever their ids match, even when one index holds functions the other does not. */
function rank(seed: number, id: string): number {
  let h = (0x811c9dc5 ^ seed) >>> 0;
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 0x01000193) >>> 0;
  h ^= h >>> 15; h = Math.imul(h, 0x2c1b3c6d) >>> 0; h ^= h >>> 12;
  return h >>> 0;
}

function languageService(files: string[]): ts.LanguageService {
  const configPath = ts.findConfigFile(root, ts.sys.fileExists, 'tsconfig.json');
  const options: ts.CompilerOptions = configPath
    ? ts.parseJsonConfigFileContent(ts.readConfigFile(configPath, ts.sys.readFile).config, ts.sys, root).options
    : {};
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

/** The offset of the declared name inside the node's span, or -1. */
function namePosition(text: string, n: FunctionNode): number {
  const re = new RegExp(`(?<![\\w$])${escapeRegExp(n.name)}(?![\\w$])`);
  const m = re.exec(text.slice(n.startIndex, n.endIndex));
  return m ? n.startIndex + m.index : -1;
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

async function main(): Promise<void> {
  configureLogger({ quiet: true });
  const ctx = await readCachedContext(root);
  const cg = ctx?.callGraph as SerializedCallGraph | undefined;
  if (!cg) throw new Error(`No index at ${root}. Run \`openlore analyze\` first.`);

  const tracked = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 28 })
    .split('\0').filter(f => TS_FILE.test(f) && !f.endsWith('.d.ts') && !f.includes('node_modules/'));
  const service = languageService(tracked.map(f => join(root, f)));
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
  const pool = population
    .map(n => ({ n, r: rank(seed, n.id) }))
    .sort((a, b) => a.r - b.r || (a.n.id < b.n.id ? -1 : a.n.id > b.n.id ? 1 : 0))
    .map(x => x.n);

  const byId = new Map(cg.nodes.map(n => [n.id, n]));
  let truthTotal = 0, found = 0, graphTotal = 0, confirmed = 0, sampled = 0;
  const misses: string[] = [];
  const unconfirmed: string[] = [];
  for (const n of pool) {
    if (sampled >= sampleSize) break;
    const abs = join(root, n.filePath);
    let text: string;
    try { text = readFileSync(abs, 'utf8'); } catch { continue; }
    const at = namePosition(text, n);
    if (at < 0 || !program?.getSourceFile(abs)) continue;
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
  const report = {
    root, seed, sampled, population: population.length,
    compilerCallSites: truthTotal, graphCallSites: graphTotal,
    recall: pct(found, truthTotal), precision: pct(confirmed, graphTotal),
    ...(showMisses ? { misses, unconfirmed } : {}),
  };
  if (asJson) console.log(JSON.stringify(report, null, 2));
  else {
    console.log(`Sampled ${sampled} of ${population.length} functions (seed ${seed}).`);
    console.log(`Recall: ${report.recall}% (${found} of ${truthTotal} compiler call sites recorded)`);
    console.log(`Precision: ${report.precision}% (${confirmed} of ${graphTotal} graph call sites confirmed by the compiler)`);
    if (showMisses) { for (const m of misses) console.log(`  miss ${m}`); for (const u of unconfirmed) console.log(`  unconfirmed ${u}`); }
  }
}

main().catch(err => { console.error(err instanceof Error ? err.message : err); process.exitCode = 2; });
