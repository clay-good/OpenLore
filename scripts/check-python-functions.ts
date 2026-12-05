/**
 * check-python-functions.ts — does the call graph hold every Python function that Python's own `ast`
 * module finds? (change: record-every-call-site, task 4.2)
 *
 * Python's `ast` is the independent source: it lists every `def` and `async def` at module level and
 * directly in a class body. The call graph is built from the same files. The report gives recall
 * for public, private (`_name`) and dunder (`__name__`) functions apart, so a gap caused by a name
 * shows as a lower rate for one group.
 *
 *   npx tsx scripts/check-python-functions.ts <dir> [--json]
 *
 * Exits 1 when a private or dunder function is absent while every public one of its file is present.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { CallGraphBuilder } from '../src/core/analyzer/call-graph.js';
import { configureLogger } from '../src/utils/logger.js';

const args = process.argv.slice(2);
const asJson = args.includes('--json');
const dir = resolve(args.find(a => !a.startsWith('--')) ?? process.cwd());

const AST_DUMP = `
import ast, json, sys
out = []
for path in sys.argv[1:]:
    try:
        tree = ast.parse(open(path, encoding='utf-8').read(), filename=path)
    except Exception:
        continue
    def defs(body, cls):
        for node in body:
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                out.append([path, (cls + '.' if cls else '') + node.name, node.name])
            elif isinstance(node, ast.ClassDef) and not cls:
                defs(node.body, node.name)
    defs(tree.body, None)
print(json.dumps(out))
`;

function pyFiles(d: string, out: string[] = []): string[] {
  for (const name of readdirSync(d).sort()) {
    const p = join(d, name);
    if (name.startsWith('.') || name === 'node_modules' || name === '__pycache__') continue;
    const st = statSync(p);
    if (st.isDirectory()) pyFiles(p, out);
    else if (name.endsWith('.py') && st.size < 1_000_000) out.push(p);
  }
  return out;
}

type Kind = 'public' | 'private' | 'dunder';
const kindOf = (name: string): Kind => (/^__\w+__$/.test(name) ? 'dunder' : name.startsWith('_') ? 'private' : 'public');

async function main(): Promise<void> {
  configureLogger({ quiet: true });
  const files = pyFiles(dir);
  // -I: isolated mode, so nothing in the scanned directory is imported.
  const defs = JSON.parse(execFileSync('python3', ['-I', '-c', AST_DUMP, ...files], { encoding: 'utf8', maxBuffer: 1 << 28 })) as Array<[string, string, string]>;
  const input = files.map(f => ({ path: relative(dir, f), content: readFileSync(f, 'utf8'), language: 'Python' }));
  const graph = await new CallGraphBuilder().build(input);
  const ids = new Set([...graph.nodes.keys()]);

  const tally: Record<Kind, { total: number; found: number; absent: string[] }> = {
    public: { total: 0, found: 0, absent: [] }, private: { total: 0, found: 0, absent: [] }, dunder: { total: 0, found: 0, absent: [] },
  };
  for (const [path, qualified, name] of defs) {
    const id = `${relative(dir, path)}::${qualified}`;
    const t = tally[kindOf(name)];
    t.total++;
    // A name defined twice in one scope gets a suffixed id; the first keeps the plain one.
    if (ids.has(id)) t.found++; else t.absent.push(id);
  }
  const pct = (t: { total: number; found: number }) => (t.total === 0 ? 100 : Math.round((t.found / t.total) * 1000) / 10);
  const report = {
    dir, files: files.length,
    recall: Object.fromEntries(Object.entries(tally).map(([k, t]) => [k, { found: t.found, total: t.total, percent: pct(t) }])),
    absent: Object.fromEntries(Object.entries(tally).map(([k, t]) => [k, t.absent.slice(0, 20)])),
  };
  if (asJson) console.log(JSON.stringify(report, null, 2));
  else {
    console.log(`${files.length} Python files in ${dir}`);
    for (const [k, t] of Object.entries(tally)) console.log(`${k}: ${t.found} of ${t.total} (${pct(t)}%)`);
    for (const [k, t] of Object.entries(tally)) for (const a of t.absent.slice(0, 10)) console.log(`  absent ${k} ${a}`);
  }
  // Absent because of its name: a private or dunder function missing where public ones are all found.
  const byName = (kind: Kind) => tally[kind].absent.filter(id => !tally.public.absent.some(p => p.split('::')[0] === id.split('::')[0]));
  process.exitCode = byName('private').length + byName('dunder').length > 0 ? 1 : 0;
}

main().catch(err => { console.error(err instanceof Error ? err.message : err); process.exitCode = 2; });
