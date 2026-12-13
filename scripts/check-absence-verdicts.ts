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
 *   npx tsx scripts/check-absence-verdicts.ts [repoDir] [--json] [--askable-only [--sample N] [--seed S]]
 *
 * Exits 1 when a used function is confirmed. CI runs it through `scripts/check-accuracy.ts`
 * (`gate-releases-on-agent-outcomes` task 1.2) with `--askable-only`: the compiler is asked only
 * about the functions a claim can be confirmed for, which gives the same wrong-answer list in a
 * fraction of the time (the counts of unused functions then cover those functions only). With
 * `--sample N` it checks a fixed-seed sample of them, so its list is that sample's part of the list.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import { handleVerifyClaim } from '../src/core/services/mcp-handlers/claim-verification.js';
import { readCachedContext } from '../src/core/services/mcp-handlers/utils.js';
import { deadCodeIds } from '../src/core/services/mcp-handlers/reachability.js';
import { isTestFile } from '../src/core/analyzer/test-file.js';
import { configureLogger } from '../src/utils/logger.js';
import { seededOrder } from '../src/bench/accuracy/sample.js';
import { ISOLATED_GIT_ENV } from '../src/bench/accuracy/edit-replay.js';
import { declaredNamePosition, rootCompilerOptions } from '../src/bench/accuracy/ts-oracle.js';
import type { FunctionNode, SerializedCallGraph } from '../src/core/analyzer/call-graph-types.js';

const TS_FILE = /\.(?:[cm]?ts|tsx|[cm]?js|jsx)$/;

/** A compiler reference outside the declaration's own body. */
interface Use {
  /** `file:line`. */
  at: string;
  /** In a comment (a `{@link}`): the design counts it as no use. */
  comment: boolean;
  /** The innermost indexed function the use sits in, if any. */
  callerId?: string;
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

function isExported(text: string, n: FunctionNode): boolean {
  if (n.className) return false;
  const lineStart = text.lastIndexOf('\n', n.startIndex - 1) + 1;
  return /^\s*export\b/.test(text.slice(lineStart, n.startIndex + 60));
}

/** A used function that `verify_claim` confirms dead or safe to change: a false absence answer. */
export interface WrongAbsence { id: string; dead?: string; safe?: string; uses: string[] }

export interface AbsenceReport {
  root: string;
  /**
   * Functions a claim could be confirmed for, and how many of them the compiler was asked about
   * (`askableOnly`). A checked function the compiler finds unused gets no claim: no answer for it
   * can be a false absence answer.
   */
  askable?: { total: number; checked: number; seed?: number };
  functions: number;
  /** Functions passed over because the compiler finds no declared name for them. */
  notLocated: number;
  usedByCompiler: number;
  unusedByCompiler: number;
  confirmedAlthoughUsed: WrongAbsence[];
  confirmedDeadChains: number;
  /** Absent with `askableOnly`, where unused functions are not asked. */
  confirmedWithOnlyCommentLinks?: string[];
  /** The rule's cost; `not measured` with `askableOnly`, where unused functions are not asked. */
  unusedExportedConfirmed: string;
  unusedMethodsConfirmed: string;
  unusedConfirmed: string;
  /** The same as counts, for the gate; absent with `askableOnly`. */
  unusedCounts?: { confirmed: number; total: number };
  unusedNotConfirmed: Array<{ id: string; dead?: string; safe?: string }>;
}

/**
 * Every TypeScript or JavaScript function the index of `root` holds, judged against the compiler.
 * `askableOnly`: ask the compiler only about the functions a claim can be confirmed for.
 */
export async function checkAbsenceVerdicts(root: string, opts: { askableOnly?: boolean; sample?: number; seed?: number } = {}): Promise<AbsenceReport> {
  configureLogger({ quiet: true });
  const ctx = await readCachedContext(root);
  const cg = ctx?.callGraph as SerializedCallGraph | undefined;
  if (!cg) throw new Error(`No index at ${root}. Run \`openlore analyze\` first.`);

  const tracked = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: root, encoding: 'utf8', env: ISOLATED_GIT_ENV, maxBuffer: 1 << 28 })
    .split('\0').filter(f => TS_FILE.test(f) && !f.endsWith('.d.ts') && !f.includes('node_modules/'));
  const service = languageService(root, tracked.map(f => join(root, f)));

  const all = cg.nodes.filter(n => !n.isExternal && !n.isTest && TS_FILE.test(n.filePath)
    && !isTestFile(n.filePath) && n.name !== 'constructor' && /^[A-Za-z_$][\w$]*$/.test(n.name));
  const deadIds = await deadCodeIds(root, cg);
  const hasCaller = new Set(cg.edges.filter(e => e.calleeId && e.callerId !== e.calleeId
    && (!e.kind || e.kind === 'calls' || e.kind === 'overrides')).map(e => e.calleeId!));
  // A claim is asked below only for these; for any other function no answer can be wrong.
  const askable = opts.askableOnly ? all.filter(n => deadIds.has(n.id) || !hasCaller.has(n.id)) : all;
  // `sample`: a fixed-seed sample of them, so a run fits a CI time limit.
  const candidates = opts.sample !== undefined ? seededOrder(askable, n => n.id, opts.seed ?? 1).slice(0, opts.sample) : askable;

  const spans = new Map<string, FunctionNode[]>();
  for (const n of cg.nodes) if (!n.isExternal) spans.set(n.filePath, [...(spans.get(n.filePath) ?? []), n]);
  /** The innermost indexed function around a position, if any. */
  const enclosing = (file: string, pos: number): FunctionNode | undefined => (spans.get(file) ?? [])
    .filter(n => pos >= n.startIndex && pos < n.endIndex)
    .sort((a, b) => (a.endIndex - a.startIndex) - (b.endIndex - b.startIndex))[0];

  const byId = new Map(cg.nodes.map(n => [n.id, n]));
  const texts = new Map<string, string>();
  const usesMemo = new Map<string, Use[] | null>();
  /** Every compiler reference to `n` outside its own body; null when the compiler cannot be asked. */
  const usesOf = (n: FunctionNode): Use[] | null => {
    if (usesMemo.has(n.id)) return usesMemo.get(n.id)!;
    const abs = join(root, n.filePath);
    let text = texts.get(abs);
    if (text === undefined) {
      try { text = readFileSync(abs, 'utf8'); } catch { usesMemo.set(n.id, null); return null; }
      texts.set(abs, text);
    }
    const sf = service.getProgram()?.getSourceFile(abs);
    const at = sf ? declaredNamePosition(sf, n) : -1;
    if (at < 0) { usesMemo.set(n.id, null); return null; }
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
        uses.push({ at: `${rel}:${line}`, comment: !!src && !!isInComment(src, ref.textSpan.start), callerId: caller?.id });
      }
    }
    usesMemo.set(n.id, uses);
    return uses;
  };

  const rows: Row[] = [];
  let notLocated = 0;
  for (const n of candidates) {
    const uses = usesOf(n);
    if (!uses) { notLocated++; continue; }
    rows.push({ id: n.id, exported: isExported(texts.get(join(root, n.filePath))!, n), method: !!n.className, uses });
  }

  const deadMemo = new Map<string, boolean>();
  /**
   * The compiler finds no live use of `id`: every use is in a comment or in a function that is
   * itself unused by this rule. The graph's own dead set is not trusted for the caller (round 1
   * review). A cycle counts as live: a mutually recursive pair is not excused.
   */
  const compilerDead = (id: string): boolean => {
    const memo = deadMemo.get(id);
    if (memo !== undefined) return memo;
    deadMemo.set(id, false);
    const node = byId.get(id);
    const uses = node ? usesOf(node) : null;
    const dead = !!uses && uses.every(u => u.comment || (!!u.callerId && u.callerId !== id && compilerDead(u.callerId)));
    deadMemo.set(id, dead);
    return dead;
  };

  const realUses = (r: Row) => r.uses.filter(u => !u.comment);
  for (const r of rows) {
    // Only a used function can get a wrong answer: with `askableOnly`, the unused are not asked.
    if (opts.askableOnly && realUses(r).length === 0) continue;
    // Without `askableOnly` both claims are asked for every function, so a regression that confirms
    // a claim the graph should refute is seen too (round 3 review).
    if (!opts.askableOnly || deadIds.has(r.id)) r.dead = ((await handleVerifyClaim({ directory: root, kind: 'dead', subject: r.id })) as { verdict: string }).verdict;
    if (!opts.askableOnly || !hasCaller.has(r.id)) r.safe = ((await handleVerifyClaim({ directory: root, kind: 'safe-to-change', subject: r.id })) as { verdict: string }).verdict;
  }

  const used = rows.filter(r => realUses(r).length > 0);
  const unused = rows.filter(r => realUses(r).length === 0);
  // `dead` may be confirmed when every use sits in another function the compiler finds dead (a
  // dead chain); `safe-to-change` may not, since that caller still breaks.
  const wrongDead = (r: Row) => r.dead === 'confirmed' && realUses(r).some(u => !(u.callerId && u.callerId !== r.id && compilerDead(u.callerId)));
  const wrongSafe = (r: Row) => r.safe === 'confirmed' && realUses(r).length > 0;
  const wrong = used.filter(r => wrongDead(r) || wrongSafe(r));
  const confirmed = (r: Row) => r.dead === 'confirmed' || r.safe === 'confirmed';
  const confirmedUnused = (set: Row[]) => set.filter(confirmed).length;
  const unusedExported = unused.filter(r => r.exported);
  const unusedMethods = unused.filter(r => r.method);
  const cost = (set: Row[]) => (opts.askableOnly ? 'not measured' : `${confirmedUnused(set)} of ${set.length}`);
  return {
    root,
    ...(opts.askableOnly ? { askable: { total: askable.length, checked: rows.length, ...(opts.sample !== undefined ? { seed: opts.seed ?? 1 } : {}) } } : {}),
    functions: rows.length,
    notLocated,
    usedByCompiler: used.length,
    unusedByCompiler: unused.length,
    confirmedAlthoughUsed: wrong.map(r => ({ id: r.id, dead: r.dead, safe: r.safe, uses: realUses(r).slice(0, 3).map(u => u.at) })),
    confirmedDeadChains: used.filter(r => r.dead === 'confirmed' && !wrongDead(r)).length,
    ...(opts.askableOnly ? {} : { confirmedWithOnlyCommentLinks: rows.filter(r => confirmed(r) && r.uses.length > 0 && realUses(r).length === 0).map(r => r.id) }),
    unusedExportedConfirmed: cost(unusedExported),
    unusedMethodsConfirmed: cost(unusedMethods),
    unusedConfirmed: cost(unused),
    ...(opts.askableOnly ? {} : { unusedCounts: { confirmed: confirmedUnused(unused), total: unused.length } }),
    unusedNotConfirmed: opts.askableOnly ? [] : unused.filter(r => !confirmed(r)).map(r => ({ id: r.id, dead: r.dead, safe: r.safe })),
  };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const flag = (name: string): string | undefined => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
  const sample = flag('--sample');
  const valueArgs = new Set([sample, flag('--seed')]);
  const root = resolve(args.find(a => !a.startsWith('--') && !valueArgs.has(a)) ?? process.cwd());
  const report = await checkAbsenceVerdicts(root, {
    askableOnly: args.includes('--askable-only'),
    ...(sample !== undefined ? { sample: Number(sample), seed: Number(flag('--seed') ?? 1) } : {}),
  });
  const wrong = report.confirmedAlthoughUsed;
  if (args.includes('--json')) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`Functions and methods checked: ${report.functions} (${report.usedByCompiler} used, ${report.unusedByCompiler} unused, by the compiler)`);
    console.log(`Confirmed dead or safe to change although the compiler finds a use: ${wrong.length}`);
    for (const w of report.confirmedAlthoughUsed) console.log(`  ${w.id} (dead ${w.dead ?? '-'}, safe ${w.safe ?? '-'}): ${w.uses.join(', ')}`);
    console.log(`Confirmed dead, used only by other dead functions (a dead chain): ${report.confirmedDeadChains}`);
    console.log(`Confirmed, referenced only in comments: ${report.confirmedWithOnlyCommentLinks?.length ?? 'not measured'}`);
    console.log(`Unused exported functions still confirmed: ${report.unusedExportedConfirmed}`);
    console.log(`Unused methods still confirmed: ${report.unusedMethodsConfirmed}`);
    console.log(`All unused still confirmed: ${report.unusedConfirmed}`);
  }
  process.exitCode = wrong.length > 0 ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(err => { console.error(err instanceof Error ? err.message : err); process.exitCode = 2; });
}
