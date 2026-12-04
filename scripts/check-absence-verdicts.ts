/**
 * check-absence-verdicts.ts — does `verify_claim` ever confirm "dead" or "safe to change" for a
 * function the TypeScript compiler says is used? (change: fix-unproven-absence-verdicts, tasks 4.1–4.3)
 *
 * For every TypeScript or JavaScript function and method the index holds outside test files, this
 * asks the compiler's language service for its references (test files count as uses), and asks
 * OpenLore's `verify_claim` for `dead` and `safe-to-change`. It prints:
 *   - every function the compiler says is used that OpenLore confirms dead or safe to change (must be 0);
 *   - how many functions the compiler says are unused that OpenLore still confirms (the rule's cost).
 *
 * Only the claims that can be confirmed are asked: `dead` for the symbols the graph finds unreachable,
 * and `safe-to-change` for the symbols with no caller edge. Every other claim is refuted by the
 * graph before the search runs, so skipping it changes no count.
 *
 * Run on an analyzed repository (`openlore analyze` first):
 *   npx tsx scripts/check-absence-verdicts.ts [repoDir] [--json]
 *
 * Exits 1 when a used function is confirmed. Manual check; CI wiring is
 * `gate-releases-on-agent-outcomes` task 1.2.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import ts from 'typescript';
import { handleVerifyClaim } from '../src/core/services/mcp-handlers/claim-verification.js';
import { readCachedContext } from '../src/core/services/mcp-handlers/utils.js';
import { deadCodeIds } from '../src/core/services/mcp-handlers/reachability.js';
import { isTestFile } from '../src/core/analyzer/test-file.js';
import { configureLogger } from '../src/utils/logger.js';
import { escapeRegExp } from '../src/utils/misc.js';
import type { FunctionNode, SerializedCallGraph } from '../src/core/analyzer/call-graph-types.js';

const args = process.argv.slice(2);
const asJson = args.includes('--json');
const root = resolve(args.find(a => !a.startsWith('--')) ?? process.cwd());
const TS_FILE = /\.(?:[cm]?ts|tsx|[cm]?js|jsx)$/;

/** A compiler reference outside the declaration's own body. */
interface Use {
  /** `file:line`. */
  at: string;
  /** In a comment (a `{@link}`): the design counts it as no use. */
  comment: boolean;
  /** Inside another function the graph finds dead: a dead chain, which `dead` may confirm. */
  inDeadCaller: boolean;
}

interface Row {
  id: string;
  exported: boolean;
  method: boolean;
  uses: Use[];
  dead?: string;
  safe?: string;
}

/** `typescript` keeps `isInComment` internal; it has been stable since 2.x. */
const isInComment = (ts as unknown as { isInComment(sf: ts.SourceFile, pos: number): unknown }).isInComment;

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
  const body = text.slice(n.startIndex, n.endIndex);
  const re = new RegExp(`(?<![\\w$])${escapeRegExp(n.name)}(?![\\w$])`);
  const m = re.exec(body);
  return m ? n.startIndex + m.index : -1;
}

function isExported(text: string, n: FunctionNode): boolean {
  if (n.className) return false;
  const lineStart = text.lastIndexOf('\n', n.startIndex - 1) + 1;
  return /^\s*export\b/.test(text.slice(lineStart, n.startIndex + 60));
}

async function main(): Promise<void> {
  configureLogger({ quiet: true });
  const ctx = await readCachedContext(root);
  const cg = ctx?.callGraph as SerializedCallGraph | undefined;
  if (!cg) throw new Error(`No index at ${root}. Run \`openlore analyze\` first.`);

  const tracked = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 28 })
    .split('\0').filter(f => TS_FILE.test(f) && !f.endsWith('.d.ts') && !f.includes('node_modules/'));
  const service = languageService(tracked.map(f => join(root, f)));

  const candidates = cg.nodes.filter(n => !n.isExternal && !n.isTest && TS_FILE.test(n.filePath)
    && !isTestFile(n.filePath) && n.name !== 'constructor' && /^[A-Za-z_$][\w$]*$/.test(n.name));
  const deadIds = await deadCodeIds(root, cg);
  const hasCaller = new Set(cg.edges.filter(e => e.calleeId && e.callerId !== e.calleeId
    && (!e.kind || e.kind === 'calls' || e.kind === 'overrides')).map(e => e.calleeId!));

  const spans = new Map<string, FunctionNode[]>();
  for (const n of cg.nodes) if (!n.isExternal) spans.set(n.filePath, [...(spans.get(n.filePath) ?? []), n]);
  /** The innermost indexed function around a position, if any. */
  const enclosing = (file: string, pos: number): FunctionNode | undefined => (spans.get(file) ?? [])
    .filter(n => pos >= n.startIndex && pos < n.endIndex)
    .sort((a, b) => (a.endIndex - a.startIndex) - (b.endIndex - b.startIndex))[0];

  const rows: Row[] = [];
  const texts = new Map<string, string>();
  for (const n of candidates) {
    const abs = join(root, n.filePath);
    let text = texts.get(abs);
    if (text === undefined) {
      try { text = readFileSync(abs, 'utf8'); } catch { continue; }
      texts.set(abs, text);
    }
    const at = namePosition(text, n);
    if (at < 0 || !service.getProgram()?.getSourceFile(abs)) continue;
    const uses: Use[] = [];
    for (const group of service.findReferences(abs, at) ?? []) {
      for (const ref of group.references) {
        if (ref.isDefinition) continue;
        const inOwnBody = ref.fileName === abs && ref.textSpan.start >= n.startIndex && ref.textSpan.start < n.endIndex;
        if (inOwnBody) continue;
        const src = service.getProgram()?.getSourceFile(ref.fileName);
        const line = src ? src.getLineAndCharacterOfPosition(ref.textSpan.start).line + 1 : 0;
        const rel = ref.fileName.startsWith(`${root}/`) ? ref.fileName.slice(root.length + 1) : ref.fileName;
        const caller = enclosing(rel, ref.textSpan.start);
        uses.push({
          at: `${rel}:${line}`,
          comment: !!src && !!isInComment(src, ref.textSpan.start),
          inDeadCaller: !!caller && caller.id !== n.id && deadIds.has(caller.id),
        });
      }
    }
    rows.push({ id: n.id, exported: isExported(text, n), method: !!n.className, uses });
  }

  for (const r of rows) {
    if (deadIds.has(r.id)) r.dead = ((await handleVerifyClaim({ directory: root, kind: 'dead', subject: r.id })) as { verdict: string }).verdict;
    if (!hasCaller.has(r.id)) r.safe = ((await handleVerifyClaim({ directory: root, kind: 'safe-to-change', subject: r.id })) as { verdict: string }).verdict;
  }

  const realUses = (r: Row) => r.uses.filter(u => !u.comment);
  const used = rows.filter(r => realUses(r).length > 0);
  const unused = rows.filter(r => realUses(r).length === 0);
  // `dead` may be confirmed when every use sits in another dead function (a dead chain);
  // `safe-to-change` may not, since that caller still breaks.
  const wrongDead = (r: Row) => r.dead === 'confirmed' && realUses(r).some(u => !u.inDeadCaller);
  const wrongSafe = (r: Row) => r.safe === 'confirmed' && realUses(r).length > 0;
  const wrong = used.filter(r => wrongDead(r) || wrongSafe(r));
  const confirmed = (r: Row) => r.dead === 'confirmed' || r.safe === 'confirmed';
  const confirmedUnused = (set: Row[]) => set.filter(confirmed).length;
  const unusedExported = unused.filter(r => r.exported);
  const unusedMethods = unused.filter(r => r.method);
  const report = {
    root,
    functions: rows.length,
    usedByCompiler: used.length,
    unusedByCompiler: unused.length,
    confirmedAlthoughUsed: wrong.map(r => ({ id: r.id, dead: r.dead, safe: r.safe, uses: realUses(r).slice(0, 3).map(u => u.at) })),
    confirmedDeadChains: used.filter(r => r.dead === 'confirmed' && !wrongDead(r)).length,
    confirmedWithOnlyCommentLinks: rows.filter(r => confirmed(r) && r.uses.length > 0 && realUses(r).length === 0).map(r => r.id),
    unusedExportedConfirmed: `${confirmedUnused(unusedExported)} of ${unusedExported.length}`,
    unusedMethodsConfirmed: `${confirmedUnused(unusedMethods)} of ${unusedMethods.length}`,
    unusedConfirmed: `${confirmedUnused(unused)} of ${unused.length}`,
    unusedNotConfirmed: unused.filter(r => !confirmed(r)).map(r => ({ id: r.id, dead: r.dead, safe: r.safe })),
  };
  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`Functions and methods checked: ${report.functions} (${report.usedByCompiler} used, ${report.unusedByCompiler} unused, by the compiler)`);
    console.log(`Confirmed dead or safe to change although the compiler finds a use: ${wrong.length}`);
    for (const w of report.confirmedAlthoughUsed) console.log(`  ${w.id} (dead ${w.dead ?? '-'}, safe ${w.safe ?? '-'}): ${w.uses.join(', ')}`);
    console.log(`Confirmed dead, used only by other dead functions (a dead chain): ${report.confirmedDeadChains}`);
    console.log(`Confirmed, referenced only in comments: ${report.confirmedWithOnlyCommentLinks.length}`);
    console.log(`Unused exported functions still confirmed: ${report.unusedExportedConfirmed}`);
    console.log(`Unused methods still confirmed: ${report.unusedMethodsConfirmed}`);
    console.log(`All unused still confirmed: ${report.unusedConfirmed}`);
  }
  process.exitCode = wrong.length > 0 ? 1 : 0;
}

main().catch(err => { console.error(err instanceof Error ? err.message : err); process.exitCode = 2; });
