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
  /** A method of a bound class: joined only when the call names `className`. */
  member?: true;
  className?: string;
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

/** `add_numbers` → `addNumbers`, as napi-rs names an export by default. */
export function napiCamelCase(ident: string): string {
  const raw = ident.replace(/^r#/, '');
  const lead = /^_+/.exec(raw)?.[0] ?? '';
  return lead + raw.slice(lead.length).replace(/_+([A-Za-z0-9])/g, (_m, c: string) => c.toUpperCase());
}

/** An attribute as read: its path's last segment, and its argument tokens' text. */
interface Attr { name: string; args: string }

function readAttr(item: FfiNode): Attr | undefined {
  const attr = item.namedChildren.find(c => c.type === 'attribute');
  if (!attr) return undefined;
  const path = attr.namedChildren[0];
  if (!path) return undefined;
  const name = path.text.split('::').pop() ?? path.text;
  const tokens = attr.namedChildren.find(c => c.type === 'token_tree');
  return { name, args: tokens?.text ?? '' };
}

/** `key = "value"` or `key = ident` (wasm-bindgen accepts both) inside an attribute's arguments. */
function attrString(args: string, key: string): string | undefined {
  const m = new RegExp(`(?:^|[(,\\s])${key}\\s*=\\s*(?:"((?:[^"\\\\]|\\\\.)*)"|([A-Za-z_$][\\w$]*))`).exec(args);
  return m ? (m[1] ?? m[2]) : undefined;
}

/** A bare flag inside an attribute's arguments (`constructor`, `getter`). */
function attrFlag(args: string, flag: string): boolean {
  return new RegExp(`(?:^|[(,\\s])${flag}(?:\\s*[,)=]|$)`).test(args);
}

/** The attributes directly above each item of a Rust item list (comments between are skipped). */
function itemsWithAttrs(list: FfiNode[]): Array<{ item: FfiNode; attrs: Attr[] }> {
  const out: Array<{ item: FfiNode; attrs: Attr[] }> = [];
  let pending: Attr[] = [];
  for (const c of list) {
    if (c.type === 'attribute_item') { const a = readAttr(c); if (a) pending.push(a); continue; }
    if (c.type === 'line_comment' || c.type === 'block_comment' || !c.namedChildren) continue;
    if (c.type === '{' || c.type === '}') continue;
    out.push({ item: c, attrs: pending });
    pending = [];
  }
  return out;
}

const PYO3_SKIP = ['new', 'getter', 'setter', 'classattr', 'classmethod_new'];

/**
 * The bindings a Rust file declares. `nodeAt` maps a function item's start to its node id (the
 * walk's own nodes), so a binding names exactly the node the graph holds.
 */
export function extractRustBindings(root: FfiNode, nodeAt: (startIndex: number) => string | undefined): FfiBindingFact[] {
  const out: FfiBindingFact[] = [];
  const add = (kind: FfiBindingKind, fn: FfiNode, boundName: string, member?: string) => {
    const nodeId = nodeAt(fn.startIndex);
    if (!nodeId || !boundName) return;
    out.push({ kind, boundName, nodeId, line: fn.startPosition.row + 1, ...(member ? { member: true as const, className: member } : {}) });
  };
  const identOf = (fn: FfiNode) => fn.childForFieldName('name')?.text.replace(/^r#/, '') ?? '';
  // Items of the file and of every inline `mod { … }`, iteratively (no recursion on input depth).
  const lists: FfiNode[][] = [root.children];
  let visited = 0;
  while (lists.length) {
    const list = lists.pop()!;
    for (const { item, attrs } of itemsWithAttrs(list)) {
      if (++visited % 512 === 0) checkExtractionBudget();
      if (item.type === 'mod_item') {
        const body = item.childForFieldName('body');
        if (body) lists.push(body.children);
        continue;
      }
      if (item.type === 'function_item') {
        const ident = identOf(item);
        for (const a of attrs) {
          if (a.name === 'napi' && !attrFlag(a.args, 'constructor') && !attrFlag(a.args, 'getter') && !attrFlag(a.args, 'setter')) {
            add('napi', item, attrString(a.args, 'js_name') ?? napiCamelCase(ident));
          } else if (a.name === 'wasm_bindgen' && !attrFlag(a.args, 'constructor') && !attrFlag(a.args, 'getter') && !attrFlag(a.args, 'setter')) {
            add('wasm-bindgen', item, attrString(a.args, 'js_name') ?? ident);
          } else if (a.name === 'pyfunction') {
            const pyName = attrString(a.args, 'name') ?? attrs.map(x => (x.name === 'pyo3' ? attrString(x.args, 'name') : undefined)).find(Boolean);
            add('pyo3', item, pyName ?? ident);
          }
        }
        continue;
      }
      if (item.type !== 'impl_item') continue;
      const implKind = attrs.find(a => a.name === 'napi' || a.name === 'wasm_bindgen' || a.name === 'pymethods');
      const body = item.childForFieldName('body');
      const type = item.childForFieldName('type')?.text.replace(/<[\s\S]*>$/, '').trim();
      if (!implKind || !body || !type) continue;
      for (const { item: m, attrs: mAttrs } of itemsWithAttrs(body.children)) {
        if (m.type !== 'function_item') continue;
        const ident = identOf(m);
        if (implKind.name === 'napi') {
          // napi-rs exports only the methods marked `#[napi]` themselves.
          const own = mAttrs.find(a => a.name === 'napi');
          if (!own || attrFlag(own.args, 'constructor') || attrFlag(own.args, 'getter') || attrFlag(own.args, 'setter')) continue;
          add('napi', m, attrString(own.args, 'js_name') ?? napiCamelCase(ident), type);
        } else if (implKind.name === 'wasm_bindgen') {
          // Every `pub` method of a `#[wasm_bindgen]` impl is exported.
          if (!m.namedChildren.some(c => c.type === 'visibility_modifier')) continue;
          const own = mAttrs.find(a => a.name === 'wasm_bindgen');
          if (own && (attrFlag(own.args, 'constructor') || attrFlag(own.args, 'getter') || attrFlag(own.args, 'setter'))) continue;
          add('wasm-bindgen', m, (own && attrString(own.args, 'js_name')) ?? ident, type);
        } else {
          // Every method of a `#[pymethods]` impl, except constructors and properties.
          if (mAttrs.some(a => PYO3_SKIP.includes(a.name))) continue;
          const pyName = mAttrs.map(a => (a.name === 'pyo3' ? attrString(a.args, 'name') : undefined)).find(Boolean);
          add('pyo3', m, pyName ?? ident, type);
        }
      }
    }
  }
  return out;
}

/** The `//export Name` bindings a Go file declares (cgo). */
export function extractGoBindings(root: FfiNode, nodeAt: (startIndex: number) => string | undefined): FfiBindingFact[] {
  const out: FfiBindingFact[] = [];
  let exported: string | undefined;
  for (const c of root.children) {
    if (c.type === 'comment') {
      const m = /^\/\/export\s+([A-Za-z_][A-Za-z0-9_]*)\s*$/.exec(c.text);
      if (m) exported = m[1];
      continue;
    }
    if (c.type === 'function_declaration' && exported) {
      const nodeId = nodeAt(c.startIndex);
      if (nodeId) out.push({ kind: 'cgo', boundName: exported, nodeId, line: c.startPosition.row + 1 });
    }
    exported = undefined;
  }
  return out;
}

/** A call's callee name, its arguments, and its line, as the unresolved-site matchers read it. */
export interface FfiCallSite { callee: string; args: FfiNode[]; line: number }

const C_STRING_TYPES = new Set(['string_literal', 'concatenated_string', 'raw_string_literal']);
const PY_STRING_TYPES = new Set(['string', 'concatenated_string']);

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
    .filter(c => c.callee === 'getattr' && c.args.length >= 2 && libs.has(c.args[0].text) && !PY_STRING_TYPES.has(c.args[1].type))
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
export interface FfiJoinNode { id: string; language: string; isExternal?: boolean; externalKind?: string; name: string }

/** An external call the join could not tie to one binding: the candidates are named, nothing is bound. */
export interface FfiAmbiguity { callerId: string; calleeName: string; calleeObject?: string; line?: number; candidateIds: string[] }

/**
 * Join foreign calls to bindings. Pure: returns the edges to add and the ambiguous sites. Only an
 * edge the resolver left `external` is considered, from a calling language of the binding's kind,
 * to an external leaf that is not a known standard-library, HTTP, database, or filesystem API.
 */
export function joinFfiEdges(
  edges: readonly FfiJoinEdge[],
  node: (id: string) => FfiJoinNode | undefined,
  bindings: readonly FfiBindingFact[],
): { added: FfiJoinEdge[]; ambiguous: FfiAmbiguity[] } {
  const added: FfiJoinEdge[] = [];
  const ambiguous: FfiAmbiguity[] = [];
  if (!bindings.length) return { added, ambiguous };
  const byName = new Map<string, FfiBindingFact[]>();
  for (const b of bindings) {
    const list = byName.get(b.boundName);
    if (list) list.push(b); else byName.set(b.boundName, [b]);
  }
  const seen = new Set<string>();
  for (const e of edges) {
    if (e.confidence !== 'external') continue;
    const candidates = byName.get(e.calleeName);
    if (!candidates) continue;
    const caller = node(e.callerId);
    const callee = node(e.calleeId);
    if (!caller || !callee?.isExternal) continue;
    if (callee.externalKind && callee.externalKind !== 'unknown') continue;
    // The receiver as written: `native.addNumbers` → `native`; a bare call has none.
    const dot = callee.name.lastIndexOf('.');
    const receiver = dot > 0 ? callee.name.slice(0, dot) : undefined;
    const fits = candidates.filter(b =>
      FFI_CALLER_LANGUAGES[b.kind].includes(caller.language)
      && (b.member ? receiver === b.className : true));
    if (!fits.length) continue;
    const key = `${e.callerId}\0${e.line ?? -1}\0${e.calleeName}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const ids = [...new Set(fits.map(b => b.nodeId))].sort();
    if (ids.length > 1) {
      ambiguous.push({ callerId: e.callerId, calleeName: e.calleeName, ...(receiver ? { calleeObject: receiver } : {}), ...(e.line !== undefined ? { line: e.line } : {}), candidateIds: ids });
      continue;
    }
    const kinds = [...new Set(fits.map(b => b.kind))];
    added.push({
      callerId: e.callerId, calleeId: ids[0], calleeName: e.calleeName,
      ...(e.line !== undefined ? { line: e.line } : {}),
      confidence: 'synthesized', kind: 'calls', callType: e.callType ?? 'direct',
      synthesizedBy: `ffi-${kinds[0]}`,
    });
  }
  return { added, ambiguous };
}

// ── The persisted report ─────────────────────────────────────────────────────

export const FFI_REPORT_VERSION = 1;

/** `ffi-bindings.json`: every binding and every computed-name site, by file, in path order. */
export interface FfiReport {
  version: number;
  files: Array<{ file: string; bindings: Array<Omit<FfiBindingFact, 'nodeId'> & { nodeId: string }>; unresolved: FfiUnresolvedSite[] }>;
}

/** Roll per-file facts up into the report, or undefined when no file has any. Path order. */
export function buildFfiReport(byFile: ReadonlyMap<string, FileFfiFacts> | undefined): FfiReport | undefined {
  if (!byFile || byFile.size === 0) return undefined;
  const files = [...byFile.entries()]
    .filter(([, f]) => f.bindings.length || f.unresolved.length)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([file, f]) => ({ file, bindings: f.bindings, unresolved: f.unresolved }));
  return files.length ? { version: FFI_REPORT_VERSION, files } : undefined;
}

/** Read a report written by `analyze`, or undefined for anything else. */
export function parseFfiReport(text: string): FfiReport | undefined {
  try {
    const r = JSON.parse(text) as FfiReport;
    if (!r || r.version !== FFI_REPORT_VERSION || !Array.isArray(r.files)) return undefined;
    const okBinding = (b: FfiBindingFact) => b && (FFI_BINDING_KINDS as readonly string[]).includes(b.kind)
      && typeof b.boundName === 'string' && typeof b.nodeId === 'string' && Number.isInteger(b.line)
      && (b.className === undefined || typeof b.className === 'string');
    const okSite = (s: FfiUnresolvedSite) => s && (s.kind === 'dlsym' || s.kind === 'ctypes-getattr') && Number.isInteger(s.line);
    if (!r.files.every(f => f && typeof f.file === 'string' && Array.isArray(f.bindings) && f.bindings.every(okBinding) && Array.isArray(f.unresolved) && f.unresolved.every(okSite))) return undefined;
    return r;
  } catch {
    return undefined;
  }
}
