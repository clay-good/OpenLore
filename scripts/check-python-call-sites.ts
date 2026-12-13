/**
 * check-python-call-sites.ts — does the call graph record the Python call sites that Python's own
 * `ast` module finds, and does `verify_claim` ever confirm "dead" or "safe to change" for a Python
 * function `ast` finds used? (change: gate-releases-on-agent-outcomes, task 1.4)
 *
 * `ast` is the independent source. Its truth is conservative: a call by name to a module-level
 * function defined in the same file or imported from a file of the repository (`from m import f`,
 * `from m import f as g`), and `m.f()` after `from pkg import m` or `import pkg.m as m`. A name the
 * file rebinds anywhere (a parameter, an assignment) is left out. Any other load of such a name
 * (passed as a callback, put in a table) is a use, not a call.
 *   recall    = ast call sites the graph records / ast call sites
 *   precision = graph call sites into the same functions that ast confirms / those graph call sites
 * Precision is a lower bound: `ast` resolves no method or dynamic call.
 *
 * Run on an analyzed repository (`openlore analyze` first):
 *   npx tsx scripts/check-python-call-sites.ts [repoDir] [--json]
 *
 * Exits 1 when a used function is confirmed dead or safe to change.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { handleVerifyClaim } from '../src/core/services/mcp-handlers/claim-verification.js';
import { readCachedContext } from '../src/core/services/mcp-handlers/utils.js';
import { deadCodeIds } from '../src/core/services/mcp-handlers/reachability.js';
import { isTestFile } from '../src/core/analyzer/test-file.js';
import { configureLogger } from '../src/utils/logger.js';
import type { FunctionNode, SerializedCallGraph } from '../src/core/analyzer/call-graph-types.js';

/** Reads the files named on stdin (one per line, relative to the cwd); prints the truth as JSON. */
const AST_TRUTH = String.raw`
import ast, json, sys

files = [f for f in sys.stdin.read().split('\n') if f]
modules = {}
for f in files:
    parts = f[:-3].split('/')
    if parts[0] == 'src':
        parts = parts[1:]
    if parts and parts[-1] == '__init__':
        parts = parts[:-1]
    modules['.'.join(parts)] = f

trees = {}
for f in files:
    try:
        trees[f] = ast.parse(open(f, encoding='utf-8').read(), filename=f)
    except Exception:
        pass

defs = {}
for f, tree in trees.items():
    for node in tree.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            defs[(f, node.name)] = [node.lineno, node.end_lineno]

def package_of(f):
    parts = f[:-3].split('/')
    if parts[0] == 'src':
        parts = parts[1:]
    return parts[:-1]

def absolute(f, level, module):
    base = package_of(f)
    if level:
        base = base[:len(base) - (level - 1)] if level > 1 else base
    else:
        base = []
    return [p for p in base + (module.split('.') if module else []) if p]

uses = {}
for f, tree in trees.items():
    funcs = {}
    mods = {}
    for node in tree.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            funcs[node.name] = (f, node.name)
    for node in ast.walk(tree):
        if isinstance(node, ast.ImportFrom):
            base = absolute(f, node.level, node.module)
            for alias in node.names:
                bound = alias.asname or alias.name
                target = modules.get('.'.join(base))
                if target and (target, alias.name) in defs:
                    funcs[bound] = (target, alias.name)
                sub = modules.get('.'.join(base + [alias.name]))
                if sub:
                    mods[bound] = sub
        elif isinstance(node, ast.Import):
            for alias in node.names:
                if alias.asname and alias.name in modules:
                    mods[alias.asname] = modules[alias.name]
    rebound = {a.arg for a in ast.walk(tree) if isinstance(a, ast.arg)}
    rebound |= {n.id for n in ast.walk(tree) if isinstance(n, ast.Name) and isinstance(n.ctx, (ast.Store, ast.Del))}
    def add(target, node, call, scope):
        uses.setdefault(target, []).append({'file': f, 'line': node.lineno, 'call': call, 'scope': scope})
    def visit(node, scope):
        for child in ast.iter_child_nodes(node):
            inner = scope
            if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef)):
                inner = child.name if scope is None else scope + '.' + child.name
            elif isinstance(child, ast.ClassDef):
                inner = child.name if scope is None else scope + '.' + child.name
            is_callee = isinstance(node, ast.Call) and child is node.func
            if isinstance(child, ast.Name) and isinstance(child.ctx, ast.Load) and child.id in funcs and child.id not in rebound:
                add(funcs[child.id], child, is_callee, scope)
            elif isinstance(child, ast.Attribute) and isinstance(child.value, ast.Name) and child.value.id in mods \
                    and child.value.id not in rebound and (mods[child.value.id], child.attr) in defs:
                add((mods[child.value.id], child.attr), child, is_callee, scope)
            visit(child, inner)
    visit(tree, None)

print(json.dumps([
    {'file': k[0], 'name': k[1], 'line': v[0], 'endLine': v[1], 'uses': uses.get(k, [])}
    for k, v in sorted(defs.items())
]))
`;

interface AstUse { file: string; line: number; call: boolean; scope: string | null }
interface AstDef { file: string; name: string; line: number; endLine: number; uses: AstUse[] }

export interface PythonReport {
  root: string;
  functions: number;
  astCallSites: number;
  graphCallSites: number;
  found: number;
  confirmed: number;
  recall: number;
  precision: number;
  misses: string[];
  unconfirmed: string[];
  /** A used function `verify_claim` confirms dead or safe to change: a false absence answer. */
  confirmedAlthoughUsed: Array<{ id: string; dead?: string; safe?: string; uses: string[] }>;
}

/** The line of each character offset of `text`, from 1. */
function lineAt(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}

export async function checkPythonCallSites(root: string): Promise<PythonReport> {
  configureLogger({ quiet: true });
  const ctx = await readCachedContext(root);
  const cg = ctx?.callGraph as SerializedCallGraph | undefined;
  if (!cg) throw new Error(`No index at ${root}. Run \`openlore analyze\` first.`);

  const files = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', '*.py'], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 28 })
    .split('\0').filter(Boolean);
  // -I: isolated mode, so nothing in the scanned directory is imported.
  const defs = JSON.parse(execFileSync('python3', ['-I', '-c', AST_TRUTH], { cwd: root, input: files.join('\n'), encoding: 'utf8', maxBuffer: 1 << 28 })) as AstDef[];

  const byId = new Map(cg.nodes.map(n => [n.id, n]));
  /** Each indexed Python node's line span. */
  const spans = new Map<string, Array<{ n: FunctionNode; from: number; to: number }>>();
  const texts = new Map<string, string>();
  for (const n of cg.nodes) {
    if (n.isExternal || !n.filePath.endsWith('.py') || n.isModule || n.name === '<module>') continue;
    let text = texts.get(n.filePath);
    if (text === undefined) { try { text = readFileSync(join(root, n.filePath), 'utf8'); } catch { continue; } texts.set(n.filePath, text); }
    spans.set(n.filePath, [...(spans.get(n.filePath) ?? []), { n, from: lineAt(text, n.startIndex), to: lineAt(text, Math.max(n.startIndex, n.endIndex - 1)) }]);
  }
  /** The innermost indexed function around a line, if any. */
  const enclosing = (file: string, line: number): FunctionNode | undefined => (spans.get(file) ?? [])
    .filter(s => line >= s.from && line <= s.to)
    .sort((a, b) => (a.to - a.from) - (b.to - b.from))[0]?.n;

  const deadIds = await deadCodeIds(root, cg);
  const hasCaller = new Set(cg.edges.filter(e => e.calleeId && e.callerId !== e.calleeId
    && (!e.kind || e.kind === 'calls' || e.kind === 'overrides')).map(e => e.calleeId!));

  let astTotal = 0, found = 0, graphTotal = 0, confirmed = 0;
  const misses: string[] = [];
  const unconfirmed: string[] = [];
  const wrong: PythonReport['confirmedAlthoughUsed'] = [];
  let functions = 0;
  for (const d of defs) {
    if (isTestFile(d.file)) continue;
    const id = `${d.file}::${d.name}`;
    if (!byId.has(id)) { for (const u of d.uses.filter(x => x.call && !isTestFile(x.file))) { astTotal++; misses.push(`${id} ← ${u.file}:${u.line} (function not in the index)`); } continue; }
    functions++;
    const truth = new Set(d.uses.filter(u => u.call && !isTestFile(u.file)).map(u => `${u.file}:${u.line}`));
    const graph = new Set<string>();
    for (const e of cg.edges) {
      if (e.calleeId !== id || (e.kind && e.kind !== 'calls') || e.line === undefined) continue;
      const caller = byId.get(e.callerId);
      if (!caller || caller.isTest || isTestFile(caller.filePath)) continue;
      graph.add(`${caller.filePath}:${e.line}`);
    }
    astTotal += truth.size;
    graphTotal += graph.size;
    for (const t of truth) { if (graph.has(t)) found++; else misses.push(`${id} ← ${t}`); }
    for (const g of graph) { if (truth.has(g)) confirmed++; else unconfirmed.push(`${id} ← ${g}`); }

    // Uses outside the function's own body; test files count, as they do for the compiler check.
    const uses = d.uses.filter(u => !(u.file === d.file && u.line >= d.line && u.line <= d.endLine));
    if (!uses.length) continue;
    const ask = async (kind: 'dead' | 'safe-to-change') => ((await handleVerifyClaim({ directory: root, kind, subject: id })) as { verdict?: string }).verdict;
    const dead = deadIds.has(id) ? await ask('dead') : undefined;
    const safe = !hasCaller.has(id) ? await ask('safe-to-change') : undefined;
    // `dead` may stand when every use sits in another dead function (a dead chain); a use at
    // module level, or in a live function, makes it wrong. `safe-to-change` is wrong with any use.
    const wrongDead = dead === 'confirmed' && uses.some(u => { const c = enclosing(u.file, u.line); return !c || (c.id !== id && !deadIds.has(c.id)); });
    if (wrongDead || safe === 'confirmed') wrong.push({ id, ...(dead ? { dead } : {}), ...(safe ? { safe } : {}), uses: uses.slice(0, 3).map(u => `${u.file}:${u.line}`) });
  }
  const pct = (a: number, b: number) => (b === 0 ? 100 : Math.round((a / b) * 1000) / 10);
  return {
    root, functions, astCallSites: astTotal, graphCallSites: graphTotal, found, confirmed,
    recall: pct(found, astTotal), precision: pct(confirmed, graphTotal), misses, unconfirmed, confirmedAlthoughUsed: wrong,
  };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const root = resolve(args.find(a => !a.startsWith('--')) ?? process.cwd());
  const report = await checkPythonCallSites(root);
  if (args.includes('--json')) console.log(JSON.stringify(report, null, 2));
  else {
    console.log(`${report.functions} Python functions in ${root}`);
    console.log(`Recall: ${report.recall}% (${report.found} of ${report.astCallSites} ast call sites recorded)`);
    console.log(`Precision: ${report.precision}% (${report.confirmed} of ${report.graphCallSites} graph call sites confirmed by ast)`);
    console.log(`Confirmed dead or safe to change although ast finds a use: ${report.confirmedAlthoughUsed.length}`);
    for (const w of report.confirmedAlthoughUsed) console.log(`  ${w.id} (dead ${w.dead ?? '-'}, safe ${w.safe ?? '-'}): ${w.uses.join(', ')}`);
    for (const m of report.misses) console.log(`  miss ${m}`);
  }
  process.exitCode = report.confirmedAlthoughUsed.length > 0 ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(err => { console.error(err instanceof Error ? err.message : err); process.exitCode = 2; });
}
