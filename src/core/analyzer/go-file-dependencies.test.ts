/**
 * Go imports in the file dependency graph, and the reason beside an empty list (issue #961).
 */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { buildDependencyGraph, type DependencyGraphResult } from './dependency-graph.js';
import { scanGoFile } from './go-source.js';
import type { ScoredFile } from '../../types/index.js';
import { McpWatcher } from '../services/mcp-watcher.js';
import { handleGetFileDependencies } from '../services/mcp-handlers/graph.js';
import { reconcileCompleteness } from '../services/mcp-handlers/confidence-boundary.js';

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

/** Write `files`, build the real graph over them, and persist it where the tool reads it. */
async function project(files: Record<string, string>): Promise<{ root: string; graph: DependencyGraphResult; edges: string[] }> {
  const root = await mkdtemp(join(tmpdir(), 'ol-go-deps-'));
  roots.push(root);
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
  const scored = Object.keys(files).filter(p => !p.endsWith('go.mod'))
    .map(path => ({ path, name: basename(path), absolutePath: join(root, path) }) as ScoredFile);
  const graph = await buildDependencyGraph(scored, { rootDir: root });
  await mkdir(join(root, '.openlore/analysis'), { recursive: true });
  await writeFile(join(root, '.openlore/analysis/dependency-graph.json'), JSON.stringify(graph));
  const rel = new Map(graph.nodes.map(n => [n.id, n.file.path]));
  const edges = graph.edges.map(e => `${rel.get(e.source)} -> ${rel.get(e.target)} [${e.importedNames.join(',')}]`).sort();
  return { root, graph, edges };
}

interface Answer {
  importsCount: number; importedByCount: number;
  imports: Array<{ filePath: string; importedNames: string[] }>;
  importedBy: Array<{ filePath: string; importedNames: string[] }>;
  declaredImports?: string[]; packageImportedBy?: string[]; importsNotAssessed?: string;
}
const ask = async (root: string, file: string): Promise<Answer> => await handleGetFileDependencies(root, file) as Answer;

const SHOP = {
  'go.mod': 'module example.com/acme/shop // the shop\n\ngo 1.22\n',
  'cmd/app/main.go': 'package main\n\nimport (\n\t"fmt"\n\n\t"example.com/acme/shop/internal/store"\n\tu "example.com/acme/shop/internal/util"\n)\n\nfunc main() {\n\ts := store.Open("x")\n\tfmt.Println(u.Slug(s.Name()))\n}\n',
  'internal/store/store.go': 'package store\n\ntype Store struct{ name string }\n\nfunc Open(name string) *Store { return &Store{name: name} }\n',
  'internal/store/methods.go': 'package store\n\nfunc (s *Store) Name() string { return s.name }\n',
  'internal/util/slug.go': 'package util\n\nimport "strings"\n\nfunc Slug(s string) string { return strings.ToLower(s) }\n',
};

describe('scanGoFile', () => {
  it('reads every import form, and none from a comment or a string', () => {
    const scan = scanGoFile('package a\nimport "one"\nimport x "two"; import . "three"\nimport (\n\t_ "four" // side effects\n\t"five"; y "six"\n\t/* "no" */ `seven`\n)\n// import "no"\nconst s = `\nimport "no"\n`\n');
    expect(scan.package).toBe('a');
    expect(scan.imports.map(i => [i.alias, i.source, i.line])).toEqual([
      [undefined, 'one', 2], ['x', 'two', 3], ['.', 'three', 3], ['_', 'four', 5],
      [undefined, 'five', 6], ['y', 'six', 6], [undefined, 'seven', 7],
    ]);
  });

  it('lists exported package-level names only: no method, member, local, or continued expression', () => {
    const scan = scanGoFile([
      'package a', 'type (', '\tOne struct {', '\t\tField int', '\t}', '\tTwo[T any] []T', ')',
      'const (', '\tA = iota', '\tB', '\tC, D = "x", "y"', '\tE = 1 +', '\t\tNotDeclared', ')',
      'var F, G = 1, 2', 'var h = func() { var Local int; _ = Local }',
      'func (o One) Method() {}', 'func Plain() { type Inner int }', 'func private() {}', 'type Alias = One',
    ].join('\n'));
    expect(scan.declares).toEqual(['One', 'Two', 'A', 'B', 'C', 'D', 'E', 'F', 'G', 'Plain', 'Alias']);
  });

  it('records the names selected from a qualifier, not from a field or through text', () => {
    const scan = scanGoFile('package a\nfunc f(o ...store.Option) { x.store.Field(); store.\n\tOpen(); store.hidden(); _ = "store.Text" /* store.Note */ }\n');
    expect([...scan.qualifiedUses.get('store')!]).toEqual(['Option', 'Open']);
  });

  it('stays linear on unterminated and repeated delimiters', () => {
    const started = Date.now();
    for (const unit of ['/*', '"\\"', '`', "'\\'", '(', '.\n', 'a.', 'import (']) scanGoFile(`package a\n${unit.repeat(100_000)}`);
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});

describe('Go imports in the dependency graph', () => {
  it('joins a file to the files that declare the names it uses, and answers both directions', async () => {
    const { root, edges } = await project(SHOP);
    expect(edges).toEqual([
      'cmd/app/main.go -> internal/store/store.go [Open]',
      'cmd/app/main.go -> internal/util/slug.go [Slug]',
    ]);
    const main = await ask(root, 'cmd/app/main.go');
    expect(main.importsCount).toBe(2);
    expect(main.importsNotAssessed).toBeUndefined();
    const store = await ask(root, 'internal/store/store.go');
    expect(store.importedBy).toEqual([{ filePath: 'cmd/app/main.go', importedNames: ['Open'], isTypeOnly: false }]);
  });

  it('resolves through the module path, never by a path suffix or a standard-library name', async () => {
    const { edges } = await project({
      'go.mod': 'module example.com/me/app\n',
      'pkg/store/store.go': 'package store\nfunc Open() {}\n',
      'json/json.go': 'package json\nfunc Marshal() {}\n',
      'main.go': 'package main\nimport (\n"encoding/json"\n"github.com/other/pkg/store"\n)\nfunc main() { json.Marshal(nil); store.Open() }\n',
    });
    expect(edges).toEqual([]);
  });

  it('resolves across nested modules, a major-version path, and a module path with no dot', async () => {
    const { edges, graph } = await project({
      'svc/go.mod': 'module svc/v2\n',
      'svc/root.go': 'package svc\nfunc Root() {}\n',
      'svc/use/use.go': 'package use\nimport "svc/v2"\nfunc f() { svc.Root() }\n',
      'tools/go.mod': 'module "example.com/tools"\n',
      'tools/gen.go': 'package main\nimport s "svc/v2"\nfunc main() { s.Root() }\n',
      'svc/inner/go.mod': 'module other.org/inner\n',
      'svc/inner/x.go': 'package inner\nfunc X() {}\n',
      // `svc/v2/inner` is not a package of `svc/v2`: the directory has its own go.mod.
      'svc/bad.go': 'package svc\nimport "svc/v2/inner"\nvar _ = inner.X\n',
    });
    expect(graph.goModules).toEqual([
      { path: 'svc/v2', dir: 'svc' }, { path: 'other.org/inner', dir: 'svc/inner' }, { path: 'example.com/tools', dir: 'tools' },
    ]);
    expect(edges).toEqual(['svc/use/use.go -> svc/root.go [Root]', 'tools/gen.go -> svc/root.go [Root]']);
  });

  it('binds no edge when two other modules declare the same path', async () => {
    const { root, edges } = await project({
      'a/go.mod': 'module example.com/lib\n', 'a/lib.go': 'package lib\nfunc F() {}\n',
      'b/go.mod': 'module example.com/lib\n', 'b/lib.go': 'package lib\nfunc F() {}\n',
      'c/go.mod': 'module example.com/app\n', 'c/main.go': 'package main\nimport "example.com/lib"\nfunc main() { lib.F() }\n',
    });
    expect(edges).toEqual([]);
    expect((await ask(root, 'c/main.go')).importsNotAssessed).toContain('example.com/lib');
  });

  it('handles build variants, blank and dot imports, a package name unlike its directory, and test files', async () => {
    const { edges } = await project({
      'go.mod': 'module m\n',
      'sys/open_linux.go': 'package sys\nfunc Open() {}\n',
      'sys/open_windows.go': 'package sys\nfunc Open() {}\n',
      'sys/gen.go': '//go:build ignore\n\npackage main\nfunc Open() {}\n',
      'sys/sys_test.go': 'package sys\nfunc Helper() {}\n',
      'sys/ext_test.go': 'package sys_test\nimport "m/sys"\nfunc f() { sys.Helper() }\n',
      'drv/a.go': 'package drv\nfunc init() {}\n',
      'go-yaml/y.go': 'package yaml\nfunc Load() {}\n',
      'dot/d.go': 'package dot\nfunc Dotted() {}\nfunc Unused() {}\n',
      'use/open.go': 'package use\nimport "m/sys"\nvar _ = sys.Open\n',
      'use/blank.go': 'package use\nimport _ "m/drv"\n',
      'use/named.go': 'package use\nimport "m/go-yaml"\nvar _ = yaml.Load\n',
      'use/dot.go': 'package use\nimport . "m/dot"\nvar _ = Dotted\n',
      'use/helper.go': 'package use\nimport "m/sys"\nvar _ = sys.Helper\n',
    });
    expect(edges).toEqual([
      'sys/ext_test.go -> sys/sys_test.go [Helper]',
      'use/blank.go -> drv/a.go []',
      'use/dot.go -> dot/d.go [Dotted]',
      'use/named.go -> go-yaml/y.go [Load]',
      'use/open.go -> sys/open_linux.go [Open]',
      'use/open.go -> sys/open_windows.go [Open]',
    ]);
  });
});

describe('get_file_dependencies: an empty list says why', () => {
  it('a Go file that imports only packages lists them, and the answer stays complete', async () => {
    const { root } = await project(SHOP);
    const slug = await ask(root, 'internal/util/slug.go');
    expect(slug).toMatchObject({ importsCount: 0, declaredImports: ['strings'] });
    expect(slug.importsNotAssessed).toBeUndefined();
    // A file with no import has neither field.
    expect(await ask(root, 'internal/store/store.go')).not.toHaveProperty('declaredImports');
  });

  it('a Go file that declares only methods names the files that import its package', async () => {
    const { root } = await project(SHOP);
    expect(await ask(root, 'internal/store/methods.go')).toMatchObject({ importedByCount: 0, packageImportedBy: ['cmd/app/main.go'] });
  });

  it('an import of this repository that reaches no indexed file is a disclosed gap', async () => {
    const { root } = await project({ 'go.mod': 'module m\n', 'a/a.go': 'package a\nimport "m/generated"\nvar _ = generated.X\n' });
    const a = await ask(root, 'a/a.go');
    expect(a.importsNotAssessed).toContain('m/generated');
    const swept = reconcileCompleteness({ ...a, confidenceBoundary: { complete: true } }) as { confidenceBoundary: { complete: boolean } };
    expect(swept.confidenceBoundary.complete).toBe(false);
  });

  it('a Go file under no go.mod, and an index that predates Go imports, say so', async () => {
    const { root, graph } = await project({ 'a/a.go': 'package a\nimport "m/b"\nvar _ = b.X\n' });
    expect((await ask(root, 'a/a.go')).importsNotAssessed).toContain('No go.mod');
    const old = { ...graph, goModules: undefined, nodes: graph.nodes.map(n => ({ ...n, go: undefined })) };
    await writeFile(join(root, '.openlore/analysis/dependency-graph.json'), JSON.stringify({ ...old, aged: true }));
    expect((await ask(root, 'a/a.go')).importsNotAssessed).toContain('--reanalyze');
  });

  it('a language whose imports are not read says so, and a language that is read does not', async () => {
    const { root } = await project({
      'a.rs': 'use crate::b;\n', 'a.cs': 'using B;\n',
      'a.ts': "import x from 'react';\n", 'b.ts': 'export const y = 1;\n', 'c.ts': "import './gone';\n",
    });
    expect((await ask(root, 'a.rs')).importsNotAssessed).toContain('Rust');
    expect((await ask(root, 'a.cs')).importsNotAssessed).toContain('C#');
    expect(await ask(root, 'a.ts')).toMatchObject({ importsCount: 0, declaredImports: ['react'] });
    expect((await ask(root, 'a.ts')).importsNotAssessed).toBeUndefined();
    expect(Object.keys(await ask(root, 'b.ts'))).toEqual(['filePath', 'direction', 'importsCount', 'importedByCount', 'imports', 'importedBy']);
    expect((await ask(root, 'c.ts')).importsNotAssessed).toContain('./gone');
  });
});

describe('Go imports in watch mode', () => {
  it('an edit and a new file change the edges without a new analysis', async () => {
    const { root } = await project(SHOP);
    const watcher = new McpWatcher({ rootPath: root, outputPath: join(root, '.openlore/analysis') });
    const update = (watcher as unknown as { updateDependencyGraph(f: Array<{ rel: string; content: string }>): Promise<unknown> });
    const write = async (rel: string, content: string): Promise<void> => {
      await mkdir(dirname(join(root, rel)), { recursive: true });
      await writeFile(join(root, rel), content);
      await update.updateDependencyGraph([{ rel, content }]);
    };
    await write('internal/store/reset.go', 'package store\nfunc Reset() {}\n');
    await write('cmd/app/main.go', 'package main\nimport "example.com/acme/shop/internal/store"\nfunc main() { store.Reset() }\n');
    const main = await ask(root, 'cmd/app/main.go');
    expect(main.imports.map(i => [i.filePath, i.importedNames])).toEqual([['internal/store/reset.go', ['Reset']]]);
    const raw = JSON.parse(await readFile(join(root, '.openlore/analysis/dependency-graph.json'), 'utf-8')) as DependencyGraphResult;
    expect(raw.goModules).toEqual([{ path: 'example.com/acme/shop', dir: '' }]);
  });
});
