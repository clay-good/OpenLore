/**
 * What the cross-language binding index makes unknowable (change: add-ffi-boundary-edges).
 *
 * Two facts from `ffi-bindings.json` bound the conclusions that rest on "no caller":
 *  - a function DECLARED as a binding (`#[napi]`, `#[pyfunction]`, `#[wasm_bindgen]`, cgo
 *    `//export`) is called from another language, possibly from a package outside this repository,
 *    so its having no in-repo caller does not make it dead or safe to change;
 *  - a foreign name COMPUTED at run time (`dlsym(handle, name)`, `getattr(lib, name)` on a `ctypes`
 *    library) can reach any exported Rust, Go, C, or C++ function without an edge.
 * Both are disclosed as a `ffi-boundary` crossing, never guessed into an edge.
 */

import { join } from 'node:path';
import { ARTIFACT_FFI_BINDINGS, OPENLORE_ANALYSIS_REL_PATH } from '../../../constants.js';
import { readArtifactBounded } from '../../../utils/bounded-artifact-read.js';
import { parseFfiReport, type FfiBindingFact, type FfiUnresolvedSite } from '../../analyzer/ffi-bindings.js';
import { emittedText } from '../generated-file-guard.js';
import type { KnownUnknowableCrossing } from './confidence-boundary.js';

/** The binding index as the readers use it. */
export interface FfiIndex {
  boundById: Map<string, FfiBindingFact>;
  unresolved: Array<FfiUnresolvedSite & { file: string }>;
  /** Rust functions exported under a C symbol. */
  abiExports: Set<string>;
}

/** Load `ffi-bindings.json`; undefined when the repository has none or it cannot be read. Never throws. */
export async function loadFfiIndex(absDir: string): Promise<FfiIndex | undefined> {
  try {
    const read = await readArtifactBounded(join(absDir, OPENLORE_ANALYSIS_REL_PATH, ARTIFACT_FFI_BINDINGS));
    const report = read ? parseFfiReport(read.text) : undefined;
    if (!report) return undefined;
    const boundById = new Map<string, FfiBindingFact>();
    const unresolved: FfiIndex['unresolved'] = [];
    const abiExports = new Set<string>();
    for (const f of report.files) {
      for (const b of f.bindings) boundById.set(b.nodeId, b);
      for (const u of f.unresolved) unresolved.push({ ...u, file: f.file });
      for (const id of f.abiExports ?? []) abiExports.add(id);
    }
    return { boundById, unresolved, abiExports };
  } catch {
    return undefined;
  }
}

const KIND_LABEL: Record<FfiUnresolvedSite['kind'], string> = { dlsym: 'dlsym', 'ctypes-getattr': 'ctypes getattr' };

/**
 * Whether a computed foreign name can reach this symbol: only a symbol exported under a C name is
 * found by `dlsym`. A Rust function with `#[no_mangle]`/`#[export_name]`, a C or C++ function that is
 * not `static` (its declaration as indexed). A Go function is reachable only through cgo `//export`,
 * which is a declared binding and disclosed as one.
 */
function abiReachable(index: FfiIndex, s: { id: string; language?: string; signature?: string }): boolean {
  if (s.language === 'Rust') return index.abiExports.has(s.id);
  // `static` anywhere in the declaration before its parameter list (`static inline`, `inline static`,
  // `__attribute__((unused)) static`, `MY_API static`). A miss only over-discloses "may reach".
  if (s.language === 'C' || s.language === 'C++') return !/(?:^|\s)static\b/.test((s.signature ?? '').split('(')[0]);
  return false;
}

/** The computed-name sites, as one bounded phrase. */
function sitesPhrase(sites: FfiIndex['unresolved']): string {
  const shown = sites.slice(0, 3).map(s => `${emittedText(s.file)}:${s.line} (${KIND_LABEL[s.kind]})`).join(', ');
  return `${shown}${sites.length > 3 ? ` and ${sites.length - 3} more` : ''}`;
}

/**
 * Why "no caller" is not established for `subject`, as a crossing, or undefined when the binding
 * index says nothing about it.
 */
export function ffiCrossingFor(index: FfiIndex | undefined, subject: { id: string; name: string; language?: string; signature?: string }): KnownUnknowableCrossing | undefined {
  if (!index) return undefined;
  const bound = index.boundById.get(subject.id);
  if (bound) {
    return {
      kind: 'ffi-boundary',
      count: 1,
      detail: bound.moduleEntry
        ? `"${emittedText(subject.name)}" is the init function of Python module "${emittedText(bound.boundName)}" (ffi-pyo3 \`#[pymodule]\`): Python's import machinery calls it, so its in-repo callers are a lower bound.`
        : `"${emittedText(subject.name)}" is declared as a cross-language binding (ffi-${bound.kind}, bound name "${emittedText(bound.boundName)}"): other languages call it, possibly from code outside this repository, so its in-repo callers are a lower bound.`,
    };
  }
  if (index.unresolved.length && abiReachable(index, subject)) {
    return {
      kind: 'ffi-boundary',
      count: index.unresolved.length,
      detail: `${index.unresolved.length} site(s) load a foreign function by a name computed at run time (${sitesPhrase(index.unresolved)}); one of them may reach "${emittedText(subject.name)}" without a graph edge.`,
    };
  }
  return undefined;
}

/**
 * One crossing for a set of symbols (a change's radius, a dead-code list): the bound ones and, when computed-name sites
 * exist, those in an exporting language. Undefined when none applies.
 */
export function ffiCrossingForSet(
  index: FfiIndex | undefined,
  symbols: ReadonlyArray<{ id: string; name: string; language?: string; signature?: string }>,
  noun = 'changed symbol(s)',
): KnownUnknowableCrossing | undefined {
  if (!index) return undefined;
  symbols = [...new Map(symbols.map(s => [s.id, s])).values()];
  const bound = symbols.filter(s => index.boundById.has(s.id));
  const reachable = index.unresolved.length ? symbols.filter(s => !index.boundById.has(s.id) && abiReachable(index, s)) : [];
  if (!bound.length && !reachable.length) return undefined;
  const parts: string[] = [];
  if (bound.length) {
    parts.push(`${bound.length} ${noun} are cross-language bindings (${bound.slice(0, 3).map(s => `"${emittedText(s.name)}" (ffi-${index.boundById.get(s.id)!.kind})`).join(', ')}${bound.length > 3 ? ` and ${bound.length - 3} more` : ''}), called from other languages possibly outside this repository`);
  }
  if (reachable.length) {
    parts.push(`${index.unresolved.length} site(s) load a foreign function by a name computed at run time (${sitesPhrase(index.unresolved)}) and may reach ${reachable.length} ${noun} without a graph edge`);
  }
  return { kind: 'ffi-boundary', count: bound.length + reachable.length, detail: `${parts.join('; ')}: the callers shown are a lower bound.` };
}
