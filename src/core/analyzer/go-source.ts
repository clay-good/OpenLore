/**
 * Go source scanner and package index for the file dependency graph (issue #961).
 *
 * A Go import names a DIRECTORY, not a file, and only the repository's own `go.mod` files say which
 * import paths are directories of this repository. So an import resolves through the declared module
 * path — never by matching a path suffix, which would bind `github.com/other/pkg/store` to a local
 * `pkg/store` — and then to the files of that package that declare a name the importer uses.
 */

import { existsSync } from 'node:fs';
import { join, posix, relative, sep } from 'node:path';

import { readFileConfined } from '../../utils/path-confinement.js';

const MAX_GO_MOD_BYTES = 1024 * 1024;

/** What one Go file contributes to the package index. Plain data, persisted on its graph node. */
export interface GoFileFacts {
  package: string;
  /** Exported package-level names (functions, types, variables, constants). Methods are not listed. */
  declares: string[];
}

/** One Go file, read once. */
export interface GoFileScan extends GoFileFacts {
  imports: Array<{ alias?: string; source: string; line: number }>;
  /** `qualifier → exported names selected from it` (`store.Open` → `store: Open`). */
  qualifiedUses: Map<string, Set<string>>;
  /** Every exported-looking identifier, kept only for a file with a dot import. */
  bareUses?: Set<string>;
}

/** A `go.mod` of the repository. `dir` is repository-relative with `/` separators; `''` is the root. */
export interface GoModule { path: string; dir: string }

interface Token { kind: 'id' | 'literal' | 'op' | 'newline'; text: string; line: number }

const isIdentStart = (c: number): boolean =>
  (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || c === 95 || c >= 128;
const isDigit = (c: number): boolean => c >= 48 && c <= 57;
const isExported = (name: string): boolean => /^\p{Lu}/u.test(name);

/** Split Go source into tokens, without comments. One pass, linear. */
function tokenize(src: string): Token[] {
  const tokens: Token[] = [];
  const n = src.length;
  let line = 1;
  let i = 0;
  while (i < n) {
    const ch = src[i];
    const code = src.charCodeAt(i);
    if (ch === '\n') { tokens.push({ kind: 'newline', text: '\n', line }); line++; i++; continue; }
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '﻿') { i++; continue; }
    if (ch === '/' && src[i + 1] === '/') {
      while (i < n && src[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      const at = line;
      for (i += 2; i < n && !(src[i] === '*' && src[i + 1] === '/'); i++) if (src[i] === '\n') line++;
      i += 2;
      // The language reads a comment that spans lines as a newline.
      if (line !== at) tokens.push({ kind: 'newline', text: '\n', line: at });
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      const at = line;
      const start = ++i;
      for (; i < n && src[i] !== ch; i++) {
        if (src[i] === '\n') { if (ch !== '`') break; line++; }
        else if (src[i] === '\\' && ch !== '`' && src[i + 1] !== '\n') i++;
      }
      tokens.push({ kind: 'literal', text: src.slice(start, i), line: at });
      if (src[i] === ch) i++;
      continue;
    }
    if (isIdentStart(code) || isDigit(code)) {
      const start = i;
      while (i < n && (isIdentStart(src.charCodeAt(i)) || isDigit(src.charCodeAt(i)))) i++;
      tokens.push({ kind: isDigit(code) ? 'literal' : 'id', text: src.slice(start, i), line });
      continue;
    }
    if (ch === '.' && src[i + 1] === '.' && src[i + 2] === '.') {
      tokens.push({ kind: 'op', text: '...', line });
      i += 3;
      continue;
    }
    tokens.push({ kind: 'op', text: ch, line });
    i++;
  }
  return tokens;
}

/** Read the package clause, imports, exported package-level names, and qualified uses of a Go file. */
export function scanGoFile(content: string): GoFileScan {
  const tokens = tokenize(content);
  const declares = new Set<string>();
  const imports: GoFileScan['imports'] = [];
  const qualifiedUses = new Map<string, Set<string>>();
  const bareUses = new Set<string>();
  let packageName = '';

  let depth = 0;
  /** The declaration keyword whose `( … )` group is open, if one is. */
  let group: string | undefined;
  let statementStart = true;
  let previous: Token | undefined; // the last token that is not a newline

  const readSpec = (keyword: string, at: number): void => {
    if (keyword === 'import') {
      const first = tokens[at];
      const named = first?.kind === 'id' || (first?.kind === 'op' && first.text === '.');
      const path = named ? tokens[at + 1] : first;
      if (path?.kind === 'literal' && path.text) {
        imports.push({ ...(named ? { alias: first.text } : {}), source: path.text, line: path.line });
      }
      return;
    }
    for (let k = at; tokens[k]?.kind === 'id'; k += 2) {
      if (isExported(tokens[k].text)) declares.add(tokens[k].text);
      if (keyword === 'type' || tokens[k + 1]?.text !== ',' || tokens[k + 1].kind !== 'op') break;
    }
  };

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.kind === 'newline') {
      // A newline ends a statement only after a token that can end one.
      if (!previous || previous.kind !== 'op' || previous.text === ')' || previous.text === ']' || previous.text === '}') {
        statementStart = true;
      }
      continue;
    }
    const atStart = statementStart;
    statementStart = false;

    if (token.kind === 'op') {
      if (token.text === ';') statementStart = true;
      else if (token.text === '(' || token.text === '{' || token.text === '[') depth++;
      else if (token.text === ')' || token.text === '}' || token.text === ']') {
        depth = Math.max(0, depth - 1);
        if (depth === 0) group = undefined;
      }
    }
    if (atStart && depth === 0 && token.kind === 'id') {
      const next = tokens[i + 1];
      if (token.text === 'package' && next?.kind === 'id') packageName ||= next.text;
      else if (token.text === 'func') {
        if (next?.kind === 'id' && isExported(next.text)) declares.add(next.text); // `func (` is a method
      } else if (['import', 'type', 'var', 'const'].includes(token.text)) {
        if (next?.kind === 'op' && next.text === '(') {
          group = token.text;
          depth = 1;
          statementStart = true;
          previous = next;
          i++;
          continue;
        }
        readSpec(token.text, i + 1);
      }
    } else if (atStart && group && depth === 1) {
      readSpec(group, i);
    }

    if (token.kind === 'id' && !(previous?.kind === 'op' && previous.text === '.')) {
      if (isExported(token.text)) bareUses.add(token.text);
      if (tokens[i + 1]?.kind === 'op' && tokens[i + 1].text === '.') {
        let k = i + 2;
        while (tokens[k]?.kind === 'newline') k++;
        const selected = tokens[k];
        if (selected?.kind === 'id' && isExported(selected.text)) {
          const names = qualifiedUses.get(token.text);
          if (names) names.add(selected.text); else qualifiedUses.set(token.text, new Set([selected.text]));
        }
      }
    }
    previous = token;
  }

  return {
    package: packageName,
    declares: [...declares],
    imports,
    qualifiedUses,
    ...(imports.some(imp => imp.alias === '.') ? { bareUses } : {}),
  };
}

// ============================================================================
// PACKAGE INDEX
// ============================================================================

interface GoIndexedFile { file: string; isTest: boolean; facts: GoFileFacts }

/** `directory → Go files`, with the modules that give a directory its import path. */
export interface GoPackageIndex {
  rootDir: string;
  modules: readonly GoModule[];
  byDir: ReadonlyMap<string, readonly GoIndexedFile[]>;
}

const dirOf = (rootDir: string, file: string): string => {
  const dir = posix.dirname(relative(rootDir, file).split(sep).join('/'));
  return dir === '.' ? '' : dir;
};

/** Every `go.mod` in a directory that contains one of `goFiles`, or in a parent of it inside `rootDir`. */
export async function loadGoModules(rootDir: string, goFiles: Iterable<string>): Promise<GoModule[]> {
  const dirs = new Set<string>();
  for (const file of goFiles) {
    let dir = dirOf(rootDir, file);
    if (dir === '..' || dir.startsWith('../')) continue;
    while (!dirs.has(dir)) {
      dirs.add(dir);
      if (dir === '') break;
      const parent = posix.dirname(dir);
      dir = parent === '.' ? '' : parent;
    }
  }
  const modules: GoModule[] = [];
  for (const dir of [...dirs].sort()) {
    const manifest = posix.join(dir, 'go.mod');
    if (!existsSync(join(rootDir, manifest))) continue;
    const text = await readFileConfined(rootDir, manifest, MAX_GO_MOD_BYTES).catch(() => '');
    const path = /^[ \t]*module[ \t]+["`]?([^\s"`]+)/m.exec(text)?.[1];
    if (path) modules.push({ path, dir });
  }
  return modules;
}

export function buildGoPackageIndex(
  rootDir: string,
  modules: readonly GoModule[],
  files: Iterable<{ file: string; go: GoFileFacts | undefined }>,
): GoPackageIndex {
  const byDir = new Map<string, GoIndexedFile[]>();
  for (const { file, go } of files) {
    if (!go) continue;
    const dir = dirOf(rootDir, file);
    const entry = { file, isTest: file.endsWith('_test.go'), facts: go };
    const list = byDir.get(dir);
    if (list) list.push(entry); else byDir.set(dir, [entry]);
  }
  return { rootDir, modules, byDir };
}

/** The module a directory belongs to: the nearest `go.mod` at or above it. */
export function goModuleOfDir(modules: readonly GoModule[], dir: string): GoModule | undefined {
  let best: GoModule | undefined;
  for (const module of modules) {
    const contains = module.dir === '' || dir === module.dir || dir.startsWith(`${module.dir}/`);
    if (contains && (!best || module.dir.length > best.dir.length)) best = module;
  }
  return best;
}

/** Whether an import path is at or under a module path. */
export const isUnderGoModule = (source: string, module: GoModule): boolean =>
  source === module.path || source.startsWith(`${module.path}/`);

/**
 * The repository directory an import path names, or undefined when it names a package outside this
 * repository. The longest matching module path wins. Two modules that declare the same path are
 * decided by the importer's own module, and otherwise are ambiguous: no directory.
 */
export function goImportDir(modules: readonly GoModule[], fromDir: string, source: string): string | undefined {
  const matches = modules.filter(m => isUnderGoModule(source, m));
  if (matches.length === 0) return undefined;
  const longest = Math.max(...matches.map(m => m.path.length));
  const candidates = matches.filter(m => m.path.length === longest);
  const own = goModuleOfDir(modules, fromDir);
  const module = candidates.length === 1 ? candidates[0] : candidates.find(m => m === own);
  if (!module) return undefined;
  const dir = posix.join(module.dir, source.slice(module.path.length + 1));
  return dir === '.' ? '' : dir;
}

/** The files of `dir` that an import of it, written in `from`, can reach. */
function importableFiles(index: GoPackageIndex, from: string, fromDir: string, dir: string, source: string): readonly GoIndexedFile[] {
  // A directory under a nested `go.mod` is not a package of the outer module.
  const module = goModuleOfDir(index.modules, dir);
  if (!module || !isUnderGoModule(source, module)) return [];
  const files = index.byDir.get(dir) ?? [];
  const names = new Set(files.filter(f => !f.isTest).map(f => f.facts.package));
  // `package main` beside a library package is a file excluded by a build constraint.
  if (names.size > 1) names.delete('main');
  const base = source.slice(source.lastIndexOf('/') + 1);
  const name = names.size === 1 ? names.values().next().value : names.has(base) ? base : undefined;
  if (name === undefined) return [];
  // An external test (`package store_test`) also sees what the package's own test files export.
  const seesTests = fromDir === dir && from.endsWith('_test.go');
  return files.filter(f => f.file !== from && f.facts.package === name && (seesTests || !f.isTest));
}

/**
 * The repository files the imports of one Go file reach, each with the names used from it. An
 * import reaches every file of the package that declares a used name: two such files are one name
 * under different build constraints. A blank import runs the whole package, so it reaches every
 * file of it, with no name.
 */
export function resolveGoImports(index: GoPackageIndex, from: string, scan: GoFileScan): Map<string, string[]> {
  const fromDir = dirOf(index.rootDir, from);
  const reached = new Map<string, Set<string>>();
  for (const imp of scan.imports) {
    const dir = goImportDir(index.modules, fromDir, imp.source);
    if (dir === undefined) continue;
    const files = importableFiles(index, from, fromDir, dir, imp.source);
    if (files.length === 0) continue;
    const used = imp.alias === '.' ? scan.bareUses : scan.qualifiedUses.get(imp.alias ?? files[0].facts.package);
    for (const { file, facts } of files) {
      const names = facts.declares.filter(name => used?.has(name));
      if (names.length === 0 && imp.alias !== '_') continue;
      const all = reached.get(file) ?? new Set<string>();
      for (const name of names) all.add(name);
      reached.set(file, all);
    }
  }
  return new Map([...reached].sort(([a], [b]) => (a < b ? -1 : 1)).map(([file, names]) => [file, [...names].sort()]));
}
