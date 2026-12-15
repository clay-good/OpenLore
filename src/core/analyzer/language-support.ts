/**
 * Declarative language-support registry (change: add-declarative-language-support-registry).
 *
 * Consolidates the per-language capability knowledge OpenLore already encodes — scattered
 * across the call-graph extractor, the CFG `SPECS` table, the signature extractor, the
 * type-inference engine, and the IaC projector — behind one declarative, queryable
 * registry, and makes per-language coverage an observable fact.
 *
 * Faithfulness is the whole point: an over-claimed coverage matrix is worse than none. So
 * this registry is DERIVED, not hand-listed — each capability flag is computed from the
 * SAME authoritative structure the corresponding extractor consults at run time:
 *   - `signatures`     ← {@link SIGNATURE_LANGUAGES}        (signature-extractor.ts)
 *   - `callGraph`      ← {@link CALLGRAPH_LANGUAGES}        (call-graph.ts)
 *   - `testDetection`  ← {@link TEST_DETECTION_DECISIONS}   (test-file.ts)
 *   - `complexity`     ← {@link COMPLEXITY_LANGUAGES}       (call-graph-complexity.ts)
 *   - `imports`        ← {@link IMPORT_RESOLUTION_LANGUAGES} (import-resolver-bridge.ts)
 *   - `cfgOverlay`     ← {@link cfgSupportsLanguage}        (cfg.ts)
 *   - `typeInference`  ← {@link TYPE_INFERENCE_LANGUAGES}   (type-inference-engine.ts)
 *   - `iacProjection`  ← {@link isIacLanguage}              (iac/types.ts)
 *   - `iacCodeBinding` ← {@link IAC_CODE_BINDING_LANGUAGES} (iac/deploy-binding.ts)
 *   - `contractSchemas`← {@link isContractLanguage}         (contract/types.ts)
 *   - `styleFingerprint`← {@link STYLE_FINGERPRINT_LANGUAGES} (style-fingerprint.ts)
 *   - `dynamicBoundary`← {@link supportsDynamicBoundary}    (dynamic-boundary.ts)
 *   - `messageTopology`← {@link MESSAGE_TOPOLOGY_LANGUAGES} (message-topology.ts)
 *   - `deprecationMarkers`← {@link DEPRECATION_MARKER_LANGUAGES} (call-graph-extract.ts)
 *   - `assertionRecognition` ← {@link ASSERTION_RECOGNITION_LANGUAGES} (test-evidence.ts)
 *   - `ffiBridges`     ← {@link FFI_BRIDGE_LANGUAGES}       (ffi-bindings.ts)
 * A behavioral test (`language-support.test.ts`) cross-checks each flag against the live
 * extractor on a fixture, so the registry cannot silently drift from reality.
 *
 * Fail-soft is a uniform contract: a language with no record — or a record that does not
 * back a capability — yields nothing for that capability, never an error or a guess. This
 * change does NOT alter extraction output for any language; it only organizes and exposes
 * support that already exists.
 *
 * Deterministic, no LLM, no graph-schema change.
 */

import { cfgSupportsLanguage } from './cfg.js';
import { isIacLanguage, IAC_LANGUAGES } from './iac/types.js';
import { isContractLanguage, CONTRACT_LANGUAGES } from './contract/types.js';
import { IAC_CODE_BINDING_LANGUAGES } from './iac/deploy-binding.js';
import { CALLGRAPH_LANGUAGES } from './call-graph.js';
import { SIGNATURE_LANGUAGES } from './signature-extractor.js';
import { TYPE_INFERENCE_LANGUAGES } from './type-inference-engine.js';
import { IMPORT_RESOLUTION_LANGUAGES } from './import-resolver-bridge.js';
import { STYLE_FINGERPRINT_LANGUAGES } from './style-fingerprint.js';
import { supportsDynamicBoundary, supportsLiteralReflection } from './dynamic-boundary.js';
import { CROSS_SERVICE_HTTP_LANGUAGES } from './http-capability.js';
import { ERROR_PROPAGATION_LANGUAGES } from './exception-flow.js';
import { RECEIVER_REGISTRY_LANGUAGES } from './receiver-registry.js';
import { TEST_DETECTION_DECISIONS } from './test-file.js';
import { COMPLEXITY_LANGUAGES } from './call-graph-complexity.js';
import { MESSAGE_TOPOLOGY_LANGUAGES } from './message-topology.js';
import { DEPRECATION_MARKER_LANGUAGES } from './call-graph-extract.js';
import { ASSERTION_RECOGNITION_LANGUAGES } from './test-evidence.js';
import {
  SCRIPT_CONTAINER_LIMITATIONS,
} from './sfc-script-extractor.js';
import { FFI_BRIDGE_LANGUAGES, ffiCounterparts } from './ffi-bindings.js';
import { MODULE_CALLER_LANGUAGES } from './call-graph-types.js';
import {
  detectLanguage as detectCanonicalLanguage,
  SCRIPT_CONTAINER_FORMATS,
} from './language-detection.js';

/** The closed set of capabilities the registry tracks, in deterministic column order. */
export const CAPABILITIES = [
  'signatures',
  'callGraph',
  'testDetection',
  'complexity',
  'imports',
  'cfgOverlay',
  'typeInference',
  'receiverResolution',
  'styleFingerprint',
  'iacProjection',
  'iacCodeBinding',
  'contractSchemas',
  'crossServiceHttp',
  'errorPropagation',
  'dynamicBoundary',
  'literalReflection',
  'messageTopology',
  'deprecationMarkers',
  'assertionRecognition',
  'ffiBridges',
  'moduleCallers',
] as const;

export type Capability = (typeof CAPABILITIES)[number];

/** Human-readable, agent-facing description of what each capability means. */
export const CAPABILITY_DESCRIPTIONS: Record<Capability, string> = {
  signatures: 'A dedicated signature extractor (parameters, return shape) rather than the best-effort generic fallback.',
  callGraph: 'Function/method node + call-edge extraction (the substrate every reachability conclusion rests on).',
  testDetection: 'Path-based conventional test-file detection used for isTest nodes, tested_by edges, test selection, and coverage conclusions.',
  complexity: 'Grammar-shaped lexical estimation of per-function cyclomatic complexity for triage and ranking.',
  imports: 'Relative-import resolution into the `import`-confidence cross-file edge path (raises call-resolution recall). The file graph behind `get_file_dependencies` reads import statements for TypeScript, JavaScript, Python, Java, Kotlin and Go; for another language that tool says so in `importsNotAssessed`.',
  cfgOverlay: 'A control-flow-graph overlay (branches/loops) via the data-driven CFG SPECS table.',
  typeInference: 'Lightweight receiver-type inference, used to resolve method calls to their class.',
  receiverResolution: 'Chained intra-object receiver resolution (`this.<field>.m()` / `self.<field>.m()`) through a per-file registry of declared field and return types, with the residue disclosed as a boundary by `analyze_error_propagation` rather than left silent (that tool is the only surface that discloses it). A language WITHOUT this does NOT bind that call shape; what it does instead varies by that language\'s own call query — Java, C# and Ruby capture the chained receiver and fall through to their ordinary member-call handling, while Go captures no chained receiver at all and so records nothing for it.',
  styleFingerprint: 'Descriptive idiom fingerprint (function form, binding, naming case, …) with an evidence floor + enforcement-awareness.',
  iacProjection: 'Infrastructure-as-code projection (resources/edges) onto the unified graph.',
  iacCodeBinding: 'Infrastructure-to-code binding: a resource that names the code it runs (a Lambda handler, a Serverless function handler) is linked to the indexed function by a `deploys_symbol` edge, resolved literally against the source — through the project\'s own `outDir`/`rootDir` or `main`/`source` mapping when the handler names built output. An ecosystem WITHOUT this names no code, so no binding is looked for; a handler that resolves to nothing is disclosed as unresolved, never dropped.',
  contractSchemas: 'Interface-schema reading and projection: declared operations become graph nodes bound to the route handler that serves each (`implements_endpoint`) and the client call that consumes it (`consumes_endpoint`), matched literally by method and normalized path; protobuf RPCs are bound to the implementation a gRPC server registration names (Go, Python, Node); GraphQL root fields to the function a literal resolver map names (JS/TS, Python Ariadne). A format WITHOUT this is not read, so it declares no operation — never "this repository declares none".',
  crossServiceHttp: 'Cross-service API topology: outbound HTTP client call sites and/or server route registrations matched into `http_endpoint` edges across the process (and, under federation, the repo) boundary.',
  errorPropagation: 'Error-flow analysis (`analyze_error_propagation`): exception escape/handler extraction for TS/JS/Python/Java/C#, plus Go returned-error and panic/recover value flow.',
  dynamicBoundary: 'Dynamic-boundary site recording: reflective invocation, computed-member dispatch, `eval`, dynamic import, metaprogrammed definition and DI-container resolution are recorded as disclosed boundaries. A language WITHOUT this reports no site because none is looked for — never because it contains no dynamic dispatch.',
  literalReflection: 'Literal reflective dispatch recovery: a stable module-private JS/TS `const` dispatch table (`HANDLERS[k]()`, `HANDLERS["create"]()`) whose entries bind by their same-file declarations (never by name) becomes `literal-reflective` synthesized edges; every refusal stays a disclosed dynamic-boundary site. Self-typed receivers (`this["m"]()`, `getattr(self, "m")()`) and bare-name reflection are never resolved. A language WITHOUT this binds none of these shapes.',
  ffiBridges: 'Cross-language binding edges: a declared binding (napi-rs `#[napi]` and wasm-bindgen `#[wasm_bindgen]` called from TypeScript/JavaScript; pyo3 `#[pyfunction]`/`#[pymethods]` called from Python) is joined by its exact bound name to a call that names it, as an `ffi-<kind>` synthesized edge, only when the caller\'s file imports that name under its own name (or the module a free function is called on) from the binding\'s crate (a relative path to the crate, or to its napi-rs `index`/`*.node` or wasm-pack `pkg/` output; for Python, exactly a module the crate declares with `#[pymodule]`); a call that resolves through such an import to the crate\'s generated `.d.ts` declaration joins too. A package-name import, an alias, or a re-export is not evidence. A name two bindings declare joins nothing and is a disclosed ambiguity. cgo `//export` functions and `#[pymodule]` init functions are disclosed as bindings, never joined; a foreign name computed at run time (`dlsym`, `ctypes` `getattr`) joins nothing and is disclosed by the conclusions it can affect. A method binding joins only a call that names its class. In a repository-scoped matrix the cell is on only when a language on the other side of a bridge is present. JNI, N-API C registration, and `ctypes` declarations are not claimed.',
  messageTopology: 'Message-topology recovery: an object literal with a static discriminant (`type`/`kind`/`action`/`event`/`op`/`cmd`/`command`/`tag` set to a literal or a module-bound `Const.MEMBER`) that is handed to a transport call (`send`, `postMessage`, `dispatch`, …, or via `JSON.stringify`) is paired with each clause selecting the same field and tag (`switch` case, `if (m.type === …)`, an early-exit `!==` guard, a ternary) as a `message-topology` synthesized edge. A computed or spread-overridden tag pairs nothing; a send no recognized clause selects is a disclosed `message-send` dynamic-boundary site. A message hop is never a call: claims, error propagation and test reach do not treat it as one. A language WITHOUT this recovers no message hop.',
  deprecationMarkers: 'Deprecation markers: the language\'s standard marker (JSDoc `@deprecated`, a Go `Deprecated:` comment paragraph, a Python PEP 702 `@deprecated` decorator) is recorded on the symbol, and `structural_diff` reports added calls into marked symbols as `deprecated-symbol-use`. A language WITHOUT this records no marker, so no call into it is reported.',
  moduleCallers: 'A call outside every named function (a top-level call, a module-level array or object, an anonymous callback at module level) is an edge from its file\'s module code, shown as "module code in <file>", at the real call line. Module code is live when its file is loaded (a test file, a file a configuration invokes, a file with a live function, a file a live file imports); a function that only unloaded module code calls is not assessed, never dead. A language WITHOUT this records no such call, so a quiet caller list there does not mean nothing calls the function.',
  assertionRecognition: 'Test assertion recognition (`verify_claim` kind `tested`, test `evidence` on `select_tests`/`blast_radius`/`verify_change`): a recognizer identifies the test framework\'s assertion calls and their asserted arguments, so a test relationship is classed `asserts-on` / `exercises` / `reaches`. A language WITHOUT this classes every test relationship `reaches` with the reason stated, and never calls a symbol untested.',
};

/**
 * General-purpose code languages — `detectLanguage`'s outputs excluding the `unknown`
 * fallback. (Terraform and Bicep are extension-detected too, so they live here.) A
 * completeness test asserts `detectLanguage` maps a representative extension to each.
 */
export const CODE_LANGUAGES: readonly string[] = [
  'TypeScript', 'JavaScript', 'Python', 'Go', 'Rust', 'Ruby', 'Java', 'Kotlin', 'PHP',
  'C#', 'C++', 'C', 'Swift', 'Scala', 'Dart', 'Lua', 'Elixir', 'Bash', 'Terraform', 'Bicep',
  ...SCRIPT_CONTAINER_FORMATS,
];

/**
 * IaC ecosystem tags a node can carry that are NOT extension-detected code languages —
 * derived from the IaC projector's authoritative {@link IAC_LANGUAGES} so it can't drift.
 * These include Pulumi/CDK/CDKTF: although they ride on general-purpose host files, the
 * IaC projector tags the resource nodes it derives with the ecosystem name, so a node CAN
 * have these languages (confirmed by dogfooding) and the registry must represent them
 * (their only backed capability is `iacProjection`).
 */
export const IAC_TAG_LANGUAGES: readonly string[] = IAC_LANGUAGES.filter(
  l => !CODE_LANGUAGES.includes(l),
);

/**
 * Interface-schema format tags a contract node can carry (change: add-contract-node-projection).
 * Derived from the projector's authoritative {@link CONTRACT_LANGUAGES}: a specification is not
 * an extension-detected code language, but the projector tags the operation nodes it derives with
 * the format name, so a node CAN have this language and the registry must represent it (its only
 * backed capability is `contractSchemas`).
 */
export const CONTRACT_TAG_LANGUAGES: readonly string[] = CONTRACT_LANGUAGES.filter(
  l => !CODE_LANGUAGES.includes(l),
);

/** Every language a node can be tagged with — the registry's complete key universe (sorted). */
export const ALL_LANGUAGES: readonly string[] = [...CODE_LANGUAGES, ...IAC_TAG_LANGUAGES, ...CONTRACT_TAG_LANGUAGES]
  .slice()
  .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

// The single canonical extension→language detector lives in the dependency-free
// `language-detection.ts` leaf (change: fix-language-detection-single-source) so the
// signature extractor and this registry can both import it without a module cycle — this
// registry derives its capability matrix eagerly from the extractor's SIGNATURE_LANGUAGES,
// so the extractor cannot import the registry back. The registry re-exports it as the
// public detection surface; every consumer resolves through this one definition.
export { detectLanguage, EXTENSION_TO_LANGUAGE } from './language-detection.js';

/** One language's declarative support record: the capabilities it backs. */
export interface LanguageSupportRecord {
  language: string;
  /** Supported capabilities, in {@link CAPABILITIES} order. */
  capabilities: Capability[];
  /** Whether the language is even a known registry key (false → fail-soft "nothing claimed"). */
  known: boolean;
  /** Script-container extraction scope, present only for Vue/Svelte/Astro. */
  container?: {
    recognized: true;
    extraction: 'script-blocks';
    /** Capabilities backed inside extracted JS/TS script blocks only. */
    capabilities: Capability[];
    limitations: string[];
  };
}

/** Derive the live capability set for a language from the authoritative source structures. */
function deriveCapabilities(language: string): Capability[] {
  const out: Capability[] = [];
  if (SIGNATURE_LANGUAGES.has(language)) out.push('signatures');
  if (CALLGRAPH_LANGUAGES.has(language)) out.push('callGraph');
  if (TEST_DETECTION_DECISIONS.get(language) === 'supported') out.push('testDetection');
  if (COMPLEXITY_LANGUAGES.has(language)) out.push('complexity');
  if (IMPORT_RESOLUTION_LANGUAGES.has(language)) out.push('imports');
  if (cfgSupportsLanguage(language)) out.push('cfgOverlay');
  if (TYPE_INFERENCE_LANGUAGES.has(language)) out.push('typeInference');
  if (RECEIVER_REGISTRY_LANGUAGES.has(language)) out.push('receiverResolution');
  if (STYLE_FINGERPRINT_LANGUAGES.has(language)) out.push('styleFingerprint');
  if (isIacLanguage(language)) out.push('iacProjection');
  if (IAC_CODE_BINDING_LANGUAGES.has(language)) out.push('iacCodeBinding');
  if (isContractLanguage(language)) out.push('contractSchemas');
  if (CROSS_SERVICE_HTTP_LANGUAGES.has(language)) out.push('crossServiceHttp');
  if (ERROR_PROPAGATION_LANGUAGES.has(language)) out.push('errorPropagation');
  if (supportsDynamicBoundary(language)) out.push('dynamicBoundary');
  if (supportsLiteralReflection(language)) out.push('literalReflection');
  if (MESSAGE_TOPOLOGY_LANGUAGES.has(language)) out.push('messageTopology');
  if (DEPRECATION_MARKER_LANGUAGES.has(language)) out.push('deprecationMarkers');
  if (ASSERTION_RECOGNITION_LANGUAGES.has(language)) out.push('assertionRecognition');
  if (FFI_BRIDGE_LANGUAGES.has(language)) out.push('ffiBridges');
  if (MODULE_CALLER_LANGUAGES.has(language)) out.push('moduleCallers');
  // Return in canonical CAPABILITIES order for determinism.
  return CAPABILITIES.filter(c => out.includes(c));
}

const SCRIPT_CONTAINER_CAPABILITIES = CAPABILITIES.filter(capability =>
  deriveCapabilities('JavaScript').includes(capability)
  && deriveCapabilities('TypeScript').includes(capability),
);

/**
 * The declarative registry: language → its derived support record, for every known
 * language. Computed once from the authoritative capability sources — never hand-listed,
 * so it cannot drift from what the extractors actually do.
 */
export const LANGUAGE_SUPPORT: ReadonlyMap<string, LanguageSupportRecord> = new Map(
  ALL_LANGUAGES.map(language => {
    const isContainer = (SCRIPT_CONTAINER_FORMATS as readonly string[]).includes(language);
    return [language, {
      language,
      capabilities: deriveCapabilities(language),
      known: true,
      ...(isContainer ? {
        container: {
          recognized: true as const,
          extraction: 'script-blocks' as const,
          capabilities: SCRIPT_CONTAINER_CAPABILITIES,
          limitations: [...SCRIPT_CONTAINER_LIMITATIONS],
        },
      } : {}),
    }];
  }),
);

/**
 * The support record for a language, fail-soft: an unknown language (no record) yields a
 * record with NO capabilities and `known: false` — never an error, never a guess. This is
 * the uniform fail-soft contract: ask about Haskell and you get an honest "nothing
 * claimed", not a crash and not a fabricated capability.
 */
export function languageSupport(language: string): LanguageSupportRecord {
  return LANGUAGE_SUPPORT.get(language) ?? { language, capabilities: [], known: false };
}

/** Lower-cased canonical-name index, for case-insensitive lookup. */
const CANONICAL_BY_LOWER = new Map(ALL_LANGUAGES.map(l => [l.toLowerCase(), l]));

/**
 * Resolve a free-form language string to its canonical registry name, case-insensitively
 * and trimming surrounding whitespace (so `"go"`, `"GO"`, `" Go "` all resolve to `"Go"`).
 * Returns `null` when no known language matches — the caller decides the fail-soft response.
 * This keeps the named-language lookup from being a casing foot-gun for agents while still
 * being honest about genuinely-unknown languages.
 */
export function resolveLanguageName(input: string): string | null {
  const normalized = input.trim().toLowerCase();
  const extension = normalized.startsWith('.') ? normalized.slice(1) : normalized;
  const detected = detectCanonicalLanguage(`container.${extension}`);
  const container = (SCRIPT_CONTAINER_FORMATS as readonly string[]).includes(detected)
    ? detected
    : null;
  return CANONICAL_BY_LOWER.get(normalized) ?? container;
}

/** A single cell-resolved coverage matrix: deterministic language × capability booleans. */
export interface CoverageMatrix {
  /** Column order (== {@link CAPABILITIES}). */
  capabilities: Capability[];
  rows: Array<{
    language: string;
    known: boolean;
    /** capability → supported, for every capability in `capabilities`. */
    supported: Record<Capability, boolean>;
    supportedCount: number;
  }>;
}

/**
 * The coverage matrix (language × capability). With NO argument (`undefined`), every known
 * language; with a language list (e.g. a repo's detected languages), exactly those — an
 * unknown language yields an all-`false` row (fail-soft, labeled `known: false`). An EMPTY
 * list (`[]`) yields NO rows — distinct from `undefined`, so a repo with zero detected
 * languages does not silently expand to the whole registry (that bug let a docs-only repo
 * report every language as present). Deterministic: languages are sorted and capabilities
 * are in fixed order, so two derivations are byte-identical.
 */
export function languageCoverageMatrix(languages?: readonly string[]): CoverageMatrix {
  const keys = (languages === undefined
    ? [...ALL_LANGUAGES]
    : [...new Set(languages)]
  ).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  // A repository-scoped matrix claims a bridge only where a language on its other side is present:
  // a single-language repository has no binding to cross (change: add-ffi-boundary-edges).
  const present = languages === undefined ? undefined : new Set(languages);
  const rows = keys.map(language => {
    const rec = languageSupport(language);
    const caps = present && rec.capabilities.includes('ffiBridges') && ![...ffiCounterparts(language)].some(l => present.has(l))
      ? rec.capabilities.filter(c => c !== 'ffiBridges')
      : rec.capabilities;
    const supported = Object.fromEntries(
      CAPABILITIES.map(c => [c, caps.includes(c)]),
    ) as Record<Capability, boolean>;
    return { language, known: rec.known, supported, supportedCount: caps.length };
  });

  return { capabilities: [...CAPABILITIES], rows };
}

/** Render the coverage matrix as a deterministic Markdown table (for the analysis digest). */
export function renderCoverageMatrixMarkdown(matrix: CoverageMatrix): string[] {
  const header = `| Language | ${matrix.capabilities.join(' | ')} |`;
  const sep = `|${'---|'.repeat(matrix.capabilities.length + 1)}`;
  const lines = [header, sep];
  for (const row of matrix.rows) {
    const cells = matrix.capabilities.map(c => (row.supported[c] ? '✓' : '·'));
    lines.push(`| ${row.language} | ${cells.join(' | ')} |`);
  }
  return lines;
}
