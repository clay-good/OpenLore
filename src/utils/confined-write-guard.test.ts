/**
 * Every filesystem write goes through `utils/path-confinement.ts` (mcp-security:
 * EveryFilesystemWriteUsesTheConfinedModule).
 *
 * OpenLore writes inside repositories it does not trust, and a repository can commit a symbolic
 * link at any path. While confinement was a helper that each writer had to remember, each writer
 * that forgot became an advisory. This guard removes the choice: outside that module a source file
 * may import only the read-only part of `node:fs`, and the two database engines that write by
 * themselves open in pinned places only.
 *
 * The rule is an ALLOWLIST of read functions, so a new or unknown `node:fs` function fails closed.
 *
 * Failing here? Import the confined primitive (`confinedWriteFile`, `confinedMkdir`, …) and pass the
 * repository root. If no repository can control the path, pass `new UnconfinedWrite('<why>')` and
 * pin it below.
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, posix, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const SRC = dirname(dirname(fileURLToPath(import.meta.url)));

/** The one module that may mutate the filesystem. */
const WRITE_MODULE = 'utils/path-confinement.ts';

/** `node:fs` names that cannot create, change or remove an entry. `writeSync` needs an open descriptor. */
const READ_ONLY = new Set([
  'constants', 'existsSync', 'createReadStream', 'watch', 'writeSync',
  ...['access', 'stat', 'lstat', 'fstat', 'statfs', 'readFile', 'readdir', 'readlink', 'realpath', 'read', 'opendir', 'close', 'fsync']
    .flatMap(name => [name, `${name}Sync`]),
]);
/** Allowed only when the call proves that it opens for reading. */
const OPEN = new Set(['open', 'openSync']);

/** Development-only code that never runs for a user. Nothing shipped may import it (checked below). */
const DEV_ONLY = [/^bench\//, /\/fixtures\//, /-fixture\.ts$/, /^core\/services\/mcp-handlers\/live-data\//];

/** Files with a reviewed exception, and the exact breaches that each may have. */
const PINNED: Record<string, { reason: string; breaches: string[] }> = {
  'core/runtime/analysis-ownership.ts': {
    reason: 'the lease watchdog runs as `node -e` without the package, so it cannot import the module; its caller confines the folder first',
    breaches: ['program text loads node:fs'],
  },
  'core/services/edge-store.ts': {
    reason: 'the graph store; `assertStateFileNotRedirected` runs before the writable open',
    breaches: ['opens SQLite for writing'],
  },
  'core/analyzer/index-bundle.ts': {
    reason: 'a private scratch copy, and the live graph after `assertDatabaseConfined`',
    breaches: ['opens SQLite for writing', 'opens SQLite for writing'],
  },
  'core/analyzer/lance-db.ts': {
    reason: 'the only LanceDB connection, after `assertDatabaseConfined`',
    breaches: ['loads LanceDB'],
  },
  'cli/node-version-guard.ts': { reason: 'asks if this Node has the module; opens nothing', breaches: ['loads node:sqlite dynamically'] },
  'core/analyzer/vector-index.ts': { reason: 'builds an index description; opens nothing', breaches: ['loads LanceDB'] },
};

/** Every declared exemption from confinement, by file. */
const UNCONFINED: Record<string, number> = {
  // Files the operator names with an option; confined when the file is in the project.
  'cli/commands/digest.ts': 1,
  'cli/commands/review.ts': 1,
  'cli/export/bundle.ts': 2,
  'cli/export/scip.ts': 1,
  'core/services/config-manager.ts': 1,
  'core/services/sarif.ts': 1,
  'core/runtime/guarded-config-write.ts': 1, // the private runtime folder in the user home
  'core/services/update-notifier.ts': 1, // the update cache in the user home
  'pi/extension.ts': 1, // the user-wide configuration
  'cli/commands/embed.ts': 1, // the user-wide embedding preference
};

const FS_MODULE = /^(node:)?fs(\/promises)?$/;
const WRITER_MODULE = /^((node:)?fs(\/promises)?|node:sqlite|@lancedb\/lancedb)$/;
const NAMES_A_WRITER = /\bdirname\(|['"`](node:)?fs(\/promises)?\\?['"`]|node:sqlite|@lancedb\/lancedb/;

/** What in `source` can write around the confined module. One line per breach. */
function breachesOf(fileName: string, source: string): Array<{ what: string; line: number }> {
  if (!NAMES_A_WRITER.test(source)) return []; // every check below needs one of these names; parsing is slow
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const out: Array<{ what: string; line: number }> = [];
  const report = (node: ts.Node, what: string) =>
    out.push({ what, line: file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1 });

  /** Every `const` and its initializers; `undefined` when some binding of the name is not a `const`. */
  const constInitializers = new Map<string, ts.Expression[] | undefined>();
  const collect = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isBindingElement(node) || ts.isImportSpecifier(node)) {
      const name = node.name.getText(file);
      const known = constInitializers.has(name) ? constInitializers.get(name) : [];
      const initializer = ts.isVariableDeclaration(node) && (node.parent.flags & ts.NodeFlags.Const) !== 0 ? node.initializer : undefined;
      constInitializers.set(name, known && initializer ? [...known, initializer] : undefined);
    }
    ts.forEachChild(node, collect);
  };
  collect(file);

  const opens = new Set<string>();
  const namespaces = new Set<string>();
  const sqlite = new Set<string>();

  const bindName = (node: ts.Node, imported: string, local: string) => {
    if (OPEN.has(imported)) opens.add(local);
    else if (imported === 'promises' || imported === 'default') namespaces.add(local);
    else if (!READ_ONLY.has(imported)) report(node, `imports ${imported} from node:fs`);
  };
  /**
   * The writer module a call loads. ANY call that takes such a name counts (`import()`, `require`,
   * `createRequire(…)(…)`, `getBuiltinModule`, a loader bound to another name), also through a `const`.
   */
  const loaded = (node: ts.Node): string | undefined => {
    const arg = ts.isCallExpression(node) ? node.arguments[0] : undefined;
    if (arg === undefined) return undefined;
    const names = ts.isIdentifier(arg) ? constInitializers.get(arg.text) ?? [] : [arg];
    return names.flatMap(n => (ts.isStringLiteralLike(n) && WRITER_MODULE.test(n.text) ? [n.text] : []))[0];
  };
  const readOnlyOpen = (call: ts.CallExpression): boolean => {
    const flag = call.arguments[1];
    if (flag === undefined) return true; // the default is 'r'
    if (ts.isIdentifier(flag)) return constInitializers.get(flag.text)?.every(readOnlyFlag) ?? false;
    return readOnlyFlag(flag);
  };
  const readOnlyFlag = (flag: ts.Expression): boolean => {
    if (ts.isStringLiteralLike(flag)) return flag.text === 'r';
    const names: string[] = flag.getText(file).match(/O_[A-Z]+/g) ?? [];
    return names.includes('O_RDONLY') && names.every(n => ['O_RDONLY', 'O_NOFOLLOW', 'O_NONBLOCK', 'O_DIRECTORY'].includes(n));
  };

  const imports = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && !node.importClause?.isTypeOnly) {
      const module = node.moduleSpecifier.text;
      const bindings = node.importClause?.namedBindings;
      if (FS_MODULE.test(module)) {
        if (node.importClause?.name) namespaces.add(node.importClause.name.text);
        if (bindings && ts.isNamespaceImport(bindings)) namespaces.add(bindings.name.text);
        if (bindings && ts.isNamedImports(bindings)) {
          for (const e of bindings.elements) if (!e.isTypeOnly) bindName(e, (e.propertyName ?? e.name).text, e.name.text);
        }
      } else if (module === 'node:sqlite' && bindings) {
        if (ts.isNamedImports(bindings)) {
          for (const e of bindings.elements) {
            if (e.isTypeOnly) continue;
            const imported = (e.propertyName ?? e.name).text;
            if (imported === 'DatabaseSync') sqlite.add(e.name.text);
            else report(e, `imports ${imported} from node:sqlite`);
          }
        } else report(node, 'imports node:sqlite as a namespace');
      } else if (module === '@lancedb/lancedb') report(node, 'loads LanceDB');
    }
    if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier) && FS_MODULE.test(node.moduleSpecifier.text)) {
      report(node, 're-exports node:fs');
    }
    const module = loaded(node);
    if (module === '@lancedb/lancedb') report(node, 'loads LanceDB');
    if (module === 'node:sqlite') report(node, 'loads node:sqlite dynamically');
    if (module !== undefined && FS_MODULE.test(module)) {
      let use: ts.Node = node.parent;
      while (ts.isAwaitExpression(use) || ts.isParenthesizedExpression(use)) use = use.parent;
      if (ts.isVariableDeclaration(use) && ts.isObjectBindingPattern(use.name)) {
        for (const e of use.name.elements) {
          if (e.dotDotDotToken) report(e, 'uses node:fs as a value');
          else bindName(e, (e.propertyName ?? e.name).getText(file), e.name.getText(file));
        }
      } else if (ts.isVariableDeclaration(use) && ts.isIdentifier(use.name)) namespaces.add(use.name.text);
      else if (ts.isPropertyAccessExpression(use)) {
        if (!READ_ONLY.has(use.name.text)) report(use, `uses fs.${use.name.text}`);
      } else report(node, 'uses node:fs as a value');
    }
    ts.forEachChild(node, imports);
  };
  imports(file);

  const isDeclaration = (id: ts.Identifier): boolean =>
    ts.isImportSpecifier(id.parent) || ts.isImportClause(id.parent) || ts.isNamespaceImport(id.parent)
    || (ts.isVariableDeclaration(id.parent) && id.parent.name === id) || ts.isBindingElement(id.parent)
    || (ts.isPropertyAccessExpression(id.parent) && id.parent.name === id)
    || ((ts.isPropertyAssignment(id.parent) || ts.isMethodDeclaration(id.parent)) && id.parent.name === id)
    || ts.isTypeQueryNode(id.parent);

  const uses = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && !isDeclaration(node)) {
      const parent = node.parent;
      if (opens.has(node.text) && !(ts.isCallExpression(parent) && parent.expression === node && readOnlyOpen(parent))) {
        report(node, 'opens a file in a way that is not provably read-only');
      }
      if (namespaces.has(node.text)) {
        const name = ts.isPropertyAccessExpression(parent) && parent.expression === node ? parent.name.text : undefined;
        const call = parent.parent;
        const readOnly = name !== undefined && (READ_ONLY.has(name)
          || (OPEN.has(name) && ts.isCallExpression(call) && call.expression === parent && readOnlyOpen(call)));
        if (!readOnly) report(node, name === undefined ? 'uses node:fs as a value' : `uses fs.${name}`);
      }
      if (sqlite.has(node.text) && ts.isNewExpression(parent)
        && !/\breadOnly: true\b/.test(parent.arguments?.[1]?.getText(file) ?? '')) report(node, 'opens SQLite for writing');
    }
    if (ts.isHeritageClause(node) && node.types.some(t => ts.isIdentifier(t.expression) && sqlite.has(t.expression.text))) {
      report(node, 'opens SQLite for writing');
    }
    // `confinedX(dirname(p), p)`: the root follows the path wherever a link takes it, so nothing is checked.
    if (ts.isCallExpression(node) && ts.isCallExpression(node.arguments[0] ?? node) && node.arguments[1]) {
      const root = node.arguments[0] as ts.CallExpression;
      if (/^dirname$|\.dirname$/.test(root.expression.getText(file)) && root.arguments[0]?.getText(file) === node.arguments[1].getText(file)
        && /^(confined|atomicWriteFile|openTempExclusive|writeJsonAtomicStreaming|quarantineCorrupt)/.test(node.expression.getText(file))) {
        report(node, 'uses the folder of the path as its own write root');
      }
    }
    // A program held in a string (`node -e`, an eval worker) escapes every check above.
    if ((ts.isStringLiteralLike(node) || ts.isTemplateExpression(node))
      && /(require\(|from |import\(|getBuiltinModule\()\s*\\?['"](node:)?fs(\/promises)?\\?['"]/.test(node.getText(file))) {
      report(node, 'program text loads node:fs');
    }
    ts.forEachChild(node, uses);
  };
  uses(file);
  return out;
}

const toPosix = (path: string): string => path.split(sep).join('/');
const sources = readdirSync(SRC, { recursive: true, encoding: 'utf-8' })
  .map(toPosix)
  .filter(f => /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(f) && !/\.(test|spec|d)\.[a-z]+$/.test(f));
const shipped = sources.filter(f => !DEV_ONLY.some(p => p.test(f)));
const read = (f: string): string => readFileSync(join(SRC, f), 'utf-8');

describe('every filesystem write goes through the confined module', () => {
  it('finds no raw write in any shipped source file', () => {
    expect(shipped.length).toBeGreaterThan(300);
    const found: string[] = [];
    for (const f of shipped) {
      if (f === WRITE_MODULE) continue;
      const breaches = breachesOf(f, read(f));
      const pinned = PINNED[f]?.breaches ?? [];
      if (JSON.stringify(breaches.map(b => b.what).sort()) === JSON.stringify([...pinned].sort())) continue;
      found.push(...breaches.map(b => `src/${f}:${b.line}: ${b.what}`), ...(breaches.length === 0 ? [`src/${f}: the pinned exception is gone; remove it`] : []));
    }
    expect(found).toEqual([]);
  });

  it('keeps every declared exemption pinned', () => {
    const found: Record<string, number> = {};
    for (const f of shipped) {
      if (f === WRITE_MODULE) continue;
      const count = read(f).match(/\b(new UnconfinedWrite|operatorFileWriteRoot)\(/g)?.length ?? 0;
      if (count > 0) found[f] = count;
    }
    expect(found).toEqual(UNCONFINED);
  });

  it('lets no shipped file load development-only code', () => {
    const found: string[] = [];
    for (const f of shipped) {
      for (const { fileName } of ts.preProcessFile(read(f)).importedFiles) {
        if (!fileName.startsWith('.')) continue;
        const target = posix.join(posix.dirname(f), fileName).replace(/\.js$/, '.ts');
        if (DEV_ONLY.some(p => p.test(target))) found.push(`src/${f} imports ${relative('.', target)}`);
      }
    }
    expect(found).toEqual([]);
  });

  it.each([
    ['a named import', `import { writeFile } from 'node:fs/promises';`],
    ['a renamed import', `import { unlinkSync as drop } from 'node:fs';`],
    ['an import without the node: prefix', `import { rmSync } from 'fs';`],
    ['an fs function this guard does not know', `import { brandNewWrite } from 'node:fs';`],
    ['a namespace import', `import * as fs from 'node:fs'; fs.mkdirSync('x');`],
    ['a default import', `import fs from 'node:fs'; fs.rmSync('x');`],
    ['the promises object', `import { promises } from 'node:fs'; promises.rename('a', 'b');`],
    ['the promises object on a namespace', `import fs from 'node:fs'; fs.promises.rename('a', 'b');`],
    ['a computed member', `import fs from 'node:fs'; fs['writeFileSync']('x', '');`],
    ['an alias of the namespace', `import fs from 'node:fs'; const other = fs;`],
    ['a dynamic import', `const { appendFile } = await import('node:fs/promises');`],
    ['a dynamic import as a namespace', `const fs = await import('node:fs/promises'); fs.rm('x');`],
    ['a dynamic import used in place', `(await import('node:fs')).unlinkSync('x');`],
    ['a chained dynamic import', `import('node:fs').then(fs => fs.unlinkSync('x'));`],
    ['require', `const { cpSync } = require('fs');`],
    ['createRequire used in place', `import { createRequire } from 'node:module'; createRequire(import.meta.url)('node:fs').writeFileSync('x', '');`],
    ['a loader bound to another name', `const load = createRequire(import.meta.url); const { rmSync } = load('node:fs');`],
    ['a module name in a constant', `const m = 'node:fs/promises'; const { rm } = await import(m);`],
    ['a dynamic SQLite import', `const { DatabaseSync } = await import('node:sqlite');`],
    ['the SQLite backup function', `import { backup } from 'node:sqlite';`],
    ['a root that is the folder of the path', `import { confinedWriteFile } from './path-confinement.js'; confinedWriteFile(dirname(p), p, '');`],
    ['a re-export', `export { writeFile } from 'node:fs/promises';`],
    ['an open for writing', `import { open } from 'node:fs/promises'; await open('x', 'w');`],
    ['an open with write flags', `import { openSync, constants } from 'node:fs'; openSync('x', constants.O_RDONLY | constants.O_CREAT);`],
    ['an open with unknown flags', `import { openSync } from 'node:fs'; openSync('x', flags);`],
    ['an open with flags that a caller chooses', `import { openSync } from 'node:fs'; const f = (flags) => openSync('x', flags); const flags = 'r';`],
    ['an open with constant write flags', `import { openSync, constants } from 'node:fs'; const W = constants.O_WRONLY; openSync('x', W);`],
    ['an open passed as a value', `import { openSync } from 'node:fs'; run(openSync);`],
    ['program text', 'const program = `const fs = require("node:fs"); fs.unlinkSync(process.argv[1]);`;'],
    ['a writable SQLite open', `import { DatabaseSync } from 'node:sqlite'; new DatabaseSync('x');`],
    ['a SQLite subclass', `import { DatabaseSync } from 'node:sqlite'; class D extends DatabaseSync {}`],
    ['a LanceDB connection', `const { connect } = await import('@lancedb/lancedb');`],
  ])('catches %s', (_name, source) => {
    expect(breachesOf('sample.ts', source)).not.toEqual([]);
  });

  it('accepts reads', () => {
    expect(breachesOf('sample.ts', `
      import { readFileSync, openSync, constants, writeSync, type Stats } from 'node:fs';
      import type { FileHandle } from 'node:fs/promises';
      import * as fs from 'node:fs';
      const { stat } = await import('node:fs/promises');
      openSync('x', 'r'); openSync('x'); openSync('x', constants.O_RDONLY | constants.O_NOFOLLOW);
      const FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0); openSync('x', FLAGS);
      fs.readFileSync('x'); fs.openSync('x', 'r'); writeSync(1, 'x');
    `)).toEqual([]);
  });
});
