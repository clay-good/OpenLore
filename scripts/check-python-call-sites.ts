/**
 * check-python-call-sites.ts — does the call graph record the Python call sites that Python's own
 * `ast` module finds, and does `verify_claim` ever confirm "dead" or "safe to change" for a Python
 * function `ast` finds used? (change: gate-releases-on-agent-outcomes, task 1.4)
 *
 * `ast` is the independent source. It resolves a name to a module-level function by Python's scope
 * rules: a def in the same module, `from m import f [as g]` (following re-exports), and
 * `m.f()` / `a.b.f()` after `import m`, `import a.b`, `import m as x` or `from pkg import m`. Any
 * other load of such a name (a callback, a table value) is a use, not a call. A function whose name
 * is written on a line where no use resolves is unknown, and its absence answers are not judged.
 *   recall    = ast call sites the graph records / ast call sites
 *   precision = graph call sites into the same functions that ast confirms / those graph call sites
 * Precision is a lower bound: `ast` resolves no method or dynamic call.
 *
 * Run on an analyzed repository (`openlore analyze` first):
 *   npx tsx scripts/check-python-call-sites.ts [repoDir] [--json]
 *
 * Exits 1 when a used function is confirmed dead or safe to change.
 */
import { ISOLATED_GIT_ENV } from '../src/bench/accuracy/edit-replay.js';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { handleVerifyClaim } from '../src/core/services/mcp-handlers/claim-verification.js';
import { readCachedContext } from '../src/core/services/mcp-handlers/utils.js';
import { isTestFile } from '../src/core/analyzer/test-file.js';
import { configureLogger } from '../src/utils/logger.js';
import type { FunctionNode, SerializedCallGraph } from '../src/core/analyzer/call-graph-types.js';

/**
 * Reads the files named on stdin (one per line, relative to the cwd); prints the truth as JSON.
 * Names resolve by Python's own scope rules: a function, class or lambda scope shadows a module
 * binding with its parameters, assignments, nested definitions and imports; a class body's names
 * are not visible inside its methods; `global` reaches the module. A name the module itself assigns
 * as well as defines or imports is unknown, not a use (round 1 review).
 */
const AST_TRUTH = String.raw`
import ast, json, re, sys

# Match statements (3.10) are part of the scope rules, and an older parser would also drop files.
if sys.version_info < (3, 10):
    sys.exit('check-python-call-sites needs Python 3.10 or later (found %d.%d)' % sys.version_info[:2])

files = [f for f in sys.stdin.read().split('\n') if f]
modules = {}
for f in files:
    parts = f[:-3].split('/')
    if parts[0] == 'src':
        parts = parts[1:]
    if parts and parts[-1] == '__init__':
        parts = parts[:-1]
    modules['.'.join(parts)] = f

texts = {}
trees = {}
for f in files:
    try:
        texts[f] = open(f, encoding='utf-8').read()
        trees[f] = ast.parse(texts[f], filename=f)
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
        # A level above the top package resolves to nothing, not to a slice from the end.
        base = base[:max(0, len(base) - (level - 1))] if level > 1 else base
    else:
        base = []
    return [p for p in base + (module.split('.') if module else []) if p]

SCOPES = (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda, ast.ClassDef)

def import_bindings(f, node):
    """(bound name, binding) for one import: ('func', def key), ('mod', dotted module) or ('local', None)."""
    out = []
    if isinstance(node, ast.ImportFrom):
        base = absolute(f, node.level, node.module)
        for alias in node.names:
            if alias.name == '*':
                continue
            bound = alias.asname or alias.name
            target = modules.get('.'.join(base))
            key = resolve_def(target, alias.name, 1) if target else None
            sub = '.'.join(base + [alias.name])
            out.append((bound, ('func', key) if key else ('mod', sub) if sub in modules else ('local', None)))
    elif isinstance(node, ast.Import):
        for alias in node.names:
            if alias.asname:
                out.append((alias.asname, ('mod', alias.name) if alias.name in modules else ('local', None)))
            else:
                top = alias.name.split('.')[0]
                out.append((top, ('mod', top)))
    return out

def own_nodes(scope):
    """Nodes evaluated in this scope: not inside a nested scope's body or parameters."""
    body = scope.body if not isinstance(scope, ast.Lambda) else [scope.body]
    if isinstance(scope, ast.Module):
        body = scope.body
    stack = list(body)
    while stack:
        n = stack.pop()
        yield n
        if isinstance(n, SCOPES):
            outer = list(getattr(n, 'decorator_list', []))
            if not isinstance(n, ast.ClassDef):
                outer += [d for d in n.args.defaults + n.args.kw_defaults if d is not None]
            else:
                outer += list(n.bases) + [k.value for k in n.keywords]
            stack.extend(outer)
        else:
            stack.extend(ast.iter_child_nodes(n))

def scope_bindings(f, scope):
    b = {}
    stored = set()
    globals_ = set()
    if not isinstance(scope, (ast.Module, ast.ClassDef)):
        a = scope.args
        for arg in a.posonlyargs + a.args + a.kwonlyargs + [x for x in (a.vararg, a.kwarg) if x]:
            b[arg.arg] = ('local', None)
    for n in own_nodes(scope):
        if isinstance(n, ast.Global):
            globals_ |= set(n.names)
        elif isinstance(n, (ast.Import, ast.ImportFrom)):
            for name, v in import_bindings(f, n):
                if name in b and b[name] != v:
                    stored.add(name)
                b[name] = v
        elif isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)):
            v = ('func', (f, n.name)) if isinstance(scope, ast.Module) else ('local', None)
            if n.name in b and b[n.name] != v:
                stored.add(n.name)
            b[n.name] = v
        elif isinstance(n, ast.ClassDef):
            stored.add(n.name)
        elif isinstance(n, ast.Name) and isinstance(n.ctx, (ast.Store, ast.Del)):
            stored.add(n.id)
        elif isinstance(n, ast.ExceptHandler) and n.name:
            stored.add(n.name)
        elif isinstance(n, (ast.MatchAs, ast.MatchStar)) and n.name:
            stored.add(n.name)
        elif isinstance(n, ast.arg):
            stored.add(n.arg)
    for name in stored:
        b[name] = ('local', None)
    for name in globals_:
        b.pop(name, None)
    return b

module_bindings = {}

def resolve_def(file, name, depth):
    """The def a module's name stands for, following re-exports (from .x import f) at most 3 deep."""
    if (file, name) in defs:
        return (file, name)
    if depth > 3 or file not in trees:
        return None
    for node in trees[file].body:
        if isinstance(node, ast.ImportFrom):
            base = absolute(file, node.level, node.module)
            target = modules.get('.'.join(base))
            for alias in node.names:
                if (alias.asname or alias.name) == name and target:
                    return resolve_def(target, alias.name, depth + 1)
    return None

def lookup(stack, name):
    for i in range(len(stack) - 1, -1, -1):
        kind, b = stack[i]
        # A class body's names are not visible inside its methods.
        if kind == 'class' and i != len(stack) - 1:
            continue
        if name in b:
            return b[name]
    return None

def chain_of(node):
    attrs = []
    while isinstance(node, ast.Attribute):
        attrs.insert(0, node.attr)
        node = node.value
    return (node.id, attrs) if isinstance(node, ast.Name) else (None, attrs)

uses = {}
for f, tree in trees.items():
    def add(key, node, call, scope):
        uses.setdefault(key, []).append({'file': f, 'line': node.lineno, 'call': call, 'scope': scope})
    def visit(node, parent, stack, scope):
        for child in ast.iter_child_nodes(node):
            if isinstance(child, SCOPES) and child is not node:
                # Decorators, defaults and bases are evaluated in this scope; the body in its own.
                outer = list(getattr(child, 'decorator_list', []))
                if isinstance(child, ast.ClassDef):
                    outer += list(child.bases) + [k.value for k in child.keywords]
                else:
                    outer += [d for d in child.args.defaults + child.args.kw_defaults if d is not None]
                for o in outer:
                    visit_one(o, child, stack, scope)
                kind = 'class' if isinstance(child, ast.ClassDef) else 'function'
                name = getattr(child, 'name', '<lambda>')
                inner = name if scope is None else scope + '.' + name
                body = [child.body] if isinstance(child, ast.Lambda) else child.body
                frame = stack + [(kind, scope_bindings(f, child))]
                for b in body:
                    visit_one(b, child, frame, inner)
            else:
                visit_one(child, node, stack, scope)
    def visit_one(child, parent, stack, scope):
        is_callee = isinstance(parent, ast.Call) and child is parent.func
        if isinstance(child, ast.Name) and isinstance(child.ctx, ast.Load):
            v = lookup(stack, child.id)
            if v and v[0] == 'func' and v[1]:
                add(v[1], child, is_callee, scope)
        elif isinstance(child, ast.Attribute) and not (isinstance(parent, ast.Attribute) and parent.value is child):
            root, attrs = chain_of(child)
            v = lookup(stack, root) if root else None
            if v and v[0] == 'mod' and attrs:
                module = '.'.join([v[1]] + attrs[:-1])
                key = resolve_def(modules[module], attrs[-1], 0) if module in modules else None
                if key:
                    add(key, child, is_callee, scope)
                    return
        if isinstance(child, SCOPES):
            visit(ast.Module(body=[child], type_ignores=[]), None, stack, scope)
        else:
            visit(child, parent, stack, scope)
    visit(tree, None, [('module', scope_bindings(f, tree))], None)

# The lines of each import that binds a def: they name it, but are not a missed use.
import_lines = {}
for f, tree in trees.items():
    for node in ast.walk(tree):
        if isinstance(node, ast.ImportFrom):
            target = modules.get('.'.join(absolute(f, node.level, node.module)))
            for alias in node.names:
                key = resolve_def(target, alias.name, 1) if target and alias.name != '*' else None
                if key:
                    import_lines.setdefault(key, set()).update((f, i) for i in range(node.lineno, node.end_lineno + 1))

def mentioned_elsewhere(key, span):
    """The name appears as a word outside its own definition, on a line with no resolved use: a use
    the rules above may miss (a star import, getattr, a string)."""
    word = re.compile(r'(?<![A-Za-z0-9_])' + re.escape(key[1]) + r'(?![A-Za-z0-9_])')
    resolved = {(u['file'], u['line']) for u in uses.get(key, [])} | import_lines.get(key, set())
    for f, text in texts.items():
        for i, line in enumerate(text.split('\n'), 1):
            if f == key[0] and span[0] <= i <= span[1]:
                continue
            if (f, i) not in resolved and word.search(line):
                return True
    return False

print(json.dumps([
    {'file': k[0], 'name': k[1], 'line': v[0], 'endLine': v[1], 'uses': uses.get(k, []),
     'mentionedElsewhere': mentioned_elsewhere(k, v)}
    for k, v in sorted(defs.items())
]))
`;

interface AstUse { file: string; line: number; call: boolean; scope: string | null }
interface AstDef {
  file: string; name: string; line: number; endLine: number; uses: AstUse[];
  /** The name is written outside the def on a line with no resolved use. */
  mentionedElsewhere: boolean;
}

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
  /** Functions `ast` finds unused, and how many of them `verify_claim` confirms dead or safe to change. */
  unusedCounts: { confirmed: number; total: number };
  /** Functions whose name is written where no use resolves: their absence answers are not judged. */
  unknown: number;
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

  const files = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', '*.py'], { cwd: root, encoding: 'utf8', env: ISOLATED_GIT_ENV, maxBuffer: 1 << 28 })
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


  /** Uses outside a def's own body; test files count, as they do for the compiler check. */
  const usesOutside = (d: AstDef) => d.uses.filter(u => !(u.file === d.file && u.line >= d.line && u.line <= d.endLine));
  const defById = new Map(defs.map(d => [`${d.file}::${d.name}`, d]));
  const astDeadMemo = new Map<string, boolean>();
  /**
   * `ast` finds no live use of `id`: every use sits in a def that is itself dead by this rule. The
   * graph's own dead set is not trusted for the caller (round 2 review). A cycle, a use at module
   * level, a caller `ast` does not list, and an unknown caller all count as live.
   */
  const astDead = (id: string): boolean => {
    const memo = astDeadMemo.get(id);
    if (memo !== undefined) return memo;
    astDeadMemo.set(id, false);
    const d = defById.get(id);
    const uses = d ? usesOutside(d) : [];
    const dead = !!d && !d.mentionedElsewhere
      && uses.every(u => { const c = enclosing(u.file, u.line); return !!c && c.id !== id && astDead(c.id); });
    astDeadMemo.set(id, dead);
    return dead;
  };

  let astTotal = 0, found = 0, graphTotal = 0, confirmed = 0;
  const misses: string[] = [];
  const unconfirmed: string[] = [];
  const wrong: PythonReport['confirmedAlthoughUsed'] = [];
  let functions = 0;
  let unusedTotal = 0, unusedConfirmed = 0, unknown = 0;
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

    const uses = usesOutside(d);
    const ask = async (kind: 'dead' | 'safe-to-change') => ((await handleVerifyClaim({ directory: root, kind, subject: id })) as { verdict?: string }).verdict;
    // Both claims for every function, so a regression that confirms a claim the graph should
    // refute is seen too (round 3 review).
    const dead = await ask('dead');
    const safe = await ask('safe-to-change');
    // A name written on a line where the rules resolve no use (a star import, getattr, a string)
    // makes the def unknown: its absence answers are neither judged nor counted, so an oracle gap
    // can never pass as a right answer (round 2 review). The count is pinned in the baseline.
    if (d.mentionedElsewhere) { unknown++; continue; }
    if (!uses.length) {
      unusedTotal++;
      if (dead === 'confirmed' || safe === 'confirmed') unusedConfirmed++;
      continue;
    }
    // `dead` may stand when every use sits in another function `ast` finds dead (a dead chain); a
    // use at module level, or in a live function, makes it wrong. `safe-to-change` is wrong with any use.
    const wrongDead = dead === 'confirmed' && !astDead(id);
    if (wrongDead || safe === 'confirmed') wrong.push({ id, ...(dead ? { dead } : {}), ...(safe ? { safe } : {}), uses: uses.slice(0, 3).map(u => `${u.file}:${u.line}`) });
  }
  const pct = (a: number, b: number) => (b === 0 ? 100 : Math.round((a / b) * 1000) / 10);
  return {
    root, functions, astCallSites: astTotal, graphCallSites: graphTotal, found, confirmed,
    recall: pct(found, astTotal), precision: pct(confirmed, graphTotal), misses, unconfirmed,
    unusedCounts: { confirmed: unusedConfirmed, total: unusedTotal }, unknown, confirmedAlthoughUsed: wrong,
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
