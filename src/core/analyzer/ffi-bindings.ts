/**
 * Cross-language binding edges (change: add-ffi-boundary-edges).
 *
 * In a repository where two languages meet through a binding, the call graph used to end at the
 * binding: a Rust function exported with `#[napi]` and called from every TypeScript request path had
 * no caller. This module records DECLARED binding sites from a closed set and joins a foreign call to
 * one by its exact bound name:
 *
 * | kind           | declared by                                             | bound name                           | called from            |
 * |----------------|---------------------------------------------------------|--------------------------------------|------------------------|
 * | `napi`         | napi-rs `#[napi]` on a fn, or on a method of a `#[napi]` impl | `js_name`, else the camelCase ident | TypeScript, JavaScript |
 * | `wasm-bindgen` | `#[wasm_bindgen]` on a fn, or a `pub` method of a `#[wasm_bindgen]` impl | `js_name`, else the ident | TypeScript, JavaScript |
 * | `pyo3`         | `#[pyfunction]`, or a method of a `#[pymethods]` impl   | `name = "…"`, else the ident         | Python                 |
 * | `cgo`          | a Go `//export Name` comment above a function            | `Name`                               | C, C++                 |
 *
 * The join is exact: a call that the resolver left as an `external` leaf, from a calling language of
 * the kind, whose callee name equals exactly one binding's bound name, becomes a `synthesized` edge
 * with `synthesizedBy: 'ffi-<kind>'`. A method binding is joined only when the call names its class
 * (`Counter.create()`): an arbitrary `x.inc()` cannot be tied to the bound class. A bound name two
 * bindings declare joins nothing and is recorded as an ambiguous site.
 *
 * A foreign name computed at run time (`dlsym(handle, name)`, `getattr(lib, name)` on a `ctypes`
 * library) gets no edge: the site is counted, and the readers disclose the count.
 */

import { checkExtractionBudget } from './extraction-budget.js';

/** The four binding kinds this module recognizes. Others (JNI, N-API C registration, ctypes) are not claimed. */
export const FFI_BINDING_KINDS = ['napi', 'wasm-bindgen', 'pyo3', 'cgo'] as const;
export type FfiBindingKind = (typeof FFI_BINDING_KINDS)[number];

/** The language each kind is declared in. */
export const FFI_DECLARING_LANGUAGE: Record<FfiBindingKind, string> = {
  napi: 'Rust', 'wasm-bindgen': 'Rust', pyo3: 'Rust', cgo: 'Go',
};

/** The languages a binding of each kind is called from. */
export const FFI_CALLER_LANGUAGES: Record<FfiBindingKind, readonly string[]> = {
  napi: ['TypeScript', 'JavaScript'],
  'wasm-bindgen': ['TypeScript', 'JavaScript'],
  pyo3: ['Python'],
  cgo: ['C', 'C++'],
};

/** Languages with a binding extractor or a joined caller: the `ffiBridges` capability. */
export const FFI_BRIDGE_LANGUAGES: ReadonlySet<string> = new Set(
  FFI_BINDING_KINDS.flatMap(k => [FFI_DECLARING_LANGUAGE[k], ...FFI_CALLER_LANGUAGES[k]]),
);

/** The languages on the other side of a bridge from `language`. */
export function ffiCounterparts(language: string): Set<string> {
  const out = new Set<string>();
  for (const k of FFI_BINDING_KINDS) {
    if (FFI_DECLARING_LANGUAGE[k] === language) for (const l of FFI_CALLER_LANGUAGES[k]) out.add(l);
    if (FFI_CALLER_LANGUAGES[k].includes(language)) out.add(FFI_DECLARING_LANGUAGE[k]);
  }
  return out;
}

/** One declared binding. */
export interface FfiBindingFact {
  kind: FfiBindingKind;
  /** The name the other language calls it by. */
  boundName: string;
  /** The bound function's node id. */
  nodeId: string;
  line: number;
  /** A method of a bound class: joined only when the call names `className`, as the other language sees it. */
  member?: true;
  className?: string;
  /**
   * A `#[pymodule]` init function: Python's import machinery calls it (as `PyInit_<boundName>`), never
   * a Python call by name. Disclosed like any binding, joined to nothing.
   */
  moduleEntry?: true;
  /** The crate the binding is compiled in (the directory above its `src/`): an import must reach it. */
  crate: string;
}

/** A foreign name computed at run time: no edge, counted. */
export interface FfiUnresolvedSite {
  kind: 'dlsym' | 'ctypes-getattr';
  line: number;
}

/** One file's FFI facts, as Pass 1 stores them. */
export interface FileFfiFacts {
  bindings: FfiBindingFact[];
  unresolved: FfiUnresolvedSite[];
  /** Python module names this Rust file declares with `#[pymodule]`: what a Python import must name. */
  pyModules?: string[];
  /** Rust functions exported under a C symbol (`#[no_mangle]`, `#[export_name]`): what `dlsym` can reach. */
  abiExports?: string[];
}

/**
 * The crate a Rust source file belongs to, by the convention every binding tool uses: the directory
 * above the last `src/` segment (`native/src/lib.rs` → `native`; `src/lib.rs` → the repository root,
 * `''`). A file outside any `src/` directory is its own directory's crate.
 */
export function crateOf(path: string): string {
  const p = path.replace(/\\/g, '/');
  if (p.startsWith('src/')) return '';
  const i = p.lastIndexOf('/src/');
  if (i >= 0) return p.slice(0, i);
  const d = p.lastIndexOf('/');
  return d >= 0 ? p.slice(0, d) : '';
}

/** The node shape this module reads; native tree-sitter nodes satisfy it. */
export interface FfiNode {
  type: string;
  text: string;
  startIndex: number;
  startPosition: { row: number };
  children: FfiNode[];
  namedChildren: FfiNode[];
  childForFieldName(name: string): FfiNode | null;
}

/**
 * A Rust ident as napi-rs exports it by default: `to_case(Case::Camel)` (convert_case). Words split at
 * `_`, at a lower-to-upper step, at a digit-to-letter step, and before the last capital of an acronym
 * (`getHTTPStatus` → `get`, `HTTP`, `Status`); leading underscores go; the first word is lower case,
 * every later word capitalized. `add_numbers` → `addNumbers`, `to_2d` → `to2D`, `base64decode` →
 * `base64Decode`, `_private_thing` → `privateThing`.
 */
export function napiCamelCase(ident: string): string {
  const words = ident.replace(/^r#/, '').split(/_+/).flatMap(part =>
    part.match(/[A-Z]+(?=[A-Z][a-z])|[A-Z]*[a-z]+[0-9]*|[A-Z]+[0-9]*|[0-9]+/g) ?? []);
  return words.map((w, i) => {
    const lower = w.toLowerCase();
    return i === 0 ? lower : lower.charAt(0).toUpperCase() + lower.slice(1);
  }).join('');
}

/** An attribute as read: its path's last segment, and its argument tokens' text. */
interface Attr { name: string; args: string }

const BINDING_ATTRS = 'napi|wasm_bindgen|pyfunction|pymethods|pymodule|pyclass|pyo3|new|getter|setter|classattr|staticmethod|classmethod';

/** An attribute item's attributes: itself, or the attributes a `cfg_attr(cond, a, b(…))` applies. */
function readAttrs(item: FfiNode): Attr[] {
  const attr = item.namedChildren.find(c => c.type === 'attribute');
  if (!attr) return [];
  const path = attr.namedChildren[0];
  if (!path) return [];
  const name = path.text.split('::').pop() ?? path.text;
  const tokens = attr.namedChildren.find(c => c.type === 'token_tree')?.text ?? '';
  if (name !== 'cfg_attr') return [{ name, args: tokens }];
  // `cfg_attr(feature = "py", pyfunction)`: the attributes after the condition apply when it holds.
  const out: Attr[] = [];
  const re = new RegExp(`(?:^|[,(\\s])(?:[\\w]+::)*(${BINDING_ATTRS})\\b(\\s*\\((?:[^()]|\\([^()]*\\))*\\))?`, 'g');
  const afterCondition = tokens.replace(/^\(\s*(?:[^,()]|\([^()]*\))*,/, ',');
  for (let m = re.exec(afterCondition); m; m = re.exec(afterCondition)) out.push({ name: m[1], args: m[2]?.trim() ?? '' });
  return out;
}

/** An attribute's own top-level arguments: its outer parentheses and every nested group removed. */
function topLevelArgs(args: string): string {
  let inner = args.trim().replace(/^\(/, '').replace(/\)$/, '');
  for (let prev = ''; prev !== inner;) { prev = inner; inner = inner.replace(/\([^()]*\)/g, '()'); }
  return inner;
}

/**
 * `key = "value"` or `key = ident` (wasm-bindgen accepts both) among an attribute's TOP-LEVEL
 * arguments: `signature = (a, name = "bob")` names a default, not the binding.
 */
function attrString(args: string, key: string): string | undefined {
  const m = new RegExp(`(?:^|[,\\s])${key}\\s*=\\s*(?:"((?:[^"\\\\]|\\\\.)*)"|([A-Za-z_$][\\w$]*))`).exec(topLevelArgs(args));
  return m ? (m[1] ?? m[2]) : undefined;
}

/** A bare top-level flag among an attribute's arguments (`constructor`, `getter`). */
function attrFlag(args: string, flag: string): boolean {
  return new RegExp(`(?:^|[,\\s])${flag}(?:\\s*[,=]|\\s*$|\\s*\\()`).test(topLevelArgs(args));
}

/** The attributes directly above each item of a Rust item list (comments between are skipped). */
function itemsWithAttrs(list: FfiNode[]): Array<{ item: FfiNode; attrs: Attr[] }> {
  const out: Array<{ item: FfiNode; attrs: Attr[] }> = [];
  let pending: Attr[] = [];
  for (const c of list) {
    if (c.type === 'attribute_item') { pending.push(...readAttrs(c)); continue; }
    if (c.type === 'line_comment' || c.type === 'block_comment' || !c.namedChildren) continue;
    if (c.type === '{' || c.type === '}') continue;
    out.push({ item: c, attrs: pending });
    pending = [];
  }
  return out;
}

const PYO3_SKIP = ['new', 'getter', 'setter', 'classattr'];
const ACCESSOR_FLAGS = ['constructor', 'getter', 'setter'];

/** A Rust file's declared bindings and the Python modules it defines. */
export interface RustBindings { bindings: FfiBindingFact[]; pyModules: string[]; abiExports: string[] }

/**
 * The bindings a Rust file declares. `nodeAt` maps a function item's start to its node id (the
 * walk's own nodes), so a binding names exactly the node the graph holds. `file` gives the crate.
 */
export function extractRustBindings(root: FfiNode, nodeAt: (startIndex: number) => string | undefined, file = ''): RustBindings {
  const crate = crateOf(file);
  const out: FfiBindingFact[] = [];
  const pyModules: string[] = [];
  const abiExports: string[] = [];
  const add = (kind: FfiBindingKind, fn: FfiNode, boundName: string, member?: string) => {
    const nodeId = nodeAt(fn.startIndex);
    if (!nodeId || !boundName) return;
    out.push({ kind, boundName, nodeId, line: fn.startPosition.row + 1, crate, ...(member ? { member: true as const, className: member } : {}) });
  };
  const identOf = (fn: FfiNode) => fn.childForFieldName('name')?.text.replace(/^r#/, '') ?? '';
  const pyName = (attrs: Attr[], own?: Attr) => (own && attrString(own.args, 'name'))
    ?? attrs.map(x => (x.name === 'pyo3' ? attrString(x.args, 'name') : undefined)).find(Boolean);

  // The class name each language sees: a `js_name` / pyo3 `name` on the struct renames it.
  const exportedClass = new Map<string, { napi?: string; wasm?: string; py?: string }>();
  const collected: Array<{ item: FfiNode; attrs: Attr[] }> = [];
  const lists: FfiNode[][] = [root.children];
  let visited = 0;
  while (lists.length) {
    const list = lists.pop()!;
    for (const entry of itemsWithAttrs(list)) {
      if (++visited % 512 === 0) checkExtractionBudget();
      const { item, attrs } = entry;
      if (item.type === 'mod_item') {
        const body = item.childForFieldName('body');
        if (body) lists.push(body.children);
        continue;
      }
      if (item.type === 'struct_item' || item.type === 'enum_item') {
        const type = item.childForFieldName('name')?.text;
        if (!type) continue;
        const rename = exportedClass.get(type) ?? {};
        for (const a of attrs) {
          if (a.name === 'napi') rename.napi = attrString(a.args, 'js_name') ?? type;
          else if (a.name === 'wasm_bindgen') rename.wasm = attrString(a.args, 'js_name') ?? type;
          else if (a.name === 'pyclass') rename.py = attrString(a.args, 'name') ?? type;
        }
        exportedClass.set(type, rename);
        continue;
      }
      collected.push(entry);
    }
  }
  for (const { item, attrs } of collected) {
    if (item.type === 'function_item') {
      const ident = identOf(item);
      // `#[no_mangle]`, `#[export_name = "…"]`, and the 2024 `#[unsafe(no_mangle)]` form.
      if (attrs.some(a => a.name === 'no_mangle' || a.name === 'export_name' || (a.name === 'unsafe' && /\b(?:no_mangle|export_name)\b/.test(a.args)))) {
        const id = nodeAt(item.startIndex);
        if (id) abiExports.push(id);
      }
      for (const a of attrs) {
        if (a.name === 'napi' && !ACCESSOR_FLAGS.some(f => attrFlag(a.args, f))) {
          add('napi', item, attrString(a.args, 'js_name') ?? napiCamelCase(ident));
        } else if (a.name === 'wasm_bindgen' && !ACCESSOR_FLAGS.some(f => attrFlag(a.args, f)) && !attrFlag(a.args, 'start')) {
          add('wasm-bindgen', item, attrString(a.args, 'js_name') ?? ident);
        } else if (a.name === 'pyfunction') {
          add('pyo3', item, pyName(attrs, a) ?? ident);
        } else if (a.name === 'pymodule') {
          const module = pyName(attrs, a) ?? ident;
          pyModules.push(module);
          const id = nodeAt(item.startIndex);
          if (id) out.push({ kind: 'pyo3', boundName: module, nodeId: id, line: item.startPosition.row + 1, crate, moduleEntry: true });
          // The functions a module body declares: `#[pymodule] fn m(...) { #[pyfunction] fn f() {} }`.
          const body = item.childForFieldName('body');
          for (const { item: inner, attrs: innerAttrs } of itemsWithAttrs(body?.children ?? [])) {
            if (inner.type !== 'function_item') continue;
            const own = innerAttrs.find(x => x.name === 'pyfunction');
            if (own) add('pyo3', inner, pyName(innerAttrs, own) ?? identOf(inner));
          }
        }
      }
      continue;
    }
    if (item.type !== 'impl_item') continue;
    const implKind = attrs.find(a => a.name === 'napi' || a.name === 'wasm_bindgen' || a.name === 'pymethods');
    const body = item.childForFieldName('body');
    const type = item.childForFieldName('type')?.text.replace(/<[\s\S]*>$/, '').trim();
    // A trait impl (`impl Display for X`) exports nothing.
    if (!implKind || !body || !type || item.childForFieldName('trait')) continue;
    const rename = exportedClass.get(type) ?? {};
    for (const { item: m, attrs: mAttrs } of itemsWithAttrs(body.children)) {
      if (m.type !== 'function_item') continue;
      const ident = identOf(m);
      if (implKind.name === 'napi') {
        // napi-rs exports only the methods marked `#[napi]` themselves.
        const own = mAttrs.find(a => a.name === 'napi');
        if (!own || ACCESSOR_FLAGS.some(f => attrFlag(own.args, f))) continue;
        add('napi', m, attrString(own.args, 'js_name') ?? napiCamelCase(ident), rename.napi ?? type);
      } else if (implKind.name === 'wasm_bindgen') {
        // Every `pub` method of a `#[wasm_bindgen]` impl is exported, under `js_class` when given.
        // Plain `pub` only: wasm-bindgen exports nothing restricted (`pub(crate)`, `pub(super)`).
        if (!m.namedChildren.some(c => c.type === 'visibility_modifier' && c.text === 'pub')) continue;
        const own = mAttrs.find(a => a.name === 'wasm_bindgen');
        if (own && (ACCESSOR_FLAGS.some(f => attrFlag(own.args, f)) || attrFlag(own.args, 'skip'))) continue;
        add('wasm-bindgen', m, (own && attrString(own.args, 'js_name')) ?? ident, attrString(implKind.args, 'js_class') ?? rename.wasm ?? type);
      } else {
        // Every method of a `#[pymethods]` impl, except constructors and properties.
        if (mAttrs.some(a => PYO3_SKIP.includes(a.name))) continue;
        add('pyo3', m, pyName(mAttrs) ?? ident, rename.py ?? type);
      }
    }
  }
  return { bindings: out, pyModules, abiExports };
}

/**
 * The `//export Name` bindings a Go file declares (cgo). As cgo reads them: the comment is part of the
 * function's doc comment (no blank line between), and names the function itself — cgo refuses a
 * file whose export comment names another.
 */
export function extractGoBindings(root: FfiNode, nodeAt: (startIndex: number) => string | undefined, file = ''): FfiBindingFact[] {
  const crate = file.includes('/') ? file.slice(0, file.lastIndexOf('/')) : '';
  const out: FfiBindingFact[] = [];
  let exported: string | undefined;
  let docEnd = -2;
  for (const c of root.children) {
    const node = c as FfiNode & { endPosition?: { row: number } };
    if (c.type === 'comment') {
      // A comment that does not continue the run above it starts a new doc group.
      if (c.startPosition.row !== docEnd + 1) exported = undefined;
      const m = /^\/\/export\s+([A-Za-z_][A-Za-z0-9_]*)\s*$/.exec(c.text);
      if (m) exported = m[1];
      docEnd = node.endPosition?.row ?? c.startPosition.row;
      continue;
    }
    if (c.type === 'function_declaration' && exported && c.startPosition.row === docEnd + 1
        && c.childForFieldName('name')?.text === exported) {
      const nodeId = nodeAt(c.startIndex);
      if (nodeId) out.push({ kind: 'cgo', boundName: exported, nodeId, line: c.startPosition.row + 1, crate });
    }
    exported = undefined;
    docEnd = -2;
  }
  return out;
}

/** A call's callee name, its arguments, and its line, as the unresolved-site matchers read it. */
export interface FfiCallSite { callee: string; args: FfiNode[]; line: number }

const C_STRING_TYPES = new Set(['string_literal', 'concatenated_string', 'raw_string_literal']);
const PY_STRING_TYPES = new Set(['string', 'concatenated_string']);
/** An f-string is a `string` node too, but its value is computed: `f"op_{op}"`. */
const PY_FSTRING = /(?:^|[\s(])[rRbBuU]?[fF][rRbB]?['"]/;
const isPyLiteral = (a: { type: string; text: string }) => PY_STRING_TYPES.has(a.type) && !PY_FSTRING.test(a.text);

/** `dlsym(h, name)` / `GetProcAddress(h, name)` with a name that is not a string literal (C, C++). */
export function cUnresolvedSites(calls: readonly FfiCallSite[]): FfiUnresolvedSite[] {
  return calls
    .filter(c => (c.callee === 'dlsym' || c.callee === 'dlvsym' || c.callee === 'GetProcAddress') && c.args.length >= 2 && !C_STRING_TYPES.has(c.args[1].type))
    .map(c => ({ kind: 'dlsym' as const, line: c.line }));
}

const CTYPES_LOADERS = /^(?:ctypes\.)?(?:CDLL|PyDLL|WinDLL|OleDLL|(?:cdll|pydll|windll|oledll)\.LoadLibrary)$/;

/**
 * `getattr(lib, name)` with a name that is not a string literal, where `lib` is a name this file
 * assigned from a `ctypes` library load (Python). `loads` maps an assigned name to its loader text.
 */
export function pythonUnresolvedSites(calls: readonly FfiCallSite[], loads: ReadonlyMap<string, string>): FfiUnresolvedSite[] {
  const libs = new Set([...loads].filter(([, loader]) => CTYPES_LOADERS.test(loader)).map(([name]) => name));
  if (!libs.size) return [];
  return calls
    .filter(c => c.callee === 'getattr' && c.args.length >= 2 && libs.has(c.args[0].text) && !isPyLiteral(c.args[1]))
    .map(c => ({ kind: 'ctypes-getattr' as const, line: c.line }));
}

// ── The join ─────────────────────────────────────────────────────────────────

/** The edge and node shapes the join reads and writes. */
export interface FfiJoinEdge {
  callerId: string;
  calleeId: string;
  calleeName: string;
  line?: number;
  confidence: string;
  kind?: string;
  callType?: string;
  synthesizedBy?: string;
}
export interface FfiJoinNode { id: string; language: string; isExternal?: boolean; externalKind?: string; name: string; filePath?: string; className?: string }

/** The path of `file` inside the crate directory, or undefined when it lies outside it. */
function inCrateOf(file: string, crate: string): string | undefined {
  const v = file.replace(/\\/g, '/').replace(/^\.\//, '');
  return crate === '' ? v : v === crate ? '' : v.startsWith(`${crate}/`) ? v.slice(crate.length + 1) : undefined;
}

/**
 * Whether `file` is a type file a binding tool generates for `crate`: napi-rs `index.d.ts`,
 * wasm-pack `pkg/*.d.ts`. With `kind`, only that tool's file; without, either.
 */
export function isGeneratedDeclarationFile(file: string, crate: string, kind?: FfiBindingKind): boolean {
  const rel = inCrateOf(file, crate);
  if (rel === undefined) return false;
  const napi = rel === 'index.d.ts';
  const wasm = rel.startsWith('pkg/') && rel.endsWith('.d.ts');
  return kind === 'napi' ? napi : kind === 'wasm-bindgen' ? wasm : napi || wasm;
}

/**
 * What a file's facts contribute to the join, without line numbers: two files with the same
 * signature join the same calls. An incremental update whose signature changed must re-join every
 * caller of the crate, not only callers of a bound name that came or went (a renamed class or
 * `#[pymodule]` changes the join with every bound name kept).
 */
export function ffiJoinSignature(facts: FileFfiFacts | undefined): string {
  if (!facts) return '';
  const bindings = facts.bindings.map(b => [b.kind, b.boundName, b.nodeId, b.className ?? '', b.member ? 1 : 0, b.moduleEntry ? 1 : 0, b.crate].join('\u0000')).sort();
  return JSON.stringify([bindings, [...(facts.pyModules ?? [])].sort()]);
}

/**
 * Whether `node` is the binding's own declaration in a type file the binding tool generates for the
 * crate: napi-rs `index.d.ts`, or a `.d.ts` in wasm-pack's `pkg/`. A TypeScript call resolves to that
 * declaration rather than leaving an external leaf; the declaration IS the binding, by name and class.
 */
function generatedDeclarationOf(node: FfiJoinNode, b: FfiBindingFact): boolean {
  if ((b.kind !== 'napi' && b.kind !== 'wasm-bindgen') || node.isExternal || !node.filePath) return false;
  if (!isGeneratedDeclarationFile(node.filePath, b.crate, b.kind)) return false;
  const name = node.name.includes('.') ? node.name.slice(node.name.lastIndexOf('.') + 1) : node.name;
  if (name !== b.boundName) return false;
  return b.member ? node.className === b.className : !node.className;
}

/** An external call the join could not tie to one binding: the candidates are named, nothing is bound. */
export interface FfiAmbiguity { callerId: string; calleeName: string; calleeObject?: string; line?: number; candidateIds: string[] }

/** Where a caller file says a name came from: a resolved in-repo path, or a package specifier. */
export type FfiImportEvidence = { kind: 'path' | 'package'; value: string };

/** What the join needs beyond the edges: each caller file's imports, and each crate's Python modules. */
export interface FfiJoinContext {
  /**
   * Where `callerFile` imports `name` from. `named`: the name is imported under its own name
   * (`import { f }`, `from m import f`), never through an alias or a re-export, which may rename.
   * `namespace`: the name binds a module (`import * as m`, `import m`), not a named export.
   */
  importOf(callerFile: string, name: string, form: 'named' | 'namespace'): FfiImportEvidence | undefined;
  pyModulesByCrate: ReadonlyMap<string, ReadonlySet<string>>;
}

/**
 * Whether an import reaches the binding's crate, decided only where it is certain.
 * TypeScript/JavaScript: a relative path to the crate directory itself or to one of the files the
 * binding tools generate there: for napi-rs `index` (`index.js`) or a `*.node` addon directly in
 * the crate directory, for wasm-bindgen wasm-pack's `pkg/`. A package specifier is never evidence: a crate directory's name (`core`, `utils`) says
 * nothing about which npm package `@nestjs/core` is, and the crate's own package name is not read.
 * Python: a top-level import of exactly a module the crate declares with `#[pymodule]` (`import
 * native`, `from native import f`); a dotted path (`a.b._rust`) may be any package's module.
 */
function importReaches(ev: FfiImportEvidence, b: FfiBindingFact, ctx: FfiJoinContext): boolean {
  if (b.kind === 'pyo3') return ev.kind === 'package' && !ev.value.includes('.') && ctx.pyModulesByCrate.get(b.crate)?.has(ev.value) === true;
  if (ev.kind !== 'path') return false;
  const v = ev.value.replace(/\\/g, '/').replace(/^\.\//, '');
  const inCrate = b.crate === '' ? v : v === b.crate ? '' : v.startsWith(`${b.crate}/`) ? v.slice(b.crate.length + 1) : undefined;
  if (inCrate === undefined) return false;
  if (inCrate === '' && b.crate !== '') return true;
  // What each tool generates in the crate directory itself: napi-rs `index.js` and `<name>.node`
  // beside it, wasm-pack `pkg/`. A `.node` file deeper down (`build/Release/x.node`) is another addon.
  if (b.kind === 'napi') return inCrate === 'index' || (inCrate.endsWith('.node') && !inCrate.includes('/'));
  return inCrate === 'pkg' || inCrate.startsWith('pkg/');
}

/**
 * Join foreign calls to bindings. Pure: returns the edges to add and the ambiguous sites. An edge is
 * joined only when ALL hold: the resolver left it `external`, to a leaf that is not a known standard
 * library, HTTP, database or filesystem API; the caller is in a calling language of the binding's
 * kind; the called name is the bound name; and the caller's file imports the called name (or, for a
 * receiver call, the receiver) from the binding's crate. A method binding needs the receiver to be
 * its exported class. cgo bindings are not joined: a C call to an exported Go function already
 * resolves by its name.
 */
export function joinFfiEdges(
  edges: readonly FfiJoinEdge[],
  node: (id: string) => FfiJoinNode | undefined,
  bindings: readonly FfiBindingFact[],
  ctx: FfiJoinContext,
): { added: FfiJoinEdge[]; ambiguous: FfiAmbiguity[] } {
  const added: FfiJoinEdge[] = [];
  const ambiguous: FfiAmbiguity[] = [];
  const byName = new Map<string, FfiBindingFact[]>();
  for (const b of bindings) {
    if (b.kind === 'cgo' || b.moduleEntry) continue;
    const list = byName.get(b.boundName);
    if (list) list.push(b); else byName.set(b.boundName, [b]);
  }
  if (!byName.size) return { added, ambiguous };
  const seen = new Set<string>();
  for (const e of edges) {
    if (e.confidence === 'synthesized' || (e.kind && e.kind !== 'calls')) continue;
    const callee = node(e.calleeId);
    if (!callee) continue;
    // A call that resolved to the crate's generated declaration (`native/index.d.ts`) is a call of
    // the binding that declaration was generated from.
    if (!callee.isExternal) {
      const caller = node(e.callerId);
      const declName = callee.name.includes('.') ? callee.name.slice(callee.name.lastIndexOf('.') + 1) : callee.name;
      // Only a call the resolver bound through the caller's own import of that name: a name-only
      // guess, an alias, or a re-export is not evidence that the call means this binding.
      const callerFile = e.callerId.slice(0, e.callerId.indexOf('::'));
      const decl = caller && e.confidence === 'import' && FFI_CALLER_LANGUAGES.napi.includes(caller.language)
        ? (byName.get(declName) ?? []).filter(b => generatedDeclarationOf(callee, b)
          && ctx.importOf(callerFile, b.member ? b.className! : declName, 'named') !== undefined) : [];
      const ids = [...new Set(decl.map(b => b.nodeId))].sort();
      const key = `${e.callerId}\0${e.line ?? -1}\0${callee.id}`;
      if (!ids.length || seen.has(key)) continue;
      seen.add(key);
      if (ids.length > 1) {
        ambiguous.push({ callerId: e.callerId, calleeName: e.calleeName, ...(e.line !== undefined ? { line: e.line } : {}), candidateIds: ids });
        continue;
      }
      added.push({
        callerId: e.callerId, calleeId: ids[0], calleeName: e.calleeName,
        ...(e.line !== undefined ? { line: e.line } : {}),
        confidence: 'synthesized', kind: 'calls', callType: e.callType ?? 'direct',
        synthesizedBy: `ffi-${decl[0].kind}`,
      });
      continue;
    }
    if (e.confidence !== 'external') continue;
    const candidates = byName.get(e.calleeName);
    if (!candidates) continue;
    const caller = node(e.callerId);
    if (!caller) continue;
    if (callee.externalKind && callee.externalKind !== 'unknown') continue;
    // The receiver as written: `native.addNumbers` → `native`; a bare call has none.
    const dot = callee.name.lastIndexOf('.');
    const receiver = dot > 0 ? callee.name.slice(0, dot) : undefined;
    const callerFile = e.callerId.slice(0, e.callerId.indexOf('::'));
    const fits = candidates.filter(b => {
      if (!FFI_CALLER_LANGUAGES[b.kind].includes(caller.language)) return false;
      if (b.member && receiver !== b.className) return false;
      // A bare call needs the name imported as itself; a method call, its class; a free function
      // called on a receiver, a module the receiver names (`native.f()`), never a class (`C.f()`).
      const ev = ctx.importOf(callerFile, receiver ?? e.calleeName, receiver === undefined || b.member ? 'named' : 'namespace');
      return ev !== undefined && importReaches(ev, b, ctx);
    });
    if (!fits.length) continue;
    const key = `${e.callerId}\0${e.line ?? -1}\0${callee.name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const ids = [...new Set(fits.map(b => b.nodeId))].sort();
    if (ids.length > 1) {
      ambiguous.push({ callerId: e.callerId, calleeName: e.calleeName, ...(receiver ? { calleeObject: receiver } : {}), ...(e.line !== undefined ? { line: e.line } : {}), candidateIds: ids });
      continue;
    }
    added.push({
      callerId: e.callerId, calleeId: ids[0], calleeName: e.calleeName,
      ...(e.line !== undefined ? { line: e.line } : {}),
      confidence: 'synthesized', kind: 'calls', callType: e.callType ?? 'direct',
      synthesizedBy: `ffi-${fits[0].kind}`,
    });
  }
  return { added, ambiguous };
}

// ── The persisted report ─────────────────────────────────────────────────────

export const FFI_REPORT_VERSION = 2;

/** `ffi-bindings.json`: every binding and every computed-name site, by file, in path order. */
export interface FfiReport {
  version: number;
  files: Array<{ file: string; bindings: FfiBindingFact[]; unresolved: FfiUnresolvedSite[]; pyModules?: string[]; abiExports?: string[] }>;
}

/**
 * Roll per-file facts up into the report, in path order. Always a report, possibly with no file:
 * an index `analyze` wrote says "no binding" by an empty report, while an index from before this
 * change has none at all — and a reader must never mistake the second for the first.
 */
export function buildFfiReport(byFile: ReadonlyMap<string, FileFfiFacts> | undefined): FfiReport {
  const files = [...(byFile ?? new Map<string, FileFfiFacts>()).entries()]
    .filter(([, f]) => f.bindings.length || f.unresolved.length || f.pyModules?.length || f.abiExports?.length)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([file, f]) => ({ file, bindings: f.bindings, unresolved: f.unresolved, ...(f.pyModules?.length ? { pyModules: f.pyModules } : {}), ...(f.abiExports?.length ? { abiExports: f.abiExports } : {}) }));
  return { version: FFI_REPORT_VERSION, files };
}

/** Each crate's Python module names, from per-file facts. */
export function pyModulesByCrate(files: Iterable<[string, FileFfiFacts]>): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const [file, f] of files) {
    for (const m of f.pyModules ?? []) {
      const set = out.get(crateOf(file)) ?? new Set<string>();
      set.add(m);
      out.set(crateOf(file), set);
    }
  }
  return out;
}

/** Read a report written by `analyze`, or undefined for anything else. */
export function parseFfiReport(text: string): FfiReport | undefined {
  try {
    const r = JSON.parse(text) as FfiReport;
    if (!r || r.version !== FFI_REPORT_VERSION || !Array.isArray(r.files)) return undefined;
    const okBinding = (b: FfiBindingFact) => b && (FFI_BINDING_KINDS as readonly string[]).includes(b.kind)
      && typeof b.boundName === 'string' && typeof b.nodeId === 'string' && Number.isInteger(b.line) && typeof b.crate === 'string'
      && (b.className === undefined || typeof b.className === 'string')
      && (b.moduleEntry === undefined || b.moduleEntry === true);
    const okSite = (s: FfiUnresolvedSite) => s && (s.kind === 'dlsym' || s.kind === 'ctypes-getattr') && Number.isInteger(s.line);
    if (!r.files.every(f => f && typeof f.file === 'string' && Array.isArray(f.bindings) && f.bindings.every(okBinding) && Array.isArray(f.unresolved) && f.unresolved.every(okSite)
      && (f.pyModules === undefined || (Array.isArray(f.pyModules) && f.pyModules.every(m => typeof m === 'string')))
      && (f.abiExports === undefined || (Array.isArray(f.abiExports) && f.abiExports.every(m => typeof m === 'string'))))) return undefined;
    return r;
  } catch {
    return undefined;
  }
}
