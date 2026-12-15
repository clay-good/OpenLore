/**
 * Import/Export Parser
 *
 * Parses source files to extract imports and exports.
 * Uses regex-based parsing for speed and simplicity.
 * Supports JavaScript/TypeScript, Python, Java, Kotlin, and Go (imports only).
 */

import { stat } from 'node:fs/promises';
import { dirname, join, resolve, extname } from 'node:path';

import { buildLineIndex, lineFromIndex } from './line-index.js';
import { blankCommentsPreservingLayout } from './comment-blanking.js';
import { readSourceCapped } from './bounded-file-scan.js';
import { scanJavaMethodDeclarations } from './java-method-scanner.js';
import { scanGoFile, type GoFileScan } from './go-source.js';
import { KOTLIN_DEFAULT_IMPORT_PACKAGES, kotlinCodeMask, scanKotlinFile } from './kotlin-source.js';

// ============================================================================
// TYPES
// ============================================================================

/**
 * Information about an import statement
 */
export interface ImportInfo {
  source: string;
  isRelative: boolean;
  isPackage: boolean;
  isBuiltin: boolean;
  importedNames: string[];
  /**
   * Exact names bound from the source module for statically named imports.
   * Unlike importedNames, aliases retain their source identity (`X as Y` -> X).
   * Absent for default, namespace, star, dynamic, and otherwise uncertain forms.
   */
  importedSourceNames?: string[];
  /** Python only: true when the import is module-level and therefore may re-export a binding. */
  isTopLevel?: boolean;
  hasDefault: boolean;
  hasNamespace: boolean;
  isTypeOnly: boolean;
  isDynamic: boolean;
  line: number;
  /**
   * Set when this import is an HTML asset reference (`<script src>` /
   * `<link rel=stylesheet href>`) rather than a code import, so the dependency
   * graph can label the edge. Absent for ordinary code imports.
   */
  assetKind?: 'script' | 'stylesheet';
}

/**
 * Information about an export statement
 */
export interface ExportInfo {
  name: string;
  isDefault: boolean;
  isType: boolean;
  isReExport: boolean;
  reExportSource?: string;
  kind: 'function' | 'class' | 'variable' | 'type' | 'interface' | 'enum' | 'unknown';
  line: number;
  /** Kotlin: `internal` for a declaration visible to its module but not to consumers of it. */
  visibility?: 'internal';
}

/**
 * Complete analysis of a file's imports and exports
 */
export interface FileAnalysis {
  filePath: string;
  imports: ImportInfo[];
  exports: ExportInfo[];
  localImports: string[];
  externalImports: string[];
  parseErrors: string[];
  /** Java package declaration (e.g. "com.example.service"), if this is a .java file */
  javaPackage?: string;
  /**
   * Kotlin and Java: the declared package (the empty string for the root package) and the names
   * the file declares at package level, the inputs of the shared JVM package index
   * (change: add-kotlin-file-dependency-and-exports).
   */
  jvm?: JvmFileFacts;
  /** Kotlin: every identifier the code uses, to decide which file a wildcard import reaches. */
  usedNames?: ReadonlySet<string>;
  /** Go: what resolves this file's imports, and what it contributes to the Go package index. */
  go?: GoFileScan;
}

/** What one Kotlin or Java file contributes to the JVM package index. Plain data. */
export interface JvmFileFacts {
  package: string;
  /** Names declared at package level that another file can import. */
  declares: string[];
}

/**
 * Options for import resolution
 */
export interface ResolveOptions {
  /** Base directory for resolving relative imports */
  baseDir: string;
  /** TypeScript paths aliases (from tsconfig) */
  pathAliases?: Record<string, string[]>;
  /** File extensions to try when resolving */
  extensions?: string[];
  /** Java package declaration of the source file (used to locate source root) */
  sourcePackage?: string;
  /**
   * Whether a candidate path is a file. Default: the file system. A caller resolving a file as it
   * was at another revision passes that revision's file list (change: add-verification-feedback-loop).
   */
  isFile?: (absPath: string) => Promise<boolean> | boolean;
}

// ============================================================================
// NODE.JS BUILTINS
// ============================================================================

const NODE_BUILTINS = new Set([
  'assert', 'async_hooks', 'buffer', 'child_process', 'cluster', 'console',
  'constants', 'crypto', 'dgram', 'diagnostics_channel', 'dns', 'domain',
  'events', 'fs', 'http', 'http2', 'https', 'inspector', 'module', 'net',
  'os', 'path', 'perf_hooks', 'process', 'punycode', 'querystring', 'readline',
  'repl', 'stream', 'string_decoder', 'timers', 'tls', 'trace_events', 'tty',
  'url', 'util', 'v8', 'vm', 'wasi', 'worker_threads', 'zlib',
  // Node.js prefixed versions
  'node:assert', 'node:async_hooks', 'node:buffer', 'node:child_process',
  'node:cluster', 'node:console', 'node:constants', 'node:crypto', 'node:dgram',
  'node:diagnostics_channel', 'node:dns', 'node:domain', 'node:events',
  'node:fs', 'node:http', 'node:http2', 'node:https', 'node:inspector',
  'node:module', 'node:net', 'node:os', 'node:path', 'node:perf_hooks',
  'node:process', 'node:punycode', 'node:querystring', 'node:readline',
  'node:repl', 'node:stream', 'node:string_decoder', 'node:timers', 'node:tls',
  'node:trace_events', 'node:tty', 'node:url', 'node:util', 'node:v8',
  'node:vm', 'node:wasi', 'node:worker_threads', 'node:zlib',
  // fs/promises and other submodules
  'fs/promises', 'node:fs/promises', 'stream/promises', 'node:stream/promises',
  'timers/promises', 'node:timers/promises', 'util/types', 'node:util/types',
]);

// ============================================================================
// HELPER FUNCTIONS
// ============================================================================

/**
 * Check if a module path is a relative import
 */
function isRelativeImport(source: string): boolean {
  return source.startsWith('.') || source.startsWith('/');
}

/**
 * Check if a module is a Node.js builtin
 */
export function isBuiltinModule(source: string): boolean {
  return NODE_BUILTINS.has(source) || NODE_BUILTINS.has(source.split('/')[0]);
}

/**
 * Most recently indexed file, so the ~29 call sites below — spread across the per-language parse
 * functions, several of which run over the SAME content — share one index instead of each
 * rebuilding it.
 *
 * One entry is enough: parsing is per-file and sequential, so the hit rate is effectively total.
 * It retains the last file's content and its newline offsets; both are bounded by one file (the
 * scan already refuses anything over `SOURCE_SCAN_MAX_FILE_BYTES`), which is why this is a memo
 * rather than an unbounded cache keyed by content.
 */
let _lastContent: string | undefined;
let _lastLineIndex: number[] | undefined;

/**
 * Get line number for a match position in content.
 *
 * Was `content.substring(0, position).split('\n').length`, which copies the whole prefix and
 * allocates an array of every line in it — per match. A file with many matches therefore paid its
 * own length once per match, and on a 2 MB single-file fixture this one expression was 50% of the
 * entire analyze run (see `line-index.ts`).
 */
function getLineNumber(content: string, position: number): number {
  if (_lastContent !== content) {
    _lastContent = content;
    _lastLineIndex = buildLineIndex(content);
  }
  return lineFromIndex(_lastLineIndex!, position);
}

/**
 * Whitespace separating the two halves of an `X as Y` rename.
 *
 * BOUNDED deliberately. The brace body feeding these helpers is unbounded by design
 * (see the rationale on `namedImportRegex` below), so an unbounded `\s+` here is a
 * quadratic blow-up on attacker-controlled source: in `a<N spaces>b`, `\s+` eats the
 * whole run, fails to find `a`, and gives back one character at a time — from every
 * start offset. Measured on the real `parseJSImports`: 50,000 spaces cost 7.3 s and
 * 200,000 spaces 322 s, on a regex that runs on EVERY JS/TS file in the repo.
 *
 * 200 is far past any real formatting (`X as Y` is normally one space, at most a line
 * of alignment padding). A rename separated by more than 200 whitespace characters is
 * simply not recognized as a rename — it falls through to the same handling as an
 * unparseable name, which is what the `!name.includes(' ')` / identifier-shape filters
 * already do for junk. That is the only behavioral difference, and it is unreachable
 * from code a human wrote.
 */
const AS_SEPARATOR = /\s{1,200}as\s{1,200}/;
/**
 * A JavaScript/TypeScript identifier, unicode-aware.
 *
 * `\w` is `[A-Za-z0-9_]`, so every export and import reader built on it was blind to any name
 * spelled with a letter outside ASCII (issue #890). Two failure shapes, both silent:
 *
 *   - the name is not read at all (`export function ñoño` → no export), so the symbol never
 *     enters the compared public surface and removing or re-signing it reports `non-breaking`
 *     with a green `patch` bump while `tsc` rejects every consumer;
 *   - worse, the name is read TRUNCATED at the first non-ASCII letter (`export const café` → an
 *     export named `caf`), which puts a symbol on the surface that does not exist in the file.
 *
 * `[\p{L}_$][\p{L}\p{N}_$]*` is the class the rest of the repository already uses for an
 * identifier (`continuity.ts`, `symbol-content-hash.ts`, `skipped-source.ts`,
 * `symbol-changed-set.ts`, and the public-surface declaration readers). Matching it exactly
 * matters: a name this parser admitted but the downstream declaration reader could not see would
 * be a new gap of the same kind. It also fixes a smaller ASCII-era bug — `[\w$]+` accepted a
 * leading digit, and this class requires a non-digit start, as JavaScript does.
 *
 * Not assessed: a name whose continuation uses a combining mark (`\p{Mn}`/`\p{Mc}`) or a
 * connector other than `_` is still cut there. Widening only here would admit names the
 * declaration readers cannot see, so that is a repository-wide convention change, not this one.
 */
const JS_IDENT = String.raw`[\p{L}_$][\p{L}\p{N}_$]*`;

const AS_RENAME = new RegExp(`(${JS_IDENT})\\s{1,200}as\\s{1,200}(${JS_IDENT})`, 'u');

/** A whole identifier, and one anchored at a position. Both are hot — one runs per name of an
 *  import clause, the other per declarator position of an export statement — so they are built
 *  once here rather than per call. */
const JS_IDENT_WHOLE = new RegExp(`^${JS_IDENT}$`, 'u');
const JS_IDENT_AT_START = new RegExp(`^${JS_IDENT}`, 'u');

/**
 * Parse named imports from a string like "X, Y as Z, W"
 */
function parseNamedImports(namesStr: string): string[] {
  return namesStr
    .split(',')
    .map(name => {
      const trimmed = name.trim();
      // Handle "X as Y" - we want the local name Y
      const asMatch = trimmed.match(AS_RENAME);
      if (asMatch) {
        return asMatch[2];
      }
      // Handle type imports like "type X"
      if (trimmed.startsWith('type ')) {
        return trimmed.slice(5).trim();
      }
      return trimmed;
    })
    .filter(name => name && !name.includes(' '));
}

/** Source-module identity for exact named bindings (`X as Y` -> X). */
function parseNamedImportSources(namesStr: string): string[] {
  return namesStr
    .split(',')
    .map(name => name.trim().replace(/^type\s+/, '').split(AS_SEPARATOR)[0]?.trim())
    .filter((name): name is string => !!name && JS_IDENT_WHOLE.test(name));
}

// ============================================================================
// JAVASCRIPT/TYPESCRIPT PARSER
// ============================================================================

/**
 * Parse imports from JavaScript/TypeScript content
 */
export function parseJSImports(content: string): ImportInfo[] {
  const imports: ImportInfo[] = [];

  // Blank comments with same-length whitespace (newlines kept) so `match.index`
  // offsets and `getLineNumber(content, …)` agree with the original file — the
  // `parseHtmlAssetImports` discipline. Stripping them outright would shift every
  // recorded import line upward past a block-comment header.
  const cleanContent = content
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' ')) // Block comments
    .replace(/\/\/.*$/gm, (m) => ' '.repeat(m.length));            // Line comments

  // ES Module: import X from 'module'
  let match: RegExpExecArray | null;
  const defaultImportRegex = new RegExp(`import\\s+(${JS_IDENT})\\s+from\\s+['"]([^'"]+)['"]`, 'gu');
  while ((match = defaultImportRegex.exec(cleanContent)) !== null) {
    const source = match[2];
    imports.push({
      source,
      isRelative: isRelativeImport(source),
      isPackage: !isRelativeImport(source) && !isBuiltinModule(source),
      isBuiltin: isBuiltinModule(source),
      importedNames: [match[1]],
      hasDefault: true,
      hasNamespace: false,
      isTypeOnly: false,
      isDynamic: false,
      line: getLineNumber(content, match.index),
    });
  }

  // ES Module: import X, { Y, Z } from 'module' (mixed import - default + named)
  const mixedImportRegex = new RegExp(`import\\s+(${JS_IDENT})\\s*,\\s*\\{([^{}]+)\\}\\s+from\\s+['"]([^'"]+)['"]`, 'gu');
  while ((match = mixedImportRegex.exec(cleanContent)) !== null) {
    const source = match[3];
    const names = [match[1], ...parseNamedImports(match[2])];
    imports.push({
      source,
      isRelative: isRelativeImport(source),
      isPackage: !isRelativeImport(source) && !isBuiltinModule(source),
      isBuiltin: isBuiltinModule(source),
      importedNames: names,
      importedSourceNames: parseNamedImportSources(match[2]),
      hasDefault: true,
      hasNamespace: false,
      isTypeOnly: false,
      isDynamic: false,
      line: getLineNumber(content, match.index),
    });
  }

  // ES Module: import { X, Y } from 'module'
  // The brace body EXCLUDES `{`. A plain `[^}]+` rescans to end-of-file from every one
  // of O(n) start positions when no `}` ever arrives, so a file of repeated `import {`
  // costs quadratic time — and this regex runs on every JS/TS file in the repo, making
  // it the cheapest denial-of-service to plant in an analyzed repository. Excluding `{`
  // fixes that completely: a named-import body cannot legally contain a brace, so the
  // scan stops at the next opener instead of running to EOF.
  //
  // Deliberately NOT also length-bounded. A generated icon/barrel re-export of a few
  // hundred names runs past any bound worth setting, and a bound that misses drops the
  // whole re-export from the graph silently (false dead code, missing edges) — a real
  // recall loss for no measurable safety: the brace exclusion alone is already linear.
  const namedImportRegex = /import\s+\{([^{}]+)\}\s+from\s+['"]([^'"]+)['"]/g;
  while ((match = namedImportRegex.exec(cleanContent)) !== null) {
    const source = match[2];
    const names = parseNamedImports(match[1]);
    imports.push({
      source,
      isRelative: isRelativeImport(source),
      isPackage: !isRelativeImport(source) && !isBuiltinModule(source),
      isBuiltin: isBuiltinModule(source),
      importedNames: names,
      importedSourceNames: parseNamedImportSources(match[1]),
      hasDefault: false,
      hasNamespace: false,
      isTypeOnly: false,
      isDynamic: false,
      line: getLineNumber(content, match.index),
    });
  }

  // ES Module: import * as X from 'module'
  const namespaceImportRegex = new RegExp(`import\\s+\\*\\s+as\\s+(${JS_IDENT})\\s+from\\s+['"]([^'"]+)['"]`, 'gu');
  while ((match = namespaceImportRegex.exec(cleanContent)) !== null) {
    const source = match[2];
    imports.push({
      source,
      isRelative: isRelativeImport(source),
      isPackage: !isRelativeImport(source) && !isBuiltinModule(source),
      isBuiltin: isBuiltinModule(source),
      importedNames: [match[1]],
      hasDefault: false,
      hasNamespace: true,
      isTypeOnly: false,
      isDynamic: false,
      line: getLineNumber(content, match.index),
    });
  }

  // ES Module: import 'module' (side effect)
  const sideEffectRegex = /import\s+['"]([^'"]+)['"](?!\s*from)/g;
  while ((match = sideEffectRegex.exec(cleanContent)) !== null) {
    const source = match[1];
    imports.push({
      source,
      isRelative: isRelativeImport(source),
      isPackage: !isRelativeImport(source) && !isBuiltinModule(source),
      isBuiltin: isBuiltinModule(source),
      importedNames: [],
      hasDefault: false,
      hasNamespace: false,
      isTypeOnly: false,
      isDynamic: false,
      line: getLineNumber(content, match.index),
    });
  }

  // Type-only imports: import type { X } from 'module'
  const typeImportRegex = new RegExp(`import\\s+type\\s+(?:\\{([^{}]+)\\}|(${JS_IDENT}))\\s+from\\s+['"]([^'"]+)['"]`, 'gu');
  while ((match = typeImportRegex.exec(cleanContent)) !== null) {
    const source = match[3];
    const names = match[1] ? parseNamedImports(match[1]) : [match[2]];
    imports.push({
      source,
      isRelative: isRelativeImport(source),
      isPackage: !isRelativeImport(source) && !isBuiltinModule(source),
      isBuiltin: isBuiltinModule(source),
      importedNames: names,
      ...(match[1] ? { importedSourceNames: parseNamedImportSources(match[1]) } : {}),
      hasDefault: !!match[2],
      hasNamespace: false,
      isTypeOnly: true,
      isDynamic: false,
      line: getLineNumber(content, match.index),
    });
  }

  // CommonJS: require('module')
  const requireRegex = new RegExp(`(?:const|let|var)\\s+(?:(${JS_IDENT})|\\{([^{}]+)\\})\\s*=\\s*require\\s*\\(\\s*['"]([^'"]+)['"]\\s*\\)`, 'gu');
  while ((match = requireRegex.exec(cleanContent)) !== null) {
    const source = match[3];
    const names = match[1] ? [match[1]] : parseNamedImports(match[2]);
    imports.push({
      source,
      isRelative: isRelativeImport(source),
      isPackage: !isRelativeImport(source) && !isBuiltinModule(source),
      isBuiltin: isBuiltinModule(source),
      importedNames: names,
      ...(match[2] ? { importedSourceNames: parseNamedImportSources(match[2]) } : {}),
      hasDefault: !!match[1],
      hasNamespace: false,
      isTypeOnly: false,
      isDynamic: false,
      line: getLineNumber(content, match.index),
    });
  }

  // Dynamic import: import('module')
  const dynamicImportRegex = /(?:await\s+)?import\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  while ((match = dynamicImportRegex.exec(cleanContent)) !== null) {
    const source = match[1];
    imports.push({
      source,
      isRelative: isRelativeImport(source),
      isPackage: !isRelativeImport(source) && !isBuiltinModule(source),
      isBuiltin: isBuiltinModule(source),
      importedNames: [],
      hasDefault: false,
      hasNamespace: false,
      isTypeOnly: false,
      isDynamic: true,
      line: getLineNumber(content, match.index),
    });
  }

  return imports;
}

/**
 * Parse exports from JavaScript/TypeScript content
 */
/**
 * The names a `const`/`let`/`var` statement declares AFTER its first one, read from `at` (just
 * past the first name).
 *
 * Three rules keep a name out that the statement does not declare — each one was a phantom
 * export, and a phantom export's removal reads as a BREAKING change:
 *   - the statement ends at a `;`, and also at a newline that is not preceded by a `,`
 *     (semicolon-free style: `export const a = 1\nconst b = 2, c = 3` declared `c`);
 *   - a comma inside a string, template, regex, call, object or array belongs to an initializer,
 *     never to the declarator list (`export const msg = 'hello, world'` declared `world`);
 *   - a name is a declarator only when `=`, `,`, `;`, `:` or the statement's end follows it, which
 *     is what tells `n` in `new Map<string, number>(), n = 2` from the type argument `number`.
 *     Angle brackets are deliberately NOT counted as depth: a comparison (`x < y, b = 2`) then
 *     raised the depth for the rest of the statement and silenced every later declarator.
 */
function siblingDeclarators(text: string, at: number): string[] {
  const names: string[] = [];
  let depth = 0;
  let afterComma = false;
  let lastSig = '';
  for (let i = at; i < text.length; i++) {
    const c = text[i];
    // The statement's end is read at BRACKET DEPTH 0 only. A `;` inside an arrow's block body
    // (`export const f = (a) => { go(); }, g = …`) and a newline inside a multi-line object or
    // body (`export const cfg = {\n  x: 1,\n}, other = …`) belong to the initializer, not to the
    // statement — ending there dropped every later declarator, and a declarator this scan misses
    // is an export whose later removal reads as a BREAKING change nobody can trace.
    if (depth === 0) {
      if (c === ';') break;
      if (c === '\n') {
        // Comma-first style puts the comma on the NEXT line, so look ahead as well as behind.
        if (lastSig !== ',' && !/^[^\S\n]*,/.test(text.slice(i + 1))) break;
        continue;
      }
    }
    if (/\s/.test(c)) continue;
    // Literals: `cleanContent` blanks comments only, so a comma inside one of these is still here.
    if (c === '"' || c === "'" || c === '`') {
      for (i++; i < text.length && text[i] !== c; i++) if (text[i] === '\\') i++;
      lastSig = c; afterComma = false; continue;
    }
    if (c === '/' && (lastSig === '=' || lastSig === ',' || lastSig === '(')) {
      for (i++; i < text.length && text[i] !== '/' && text[i] !== '\n'; i++) if (text[i] === '\\') i++;
      lastSig = '/'; afterComma = false; continue;
    }
    if (c === '(' || c === '[' || c === '{') { depth++; lastSig = c; afterComma = false; continue; }
    if (c === ')' || c === ']' || c === '}') { depth = Math.max(0, depth - 1); lastSig = c; afterComma = false; continue; }
    if (depth > 0) { lastSig = c; continue; }
    if (c === ',') { afterComma = true; lastSig = c; continue; }
    if (afterComma) {
      const m = JS_IDENT_AT_START.exec(text.slice(i));
      if (m) {
        // Horizontal whitespace only, and no `m` flag: with it, `^` matched after the file's
        // last newline and `$` there too, so EVERY name passed — `number` in
        // `new Map<string, number>()` became an exported declarator.
        if (/^[^\S\n]*(?:[=,;:]|\n|$)/.test(text.slice(i + m[0].length))) names.push(m[0]);
        i += m[0].length - 1;
        lastSig = 'x';
      } else lastSig = c;
      afterComma = false;
      continue;
    }
    lastSig = c;
    afterComma = false;
  }
  return names;
}

export function parseJSExports(content: string): ExportInfo[] {
  const exports: ExportInfo[] = [];

  // Blank comments with same-length whitespace (newlines kept) so `match.index`
  // offsets and `getLineNumber(content, …)` agree with the original file — the
  // `parseHtmlAssetImports` discipline. Stripping comments outright would shift
  // every recorded export line upward past a block-comment header.
  const cleanContent = content
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/\/\/.*$/gm, (m) => ' '.repeat(m.length));

  let match: RegExpExecArray | null;

  // export default — tolerate the `async` modifier and a generator `*` so
  // `export default async function foo` captures `foo` (not `async`), and skip
  // `abstract` before a default class.
  const defaultExportRegex =
    new RegExp(`export\\s+default\\s+(?:(?:async\\s+)?(?:abstract\\s+)?(class|function)\\s*\\*?\\s*(${JS_IDENT})|(${JS_IDENT}))`, 'gu');
  while ((match = defaultExportRegex.exec(cleanContent)) !== null) {
    const kind = match[1] as 'class' | 'function' | undefined;
    const name = match[2] || match[3] || 'default';
    exports.push({
      name,
      isDefault: true,
      isType: false,
      isReExport: false,
      kind: kind || 'unknown',
      line: getLineNumber(content, match.index),
    });
  }

  // export { X, Y } or export { X } from 'module'
  // Brace-excluded for the same reason as namedImportRegex above (and, like it,
  // deliberately NOT length-bounded).
  // `export type { X }` and `export type { X } from '…'` are exports too. Requiring `export {`
  // read a type-only re-export as no export at all, so a type moved behind a barrel looked
  // removed from the surface.
  const namedExportRegex = /export\s+(type\s+)?\{([^{}]+)\}(?:\s+from\s+['"]([^'"]+)['"])?/g;
  while ((match = namedExportRegex.exec(cleanContent)) !== null) {
    const names = parseNamedImports(match[2]);
    const reExportSource = match[3];
    const typeOnlyClause = !!match[1];
    for (const name of names) {
      exports.push({
        name,
        isDefault: false,
        isType: typeOnlyClause,
        isReExport: !!reExportSource,
        reExportSource,
        kind: 'unknown',
        line: getLineNumber(content, match.index),
      });
    }
  }

  // export const/let/var — but NOT `export const enum X` (a TS const-enum,
  // recovered with its real name by the enum regex below).
  //
  // ONE statement may declare several names (`export const f = …, g = …;`). Taking only the
  // first left every later declarator out of the export set, and the public-surface face gates
  // membership on that set: a removed parameter on `g` — or `g` deleted outright — was reported
  // nowhere at all. The declarator list is read after the first name, up to the `;` or the end
  // of the line, and only names that follow a `,` at the outer level are taken.
  // `declare` may stand between `export` and the keyword. Without it an ambient declaration
  // file's ENTIRE surface read as empty, and the public-surface face gates membership on this
  // set — so a break on any of those names, or the name deleted outright, was reported nowhere.
  // `$` is a legal identifier character in JavaScript (`$fetch`, `$store`), and `\w` excludes
  // it: such an export was read as no export at all, so removing one read as no change.
  const varExportRegex = new RegExp(`export\\s+(?:declare\\s+)?(?:const|let|var)\\s+(?!enum\\b)(${JS_IDENT})`, 'gu');
  while ((match = varExportRegex.exec(cleanContent)) !== null) {
    const line = getLineNumber(content, match.index);
    for (const name of [match[1], ...siblingDeclarators(cleanContent, match.index + match[0].length)]) {
      exports.push({ name, isDefault: false, isType: false, isReExport: false, kind: 'variable', line });
    }
  }

  // export function — tolerate `async` and a generator `*` so
  // `export async function`, `export function* gen`, and
  // `export async function* agen` are not silently dropped.
  const funcExportRegex = new RegExp(`export\\s+(?:declare\\s+)?(?:async\\s+)?function\\s*\\*?\\s*(${JS_IDENT})`, 'gu');
  while ((match = funcExportRegex.exec(cleanContent)) !== null) {
    exports.push({
      name: match[1],
      isDefault: false,
      isType: false,
      isReExport: false,
      kind: 'function',
      line: getLineNumber(content, match.index),
    });
  }

  // export class — tolerate the `abstract` modifier.
  const classExportRegex = new RegExp(`export\\s+(?:declare\\s+)?(?:abstract\\s+)?class\\s+(${JS_IDENT})`, 'gu');
  while ((match = classExportRegex.exec(cleanContent)) !== null) {
    exports.push({
      name: match[1],
      isDefault: false,
      isType: false,
      isReExport: false,
      kind: 'class',
      line: getLineNumber(content, match.index),
    });
  }

  // export type
  const typeExportRegex = new RegExp(`export\\s+(?:declare\\s+)?type\\s+(${JS_IDENT})`, 'gu');
  while ((match = typeExportRegex.exec(cleanContent)) !== null) {
    exports.push({
      name: match[1],
      isDefault: false,
      isType: true,
      isReExport: false,
      kind: 'type',
      line: getLineNumber(content, match.index),
    });
  }

  // export interface
  const interfaceExportRegex = new RegExp(`export\\s+(?:declare\\s+)?interface\\s+(${JS_IDENT})`, 'gu');
  while ((match = interfaceExportRegex.exec(cleanContent)) !== null) {
    exports.push({
      name: match[1],
      isDefault: false,
      isType: true,
      isReExport: false,
      kind: 'interface',
      line: getLineNumber(content, match.index),
    });
  }

  // export enum — tolerate `declare` and `const` (a TS const-enum) so the real
  // enum name is captured instead of the bare `enum` glitch.
  const enumExportRegex = new RegExp(`export\\s+(?:declare\\s+)?(?:const\\s+)?enum\\s+(${JS_IDENT})`, 'gu');
  while ((match = enumExportRegex.exec(cleanContent)) !== null) {
    exports.push({
      name: match[1],
      isDefault: false,
      isType: false,
      isReExport: false,
      kind: 'enum',
      line: getLineNumber(content, match.index),
    });
  }

  // export * from 'module'
  const reExportAllRegex = new RegExp(`export\\s+\\*\\s+(?:as\\s+(${JS_IDENT})\\s+)?from\\s+['"]([^'"]+)['"]`, 'gu');
  while ((match = reExportAllRegex.exec(cleanContent)) !== null) {
    exports.push({
      name: match[1] || '*',
      isDefault: false,
      isType: false,
      isReExport: true,
      reExportSource: match[2],
      kind: 'unknown',
      line: getLineNumber(content, match.index),
    });
  }

  // module.exports
  const moduleExportsRegex = new RegExp(`module\\.exports\\s*=\\s*(${JS_IDENT})`, 'gu');
  while ((match = moduleExportsRegex.exec(cleanContent)) !== null) {
    exports.push({
      name: match[1],
      isDefault: true,
      isType: false,
      isReExport: false,
      kind: 'unknown',
      line: getLineNumber(content, match.index),
    });
  }

  // exports.X
  const exportsRegex = new RegExp(`exports\\.(${JS_IDENT})\\s*=`, 'gu');
  while ((match = exportsRegex.exec(cleanContent)) !== null) {
    exports.push({
      name: match[1],
      isDefault: false,
      isType: false,
      isReExport: false,
      kind: 'unknown',
      line: getLineNumber(content, match.index),
    });
  }

  return exports;
}

// ============================================================================
// PYTHON PARSER
// ============================================================================

const PYTHON_BUILTINS = new Set([
  // stdlib modules (Python 3)
  'abc', 'argparse', 'ast', 'asyncio', 'base64', 'builtins', 'cgi', 'cmath',
  'cmd', 'code', 'codecs', 'collections', 'concurrent', 'configparser',
  'contextlib', 'copy', 'csv', 'dataclasses', 'datetime', 'decimal',
  'difflib', 'dis', 'email', 'enum', 'errno', 'fileinput', 'fnmatch',
  'fractions', 'ftplib', 'functools', 'gc', 'getpass', 'gettext', 'glob',
  'gzip', 'hashlib', 'heapq', 'hmac', 'html', 'http', 'imaplib', 'importlib',
  'inspect', 'io', 'ipaddress', 'itertools', 'json', 'keyword', 'linecache',
  'locale', 'logging', 'lzma', 'math', 'mimetypes', 'multiprocessing',
  'numbers', 'operator', 'os', 'pathlib', 'pickle', 'platform', 'pprint',
  'queue', 'random', 're', 'shlex', 'shutil', 'signal', 'smtplib', 'socket',
  'socketserver', 'sqlite3', 'ssl', 'stat', 'statistics', 'string',
  'struct', 'subprocess', 'sys', 'tarfile', 'tempfile', 'textwrap',
  'threading', 'time', 'timeit', 'tkinter', 'token', 'tokenize', 'traceback',
  'types', 'typing', 'unicodedata', 'unittest', 'urllib', 'uuid', 'warnings',
  'weakref', 'xml', 'xmlrpc', 'zipfile', 'zipimport', 'zlib',
  '__future__',
]);

/**
 * Parse imports from Python content
 */
export function parsePythonImports(content: string): ImportInfo[] {
  const imports: ImportInfo[] = [];

  // Blank line comments (same length, newlines kept) and collapse ONLY multi-line
  // `from X import ( … )` blocks onto the `from` line, relocating the newlines the
  // collapse consumes to trailing blank lines so total line count — and every
  // recorded import line — matches the original source. A multi-line import is
  // attributed to its first (the `from`) line. Parenthesized spans that are NOT
  // import lists (e.g. a multi-line call) are left untouched, so they cannot shift
  // the line numbers of imports below them. Because the collapse is not
  // length-preserving, line numbers below are read from `cleanContent`, whose
  // newline positions stay line-aligned with the original.
  const cleanContent = content
    .replace(/#.*$/gm, (m) => ' '.repeat(m.length))
    .replace(
      /^([ \t]*from\s+[\w.]+\s+import\s*)\(([\s\S]*?)\)/gm,
      (whole, prefix, inner) => {
        // Linear string ops, not `inner.replace(/\s*\n\s*/g, ', ')`. `inner` is the
        // whole parenthesised import list and is unbounded, and that regex is quadratic
        // on a whitespace run containing no newline: the leading `\s*` eats the run,
        // fails on `\n`, and backs off one character at a time — from every offset.
        // Measured on the real `parsePythonImports` with `from a import (<N spaces>)`:
        // 9.1 s at 50 KB, 129 s at 200 KB.
        //
        // The one difference is that this DROPS leading/trailing empty segments
        // (`"\n a \n b \n"` → `"a, b"`, where the regex gave `", a, b, "`) and trims a
        // segment's own outer whitespace. Both are invisible: the result is re-split on
        // `,` and `trim()`ed below, so those segments were discarded downstream anyway.
        const joined = prefix + inner.split('\n').map((s: string) => s.trim()).filter(Boolean).join(', ');
        const consumedNewlines = (whole.match(/\n/g) ?? []).length;
        return joined + '\n'.repeat(consumedNewlines);
      },
    );

  let match: RegExpExecArray | null;

  // import X or import X, Y or import X.Y.Z. Allow leading indentation so
  // function-level / deferred imports (common in Python to break import cycles or
  // lazy-load) are captured, not just module-top-level ones.
  const importRegex = /^[ \t]*import[ \t]+([^\n\r]+)$/gm;
  while ((match = importRegex.exec(cleanContent)) !== null) {
    const modules = match[1].split(',').map(m => m.trim()).filter(Boolean);
    for (const mod of modules) {
      const source = mod.split(AS_SEPARATOR)[0].trim();
      imports.push({
        source,
        isRelative: source.startsWith('.'),
        isPackage: !source.startsWith('.'),
        isBuiltin: PYTHON_BUILTINS.has(source.split('.')[0]),
        importedNames: [mod.includes(' as ') ? mod.split(AS_SEPARATOR)[1].trim() : source.split('.').pop()!],
        isTopLevel: !/^[ \t]/.test(match[0]),
        hasDefault: false,
        hasNamespace: true,
        isTypeOnly: false,
        isDynamic: false,
        line: getLineNumber(cleanContent, match.index),
      });
    }
  }

  // from X import Y or from X import Y, Z (including multi-line after collapsing).
  // Allow leading indentation so function-level / deferred relative imports are
  // captured (e.g. `    from .compare import compare` inside a function body).
  const fromImportRegex = /^[ \t]*from\s+([\w.]+)\s+import\s+(.+)$/gm;
  while ((match = fromImportRegex.exec(cleanContent)) !== null) {
    const source = match[1];
    const importsPart = match[2].trim().replace(/[()]/g, '');

    if (importsPart === '*') {
      imports.push({
        source,
        isRelative: source.startsWith('.'),
        isPackage: !source.startsWith('.'),
        isBuiltin: PYTHON_BUILTINS.has(source.split('.')[0]),
        importedNames: ['*'],
        isTopLevel: !/^[ \t]/.test(match[0]),
        hasDefault: false,
        hasNamespace: true,
        isTypeOnly: false,
        isDynamic: false,
        line: getLineNumber(cleanContent, match.index),
      });
    } else {
      const parts = importsPart.split(',');
      const names = parts.map(n => {
        const trimmed = n.trim();
        return trimmed.includes(' as ') ? trimmed.split(AS_SEPARATOR)[1].trim() : trimmed;
      }).filter(Boolean);

      imports.push({
        source,
        isRelative: source.startsWith('.'),
        isPackage: !source.startsWith('.'),
        isBuiltin: PYTHON_BUILTINS.has(source.split('.')[0]),
        importedNames: names,
        importedSourceNames: parts.map(n => n.trim().split(AS_SEPARATOR)[0]?.trim()).filter(Boolean),
        isTopLevel: !/^[ \t]/.test(match[0]),
        hasDefault: false,
        hasNamespace: false,
        isTypeOnly: false,
        isDynamic: false,
        line: getLineNumber(cleanContent, match.index),
      });
    }
  }

  return imports;
}

/**
 * Parse exports from Python content (module-level definitions)
 */
function parsePythonExports(content: string): ExportInfo[] {
  const exports: ExportInfo[] = [];

  // Remove comments
  const cleanContent = content.replace(/#.*$/gm, '');

  let match: RegExpExecArray | null;

  // Check for __all__ definition
  const allMatch = cleanContent.match(/__all__\s*=\s*\[([^\]]+)\]/);
  if (allMatch) {
    const names = allMatch[1].match(/['"](\w+)['"]/g);
    if (names) {
      for (const name of names) {
        const cleanName = name.replace(/['"]/g, '');
        exports.push({
          name: cleanName,
          isDefault: false,
          isType: false,
          isReExport: false,
          kind: 'unknown',
          line: getLineNumber(content, allMatch.index ?? 0),
        });
      }
    }
  }

  // Class definitions at module level (no indentation)
  const classRegex = /^class\s+(\w+)/gm;
  while ((match = classRegex.exec(cleanContent)) !== null) {
    exports.push({
      name: match[1],
      isDefault: false,
      isType: false,
      isReExport: false,
      kind: 'class',
      line: getLineNumber(content, match.index),
    });
  }

  // Function definitions at module level (no indentation)
  const funcRegex = /^def\s+(\w+)/gm;
  while ((match = funcRegex.exec(cleanContent)) !== null) {
    // Skip private functions
    if (!match[1].startsWith('_')) {
      exports.push({
        name: match[1],
        isDefault: false,
        isType: false,
        isReExport: false,
        kind: 'function',
        line: getLineNumber(content, match.index),
      });
    }
  }

  // Module-level variables (UPPER_CASE constants)
  const constRegex = /^([A-Z][A-Z0-9_]*)\s*=/gm;
  while ((match = constRegex.exec(cleanContent)) !== null) {
    exports.push({
      name: match[1],
      isDefault: false,
      isType: false,
      isReExport: false,
      kind: 'variable',
      line: getLineNumber(content, match.index),
    });
  }

  return exports;
}

// ============================================================================
// JAVA PARSER
// ============================================================================

/** Package prefixes considered JDK/standard-library imports (not project code) */
const JAVA_BUILTIN_PREFIXES = [
  'java.',
  'javax.',
  'jakarta.',
  'sun.',
  'com.sun.',
  'jdk.',
  'org.w3c.',
  'org.xml.',
];

function isJavaBuiltin(source: string): boolean {
  return JAVA_BUILTIN_PREFIXES.some(p => source.startsWith(p));
}

/**
 * Extract the package declaration from Java source content.
 * Returns undefined for files without a package declaration (default package).
 */
export function parseJavaPackage(content: string): string | undefined {
  // Strip block comments so we don't match inside them.
  const clean = blankCommentsPreservingLayout(content);
  const match = clean.match(/^[ \t]*package\b\s+([\w.]+)\s*;/m);
  return match ? match[1] : undefined;
}

/**
 * Parse imports from Java source content.
 *
 * Handles:
 *   import com.foo.Bar;
 *   import com.foo.*;                 (wildcard — hasNamespace=true)
 *   import static com.foo.Bar.baz;    (static member import — class is com.foo.Bar)
 *   import static com.foo.Bar.*;      (static wildcard — class is com.foo.Bar)
 */
function parseJavaImports(content: string): ImportInfo[] {
  const imports: ImportInfo[] = [];

  // Blank comments with same-length whitespace (newlines kept) so recorded
  // import lines match the original file (the `parseHtmlAssetImports` discipline).
  const clean = blankCommentsPreservingLayout(content);

  // `^[ \t]*` (not `^\s*`) so a preceding blank line's newline is not consumed
  // into the match — that would report the import one line early.
  const importRegex = /^[ \t]*import\s+(static\s+)?([\w.]+(?:\.\*)?)\s*;/gm;
  let match: RegExpExecArray | null;
  while ((match = importRegex.exec(clean)) !== null) {
    const isStatic = !!match[1];
    let source = match[2];
    const isWildcard = source.endsWith('.*');

    // For `import static com.foo.Bar.baz;` the member `baz` is not a class —
    // the class we want to link to is `com.foo.Bar`. Strip the trailing
    // lowercase identifier (Java convention: classes start uppercase).
    if (isStatic && !isWildcard) {
      const lastDot = source.lastIndexOf('.');
      if (lastDot > 0) {
        const last = source.slice(lastDot + 1);
        if (/^[a-z_$]/.test(last)) {
          source = source.slice(0, lastDot);
        }
      }
    }

    // For `import static com.foo.Bar.*;` strip the `.*` — we still want to
    // resolve `com.foo.Bar` (the class), not `com.foo` (the package).
    if (isStatic && isWildcard) {
      source = source.slice(0, -2);
    }

    const cleanSource = isWildcard && !isStatic ? source.slice(0, -2) : source;
    const isBuiltin = isJavaBuiltin(cleanSource);
    const displayName = isWildcard && !isStatic
      ? '*'
      : cleanSource.slice(cleanSource.lastIndexOf('.') + 1);

    imports.push({
      source,
      isRelative: false,
      isPackage: !isBuiltin,
      isBuiltin,
      importedNames: [displayName],
      hasDefault: false,
      hasNamespace: isWildcard && !isStatic,
      isTypeOnly: false,
      isDynamic: false,
      line: getLineNumber(content, match.index),
    });
  }

  return imports;
}

/**
 * Parse exports from Java source content.
 *
 * "Exports" in Java are public top-level types: classes, interfaces,
 * enums, records, and annotations. Also includes public static methods
 * and public fields on those types since downstream mapping uses
 * function-level exports to connect requirements to code.
 */
export function parseJavaExports(content: string): ExportInfo[] {
  const exports: ExportInfo[] = [];

  // Blank comments with same-length whitespace (newlines kept) so recorded
  // export lines match the original file (the `parseHtmlAssetImports` discipline).
  const clean = blankCommentsPreservingLayout(content);

  let match: RegExpExecArray | null;

  // public class|interface|enum|record|@interface Name
  const typeRegex =
    /\bpublic\s+(?:static\s+|final\s+|abstract\s+|sealed\s+|non-sealed\s+)*(class|interface|enum|record|@interface)\s+(\w+)/g;
  while ((match = typeRegex.exec(clean)) !== null) {
    const keyword = match[1];
    const name = match[2];
    const kind: ExportInfo['kind'] =
      keyword === 'interface' || keyword === '@interface' ? 'interface'
      : keyword === 'enum' ? 'enum'
      : 'class';
    exports.push({
      name,
      isDefault: false,
      isType: false,
      isReExport: false,
      kind,
      line: getLineNumber(content, match.index),
    });
  }

  // Public methods are scanned with one monotonic cursor. This avoids retrying an
  // unterminated declaration suffix from every `public` token and accepts valid
  // return types without an arbitrary whitespace-token cap.
  for (const method of scanJavaMethodDeclarations(clean)) {
    exports.push({
      name: method.name,
      isDefault: false,
      isType: false,
      isReExport: false,
      kind: 'function',
      line: getLineNumber(content, method.start),
    });
  }

  return exports;
}

// ============================================================================
// KOTLIN PARSER (change: add-kotlin-file-dependency-and-exports)
// ============================================================================

/** Package prefixes that are the JDK or the Kotlin standard library, never project code. */
const KOTLIN_BUILTIN_PREFIXES = [...JAVA_BUILTIN_PREFIXES, 'kotlin.'];

function isKotlinBuiltin(fqn: string): boolean {
  return KOTLIN_DEFAULT_IMPORT_PACKAGES.includes(fqn) || KOTLIN_BUILTIN_PREFIXES.some(p => `${fqn}.`.startsWith(p));
}

/** The declared package of a Kotlin file; the empty string for the root package. */
export function parseKotlinPackage(content: string): string {
  return scanKotlinFile(content).packageName;
}

/**
 * Imports of a Kotlin file: plain, aliased, and wildcard. `source` is the fully qualified name
 * (the package for a wildcard import). An import from a default-import package, the JDK, or the
 * Kotlin standard library is marked built-in.
 */
export function parseKotlinImports(content: string): ImportInfo[] {
  const imports: ImportInfo[] = [];
  let cursor = 0;
  for (const imp of scanKotlinFile(content).imports) {
    const at = content.indexOf(imp.fqn.split('.')[0], content.indexOf('import', cursor));
    cursor = at < 0 ? cursor : at;
    const isBuiltin = isKotlinBuiltin(imp.fqn);
    const name = imp.fqn.slice(imp.fqn.lastIndexOf('.') + 1);
    imports.push({
      source: imp.fqn,
      isRelative: false,
      isPackage: !isBuiltin,
      isBuiltin,
      importedNames: [imp.wildcard ? '*' : imp.alias ?? name],
      ...(imp.alias && !imp.wildcard ? { importedSourceNames: [name] } : {}),
      hasDefault: false,
      hasNamespace: imp.wildcard,
      isTypeOnly: false,
      isDynamic: false,
      line: getLineNumber(content, Math.max(0, cursor)),
    });
  }
  return imports;
}

/**
 * Exports of a Kotlin file: its package-level declarations, by declared visibility. `public` (the
 * default) is exported; `internal` is exported with the `internal` tag; `private` is not listed.
 * Members of a class are not listed: a file imports the class, not the member.
 */
export function parseKotlinExports(content: string): ExportInfo[] {
  const exports: ExportInfo[] = [];
  for (const d of scanKotlinFile(content).declarations) {
    if (d.modifiers.includes('private')) continue;
    const kind: ExportInfo['kind'] =
      d.kind === 'function' ? 'function'
        : d.kind === 'property' ? 'variable'
          : d.kind === 'interface' ? 'interface'
            : d.kind === 'enum' ? 'enum'
              : d.kind === 'typealias' ? 'type'
                : 'class';
    exports.push({
      name: d.name,
      isDefault: false,
      isType: d.kind === 'interface' || d.kind === 'typealias',
      isReExport: false,
      kind,
      line: getLineNumber(content, d.offset),
      ...(d.modifiers.includes('internal') ? { visibility: 'internal' as const } : {}),
    });
  }
  return exports;
}

/** Identifiers used in Kotlin code (comments and string text excluded). */
function kotlinUsedNames(content: string): Set<string> {
  const names = new Set<string>();
  for (const m of kotlinCodeMask(content).matchAll(/[A-Za-z_][A-Za-z0-9_]*/g)) names.add(m[0]);
  return names;
}

/** Package-level names of a Kotlin file that another file can import. */
function kotlinJvmFacts(filePath: string, content: string): JvmFileFacts {
  const header = scanKotlinFile(content);
  const visible = header.declarations.filter(d => !d.modifiers.includes('private'));
  return { package: header.packageName, declares: [...new Set(visible.map(d => d.name))] };
}

/** Top-level type names of a Java file. */
function javaJvmFacts(content: string, javaPackage: string | undefined): JvmFileFacts {
  const clean = blankCommentsPreservingLayout(content);
  const declares = new Set<string>();
  for (const m of clean.matchAll(/\b(?:class|interface|enum|record|@interface)[ \t]+([A-Za-z_$][\w$]*)/g)) declares.add(m[1]);
  return { package: javaPackage ?? '', declares: [...declares] };
}

// ── The shared JVM package index ────────────────────────────────────────────

/**
 * `package → declared name → files`, over every Kotlin and Java file of the analysis. An import
 * resolves through this index, never through the directory layout: Kotlin does not require a
 * directory to match its package, and one file can declare many types.
 */
export interface JvmPackageIndex {
  byPackage: Map<string, Map<string, Set<string>>>;
}

export function buildJvmPackageIndex(files: Iterable<{ file: string; jvm: JvmFileFacts | undefined }>): JvmPackageIndex {
  const byPackage = new Map<string, Map<string, Set<string>>>();
  for (const { file, jvm } of files) {
    if (!jvm) continue;
    let names = byPackage.get(jvm.package);
    if (!names) { names = new Map(); byPackage.set(jvm.package, names); }
    for (const name of jvm.declares) {
      const set = names.get(name);
      if (set) set.add(file); else names.set(name, new Set([file]));
    }
  }
  return { byPackage };
}

export type JvmImportReceipt = 'wildcard-unresolved' | 'ambiguous';

/**
 * The repository files a JVM import reaches. An import of a type, a top-level function or
 * property, a nested type, or an object member resolves to the file that declares the top-level
 * owner. A wildcard import reaches each file of the package that declares a name `usedNames`
 * contains. A name declared in more than one file reaches nothing and is `ambiguous`.
 */
export function resolveJvmImport(
  index: JvmPackageIndex,
  imp: Pick<ImportInfo, 'source' | 'hasNamespace'>,
  usedNames: ReadonlySet<string> | undefined,
): { targets: string[]; receipt?: JvmImportReceipt } {
  const source = imp.source.replace(/\.\*$/, '');
  if (imp.hasNamespace) {
    const names = index.byPackage.get(source);
    if (!names) return { targets: [] }; // not a package of this repository: a library
    const targets = new Set<string>();
    let ambiguous = false;
    for (const [name, files] of names) {
      if (!usedNames?.has(name)) continue;
      if (files.size === 1) targets.add(files.values().next().value!);
      else ambiguous = true;
    }
    if (targets.size > 0) return { targets: [...targets].sort() };
    return { targets: [], receipt: ambiguous ? 'ambiguous' : 'wildcard-unresolved' };
  }
  // `a.b.C`, then `a.b.C.Inner` / `a.b.Obj.member` through progressively shorter owners.
  const parts = source.split('.');
  for (let cut = parts.length - 1; cut >= 0; cut--) {
    const files = index.byPackage.get(parts.slice(0, cut).join('.'))?.get(parts[cut]);
    if (!files) continue;
    return files.size === 1 ? { targets: [files.values().next().value!] } : { targets: [], receipt: 'ambiguous' };
  }
  return { targets: [] };
}

// ============================================================================
// IMPORT RESOLUTION
// ============================================================================

/**
 * Resolve a relative import to an absolute file path
 */
export async function resolveImport(
  importSource: string,
  fromFile: string,
  options: ResolveOptions
): Promise<string | null> {
  const fromExt = extname(fromFile).toLowerCase();
  const isPython = fromExt === '.py' || fromExt === '.pyw';
  const isJava = fromExt === '.java';

  // Java imports are always absolute class FQNs (com.foo.Bar), never relative.
  // Resolve them against the computed source root (dir minus packagePath).
  if (isJava) {
    return resolveJavaImport(importSource, fromFile, options);
  }

  // For non-Python files, external packages can never resolve to a local file.
  // For Python files we must NOT bail out here: `from services.retriever import X`
  // looks like a package import but may well be a local module under rootDir.
  if (!isRelativeImport(importSource) && !isPython) {
    return null;
  }

  const fromDir = dirname(fromFile);

  // Default extensions depend on the source file type
  const extensions = options.extensions ?? (
    isPython
      ? ['.py', '.pyw']
      : ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs']
  );

  // Python relative imports use dot-prefix notation:
  //   from .utils import foo   → source = ".utils"   → resolve as "./utils"
  //   from ..models import X   → source = "..models"  → resolve as "../models"
  //   from ...pkg import Y     → source = "...pkg"    → resolve as "../../pkg"
  // N dots = (N-1) levels up from fromDir. Also handles dotted paths: .db.models → ./db/models
  let normalizedSource = importSource;
  if (isPython && importSource.startsWith('.')) {
    let dots = 0;
    while (dots < importSource.length && importSource[dots] === '.') dots++;
    const rest = importSource.slice(dots).replace(/\./g, '/');
    // dots=1 → './', dots=2 → '../', dots=3 → '../../', etc.
    const prefix = dots === 1 ? './' : '../'.repeat(dots - 1);
    normalizedSource = rest ? prefix + rest : prefix.replace(/\/$/, '') || '.';
  } else if (isPython && !importSource.startsWith('.')) {
    // Absolute-style intra-project import: "services.retriever" or "services.retriever.utils"
    // Convert dotted module path to a filesystem path relative to rootDir.
    // e.g. "services.retriever" → "<rootDir>/services/retriever.py"
    normalizedSource = './' + importSource.replace(/\./g, '/');
  }

  // For Python absolute imports resolve from rootDir, not fromDir,
  // because Python's module system uses sys.path (typically the project root).
  // Fall back to fromDir if baseDir is empty to avoid resolving against cwd.
  const resolveBase = (isPython && !importSource.startsWith('.'))
    ? (options.baseDir || fromDir)
    : fromDir;

  const basePath = resolve(resolveBase, normalizedSource);

  // Strip any existing extension from the import source.
  // This handles the TypeScript NodeNext convention where imports are written
  // as `./foo.js` but the actual file on disk is `./foo.ts`.
  // Without this, we'd try `foo.js.ts`, `foo.js.tsx`, etc. and find nothing.
  const existingExt = extname(basePath); // e.g. ".js", ".ts", ""
  const baseWithoutExt = existingExt
    ? basePath.slice(0, -existingExt.length)
    : basePath;

  // Build candidate list (order matters: most specific first):
  // 1. Exact path as-is (the import may already point to the real file)
  // 2. Strip the extension, try every known extension (handles .js -> .ts)
  // 3. Directory index files (handles `./components` -> `./components/index.ts`)
  // 4. Python packages: module/__init__.py
  const candidates: string[] = [
    basePath,
    ...extensions.map(ext => baseWithoutExt + ext),
    ...extensions.map(ext => join(basePath, `index${ext}`)),
    ...extensions.map(ext => join(baseWithoutExt, `index${ext}`)),
    ...(isPython ? extensions.map(ext => join(basePath, `__init__${ext}`)) : []),
  ];

  // Deduplicate while preserving order
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    try {
      if (options.isFile ? await options.isFile(candidate) : (await stat(candidate)).isFile()) return candidate;
    } catch {
      // Not found, try next
    }
  }

  return null;
}

/**
 * Resolve a Java import (fully-qualified class name) to an absolute file path.
 *
 * Java imports are always absolute: `import com.example.foo.Bar;`
 * To find `com/example/foo/Bar.java`, we compute the "source root" by
 * stripping the file's package path from its directory. E.g. for
 *   /repo/src/main/java/com/example/service/UserService.java
 *   package com.example.service;
 * the source root is /repo/src/main/java.
 *
 * If the package declaration is missing or doesn't match the directory
 * structure, fall back to walking the file's ancestors looking for a
 * conventional source root (src/main/java, src/test/java, src, app).
 */
async function resolveJavaImport(
  importSource: string,
  fromFile: string,
  options: ResolveOptions
): Promise<string | null> {
  if (isJavaBuiltin(importSource)) return null;
  // Wildcard non-static import (`import com.foo.*;`) cannot be resolved to a
  // specific file.
  if (importSource.endsWith('.*')) return null;

  const fromDir = dirname(fromFile);
  const candidateRoots: string[] = [];

  // Primary strategy: strip the package path from fromDir.
  if (options.sourcePackage) {
    const pkgPath = options.sourcePackage.replace(/\./g, '/');
    // Normalize separators for comparison (Windows may have backslashes).
    const normalizedDir = fromDir.replace(/\\/g, '/');
    if (normalizedDir.endsWith('/' + pkgPath)) {
      candidateRoots.push(fromDir.slice(0, fromDir.length - pkgPath.length - 1));
    } else if (normalizedDir === pkgPath || normalizedDir.endsWith(pkgPath)) {
      candidateRoots.push(fromDir.slice(0, fromDir.length - pkgPath.length));
    }
  }

  // Fallback: walk up the directory tree looking for conventional Java source
  // roots. Covers default-package files and inconsistent package declarations.
  const conventional = ['src/main/java', 'src/test/java', 'src/main/kotlin', 'src/test/kotlin', 'src', 'app'];
  for (const marker of conventional) {
    const normalizedFrom = fromFile.replace(/\\/g, '/');
    const idx = normalizedFrom.lastIndexOf('/' + marker + '/');
    if (idx >= 0) {
      candidateRoots.push(fromFile.slice(0, idx + 1 + marker.length));
    }
  }

  // Last resort: baseDir (project root).
  if (options.baseDir) {
    candidateRoots.push(options.baseDir);
  }

  // Deduplicate while preserving order.
  const seen = new Set<string>();
  const relPath = importSource.replace(/\./g, '/') + '.java';
  for (const root of candidateRoots) {
    if (!root || seen.has(root)) continue;
    seen.add(root);
    const candidate = join(root, relPath);
    try {
      if ((await stat(candidate)).isFile()) return candidate;
    } catch {
      // try next root
    }
  }

  return null;
}

// ============================================================================
// MAIN PARSER CLASS
// ============================================================================

/**
 * Import/Export Parser
 */
// ============================================================================
// HTML ASSET IMPORTS (decision b555b680)
// ============================================================================

// `<script ... src="…">` — any inline-referenced external script is a file dep.
const HTML_SCRIPT_SRC_RE = /<script\b[^>]*?\bsrc\s*=\s*["']([^"']+)["'][^>]*>/gi;
// `<link …>` — filtered to rel=stylesheet below (rel/href order varies).
const HTML_LINK_RE = /<link\b([^>]*)>/gi;

/**
 * Normalize an HTML asset href into a document-relative import source, or null
 * when it should not produce a dependency edge. Absolute URLs (`http(s)://`,
 * protocol-relative `//`), `data:`/`mailto:`/`tel:`/`javascript:` URIs, `#`
 * anchors, root-absolute `/…` (web-root — out of scope), and empty refs are
 * dropped. Query strings and fragments are stripped, and a bare `app.js` is
 * prefixed `./` so it is treated as relative by isRelativeImport / resolveImport.
 */
function normalizeAssetHref(href: string): string | null {
  const trimmed = href.trim();
  if (!trimmed) return null;
  if (/^(?:[a-z][a-z0-9+.-]*:)?\/\//i.test(trimmed)) return null; // http(s):// or //
  if (/^(?:data|mailto|tel|javascript):/i.test(trimmed)) return null;
  if (trimmed.startsWith('#')) return null;
  const clean = trimmed.split(/[?#]/)[0];
  if (!clean) return null;
  if (clean.startsWith('/')) return null; // root-absolute assumes a web root — out of scope
  return clean.startsWith('.') ? clean : './' + clean;
}

function assetImport(source: string, line: number, assetKind: 'script' | 'stylesheet'): ImportInfo {
  return {
    source,
    isRelative: true,
    isPackage: false,
    isBuiltin: false,
    importedNames: [],
    hasDefault: false,
    hasNamespace: false,
    isTypeOnly: false,
    isDynamic: false,
    line,
    assetKind,
  };
}

/**
 * Extract local asset references from an HTML file as ImportInfo entries:
 * `<script src=…>` (script) and `<link rel="stylesheet" href=…>` (stylesheet).
 * External/CDN URLs and non-stylesheet links are excluded. The existing
 * dependency-graph edge machinery resolves these against the document directory.
 */
export function parseHtmlAssetImports(content: string): ImportInfo[] {
  const out: ImportInfo[] = [];
  // Blank out HTML comments so commented-out <script>/<link> tags don't produce
  // phantom edges. Same-length whitespace (newlines kept) preserves line numbers.
  const scan = content.replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, ' '));
  const lineAt = (idx: number): number => scan.slice(0, idx).split('\n').length;

  HTML_SCRIPT_SRC_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = HTML_SCRIPT_SRC_RE.exec(scan)) !== null) {
    const src = normalizeAssetHref(m[1]);
    if (src) out.push(assetImport(src, lineAt(m.index), 'script'));
  }

  HTML_LINK_RE.lastIndex = 0;
  while ((m = HTML_LINK_RE.exec(scan)) !== null) {
    const attrs = m[1];
    // rel attribute anchored on a left boundary (so `data-rel` does not match)
    // and order-independent over multi-token rel (`preload stylesheet`).
    if (!/(?:^|\s)rel\s*=\s*["']?[^"'>]*\bstylesheet\b/i.test(attrs)) continue;
    const hrefM = /(?:^|\s)href\s*=\s*["']([^"']+)["']/i.exec(attrs);
    if (!hrefM) continue;
    const href = normalizeAssetHref(hrefM[1]);
    if (href) out.push(assetImport(href, lineAt(m.index), 'stylesheet'));
  }

  return out;
}

/**
 * Whether `parseContent` extracts EXPORTS for this file (change: ground-generated-specs-in-the-graph).
 * Derived from the same extension dispatch, so a consumer that reads the export inventory can tell
 * "this file exports nothing by that name" from "exports are never extracted for this language".
 */
export function extractsExports(filePath: string): boolean {
  const type = importParserFileType(filePath);
  return type === 'ts' || type === 'js' || type === 'python' || type === 'java' || type === 'kotlin';
}

/**
 * Whether `parseContent` extracts NAMED IMPORTS for this file, so the dependency graph can say which
 * other files import a symbol of it. For any other language "no file imports it by name" is not
 * evidence: nothing was looked for. Same set as {@link extractsExports}; HTML imports name assets.
 * Go is not in it: its imports are read, but a file uses the names of its own package with no import.
 */
export function extractsImports(filePath: string): boolean {
  return extractsExports(filePath);
}

/**
 * Whether the dependency graph reads this file's import statements at all (issue #961). When it does
 * not, an empty list says nothing about the file.
 */
export function readsImportStatements(filePath: string): boolean {
  return importParserFileType(filePath) !== 'unknown';
}

/** The parser's extension dispatch — the one definition `parseContent` and `extractsExports` share. */
function importParserFileType(filePath: string): 'js' | 'ts' | 'python' | 'java' | 'kotlin' | 'go' | 'html' | 'unknown' {
  const ext = extname(filePath).toLowerCase();

  if (['.ts', '.tsx', '.mts', '.cts'].includes(ext)) return 'ts';
  if (['.js', '.jsx', '.mjs', '.cjs'].includes(ext)) return 'js';
  if (['.py', '.pyw'].includes(ext)) return 'python';
  if (ext === '.java') return 'java';
  if (ext === '.kt' || ext === '.kts') return 'kotlin';
  if (ext === '.go') return 'go';
  if (['.html', '.htm'].includes(ext)) return 'html';

  return 'unknown';
}

export class ImportExportParser {
  private cache: Map<string, FileAnalysis> = new Map();

  /**
   * Clear the parse cache
   */
  clearCache(): void {
    this.cache.clear();
  }

  /**
   * Get file extension type
   */
  private getFileType(filePath: string): 'js' | 'ts' | 'python' | 'java' | 'kotlin' | 'go' | 'html' | 'unknown' {
    return importParserFileType(filePath);
  }

  /** Parse caller-supplied bytes without re-reading a path that may have changed. */
  parseContent(filePath: string, content: string): FileAnalysis {
    const analysis: FileAnalysis = {
      filePath, imports: [], exports: [], localImports: [], externalImports: [], parseErrors: [],
    };
    const fileType = this.getFileType(filePath);
    if (fileType === 'js' || fileType === 'ts') {
      analysis.imports = parseJSImports(content);
      analysis.exports = parseJSExports(content);
    } else if (fileType === 'python') {
      analysis.imports = parsePythonImports(content);
      analysis.exports = parsePythonExports(content);
    } else if (fileType === 'java') {
      analysis.imports = parseJavaImports(content);
      analysis.exports = parseJavaExports(content);
      analysis.javaPackage = parseJavaPackage(content);
      analysis.jvm = javaJvmFacts(content, analysis.javaPackage);
    } else if (fileType === 'kotlin') {
      analysis.imports = parseKotlinImports(content);
      analysis.exports = parseKotlinExports(content);
      analysis.jvm = kotlinJvmFacts(filePath, content);
      analysis.usedNames = kotlinUsedNames(content);
    } else if (fileType === 'go') {
      analysis.go = scanGoFile(content);
      // Whether a path is in this repository is not known here: only its `go.mod` files say so.
      analysis.imports = analysis.go.imports.map(imp => ({
        source: imp.source,
        isRelative: false,
        isPackage: true,
        isBuiltin: false,
        importedNames: [imp.alias ?? imp.source.slice(imp.source.lastIndexOf('/') + 1)],
        hasDefault: false,
        hasNamespace: true,
        isTypeOnly: false,
        isDynamic: false,
        line: imp.line,
      }));
    } else if (fileType === 'html') {
      analysis.imports = parseHtmlAssetImports(content);
    } else {
      analysis.parseErrors.push(`Unsupported file type: ${extname(filePath)}`);
    }
    for (const imp of analysis.imports) {
      if (imp.isRelative) analysis.localImports.push(imp.source);
      else if (imp.isPackage) {
        const pkgName = imp.source.startsWith('@')
          ? imp.source.split('/').slice(0, 2).join('/')
          : imp.source.split('/')[0];
        if (!analysis.externalImports.includes(pkgName)) analysis.externalImports.push(pkgName);
      }
    }
    return analysis;
  }

  /**
   * Parse a file and extract imports/exports
   */
  async parseFile(filePath: string): Promise<FileAnalysis> {
    // Check cache
    const cached = this.cache.get(filePath);
    if (cached) {
      return cached;
    }

    const analysis: FileAnalysis = {
      filePath,
      imports: [],
      exports: [],
      localImports: [],
      externalImports: [],
      parseErrors: [],
    };

    try {
      let oversized = false;
      const content = await readSourceCapped(filePath, undefined, () => { oversized = true; });
      if (content === null) {
        if (oversized) {
          analysis.parseErrors.push('File exceeds the analyzer source-size limit');
          this.cache.set(filePath, analysis);
          return analysis;
        }
        throw new Error('source is unreadable or is not a regular file');
      }
      Object.assign(analysis, this.parseContent(filePath, content));
    } catch (error) {
      analysis.parseErrors.push(`Failed to read file: ${(error as Error).message}`);
    }

    // Cache the result
    this.cache.set(filePath, analysis);

    return analysis;
  }

  /**
   * Parse multiple files
   */
  async parseFiles(filePaths: string[]): Promise<Map<string, FileAnalysis>> {
    const results = new Map<string, FileAnalysis>();

    for (const filePath of filePaths) {
      const analysis = await this.parseFile(filePath);
      results.set(filePath, analysis);
    }

    return results;
  }
}

/**
 * Convenience function to parse a single file
 */
export async function parseFile(filePath: string): Promise<FileAnalysis> {
  const parser = new ImportExportParser();
  return parser.parseFile(filePath);
}

/**
 * Convenience function to parse multiple files
 */
export async function parseFiles(filePaths: string[]): Promise<Map<string, FileAnalysis>> {
  const parser = new ImportExportParser();
  return parser.parseFiles(filePaths);
}
